# v3 measurement record

Measured on 12 December 2026 using Node 22.15.1, Hardhat 2.28.4 and the
locked compiler on Windows. The baseline was commit `bdacc44`. All local
balances, price changes and payouts below are synthetic.

## Controlled trade comparison

`npm run benchmark` runs both paths from the same saved Hardhat state with
a 250 USDC.e limit, 30 basis points of slippage and a 1 USDC.e net target.
The SushiSwap fixture holds 525 WETH for 1,000,000 USDC.e while the other
holds 500. Each path chooses its own best venue sequence.

| Measurement | Triangle | Two-pool |
| --- | ---: | ---: |
| Settlement gas used | 452,026 | 277,796 |
| Modeled net after slippage and gas budget, USDC.e | 8.411646 | 10.011326 |

The two-pool path saved **174,230 gas (38.54%)** in this case. Both paths
reserved the same gas budget when quoting. Gas used was measured separately
from the receipts.

On the same synthetic market, a fixed list of 100, 5,000 and 10,000 selected
10,000 USDC.e. Auto sizing evaluated 84 quotes versus 18, selected
9,843.344816 and raised the modeled floor from 197.677631 to 197.726709
USDC.e. The change was **0.049078 USDC.e**. The improvement depends on pool
depth and how well the original grid brackets the optimum.

## Cost of retaining the original path

| Same original triangle fixture | Baseline | v3 triangle only |
| --- | ---: | ---: |
| Median local scan, ms | 1.79 | 2.22 |
| 95th percentile local scan, ms | 2.31 | 2.86 |
| Contract reads per local scan | 7 | 7 |
| Output from 250 USDC.e | 259.947566 | 259.947566 |
| Settlement gas used | 449,893 | 451,984 |

The original path used **2,091 more gas (0.46%)**. Local timing was slower
in this run. Each measurement used 30 scans after five warmups with
25, 100 and 250 USDC.e. Machine load affects these short timings. These
measurements do not measure network latency or block inclusion time.

## Public Polygon observations

| Block range | Mode | Blocks | Quotes | Signals |
| --- | --- | ---: | ---: | ---: |
| 98,915,341–98,915,364 | Historical, automatic sizing | 24 | 576 | 0 |
| 98,915,492–98,915,497 | Paper, automatic sizing | 6 | 144 | 0 |
| 98,915,540–98,915,563 | 20 historical and 4 paper, fixed size | 24 | 144 | 0 |

The automatic runs used a list of 25, 100 and 250. The fixed run used
100. Each range was contiguous. The ranges are separate samples with gaps
between them. The first 24 blocks had identical reserve snapshots. Across
the three windows **zero of 864 quotes** qualified. There was no live payout
or real transaction. The samples cannot establish a long-run win rate.

The last run saved 24 observations in the local default journal. There were
21 incremental updates and three full snapshots. Offline replay produced
zero fills, zero reverts and zero modeled net. To collect a new sample, use
a fresh `JOURNAL_PATH` and the [recording commands](README.md#collect-and-replay-observations).
Latest-block runs naturally see different markets.

## Verification

- `npm test` passed 26 tests. These include both repayment assets and venues,
  callback authorization, loan caps, slippage rollback, Sync updates, reorgs,
  gaps and deterministic replay after reopening a 258-row file.
- `npm run test:fork` verified router quotes, lender balances and owner
  balances for both paths after separate local price changes. The fork used
  375,641 gas for the triangle and 262,632 gas for the spread. These were
  different market scenarios. The matched comparison is above.
- WebSocket head notifications connected during the paper runs. The sample
  does not measure sustained uptime, long-run opportunity coverage or
  performance of a funded signer.

Keep signing disabled while collecting a longer sample. Review next-block
survival, unpriced signals and modeled gas losses before considering a funded
deployment. The v3 contract has not received an independent audit.
