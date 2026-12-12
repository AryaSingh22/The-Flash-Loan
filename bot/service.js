const { createServer } = require("node:http");
const { randomUUID } = require("node:crypto");
const { request } = require("./market");

function json(value) {
  return JSON.stringify(value, (_, v) => typeof v === "bigint" ? String(v) : v);
}

// Loopback pilot. Keep credentials out of URLs, traces and access logs.
function service(credentials, fetchQuote, audit, limit = 10) {
  const clients = new Map();
  for (const entry of (credentials ?? "").split(",")) {
    const match = /^([a-zA-Z0-9_-]{1,40}):([a-zA-Z0-9_-]{32,128})$/.exec(entry);
    if (!match || clients.has("Bearer " + match[2])) throw Error("Invalid QUOTE_CLIENTS");
    clients.set("Bearer " + match[2], { name: match[1], traces: new Map(), used: 0 });
  }
  let busy = false;
  const server = createServer({ requestTimeout: 10000, headersTimeout: 5000 }, async (req, res) => {
    const start = Date.now(), id = randomUUID();
    const client = clients.get(req.headers.authorization);
    function send(status, body) {
      try { audit({ id, at: start, client: client?.name, status, elapsedMs: Date.now() - start }); }
      catch { status = 503; body = { error: "Audit unavailable" }; }
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff" });
      res.end(json(body));
    }
    if (!client) return send(401, { error: "Unauthorized" });
    if (!client.reset || start >= client.reset) { client.reset = start + 60000; client.used = 0; }
    if (++client.used > limit) return send(429, { error: "Quota exceeded" });
    if (req.method !== "GET") return send(405, { error: "Read only" });
    let order;
    try {
      const { pathname, searchParams: q } = new URL(req.url, "http://localhost");
      if (pathname === "/v1/trace") {
        const trace = client.traces.get(q.get("id"));
        return trace ? send(200, { ...trace, archived: true }) : send(404, { error: "Unknown trace" });
      }
      if (pathname !== "/v1/quote") return send(404, { error: "Unknown endpoint" });
      order = request(q.get("from"), q.get("to"), q.get("amount"), q.get("side") ?? "in");
    } catch { return send(400, { error: "Invalid pair, side or quantity" }); }
    if (busy) return send(503, { error: "Busy" });
    busy = true;
    try {
      const result = await fetchQuote(order);
      if (result.historical || !(result.expiresAt * 1000 > Date.now())) throw Error("Expired");
      const trace = { id, ...result };
      client.traces.set(id, trace);
      if (client.traces.size > 32) client.traces.delete(client.traces.keys().next().value);
      send(result.best ? 200 : 422, trace);
    } catch { send(503, { error: "Fresh quote unavailable" }); }
    finally { busy = false; }
  });
  server.maxConnections = 32;
  return server;
}

module.exports = { service, json };
