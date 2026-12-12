const { parseUnits, formatUnits } = require("ethers");
const { gasInUsdc, snapshot, quoteTriangle } = require("./pools");

const polygon = {
  multicall: "0xcA11bde05977b3631167028862bE2a173976CA11",
  usdc: "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174", // Bridged USDC.e, 6 decimals
  wpol: "0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270",
  weth: "0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619",
  dai: "0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063",
  quick: "0xa5E0829CaCEd8fFDD4De3c43696c57F7D7A678ff",
  sushi: "0x1b02dA8Cb0d097eB8D57A175b88c7D8b47997506",
  // Each trading pair lists QuickSwap first, SushiSwap second. Verified by test:fork.
  pairs: {
    lender: "0x6e7a5FAFcec6BB1e78bAE2A1F0B612012BF14827",
    usdcWeth: ["0x853Ee4b2A13f8a742d64C8F088bE7bA2131f670d", "0x34965ba0ac2451A34a0471F04CCa3F990b8dea27"],
    wethDai: ["0x4A35582a710E1F4b2030A3F826DA20BfB6703C09", "0x6FF62bfb8c12109E8000935A6De54daD83a4f39f"],
    daiUsdc: ["0xf04adBF75cDFc5eD26eeA4bbbb991DB002036Bdd", "0xCD578F016888B57F1b1e3f887f392F0159E26747"],
  },
  feed: "0xfE4A8cc5b5B2366C1B58Bea3858e81843581b2F7",
};

function constructorArgs({ usdc, wpol, weth, dai, quick, sushi, feed }) {
  return [usdc, wpol, weth, dai, quick, sushi, feed];
}

function settings(env = {}) {
  const sizes = (env.LOAN_USDC ?? "100").split(",");
  if (sizes.length > 20) throw Error("Specify up to 20 loan sizes");
  const amounts = [...new Set(sizes.map(value => {
    const amount = parseUnits(value.trim(), 6);
    if (amount < 1_000_000n || amount > 10_000_000_000n) throw Error("LOAN_USDC must be 1 to 10000");
    return amount;
  }))];
  const minNet = parseUnits(env.MIN_NET_USDC ?? "1", 6);
  const slip = env.SLIPPAGE_BPS ?? "30";
  if (minNet <= 0n) throw Error("MIN_NET_USDC must be positive");
  if (!/^\d+$/.test(slip) || BigInt(slip) > 500n) throw Error("SLIPPAGE_BPS must be 0 to 500");
  return { amounts, minNet, slippage: BigInt(slip) };
}

const gasLimit = 1_200_000n;

async function scan(provider, market, options) {
  const [{ block, pools, lender }, fees] = await Promise.all([snapshot(provider, market), provider.getFeeData()]);
  const gasPrice = fees.maxFeePerGas ?? fees.gasPrice;
  if (!block || !gasPrice || gasPrice < 0n) throw Error("Missing block or gas price");
  const tx = fees.maxFeePerGas != null && fees.maxPriorityFeePerGas != null
    ? { gasLimit, maxFeePerGas: gasPrice, maxPriorityFeePerGas: fees.maxPriorityFeePerGas }
    : { gasLimit, gasPrice };

  const gasBudget = gasInUsdc(lender, gasLimit * gasPrice);
  let best, checked = 0;
  const comparison = [];
  for (const amount of options.amounts) {
    const row = { amount, floorNet: undefined };
    comparison.push(row);
    if (amount >= lender[0]) continue;
    const repayment = (amount * 1000n + 996n) / 997n;
    for (const daiFirst of [false, true]) {
      const quote = quoteTriangle(pools, market, daiFirst, amount, options.slippage);
      if (!quote) continue;
      const { routers, minOut, output } = quote;
      const floorNet = minOut[2] - repayment - gasBudget;
      checked++;
      if (row.floorNet === undefined || floorNet > row.floorNet) row.floorNet = floorNet;
      // A smaller loan wins ties. Build a plan only when the leader changes.
      if (best && (floorNet < best.floorNet || (floorNet === best.floorNet && amount >= best.plan.amount))) continue;
      best = {
        plan: { amount, daiFirst, routers, minOut, minProfit: options.minNet + gasBudget, deadline: block.timestamp + 90 },
        output, repayment, net: output - repayment - gasBudget, floorNet,
        eligible: floorNet >= options.minNet,
      };
    }
  }
  if (!best) throw Error("No complete route with sufficient liquidity for these sizes");
  return { ...best, block: block.number, tx, gasBudget, checked, comparison };
}

function report(result, market) {
  const { plan, block, output, repayment, gasBudget, net, eligible } = result;
  const path = plan.daiFirst ? "DAI -> WETH" : "WETH -> DAI";
  const venues = plan.routers.map(r => r === market.quick ? "QuickSwap" : "SushiSwap");
  const usd = n => formatUnits(n, 6);
  console.log(`Block ${block} | ${result.checked} quotes | ${usd(plan.amount)} USDC.e -> ${path} -> USDC.e | ${venues.join(" / ")}`);
  if (result.comparison.length > 1) {
    const sizes = result.comparison.map(({ amount, floorNet }) =>
      `${usd(amount)} -> ${floorNet === undefined ? "unavailable" : usd(floorNet)}`
    );
    console.log("Loan -> net after slippage and gas (USDC.e) | " + sizes.join(" | "));
  }
  console.log(`USDC.e | output ${usd(output)} | repay ${usd(repayment)} | gas budget ${usd(gasBudget)} | estimated net ${usd(net)}`);
  console.log(`After slippage ${usd(result.floorNet)} USDC.e | target ${usd(plan.minProfit - gasBudget)} USDC.e`);
  console.log(eligible ? "Candidate meets the quoted limits" : "Skip: below minimum after gas and slippage");
}

async function execute(executor, result) {
  if (!result.eligible) throw Error("Trade does not meet the configured limits");
  const { plan, tx } = result;
  await executor.initiateFlashLoan.staticCall(plan, tx);
  const sent = await executor.initiateFlashLoan(plan, tx);
  console.log("Submitted", sent.hash);
  const receipt = await sent.wait();
  const event = receipt.logs.find(log =>
    log.address.toLowerCase() === executor.target.toLowerCase() && log.fragment?.name === "Settled"
  );
  if (!event) throw Error("Missing settlement event. Check the receipt before retrying.");
  console.log(`Settled | owner received ${formatUnits(event.args.profit, 6)} USDC.e before gas | ${receipt.gasUsed} gas used`);
  return receipt;
}

module.exports = { polygon, constructorArgs, settings, scan, report, execute };
