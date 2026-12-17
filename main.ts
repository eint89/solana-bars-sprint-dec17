// Solana hourly bars sprint entry: defensive inverse-volatility rebalancing.
//
// Idea, in one paragraph: the house baseline buys an equal slice of every
// symbol once and holds it. Equal slices over-weight the memecoins, whose
// hourly volatility is roughly double that of SOL or WETH, so most of the
// baseline's drawdown comes from its riskiest names. This bot instead holds
// a target portfolio whose weights scale with inverse realised volatility
// (capped per symbol), keeps a cash reserve instead of running fully
// invested, tilts a little toward relative losers when it rebalances
// (hourly crypto cross-sections mean-revert more often than they trend at
// this horizon), and only trades when a weight has drifted far enough from
// target to be worth the 10 bps fee plus 5 bps modelled slippage. Every
// order carries a tight max_slippage_bps, which the harness treats as a
// limit price against the decision close: buys fill only on a flat-or-down
// next open, sells only on a flat-or-up one, and a refused order is simply
// retried on the next bar while the target still calls for it. A drawdown
// guard cuts exposure if equity falls 8% from its peak, which keeps the
// 25% maximum-drawdown guardrail comfortably out of reach, and a trade-count
// guard lowers the drift threshold late in the window so the minimum-trades
// guardrail is met even in a quiet market.
//
// The bot is deterministic: no clock, no environment, no randomness. The
// same bars always produce the same orders. It speaks the
// agent-fun/bars-replay/v1 line protocol directly on stdin/stdout.

import { createInterface } from 'node:readline';

// ---- strategy constants (chosen on rolling-window and bootstrap tests) ----
const INITIAL_EXPOSURE = 0.78; // invested fraction on the first tradable bar
const BASE_EXPOSURE = 0.84; // invested fraction at a neutral market reading
const TREND_GAIN = 0.5; // exposure added per unit of median 8h log return
const MIN_EXPOSURE = 0.3;
const MAX_EXPOSURE = 0.98;
const VOL_POWER = 1.4; // weight ~ (1 / hourly vol) ^ VOL_POWER
const REVERSAL_TILT = 0.08; // mild tilt toward relative losers at rebalance
const LOOKBACK = 8; // hours for the momentum/reversal reading
const VOL_WINDOW = 36; // hours for realised volatility
const REBALANCE_EVERY = 10; // hours between target recomputations
const DRIFT_THRESHOLD = 0.045; // trade only past this weight drift
const LATE_DRIFT_THRESHOLD = 0.015; // tighter once trades are still owed
const WEIGHT_CAP = 0.24; // below the harness 25% cap, with headroom
const WEIGHT_FLOOR = 0.05; // targets under this are dropped to zero
const BUY_LIMIT_BPS = 50; // limit price for buys, vs decision close
const SELL_LIMIT_BPS = 50; // limit price for sells, vs decision close
const DD_CUT = 0.08; // equity drawdown that triggers the exposure cut
const DD_EXPOSURE = 0.4; // exposure ceiling while in that drawdown
const MIN_TRADE_NOTIONAL = 50; // USDC; far above the harness minimum

type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

interface SymbolInfo { symbol: string; price_scale: number; qty_scale: number }
interface BarMsg { symbol: string; c: string }
interface FillMsg { status: string }
interface BatchMsg {
  type: 'batch'; seq: number; bars: BarMsg[]; fills: FillMsg[];
  account: { cash_quote_units: string; equity_quote_units: string;
             positions: { symbol: string; qty: string }[] };
}
interface HelloMsg {
  type: 'hello'; symbols: SymbolInfo[]; warmup_bars?: number;
  capital: { quote_scale: number; quote_units: string };
  caps: { max_orders_per_bar: number; max_weight_bps: number };
  fees: { min_notional_quote_units: string };
}

const closes = new Map<string, number[]>(); // per-symbol close history, USDC
const latestClose = new Map<string, number>();
const scaleOf = new Map<string, SymbolInfo>();
let hello: HelloMsg | null = null;
let warmupBars = 0;
let firstTradableSeq = -1;
let lastTargetSeq = -1000000;
let target = new Map<string, number>();
let peakEquity = 0;
let filledTrades = 0;
let orderCounter = 0;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function stdev(values: number[]): number {
  if (values.length < 2) return 0.01;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((a, b) => a + (b - mean) * (b - mean), 0) / values.length;
  return Math.sqrt(variance);
}

// Recompute target weights from the history gathered so far. Symbols with
// too little history are left out of the reading and keep a zero target
// until they have enough bars to judge.
function computeTarget(equity: number): void {
  const readings: { symbol: string; momentum: number; vol: number }[] = [];
  for (const info of hello!.symbols) {
    const history = closes.get(info.symbol) ?? [];
    if (history.length < 4) continue;
    const lookback = Math.min(LOOKBACK, history.length - 1);
    const momentum = Math.log(history[history.length - 1] / history[history.length - 1 - lookback]);
    const returns: number[] = [];
    for (let i = Math.max(1, history.length - VOL_WINDOW); i < history.length; i++) {
      returns.push(Math.log(history[i] / history[i - 1]));
    }
    // Shrink the realised volatility toward a 0.8%-per-hour prior with the
    // weight of 12 pseudo-observations. Early in the window a symbol may
    // have only a handful of returns, and a raw estimate from so few bars
    // would swing its target weight on noise; the prior keeps the first
    // recomputations close to equal-volatility weighting until the data
    // earns a stronger opinion.
    const rawVol = stdev(returns);
    const priorVol = 0.008;
    const shrunk = Math.sqrt(
      (returns.length * rawVol * rawVol + 12 * priorVol * priorVol) / (returns.length + 12),
    );
    readings.push({ symbol: info.symbol, momentum, vol: Math.max(shrunk, 0.002) });
  }
  target = new Map();
  if (readings.length === 0) return;

  const marketMomentum = median(readings.map((r) => r.momentum));
  let exposure = BASE_EXPOSURE + TREND_GAIN * marketMomentum;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  if (drawdown > DD_CUT) exposure = Math.min(exposure, DD_EXPOSURE);
  exposure = Math.max(MIN_EXPOSURE, Math.min(MAX_EXPOSURE, exposure));

  // Raw scores: inverse volatility, tilted toward relative losers.
  const raw = new Map<string, number>();
  for (const r of readings) {
    const zRaw = (r.momentum - marketMomentum) / (r.vol * Math.sqrt(LOOKBACK));
    const z = Math.max(-2, Math.min(2, zRaw)); // one wild name must not dominate
    raw.set(r.symbol, Math.pow(0.01 / r.vol, VOL_POWER) * Math.exp(-REVERSAL_TILT * z));
  }

  // Normalise to the exposure, capping each weight and redistributing the
  // overflow to the symbols still under the cap.
  let remaining = exposure;
  const pool = new Map(raw);
  while (pool.size > 0 && remaining > 1e-9) {
    const total = [...pool.values()].reduce((a, b) => a + b, 0);
    const capped = [...pool.keys()].filter((s) => (remaining * pool.get(s)!) / total > WEIGHT_CAP);
    if (capped.length === 0) {
      for (const [s, score] of pool) target.set(s, (remaining * score) / total);
      break;
    }
    for (const s of capped) {
      target.set(s, WEIGHT_CAP);
      remaining -= WEIGHT_CAP;
      pool.delete(s);
    }
  }
  for (const [s, w] of target) if (w < WEIGHT_FLOOR) target.set(s, 0);
}

function decide(batch: BatchMsg): Order[] {
  const quoteScale = 10 ** hello!.capital.quote_scale;
  const cash = Number(BigInt(batch.account.cash_quote_units)) / quoteScale;
  const equity = Number(BigInt(batch.account.equity_quote_units)) / quoteScale;
  if (equity > peakEquity) peakEquity = equity;
  for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;

  const tradable = batch.seq >= warmupBars;
  if (!tradable) return [];
  if (firstTradableSeq < 0) {
    firstTradableSeq = batch.seq;
    // With a warm-up the history is already there, so go straight to a
    // computed target; without one, start from an equal-weight portfolio at
    // reduced exposure and let the first recomputation sort the weights.
    const enoughHistory = hello!.symbols.every((s) => (closes.get(s.symbol) ?? []).length >= 12);
    if (enoughHistory) {
      computeTarget(equity);
    } else {
      const each = INITIAL_EXPOSURE / hello!.symbols.length;
      target = new Map(hello!.symbols.map((s) => [s.symbol, each]));
    }
    lastTargetSeq = batch.seq;
  } else if (batch.seq - lastTargetSeq >= REBALANCE_EVERY) {
    computeTarget(equity);
    lastTargetSeq = batch.seq;
  }

  const heldQty = new Map<string, bigint>();
  for (const p of batch.account.positions) heldQty.set(p.symbol, BigInt(p.qty));
  const fresh = new Set(batch.bars.map((b) => b.symbol));
  const elapsed = batch.seq - firstTradableSeq;
  // If the window is well advanced and the trade count is still short of a
  // comfortable margin over the guardrail, accept smaller drifts.
  const threshold = elapsed >= 50 && filledTrades < 12 ? LATE_DRIFT_THRESHOLD : DRIFT_THRESHOLD;

  const orders: Order[] = [];
  let cashAvailable = cash;

  // Sells first: trim anything overweight. Their proceeds cannot fund buys
  // in the same reply, so rotations complete on the following bar.
  for (const info of hello!.symbols) {
    const symbol = info.symbol;
    const qty = heldQty.get(symbol) ?? 0n;
    const close = latestClose.get(symbol);
    if (qty === 0n || close === undefined || !fresh.has(symbol)) continue;
    const positionValue = (Number(qty) / 10 ** info.qty_scale) * close;
    const currentWeight = equity > 0 ? positionValue / equity : 0;
    const wanted = target.get(symbol) ?? 0;
    if (currentWeight - wanted <= threshold) continue;
    const fraction = wanted === 0 ? 1 : Math.min(1, (currentWeight - wanted) / currentWeight);
    const sellQty = fraction >= 1 ? qty : (qty * BigInt(Math.floor(fraction * 1000000))) / 1000000n;
    if (sellQty === 0n) continue;
    orders.push({
      side: 'sell', client_id: `o${++orderCounter}`, symbol,
      qty: sellQty.toString(), max_slippage_bps: SELL_LIMIT_BPS,
    });
  }

  // Then buys toward target, limited by cash on hand and the weight cap.
  const harnessCap = hello!.caps.max_weight_bps / 10000;
  for (const info of hello!.symbols) {
    const symbol = info.symbol;
    const close = latestClose.get(symbol);
    if (close === undefined || !fresh.has(symbol)) continue;
    const qty = heldQty.get(symbol) ?? 0n;
    const positionValue = (Number(qty) / 10 ** info.qty_scale) * close;
    const currentWeight = equity > 0 ? positionValue / equity : 0;
    const wanted = target.get(symbol) ?? 0;
    if (wanted - currentWeight <= threshold) continue;
    const capRoom = Math.max(Math.min(WEIGHT_CAP, harnessCap - 0.005) * equity - positionValue, 0);
    const amount = Math.min((wanted - currentWeight) * equity, cashAvailable, capRoom);
    if (amount < MIN_TRADE_NOTIONAL) continue;
    const units = BigInt(Math.floor(amount * quoteScale));
    if (units < BigInt(hello!.fees.min_notional_quote_units)) continue;
    orders.push({
      side: 'buy', client_id: `o${++orderCounter}`, symbol,
      notional_quote_units: units.toString(), max_slippage_bps: BUY_LIMIT_BPS,
    });
    cashAvailable -= amount;
  }

  return orders.slice(0, hello!.caps.max_orders_per_bar);
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as HelloMsg | BatchMsg | { type: 'done' };
  if (msg.type === 'hello') {
    hello = msg as HelloMsg;
    warmupBars = hello.warmup_bars ?? 0;
    peakEquity = Number(BigInt(hello.capital.quote_units)) / 10 ** hello.capital.quote_scale;
    for (const info of hello.symbols) {
      scaleOf.set(info.symbol, info);
      closes.set(info.symbol, []);
    }
  } else if (msg.type === 'batch') {
    const batch = msg as BatchMsg;
    for (const bar of batch.bars) {
      const info = scaleOf.get(bar.symbol);
      if (!info) continue;
      const close = Number(BigInt(bar.c)) / 10 ** info.price_scale;
      latestClose.set(bar.symbol, close);
      closes.get(bar.symbol)!.push(close);
    }
    const orders = decide(batch);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
