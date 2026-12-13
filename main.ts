import { BPS, LAMPORTS_PER_SOL, runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, Curve, OrderInput } from './vendor/makefun-bot.ts';

// All time is replay slot time. Amounts and reserve/fee arithmetic stay integer.
const WINDOW = 45;
const HALF_WINDOW = 15;
const NORMAL_SIZE = 60_000_000n;
const DEFENSIVE_SIZE = 100_000_000n;
const BEST_SIZE = 150_000_000n;
const MIN_SIZE = 30_000_000n;
const MAX_EXPOSURE = 750_000_000n;
const MAX_AGE = 900;
const MAX_CHAIN_SEQ = 160;
const MAX_HOLD = 180;
const MAX_ENTRY_ATTEMPTS = 64;

interface Sample {
  slot: number;
  buy: boolean;
  wallet: string;
  amount: bigint;
  price: number;
}
interface Tape {
  firstSlot: number;
  lastSlot: number;
  samples: Sample[];
  feeBps: bigint;
  chainSeq: number;
}
interface Entry {
  price: number;
  peak: number;
  slot: number;
  exitAttempts: number;
  exiting: boolean;
}
interface Pressure {
  buys: bigint;
  sells: bigint;
  net: bigint;
  newestNet: bigint;
  precedingNet: bigint;
  wallets: number;
  dominance: number;
  buyShare: number;
  high: number;
  firstPrice: number;
  count: number;
  priorCount: number;
  fastBuys: bigint;
  fastSells: bigint;
}

const tapes = new Map<string, Tape>();
const entries = new Map<string, Entry>();
const cooldown = new Map<string, number>();
const bought = new Map<string, bigint>();
const sold = new Map<string, bigint>();
const roundTrips = new Set<string>();
const attempted = new Set<string>();
let peakEquity = 0n;
let halted = false;
let lastPrune = -1;
let entryAttempts = 0;

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function spot(curve: Curve): number {
  if (curve.virtual_token_reserves <= 0n || curve.virtual_quote_reserves <= 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function pressure(tape: Tape | undefined, slot: number): Pressure {
  const wallets = new Map<string, bigint>();
  let buys = 0n;
  let sells = 0n;
  let newestNet = 0n;
  let precedingNet = 0n;
  let high = 0;
  let firstPrice = 0;
  let count = 0;
  let priorCount = 0;
  let fastBuys = 0n;
  let fastSells = 0n;
  for (const sample of tape?.samples ?? []) {
    if (sample.slot < slot - WINDOW) continue;
    count++;
    if (firstPrice === 0) firstPrice = sample.price;
    // Current-slot trades must not define the high they are breaking out above.
    if (sample.slot < slot) {
      high = Math.max(high, sample.price);
      priorCount++;
    }
    if (sample.buy) {
      buys += sample.amount;
    } else sells += sample.amount;
    const signed = sample.buy ? sample.amount : -sample.amount;
    if (sample.wallet) wallets.set(sample.wallet, (wallets.get(sample.wallet) ?? 0n) + signed);
    if (sample.slot > slot - 5) {
      if (sample.buy) fastBuys += sample.amount;
      else fastSells += sample.amount;
    }
    if (sample.slot > slot - HALF_WINDOW) newestNet += signed;
    else if (sample.slot > slot - 2 * HALF_WINDOW) precedingNet += signed;
  }
  let largest = 0n;
  let meaningfulWallets = 0;
  for (const wallet of [...wallets.keys()].sort(compare)) {
    const amount = wallets.get(wallet)!;
    if (amount >= 50_000_000n) meaningfulWallets++;
    if (amount > largest) largest = amount;
  }
  return {
    buys, sells, net: buys - sells, newestNet, precedingNet,
    wallets: meaningfulWallets,
    dominance: buys > 0n ? Number(largest) / Number(buys) : 1,
    buyShare: buys + sells > 0n ? Number(buys) / Number(buys + sells) : 0,
    high, firstPrice, count, priorCount, fastBuys, fastSells,
  };
}

function distribution(p: Pressure): boolean {
  return (p.fastSells >= 150_000_000n && p.fastSells >= p.fastBuys * 2n)
    || (p.newestNet <= -200_000_000n && p.newestNet < p.precedingNet)
    || (p.sells >= 300_000_000n && p.buyShare < 0.40);
}

function liquidation(state: BotState, mint: string, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (!curve || curve.complete || curve.virtual_token_reserves <= 0n) return 0n;
  let gross = tokens * curve.virtual_quote_reserves / (curve.virtual_token_reserves + tokens);
  if (gross > curve.real_quote_reserves) gross = curve.real_quote_reserves;
  const fee = tapes.get(mint)?.feeBps
    ?? BigInt(state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback);
  const net = gross - gross * fee / BPS - state.txFeeLamports();
  return net > 0n ? net : 0n;
}

function ingest(state: BotState, batch: Batch): void {
  for (const event of batch.events) {
    if (event.event !== 'TradeEvent') continue;
    let tape = tapes.get(event.mint);
    if (!tape) {
      tape = {
        firstSlot: event.slot, lastSlot: event.slot, samples: [],
        feeBps: BigInt(state.hello.fees.protocol_bps_fallback)
          + BigInt(state.hello.fees.creator_bps_fallback), chainSeq: 0,
      };
      tapes.set(event.mint, tape);
    }
    tape.lastSlot = event.slot;
    tape.feeBps = BigInt(event.fee_basis_points ?? state.hello.fees.protocol_bps_fallback)
      + BigInt(event.creator_fee_basis_points ?? state.hello.fees.creator_bps_fallback);
    tape.chainSeq = Math.max(tape.chainSeq,
      event.chain_seq ?? state.curves.get(event.mint)?.trades ?? 0);
    const tokens = BigInt(event.virtual_token_reserves);
    const quote = BigInt(event.virtual_quote_reserves);
    if (tokens > 0n && quote > 0n) {
      tape.samples.push({
        slot: event.slot, buy: event.is_buy, wallet: event.user,
        amount: BigInt(event.quote_amount ?? event.sol_amount ?? '0'),
        price: Number(quote) / Number(tokens),
      });
    }
    tape.samples = tape.samples.filter(sample => sample.slot >= state.slot - WINDOW);
  }

  for (const fill of batch.fills) {
    if (fill.side === 'buy' && fill.status === 'filled') {
      bought.set(fill.mint, (bought.get(fill.mint) ?? 0n) + BigInt(fill.quote_lamports));
      const curve = state.curves.get(fill.mint);
      const tokens = BigInt(fill.token_amount);
      const entry = entries.get(fill.mint);
      if (entry && curve && tokens > 0n) {
        // Recover a fill-price estimate from its execution amounts, removing curve
        // fees and correcting the average execution price for our small impact.
        const fee = tapes.get(fill.mint)?.feeBps
          ?? BigInt(state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback);
        const spent = BigInt(fill.quote_lamports);
        const net = spent * BPS / (BPS + fee);
        const impact = curve.virtual_quote_reserves > 0n
          ? Number(net) / Number(curve.virtual_quote_reserves) : 0;
        entry.price = Number(net) / Number(tokens) * (1 + impact);
        entry.peak = entry.price;
        entry.slot = fill.slot;
      }
    } else if (fill.side === 'sell' && fill.status === 'filled') {
      sold.set(fill.mint, (sold.get(fill.mint) ?? 0n) + BigInt(fill.quote_lamports));
      if ((bought.get(fill.mint) ?? 0n) >= 10_000_000n
        && (sold.get(fill.mint) ?? 0n) >= 10_000_000n) roundTrips.add(fill.mint);
      if (!state.positions.has(fill.mint)) {
        entries.delete(fill.mint);
        cooldown.set(fill.mint, state.slot + 150);
      }
    } else if (fill.side === 'buy' && !state.positions.has(fill.mint)) {
      entries.delete(fill.mint);
      cooldown.set(fill.mint, state.slot + 150);
    }
  }

  if (lastPrune < 0 || state.slot - lastPrune >= 300) {
    for (const mint of [...tapes.keys()].sort(compare)) {
      const tape = tapes.get(mint)!;
      tape.samples = tape.samples.filter(sample => sample.slot >= state.slot - WINDOW);
      if (state.slot - tape.lastSlot > MAX_AGE && !entries.has(mint)) tapes.delete(mint);
    }
    for (const mint of [...cooldown.keys()].sort(compare)) {
      if (cooldown.get(mint)! <= state.slot) cooldown.delete(mint);
    }
    lastPrune = state.slot;
  }
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  ingest(state, batch);
  const orders: OrderInput[] = [];
  const pendingMints = new Set<string>();
  for (const id of [...state.pending.keys()].sort(compare)) {
    pendingMints.add(state.pending.get(id)!.order.mint);
  }
  let equity = state.cash;
  for (const mint of [...state.positions.keys()].sort(compare)) {
    equity += liquidation(state, mint, state.positions.get(mint)!.token_amount);
  }
  equity -= BigInt(state.pending.size) * state.txFeeLamports();
  if (equity > peakEquity) peakEquity = equity;
  const drawdown = peakEquity > 0n ? Number(peakEquity - equity) / Number(peakEquity) : 0;
  if (drawdown >= 0.30) halted = true;
  const defensive = drawdown > 0.10;
  const panic = halted || drawdown >= 0.25;
  const orderCap = Math.min(16, state.hello.caps.max_orders_per_batch);
  let free = state.freeCashLamports();
  const tx = state.txFeeLamports();

  // Exits always precede entries; pending sells still occupy a position slot.
  for (const mint of [...state.positions.keys()].sort(compare)) {
    if (orders.length >= orderCap) break;
    if (pendingMints.has(mint)) continue;
    const holding = state.positions.get(mint)!;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const price = spot(curve);
    if (price <= 0) continue;
    let entry = entries.get(mint);
    if (!entry) {
      const estimate = Number(holding.cost_lamports) / Number(holding.token_amount);
      entry = { price: estimate, peak: estimate, slot: state.slot, exitAttempts: 0, exiting: false };
      entries.set(mint, entry);
    }
    entry.peak = Math.max(entry.peak, price);
    for (const sample of tapes.get(mint)?.samples ?? []) {
      if (sample.slot > entry.slot) entry.peak = Math.max(entry.peak, sample.price);
    }
    const p = pressure(tapes.get(mint), state.slot);
    const stop = price <= entry.price * 0.94;
    const trailing = entry.peak >= entry.price * 1.06
      && price <= Math.max(entry.price * 1.035, entry.peak * 0.96);
    const profit = price >= entry.price * 1.14;
    const stale = state.slot - entry.slot >= 60
      && (state.slot - curve.reserves_slot >= 30
        || (p.newestNet <= 0n && price < entry.price * 1.06));
    const selling = distribution(p);
    if (entry.exiting || panic || stop || trailing || profit || selling || stale
      || state.slot - entry.slot >= MAX_HOLD) {
      // Preserve the exit decision through failed transactions and price rebounds.
      entry.exiting = true;
      if (free < tx) continue;
      orders.push({
        side: 'sell', mint, token_amount: holding.token_amount,
        max_slippage_bps: Math.min(2_500, (panic || stop || selling ? 1_200 : 500)
          + entry.exitAttempts * 300),
      });
      entry.exitAttempts++;
      free -= tx;
    }
  }
  if (panic || entryAttempts >= MAX_ENTRY_ATTEMPTS) return orders;

  const candidates: { mint: string; fresh: boolean; score: number; size: bigint }[] = [];
  for (const mint of [...tapes.keys()].sort(compare)) {
    if (bought.has(mint) || state.positions.has(mint) || pendingMints.has(mint)
      || (cooldown.get(mint) ?? -1) > state.slot) continue;
    const tape = tapes.get(mint)!;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete || tape.lastSlot !== state.slot) continue;
    const age = state.slot - (curve.created_slot ?? tape.firstSlot);
    if (age > MAX_AGE || tape.chainSeq > MAX_CHAIN_SEQ
      || curve.real_quote_reserves > 35n * LAMPORTS_PER_SOL
      || curve.real_token_reserves <= 0n) continue;
    const p = pressure(tape, state.slot);
    const price = spot(curve);
    if (p.count < (defensive ? 8 : 6) || p.priorCount < (defensive ? 3 : 2)
      || p.wallets < (defensive ? 5 : 4)
      || p.net < (defensive ? 1_000_000_000n : 650_000_000n)
      || p.buyShare < (defensive ? 0.80 : 0.75)
      || p.dominance > (defensive ? 0.30 : 0.35)
      || p.precedingNet <= 0n || p.newestNet < (defensive ? 500_000_000n : 300_000_000n)
      || p.newestNet * 2n < p.precedingNet * (defensive ? 3n : 2n)
      || p.fastBuys <= p.fastSells || distribution(p)
      || p.high <= 0 || price < p.high * (defensive ? 1.003 : 1.001) || price > p.high * 1.08
      || p.firstPrice <= 0 || price < p.firstPrice * (defensive ? 1.04 : 1.025)
      || price > p.firstPrice * 1.30 || tape.feeBps > 200n) continue;
    const best = p.wallets >= 7 && p.net >= 2_000_000_000n
      && p.buyShare >= 0.88 && p.dominance <= 0.25
      && p.newestNet >= p.precedingNet * 2n;
    const target = defensive ? DEFENSIVE_SIZE : best ? BEST_SIZE : NORMAL_SIZE;
    const cap = state.maxBuyLamports(mint) * 9n / 10n;
    const size = target < cap ? target : cap;
    if (size < MIN_SIZE) continue;
    const score = p.buyShare * 2 + Math.min(p.wallets, 12) * 0.10
      + Math.min(Number(p.net) / Number(LAMPORTS_PER_SOL), 3) * 0.20 - p.dominance;
    candidates.push({ mint, fresh: !attempted.has(mint), score, size });
  }
  // Filled mints never re-enter; fresh signals also outrank retries of failed buys.
  candidates.sort((a, b) => Number(b.fresh) - Number(a.fresh)
    || b.score - a.score || compare(a.mint, b.mint));
  let committed = state.committedPositionCount();
  let exposure = 0n;
  for (const mint of [...state.positions.keys()].sort(compare)) {
    exposure += state.positions.get(mint)!.cost_lamports;
  }
  for (const id of [...state.pending.keys()].sort(compare)) {
    const order = state.pending.get(id)!.order;
    if (order.side === 'buy') exposure += BigInt(order.quote_lamports);
  }
  const positionCap = Math.min(defensive ? 3 : 5, state.hello.caps.max_open_positions);
  // Keep most capital liquid; each fill is fully paid for including its tx fee.
  const cashFloor = BigInt(state.hello.capital.lamports) / 2n;
  for (const candidate of candidates) {
    if (orders.length >= orderCap || committed >= positionCap
      || entryAttempts >= MAX_ENTRY_ATTEMPTS) break;
    if (free - candidate.size - tx < cashFloor || exposure + candidate.size > MAX_EXPOSURE) continue;
    const price = spot(state.curves.get(candidate.mint)!);
    orders.push({ side: 'buy', mint: candidate.mint, quote_lamports: candidate.size, max_slippage_bps: 300 });
    entries.set(candidate.mint, { price, peak: price, slot: state.slot, exitAttempts: 0, exiting: false });
    free -= candidate.size + tx;
    exposure += candidate.size;
    committed++;
    entryAttempts++;
    attempted.add(candidate.mint);
  }
  return orders;
}

await runBot({
  onHello(state) { peakEquity = BigInt(state.hello.capital.lamports); },
  onBatch,
});
