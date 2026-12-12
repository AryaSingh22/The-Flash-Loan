const { Contract, ZeroAddress } = require("ethers");
const { abi: routerAbi } = require("@uniswap/v2-periphery/build/IUniswapV2Router01.json");
const { abi: factoryAbi } = require("@uniswap/v2-core/build/IUniswapV2Factory.json");
const { abi: pairAbi } = require("@uniswap/v2-core/build/IUniswapV2Pair.json");

// A V2 pair orders its reserves by ascending token address. Store both directions
// so every loan size and both triangles use exactly the same snapshot.
async function readPool(factory, tokenA, tokenB, provider, blockTag) {
  const address = await factory.getPair(tokenA, tokenB, { blockTag });
  if (address === ZeroAddress) return null;
  const pair = new Contract(address, pairAbi, provider);
  const [r0, r1] = await pair.getReserves({ blockTag });
  if (!r0 || !r1) return null;
  return BigInt(tokenA) < BigInt(tokenB) ? [r0, r1] : [r1, r0];
}

async function snapshot(provider, market, blockTag, gasCost) {
  const { usdc, wpol, weth, dai, quick, sushi } = market;
  const edges = [[usdc, weth], [weth, dai], [dai, usdc]];
  const pools = new Map();
  const venues = await Promise.all([quick, sushi].map(async address => {
    const router = new Contract(address, routerAbi, provider);
    const factory = new Contract(await router.factory({ blockTag }), factoryAbi, provider);
    return { router, factory };
  }));

  const [lender, [gasBudget], ...reserves] = await Promise.all([
    readPool(venues[0].factory, usdc, wpol, provider, blockTag),
    venues[0].router.getAmountsIn(gasCost, [usdc, wpol], { blockTag }),
    ...edges.map(([a, b]) => Promise.all(venues.map(({ factory }) =>
      readPool(factory, a, b, provider, blockTag)
    ))),
  ]);
  if (!lender || !gasBudget) throw Error("Unavailable lender or gas conversion");
  for (const [i, [a, b]] of edges.entries()) {
    const forward = [], reverse = [];
    for (const [j, pair] of reserves[i].entries()) {
      if (!pair) continue;
      const router = venues[j].router.target;
      forward.push({ router, input: pair[0], output: pair[1] });
      reverse.push({ router, input: pair[1], output: pair[0] });
    }
    pools.set(a + b, forward);
    pools.set(b + a, reverse);
  }
  return { pools, gasBudget, available: lender[0] };
}

// Both venues use V2's 0.3% input fee. Integer division matches the router.
// The three pairs are distinct, so taking the best output on each leg is optimal.
function quoteTriangle(pools, market, daiFirst, amount, slippage) {
  const { usdc, dai, weth } = market;
  const path = daiFirst ? [usdc, dai, weth, usdc] : [usdc, weth, dai, usdc];
  const routers = [], minOut = [];
  let output = amount;
  for (let i = 0; i < 3; i++) {
    const adjusted = output * 997n;
    let best = 0n, selected;
    for (const pool of pools.get(path[i] + path[i + 1])) {
      const out = adjusted * pool.output / (pool.input * 1000n + adjusted);
      if (out > best) {
        best = out;
        selected = pool.router;
      }
    }
    const floor = best * (10_000n - slippage) / 10_000n;
    if (!floor) return null;
    routers.push(selected);
    minOut.push(floor);
    output = best;
  }
  return { daiFirst, routers, minOut, output };
}

module.exports = { snapshot, quoteTriangle };
