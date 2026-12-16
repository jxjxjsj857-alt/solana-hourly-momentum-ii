// Free Solana Hourly Bars Sprint II — cross-sectional momentum rotation.
//
// Universe: 7 Solana hourly-bar symbols, long only, 72h forward window, no warm-up.
// Idea: in a short window the best risk-adjusted way to beat equal-weight buy-and-hold
// is to concentrate in the relatively strongest names and step aside from the weakest,
// rather than hold everything. Each hour we score every symbol by a blend of its
// 6h (65%) and 3h (35%) close-to-close momentum (shorter lookbacks while history is
// still building), hold the top 3 at ~24.5% of equity each (just under the 25%
// weight cap), and rotate only on a 6h cadence or when a slot frees up, so fees
// (10 bps + 5 bps slippage each way) do not eat the edge. Risk exits run hourly:
// a 3.5% stop from entry cost, a 1.5% trailing stop once a position is up >1%,
// and an exit when momentum turns clearly negative (< -1.5%) after a 3h minimum hold.
// Rotation out of a held name needs the weakest wanted name to beat it by >1.5%
// of momentum, which avoids churn on noise. Parameters were chosen on the kit's
// dev window with rolling 72h sub-windows (median/mean PnL and beat-buy-and-hold
// rate), not fitted to the full dev window alone. Deterministic: no clock, no
// randomness, no network, no environment reads.

import { BPS, runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 300;
const TOP_K = 3;
const REBALANCE_EVERY = 6; // bars
const WEIGHT_BPS = 2450n; // 24.5% of equity per position
const STOP = -0.035;
const TRAIL_ARM = 0.01;
const TRAIL = -0.015;
const MOM_EXIT = -0.015;
const ROTATE_GAP = 0.015;
const MIN_HOLD = 3; // bars before a momentum exit / rotation
const MIN_ENTRY_SCORE = -0.02; // never buy a name in a steep slide

const closes = new Map<string, number[]>();
const peakValue = new Map<string, number>(); // best value/cost ratio seen per held symbol
const entrySeq = new Map<string, number>();
let firstTradeSeq = -1;

function momentum(series: number[], lookback: number): number | null {
  if (series.length <= lookback) return null;
  const past = series[series.length - 1 - lookback];
  if (!(past > 0)) return null;
  return series[series.length - 1] / past - 1;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 0;
      const close = Number(bar.c) / 10 ** scale;
      const series = closes.get(bar.symbol) ?? [];
      series.push(close);
      if (series.length > 64) series.shift();
      closes.set(bar.symbol, series);
    }
    if (state.warmingUp) return [];
    if (firstTradeSeq < 0) firstTradeSeq = state.seq;
    const elapsed = state.seq - firstTradeSeq;

    // Score every symbol with enough history; lookbacks shrink early on so the
    // bot is invested within the first few hours of a 72h window.
    const scores = new Map<string, number>();
    for (const { symbol } of state.hello.symbols) {
      const series = closes.get(symbol);
      if (series === undefined || series.length < 3) continue;
      const longLb = Math.min(6, series.length - 1);
      const shortLb = Math.max(2, Math.min(3, series.length - 1));
      const long = momentum(series, longLb);
      const short = momentum(series, shortLb);
      if (long === null || short === null) continue;
      scores.set(symbol, 0.65 * long + 0.35 * short);
    }
    if (scores.size === 0) return [];

    const { caps, fees } = state.hello;
    const orders: (SellInput | BuyInput)[] = [];
    const selling = new Set<string>();

    // Hourly risk exits.
    for (const [symbol, held] of state.positions) {
      if (!entrySeq.has(symbol)) entrySeq.set(symbol, state.seq);
      const value = state.value(symbol, held.qty);
      const ratio = held.cost > 0n ? Number(value) / Number(held.cost) : 1;
      const peak = Math.max(peakValue.get(symbol) ?? ratio, ratio);
      peakValue.set(symbol, peak);
      const ret = ratio - 1;
      const drawdown = peak > 0 ? ratio / peak - 1 : 0;
      const heldBars = state.seq - (entrySeq.get(symbol) ?? state.seq);
      const score = scores.get(symbol);
      const exit =
        ret <= STOP ||
        (ret > TRAIL_ARM && drawdown <= TRAIL) ||
        (score !== undefined && score < MOM_EXIT && heldBars >= MIN_HOLD);
      if (exit && orders.length < caps.max_orders_per_bar) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        selling.add(symbol);
      }
    }

    const heldAfterExits = [...state.positions.keys()].filter((s) => !selling.has(s));
    const rebalanceBar = elapsed % REBALANCE_EVERY === 0;
    if (!rebalanceBar && heldAfterExits.length >= TOP_K) return orders;
    if (!rebalanceBar && heldAfterExits.length > 0 && elapsed > 0) {
      // Between rebalances only refill a freed slot, below.
    }

    const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1]).map(([s]) => s);
    const wanted = ranked.slice(0, TOP_K);
    const weakestWanted = wanted.length > 0 ? scores.get(wanted[wanted.length - 1])! : 0;

    // Rotate out held names that fell out of the top set by a clear margin.
    if (rebalanceBar) {
      for (const symbol of heldAfterExits) {
        const heldBars = state.seq - (entrySeq.get(symbol) ?? state.seq);
        const score = scores.get(symbol);
        if (
          !wanted.includes(symbol) &&
          score !== undefined &&
          score < weakestWanted - ROTATE_GAP &&
          heldBars >= MIN_HOLD &&
          orders.length < caps.max_orders_per_bar
        ) {
          const held = state.positions.get(symbol)!;
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          selling.add(symbol);
        }
      }
    }

    // Fill open slots from the wanted set. A sell's proceeds cannot fund a buy in
    // the same reply, so size buys from current cash only.
    let slots = Math.min(TOP_K, caps.max_open_positions) - (state.positions.size - selling.size);
    let cash = state.cash;
    const byWeight = (WEIGHT_BPS * state.equity) / BPS;
    const capWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    for (const symbol of wanted) {
      if (slots <= 0 || orders.length >= caps.max_orders_per_bar) break;
      if (state.positions.has(symbol)) continue; // held or just sold: never rebuy same bar
      if ((scores.get(symbol) ?? -1) < MIN_ENTRY_SCORE) continue;
      let slice = byWeight < capWeight ? byWeight : capWeight;
      const cashSlice = (cash * 98n) / 100n;
      if (slice > cashSlice) slice = cashSlice;
      if (slice < BigInt(fees.min_notional_quote_units) || slice <= 0n) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      entrySeq.set(symbol, state.seq + 1); // fills at next bar's open
      peakValue.delete(symbol);
      cash -= slice;
      slots--;
    }
    for (const symbol of selling) {
      entrySeq.delete(symbol);
      peakValue.delete(symbol);
    }
    return orders;
  },
});
