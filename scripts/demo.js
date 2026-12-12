const { ethers } = require("hardhat");
const { settings, scan, report, execute } = require("../bot/strategy");
const { localMarket } = require("./local-market");

async function main() {
  console.log("Local simulation | two V2 exchanges with synthetic liquidity");
  const { market, executor } = await localMarket();
  const result = await scan(ethers.provider, market, settings());
  report(result, market);
  await execute(executor, result);

  console.log("\nTwo-pool simulation | automatic size up to 10,000 USDC.e");
  const spread = await localMarket({ balanced: true, spread: "weth" });
  const sized = await scan(ethers.provider, spread.market, settings({ LOAN_USDC: "100,5000,10000", SIZE_MODE: "auto" }));
  report(sized, spread.market);
  await execute(spread.executor, sized);

  console.log("\nControl run | balanced pools");
  const balanced = await localMarket({ balanced: true });
  const control = await scan(ethers.provider, balanced.market, settings());
  report(control, balanced.market);
  if (control.eligible) throw Error("Unexpected profitable quote for balanced pools");
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
