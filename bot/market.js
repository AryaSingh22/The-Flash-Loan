const { Interface, ZeroAddress, getAddress, parseUnits } = require("ethers");
const { polygon } = require("./strategy");
const { amountOut, amountIn } = require("./routes");

const assets = {
  "USDC.e": { address: polygon.usdc, decimals: 6 },
  USDC: { address: getAddress("0x3c499c542cef5e3811e1192ce70d8cc03d5c3359"), decimals: 6 },
  DAI: { address: polygon.dai, decimals: 18 },
  WETH: { address: polygon.weth, decimals: 18 },
  WPOL: { address: polygon.wpol, decimals: 18 },
};
const symbols = Object.keys(assets);
const quoter = "0x61fFE014bA17989E743c5F6cB21bF9697530B21e";
const factory = "0x1F98431c8aD98523631AE4a59f267346ea31F984";
const abi = new Interface([
  "function aggregate3((address,bool,bytes)[]) returns((bool,bytes)[])",
  "function getBlockNumber() view returns(uint256)",
  "function factory() view returns(address)",
  "function getPool(address,address,uint24) view returns(address)",
  "function getPair(address,address) view returns(address)",
  "function getReserves() view returns(uint112,uint112,uint32)",
  "function slot0() view returns(uint160,int24,uint16,uint16,uint16,uint8,bool)",
  "function liquidity() view returns(uint128)",
  "function quoteExactInputSingle((address,address,uint256,uint24,uint160)) returns(uint256,uint160,uint32,uint256)",
  "function quoteExactOutputSingle((address,address,uint256,uint24,uint160)) returns(uint256,uint160,uint32,uint256)",
]);

function request(from, to, size, side = "in") {
  if (!symbols.includes(from) || !symbols.includes(to) || from === to || !["in", "out"].includes(side) ||
      typeof size !== "string" || !/^\d{1,8}(\.\d{1,18})?$/.test(size)) throw Error("Invalid quote request");
  const amount = parseUnits(size, assets[side === "out" ? to : from].decimals);
  if (!amount) throw Error("Zero amount");
  return { from, to, amount, side };
}

// Every chunk checks the execution height. Re-read the hash after the last
// chunk with provider caching disabled to detect replacement during pricing.
function multicall(provider, height) {
  async function read(calls) {
    const rows = [];
    const chunk = [[polygon.multicall, "getBlockNumber"], ...calls];
    const payload = chunk.map(([target, name, args]) => [target, true, abi.encodeFunctionData(name, args)]);
    const data = abi.encodeFunctionData("aggregate3", [payload]);
    let raw;
    try {
      raw = await provider.call({ to: polygon.multicall, blockTag: height, data });
    } catch (error) {
      // A single deep V3 swap can exhaust an RPC's whole eth_call allowance.
      // Retry smaller batches, never silently skip failed metadata or headers.
      if (error.code !== "CALL_EXCEPTION" || !calls.every(([, name]) => name.startsWith("quote"))) throw error;
      if (calls.length === 1) return [null];
      const mid = calls.length >> 1;
      return [...await read(calls.slice(0, mid)), ...await read(calls.slice(mid))];
    }
    const [output] = abi.decodeFunctionResult("aggregate3", raw);
    if (output.length !== chunk.length) throw Error("Truncated multicall");
    for (const [j, [ok, bytes]] of output.entries()) {
      const name = chunk[j][1];
      const value = ok && bytes !== "0x" ? abi.decodeFunctionResult(name, bytes) : null;
      if (!value && !name.startsWith("quote")) throw Error("Missing pool metadata");
      if (j) rows.push(value);
      else if (value[0] !== BigInt(height)) throw Error("Inconsistent block");
    }
    return rows;
  }
  return async calls => {
    const rows = [];
    for (let i = 0; i < calls.length; i += 60) {
      const chunks = [];
      for (let j = i; j < Math.min(i + 60, calls.length); j += 20) chunks.push(read(calls.slice(j, j + 20)));
      rows.push(...(await Promise.all(chunks)).flat());
    }
    return rows;
  };
}

async function discover(batch) {
  const [[quick], [sushi], [uni]] = await batch([polygon.quick, polygon.sushi, quoter].map(a => [a, "factory"]));
  if (uni !== factory) throw Error("Unexpected V3 factory");
  const lookups = [], keys = [];
  for (const [i, a] of symbols.entries()) {
    for (const b of symbols.slice(i + 1)) {
      const pair = [assets[a].address, assets[b].address];
      for (const [venue, target] of [["quick", quick], ["sushi", sushi]]) {
        lookups.push([target, "getPair", pair]);
        keys.push({ a, b, venue, fee: 3000 });
      }
      for (const fee of [100, 500, 3000, 10000]) {
        lookups.push([uni, "getPool", [...pair, fee]]);
        keys.push({ a, b, venue: "uni", fee });
      }
    }
  }
  const found = (await batch(lookups)).flatMap(([address], i) =>
    address === ZeroAddress ? [] : [{ ...keys[i], address }]);
  const values = await batch(found.flatMap(p => p.venue === "uni"
    ? [[p.address, "slot0"], [p.address, "liquidity"]] : [[p.address, "getReserves"]]));
  const pools = [];
  for (const p of found) {
    const sorted = BigInt(assets[p.a].address) < BigInt(assets[p.b].address);
    let x, y;
    if (p.venue === "uni") {
      const [sqrt, , , , , , unlocked] = values.shift();
      const [liquidity] = values.shift();
      if (!unlocked || !sqrt || !liquidity) continue;
      [x, y] = [1n << 192n, sqrt * sqrt];
      Object.assign(p, { sqrt, liquidity });
    } else {
      [x, y] = values.shift();
      if (!x || !y) continue;
    }
    const [base, quote] = sorted ? [x, y] : [y, x];
    pools.push({ ...p, base, quote });
  }
  return { pools, found: found.length };
}

// V3 base/quote is only a spot ratio for measuring impact. All actual V3
// amounts come from QuoterV2, including crossings of initialized ticks.
async function legs(batch, orders) {
  const calls = [];
  const jobs = orders.map(({ pool, from, amount, side = "in" }) => {
    const { a, b, venue, fee, base, quote, address } = pool;
    const to = from === a ? b : a;
    const [x, y] = from === a ? [base, quote] : [quote, base];
    const debt = side === "out";
    const input = assets[from].address, output = assets[to].address;
    if (venue === "uni") calls.push([quoter, debt ? "quoteExactOutputSingle" : "quoteExactInputSingle",
      [[input, output, amount, fee, 0]]]);
    return results => {
      let value, ticks = 0, quoterGas = 0n;
      if (venue === "uni") {
        const answer = results.shift();
        if (!answer) return null;
        const [result, after, crossed, gas] = answer;
        // With a zero limit V3 stops at one unit inside the extreme tick.
        // Reject input that could have been only partially consumed.
        if (after <= 4295128740n || after >= 1461446703485210103287273052203988822378723970341n) return null;
        value = result;
        ticks = Number(crossed);
        quoterGas = gas;
      } else {
        const reserves = { input: x, output: y };
        value = debt ? amountIn(reserves, amount) : amountOut(reserves, amount);
      }
      if (!value) return null;
      const [paid, received] = debt ? [value, amount] : [amount, value];
      const ideal = paid * y * BigInt(1_000_000 - fee);
      const impactBps = Number(10_000n - received * x * 10_000_000_000n / ideal);
      return { from, to, venue, address, feePpm: fee, paid, received, ticks, quoterGas, impactBps };
    };
  });
  const results = await batch(calls);
  if (results.length !== calls.length) throw Error("Incomplete quote batch");
  return jobs.map(job => job(results));
}

async function pinned(provider, work, { height, witness, now = Date.now } = {}) {
  if ((await provider.getNetwork()).chainId !== 137n) throw Error("Expected Polygon");
  const block = await provider.getBlock(height ?? "latest");
  if (!block?.hash || block.baseFeePerGas == null || (height != null && height !== block.number)) throw Error("Bad header");
  const { number, hash, timestamp, baseFeePerGas } = block;
  const expiresAt = timestamp + 30;
  function checkTime() {
    const time = Math.floor(now() / 1000);
    if (height == null && (time >= expiresAt || time < timestamp - 5)) throw Error("Expired quote");
    return time;
  }
  checkTime();
  const batch = multicall(provider, number);
  const result = await work({ batch, ...await discover(batch), baseFeePerGas });
  const checks = await Promise.all([provider, witness].filter(Boolean).map(rpc => rpc.getBlock(number)));
  if (checks.some(b => b?.hash !== hash)) throw Error("Block disagreement");
  return { version: 4, chain: 137, number, hash, timestamp, expiresAt, historical: height != null,
    observedAt: checkTime(), providers: checks.length, simulation: "legs-only", ...result };
}

module.exports = { assets, symbols, request, discover, legs, pinned, multicall };
