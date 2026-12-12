const { formatUnits } = require("ethers");
const { isDeepStrictEqual } = require("node:util");
const { unpack, gasInUsdc } = require("./pools");
const { evaluate } = require("./strategy");
const { fill } = require("./replay");
const { effectivePrice, units } = require("./economics");
const { fingerprint } = require("./journal");

const usd = value => formatUnits(value, 6);

// Sync events from the same transaction must be applied together. The
// intermediate state of a multi-hop swap is not a separate opportunity.
function* boundaries(previous, frame, market) {
  if (!previous || !frame.events?.length) return;
  const data = previous.state.results.slice();
  for (const [i, event] of frame.events.entries()) {
    data[event.pool] = event.data + "0".repeat(64);
    if (frame.events[i + 1]?.tx === event.tx) continue;
    yield { tx: event.tx, state: unpack(market, frame.state.block, data.slice()),
      last: i === frame.events.length - 1 };
  }
}

function scenario(delay, stress) {
  let day, volume = 0n, net = 0n, failedGas = 0n;
  const queue = [];
  const counts = { filled: 0, reverted: 0, unpriced: 0, missed: 0 };
  return {
    enqueue(signal, record) { queue.push({ signal, record }); },
    advance(frame, gap) {
      const { state, fees } = frame;
      if (gap) { counts.unpriced += queue.length; queue.length = 0; }
      if (!queue.length || queue[0].signal.block + delay > state.block.number) return;
      const { signal, record } = queue.shift();
      const current = Math.floor(state.block.timestamp / 86400);
      if (day !== current) { day = current; volume = 0n; }
      const cap = signal.tx.maxFeePerGas ?? signal.tx.gasPrice;
      if (fees.baseFeePerGas > cap) { counts.missed++; return; }
      const outcome = fill(signal, state, frame.market, fees, volume);
      counts[outcome.status]++;
      if (outcome.status === "unpriced") return;
      const success = outcome.status === "filled";
      const hardCost = gasInUsdc(state.lender, signal.tx.gasLimit * cap);
      const price = effectivePrice({ ...signal.tx, baseFeePerGas: fees.baseFeePerGas });
      const paid = stress ? 2n * hardCost : gasInUsdc(state.lender, units[signal.kind] * price);
      const realized = outcome.net + hardCost - paid;
      if (success) volume += signal.plan.amount;
      else failedGas += paid;
      net += realized;
      if (stress) record.stress += realized;
      else record.forecast += realized;
    },
    result(overhead) {
      return { ...counts, pending: queue.length, failedGas: usd(failedGas), afterOverhead: usd(net - overhead) };
    },
  };
}

// Deterministic day-block bootstrap of the mean daily stress result.
// Report a lower bound only for a complete, sufficiently populated holdout.
function lowerBound(days) {
  let seed = 137;
  const means = [];
  for (let i = 0; i < 2000; i++) {
    let total = 0n;
    for (let j = 0; j < days.length; j++) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      total += days[Math.floor(seed * days.length / 2 ** 32)];
    }
    means.push(total / BigInt(days.length));
  }
  return means.sort((a, b) => Number(a - b))[99];
}

function scorecard(frames, market, options, overhead = 0n) {
  if (overhead < 0n) throw Error("Negative daily cost");
  const seen = new Set(), positive = new Set(), latency = [], days = new Map();
  const forecast = scenario(1, false), stress = scenario(2, true);
  const tx = { observed: 0, intermediateSignals: 0, nextUpdateTests: 0, survived: 0 };
  const reasons = { noGrossEdge: 0, belowFloor: 0, persistent: 0, selected: 0 };
  const routes = new Map();
  let previous, lastSignal, first, last, firstTime, lastTime, blocks = 0, gaps = 0, verified = 0, live = 0;
  let repriced = 0, consistentOptions = true, lastRecorded = null;
  for (const frame of frames) {
    const { state, fees, metadata = {}, elapsed } = frame;
    const { number, timestamp, parentHash } = state.block;
    const gap = previous && (number !== last + 1 || previous.state.block.hash !== parentHash);
    if (gap) gaps++;
    if (metadata.tokens && metadata.tokens.join() !== [market.usdc, market.wpol, market.weth, market.dai].join()) {
      throw Error("Journal token mismatch");
    }
    first ??= number;
    firstTime ??= timestamp;
    last = number;
    lastTime = timestamp;
    blocks++;
    if (metadata.verified) verified++;
    if (metadata.recorded) lastRecorded = metadata.recorded;
    if (consistentOptions && !isDeepStrictEqual(frame.recordedOptions, options)) consistentOptions = false;
    if (metadata.arrived && !fees.historical) live++;
    if (Number.isFinite(elapsed)) latency.push(elapsed);
    const day = Math.floor(timestamp / 86400);
    if (!days.has(day)) days.set(day, { day, signals: 0, forecast: -overhead, stress: -overhead });
    const record = days.get(day);
    const context = { state, fees, market };
    forecast.advance(context, gap);
    stress.advance(context, gap);
    if (!gap) {
      for (const boundary of boundaries(previous, frame, market)) {
        tx.observed++;
        if (lastSignal) {
          tx.nextUpdateTests++;
          if (fill(lastSignal, boundary.state, market, fees, 0n).status === "filled") tx.survived++;
          lastSignal = null;
        }
        if (!boundary.last && evaluate(boundary.state, market, options, fees).eligible) tx.intermediateSignals++;
      }
    }
    const hash = frame.fingerprint ?? fingerprint(state.results);
    const fresh = !seen.has(hash);
    seen.add(hash);
    // A repeated snapshot cannot generate a new submission. The optimal
    // gross floor stays fixed because every candidate uses the same cap.
    if (previous?.hash === hash) {
      const cap = fees.maxFeePerGas ?? fees.gasPrice;
      const cost = gasInUsdc(state.lender, previous.gasLimit * cap);
      previous.eligible = previous.floor - cost >= options.minNet;
      previous.state = state;
      lastSignal = null;
      repriced++;
      if (previous.eligible) reasons.persistent++;
      else if (positive.has(hash)) reasons.belowFloor++;
      else reasons.noGrossEdge++;
      continue;
    }
    const decision = evaluate(state, market, options, fees);
    if (fresh) for (const c of decision.candidates) {
      const id = c.route + "/" + usd(c.amount);
      if (!routes.has(id)) routes.set(id, { id, states: 0, positive: 0, eligible: 0, bestGross: null });
      const row = routes.get(id);
      const gross = c.output - c.repayment;
      row.states++;
      if (gross > 0n) { row.positive++; positive.add(hash); }
      if (c.eligible) row.eligible++;
      if (row.bestGross === null || gross > row.bestGross) row.bestGross = gross;
    }
    lastSignal = null;
    if (!decision.eligible) {
      if (decision.candidates.some(c => c.output > c.repayment)) reasons.belowFloor++;
      else reasons.noGrossEdge++;
    } else if (!fresh || previous?.eligible) reasons.persistent++;
    else {
      reasons.selected++;
      record.signals++;
      forecast.enqueue(decision, record);
      stress.enqueue(decision, record);
      lastSignal = decision;
    }
    previous = { state, hash, eligible: decision.eligible, gasLimit: decision.tx.gasLimit,
      floor: decision.floorNet + decision.gasBudget };
  }
  if (!blocks) throw Error("No observations");
  const span = last - first + 1;
  const dailyCost = overhead * BigInt(days.size);
  const one = forecast.result(dailyCost), two = stress.result(dailyCost);
  const daily = [...days.values()];
  const holdout = daily.slice(-15, -1); // omit the final, potentially partial UTC day
  const signals = holdout.reduce((n, d) => n + d.signals, 0);
  const complete = lastTime - firstTime >= 30 * 86400 && blocks / span >= 0.999 &&
    live === blocks && verified === blocks && consistentOptions && !gaps && !two.unpriced && !two.pending && signals >= 100;
  const bound = complete ? usd(lowerBound(holdout.map(d => d.stress))) : null;
  latency.sort((a, b) => a - b);
  const quantile = p => latency[Math.ceil(latency.length * p) - 1] ?? null;
  return { version: 4, mode: "research only", options, first, last, blocks, gaps, verified, live,
    coverage: blocks / span, repriced, uniqueStates: seen.size, grossPositiveStates: positive.size,
    evaluationMs: { p50: quantile(.5), p95: quantile(.95), p99: quantile(.99) },
    tx, reasons, dailyCost: usd(overhead), nextBlock: one, twoBlocksDoubleCeiling: two,
    lastRecorded, holdout: { signals, consistentOptions, lower95DailyStress: bound },
    days: daily.map(d => ({ ...d, forecast: usd(d.forecast), stress: usd(d.stress) })),
    routes: [...routes.values()].map(r => ({ ...r, bestGross: usd(r.bestGross) })) };
}

module.exports = { boundaries, scorecard, lowerBound };
