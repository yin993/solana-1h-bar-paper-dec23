// Pullback Sniper: buy the dip inside an hourly uptrend, sell the bounce.
//
// Hourly Solana tokens chop hard. Chasing green bars buys the top of
// the chop; this bot instead waits for a trend to prove itself (the
// 12-hour average above the 36-hour average, price above both) and
// then buys only a one-bar pullback that still closes above the fast
// average. Exits are mechanical: take profit at +6%, cut at -4%, and
// leave if the fast average rolls under the slow one.
//
// Long only, one position per symbol, an eighth of equity per buy,
// never over the weight cap. Deterministic: decisions use only the
// bars delivered so far — no clock, no randomness, no environment.

import { BPS, runBars, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST_BARS = 12;
const SLOW_BARS = 36;
const MAX_SLIPPAGE_BPS = 100;
const STAKE_DIVISOR = 8;
const HISTORY_LIMIT = 72;

// Exit rules, as percentages of cost.
const TAKE_PROFIT_PCT = 106n; // sell at or above 106% of cost
const STOP_LOSS_PCT = 96n; // sell at or below 96% of cost
const PCT_BASE = 100n;

interface Track {
  closes: number[];
  trendUp: boolean; // fast average above slow, price above fast
  pullback: boolean; // this bar dipped but held the fast average
}

const tracks = new Map<string, Track>();

function mean(xs: readonly number[]): number {
  return xs.reduce((a, x) => a + x, 0) / xs.length;
}

function trackFor(symbol: string): Track {
  let track = tracks.get(symbol);
  if (track === undefined) {
    track = { closes: [], trendUp: false, pullback: false };
    tracks.set(symbol, track);
  }
  return track;
}

// Fold one bar into a symbol's history and refresh its trend state.
// A pullback is a down close versus the previous bar that still ends
// above the fast average, inside a proven uptrend.
function pushBar(symbol: string, bar: Bar): Track {
  const track = trackFor(symbol);
  const close = Number(bar.c);
  const prevClose = track.closes.length > 0 ? track.closes[track.closes.length - 1] : close;
  track.closes.push(close);
  if (track.closes.length > HISTORY_LIMIT) track.closes.shift();
  track.trendUp = false;
  track.pullback = false;
  if (track.closes.length >= SLOW_BARS) {
    const fast = mean(track.closes.slice(-FAST_BARS));
    const slow = mean(track.closes.slice(-SLOW_BARS));
    track.trendUp = fast > slow && close > fast;
    track.pullback = track.trendUp && close < prevClose;
  }
  return track;
}

// Should an open position be sold on this bar? value/cost are the
// harness's own quote-unit figures; the trend exit compares the
// averages folded in above.
function shouldSell(value: bigint, cost: bigint, track: Track): boolean {
  if (value * PCT_BASE >= cost * TAKE_PROFIT_PCT) return true;
  if (value * PCT_BASE <= cost * STOP_LOSS_PCT) return true;
  return track.closes.length >= SLOW_BARS && !track.trendUp;
}

function sellOrder(symbol: string, qty: bigint): SellInput {
  return { side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function buyOrder(symbol: string, slice: bigint): BuyInput {
  return { side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    const barBySymbol = new Map<string, Bar>();
    const trackBySymbol = new Map<string, Track>();
    for (const bar of batch.bars) {
      barBySymbol.set(bar.symbol, bar);
      trackBySymbol.set(bar.symbol, pushBar(bar.symbol, bar));
    }

    const { caps, fees } = state.hello;
    const sells: SellInput[] = [];
    const entries: string[] = [];
    for (const { symbol } of state.hello.symbols) {
      const bar = barBySymbol.get(symbol);
      const track = trackBySymbol.get(symbol);
      if (bar === undefined || track === undefined) continue;
      const held = state.positions.get(symbol);
      if (held !== undefined) {
        const value = state.value(symbol, held.qty);
        if (shouldSell(value, held.cost, track)) {
          sells.push(sellOrder(symbol, held.qty));
        }
      } else if (track.pullback && bar.v !== '0') {
        entries.push(symbol);
      }
    }

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    const stake = state.equity / BigInt(STAKE_DIVISOR);
    const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    let room = Math.min(state.hello.symbols.length, caps.max_open_positions) - state.positions.size;
    let cash = state.cash;
    for (const symbol of entries) {
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
      const slice = stake < byWeight ? stake : byWeight;
      const affordable = slice < cash ? slice : cash;
      if (affordable <= 0n || affordable < BigInt(fees.min_notional_quote_units)) break;
      orders.push(buyOrder(symbol, affordable));
      cash -= affordable;
      room--;
    }
    return orders;
  },
});
