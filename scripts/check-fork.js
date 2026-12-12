const { ethers, network } = require("hardhat");
const { existsSync } = require("node:fs");
const { discoverPairs } = require("../bot/pools");
const { expect } = require("chai");
const { polygon, constructorArgs, settings, scan, report, execute } = require("../bot/strategy");

async function verifyQuotes({ plan, block, output, tx, gasBudget }) {
  const { usdc, dai, weth } = polygon;
  const quick = await ethers.getContractAt("IUniswapV2Router01", polygon.quick);
  const [budget] = await quick.getAmountsIn(
    tx.gasLimit * (tx.maxFeePerGas ?? tx.gasPrice), [usdc, polygon.wpol], { blockTag: block }
  );
  expect(gasBudget).to.equal(budget);
  const path = plan.daiFirst ? [usdc, dai, weth, usdc] : [usdc, weth, dai, usdc];
  let amount = plan.amount;
  for (const [i, venue] of plan.routers.entries()) {
    const router = await ethers.getContractAt("IUniswapV2Router01", venue);
    const [, out] = await router.getAmountsOut(amount, path.slice(i, i + 2), { blockTag: block });
    expect(plan.minOut[i]).to.equal(out * (10_000n - settings().slippage) / 10_000n);
    amount = out;
  }
  expect(output).to.equal(amount);
}

async function main() {
  if (network.name !== "hardhat") throw Error("Fork check requires in-memory Hardhat");
  if (existsSync(".env")) process.loadEnvFile();
  const jsonRpcUrl = process.env.POLYGON_RPC_URL;
  if (!jsonRpcUrl) throw Error("Set POLYGON_RPC_URL");
  await network.provider.send("hardhat_reset", [{ forking: { jsonRpcUrl } }]);
  const executor = await ethers.deployContract("FlashLoanPolygon", constructorArgs(polygon));
  // Use a locally mined block for reads so Hardhat selects its local hardfork.
  expect(await discoverPairs(ethers.provider, polygon)).to.deep.equal(polygon.pairs);
  const options = settings({ LOAN_USDC: "25,100,250" });
  const result = await scan(ethers.provider, polygon, options);
  report(result, polygon);
  await verifyQuotes(result);

  // Require an impossible profit so even a profitable fork tests the final guard.
  // This specific revert means the lender called back and all three swaps ran.
  const plan = { ...result.plan, minProfit: ethers.MaxUint256 };
  await expect(executor.initiateFlashLoan.staticCall(plan, { gasLimit: result.tx.gasLimit }))
    .to.be.revertedWithCustomError(executor, "InsufficientProfit");
  console.log("Fork verified: loan callback and all three swaps reached the profit check.");

  // Create a price difference on this disposable fork using a separate local account.
  const [owner, trader] = await ethers.getSigners();
  await network.provider.send("hardhat_setBalance", [trader.address, ethers.toQuantity(ethers.parseEther("2000000"))]);
  const router = await ethers.getContractAt("IUniswapV2Router01", polygon.quick, trader);
  await (await router.swapExactETHForTokens(
    1, [polygon.wpol, polygon.weth, polygon.dai], trader.address, ethers.MaxUint256,
    { value: ethers.parseEther("1000000") }
  )).wait();
  console.log("Simulated price difference on local fork only");
  const trade = await scan(ethers.provider, polygon, options);
  report(trade, polygon);
  await verifyQuotes(trade);
  const usdc = await ethers.getContractAt("@openzeppelin/contracts/token/ERC20/IERC20.sol:IERC20", polygon.usdc);
  const pair = await executor.lender();
  const beforePair = await usdc.balanceOf(pair);
  const beforeOwner = await usdc.balanceOf(owner.address);
  await execute(executor, trade);
  expect(await usdc.balanceOf(pair)).to.equal(beforePair + trade.repayment - trade.plan.amount);
  expect(await usdc.balanceOf(owner.address)).to.equal(beforeOwner + trade.output - trade.repayment);
}

main().catch(error => {
  console.error(error.shortMessage || error.message);
  process.exitCode = 1;
});
