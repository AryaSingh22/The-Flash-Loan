// Independent single calls bypass discovery batching and the search engine.
const { Contract, JsonRpcProvider } = require("ethers");
const { strict: assert } = require("node:assert");
const { existsSync } = require("node:fs");
const { polygon } = require("../bot/strategy");
const { pinned, legs } = require("../bot/market");

async function main() {
  if (existsSync(".env")) process.loadEnvFile();
  if (!process.env.POLYGON_RPC_URL?.startsWith("https://")) throw Error("Expected HTTPS RPC");
  const provider = new JsonRpcProvider(process.env.POLYGON_RPC_URL, 137, { cacheTimeout: -1 });
  try {
    const block = await provider.getBlock(process.env.RESEARCH_BLOCK ? Number(process.env.RESEARCH_BLOCK) : "latest");
    const opts = { blockTag: block.number };
    const path = [polygon.usdc, polygon.weth];
    const amount = 100_000000n;
    const quoter = new Contract("0x61fFE014bA17989E743c5F6cB21bF9697530B21e", [
      "function quoteExactInputSingle((address,address,uint256,uint24,uint160)) returns(uint256,uint160,uint32,uint256)",
      "function quoteExactOutputSingle((address,address,uint256,uint24,uint160)) returns(uint256,uint160,uint32,uint256)",
    ], provider);
    const result = await pinned(provider, async ctx => {
      const pools = ctx.pools.filter(p => p.a === "USDC.e" && p.b === "WETH" && (p.venue !== "uni" || p.fee === 500));
      assert.equal(pools.length, 3);
      const orders = pools.map(pool => ({ from: "USDC.e", pool, amount }));
      const buys = await legs(ctx.batch, orders);
      const debts = await legs(ctx.batch, orders.map((o, i) => ({ ...o, amount: buys[i].received, side: "out" })));
      for (const [i, pool] of pools.entries()) {
        const expected = buys[i].received;
        const due = debts[i].paid;
        assert.ok(due <= amount);
        if (pool.venue === "uni") {
          const [out] = await quoter.quoteExactInputSingle.staticCall([...path, amount, 500, 0], opts);
          const [input] = await quoter.quoteExactOutputSingle.staticCall([...path, expected, 500, 0], opts);
          assert.equal(out, expected);
          assert.equal(input, due);
        } else {
          const router = new Contract(polygon[pool.venue], [
            "function getAmountsOut(uint256,address[]) view returns(uint256[])",
            "function getAmountsIn(uint256,address[]) view returns(uint256[])",
          ], provider);
          assert.equal((await router.getAmountsOut(amount, path, opts))[1], expected);
          assert.equal((await router.getAmountsIn(expected, path, opts))[0], due);
        }
      }
      return { checks: 2 * pools.length };
    }, { height: block.number });
    assert.equal(result.hash, block.hash);
    console.log(result.checks, "token-unit parity checks passed at", result.number, result.hash);
  } finally { provider.destroy(); }
}

main().catch(error => { console.error(error.code ?? "Parity check failed"); process.exitCode = 1; });
