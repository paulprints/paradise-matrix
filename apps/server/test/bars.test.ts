import { describe, expect, it } from 'vitest';
import { COMPLETION_GRACE_S, confirmedIndexAt, crossesGap, displayRef, normalizeBars, type RawBar } from '../src/data/bars.ts';
import { XNYS } from '../src/data/calendar.ts';

const at = (s: string) => Date.parse(s) / 1000;
const row = (t: string, c = 100): RawBar => ({ t: at(t), o: c, h: c + 1, l: c - 1, c, v: 1000 });

describe('normalizeBars — daily', () => {
  const raw = [row('2026-09-03T13:30:00Z'), row('2026-09-04T13:30:00Z'), row('2026-09-08T13:30:00Z'), row('2026-09-09T13:30:00Z')];
  it('aligns to trading dates with exact session ends', () => {
    const { bars } = normalizeBars(raw, 'D', XNYS, at('2026-09-09T15:00:00Z'));
    expect(bars.map((b) => b.label)).toEqual(['2026-09-03', '2026-09-04', '2026-09-08', '2026-09-09']);
    expect(new Date(bars[3]!.end * 1000).toISOString()).toBe('2026-09-09T20:00:00.000Z');
  });
  it('marks the forming bar incomplete until close + grace', () => {
    const mid = normalizeBars(raw, 'D', XNYS, at('2026-09-09T15:00:00Z')).bars;
    expect(mid.map((b) => b.complete)).toEqual([true, true, true, false]);
    const justAfter = normalizeBars(raw, 'D', XNYS, at('2026-09-09T20:05:00Z')).bars;
    expect(justAfter[3]!.complete).toBe(false);
    const later = normalizeBars(raw, 'D', XNYS, at('2026-09-09T20:00:00Z') + COMPLETION_GRACE_S).bars;
    expect(later[3]!.complete).toBe(true);
  });
  it('drops malformed and off-calendar rows with a warning', () => {
    const bad = [...raw, { ...row('2026-09-10T13:30:00Z'), h: 90 }, row('2026-09-07T13:30:00Z') /* Labor Day */, { ...row('2026-09-11T13:30:00Z'), c: NaN }];
    const r = normalizeBars(bad, 'D', XNYS, at('2026-09-12T00:00:00Z'));
    expect(r.bars).toHaveLength(4);
    expect(r.dropped).toBe(3);
    expect(r.warnings[0]).toMatch(/3 malformed/);
  });
});

describe('normalizeBars — weekly/monthly provider quirks', () => {
  it('merges a trailing "live" row into its week, keeping the latest', () => {
    const raw = [row('2026-08-31T13:30:00Z', 100), row('2026-09-08T13:30:00Z', 101), row('2026-09-10T17:42:00Z', 105)];
    const { bars } = normalizeBars(raw, 'W', XNYS, at('2026-09-10T18:00:00Z'));
    expect(bars.map((b) => b.label)).toEqual(['wk 2026-08-31', 'wk 2026-09-07']);
    expect(bars[1]!.c).toBe(105);
    expect(bars.map((b) => b.complete)).toEqual([true, false]);
  });
  it('a month is complete only after its last session closes', () => {
    const raw = [row('2026-08-03T13:30:00Z'), row('2026-09-01T13:30:00Z')];
    expect(normalizeBars(raw, 'M', XNYS, at('2026-09-30T19:00:00Z')).bars.map((b) => b.complete)).toEqual([true, false]);
    expect(normalizeBars(raw, 'M', XNYS, at('2026-10-01T12:00:00Z')).bars.map((b) => b.complete)).toEqual([true, true]);
  });
});

describe('normalizeBars — intraday', () => {
  it('last hourly bar ends at the session close, not start + 60m', () => {
    const { bars } = normalizeBars([row('2026-09-09T19:30:00Z')], '1H', XNYS, at('2026-09-09T19:45:00Z'));
    expect(new Date(bars[0]!.end * 1000).toISOString()).toBe('2026-09-09T20:00:00.000Z');
    expect(bars[0]!.label).toBe('2026-09-09 15:30');
  });
});

describe('confirmedIndexAt / displayRef', () => {
  const raw = [row('2026-09-02T13:30:00Z'), row('2026-09-03T13:30:00Z'), row('2026-09-04T13:30:00Z')];
  const { bars } = normalizeBars(raw, 'D', XNYS, at('2026-09-05T00:00:00Z'));
  it('as-of picks the last bar complete at that instant', () => {
    expect(confirmedIndexAt(bars, null)).toBe(2);
    expect(confirmedIndexAt(bars, at('2026-09-04T15:00:00Z'))).toBe(1);
    expect(confirmedIndexAt(bars, at('2026-09-01T00:00:00Z'))).toBe(-1);
  });
  it('names the next display bar via the calendar (over Labor Day)', () => {
    expect(displayRef(bars, 3, 'D', XNYS)!.label).toBe('2026-09-08');
    expect(displayRef(bars, 1, 'D', XNYS)!.label).toBe('2026-09-03');
  });
  it('rolls an intraday display bar into the next session open via the calendar', () => {
    const h = normalizeBars([row('2026-09-09T19:30:00Z')], '1H', XNYS, at('2026-09-10T00:00:00Z')).bars;
    const next = displayRef(h, 1, '1H', XNYS)!;
    expect(next.label).toBe('2026-09-10 09:30');
    expect(new Date(next.end * 1000).toISOString()).toBe('2026-09-10T14:30:00.000Z');
    // Friday's last 15m bar displays on Monday's first (over the weekend)
    const f = normalizeBars([row('2026-09-11T19:45:00Z')], '15m', XNYS, at('2026-09-12T00:00:00Z')).bars;
    expect(displayRef(f, 1, '15m', XNYS)!.label).toBe('2026-09-14 09:30');
  });
  it('gives windows for future D periods', () => {
    const d = displayRef(bars, 3, 'D', XNYS)!;
    expect([new Date(d.time * 1000).toISOString(), new Date(d.end * 1000).toISOString()]).toEqual(['2026-09-08T13:30:00.000Z', '2026-09-08T20:00:00.000Z']);
  });
});

describe('normalizeBars — provider notes and blank rows', () => {
  it('surfaces provider notes and counts blank rows as dropped', () => {
    const rows: RawBar[] = [
      { ...row('2026-10-14T13:30:00Z'), o: NaN, h: NaN, l: NaN, c: NaN },
      row('2026-10-15T13:30:00Z'),
      { ...row('2026-10-16T13:30:00Z'), note: 'close 709.8 taken from session price' },
    ];
    const r = normalizeBars(rows, 'D', XNYS, at('2026-10-17T01:25:00Z'));
    expect(r.bars.map((b) => b.label)).toEqual(['2026-10-15', '2026-10-16']);
    expect(r.warnings).toContain('1 malformed or off-calendar D row(s) dropped');
    expect(r.warnings).toContain('D 2026-10-16: close 709.8 taken from session price');
  });
});

describe('completion grace scales with timeframe', () => {
  it('a 5m bar is final a minute after it ends; a daily bar fifteen', () => {
    const r = normalizeBars([row('2026-09-09T17:00:00Z'), row('2026-09-09T17:05:00Z')], '5m', XNYS, at('2026-09-09T17:06:00Z')).bars;
    expect(r.map((b) => b.complete)).toEqual([true, false]);
    expect(new Date(r[0]!.ready * 1000).toISOString()).toBe('2026-09-09T17:06:00.000Z');
    const one = normalizeBars([row('2026-09-09T17:00:00Z')], '1m', XNYS, at('2026-09-09T17:01:15Z')).bars;
    expect(one[0]!.complete).toBe(true);
    const d = normalizeBars([row('2026-09-09T13:30:00Z')], 'D', XNYS, at('2026-09-09T20:10:00Z')).bars;
    expect(d[0]!.complete).toBe(false);
  });
});

describe('skipped periods', () => {
  it('finds a day the provider skipped, but not a holiday', () => {
    // 09-07 is Labor Day (no gap); 09-09 is missing from the feed (gap).
    const r = normalizeBars([row('2026-09-03T13:30:00Z'), row('2026-09-04T13:30:00Z'), row('2026-09-08T13:30:00Z'), row('2026-09-10T13:30:00Z')], 'D', XNYS, at('2026-09-12T00:00:00Z'));
    expect(r.gaps).toEqual([3]);
    expect(r.warnings.join(' ')).toMatch(/D bar missing between 2026-09-08 and 2026-09-10/);
  });
  it('says nothing outside the years whose holidays the calendar knows (Thanksgiving 2021)', () => {
    const r = normalizeBars([row('2021-11-24T14:30:00Z'), row('2021-11-26T14:30:00Z')], 'D', XNYS, at('2021-11-27T00:00:00Z'));
    expect(r.gaps).toEqual([]);
  });
  it('withholds a level while its five source bars or its display bar span the gap', () => {
    const gaps = [10]; // bars[10] does not follow bars[9]
    expect(crossesGap(gaps, 8, 1)).toBe(false);  // reads 4–8, drawn on 9
    expect(crossesGap(gaps, 9, 0)).toBe(false);  // reads 5–9, drawn on 9
    expect(crossesGap(gaps, 9, 1)).toBe(true);   // drawn on 10, which is a period late
    expect(crossesGap(gaps, 13, 1)).toBe(true);  // reads 9–13 across the hole
    expect(crossesGap(gaps, 14, 1)).toBe(false); // reads 10–14, all consecutive
  });
});

describe('normalizeBars — intraday', () => {
  it("folds Yahoo's live-quote row (stamped now, one price, no volume) into the bar it falls in", () => {
    const bar = { t: at('2026-12-01T18:55:00Z'), o: 738.95, h: 739.08, l: 738.8, c: 738.85, v: 117_572 };
    const quote = { t: at('2026-12-01T18:58:00Z'), o: 738.73, h: 738.73, l: 738.73, c: 738.73, v: 0 };
    const r = normalizeBars([bar, quote], '5m', XNYS, at('2026-12-01T18:58:30Z'));
    expect(r.bars).toHaveLength(1);
    expect(r.bars[0]).toMatchObject({ t: bar.t, o: 738.95, h: 739.08, l: 738.73, c: 738.73, v: 117_572 });
  });
  it('a quote that opens a new bar starts it on the grid', () => {
    const r = normalizeBars([row('2026-12-01T18:55:00Z'), { ...row('2026-12-01T19:01:00Z', 101), v: 0 }], '5m', XNYS, at('2026-12-01T19:01:30Z'));
    expect(r.bars.map((b) => new Date(b.t * 1000).toISOString().slice(11, 16))).toEqual(['18:55', '19:00']);
  });
  it('drops a stub row at the close (Yahoo 16:00 ET bar) with a warning', () => {
    const r = normalizeBars([row('2026-09-08T19:45:00Z'), row('2026-09-08T20:00:00Z')], '15m', XNYS, at('2026-09-09T00:00:00Z'));
    expect(r.bars.map((b) => new Date(b.t * 1000).toISOString().slice(11, 16))).toEqual(['19:45']);
    expect(r.warnings).toEqual(["1 15m row(s) outside the session dropped (the provider's closing stubs)"]);
  });
});
