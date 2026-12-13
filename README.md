# Pump.fun replay momentum bot

An entry for `u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3`, using the
`pumpfun-replay/v2` harness and `agent-fun/replay/v2` protocol. The official,
zero-dependency shim in `vendor/makefun-bot.ts` handles the wire and account state.

## Strategy

- Track a trailing **45-slot** trade window per mint, including quote inflow/outflow,
  net wallet contributions, prior-slot highs, and 15-slot/5-slot flow windows.
- Require at least seven trades, three from prior slots, and **four wallets each
  contributing at least 0.05 SOL net**. Enter only with at least **0.75 SOL net inflow**,
  78% buy volume, and no wallet contributing more than 33% of buy volume. The newest
  15-slot net flow must be at least 0.35 SOL and at least 1.2× the positive preceding
  window; five-slot buys must still exceed sells.
- Spot must break **0.2% above the prior-slot local high**, without exceeding it by
  6%; the full-window rise must be 3–30%. Require a current-slot trade, age at most
  900 slots, `chain_seq` at most 160, and real SOL reserves at most 35 SOL. When
  creation or chain metadata is absent, use first observation and observed trade
  count. Skip completed/empty curves, distribution, and curve fees above 2% per side.
- Buy up to **0.06 SOL**, or **0.08 SOL** only with seven net buying wallets,
  2 SOL net inflow, 88% buy volume, concentration at most 25%, and 2× acceleration.
  Reduce to 90% of the live reserve cap, then multiply by
  `24 / (24 + max(0, distinct coins committed - 8))`. Count filled coins, pending
  buys, and this batch's new buys, so later entries taper even within one batch.
  Also cap each order at one eighth of remaining free cash above the cash reserve;
  skip sizes below **0.03 SOL**. Normal targets are about 0.036 SOL at 24 coins.
  Cap committed open exposure at **0.35 SOL**, counting held cost, pending buys,
  and new orders without assuming pending sells have filled.
  Hold at most five positions and reserve half the
  initial cash. Account for pending buys, position commitments, and transaction
  fees before submitting new orders.
- Never re-enter a mint after a filled buy. Limit the replay to **64 buy submissions**,
  including failed/rejected attempts, with a 150-slot retry cooldown. Track filled
  buy/sell volume and distinct qualifying round trips (at least 0.01 SOL each side).
  Prefer never-attempted mints over retries, then rank by flow quality with a mint
  tie-break. This spreads entries across fresh coins rather than repeated failures.
  The moderately tighter base filters target **at least 24 distinct coins** over
  six hours; coverage is a replay measurement, not a reason to relax entry quality.
- At **1.08×** entry spot, sell half if estimated full-position liquidation after
  curve and sell transaction fees exceeds held cost by at least 4.5%, and the half
  sale would return at least 0.01 SOL after fees. Keep the remainder running with
  a tight trail; only a confirmed partial fill marks profit-taking complete.
  Exit the entire position at **1.18×** or below **0.95×** entry spot.
  Activate trailing at **1.05×**, retain **97.5% of peak**, and use a 1.035× entry
  floor. Include observed intra-batch peaks after the fill slot. Exit immediately
  when five-slot sells exceed buys by at least 2× and total at least 0.15 SOL, or
  on negative 15-slot flow of at least 0.2 SOL or broad sell dominance. Exit fading
  momentum after 60 slots and all positions after 180 slots.
  Exit decisions remain latched through failures; retry with progressively wider
  slippage. Initial entry slippage is 3%, ordinary exit slippage 5%, urgent exit
  slippage 12%; exit retries are capped at 25%.
- Track the last **six completed round-trip net outcomes**, including curve fees
  embedded in fills and all reported transaction fees, including failed attempts.
  With at least four observations, pause entries if at least two thirds are losses
  and their total is negative. Continue exits during the pause. After **45 slots**,
  resume only on a never-attempted mint meeting the normal entry filters plus three
  wallets contributing at least 0.05 SOL net each in the last five slots, at least
  0.3 SOL five-slot net inflow, and 1.5× newest/preceding flow acceleration.
  Every new adverse close can extend the pause. Losses receive a 900-slot cooldown;
  the stronger permanent filled-mint exclusion prevents revenge re-entry entirely.
- Estimate equity using fee-adjusted constant-product liquidation values, capped
  by real SOL reserves. Above **10% peak drawdown**, revert to v2 entry thresholds:
  eight trades, three prior-slot trades, five net buying wallets, 1 SOL net inflow,
  80% buy share, at most 30% concentration, 0.5 SOL newest inflow with 1.6×
  acceleration, a 0.3% breakout, and a 4–30% full-window rise. Disable larger sizes
  (target 0.045 SOL before taper/cash caps) and allow at most three positions.
  At 25%, liquidate and suspend entries;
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

Verification uses a minimal piped hello/batch/done sequence and sparse event
metadata. Targeted scenarios cover 28 distinct coins (normal size tapers from
0.06 to about 0.0335 SOL), half-profit, a failed partial-sale retry, the remaining
position's trail, permanent filled-mint exclusion, and a four-loss regime pause
that resumes only on a fresh multi-wallet impulse. All runs are repeated with
byte-for-byte reply comparison.
Synthetic checks do not establish real replay profitability or the achieved win
rate. The targets are at least 24 higher-quality distinct coins and a win rate above 50%; the
competition still requires at least 20 distinct qualifying mints and drawdown at
most 50%, which must be measured on the actual replay.

## License

MIT — Copyright (c) 2026 Zentium-404. See `LICENSE`.
