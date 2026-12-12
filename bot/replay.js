const { formatUnits } = require("ethers");
const { evaluate } = require("./strategy");
const { routes, price } = require("./routes");
const { gasInUsdc } = require("./pools");

// Reprice the exact signed quantities, venue choices and floors one block later.
// No order is sent. Gas is charged at the full transaction budget even on a revert.
function fill(previous, state, market, fees, volume) {
  const { plan, tx, kind } = previous;
  const priceCap = tx.maxFeePerGas ?? tx.gasPrice;
  if (fees.baseFeePerGas != null && fees.baseFeePerGas > priceCap) return { status: "unpriced", net: 0n };
  const cost = gasInUsdc(state.lender, tx.gasLimit * priceCap);
  const route = routes(state.pools, market, kind).find(r => r.name === previous.route);
  const quote = route && price(route, plan.amount, 0n, plan);
  if (!quote || state.block.timestamp > plan.deadline || volume + plan.amount > 100_000_000_000n ||
      (kind === "triangle" && plan.amount >= state.lender[0]) ||
      quote.output - quote.repayment < plan.minProfit) {
    return { status: "reverted", net: -cost };
  }
  return { status: "filled", net: quote.output - quote.repayment - cost };
}

function replay(frames, market, options) {
  const totals = {
    blocks: 0, quotes: 0, signals: 0, filled: 0, reverted: 0, unpriced: 0, gaps: 0,
    pending: 0, firstBlock: null, lastBlock: null, byStrategy: {},
  };
  let previous, hash, day, volume = 0n, net = 0n;
  for (const { state, fees } of frames) {
    const { number, parentHash, timestamp } = state.block;
    if (day !== Math.floor(timestamp / 86400)) {
      day = Math.floor(timestamp / 86400);
      volume = 0n;
    }
    const gap = totals.blocks && (number !== totals.lastBlock + 1 || parentHash !== hash);
    if (gap) totals.gaps++;
    if (previous?.eligible) {
      const group = totals.byStrategy[previous.kind];
      const outcome = gap ? { status: "unpriced", net: 0n } : fill(previous, state, market, fees, volume);
      if (outcome.status === "filled") volume += previous.plan.amount;
      totals[outcome.status]++;
      group[outcome.status]++;
      group.net += outcome.net;
      net += outcome.net;
    }
    previous = evaluate(state, market, options, fees);
    totals.firstBlock ??= number;
    totals.lastBlock = number;
    totals.blocks++;
    totals.quotes += previous.checked;
    hash = state.block.hash;
    if (previous.eligible) {
      totals.signals++;
      const group = totals.byStrategy[previous.kind] ??= { signals: 0, filled: 0, reverted: 0, unpriced: 0, net: 0n };
      group.signals++;
    }
  }
  if (previous?.eligible) totals.pending++;
  for (const group of Object.values(totals.byStrategy)) {
    group.modeledNetUsdc = formatUnits(group.net, 6);
    delete group.net;
  }
  return { ...totals, modeledNetUsdc: formatUnits(net, 6) };
}

module.exports = { fill, replay };
