const { parseUnits } = require("ethers");
const { assets, symbols, legs } = require("./market");
const { costs } = require("./economics");

function between(pools, from, to) {
  return pools.filter(p => (p.a === from && p.b === to) || (p.a === to && p.b === from));
}

function budget(ctx, path) {
  const lender = between(ctx.pools, "USDC.e", "WPOL").find(p => p.venue === "quick");
  if (!lender) throw Error("Missing gas conversion pool");
  const tip = ctx.tip ?? 30_000_000_000n;
  const base = ctx.baseFeePerGas;
  const estimate = path.reduce((sum, p) => sum + (p.venue === "uni"
    ? 75_000n + p.quoterGas + 2_000n * BigInt(p.ticks) : 80_000n), 120_000n);
  return costs([lender.base, lender.quote], { baseFeePerGas: base,
    maxPriorityFeePerGas: tip, maxFeePerGas: 2n * base + tip }, estimate);
}

function key(path) {
  return path.map(p => [p.from, p.address, p.feePpm, p.to].join("/")).join(">");
}

// Price the first stage once per pool. Reverse the search for exact output.
// Intermediate tokens are distinct, so paths never visit a pool twice.
async function quote(ctx, order) {
  const { from, to, side, amount } = order;
  const debt = side === "out";
  const direct = between(ctx.pools, from, to);
  const first = direct.map(pool => ({ ...order, pool }));
  const half = amount / 2n;
  if (half && direct.length > 1) {
    for (const part of new Set([half, amount - half])) {
      first.push(...direct.map(pool => ({ ...order, pool, amount: part, split: true })));
    }
  }
  for (const mid of symbols.filter(s => s !== from && s !== to)) {
    const left = between(ctx.pools, from, mid), right = between(ctx.pools, mid, to);
    if (left.length && right.length) for (const pool of debt ? right : left) {
      first.push({ pool, side, amount, from: debt ? mid : from, mid, next: debt ? left : right });
    }
  }
  const routes = [];
  function add(path, split = false) {
    const gas = budget(ctx, path);
    if (!gas.withinLimit) return;
    const paid = path[0].paid + (split ? path[1].paid : 0n);
    const received = path.at(-1).received + (split ? path[0].received : 0n);
    const gasAdjusted = debt ? (from === "USDC.e" ? paid + gas.forecastUsdc : paid)
      : (to === "USDC.e" ? received - gas.forecastUsdc : received);
    routes.push({ id: key(path), split, paid, received, gasAdjusted, gas, path });
  }
  const start = await legs(ctx.batch, first);
  const second = [];
  const halves = [];
  let rejected = 0;
  for (const [i, job] of first.entries()) {
    const leg = start[i];
    if (!leg) { rejected++; continue; }
    if (job.split) halves.push(leg);
    else if (!job.mid) add([leg]);
    else for (const pool of job.next) second.push({ pool, leg, side,
      from: debt ? from : job.mid, amount: debt ? leg.paid : leg.received });
  }
  const finish = await legs(ctx.batch, second);
  for (const [i, leg] of finish.entries()) {
    if (!leg) { rejected++; continue; }
    add(debt ? [leg, second[i].leg] : [second[i].leg, leg]);
  }
  for (const [i, a] of halves.entries()) for (const b of halves.slice(i + 1)) {
    if (a.address !== b.address && (debt ? a.received + b.received : a.paid + b.paid) === amount) add([a, b], true);
  }
  routes.sort((a, b) => Number(debt ? a.gasAdjusted - b.gasAdjusted : b.gasAdjusted - a.gasAdjusted));
  return { order, assets, ranking: (debt ? from : to) === "USDC.e" ? "after forecast gas" : "gross",
    rejectedLegs: rejected, best: routes[0] ?? null, alternatives: routes.slice(1) };
}

// Cap the purchase, then independently price the exact debt for that
// quantity and its sale. Never sell back into the source pool.
async function spreads(ctx, options) {
  const from = "USDC.e";
  const buys = [];
  for (const to of symbols.slice(1)) {
    const pairs = between(ctx.pools, from, to);
    if (pairs.length < 2) continue;
    for (const pool of pairs) for (const amount of options.amounts) buys.push({ pool, from, to, amount, pairs });
  }
  const quantities = await legs(ctx.batch, buys);
  const jobs = [], sales = [];
  for (const [i, buy] of buys.entries()) {
    if (!quantities[i]) continue;
    const amount = quantities[i].received;
    const debt = jobs.push({ ...buy, side: "out", amount }) - 1;
    for (const pool of buy.pairs) if (pool.address !== buy.pool.address) {
      const sale = jobs.push({ pool, from: buy.to, amount }) - 1;
      sales.push({ debt, sale, cap: buy.amount });
    }
  }
  const answers = await legs(ctx.batch, jobs);
  const rows = [];
  for (const { debt, sale, cap } of sales) {
    const a = answers[debt], b = answers[sale];
    if (!a || !b || a.paid > cap || a.received !== b.paid) continue;
    const path = [a, b], gas = budget(ctx, path);
    const gross = b.received - a.paid;
    const floor = b.received * (10000n - options.slippage) / 10000n - a.paid;
    const family = a.venue === "uni" && b.venue === "uni" ? "v3" :
      path.some(p => p.venue === "uni") ? "mixed" : "v2";
    const reason = !gas.withinLimit ? "gas limit" : gross <= 0n ? "no gross edge" :
      floor - gas.ceilingUsdc < options.minNet ? "below floor" : "shadow candidate";
    rows.push({ family, id: key(path), cap, path, gross, gas, reason,
      forecastNet: gross - gas.forecastUsdc, floorNet: floor - gas.ceilingUsdc });
  }
  rows.sort((a, b) => Number(b.forecastNet - a.forecastNet));
  return { options, rejectedLegs: [...quantities, ...answers].filter(x => !x).length, rows };
}

// Probe a finite ladder in the first asset of each pair. Depth is the
// largest observed passing size, never extrapolated across unknown ticks.
async function census(ctx) {
  const ladder = ["1", "10", "100", "1000", "10000"];
  const reference = between(ctx.pools, "USDC.e", "WETH").find(p => p.venue === "quick");
  function scale(pool, size) {
    // Only WETH/WPOL lacks a stable first asset. Use its same-block
    // conversion for the ladder, never a hard-coded ETH price.
    if (pool.a === "WETH") {
      if (!reference) throw Error("Missing WETH reference");
      return parseUnits(size, 6) * reference.quote / reference.base;
    }
    return parseUnits(size, assets[pool.a].decimals);
  }
  const jobs = ctx.pools.flatMap(pool => ladder.map(size => ({ pool, from: pool.a, amount: scale(pool, size) })));
  const values = await legs(ctx.batch, jobs);
  const ranked = ctx.pools.map((pool, i) => {
    const samples = values.slice(i * ladder.length, (i + 1) * ladder.length);
    const depth = {};
    for (const bps of [1, 5, 10]) depth[bps] = samples.filter(x => x && x.impactBps <= bps).at(-1)?.paid ?? 0n;
    const level = samples.findLastIndex(x => x && x.impactBps <= 5);
    return { ...pool, depth, level, successes: samples.filter(Boolean).length, probes: ladder.length };
  });
  ranked.sort((a, b) => b.successes - a.successes || b.level - a.level);
  return { assets, ladder, discovered: ctx.found, active: ranked.length, ranked,
    shortlist: ranked.filter(p => p.depth[10]).slice(0, 20).map(p => p.address) };
}

module.exports = { quote, spreads, census };
