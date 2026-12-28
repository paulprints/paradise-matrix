import { describe, expect, it } from 'vitest';
import type { ChartResponse, LevelKey, LevelSegment } from '@paradise/contract';
import { barIndexAt, barSpan, logicalToTime, timeToLogical } from '../src/chart/time.ts';
import { applyChart, applyTick, buildTimeline, currentSegments, intervalAt, labelTime } from '../src/chart/state.ts';

describe('time ↔ logical', () => {
  // three 5m bars, a gap (overnight), two more
  const times = [0, 300, 600, 10_000, 10_300];
  it('maps bar starts to left edges and positions within bars proportionally', () => {
    expect(timeToLogical(times, 300, 0)).toBe(-0.5);
    expect(timeToLogical(times, 300, 150)).toBe(0);
    expect(timeToLogical(times, 300, 600)).toBe(1.5);
  });
  it('collapses gaps to the boundary between bars', () => {
    expect(timeToLogical(times, 300, 5000)).toBe(2.5);
    expect(timeToLogical(times, 300, 10_000)).toBe(2.5);
  });
  it('extrapolates into the future and the past', () => {
    expect(timeToLogical(times, 300, 10_600)).toBe(4.5);
    expect(timeToLogical(times, 300, 10_900)).toBe(5.5);
    expect(timeToLogical(times, 300, -300)).toBe(-1.5);
  });
  it('logicalToTime inverts it inside bars and in the future', () => {
    for (const t of [0, 150, 299, 300, 10_000, 10_450, 11_000, 12_345, -600]) {
      expect(logicalToTime(times, 300, timeToLogical(times, 300, t))).toBeCloseTo(t, 6);
    }
  });
  it('in the future, closed hours collapse: the next session sits right after the last bar', () => {
    // Last bar 10_300 (ends 10_600). Levels cover until 11_200, nothing overnight, then from 50_000 on.
    const open = [{ from: 9_000, to: 11_200 }, { from: 50_000, to: 51_000 }];
    expect(timeToLogical(times, 300, 11_200, open)).toBe(6.5);       // 600 s of today after the last bar
    expect(timeToLogical(times, 300, 30_000, open)).toBe(6.5);       // overnight collapses to that edge
    expect(timeToLogical(times, 300, 50_300, open)).toBe(7.5);       // next session continues straight on
    expect(timeToLogical(times, 300, 51_600, open)).toBeCloseTo(4.5 + 2_200 / 300); // past the last window: linear again
    for (const t of [10_450, 11_000, 50_100, 50_700, 52_000]) {
      expect(logicalToTime(times, 300, timeToLogical(times, 300, t, open), open)).toBeCloseTo(t, 6);
    }
    expect(timeToLogical(times, 300, 30_000)).toBeCloseTo(4.5 + 19_400 / 300); // without windows: clock time, as before
  });
  it('barIndexAt and barSpan', () => {
    expect([barIndexAt(times, -1), barIndexAt(times, 0), barIndexAt(times, 9_999), barIndexAt(times, 99_999)]).toEqual([-1, 0, 2, 4]);
    expect(barSpan(times)).toBe(300);
    expect(barSpan([5])).toBe(60);
  });
});

const keys: LevelKey[] = [{ slug: 'pivot', label: 'Pivot', short: 'P', group: 'structure', family: 'pivot' }, { slug: 'band.upper', label: 'Resistance', short: 'R', group: 'structure', family: 'bands' }];
const resp = (segments: LevelSegment[], bars: number[], since: number | null): ChartResponse => ({
  instrument: { symbol: 'QQQ', root: 'QQQ', kind: 'equity', tick: 0.01, calendar: 'XNYS', calendarFidelity: 'exact', timezone: 'America/New_York', session: '', adjustment: 'split' },
  generatedAt: '', dataSource: 't', engineVersion: 'e', chartTf: '5m',
  bars: bars.map((t) => ({ t, o: 1, h: 1, l: 1, c: 1, v: 0, complete: true })),
  keys, segments, frames: [], lastPrice: null, since, warnings: [],
});

describe('applyChart', () => {
  it('full load replaces; increment keeps final history and replaces the live tail', () => {
    const full = applyChart(null, resp([[0, '15m', 10, 0, 900, 0, -900], [0, '15m', 11, 900, 1800, 0, 0], [0, '15m', 12, 1800, 2700, 1, 900]], [0, 300, 600, 900, 1200], null));
    expect(full.bars).toHaveLength(5);
    expect(full.segments).toHaveLength(3);
    const next = applyChart(full, resp([[0, '15m', 11.5, 900, 1800, 0, 0], [0, '15m', 13, 1800, 2700, 1, 900]], [1200, 1500], 1200));
    expect(next.bars.map((b) => b.t)).toEqual([0, 300, 600, 900, 1200, 1500]);
    expect(next.segments.map((s) => s.price)).toEqual([10, 11.5, 13]);
    expect(next.segments[2]!.developing).toBe(true);
  });
  it('a different chart timeframe is a full replace', () => {
    const a = applyChart(null, resp([], [0, 300], null));
    const b = applyChart(a, { ...resp([], [0, 900], 900), chartTf: '15m' });
    expect(b.bars.map((x) => x.t)).toEqual([0, 900]);
  });
});

describe('timeline', () => {
  it('splits into constant intervals and finds them', () => {
    const s = applyChart(null, resp([[0, 'D', 100, 0, 3000, 0, -1], [1, '15m', 101, 0, 900, 0, -1], [1, '15m', 102, 900, 1800, 0, 0]], [], null)).segments;
    const tl = buildTimeline(s);
    expect(tl.map((i) => [i.from, i.to, i.active.length])).toEqual([[0, 900, 2], [900, 1800, 2], [1800, 3000, 1]]);
    expect(intervalAt(tl, 950)!.from).toBe(900);
    expect(intervalAt(tl, 3000)).toBeNull();
    expect(intervalAt([], 1)).toBeNull();
  });
});

describe('which levels get labels', () => {
  // Daily levels: Thursday's window closes at 1000 (early), Monday's opens at 90_000. Weekly: this week ends with Thursday.
  const segs = applyChart(null, resp([
    [0, 'D', 7334.55, 0, 1000, 0, -1], [1, 'D', 7370.51, 0, 1000, 0, -1],
    [0, 'D', 7359.99, 90_000, 92_000, 0, 0], [1, 'D', 7395.63, 90_000, 92_000, 0, 0],
    [0, 'M', 7000, 0, 200_000, 0, -1],
  ], [], null)).segments;
  const prices = (at: number | null) => currentSegments(segs, at).map((s) => s.price).sort((a, b) => a - b);
  const bar = (t: number, complete: boolean) => [{ t, complete }];

  it('while the last bar is forming: the session it belongs to', () => {
    expect(prices(labelTime(bar(700, false), 300, 900))).toEqual([7000, 7334.55, 7370.51]);
  });
  it('a complete bar mid-session stays on that session', () => {
    expect(prices(labelTime(bar(400, true), 300, 800))).toEqual([7000, 7334.55, 7370.51]);
  });
  it("after the close: the next session's levels only; a longer timeframe still running keeps its own", () => {
    expect(prices(labelTime(bar(700, true), 300, 50_000))).toEqual([7000, 7359.99, 7395.63]);
  });
  it('a daily bar cut short by an early close hands over too', () => {
    expect(prices(labelTime(bar(0, true), 86_400, 2_000))).toEqual([7000, 7359.99, 7395.63]);
  });
  it('a bar shorter than its span never skips a window', () => {
    // Monthly chart, 30-day span, short month: the clock is before Monday's window ends, the span is past it.
    expect(labelTime(bar(0, true), 100_000, 80_000)).toBe(80_000);
    expect(prices(80_000)).toEqual([7000, 7359.99, 7395.63]);
  });
  it('only the nearest coming window is labelled; developing levels always are', () => {
    const more = applyChart(null, resp([[0, 'D', 1, 0, 10, 0, -1], [0, 'D', 2, 20, 30, 0, 0], [0, 'D', 3, 40, 50, 0, 1], [0, 'D', 4, 40, 50, 1, 2]], [], null)).segments;
    expect(currentSegments(more, 12).map((s) => s.price)).toEqual([2, 4]);
  });
  it('no bars or an unknown clock', () => {
    expect(prices(labelTime([], 300, 0))).toEqual([]);
    expect(labelTime(bar(700, true), 300, NaN)).toBe(1000);
  });
});

import { logicalToX, xToLogical } from '../src/chart/coords.ts';

describe('coords — interpolation around whole-index-only conversion', () => {
  // Mimics Lightweight Charts 5.2.1: whole indexes only (fractional → 0), reverse conversion rounds.
  const ts = {
    logicalToCoordinate: (l: number) => (Number.isInteger(l) ? 100 + l * 8 : 0),
    coordinateToLogical: (x: number) => Math.round((x - 100) / 8),
  };
  it('interpolates fractional positions instead of collapsing to 0', () => {
    expect(ts.logicalToCoordinate(997.5)).toBe(0); // the library behaviour we work around
    expect(logicalToX(ts, 997.5)).toBe(100 + 997.5 * 8);
    expect(logicalToX(ts, 3)).toBe(124);
    expect(logicalToX(ts, -0.5)).toBe(96);
  });
  it('recovers sub-bar positions from pixels', () => {
    for (const l of [0, 0.25, 3.5, 10.75, 1005.4]) expect(xToLogical(ts, 100 + l * 8)).toBeCloseTo(l, 9);
  });
  it('null passes through', () => {
    const none = { logicalToCoordinate: () => null, coordinateToLogical: () => null };
    expect(logicalToX(none, 1.5)).toBeNull();
    expect(xToLogical(none, 10)).toBeNull();
  });
});

describe('live ticks on the forming candle', () => {
  // 5m candles at 0, 300, 600 (QQQ); the last one is forming.
  const base = () => applyChart(null, resp([], [0, 300, 600], null));
  const tick = (s: number, c: number, sym = 'QQQ') => ({ sym, s, e: s + 1, o: c, h: c + 0.5, l: c - 0.5, c, v: 10 });

  it('folds a second inside the forming bar into its high, low, close and volume', () => {
    const s = applyTick(base(), tick(650, 3));
    expect(s.bars).toHaveLength(3);
    expect(s.bars[2]).toMatchObject({ t: 600, o: 1, h: 3.5, l: 1, c: 3, v: 10 });
    expect(s.lastPrice?.price).toBe(3);
    expect(s.lastPrice?.time).toBe(s.generatedAt); // a live price: the top bar can say Live
  });
  it('starts the next candle on the bar grid', () => {
    const s = applyTick(base(), tick(1_000, 2));
    expect(s.bars.map((b) => b.t)).toEqual([0, 300, 600, 900]);
    expect(s.bars[3]).toMatchObject({ o: 2, c: 2, complete: false });
  });
  it('ignores another symbol and anything older than the forming bar', () => {
    const b = base();
    expect(applyTick(b, tick(650, 3, 'SPY'))).toBe(b);
    expect(applyTick(b, tick(100, 3))).toBe(b);
  });
  it('leaves the levels alone, so the chart redraws only the candles', () => {
    const b = base();
    expect(applyTick(b, tick(650, 3)).segments).toBe(b.segments);
  });
  it('a refresh that does not have a tick-started bar yet keeps it', () => {
    const live = applyTick(base(), tick(1_000, 2)); // bars 0, 300, 600, 900 (900 from the tick)
    const next = applyChart(live, resp([], [600], 600)); // the provider only has up to 600 so far
    expect(next.bars.map((b) => b.t)).toEqual([0, 300, 600, 900]);
  });
});

describe('refresh while ticks flow', () => {
  const tick = (s: number, c: number) => ({ sym: 'QQQ', s, e: s + 1, o: c, h: c, l: c, c, v: 10 });
  const at = (s: number) => new Date(s * 1000).toISOString();
  it("merges the provider's forming bar instead of stepping it back", () => {
    let st = applyChart(null, resp([], [0, 300, 600], null));
    st = applyTick(st, tick(650, 5)); // high 5, close 5
    st = applyTick(st, tick(660, 0.5)); // low 0.5, close 0.5
    // The provider's copy is older: no 5 high, no 0.5 low, close 2, but its open is the record.
    const r = { ...resp([], [], 600), generatedAt: at(665), bars: [{ t: 600, o: 1.2, h: 2, l: 0.9, c: 2, v: 5, complete: false }] };
    const next = applyChart(st, r);
    expect(next.bars.at(-1)).toMatchObject({ t: 600, o: 1.2, h: 5, l: 0.5, c: 0.5 });
    expect(next.lastPrice?.price).toBe(0.5);
  });
  it('takes the provider as is once ticks have stopped', () => {
    let st = applyChart(null, resp([], [0, 300, 600], null));
    st = applyTick(st, tick(650, 5));
    const r = { ...resp([], [], 600), generatedAt: at(650 + 60), bars: [{ t: 600, o: 1.2, h: 2, l: 0.9, c: 2, v: 5, complete: false }] };
    expect(applyChart(st, r).bars.at(-1)).toMatchObject({ h: 2, c: 2 });
  });
});
