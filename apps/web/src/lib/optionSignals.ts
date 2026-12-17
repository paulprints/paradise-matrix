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
 * The server picks that contract (at the current price, for the chosen expiration) and sends its volume bars.
 *
 * As in thinkorswim, a signal needs every input to exist: nothing fires before the 100th bar (the MA),
 * nor on bars older than the option's own history, and the newest bar's signal can come and go while it forms.
 */
export interface SignalBar { o: number; h: number; l: number; c: number }

/**
 * The option's volume on each stock bar (matched by bar start). A bar with no option row had no trades: 0.
 * Bars before the option's first row are unknown (NaN): it may not have been listed yet, or history ends there.
 */
export function alignVolume(times: readonly number[], option: ReadonlyArray<readonly [number, number]> | null | undefined): number[] {
  if (!option?.length) return times.map(() => NaN);
  const byT = new Map(option.map(([t, v]) => [t, v]));
  const first = option[0]![0];
  return times.map((t) => (t < first ? NaN : byT.get(t) ?? 0));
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
