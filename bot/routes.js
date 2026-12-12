// Explicit V2 routes let the same evaluator price a new signal and reprice
// its original venues later, without switching to a better route in hindsight.
function routes(pools, market, strategy) {
  const { usdc, weth, dai } = market;
  const result = [];
  const get = (a, b) => pools.get(a + b) ?? [];
  for (const token of [weth, dai]) {
    const other = token === dai ? weth : dai;
    const label = token === dai ? "DAI" : "WETH";
    if (strategy !== "two-pool") {
      const legs = [get(usdc, token), get(token, other), get(other, usdc)];
      if (legs.every(leg => leg.length)) result.push({
        kind: "triangle", name: "triangle/" + label, daiFirst: token === dai, legs,
      });
    }
    if (strategy !== "triangle") {
      for (const source of get(usdc, token)) {
        const sale = get(token, usdc).find(pool => pool.router !== source.router);
        if (sale) result.push({
          kind: "two-pool", token, name: "two-pool/" + label + "/" + (source.router === market.quick ? "quick" : "sushi"),
          legs: [[source], [sale]],
        });
      }
    }
  }
  return result;
}

function amountOut(pool, input) {
  const adjusted = input * 997n;
  return adjusted * pool.output / (pool.input * 1000n + adjusted);
}

function amountIn(pool, output) {
  if (output <= 0n || output >= pool.output) return null;
  return pool.input * output * 1000n / ((pool.output - output) * 997n) + 1n;
}

function price(route, amount, slippage, locked) {
  const routers = [], minOut = [];
  let output = amount, borrow;
  let repayment = (amount * 1000n + 996n) / 997n;
  for (const [i, leg] of route.legs.entries()) {
    if (i === 0 && route.kind === "two-pool") {
      const source = leg[0];
      borrow = locked?.borrow ?? amountOut(source, amount);
      if (!borrow || borrow >= source.output) return null;
      repayment = amountIn(source, borrow);
      if (repayment > amount) return null;
      output = borrow;
      routers.push(source.router);
      continue;
    }
    let best = 0n, selected;
    for (const pool of leg) {
      if (locked?.routers && locked.routers[i] !== pool.router) continue;
      const out = amountOut(pool, output);
      if (out > best) { best = out; selected = pool.router; }
    }
    const floor = best * (10_000n - slippage) / 10_000n;
    if (!floor) return null;
    const required = locked?.routers ? locked.minOut[i] : locked?.minOut;
    if (required !== undefined && best < required) return null;
    minOut.push(floor);
    routers.push(selected);
    output = best;
  }
  return { routers, output, repayment, minOut, borrow };
}

function sqrt(n) {
  if (n < 2n) return n;
  let x = 1n << BigInt(Math.ceil(n.toString(2).length / 2));
  for (;;) {
    const next = (x + n / x) / 2n;
    if (next >= x) return x;
    x = next;
  }
}

// Each fixed sequence composes to A*x/(B+C*x) before integer rounding.
// Solve its marginal output = marginal debt after slippage. Check nearby
// integer candidates and the configured sizes with exact V2 arithmetic.
function sizes(book, options, available) {
  if (options.sizing === "fixed") return options.amounts;
  const values = new Set(options.amounts);
  const cap = options.amounts.reduce((a, b) => a > b ? a : b);
  const min = 1_000_000n;
  values.add(min);
  for (const route of book) {
    const triangle = route.kind === "triangle";
    const max = triangle && available <= cap ? available - 1n : cap;
    if (max < min) continue;
    values.add(max);
    function visit(i, a, b, c) {
      if (i < route.legs.length) {
        for (const pool of route.legs[i]) {
          const factor = pool.input * 1000n;
          visit(i + 1, a * 997n * pool.output, b * factor, c * factor + a * 997n);
        }
        return;
      }
      const marginal = a * b * (10_000n - options.slippage) * (triangle ? 997n : 1000n);
      const peak = (sqrt(marginal / 10_000_000n) - b) / c;
      if (peak < min || peak > max) return;
      for (const delta of [-1000n, -1n, 0n, 1n, 1000n]) {
        const x = peak + delta;
        if (x >= min && x <= max) values.add(x);
      }
    }
    visit(0, 1n, 1n, 0n);
  }
  return [...values].sort((a, b) => Number(a - b));
}

module.exports = { routes, price, sizes, amountIn, amountOut };
