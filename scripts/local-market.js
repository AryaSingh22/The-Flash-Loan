const { ethers, network } = require("hardhat");
const factoryArtifact = require("@uniswap/v2-core/build/UniswapV2Factory.json");
const routerArtifact = require("@uniswap/v2-periphery/build/UniswapV2Router02.json");
const { discoverPairs } = require("../bot/pools");
const { constructorArgs } = require("../bot/strategy");

async function localMarket({ balanced = false, reverse = false, depth = 1, spread = false } = {}) {
  if (network.name !== "hardhat") throw Error("Demo requires an in-memory Hardhat network");
  const [owner, other] = await ethers.getSigners();
  const market = {};
  const tokens = {};
  for (const symbol of ["usdc", "wpol", "weth", "dai"]) {
    const token = await ethers.deployContract("MockERC20", [symbol, symbol === "usdc" ? 6 : 18]);
    tokens[symbol] = token;
    market[symbol] = token.target;
  }
  const oracle = await ethers.deployContract("MockOracle");
  market.feed = oracle.target;

  async function deployV2({ abi, bytecode }, ...args) {
    return new ethers.ContractFactory(abi, bytecode, owner).deploy(...args);
  }

  const routers = {};
  for (const venue of ["quick", "sushi"]) {
    const factory = await deployV2(factoryArtifact, owner.address);
    const router = await deployV2(routerArtifact, factory.target, market.wpol);
    routers[venue] = router;
    market[venue] = router.target;
    for (const token of Object.values(tokens)) {
      await token.approve(router.target, ethers.MaxUint256);
    }
  }

  async function seed(router, a, b, x, y) {
    const units = (amount, symbol) => ethers.parseUnits(String(amount), symbol === "usdc" ? 6 : 18);
    await router.addLiquidity(market[a], market[b], units(x, a), units(y, b),
      0, 0, owner.address, ethers.MaxUint256);
  }

  const { quick, sushi } = routers;
  await seed(quick, "usdc", "wpol", 1_000_000, 2_000_000);
  for (const router of [quick, sushi]) {
    await seed(router, "usdc", "weth", 1_000_000 * depth, (spread === "weth" && router === sushi ? 525 : 500) * depth);
    const daiBase = spread === "dai" && router === quick ? 1_050_000 : 1_000_000;
    await seed(router, "dai", "usdc", daiBase * depth, 1_000_000 * depth);
    // The original triangle fixture changes only the Sushi WETH/DAI price.
    const dai = balanced || router === quick ? 1_000_000 : reverse ? 950_000 : 1_050_000;
    await seed(router, "weth", "dai", 500 * depth, dai * depth);
  }
  market.pairs = await discoverPairs(ethers.provider, market);
  const executor = await ethers.deployContract("FlashLoanPolygon", constructorArgs(market));
  return { owner, other, oracle, tokens, routers, market, executor };
}

module.exports = { localMarket };
