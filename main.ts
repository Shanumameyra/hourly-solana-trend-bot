// Hourly Solana trend bot for agent-fun/bars-replay/v1.
//
// Strategy (deterministic, offline, no clock / random / environment reads):
//   * Wait for a few hourly bars, then every 6 bars rank the universe by
//     volatility-normalised momentum over 12h and 24h horizons.
//   * Hold up to five names whose score clears a positive threshold, sized
//     by score and inverse volatility, each capped below the 25% weight cap.
//   * Gross exposure rises with the median score and market breadth and
//     falls toward cash when the tape is weak, which is how the bot tries
//     to beat buy-and-hold in down tapes without giving up bull capture.
//   * A 4.5% trailing stop per position is checked every bar, a portfolio
//     drawdown breaker flattens the book after a 14% peak-to-current fall,
//     and late in a 72-bar window no new buys are opened (fee drag).
//   * If almost nothing has traded by bar 54 (a flat, scoreless tape), a
//     small diversified probe position is opened so the minimum-trades
//     guardrail is met.
//
// Orders decided on bar k fill at bar k+1's open in this replay; a sell's
// proceeds never fund a buy in the same reply, so buys are limited to the
// cash already on hand.

import { createInterface } from 'node:readline';

// ---- tuned parameters (see README for the backtest / stress summary) ----
const REBAL_EVERY = 6; // bars between full rebalances
const FIRST_REBAL = 3; // first entry decision, once a little history exists
const TOP_N = 5; // maximum names held
const SCORE_MIN = 0.3; // minimum momentum score to hold a name
const TEMP = 1.2; // softmax temperature over scores
const VOL_POW = 0.5; // inverse-volatility sizing exponent
const CAP = 0.24; // per-name target cap (harness cap is 0.25)
const STOP = 0.045; // trailing stop from the peak close since entry
const HYST = 0.08; // ignore rebalances that move weights less than this
const GROSS_MID = 0.9; // gross exposure at a neutral market score
const GROSS_SLOPE = 0.2; // gross response to the median score
const GROSS_BREADTH = 0.4; // gross response to breadth above/below half
const GROSS_MAX = 0.97;
const BREAKER_DD = 0.14; // portfolio drawdown that flattens the book
const BREAKER_COOL = 9; // bars to stay flat after the breaker fires
const NO_BUY_AFTER = 68; // scored bar after which only sells are sent
const PROBE_BAR = 54; // guardrail probe if almost nothing has traded
const MAX_SLIPPAGE_BPS = 2000; // accept the next open; model slippage is fixed

interface HelloSymbol {
  symbol: string;
  price_scale: number;
  qty_scale: number;
}
interface Bar {
  symbol: string;
  c: string;
}
interface Position {
  symbol: string;
  qty: string;
}
interface Account {
  cash_quote_units: string;
  equity_quote_units: string;
  positions: Position[];
}
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

function stdev(xs: number[]): number {
  if (xs.length === 0) return 0;
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - mean) * (b - mean), 0) / xs.length);
}

class Bot {
  private symbols: HelloSymbol[] = [];
  private warmup = 0;
  private quoteScale = 6;
  private closes = new Map<string, number[]>();
  private peaks = new Map<string, number>();
  private peakEquity = 0;
  private coolUntil = -1;
  private ordersSent = 0;
  private probeDone = false;

  onHello(msg: Record<string, unknown>): void {
    this.symbols = msg.symbols as HelloSymbol[];
    this.warmup = typeof msg.warmup_bars === 'number' ? msg.warmup_bars : 0;
    const capital = msg.capital as { quote_scale?: number } | undefined;
    this.quoteScale = capital?.quote_scale ?? 6;
    for (const s of this.symbols) {
      this.closes.set(s.symbol, []);
      this.peaks.set(s.symbol, 0);
    }
  }

  /** Record this batch's closes; a missing bar repeats the last close. */
  private recordBars(bars: Bar[]): void {
    const bySymbol = new Map(bars.map((b) => [b.symbol, b]));
    for (const s of this.symbols) {
      const hist = this.closes.get(s.symbol)!;
      const bar = bySymbol.get(s.symbol);
      if (bar !== undefined) hist.push(Number(bar.c) / 10 ** s.price_scale);
      else if (hist.length > 0) hist.push(hist[hist.length - 1]!);
    }
  }

  /** Current position value per symbol, in quote currency units. */
  private positionValues(account: Account): Map<string, { value: number; qtyRaw: bigint }> {
    const out = new Map<string, { value: number; qtyRaw: bigint }>();
    for (const s of this.symbols) out.set(s.symbol, { value: 0, qtyRaw: 0n });
    for (const p of account.positions) {
      const meta = this.symbols.find((s) => s.symbol === p.symbol);
      const hist = this.closes.get(p.symbol);
      if (meta === undefined || hist === undefined || hist.length === 0) continue;
      const price = hist[hist.length - 1]!;
      const qty = Number(p.qty) / 10 ** meta.qty_scale;
      out.set(p.symbol, { value: qty * price, qtyRaw: BigInt(p.qty) });
    }
    return out;
  }

  /** Volatility-normalised 12h/24h momentum score and hourly vol per symbol. */
  private scores(): { score: Map<string, number>; vol: Map<string, number> } {
    const score = new Map<string, number>();
    const vol = new Map<string, number>();
    for (const s of this.symbols) {
      const hist = this.closes.get(s.symbol)!;
      const n = hist.length;
      const rets: number[] = [];
      for (let i = Math.max(1, n - 24); i < n; i++) rets.push(Math.log(hist[i]! / hist[i - 1]!));
      const v = Math.max(rets.length >= 4 ? stdev(rets) : 0.008, 0.002);
      vol.set(s.symbol, v);
      let sc = 0;
      for (const [horizon, weight] of [[12, 0.6], [24, 1.0]] as const) {
        const h = Math.min(horizon, n - 1);
        if (h >= 2) sc += (weight * Math.log(hist[n - 1]! / hist[n - 1 - h]!)) / (v * Math.sqrt(h));
      }
      score.set(s.symbol, sc);
    }
    return { score, vol };
  }

  /** Target weights for a rebalance bar, before breaker / late-window rules. */
  private rebalanceTarget(weights: Map<string, number>, k: number, stopped: Set<string>): Map<string, number> | null {
    const { score, vol } = this.scores();
    const all = this.symbols.map((s) => score.get(s.symbol)!);
    const breadth = all.filter((x) => x > 0).length / Math.max(1, all.length);
    const gross = clamp(
      GROSS_MID + GROSS_SLOPE * Math.tanh(median(all) / 0.8) + GROSS_BREADTH * (breadth - 0.5),
      0,
      GROSS_MAX,
    );
    const ranked = [...this.symbols]
      .sort((a, b) => score.get(b.symbol)! - score.get(a.symbol)!)
      .slice(0, TOP_N)
      .filter((s) => score.get(s.symbol)! > SCORE_MIN && !stopped.has(s.symbol));
    const target = new Map<string, number>(this.symbols.map((s) => [s.symbol, 0]));
    if (ranked.length === 0) return target;
    const raw = new Map<string, number>();
    let rawSum = 0;
    for (const s of ranked) {
      const r = Math.exp(Math.min(score.get(s.symbol)!, 3) / TEMP) / vol.get(s.symbol)! ** VOL_POW;
      raw.set(s.symbol, r);
      rawSum += r;
    }
    for (const s of ranked) target.set(s.symbol, (raw.get(s.symbol)! / rawSum) * gross);
    // Cap each name and redistribute the excess over the uncapped names.
    for (let iter = 0; iter < 4; iter++) {
      let excess = 0;
      for (const s of ranked) {
        const t = target.get(s.symbol)!;
        if (t > CAP) {
          excess += t - CAP;
          target.set(s.symbol, CAP);
        }
      }
      if (excess <= 0) break;
      const under = ranked.filter((s) => target.get(s.symbol)! < CAP);
      const underRaw = under.reduce((a, s) => a + raw.get(s.symbol)!, 0);
      if (under.length === 0 || underRaw <= 0) break;
      for (const s of under) target.set(s.symbol, target.get(s.symbol)! + (excess * raw.get(s.symbol)!) / underRaw);
    }
    for (const s of this.symbols) target.set(s.symbol, Math.min(target.get(s.symbol)!, CAP));
    // Hysteresis: skip a rebalance that barely moves the book (fee churn),
    // unless a trailing stop fired and must be honoured now.
    if (k > FIRST_REBAL && stopped.size === 0) {
      let maxMove = 0;
      for (const s of this.symbols) {
        maxMove = Math.max(maxMove, Math.abs(target.get(s.symbol)! - (weights.get(s.symbol) ?? 0)));
      }
      if (maxMove < HYST) return null;
    }
    return target;
  }

  /** Convert target weights into wire orders: sells first, buys cash-limited. */
  private toOrders(
    target: Map<string, number>,
    account: Account,
    seq: number,
  ): Order[] {
    const equity = Number(account.equity_quote_units) / 10 ** this.quoteScale;
    const cash = Number(account.cash_quote_units) / 10 ** this.quoteScale;
    const positions = this.positionValues(account);
    const orders: Order[] = [];
    let id = 0;
    const nextId = (): string => `o${seq}-${id++}`;
    for (const s of this.symbols) {
      const cur = positions.get(s.symbol)!;
      const want = (target.get(s.symbol) ?? 0) * equity;
      if (cur.value > want + 2 && cur.qtyRaw > 0n) {
        let qtyRaw: bigint;
        if (want <= 2) {
          qtyRaw = cur.qtyRaw; // full exit: sell exactly what is held
        } else {
          const hist = this.closes.get(s.symbol)!;
          const price = hist[hist.length - 1]!;
          qtyRaw = BigInt(Math.floor(((cur.value - want) / price) * 10 ** s.qty_scale));
          if (qtyRaw > cur.qtyRaw) qtyRaw = cur.qtyRaw;
        }
        if (qtyRaw > 0n) {
          orders.push({ side: 'sell', client_id: nextId(), symbol: s.symbol, qty: qtyRaw.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }
    let cashLeft = cash; // sell proceeds from this reply cannot fund buys
    for (const s of this.symbols) {
      const cur = positions.get(s.symbol)!;
      const want = (target.get(s.symbol) ?? 0) * equity;
      if (want > cur.value + 2) {
        const spend = Math.min(want - cur.value, cashLeft, Math.max(0, 0.25 * equity - cur.value));
        if (spend >= 2) {
          orders.push({
            side: 'buy',
            client_id: nextId(),
            symbol: s.symbol,
            notional_quote_units: String(Math.floor(spend * 10 ** this.quoteScale)),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          cashLeft -= spend;
        }
      }
    }
    return orders.slice(0, 16);
  }

  onBatch(seq: number, bars: Bar[], account: Account): Order[] {
    this.recordBars(bars);
    const k = seq - this.warmup; // scored bar index
    if (k < 0) return []; // warm-up: build history, never trade
    const equity = Number(account.equity_quote_units) / 10 ** this.quoteScale;
    if (equity <= 0) return [];
    this.peakEquity = Math.max(this.peakEquity, equity);
    const positions = this.positionValues(account);
    const weights = new Map<string, number>();
    let invested = 0;
    for (const s of this.symbols) {
      const w = positions.get(s.symbol)!.value / equity;
      weights.set(s.symbol, w);
      invested += w;
    }
    // Trailing stops, checked on every bar.
    const stopped = new Set<string>();
    for (const s of this.symbols) {
      const hist = this.closes.get(s.symbol)!;
      const last = hist[hist.length - 1]!;
      if ((weights.get(s.symbol) ?? 0) > 0.005) {
        this.peaks.set(s.symbol, Math.max(this.peaks.get(s.symbol)!, last));
        if (last < this.peaks.get(s.symbol)! * (1 - STOP)) stopped.add(s.symbol);
      } else {
        this.peaks.set(s.symbol, last);
      }
    }
    const histLen = Math.min(...this.symbols.map((s) => this.closes.get(s.symbol)!.length));
    const isRebal = k % REBAL_EVERY === 0 || k === FIRST_REBAL;
    let target: Map<string, number> | null = null;
    if (histLen >= 4 && isRebal) {
      target = this.rebalanceTarget(weights, k, stopped);
    } else if (stopped.size > 0) {
      target = new Map(weights);
      for (const sym of stopped) target.set(sym, 0);
    }
    // Portfolio drawdown breaker: flatten and cool off.
    if (equity < this.peakEquity * (1 - BREAKER_DD) && k < 66) {
      if (invested > 0.01) {
        this.coolUntil = k + BREAKER_COOL;
        target = new Map(this.symbols.map((s) => [s.symbol, 0]));
      } else if (k < this.coolUntil && target !== null) {
        target = new Map(this.symbols.map((s) => [s.symbol, 0]));
      }
    }
    // Guardrail probe: a scoreless tape must still reach the trade minimum.
    const targetGross = target === null ? 0 : [...target.values()].reduce((a, b) => a + b, 0);
    if (!this.probeDone && k >= PROBE_BAR && this.ordersSent < 10 && (target === null || targetGross < 0.05)) {
      const { vol } = this.scores();
      const calmest = [...this.symbols].sort((a, b) => vol.get(a.symbol)! - vol.get(b.symbol)!).slice(0, 5);
      target = new Map(this.symbols.map((s) => [s.symbol, 0]));
      for (const s of calmest) target.set(s.symbol, 0.04);
      this.probeDone = true;
    }
    if (target === null) return [];
    if (k >= NO_BUY_AFTER) {
      for (const s of this.symbols) {
        target.set(s.symbol, Math.min(target.get(s.symbol)!, weights.get(s.symbol) ?? 0));
      }
    }
    const orders = this.toOrders(target, account, seq);
    this.ordersSent += orders.length;
    return orders;
  }
}

async function main(): Promise<void> {
  const bot = new Bot();
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.type === 'hello') {
      bot.onHello(msg);
    } else if (msg.type === 'batch') {
      const seq = msg.seq as number;
      const orders = bot.onBatch(seq, msg.bars as Bar[], msg.account as Account);
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq, orders })}\n`);
    } else if (msg.type === 'done') {
      break;
    }
  }
}

await main();

