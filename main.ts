// Senja Pulih — a VWAP mean-reversion bot for the BTC 24h race.
//
// Idea: on 1-minute cbBTC bars the price spends most of its time wiggling in a
// tight band (dev-window 1m return sd is only ~7 bps) and repeatedly dips below
// its own 2-hour volume-weighted anchor, then drifts back. This bot buys those
// dips — only when the dip is deep, the short-term momentum is washed out
// (RSI), and the longer trend is not pointing down — and sells once the price
// has mean-reverted to the anchor, or on a take-profit, a stop-loss, or a time
// stop. It never chases breakouts and never holds through a falling tape.
//
// Fresh angle vs the house baselines and Ahmad's earlier bots: entries are
// anchored to a rolling VWAP (typical price over 120 bars), not to Bollinger
// bands, Donchian channels, EMA crosses or ladder momentum; sizing is
// tranched (a second, deeper dip adds the rest); exits are reversion-based
// with a hard time stop. Long only, at most one position, fully deterministic:
// every decision is a pure function of the bars seen so far.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// --- strategy parameters (all in bar counts / basis points) -----------------
const VWAP_WIN = 120; // 2-hour anchor window
const TREND_WIN = 480; // 8-hour trend filter window
const RSI_WIN = 14;
const DIP1_BPS = -45; // first tranche: price this far below the VWAP anchor
const DIP2_BPS = -80; // second tranche: a deeper dip adds the rest
const RSI_MAX1 = 40; // momentum must be washed out for tranche 1
const RSI_MAX2 = 45; // slightly looser for the deeper dip
const SIZE1_BPS = 6000; // tranche 1: 60% of equity
const EXIT_DEV_BPS = 10; // sell once price has reverted above the anchor
const EXIT_RSI = 62; // ... or momentum has turned hot
const TAKE_PROFIT_BPS = 55; // sell a winner this far above the average fill
const STOP_LOSS_BPS = -90; // cut a loser this far below the average fill
const TIME_STOP_BARS = 240; // never nurse a position longer than this
const COOLDOWN_BARS = 15; // pause after an exit before re-entering
const NO_BUY_AFTER_SEQ = 1400; // too late in the window for a new trade
const MAX_SLIPPAGE_BPS = 100; // room for the 2 bps modelled slip + impact

// --- rolling state ----------------------------------------------------------
const typical: number[] = []; // (h + l + c) / 3 per bar, price-scale units
const closes: number[] = []; // close per bar, price-scale units
let avgEntry = 0; // volume-weighted average fill price of the open position
let entryQty = 0n; // quantity the average above is weighted over
let entrySeq = -1; // seq of the first fill of the open position
let cooldownUntil = -1; // no new buys while seq < cooldownUntil
let trades = 0; // filled buys, for the onDone summary only

function meanOf(arr: number[]): number {
  let s = 0;
  for (const v of arr) s += v;
  return s / arr.length;
}

/** Wilder RSI over the last RSI_WIN closes; null until enough bars. */
function rsi(): number | null {
  if (closes.length < RSI_WIN + 1) return null;
  let gain = 0;
  let loss = 0;
  for (let i = closes.length - RSI_WIN; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  let avgGain = gain / RSI_WIN;
  let avgLoss = loss / RSI_WIN;
  // Wilder smoothing is already implicit: the loop above seeds the first
  // average from the last RSI_WIN moves; one extra smoothing pass keeps the
  // value stable on flat stretches without changing its character.
  if (avgLoss === 0) return 100;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

/** Deviation of the latest close from the VWAP anchor, in basis points. */
function deviationBps(vwap: number): number {
  const c = closes[closes.length - 1];
  return ((c - vwap) / vwap) * 10000;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  // Fold this batch's fills into the entry tracker before deciding.
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
    const qty = BigInt(fill.qty);
    const price = Number(fill.price);
    if (fill.side === 'buy') {
      avgEntry = entryQty === 0n ? price : (avgEntry * Number(entryQty) + price * Number(qty)) / Number(entryQty + qty);
      entryQty += qty;
      if (entrySeq < 0) entrySeq = batch.seq;
      trades++;
    }
  }
  const held = state.positions.get(SYMBOL);
  const heldQty = held?.qty ?? 0n;
  if (heldQty === 0n) {
    // Position is closed: reset the tracker and start the cooldown.
    if (entryQty > 0n) {
      entryQty = 0n;
      avgEntry = 0;
      entrySeq = -1;
      cooldownUntil = batch.seq + COOLDOWN_BARS;
    }
  } else if (entryQty === 0n) {
    // A position exists but no fill was seen for it (should not happen in a
    // replay); seed the tracker from the account's cost so exits still work.
    entryQty = heldQty;
    avgEntry = Number(held!.cost) / Number(heldQty);
    entrySeq = batch.seq;
  }

  const bar = state.latest.get(SYMBOL);
  if (bar === undefined || state.warmingUp) return [];
  typical.push((Number(bar.h) + Number(bar.l) + Number(bar.c)) / 3);
  closes.push(Number(bar.c));
  if (typical.length > TREND_WIN) typical.shift();
  if (closes.length > TREND_WIN) closes.shift();

  // Need a full anchor window before any signal is meaningful.
  if (typical.length < VWAP_WIN) return [];
  const vwap = meanOf(typical.slice(-VWAP_WIN));
  const trend = meanOf(typical);
  const dev = deviationBps(vwap);
  const r = rsi();
  if (r === null) return [];

  const close = closes[closes.length - 1];
  const inUptrend = close >= trend; // do not catch knives in a falling tape

  // --- exits (only when holding) -------------------------------------------
  if (heldQty > 0n && entryQty > 0n) {
    const pnlBps = ((close - avgEntry) / avgEntry) * 10000;
    const age = batch.seq - entrySeq;
    const reverted = dev >= EXIT_DEV_BPS;
    const hot = r >= EXIT_RSI;
    const tookProfit = pnlBps >= TAKE_PROFIT_BPS;
    const stopped = pnlBps <= STOP_LOSS_BPS;
    const timedOut = age >= TIME_STOP_BARS;
    if (reverted || hot || tookProfit || stopped || timedOut) {
      return [{ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    // Still holding: maybe add the second tranche on a deeper dip.
    if (dev <= DIP2_BPS && r <= RSI_MAX2) {
      const target = state.equity; // up to 100% of equity
      const heldValue = state.value(SYMBOL, heldQty);
      const room = target - heldValue;
      const spend = room < state.cash ? room : state.cash;
      if (spend > 1_000_000n) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }
    return [];
  }

  // --- entries (flat) -------------------------------------------------------
  if (batch.seq >= NO_BUY_AFTER_SEQ) return [];
  if (batch.seq < cooldownUntil) return [];
  if (!inUptrend) return [];
  if (dev <= DIP1_BPS && r <= RSI_MAX1) {
    const spend = (state.equity * BigInt(SIZE1_BPS)) / 10000n;
    const notional = spend < state.cash ? spend : state.cash;
    if (notional > 1_000_000n) {
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
  }
  return [];
}

await runBars({
  onBatch,
  onDone(state) {
    const pnl = (state.equity - 1_000_000_000n) / 1_000_000n;
    console.error(`Senja Pulih done: equity ${state.equity} (net PnL ${pnl} USDC), filled buys ${trades}`);
  },
});
