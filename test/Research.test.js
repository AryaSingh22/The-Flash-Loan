const { expect } = require("chai");
const { once } = require("node:events");
const { ethers } = require("hardhat");
const { request, legs, pinned, multicall, assets } = require("../bot/market");
const { quote, spreads, census } = require("../bot/search");
const { service } = require("../bot/service");
const { settings, evaluate } = require("../bot/strategy");
const { Journal, fingerprint } = require("../bot/journal");
const { scorecard, boundaries, lowerBound } = require("../bot/scorecard");
const { localMarket } = require("../scripts/local-market");
const { atHead } = require("../bot/pools");

const cash = "USDC.e";
const pool = (address, a, b, venue = "quick") => ({ address, a, b, venue,
  base: 1000000000000n, quote: 1000000000000n, fee: venue === "uni" ? 500 : 3000 });
const uni = pool("uni", cash, "USDC", "uni");
const direct = pool("direct", cash, "USDC");
const gas = { ...pool("gas", cash, "WPOL"), quote: 10000000000000000000000000n };

// An explicit synthetic quoter with different in/out rounding.
const ctx = {
  baseFeePerGas: 1000000000n,
  pools: [direct, uni, gas, pool("last", "USDC", "DAI")],
  batch: async calls => calls.map(([, name, [[, , amount]]]) => [
    name === "quoteExactOutputSingle" ? (amount * 10000n + 9994n) / 9995n : amount * 9995n / 10000n,
    1n << 96n, 2n, 50000n,
  ]),
};

describe("Wallet-free quote research", function () {
  it("respects both voluntary order limits, outside quotes, expiry and one fill per order", function () {
    const { match } = require("../bot/intents");
    const a = { id: "a", from: cash, to: "USDC", sell: "10", minimum: "9", alternative: "9.99", expiry: 50 };
    const b = { ...a, from: "USDC", to: cash, id: "b" };
    const result = match([a, b, { ...b, id: "c" }], 49);
    expect(result.unmatched).to.equal(1);
    expect(result.matches[0][0].improvement).to.equal(10000n);
    expect(match([a, b], 50).expired).to.equal(2);
    expect(match([a, { ...b, minimum: "11" }], 1).matches).to.be.empty;
    expect(match([{ ...a, alternative: "11" }, b], 1).matches).to.be.empty;
    expect(() => match([a, a], 1)).to.throw();
  });
  it("requires allowlisted distinct assets and exact token precision", function () {
    expect(assets.USDC.address).not.to.equal(assets[cash].address);
    expect(request("WETH", cash, "0.000001", "out").amount).to.equal(1n);
    for (const args of [[cash, cash, "1"], ["POL", cash, "1"], [cash, "WETH", "1.0000001"],
      [cash, "WETH", "0"], [cash, "WETH", "1", "other"]]) expect(() => request(...args)).to.throw();
  });

  it("propagates exact input forwards and exact output backwards across disjoint pools", async function () {
    for (const side of ["in", "out"]) {
      const order = { from: cash, to: "DAI", side, amount: 2000000n };
      const { best, alternatives } = await quote(ctx, order);
      expect(best.path.map(p => p.address)).to.deep.equal(["uni", "last"]);
      expect(best.path[0].received).to.equal(best.path[1].paid);
      expect(best[side === "in" ? "paid" : "received"]).to.equal(order.amount);
      expect(best.gas.forecastWei).to.be.lt(best.gas.ceilingWei);
      expect(alternatives).to.have.length(1);
    }
  });

  it("preserves every unit on odd splits and refuses same-pool spreads", async function () {
    for (const side of ["in", "out"]) {
      const { best, alternatives } = await quote(ctx, request(cash, "USDC", "10.000001", side));
      const splits = [best, ...alternatives].filter(r => r.split);
      expect(splits).to.have.length(2);
      for (const split of splits) {
        expect(split[side === "in" ? "paid" : "received"]).to.equal(10000001n);
        expect(split.path[0].address).not.to.equal(split.path[1].address);
      }
    }
    const { rows } = await spreads(ctx, settings());
    expect(rows).to.have.length(2);
    for (const { path, gross, cap } of rows) {
      expect(path[0].paid).to.be.at.most(cap);
      expect(path[0].address).not.to.equal(path[1].address);
      expect(gross).to.equal(path[1].received - path[0].paid);
    }
    expect((await census(ctx)).ranked).to.have.length(4);
  });

  it("drops failed quotes, depleted liquidity and extreme tick partial fills", async function () {
    const jobs = [uni, uni, { ...direct, quote: 5n }].map(pool => ({ pool, from: cash, amount: 5n, side: "out" }));
    expect(await legs(async () => [null, [10n, 4295128740n, 1n, 1n]], jobs)).to.deep.equal([null, null, null]);
    const empty = await quote({ ...ctx, batch: async calls => calls.map(() => null) }, request(cash, "USDC", "1"));
    expect(empty.best.path[0].venue).to.equal("quick");
    expect(empty.rejectedLegs).to.be.gt(0);
  });

  it("refuses stale heads, wrong networks, truncated batches and mismatched heights", async function () {
    const header = { hash: "h", number: 1, timestamp: 0, baseFeePerGas: 1n };
    const rpc = { getNetwork: async () => ({ chainId: 137n }), getBlock: async () => header };
    await expect(pinned(rpc, () => {})).to.be.rejectedWith("Expired");
    await expect(pinned({ ...rpc, getNetwork: async () => ({ chainId: 1n }) }, () => {})).to.be.rejectedWith("Polygon");
    const coder = ethers.AbiCoder.defaultAbiCoder();
    const word = coder.encode(["uint256"], [2]);
    for (const rows of [[], [[true, word], [true, word]]]) {
      const call = async () => coder.encode(["tuple(bool,bytes)[]"], [rows]);
      await expect(multicall({ call }, 1)([[assets.USDC.address, "factory"]]))
        .to.be.rejectedWith(rows.length ? "Inconsistent" : "Truncated");
    }
  });

  it("isolates client traces, enforces quota and keeps audit logs free of keys", async function () {
    const a = "a".repeat(32), b = "b".repeat(32), logs = [];
    const server = service("a:" + a + ",b:" + b, async order => ({
      order, best: { paid: 1n }, expiresAt: Date.now() / 1000 + 20,
    }), line => logs.push(line), 3);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const get = (path, key, method) => fetch("http://127.0.0.1:" + server.address().port + "/v1/" + path,
      { method, headers: { authorization: "Bearer " + key } });
    try {
      expect((await get("quote", "unknown")).status).to.equal(401);
      expect((await get("quote", a, "POST")).status).to.equal(405);
      const response = await get("quote?from=USDC.e&to=WETH&amount=10", a);
      const { id, order } = await response.json();
      expect(order.amount).to.equal("10000000");
      expect((await get("trace?id=" + id, b)).status).to.equal(404);
      expect((await get("trace?id=" + id, a)).status).to.equal(200);
      expect((await get("quote", a)).status).to.equal(429);
      expect(JSON.stringify(logs)).not.to.include(a);
    } finally { server.close(); server.closeAllConnections(); }
  });
});

describe("Independent opportunity accounting", function () {
  it("groups Sync logs by transaction and removes orphaned observations", async function () {
    const { market } = await localMarket({ balanced: true, spread: "weth" });
    const state = await atHead(ethers.provider, market, await ethers.provider.getBlock("latest"));
    const db = new Journal(":memory:");
    const options = settings(), fees = { gasPrice: 2000000000n };
    const signal = evaluate(state, market, options, fees);
    const next = (i, hash = "h" + i) => ({ ...state, block: { ...state.block,
      hash, parentHash: i === 1 ? state.block.hash : "h" + (i - 1), number: state.block.number + i,
      timestamp: state.block.timestamp + 2 * i } });
    try {
      db.save(state, fees, options, signal, 1, market);
      const events = [0, 0, 1].map((tx, index) => ({ tx, index, pool: 1, data: state.results[1].slice(0, 130) }));
      db.save({ ...next(1), events }, fees, options, signal, 2, market);
      db.save(next(2), fees, options, signal, 3, market);
      const frames = [...db.frames(market, true)];
      expect([...boundaries(frames[0], frames[1], market)].map(x => x.tx)).to.deep.equal([0, 1]);
      expect(fingerprint(state.results.map(r => r.slice(0, 130) + "f".repeat(64)))).to.equal(frames[0].fingerprint);
      const summary = scorecard(frames, market, options, 1000000n);
      expect(summary.uniqueStates).to.equal(1);
      expect(summary.repriced).to.equal(2);
      expect(summary.tx.observed).to.equal(2);
      expect(summary.reasons).to.include({ selected: 1, persistent: 2 });
      expect(summary.nextBlock.filled).to.equal(1);
      expect(summary.twoBlocksDoubleCeiling.filled).to.equal(1);
      expect(summary.holdout.lower95DailyStress).to.equal(null);
      expect(scorecard([frames[0], frames[2]], market, options).nextBlock.unpriced).to.equal(1);
      db.save(next(1, "replacement"), fees, options, signal, 4, market);
      expect([...db.frames(market, true)].at(-1).events).to.equal(null);
      expect(db.db.prepare("SELECT count(*) n FROM observations").get().n).to.equal(2);
    } finally { db.close(); }
  });

  it("uses a repeatable day bootstrap", function () {
    expect(lowerBound(Array(14).fill(-1000n))).to.equal(-1000n);
    expect(lowerBound([1n, 2n, 3n])).to.equal(lowerBound([1n, 2n, 3n]));
  });
});
