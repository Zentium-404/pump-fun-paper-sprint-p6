# Pump.fun replay momentum bot

An entry for `u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3`, using the
`pumpfun-replay/v2` harness and `agent-fun/replay/v2` protocol. The official,
zero-dependency shim in `vendor/makefun-bot.ts` handles the wire and account state.

## Strategy

- Track a trailing **45-slot** trade window per mint, including quote inflow/outflow,
  net wallet contributions, prior-slot highs, and 15-slot/5-slot flow windows.
- Require at least eight trades, three from prior slots, and **five wallets each
  contributing at least 0.05 SOL net**. Enter only with at least **1 SOL net inflow**,
  80% buy volume, and no wallet contributing more than 30% of buy volume. The newest
  15-slot net flow must be at least 0.5 SOL and 1.5× the positive preceding window.
- Spot must break **0.3% above the prior-slot local high**, without exceeding it by
  8%; the full-window rise must be 4–30%. Require a current-slot trade, age at most
  900 slots, `chain_seq` at most 160, and real SOL reserves at most 35 SOL. When
  creation or chain metadata is absent, use first observation and observed trade
  count. Skip completed/empty curves, distribution, and curve fees above 2% per side.
- Buy up to **0.10 SOL**, or **0.15 SOL** only with seven net buying wallets,
  2 SOL net inflow, 88% buy volume, concentration at most 25%, and 2× acceleration.
  Reduce to 90% of the live reserve cap; skip sizes below 0.08 SOL.
  Hold at most five positions and reserve half the
  initial cash. Account for pending buys, position commitments, and transaction
  fees before submitting new orders.
- Never re-enter a mint after a filled buy. Limit the replay to **64 buy submissions**,
  including failed/rejected attempts, with a 150-slot retry cooldown. Track filled
  buy/sell volume and distinct qualifying round trips (at least 0.01 SOL each side).
  Selection thresholds are never relaxed to force the 20-mint guardrail.
- Sell the entire position at approximately **1.14×** entry spot or below **0.94×**.
  Activate trailing at **1.06×**, retain **96% of peak**, and use a 1.035× entry
  floor. Include observed intra-batch peaks after the fill slot. Exit immediately
  when five-slot sells exceed buys by at least 2× and total at least 0.15 SOL, or
  on negative 15-slot flow of at least 0.2 SOL or broad sell dominance. Exit fading
  momentum after 60 slots and all positions after 180 slots.
  Exit decisions remain latched through failures; retry with progressively wider
  slippage. Initial entry slippage is 3%, ordinary exit slippage 5%, urgent exit
  slippage 12%; exit retries are capped at 25%.
- Estimate equity using fee-adjusted constant-product liquidation values, capped
  by real SOL reserves. At 15% peak drawdown, disable larger sizes and tighten
  selection, with at most three positions. At 25%, liquidate and suspend entries;
  reaching 30% permanently halts entries for that replay.

Amounts, caps, and fee calculations use `bigint`; floating point is used for
price and signal comparisons. Ordering has explicit mint tie-breaks. The strategy
does not read the clock, environment, or randomness. Slot windows and thresholds
are fixed rather than dependent on wall time. Only protocol replies go to stdout.

## Run

Use Node.js 22 with built-in TypeScript stripping enabled (Node 22.18+ supports
this by default). No installation or build is required:

```sh
node main.ts < replay.jsonl > replies.jsonl
```

On older Node 22 releases, use `node --experimental-strip-types main.ts`.
Input must contain a valid `hello`, zero or more `batch` lines, and `done`.
The bot emits one reply per batch and exits on `done`; hello and done have no reply.
Syntax checking:

```sh
node --experimental-strip-types --check main.ts
```

Verification uses a minimal hello/batch/done sequence, sparse event metadata,
and targeted synthetic entry/exit scenarios, including byte-for-byte repeatability.
Synthetic checks do not establish real replay profitability or the achieved win
rate. The target is tens of higher-quality entries and a win rate above 50%; the
competition still requires at least 20 distinct qualifying mints and drawdown at
most 50%, which must be measured on the actual replay.

## License

MIT — Copyright (c) 2026 Zentium-404. See `LICENSE`.
