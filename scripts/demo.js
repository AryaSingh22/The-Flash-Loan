const { ethers } = require("hardhat");
const { settings, scan, report, execute } = require("../bot/strategy");
const { localMarket } = require("./local-market");

async function main() {
  console.log("Local simulation | two V2 exchanges with synthetic liquidity");
  const { market, executor } = await localMarket();
  const result = await scan(ethers.provider, market, settings());
  report(result, market);
  await execute(executor, result);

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
