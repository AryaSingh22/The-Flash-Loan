const { DatabaseSync } = require("node:sqlite");
const { mkdirSync } = require("node:fs");
const { dirname } = require("node:path");
const { createHash } = require("node:crypto");
const { unpack } = require("./pools");
const { fill } = require("./replay");

function encode(value) {
  return JSON.stringify(value, (_, v) => typeof v === "bigint" ? v + "n" : v);
}

function decode(value) {
  return JSON.parse(value, (_, v) => typeof v === "string" && /^-?\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v);
}

function fingerprint(results) {
  // Ignore the trailing blockTimestampLast word in getReserves.
  return createHash("sha256").update(encode(results.map(v => v?.slice(0, 130).toLowerCase()))).digest("hex");
}

// One transaction per block. Only market data and decisions are persisted.
// A new canonical branch invalidates every descendant of the previous branch.
class Journal {
  constructor(path, readOnly = false) {
    if (!readOnly && path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path, { readOnly });
    if (readOnly) return;
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS blocks (
        height INTEGER PRIMARY KEY, hash TEXT UNIQUE NOT NULL, parent TEXT NOT NULL,
        timestamp INTEGER NOT NULL, source TEXT NOT NULL, reserves TEXT NOT NULL, fees TEXT NOT NULL,
        options TEXT NOT NULL, decision TEXT NOT NULL, candidates TEXT NOT NULL, elapsed_ms REAL NOT NULL
      );
      CREATE TABLE IF NOT EXISTS reports (
        id INTEGER PRIMARY KEY, created TEXT DEFAULT CURRENT_TIMESTAMP, options TEXT, results TEXT
      );
      CREATE TABLE IF NOT EXISTS outcomes (
        height INTEGER PRIMARY KEY, day INTEGER, volume INTEGER, status TEXT, net INTEGER
      );
      CREATE TABLE IF NOT EXISTS observations (
        height INTEGER PRIMARY KEY, fingerprint TEXT, events TEXT, metadata TEXT
      );
      CREATE INDEX IF NOT EXISTS outcomes_day ON outcomes(day, height);
    `);
  }

  last() {
    return this.db.prepare("SELECT height, hash FROM blocks ORDER BY height DESC LIMIT 1").get();
  }

  hash(number) {
    return this.db.prepare("SELECT hash FROM blocks WHERE height = ?").get(number)?.hash;
  }

  save(state, fees, options, result, elapsed, market) {
    const { block, results, source } = state;
    if (this.hash(block.number) === block.hash) return false;
    const { candidates, comparison, ...decision } = result;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const parent = this.hash(block.number - 1);
      if (parent && parent !== block.parentHash) throw Error("Reconcile the fork before recording this block");
      this.db.prepare("DELETE FROM blocks WHERE height >= ?").run(block.number);
      this.db.prepare("DELETE FROM outcomes WHERE height >= ?").run(block.number);
      this.db.prepare("DELETE FROM observations WHERE height >= ?").run(block.number);
      const metadata = { ...state.observation, version: 4, recorded: Date.now(),
        tokens: market && [market.usdc, market.wpol, market.weth, market.dai] };
      this.db.prepare("INSERT INTO observations VALUES (?, ?, ?, ?)").run(
        block.number, fingerprint(results), encode(state.events ?? null), encode(metadata)
      );
      if (market) {
        const day = Math.floor(block.timestamp / 86400);
        const prior = this.db.prepare("SELECT volume FROM outcomes WHERE day = ? ORDER BY height DESC LIMIT 1").get(day);
        let volume = BigInt(prior?.volume ?? 0);
        const last = this.db.prepare("SELECT height,decision FROM blocks ORDER BY height DESC LIMIT 1").get();
        const signal = last && decode(last.decision);
        let outcome = { status: "idle", net: 0n };
        if (signal?.eligible) {
          outcome = last.height === block.number - 1 ? fill(signal, state, market, fees, volume)
            : { status: "unpriced", net: 0n };
          if (outcome.status === "filled") volume += signal.plan.amount;
        }
        this.db.prepare("INSERT INTO outcomes VALUES (?, ?, ?, ?, ?)").run(
          block.number, day, volume, outcome.status, outcome.net
        );
      }
      this.db.prepare("INSERT INTO blocks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        block.number, block.hash, block.parentHash, block.timestamp, source, encode(results),
        encode(fees), encode(options), encode(decision), encode(candidates), elapsed
      );
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  *frames(market, detailed = false) {
    // Read bounded pages inside one snapshot even if recording is still running.
    const include = detailed && this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='observations'").get();
    const page = this.db.prepare(`SELECT height,hash,parent,timestamp,reserves,fees,elapsed_ms
      ${detailed ? ",options" : ""}
      ${include ? ",fingerprint,events,metadata" : ""} FROM blocks
      ${include ? "LEFT JOIN observations USING(height)" : ""}
      WHERE height > ? ORDER BY height LIMIT 256`);
    let height = -1;
    this.db.exec("BEGIN");
    try {
      for (;;) {
        const rows = page.all(height);
        if (!rows.length) break;
        for (const row of rows) {
          height = row.height;
          const block = { number: height, hash: row.hash, parentHash: row.parent, timestamp: row.timestamp };
          const results = decode(row.reserves);
          const frame = { state: unpack(market, block, results), fees: decode(row.fees) };
          if (detailed) {
            frame.fingerprint = row.fingerprint ?? fingerprint(results);
            frame.events = row.events ? decode(row.events) : null;
            frame.metadata = row.metadata ? decode(row.metadata) : {};
            frame.recordedOptions = decode(row.options);
            frame.elapsed = row.elapsed_ms;
          }
          yield frame;
        }
      }
    } finally {
      this.db.exec("COMMIT");
    }
  }

  stats() {
    const row = this.db.prepare(`
      SELECT count(*) blocks, min(height) firstBlock, max(height) lastBlock,
        sum(json_array_length(candidates)) quotes, sum(json_extract(decision,'$.eligible')) signals,
        sum(source='sync') incrementalBlocks, round(avg(elapsed_ms),3) meanEvaluationMs
      FROM blocks`).get();
    const paper = this.db.prepare(`
      SELECT count(*) observations, coalesce(sum(status='filled'),0) filled,
        coalesce(sum(status='reverted'),0) reverted, coalesce(sum(status='unpriced'),0) unpriced,
        round(coalesce(total(net),0)/1000000,6) modeledNetUsdc FROM outcomes`).get();
    return { ...row, gaps: row.blocks ? row.lastBlock - row.firstBlock + 1 - row.blocks : 0, paper };
  }

  recordReport(options, report) {
    this.db.prepare("INSERT INTO reports(options, results) VALUES (?, ?)").run(encode(options), encode(report));
  }

  close() { this.db.close(); }
}

module.exports = { Journal, fingerprint };
