const { Contract, Interface, ZeroAddress } = require("ethers");

const pairAbi = new Interface(["function getReserves() view returns (uint112,uint112,uint32)"]);
const data = pairAbi.encodeFunctionData("getReserves");

function edges({ usdc, weth, dai }) {
  return [["usdcWeth", usdc, weth], ["wethDai", weth, dai], ["daiUsdc", dai, usdc]];
}

// Run during local setup and fork verification. Polygon's existing V2 pairs
// are fixed by their factories, so live scans only need fresh reserves.
async function discoverPairs(provider, market) {
  const factories = await Promise.all([market.quick, market.sushi].map(async address => {
    const router = new Contract(address, ["function factory() view returns (address)"], provider);
    return new Contract(await router.factory(), ["function getPair(address,address) view returns (address)"], provider);
  }));
  const pairs = {};
  await Promise.all([
    factories[0].getPair(market.usdc, market.wpol).then(address => { pairs.lender = address; }),
    ...edges(market).map(async ([key, a, b]) => {
      pairs[key] = await Promise.all(factories.map(factory => factory.getPair(a, b)));
    }),
  ]);
  return pairs;
}

const multicall = new Interface([
  "function aggregate((address target,bytes callData)[]) view returns (uint256 blockNumber,bytes[] results)",
  "function getCurrentBlockTimestamp() view returns (uint256)",
]);

// All seven reserves and the chain timestamp come from the same EVM execution.
// Only eth_call is used. Multicall never receives approvals or transactions.
async function readReserves(provider, address, targets) {
  if (address) {
    const calls = targets.map(target => [target, data]);
    calls.push([address, multicall.encodeFunctionData("getCurrentBlockTimestamp")]);
    const raw = await provider.call({ to: address, data: multicall.encodeFunctionData("aggregate", [calls]) });
    const [number, results] = multicall.decodeFunctionResult("aggregate", raw);
    if (results.length !== calls.length) throw Error("Incomplete reserve snapshot");
    const [timestamp] = multicall.decodeFunctionResult("getCurrentBlockTimestamp", results[targets.length]);
    return { block: { number: Number(number), timestamp: Number(timestamp) }, results };
  }

  // Local fixtures don't deploy Multicall. Pin each concurrent read to one block.
  const block = await provider.getBlock("latest");
  const results = await Promise.all(targets.map(to => to === ZeroAddress
    ? null : provider.call({ to, data, blockTag: block.number })));
  return { block, results };
}

function orderedReserves(raw, a, b) {
  if (!raw) return null;
  const [r0, r1] = pairAbi.decodeFunctionResult("getReserves", raw);
  if (!r0 || !r1) return null;
  return BigInt(a) < BigInt(b) ? [r0, r1] : [r1, r0];
}

async function snapshot(provider, market) {
  const { usdc, wpol, pairs } = market;
  const routes = edges(market);
  const targets = [pairs.lender, ...routes.flatMap(([key]) => pairs[key])];
  const { block, results } = await readReserves(provider, market.multicall, targets);
  const lender = orderedReserves(results[0], usdc, wpol);
  if (!lender) throw Error("Unavailable lender");
  const pools = new Map();
  let index = 1;
  for (const [, a, b] of routes) {
    const forward = [], reverse = [];
    for (const router of [market.quick, market.sushi]) {
      const pair = orderedReserves(results[index++], a, b);
      if (!pair) continue;
      forward.push({ router, input: pair[0], output: pair[1] });
      reverse.push({ router, input: pair[1], output: pair[0] });
    }
    pools.set(a + b, forward);
    pools.set(b + a, reverse);
  }
  return { block, pools, lender };
}

// Exact V2 getAmountIn, using the lender reserves we already read.
function gasInUsdc([usdc, wpol], cost) {
  if (cost <= 0n || cost >= wpol) throw Error("Gas conversion exceeds available liquidity");
  return usdc * cost * 1000n / ((wpol - cost) * 997n) + 1n;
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

module.exports = { gasInUsdc, discoverPairs, snapshot, quoteTriangle };
