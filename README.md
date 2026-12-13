# Pump.fun replay momentum bot

An entry for `u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3`, using the
`pumpfun-replay/v2` harness and `agent-fun/replay/v2` protocol. The official,
zero-dependency shim in `vendor/makefun-bot.ts` handles the wire and account state.

## Strategy

- Track a trailing 75-slot trade window per mint, including quote inflow/outflow,
  distinct meaningful buying wallets, wallet concentration, and trailing highs.
- Enter fresh curves with at least three buying wallets, positive recent inflow,
  at least 66% buy volume, and spot within 1.5% of the window high. Avoid old
  curves, concentrated buying, overextended price moves, and accelerating selling.
- Buy up to **0.06 SOL**, reduced to 90% of the live reserve cap when needed;
  skip amounts below 0.02 SOL. Hold at most five positions and reserve half the
  initial cash. Account for pending buys, position commitments, and transaction
  fees before submitting new orders.
- Prefer previously untraded mints until 24 distinct qualifying round trips have
  been observed. A qualifying mint has at least 0.01 SOL of filled buys and sells.
  This encourages diversification without bypassing signal filters.
- Sell the entire position at approximately **1.25×** entry spot, below **0.85×**,
  or on strong distribution. Once the peak reaches 1.10×, trail it by 6%, with a
  1.025× entry floor. Exit stale momentum and positions held for 900 slots.
  Failed/rejected exits can be retried with progressively wider slippage limits.
- Estimate equity using fee-adjusted constant-product liquidation values, capped
  by real SOL reserves. At 15% peak drawdown, halve entry size and tighten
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

Synthetic replays check protocol handling, entries and exits, pending-order
deduplication, fee/cash and reserve limits, wallet concentration filtering,
drawdown behavior, diversification, and byte-for-byte repeatability. They do not
establish real replay profitability or guarantee the competition's 20-mint or
50%-drawdown guardrails under unseen market data and delayed fills.

## License

MIT — Copyright (c) 2026 Zentium-404. See `LICENSE`.
