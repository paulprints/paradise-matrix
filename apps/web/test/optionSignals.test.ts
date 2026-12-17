import { describe, expect, it } from 'vitest';
import { optionSignals, sma, trueRange, wilders, wma, type SignalBar } from '../src/lib/optionSignals.ts';

const bar = (o: number, h: number, l: number, c: number, v = 5): SignalBar => ({ o, h, l, c, v });
/** 110 quiet bars around 10 (range 1, so ATR ≈ 1 and the 100-bar MA ≈ 10). */
const base = (): SignalBar[] => Array.from({ length: 110 }, () => bar(10, 10.5, 9.5, 10));

/** A slide down, then a small up bar under the MA: every Buy Calls condition holds on the last bar. */
function callsSetup(last: Partial<SignalBar> = {}) {
  const bars = base();
  for (const p of [9.8, 9.6, 9.4, 9.2, 9.0]) bars.push(bar(p + 0.1, p + 0.3, p - 0.1, p));
  bars.push({ ...bar(8.9, 9.05, 8.85, 9.0, 5), ...last });
  return bars;
}
/** A climb, then a wide down bar above the MA on volume: every Buy Puts condition holds on the last bar. */
function putsSetup(last: Partial<SignalBar> = {}) {
  const bars = base();
  for (const p of [10.2, 10.4, 10.6, 10.8, 11.0]) bars.push(bar(p - 0.1, p + 0.1, p - 0.3, p));
  bars.push({ ...bar(11.6, 12.2, 10.6, 10.9, 20), ...last });
  return bars;
}
const at = (bars: SignalBar[]) => optionSignals(bars).filter((s) => s.index === bars.length - 1).map((s) => s.kind);

describe('study building blocks (thinkorswim definitions)', () => {
  it('TrueRange reaches back to the previous close', () => {
    expect(trueRange([bar(10, 11, 9, 10), bar(13, 14, 12.5, 13), bar(8, 9, 7.5, 8)])).toEqual([2, 4, 5.5]);
  });
  it("Wilder's average: seeded with the first simple average, then alpha 1/length", () => {
    const w = wilders([1, 2, 3, 4, 5, 11], 5);
    expect(w.slice(0, 4).every(Number.isNaN)).toBe(true);
    expect(w[4]).toBe(3);
    expect(w[5]).toBeCloseTo(3 + (11 - 3) / 5);
  });
  it('simple and weighted averages', () => {
    expect(sma([1, 2, 3, 4], 2).slice(1)).toEqual([1.5, 2.5, 3.5]);
    expect(wma([1, 2, 3, 4, 5, 6], 6)[5]).toBeCloseTo(91 / 21);
    expect(wma([1, 2, 3], 6).every(Number.isNaN)).toBe(true);
  });
});

describe('Buy Calls', () => {
  it('fires when every condition holds', () => expect(at(callsSetup())).toEqual(['calls']));
  it.each<[string, Partial<SignalBar>]>([
    ['close not above open', { c: 8.9 }],
    ['volume not under 10', { v: 10 }],
    ['high not under the 100-bar MA', { h: 10.5 }],
    ['range not under ATR', { h: 9.05, l: 7.5 }],
    ['open not under close 4 bars back', { o: 9.7, c: 9.9, h: 9.95, l: 9.65 }],
  ])('does not fire: %s', (_why, patch) => expect(at(callsSetup(patch))).not.toContain('calls'));
  it('does not fire when m is not negative (OHLC4 rising)', () => {
    const bars = base();
    for (const p of [9.0, 9.1, 9.2, 9.3, 9.4]) bars.push(bar(p, p + 0.05, p - 0.05, p));
    bars.push(bar(8.95, 9.5, 8.9, 9.45)); // o < close[4] still holds, but OHLC4 has been climbing
    expect(at(bars)).not.toContain('calls');
  });
});

describe('Buy Puts', () => {
  it('fires when every condition holds', () => expect(at(putsSetup())).toEqual(['puts']));
  it.each<[string, Partial<SignalBar>]>([
    ['close not below open', { c: 11.7 }],
    ['volume not over 10', { v: 10 }],
    ['high not over the 100-bar MA', { o: 9.9, h: 9.95, l: 8.4, c: 8.5 }],
    ['range not over ATR', { h: 11.65, l: 11.2, c: 11.3 }],
    ['open not over close 4 bars back', { o: 10.3, h: 12.0, l: 9.8, c: 9.9 }],
  ])('does not fire: %s', (_why, patch) => expect(at(putsSetup(patch))).not.toContain('puts'));
});

describe('warm-up and bad data', () => {
  it('needs 100 bars for the MA: nothing fires before', () => {
    const bars = callsSetup().slice(-90);
    expect(optionSignals(bars)).toEqual([]);
  });
  it('skips bars with missing values instead of guessing', () => {
    expect(at(callsSetup({ v: NaN }))).toEqual([]);
  });
});
