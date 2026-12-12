const { Contract, Interface, ZeroAddress, id } = require("ethers");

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
async function readReserves(provider, address, targets, blockTag) {
  if (address) {
    const calls = targets.map(target => [target, data]);
    calls.push([address, multicall.encodeFunctionData("getCurrentBlockTimestamp")]);
    const raw = await provider.call({ to: address, blockTag, data: multicall.encodeFunctionData("aggregate", [calls]) });
    const [number, results] = multicall.decodeFunctionResult("aggregate", raw);
    if (results.length !== calls.length) throw Error("Incomplete reserve snapshot");
    const [timestamp] = multicall.decodeFunctionResult("getCurrentBlockTimestamp", results[targets.length]);
    return { block: { number: Number(number), timestamp: Number(timestamp) }, results };
  }

  // Local fixtures don't deploy Multicall. Pin each concurrent read to one block.
  const block = await provider.getBlock(blockTag ?? "latest");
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

function targets(market) {
  return [market.pairs.lender, ...edges(market).flatMap(([key]) => market.pairs[key])];
}

async function snapshot(provider, market, blockTag) {
  const { block, results } = await readReserves(provider, market.multicall, targets(market), blockTag);
  if (blockTag !== undefined && block.number !== blockTag) throw Error("Mismatched reserve height");
  return unpack(market, block, [...results].slice(0, 7));
}

function unpack(market, block, results) {
  const { usdc, wpol } = market;
  const routes = edges(market);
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
  return { block, pools, lender, results };
}

const sync = id("Sync(uint112,uint112)");

// Apply canonical Sync events only to the immediately preceding snapshot.
// Gaps, reorgs and periodic reconciliation require fresh pool reads.
async function atHead(provider, market, block, previous) {
  if (previous && block.number === previous.block.number + 1 &&
      previous.block.hash === block.parentHash) {
    const addresses = targets(market);
    const position = new Map(addresses.map((address, i) => [address.toLowerCase(), i]));
    try {
      const logs = await provider.getLogs({ blockHash: block.hash, address: addresses, topics: [sync] });
      const results = previous.results.slice();
      const events = [];
      for (const log of logs.sort((a, b) => a.index - b.index)) {
        const i = position.get(log.address.toLowerCase());
        if (i === undefined || log.removed || log.blockHash !== block.hash || !/^0x[0-9a-f]{128}$/i.test(log.data) ||
            !Number.isSafeInteger(log.index) || !Number.isSafeInteger(log.transactionIndex) ||
            log.index < 0 || log.transactionIndex < 0 || events.at(-1)?.index >= log.index ||
            events.at(-1)?.tx > log.transactionIndex) {
          throw Error("Invalid pool update");
        }
        // Sync carries two ABI words. getReserves adds a third (unused timestamp).
        results[i] = log.data + "0".repeat(64);
        events.push({ pool: i, tx: log.transactionIndex, index: log.index, data: log.data });
      }
      if (block.number % 32 !== 0) return { ...unpack(market, block, results), source: "sync", events };
      const checkpoint = await snapshot(provider, market, block.number);
      if (results.every((r, i) => r?.slice(0, 130) === checkpoint.results[i]?.slice(0, 130)) &&
          (await provider.getBlock(block.number))?.hash === block.hash) {
        return { ...checkpoint, block, source: "snapshot", events };
      }
    } catch {
      // Some RPCs reject blockHash log filters. Read a full snapshot instead.
    }
  }
  const state = await snapshot(provider, market, block.number);
  const check = await provider.getBlock(block.number);
  if (check?.hash !== block.hash) throw Error("Block changed during snapshot");
  return { ...state, block, source: "snapshot" };
}

// Exact V2 getAmountIn, using the lender reserves we already read.
function gasInUsdc([usdc, wpol], cost) {
  if (cost <= 0n || cost >= wpol) throw Error("Gas conversion exceeds available liquidity");
  return usdc * cost * 1000n / ((wpol - cost) * 997n) + 1n;
}

module.exports = { atHead, unpack, gasInUsdc, discoverPairs, snapshot };
