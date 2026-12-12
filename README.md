# Polygon quote research and flash arbitrage v4

Compare Polygon swap quotes at one block, inspect depth and test whether
spreads survive costs and delay. The v4 commands are read-only. Only the
existing V2 executor supports settlement.

## Compare quotes

After `npm ci`, set `POLYGON_RPC_URL` to an HTTPS Polygon endpoint in your
shell or copy [.env.example](.env.example) to `.env` in a fresh checkout.

```powershell
npm run census
npm run quote -- USDC.e WETH 100 in
npm run quote -- USDC.e WETH 0.05 out
npm run shadow
npm run test:quotes
```

[Research guide](RESEARCH.md) covers the private API, gas assumptions,
offline order matching and scorecard. [Results](RESULTS.md) includes the
Polygon sample, rejected quotes and reproducible checks.

## V2 strategies

Compare two-pool flash swaps and three-swap triangles on QuickSwap V2 and
SushiSwap V2. Record a market session, replay it offline and inspect every
quote without connecting a wallet. [Measured results and limitations](RESULTS.md)

| Strategy | How it works |
| --- | --- |
| Two-pool | Borrow WETH or DAI against a USDC.e repayment cap. Sell it on the other exchange. Repay the first pool in USDC.e. |
| Triangle | Borrow USDC.e from the QuickSwap USDC.e/WPOL pair. Trade through WETH and DAI in either order, then repay in USDC.e. |

Both use the same owner, pause, price, deadline, minimum profit and daily
volume checks. The contract authenticates one callback for the selected pair,
amounts and plan. It pays the surplus to the owner.

## Run the local demo

Use Node.js 22.13 or newer in the 22.x line and npm. For a fresh checkout run

```sh
git clone https://github.com/AryaSingh22/The-Flash-Loan.git
cd The-Flash-Loan
```

From the repository root run

```sh
npm ci
npm start
npm test
```

The demo uses two local V2 factories and test liquidity. It settles a triangle,
chooses a two-pool size automatically, then skips a balanced market. No keys,
RPC or extra bot install are needed. The compiler comes from the lockfile.

Run `npm run benchmark` for 30 timed local scans after five warmups, then a
comparison that restores the same initial reserves before each settlement.
The scan timer excludes setup, compilation, mining and transaction confirmation.

## Collect and replay observations

Use the root [.env.example](.env.example) for public read-only endpoints. If
you already have a local configuration, add only the new settings you want.
From PowerShell on a fresh checkout run

```powershell
Copy-Item .env.example .env
npm run scan
npm run history -- 20
npm run paper -- 10
npm run stats
npm run scorecard
npm run backtest
```

| Command | Behavior |
| --- | --- |
| `npm run scan` | Quote the latest state once. |
| `npm run watch` | Print quotes as new blocks arrive without creating a database. |
| `npm run history -- 20` | Append missing blocks within the latest 20-block window. Use a new journal for a different historical window. The maximum window is 10,000. |
| `npm run paper` | Record until Ctrl+C. Append `-- 10` to stop after ten new rows including catch-up blocks. |
| `npm run stats` | Summarize recorded decisions, gaps, modeled fills and reverts. Works offline. |
| `npm run scorecard` | Compare distinct V2 states, transaction updates, gas forecasts and delayed fills offline. |
| `npm run backtest` | Re-evaluate recorded reserves using current strategy settings. Print and save a report without network access. |
| `npm run test:fork` | Verify both strategies against deployed pools in an in-memory Hardhat fork. The positive cases use synthetic price changes. |
| `npm run compile` | Rebuild the contract and ABI. |

### Configuration

| Variable | Default in example | Meaning |
| --- | --- | --- |
| `STRATEGY` | both | `triangle`, `two-pool` or `both`. Both evaluates up to six routes per size. |
| `SIZE_MODE` | fixed | `fixed` uses listed amounts only. `auto` adds sizes between 1 and the largest configured amount. Applies to execution too. |
| `LOAN_USDC` | 100 | Up to 20 comma-separated USDC.e amounts from 1 to 10,000. Two-pool amounts cap the debt, not the WETH or DAI quantity. |
| `MIN_NET_USDC` | 1 | Positive surplus required after the estimated gas budget. |
| `SLIPPAGE_BPS` | 30 | Minimum output tolerance from 0 to 500 basis points. |
| `JOURNAL_PATH` | data/polygon.sqlite | Local SQLite database, excluded from Git. Node 22 may print an experimental SQLite warning. |
| `HISTORY_TIP_GWEI` | 30 | Assumed priority fee for historical and catch-up blocks. Their fee ceiling is twice the recorded base fee plus this value. |

To compare the two strategies on identical data, record once and run

```powershell
$env:LOAN_USDC = "25,100,250"
$env:STRATEGY = "triangle"
npm run backtest
$env:STRATEGY = "both"
$env:SIZE_MODE = "auto"
npm run backtest
```

These environment overrides remain in the current shell. Review them before
using any transaction command.

### How it works

- [Market data](bot/monitor.js) uses `POLYGON_WS_URL` for new-head notifications
  and `POLYGON_RPC_URL` for chain data. Without WebSockets it polls over HTTPS.
  `POLYGON_FALLBACK_URL` is optional for watch, paper and history. A journal
  reconciles reorganizations up to 128 blocks and replaces orphaned rows.
  A live restart catches up by at most 128 blocks. Larger gaps appear in stats.
- [Pool reads](bot/pools.js) fetch all seven reserves in a single Polygon
  [Multicall3](https://polygonscan.com/address/0xcA11bde05977b3631167028862bE2a173976CA11#code)
  call. During monitoring, V2 Sync logs update the prior state by block hash.
  A gap, failed log request or every 32nd block triggers a fresh snapshot.
- [Sizing](bot/routes.js) estimates the continuous peak for each venue sequence,
  then evaluates neighboring integer amounts, bounds and the original list.
  Rounding can change the true discrete optimum. [Ranking](bot/strategy.js)
  uses surplus after the gas budget and final slippage floor, favoring smaller
  debt on ties.
- [Recording](bot/journal.js) stores block hashes, reserves, fee inputs, settings,
  candidates including rejected quotes, and the winning plan in `blocks`.
  `outcomes` records the prior signal's modeled result and `reports` stores
  offline runs. The database grows with recording time and number of sizes.
  Use separate journals for separate experiments.
- [Replay](bot/replay.js) prices the selected plan at the next block's end
  with the original venues, quantities, deadline and output floors. It charges
  the full gas budget for fills and modeled reverts. Missing successors and
  unaffordable base fees are unpriced. A final signal is pending. Model results
  exclude transaction ordering, competition, oracle failures, wallet balances,
  and price changes caused by earlier hypothetical trades.

The base asset is bridged USDC.e with six decimals. Both strategies assume
standard V2 pools with a 0.3% input fee. The executor sends tokens directly
between pairs without router approvals. It measures the actual final balance
increase before paying the lender and owner. For repayment details see the
[V2 flash swap guide](https://developers.uniswap.org/docs/protocols/v2/guides/flash-swaps).
The scanner prices the full 1,200,000 gas limit in USDC.e at the transaction
fee ceiling using the WPOL pool. Gas is paid in POL and the conversion can change.

## Optional transactions on Polygon

**Unaudited software.** Deployment and submitted trades spend real POL.
A reverted transaction can still cost gas. The scanner's quotes do not guarantee
inclusion or profit. Review the code, RPC and addresses independently before
using a funded account. The USDC/USD reference feed cannot verify the value of
the bridged asset or the integrity of its bridge.

Only the following two commands can broadcast. Both require
`ALLOW_POLYGON_TX=yes`, an explicit positive `MAX_GAS_GWEI` fee cap and a
`POLYGON_PRIVATE_KEY` supplied privately through the environment. Keep keys out
of source control. The deployer becomes the owner.

1. `npm run deploy:polygon` deploys [FlashLoanPolygon](contracts/FlashLoanPolygon.sol).
   Save the printed `FLASH_LOAN_ADDRESS` in your local configuration. Existing
   deployments keep their original bytecode. Deploy v3 to use two-pool settlement. Scanning requires no deployment.
2. `npm run execute:polygon` checks the owner, token and router configuration,
   scans once, simulates the selected plan and submits **at most one trade**
   if the limits pass. It reuses the compiled ABI when available. Check the
   transaction hash before retrying a failed wait.
3. Reset `ALLOW_POLYGON_TX=no` and remove the key from the environment when done.

There is no unattended signing loop. The contract restricts execution to its
owner, who receives the entire surplus. It limits volume to 100,000 USDC.e
per UTC day across both strategies, checks the [USDC/USD feed](https://polygonscan.com/address/0xfe4a8cc5b5b2366c1b58bea3858e81843581b2f7)
for an update within 24 hours and a value between $0.95 and $1.05, and accepts
only the expected lender callback for the submitted plan. Bot quotes expire
after 90 seconds. The owner can call `pause()` and `unpause()`. The owner can
recover tokens with `recover(token)` only while paused. Ownership changes
require acceptance by the new owner.

The implementation targets [QuickSwap V2](https://docs.quickswap.exchange/overview/contracts-and-addresses)
and the [Polygon SushiSwap router](https://polygonscan.com/address/0x1b02da8cb0d097eb8d57a175b88c7d8b47997506).
It assumes standard ERC-20 transfers and a V2 lender charging 0.3% on input.
Earlier BSC and Mumbai prototypes remain in Git history.

Original project by Arya Singh · MIT
