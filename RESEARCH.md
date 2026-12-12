# Wallet-free research

Use Node 22.13+ in the 22.x line. Commands emit JSON on stdout with
`npm run --silent`. Token amounts and gas costs use decimal strings of raw
units. The V2 scorecard reports USDC.e amounts in whole-token decimals.
No research command deploys contracts or signs transactions.

## Quote and compare

- `npm run quote -- USDC.e WETH 100 in` spends 100 USDC.e. With `out`, the
  amount is the WETH to receive. Supported symbols are `USDC.e`, `USDC`,
  `DAI`, `WETH` and `WPOL`. [Circle identifies the two USDC contracts separately](https://www.circle.com/blog/native-usdc-now-available-on-polygon-pos).
- `npm run census` checks all ten pairs at QuickSwap V2, SushiSwap V2 and
  [Uniswap V3](https://developers.uniswap.org/docs/protocols/v3/deployments/v3-polygon-deployments)
  at 100, 500, 3000 and 10000 ppm. Pools with empty reserves, zero active
  liquidity or locked V3 state are excluded. The shortlist ranks up to
  20 pools by successful probes then depth at 5 bp. It measures one block.
  Long-run activity and freshness ranking still require a time series.
- Depth at 1, 5 and 10 bp is the largest passing sample in the first
  token's base units. Probes use 1, 10, 100, 1000 and 10000 stablecoin
  units, or the corresponding WETH at the QuickSwap USDC.e spot ratio.
  Impact compares received units to fee-adjusted spot and rounds up to
  whole bp. Stablecoin parity is a ladder convention only.
- Search evaluates direct swaps, all simple two-hop paths and near-even
  splits over distinct direct pools. Integer V2 math and
  [QuoterV2](https://github.com/Uniswap/v3-periphery/blob/main/contracts/lens/QuoterV2.sol)
  supply amounts. Exact output walks backwards. Failed legs and extreme
  V3 tick limits are excluded. The result is a leg simulation. It cannot
  prove atomic settlement, account balances, approvals or future inclusion.
- Ranking adjusts for forecast gas when comparing USDC.e amounts. Other
  rankings use gross amounts and return gas separately. Gas units assume
  120k overhead plus 80k per V2 leg or 75k plus QuoterV2 gas and 2k per
  initialized tick for V3. These are provisional estimates. Gas conversion
  uses QuickSwap USDC.e/WPOL. The 1.2M ceiling uses twice the observed
  base fee plus `HISTORY_TIP_GWEI`. The forecast uses base plus tip.
- `npm run shadow` prices cross-pool round trips for each configured
  `LOAN_USDC` cap. It buys with exact input, reprices exact-output debt
  and sells the same quantity elsewhere. V2, V3 and mixed results use
  identical limits. This scan always uses the listed sizes. A V3 purchase
  represents hypothetical funding. No V3 flash facility is assumed.
- `npm run test:quotes` compares the adapter with direct router and
  QuoterV2 calls. Use `RESEARCH_BLOCK` for repeatable historical checks.
  Live research quotes expire 30 seconds after the block timestamp. All
  chunks check height and the final header must retain its hash. Set
  `VERIFY_RPC=yes` with a distinct `POLYGON_FALLBACK_URL` for a second
  hash check on research quotes and journal recording.

## Local API

Start in a clean shell without signing credentials. The service ignores
`.env`. This PowerShell example creates a random local client credential.

```powershell
$env:POLYGON_RPC_URL = "https://polygon.drpc.org"
$key = node -p "require('node:crypto').randomBytes(32).toString('hex')"
$env:QUOTE_CLIENTS = "local:$key"
npm run service
```

A client in possession of that key can request a quote and retrieve its
trace. In a separate shell set `$key` securely to the same secret first.

```powershell
$headers = @{Authorization = "Bearer $key"}
$api = "http://127.0.0.1:8787/v1"
$q = Invoke-RestMethod "$api/quote?from=USDC.e&to=WETH&amount=100&side=in" -Headers $headers
$q.best
Invoke-RestMethod "$api/trace?id=$($q.id)" -Headers $headers
```

Credentials use comma-separated `name:secret` entries. Use unique random
secrets of 32–128 URL-safe characters. Each secret has a 10-request budget
per minute and 32 in-memory traces cleared at shutdown. Archived quotes
can be expired. One quote runs at a time. HTTP 422 indicates no complete
route, 429 quota exhaustion and 503 busy or unavailable data. Audit records
in `data/quote-audit.jsonl` contain a request ID, client label, time, status
and duration. Keep the server on loopback. Remote multi-tenant deployment,
billing and production credential management are outside this pilot.

## Record and replay

Use a new `JOURNAL_PATH`, enable dual verification, set an explicit
`DAILY_COST_USDC` and run `npm run paper` until stopped. Check `npm run
scorecard` from another shell. `lastRecorded` is the recorder heartbeat in
Unix milliseconds. Investigate stale timestamps, gaps and discrepancies.
Recording stores the RPC index, arrival time, token addresses, strategy
version and ordered Sync deltas. A missing event list means the block
used a snapshot without a verified sequence. Old journals remain readable.

The scorecard replays V2 only. It groups updates by transaction, reports
intermediate signals separately and never books them as profit. It selects
one plan at the start of an eligible run and skips repeated reserve states.
`nextUpdateTests` checks the first observed pool update in the next block.
`nextBlock` locks the plan and uses local settlement gas measurements for
both success and failure. The stress scenario waits two blocks and charges
twice the original full gas budget. Both charge a full daily overhead per
observed UTC day. Missing blocks are unpriced. Fee-cap misses have no
settlement revenue. Latency percentiles measure local evaluation only.
The original `stats` and `backtest` still count each eligible block.

The lower one-sided 95% daily stress estimate uses 2000 deterministic
day resamples of the preceding 14 complete UTC days. It stays null until
30 days with matching parameters, live dual verification, continuous
coverage, 100 selected holdout signals and resolved stress outcomes.
Selection does not establish independence. Historical oracle validity,
wallet availability, actual latency, competing fills and receipt costs
are still unverified. This statistic cannot authorize trading.

## Offline voluntary order comparison

Run `npm run intents -- data/orders.json` on a private JSON file of up to
500 orders. A synthetic example follows.

```json
{
  "timestamp": 100,
  "orders": [
    {"id":"a","from":"USDC.e","to":"USDC","sell":"10","minimum":"9.9","alternative":"9.99","expiry":120},
    {"id":"b","from":"USDC","to":"USDC.e","sell":"10","minimum":"9.9","alternative":"9.98","expiry":120}
  ]
}
```

Use Unix seconds and decimal token quantities. Supply each outside quote
as `alternative`. The first compatible opposite order fills each order at
most once. Both parties must meet their limits and outside quotes. Reported
improvements are gross user savings. No auction, reward or revenue is
assumed.
