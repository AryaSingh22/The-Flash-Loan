const { ethers, network } = require("hardhat");
const { localMarket } = require("./local-market");
const { scan, settings } = require("../bot/strategy");

async function main() {
  if (network.name !== "hardhat") throw Error("Local benchmark only");
  const { market, executor } = await localMarket();
  const options = settings({ LOAN_USDC: "25,100,250" });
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
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
