const { ethers, network } = require("hardhat");
const { localMarket } = require("./local-market");
const { scan, settings, evaluate } = require("../bot/strategy");
const { snapshot } = require("../bot/pools");

async function main() {
  if (network.name !== "hardhat") throw Error("Local benchmark only");
  const { market, executor } = await localMarket();
  const options = settings({ LOAN_USDC: "25,100,250", STRATEGY: "triangle" });
  let calls = 0;
  const provider = {
    getBlock: tag => ethers.provider.getBlock(tag),
    getFeeData: () => ethers.provider.getFeeData(),
    call: request => {
      calls++;
      return ethers.provider.call(request);
    },
  };
  const times = [];
  let last;
  for (let i = 0; i < 35; i++) {
    await network.provider.send("evm_mine");
    calls = 0;
    const start = performance.now();
    last = await scan(provider, market, options);
    if (i >= 5) times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  const tx = await executor.initiateFlashLoan(last.plan, last.tx);
  console.log("30 local scans, 3 sizes, 2 directions, 5 warmups");
  console.log("Median (ms)", ((times[14] + times[15]) / 2).toFixed(2), "p95 (ms)", times[28].toFixed(2));
  console.log("Contract reads per warm scan", calls);
  console.log("Loan (base units)", last.plan.amount, "output", last.output, "gas used", (await tx.wait()).gasUsed);

  const spread = await localMarket({ balanced: true, spread: "weth" });
  const state = await snapshot(ethers.provider, spread.market);
  const currentFees = await ethers.provider.getFeeData();
  const compare = (strategy, sizing, amounts) => evaluate(state, spread.market,
    settings({ STRATEGY: strategy, SIZE_MODE: sizing, LOAN_USDC: amounts }), currentFees);
  const old = compare("triangle", "fixed", "25,100,250");
  const cross = compare("two-pool", "fixed", "25,100,250");
  const grid = compare("both", "fixed", "100,5000,10000");
  const auto = compare("both", "auto", "100,5000,10000");
  console.log("One synthetic WETH price difference, same reserves and fees (USDC.e)");
  for (const [name, result] of Object.entries({ old, cross, grid, auto })) {
    console.log(name, result.route, "cap", ethers.formatUnits(result.plan.amount, 6),
      "net floor", ethers.formatUnits(result.floorNet, 6), "quotes", result.checked);
  }
  const initial = await network.provider.send("evm_snapshot");
  const triangle = await spread.executor.initiateFlashLoan(old.plan, old.tx);
  const triangleGas = (await triangle.wait()).gasUsed;
  await network.provider.send("evm_revert", [initial]);
  const payment = await spread.executor.initiateSpread(cross.plan, cross.tx);
  const spreadGas = (await payment.wait()).gasUsed;
  console.log("Same initial state, 250 USDC.e | triangle gas", triangleGas,
    "| two-pool gas", spreadGas, "| reduction", (100 * Number(triangleGas - spreadGas) / Number(triangleGas)).toFixed(2) + "%");
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
