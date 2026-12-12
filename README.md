# Polygon flash arbitrage

A command-line scanner and Solidity executor for a three-swap loop on Polygon PoS.
The bot quotes both directions of **USDC.e → WETH → DAI → USDC.e** and chooses
QuickSwap V2 or SushiSwap V2 separately for each swap. A QuickSwap USDC.e/WPOL
pair supplies the flash swap. The executor repays that pair in USDC.e and sends
the surplus to its owner.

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

No wallet, RPC, or separate bot install is needed. The demo deploys two Uniswap
V2 factories and routers on Hardhat, funds real pair contracts with test tokens
and runs the same strategy used by the scanner. The first market has a synthetic
price difference. The second has balanced pools.

```text
100.0 USDC.e -> WETH -> DAI -> USDC.e | QuickSwap / SushiSwap / QuickSwap
Settled | owner received 3.725392 USDC.e before gas
Control run | balanced pools
Skip: below minimum after gas and slippage
```

These values come from the fixture. They say nothing about available live returns.
The test suite checks repayment, payout, both directions, stale prices, slippage,
authorization, daily limits and rollback. The compiler comes from the lockfile.

### Measure performance

Run `npm run benchmark` on the local network. It warms up five times, measures
30 scans across three loan sizes and both directions, then settles the selected
trade. It reports median and 95th-percentile scan time, reserve reads, and gas
used. The timer excludes fixture setup, compilation and block mining. Gas measures
contract work. Live confirmation time also depends on the network.

## Scan Polygon without a wallet

Copy [.env.example](.env.example) to `.env` in the root. The example uses a
public RPC. You can replace it with your own HTTPS Polygon endpoint (chain 137).
In PowerShell, if you don't already have a configuration, run

```powershell
Copy-Item .env.example .env
npm run scan
```

| Command | Behavior |
| --- | --- |
| `npm run scan` | Quote the latest block once and print the best direction, venues, repayment, gas budget and estimated net. |
| `npm run watch` | Start a scan every five seconds without overlapping runs, suppress duplicate block reports and stop with Ctrl+C. |
| `npm run test:fork` | Read Polygon state into a disposable local Hardhat fork. Requires an RPC that permits fork reads. |
| `npm run compile` | Compile the contract and regenerate its ABI locally. |

Scan and watch never sign transactions. The fork check first requires the callback
and all swaps to reach an intentionally impossible profit threshold. It then
uses simulated funds to change a pool price on the local copy and checks exact
repayment and payout. No fork transactions are broadcast. Fork results depend
on current liquidity, oracle freshness and RPC access.

### Quote settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `LOAN_USDC` | 100 | One amount or up to 20 comma-separated amounts, each from 1 to 10,000 USDC.e |
| `MIN_NET_USDC` | 1 | Required positive USDC.e surplus after the estimated gas budget |
| `SLIPPAGE_BPS` | 30 | Tolerance against each quoted output, from 0 to 500 basis points |

To compare sizes, set `LOAN_USDC=25,100,250` in `.env` and run `npm run scan`.
The scanner prints the best estimated net for each size after slippage and gas.
It ranks the two directions for each amount and selects the highest net, breaking
ties in favor of a smaller loan. Only listed amounts are considered for execution.
The largest amount can produce less profit because larger swaps move the pool price.

The base asset is **bridged USDC.e** with six decimals. See [strategy.js](bot/strategy.js)
for token and venue addresses. On Polygon the [pool reader](bot/pools.js) uses
[Multicall3](https://polygonscan.com/address/0xcA11bde05977b3631167028862bE2a173976CA11#code)
to read seven pools and the block timestamp in one `eth_call`. Fee data is
requested in parallel. The local demo reads the same reserves with seven
concurrent calls pinned to one block. Both paths reuse fresh balances across
all sizes, skip empty pools and exclude loans at or above the lender's reserve.
The fork test checks the configured addresses against both factories and
compares swap outputs and gas conversion with router quotes.

The executor looks up pairs through the selected venues' factories. It sends
the principal to the first pair, then each pair forwards its output directly
to the next. This eliminates router approvals and intermediate transfers
through the executor. Each swap enforces its own minimum output. The executor
checks the final USDC.e balance increase before repayment and payout.

The [V2 same-token repayment](https://developers.uniswap.org/docs/protocols/v2/guides/flash-swaps)
is rounded up to the next whole base unit when needed. The bot prices the full
1,200,000 gas limit at the transaction fee ceiling and quotes the USDC.e needed
to buy that amount of WPOL. It requires the final slippage-adjusted output to
cover repayment, this budget and the net target. Gas is actually paid in POL.
The conversion is an estimate and can change before inclusion.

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
   deployments keep their original bytecode. Deploy a new instance to use direct
   pair settlement. Scanning requires no deployment.
2. `npm run execute:polygon` checks the owner, token and router configuration,
   scans once, simulates the selected plan and submits **at most one trade**
   if the limits pass. It reuses the compiled ABI when available. Check the
   transaction hash before retrying a failed wait.
3. Reset `ALLOW_POLYGON_TX=no` and remove the key from the environment when done.

There is no unattended signing loop. The contract restricts execution to its
owner, who receives the entire surplus. It limits volume to 100,000 USDC.e
per UTC day, checks the [USDC/USD feed](https://polygonscan.com/address/0xfe4a8cc5b5b2366c1b58bea3858e81843581b2f7)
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
