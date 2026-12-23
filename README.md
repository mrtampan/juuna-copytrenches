# Juuna Copytrenches

Single-wallet Solana trenches copytrade bot. It monitors one smart wallet, screens BUY signals with risk rules, mirrors SELL signals proportionally, and runs its own independent exit monitor (stop loss, trailing stop, time stop, liquidity exit). Works in `dryrun` (quotes only) or `live` mode.

This is a fixed/rewritten version of the `lonely-copytrade` bot with the issues found in the code review addressed.

## What is different from the original bot

- **Event-driven entry**: transactions are processed immediately when `onLogs` fires (no 1,500 ms polling batch). `tokenMeta` is no longer awaited before trading; market/token/mint data are fetched in parallel.
- **Independent exit rules**: stop loss, trailing stop, time stop, and liquidity exit run on their own timer even if the target wallet does nothing. A partial target SELL only sells that percentage of the bot position; a failed sell leaves the position open so the monitor retries.
- **Risk caps**: `maxPositions`, total exposure cap, and daily loss limit.
- **Screening**: token age, smart-wallet buy count, liquidity, market cap range, target buy size range, mint/freeze authority revoked, optional top-holder concentration.
- **Explicit Jupiter swap params**: `slippageBps`, `priorityFeeLamports`, and `jitoTipLamports` are sent on `/swap/v2/order`. HTTP calls retry on 429/5xx/timeouts and honor `Retry-After`.
- **Reliability**: WebSocket error/close handling and watchdog reconnect, two-way RPC failover (switches back to primary when it recovers), startup reconciliation against real token balances, failure journaling after 3 read attempts instead of silent drops.
- **JSONL journal/history** with id-based deduplication and legacy `journal.json`/`history.json` read support.
- **Net PnL**: realized PnL subtracts gas fees and adds back ATA rent on full exit (best-effort via RPC).
- **Telegram**: notifies skipped/failed actions too, shows partial-sell amounts and exit reasons, supports `/status`, and retries on 429.
- **Tests**: screening, exits, risk caps, retries, journal, dryrun partial/full sell behavior, formatting.

## Setup

```sh
npm install
cp .env.example .env
cp user-config.example.json user-config.json
```

Set `monitorWallet` in `user-config.json`. Set `JUPITER_API_KEY` in `.env` to authenticate token checks and swaps (keyless requests have a lower rate limit). Telegram credentials are optional. In live mode, set `PRIVATE_SECRET_KEY` to a base58 secret or a Solana JSON byte-array. Keep `.env` private.

## User configuration

| Setting | Default | Description |
|---|---|---|
| `mode` | `dryrun` | `dryrun` or `live` |
| `monitorWallet` | — | The single Solana wallet to monitor |
| `minSolDeployPerToken` | `0.01` | SOL spent for each qualifying buy |
| `minSolOpen` | `0.05` | SOL to retain after a buy |
| `gasReserve` | `0.02` | Additional SOL reserved for transaction fees |
| `cooldownHours` | `24` | Ignore the same mint for this long after exit |
| `maxPositions` | `3` | Maximum simultaneous open positions |
| `maxTotalExposureSol` | `0` (auto) | Max total cost basis in SOL; `0` = `maxPositions × minSolDeployPerToken` |
| `dailyLossLimitSol` | `0.1` | Stop opening new positions when today's realized loss reaches this; `0` = disabled |
| `slippageBps` | `500` | Jupiter slippage for buys (bps) |
| `sellSlippageBps` | `1000` | Jupiter slippage for sells (bps) |
| `priorityFeeLamports` | `200000` | Jupiter priority fee (lamports) |
| `jitoTipLamports` | `0` | Jupiter Jito tip (lamports); `0` = not sent |
| `screening.minTokenAgeMinutes` | `5` | Minimum age since Jupiter's first pool creation |
| `screening.maxTokenAgeHours` | `24` | Maximum token age |
| `screening.minSmartwalletBuys` | `2` | Target wallet buy signals for this mint within the window |
| `screening.smartwalletBuyWindowMinutes` | `60` | Window used to count target buys |
| `screening.minLiquidityUsd` | `15000` | Minimum DexScreener liquidity |
| `screening.minMarketCapUsd` / `maxMarketCapUsd` | `0` | Optional market-cap range (`0` = disabled) |
| `screening.minTargetBuySol` / `maxTargetBuySol` | `0` | Optional target buy size range in SOL (`0` = disabled) |
| `screening.requireMintAuthorityRevoked` | `true` | Reject tokens whose mint authority is still active |
| `screening.requireFreezeAuthorityRevoked` | `true` | Reject tokens whose freeze authority is still active |
| `screening.maxTopHolderPercent` | `0` | Optional largest-account concentration limit (`0` = disabled) |
| `exit.pollSeconds` | `10` | Exit monitor poll interval |
| `exit.stopLossPercent` | `30` | Realized exit when price drops this % from entry |
| `exit.trailingActivatePercent` | `20` | Start trailing after the peak is this % above entry |
| `exit.trailingStopPercent` | `25` | Exit when price draws down this % from the peak |
| `exit.timeStopMinutes` | `30` | Max hold duration; `0` = disabled |
| `exit.minLiquidityUsd` | `0` | Exit if liquidity falls below this; `0` = disabled |

The bot rejects a buy if it cannot get token age data, liquidity data (when a minimum is set), mint data (when authority checks are on), top-holder data (when enabled), or a Jupiter route.

## Run

```sh
npm start
# or with pm2
npm run pm2:start
# or
npm run deploy
```

Dryrun gets Jupiter quotes and logs the simulated BUY/SELL and PnL without signing or sending a transaction. Live mode signs and executes swaps through Jupiter. On startup, recent transaction signatures (`BACKFILL_MINUTES`) are scanned for monitoring but are not copied.

## Exit rules

The exit monitor evaluates every open position every `exit.pollSeconds`:

1. **Stop loss** when price ≤ entry × (1 − `stopLossPercent`/100).
2. **Trailing stop** once peak gain ≥ `trailingActivatePercent`, when price ≥ `trailingStopPercent` below the peak.
3. **Time stop** after `timeStopMinutes`.
4. **Liquidity exit** when DexScreener liquidity < `exit.minLiquidityUsd`.

All exits sell 100% of the bot position. Target SELL signals sell the same percentage the target sold (clamped 0–100%). If a live sell fails, the position stays open and the monitor retries every poll interval.

## Telegram

Trade alerts are sent for BUY/SELL (executed, dryrun simulated, skipped, failed), including the reason, exit reason, PnL, and transaction links. Commands in the configured chat:

- `/morning_report` — send yesterday's report manually
- `/status` — open positions, exposure, daily PnL, queue and error counters
- `/help` — list commands

## Morning report

When Telegram is configured, the bot sends a report if it copied trades on the previous calendar day in Bangkok time (default 08:00, set `MORNING_BRIEFING_TIME=HH:MM`). It shows BUY/SELL counts by mode, SOL spent/received, exit reason counts, and realized PnL net of fees with sell coverage when some trades lack PnL data.

## Files

- `state.json` — seen transactions, open positions, cooldowns, daily PnL, report date (atomic write, mode 0600)
- `journal.jsonl` — every detected trade and copytrade outcome (deduplicated by id)
- `history.jsonl` — successful bot actions with token metadata, amounts, PnL, and market snapshot
- legacy `journal.json` / `history.json` are read when the JSONL files are empty
- `DATA_DIR` and `CONFIG_DIR` env vars can relocate data/config; defaults are the project root

## Tests

```sh
npm test
```

Covers trade delta parsing, screening, exit rules, risk caps, HTTP retries, JSONL journal, Jupiter order params, notification formatting, and dryrun partial/full SELL behavior.
