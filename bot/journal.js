const { DatabaseSync } = require("node:sqlite");
const { mkdirSync } = require("node:fs");
const { dirname } = require("node:path");
const { unpack } = require("./pools");
const { fill } = require("./replay");

function encode(value) {
  return JSON.stringify(value, (_, v) => typeof v === "bigint" ? v + "n" : v);
}

function decode(value) {
  return JSON.parse(value, (_, v) => typeof v === "string" && /^-?\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v);
}

// One transaction per block. Only market data and decisions are persisted.
// A new canonical branch invalidates every descendant of the previous branch.
class Journal {
  constructor(path) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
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

  *frames(market) {
    // Read bounded pages inside one snapshot even if recording is still running.
    const page = this.db.prepare("SELECT height,hash,parent,timestamp,reserves,fees FROM blocks WHERE height > ? ORDER BY height LIMIT 256");
    let height = -1;
    this.db.exec("BEGIN");
    try {
      for (;;) {
        const rows = page.all(height);
        if (!rows.length) break;
        for (const row of rows) {
          height = row.height;
          const block = { number: height, hash: row.hash, parentHash: row.parent, timestamp: row.timestamp };
          yield { state: unpack(market, block, decode(row.reserves)), fees: decode(row.fees) };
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

module.exports = { Journal };
