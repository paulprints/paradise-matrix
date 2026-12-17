/**
 * "Buy Calls" / "Buy Puts" signals for stock charts, ported from Paul's two thinkorswim studies.
 * The conditions are the studies' own, unchanged:
 *
 *   ATR   = MovingAverage(WILDERS, TrueRange(high, close, low), 5)
 *   ma    = Average(close, 100)
 *   range = high - low
 *   m     = 6 * (WMA(OHLC4, 6) - Average(OHLC4, 6)) / (6 - 1)
 *
 *   Buy Calls: close > open and volume < 10 and m < 0 and high < ma and range < ATR and open < close[4]
 *   Buy Puts:  close < open and volume > 10 and m > 0 and high > ma and range > ATR and open > close[4]
 *
 * Prices are the stock chart's own bars. `volume` is the at-the-money option's volume, as in the studies:
 * volume(GetATMOption(GetUnderlyingSymbol(), expirationDate, CALL)) for Buy Calls and the PUT for Buy Puts.
 *
 * A contract only stands for its own day, so volume is worked out session by session: the server sends, for each
 * session asked for, that day's own at-the-money call and put and their volume on that day's bars. Bars of any
 * other session have no option volume (NaN) and never fire. By default only the latest session is asked for.
 *
 * As in thinkorswim, a signal needs every input to exist: nothing fires before the 100th bar (the MA),
 * and the newest bar's signal can come and go while it forms.
 */
export interface SignalBar { o: number; h: number; l: number; c: number }

/** A session's option volume, as the server sends it (see SignalSession). */
export interface SessionVolume { date: string; call: { bars: ReadonlyArray<readonly [number, number]> } | null; put: { bars: ReadonlyArray<readonly [number, number]> } | null }

const ymdFmt = new Map<string, Intl.DateTimeFormat>();
/** Trading date (YYYY-MM-DD) of a bar start, in the instrument's time zone. */
export function sessionDate(t: number, tz: string): string {
  let f = ymdFmt.get(tz);
  if (!f) ymdFmt.set(tz, (f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' })));
  return f.format(t * 1000);
}

/** The latest `n` trading dates among the bars, oldest first (looks back from the newest bar only as far as needed). */
export function latestSessions(times: readonly number[], tz: string, n: number): string[] {
  const out: string[] = [];
  for (let i = times.length - 1; i >= 0 && out.length < n; i--) {
    const d = sessionDate(times[i]!, tz);
    if (out[out.length - 1] !== d && !out.includes(d)) out.push(d);
  }
  return out.reverse();
}

/**
 * Option volume on each stock bar, for one side. Only bars of a session the server covered get a number, from that
 * session's own contract (no row = no trades that bar: 0). Every other bar is NaN: no contract stands for it.
 */
export function sessionVolumes(times: readonly number[], tz: string, sessions: readonly SessionVolume[] | null | undefined, right: 'call' | 'put'): number[] {
  const bySession = new Map<string, Map<number, number>>();
  for (const s of sessions ?? []) { const side = s[right]; if (side) bySession.set(s.date, new Map(side.bars.map(([t, v]) => [t, v]))); }
  if (!bySession.size) return times.map(() => NaN);
  return times.map((t) => { const m = bySession.get(sessionDate(t, tz)); return m ? m.get(t) ?? 0 : NaN; });
}
export interface OptionSignal { index: number; kind: 'calls' | 'puts' }

export const SIGNAL_LEN = { atr: 5, ma: 100, m: 6, lookback: 4, volume: 10 } as const;

/** thinkorswim's TrueRange(high, close, low): the bar's range stretched to the previous close. */
export function trueRange(bars: readonly SignalBar[]): number[] {
  return bars.map((b, i) => {
    const pc = i > 0 ? bars[i - 1]!.c : NaN;
    return Number.isFinite(pc) ? Math.max(b.h, pc) - Math.min(b.l, pc) : b.h - b.l;
  });
}

/** Wilder's average (alpha = 1/length), seeded with the simple average of the first `length` values. NaN before that. */
export function wilders(xs: readonly number[], length: number): number[] {
  const out = new Array<number>(xs.length).fill(NaN);
  let prev = NaN;
  for (let i = 0; i < xs.length; i++) {
    if (i === length - 1) {
      let s = 0;
      for (let j = 0; j < length; j++) s += xs[j]!;
      prev = s / length;
    } else if (i >= length) prev = prev + (xs[i]! - prev) / length;
    out[i] = prev;
  }
  return out;
}

/** Simple moving average; NaN until `length` values exist. */
export function sma(xs: readonly number[], length: number): number[] {
  const out = new Array<number>(xs.length).fill(NaN);
  let s = 0;
  for (let i = 0; i < xs.length; i++) {
    s += xs[i]!;
    if (i >= length) s -= xs[i - length]!;
    if (i >= length - 1) out[i] = s / length;
  }
  return out;
}

/** Linearly weighted moving average (newest weight `length`, oldest 1); NaN until `length` values exist. */
export function wma(xs: readonly number[], length: number): number[] {
  const out = new Array<number>(xs.length).fill(NaN);
  const denom = (length * (length + 1)) / 2;
  for (let i = length - 1; i < xs.length; i++) {
    let s = 0;
    for (let k = 0; k < length; k++) s += xs[i - k]! * (length - k);
    out[i] = s / denom;
  }
  return out;
}

/** `callVolume` / `putVolume`: the at-the-money call's and put's volume on each bar (see alignVolume). */
export function optionSignals(bars: readonly SignalBar[], callVolume: readonly number[], putVolume: readonly number[]): OptionSignal[] {
  const { atr: atrLen, ma: maLen, m: mLen, lookback, volume: volLimit } = SIGNAL_LEN;
  const atr = wilders(trueRange(bars), atrLen);
  const ma = sma(bars.map((b) => b.c), maLen);
  const ohlc4 = bars.map((b) => (b.o + b.h + b.l + b.c) / 4);
  const w = wma(ohlc4, mLen), a = sma(ohlc4, mLen);
  const out: OptionSignal[] = [];
  for (let i = lookback; i < bars.length; i++) {
    const b = bars[i]!;
    const m = (mLen * (w[i]! - a[i]!)) / (mLen - 1);
    const range = b.h - b.l;
    const c4 = bars[i - lookback]!.c;
    if (![atr[i]!, ma[i]!, m, range, c4, b.o, b.c].every(Number.isFinite)) continue;
    const cv = callVolume[i] ?? NaN, pv = putVolume[i] ?? NaN;
    if (Number.isFinite(cv) && b.c > b.o && cv < volLimit && m < 0 && b.h < ma[i]! && range < atr[i]! && b.o < c4) out.push({ index: i, kind: 'calls' });
    if (Number.isFinite(pv) && b.c < b.o && pv > volLimit && m > 0 && b.h > ma[i]! && range > atr[i]! && b.o > c4) out.push({ index: i, kind: 'puts' });
  }
  return out;
}
