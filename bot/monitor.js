const { JsonRpcProvider, parseUnits } = require("ethers");
const { atHead } = require("./pools");
const { evaluate, report } = require("./strategy");

// WebSocket notifications wake a single consumer. HTTP provides canonical
// headers and catches up after missed messages, reconnects and chain changes.
function headFeed(url, signal) {
  let ws, retry, timer, wake, queued = false, attempts = 0;
  function notify() {
    queued = true;
    wake?.();
  }
  function connect() {
    if (signal.aborted) return;
    const socket = ws = new WebSocket(url);
    socket.onopen = () => {
      socket.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_subscribe", params: ["newHeads"] }));
    };
    socket.onmessage = event => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.error) socket.close();
        if (msg.params?.result?.hash) {
          if (attempts || !socket.receiving) console.log("New block notifications connected");
          socket.receiving = true;
          attempts = 0;
          notify();
        }
      } catch { socket.close(); }
    };
    socket.onerror = () => socket.close();
    socket.onclose = () => {
      if (!signal.aborted) retry = setTimeout(connect, Math.min(30_000, 1000 * 2 ** attempts++));
    };
  }
  function close() {
    clearTimeout(retry);
    if (ws) {
      ws.onclose = null;
      ws.close();
    }
    notify();
  }
  signal.addEventListener("abort", close, { once: true });
  if (url) connect();
  return {
    async next() {
      if (!queued && !signal.aborted) {
        await new Promise(resolve => {
          wake = resolve;
          timer = setTimeout(resolve, url && ws?.readyState === 1 ? 6000 : 2000);
        });
        clearTimeout(timer);
        wake = undefined;
      }
      queued = false;
    },
  };
}

function validateEndpoint(url, scheme) {
  if (!url?.startsWith(scheme + "://")) throw Error("Expected " + scheme + " endpoint");
  return url;
}

// Find the earliest replacement block. Do not discard the stored tail until
// the replacement snapshot has been read and can be committed atomically.
async function resumeHeight(provider, journal, head, previous) {
  const last = journal?.last() ?? (previous && { height: previous.block.number, hash: previous.block.hash });
  if (!last) return head.number;
  if (head.number < last.height) throw Error("RPC is behind recorded history");
  if (last.hash === head.hash) return head.number + 1;
  if (last.height + 1 === head.number && last.hash === head.parentHash) return head.number;
  if (!journal) return head.number;
  for (let height = last.height; height >= last.height - 128; height--) {
    const hash = journal.hash(height);
    if (!hash) return height + 1;
    if ((await provider.getBlock(height))?.hash === hash) return height + 1;
  }
  throw Error("No common ancestor within 128 blocks");
}

async function monitor(market, options, journal, historyCount = 0, limit = Infinity) {
  const env = process.env;
  const urls = [...new Set([env.POLYGON_RPC_URL, env.POLYGON_FALLBACK_URL].filter(Boolean))];
  if (!urls.length) throw Error("Set POLYGON_RPC_URL");
  const tip = parseUnits(env.HISTORY_TIP_GWEI ?? "30", "gwei");
  if (tip < 0n) throw Error("HISTORY_TIP_GWEI must be nonnegative");
  const verify = env.VERIFY_RPC === "yes";
  if (!["yes", "no"].includes(env.VERIFY_RPC ?? "no")) throw Error("Invalid VERIFY_RPC");
  if (verify && urls.length < 2) throw Error("Set two independent RPCs for VERIFY_RPC");
  const providers = urls.map(url => new JsonRpcProvider(validateEndpoint(url, "https"), 137, { cacheTimeout: -1 }));
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const feed = headFeed(!historyCount && env.POLYGON_WS_URL && validateEndpoint(env.POLYGON_WS_URL, "wss"), controller.signal);
  let previous, index = 0, failures = 0, end, recorded = 0;
  try {
    while (!controller.signal.aborted) {
      const provider = providers[index];
      try {
        const head = await provider.getBlock("latest");
        if (!head) throw Error("Missing chain head");
        let start = await resumeHeight(provider, journal, head, previous);
        if (historyCount) {
          end ??= head.number;
          if (!journal.last()) start = end - historyCount + 1;
          else start = Math.max(start, end - historyCount + 1);
        } else if (start < head.number - 127 && start > (journal?.last()?.height ?? 0)) {
          start = head.number - 127;
        }
        for (let n = start; n <= (end ?? head.number) && !controller.signal.aborted; n++) {
          const block = n === head.number ? head : await provider.getBlock(n);
          if (!block || block.number !== n) throw Error("Missing block");
          const historical = historyCount || n !== head.number;
          const arrived = Date.now();
          const [state, quote, witness] = await Promise.all([
            atHead(provider, market, block, previous),
            historical ? { maxFeePerGas: block.baseFeePerGas * 2n + tip, maxPriorityFeePerGas: tip }
              : provider.getFeeData(),
            verify ? providers[1 - index].getBlock(n) : undefined,
          ]);
          if (verify && witness?.hash !== block.hash) throw Error("RPC disagreement");
          state.observation = { arrived, rpc: index, verified: verify };
          const fees = { baseFeePerGas: block.baseFeePerGas, maxFeePerGas: quote.maxFeePerGas,
            maxPriorityFeePerGas: quote.maxPriorityFeePerGas, gasPrice: quote.gasPrice, historical: Boolean(historical) };
          const started = performance.now();
          const result = evaluate(state, market, options, fees);
          if (journal?.save(state, fees, options, result, performance.now() - started, market)) recorded++;
          previous = state;
          if (!historyCount) report(result, market);
          if (recorded >= limit) return;
        }
        if (historyCount) break;
        failures = 0;
      } catch (error) {
        index = (index + 1) % providers.length;
        previous = undefined;
        console.error("Feed error", error.shortMessage ?? error.code ?? "inconsistent block data");
        if (++failures >= Math.max(3, providers.length)) throw Error("Unable to synchronize market data");
      }
      await feed.next();
    }
  } finally {
    controller.abort();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    for (const provider of providers) provider.destroy();
  }
}

module.exports = { headFeed, resumeHeight, monitor };
