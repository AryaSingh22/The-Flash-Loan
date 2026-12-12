const { request } = require("./market");

// Offline full-fill comparison only. Each participant must receive at least
// its stated limit and its own externally observed alternative. No settlement,
// fees, rewards or invented valuation between unlike tokens.
function match(orders, timestamp) {
  if (!Array.isArray(orders) || orders.length > 500 || !Number.isSafeInteger(timestamp) || timestamp <= 0) {
    throw Error("Invalid intent batch");
  }
  const ids = new Set();
  const book = orders.map(({ id, from, to, sell, minimum, alternative, expiry }) => {
    if (!/^[a-z0-9_-]{1,64}$/i.test(id) || typeof id !== "string" || ids.has(id) ||
        !Number.isSafeInteger(expiry)) throw Error("Invalid order identity or expiry");
    ids.add(id);
    const amount = request(from, to, sell).amount;
    const limit = request(from, to, minimum, "out").amount;
    const baseline = request(from, to, alternative, "out").amount;
    return { id, from, to, amount, limit, baseline, expiry };
  });
  const matches = [], used = new Set();
  const live = book.filter(o => o.expiry > timestamp);
  const fill = (a, b) => ({ id: a.id, received: b.amount, asset: a.to, improvement: b.amount - a.baseline });
  for (const a of live) {
    if (used.has(a)) continue;
    const b = live.find(o => !used.has(o) && o.from === a.to && o.to === a.from &&
      o.amount >= a.limit && o.amount >= a.baseline && a.amount >= o.limit && a.amount >= o.baseline);
    if (!b) continue;
    matches.push([fill(a, b), fill(b, a)]);
    used.add(a);
    used.add(b);
  }
  return { timestamp, matches, expired: book.length - live.length, unmatched: live.length - used.size };
}

module.exports = { match };
