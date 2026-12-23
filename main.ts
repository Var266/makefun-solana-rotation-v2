// Hourly Solana rotation bot for the agent-fun/bars-replay/v1 protocol.
//
// Strategy (deterministic, integer/bigint arithmetic only, no clock, no
// randomness, no network): every 6 bars, rank the universe by trailing
// 18-bar return (latest close vs the close 18 batches back, compared
// exactly by cross-multiplication). Hold the top 4 symbols whose return
// is positive, targeted at 25% of equity each. When no symbol has a
// positive trailing return, hold instead the 3 weakest symbols at 10%
// of equity each (a small mean-reversion sleeve, mostly cash).
//
// Rebalancing toward the targets:
//   - a held symbol outside the target set is sold in full;
//   - a held symbol worth more than target + 10% (relative) is trimmed
//     back toward its target value;
//   - a symbol below target is topped up only when the shortfall is
//     more than 3% of equity, so small drifts do not churn fees;
//   - sells are listed before buys in the same reply, and total buys
//     never exceed the cash on hand (sell proceeds land at the next
//     open and cannot fund buys in the same batch); when a rebalance
//     sold anything, its target weights are remembered for one bar so
//     the next batch tops up whatever shortfall the freed cash now
//     covers, instead of leaving that cash idle until the next
//     rebalance 6 bars later.
//
// The bot speaks hello/batch/orders through vendor/makefun-bars.ts:
// runBars hands each batch (the new bar for every symbol plus fills and
// the account) to onBatch, and the returned orders fill at the next
// bar's open. Warm-up batches only build price history.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK_BARS = 18;
const REBALANCE_EVERY = 6;
const TOP_K = 4;
const TOP_WEIGHT_BPS = 2500n; // 25% of equity per momentum holding
const WEAK_K = 3;
const WEAK_WEIGHT_BPS = 1000n; // 10% of equity per mean-reversion holding
const TRIM_BAND_BPS = 1000n; // trim only above target * 1.10
const MIN_TOPUP_BPS = 300n; // skip top-ups of 3% of equity or less
const MAX_SLIPPAGE_BPS = 10_000;

/** Latest close of each symbol as of every batch so far (null before its first bar), by seq. */
const history = new Map<string, (bigint | null)[]>();

/**
 * Target weights (symbol -> bps of equity) of the last rebalance that
 * sold something, kept for exactly one following batch: that batch
 * tops up the shortfalls the sell proceeds now cover.
 */
let pendingWeights: Map<string, bigint> | null = null;

interface Ranked {
  symbol: string;
  now: bigint;
  then: bigint;
}

/** Symbols with both closes needed for the lookback, best trailing return first. */
function rankByReturn(state: BarsState, seq: number): Ranked[] {
  const ranked: Ranked[] = [];
  for (const { symbol } of state.hello.symbols) {
    const closes = history.get(symbol);
    if (closes === undefined) continue;
    const now = closes[seq];
    const then = closes[seq - LOOKBACK_BARS];
    if (now !== null && now !== undefined && then !== null && then !== undefined && then > 0n) {
      ranked.push({ symbol, now, then });
    }
  }
  // now_a / then_a vs now_b / then_b, exactly; ties keep universe order
  // because Array.prototype.sort is stable.
  ranked.sort((a, b) => {
    const left = a.now * b.then;
    const right = b.now * a.then;
    return left > right ? -1 : left < right ? 1 : 0;
  });
  return ranked;
}

/** Target weight in bps of equity per symbol for this rebalance. */
function targetWeights(state: BarsState, seq: number): Map<string, bigint> {
  const ranked = rankByReturn(state, seq);
  const positive = ranked.filter((r) => r.now > r.then);
  const out = new Map<string, bigint>();
  if (positive.length > 0) {
    for (const r of positive.slice(0, TOP_K)) out.set(r.symbol, TOP_WEIGHT_BPS);
  } else if (ranked.length > 0) {
    for (const r of ranked.slice(-WEAK_K)) out.set(r.symbol, WEAK_WEIGHT_BPS);
  }
  return out;
}

/** Target values in quote units for a weight map, at current equity. */
function targetValues(state: BarsState, weights: Map<string, bigint>): Map<string, bigint> {
  const out = new Map<string, bigint>();
  for (const [symbol, bps] of weights) out.set(symbol, (state.equity * bps) / 10_000n);
  return out;
}

/**
 * Buy orders filling shortfalls against the targets that are larger
 * than the top-up floor, in target order, bounded by cash on hand and
 * by each symbol's weight-cap room.
 */
function buyShortfalls(state: BarsState, want: Map<string, bigint>): OrderInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const minTopup = (state.equity * MIN_TOPUP_BPS) / 10_000n;
  const buys: OrderInput[] = [];
  let cashLeft = state.cash;
  for (const [symbol, target] of want) {
    if (cashLeft <= 0n) break;
    if (state.close(symbol) === null) continue;
    const held = state.positions.get(symbol);
    const value = held === undefined ? 0n : state.value(symbol, held.qty);
    const shortfall = target - value;
    if (shortfall <= minTopup) continue;
    let amount = shortfall;
    const room = state.weightRoom(symbol);
    if (amount > room) amount = room;
    if (amount > cashLeft) amount = cashLeft;
    if (amount < minNotional) continue;
    buys.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cashLeft -= amount;
  }
  return buys;
}

function rebalance(state: BarsState, seq: number): OrderInput[] {
  const weights = targetWeights(state, seq);
  if (weights.size === 0) return [];
  const want = targetValues(state, weights);
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const sells: OrderInput[] = [];

  // Sells first: exits in full, then trims of overweight holdings.
  for (const [symbol, pos] of state.positions) {
    const target = want.get(symbol);
    if (target === undefined) {
      if (pos.qty > 0n) {
        sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
      continue;
    }
    const value = state.value(symbol, pos.qty);
    const band = target + (target * TRIM_BAND_BPS) / 10_000n;
    if (value > band && value > 0n) {
      const excess = value - target;
      const qty = (pos.qty * excess) / value;
      if (qty > 0n && excess >= minNotional) {
        sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
  }

  // Buys spend only the cash already on hand; if anything was sold,
  // remember the weights so the next batch tops up the remainder with
  // the proceeds instead of waiting for the next rebalance.
  if (sells.length > 0) pendingWeights = weights;
  const buys = buyShortfalls(state, want);
  return [...sells, ...buys].slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      closes.push(state.close(symbol));
      history.set(symbol, closes);
    }
    if (state.warmingUp) return [];
    if (batch.seq < LOOKBACK_BARS) return [];
    if (batch.seq % REBALANCE_EVERY === 0) return rebalance(state, batch.seq);
    if (pendingWeights !== null) {
      const weights = pendingWeights;
      pendingWeights = null;
      return buyShortfalls(state, targetValues(state, weights))
        .slice(0, state.hello.caps.max_orders_per_bar);
    }
    return [];
  },
});
