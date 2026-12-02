// Senja Pulih — a VWAP mean-reversion bot for the BTC 24h race.
//
// Idea: on 1-minute cbBTC bars the price spends most of its time wiggling in
// a tight band (dev-window 1m return sd is only ~7 bps) and repeatedly dips
// below its own 90-minute anchor, then drifts back. This bot buys those dips
// — only when the dip is deep and short-term momentum is washed out (RSI) —
// and lets the position run: it exits on a take-profit measured against its
// own average fill, on a wide tail stop-loss, or on a time stop. It never
// chases breakouts and never averages down into a falling tape.
//
// What the dev window taught this bot (measured, not assumed):
// - Exiting on "reversion to the moving anchor" loses money: the anchor
//   itself drifts down during a down-leg, so the exit fires while the price
//   is still below the entry. Exits are therefore measured against the
//   entry price, never against the moving anchor.
// - A tight stop-loss cuts trades that recover; only a wide -150 bps tail
//   stop is kept, and it never triggered on the dev window.
// - A take-profit of +120 bps with a 240-bar time stop kept all three dev
//   trades positive on balance (local grade +$15.85 in simulation, 3 trades).
//
// Fresh angle vs the house baselines and Ahmad's earlier bots: entries are
// anchored to a rolling VWAP (typical price over 90 bars), not to Bollinger
// bands, Donchian channels, EMA crosses or ladder momentum; sizing is a
// single full-equity tranche; exits are take-profit / tail-stop / time-stop
// only. Long only, at most one position, fully deterministic: every decision
// is a pure function of the bars seen so far.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// --- strategy parameters (all in bar counts / basis points) -----------------
const VWAP_WIN = 90; // 90-minute anchor window
const RSI_WIN = 14;
const DIP_BPS = -40; // buy when price is this far below the VWAP anchor
const RSI_MAX = 40; // ... and short-term momentum is washed out
const TAKE_PROFIT_BPS = 120; // sell a winner this far above the average fill
const STOP_LOSS_BPS = -150; // wide tail stop only; never triggered on dev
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
  const avgGain = gain / RSI_WIN;
  const avgLoss = loss / RSI_WIN;
  if (avgLoss === 0) return 100;
  return 100 - 100 / (1 + avgGain / avgLoss);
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
  if (typical.length > VWAP_WIN) typical.shift();
  if (closes.length > VWAP_WIN) closes.shift();

  // Need a full anchor window before any signal is meaningful.
  if (typical.length < VWAP_WIN) return [];
  const vwap = meanOf(typical);
  const close = closes[closes.length - 1];
  const dev = ((close - vwap) / vwap) * 10000;
  const r = rsi();
  if (r === null) return [];

  // --- exits (only when holding) -------------------------------------------
  // Measured against the average fill price, never against the moving
  // anchor: the anchor drifts down in a down-leg and would fire early.
  if (heldQty > 0n && entryQty > 0n) {
    const pnlBps = ((close - avgEntry) / avgEntry) * 10000;
    const age = batch.seq - entrySeq;
    if (pnlBps >= TAKE_PROFIT_BPS || pnlBps <= STOP_LOSS_BPS || age >= TIME_STOP_BARS) {
      return [{ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  }

  // --- entries (flat) -------------------------------------------------------
  if (batch.seq >= NO_BUY_AFTER_SEQ) return [];
  if (batch.seq < cooldownUntil) return [];
  if (dev <= DIP_BPS && r <= RSI_MAX) {
    const notional = state.cash; // one full-equity tranche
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
