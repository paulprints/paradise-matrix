/**
 * "Buy Calls" / "Buy Puts" signals for option contract charts, ported from Paul's two thinkorswim studies.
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
 * One deliberate change: the studies ran on the underlying's chart and read the volume of the at-the-money
 * option for a typed-in expiration (GetATMOption). On an option chart the contract itself is the instrument,
 * so `volume` is this chart's own bar volume and there is no expiration input.
 *
 * As in thinkorswim, a signal needs every input to exist: nothing fires before the 100th bar (the MA),
 * and the newest bar's signal can come and go while that bar is still forming.
 */
export interface SignalBar { o: number; h: number; l: number; c: number; v: number }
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

export function optionSignals(bars: readonly SignalBar[]): OptionSignal[] {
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
    if (![atr[i]!, ma[i]!, m, range, c4, b.o, b.c, b.v].every(Number.isFinite)) continue;
    if (b.c > b.o && b.v < volLimit && m < 0 && b.h < ma[i]! && range < atr[i]! && b.o < c4) out.push({ index: i, kind: 'calls' });
    if (b.c < b.o && b.v > volLimit && m > 0 && b.h > ma[i]! && range > atr[i]! && b.o > c4) out.push({ index: i, kind: 'puts' });
  }
  return out;
}
