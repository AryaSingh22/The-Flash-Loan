const { existsSync, mkdirSync, appendFileSync } = require("node:fs");
const { JsonRpcProvider, parseUnits, FetchRequest } = require("ethers");
const { settings, polygon } = require("./strategy");
const { request, pinned } = require("./market");
const { quote, spreads, census } = require("./search");
const { service, json } = require("./service");

async function main(mode, ...args) {
  if (mode === "intents") {
    const { timestamp, orders } = JSON.parse(require("node:fs").readFileSync(args[0], "utf8"));
    console.log(json(require("./intents").match(orders, timestamp)));
    return;
  }
  // The pilot server runs in a dedicated environment. Do not load a
  // developer's local signer configuration into a long-running service.
  if (mode !== "service" && existsSync(".env")) process.loadEnvFile();
  const env = process.env;
  if (mode === "service" && env.POLYGON_PRIVATE_KEY) throw Error("Run without signing credentials");
  if (!["yes", "no"].includes(env.VERIFY_RPC ?? "no")) throw Error("Invalid VERIFY_RPC");
  if (mode === "scorecard") {
    const { Journal } = require("./journal");
    const { scorecard } = require("./scorecard");
    const journal = new Journal(env.JOURNAL_PATH || "data/polygon.sqlite", true);
    try {
      const overhead = parseUnits(env.DAILY_COST_USDC ?? "0", 6);
      console.log(json(scorecard(journal.frames(polygon, true), polygon, settings(env), overhead)));
    } finally { journal.close(); }
    return;
  }
  const height = env.RESEARCH_BLOCK ? Number(env.RESEARCH_BLOCK) : undefined;
  if (height !== undefined && (!Number.isSafeInteger(height) || height < 1 || mode === "service")) {
    throw Error("Invalid RESEARCH_BLOCK");
  }
  const tip = parseUnits(env.HISTORY_TIP_GWEI ?? "30", "gwei");
  if (tip < 0n) throw Error("Invalid tip");
  const providers = [];
  function connect(url) {
    if (!url?.startsWith("https://")) throw Error("Set an HTTPS Polygon RPC");
    const rpc = new FetchRequest(url);
    rpc.timeout = 10000;
    const provider = new JsonRpcProvider(rpc, 137, { cacheTimeout: -1 });
    providers.push(provider);
    return provider;
  }
  try {
    const provider = connect(env.POLYGON_RPC_URL);
    const witness = env.VERIFY_RPC === "yes" ? connect(env.POLYGON_FALLBACK_URL) : undefined;
    if (witness && env.POLYGON_RPC_URL === env.POLYGON_FALLBACK_URL) throw Error("Choose independent RPCs");
    const run = work => pinned(provider, ctx => work({ ...ctx, tip }), { height, witness });
    const fetchQuote = order => run(ctx => quote(ctx, order));
    if (mode === "service") {
      mkdirSync("data", { recursive: true });
      const server = service(env.QUOTE_CLIENTS, fetchQuote, line =>
        appendFileSync("data/quote-audit.jsonl", json(line) + "\n", { mode: 0o600 }));
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.once("close", resolve);
        server.listen(8787, "127.0.0.1", () => console.log("Quote service on http://127.0.0.1:8787"));
        for (const name of ["SIGINT", "SIGTERM"]) process.once(name, () => server.close());
      });
    } else if (mode === "quote") console.log(json(await fetchQuote(request(...args))));
    else if (mode === "census") console.log(json(await run(census)));
    else if (mode === "shadow") console.log(json(await run(ctx => spreads(ctx, settings(env)))));
    else throw Error("Unknown mode");
  } finally { for (const provider of providers) provider.destroy(); }
}

main(...process.argv.slice(2)).catch(error => {
  console.error(error.code ?? (error.message.length <= 80 && !error.message.includes("://") ? error.message : "Research failed"));
  process.exitCode = 1;
});
