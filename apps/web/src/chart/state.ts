/**
 * Chart data state: decoding the compact wire format, merging live increments,
 * and the timeline of which levels are active when (for heat and hover).
 */
import type { ChartBar, ChartResponse, Frame, Instrument, LevelKey, LevelSegment, LiveTick, Timeframe } from '@paradise/contract';

export interface Segment {
  /** Stable id: tf, key and window start identify a segment uniquely. */
  id: string;
  key: LevelKey;
  tf: Timeframe;
  price: number;
  from: number;
  to: number;
  developing: boolean;
  source: number;
}

export interface ChartState {
  instrument: Instrument;
  chartTf: Timeframe;
  bars: ChartBar[];
  segments: Segment[];
  frames: Frame[];
  lastPrice: ChartResponse['lastPrice'];
  dataSource: string;
  engineVersion: string;
  warnings: string[];
  generatedAt: string;
  /** When the last live tick arrived (unix s); unset without a live feed. */
  tickAt?: number;
}

export function decode(keys: readonly LevelKey[], s: LevelSegment): Segment {
  const [k, tf, price, from, to, basis, source] = s;
  return { id: `${tf}:${basis}:${k}:${from}`, key: keys[k]!, tf, price, from, to, developing: basis === 1, source };
}

/**
 * Apply a response. A full load (since = null) replaces everything. An increment
 * replaces bars from `since` on and every segment whose window ends after `since`;
 * older segments are final and kept (server tests prove the replay is exact).
 */
export function applyChart(prev: ChartState | null, res: ChartResponse): ChartState {
  const segs = res.segments.map((s) => decode(res.keys, s));
  const base = {
    instrument: res.instrument, chartTf: res.chartTf, frames: res.frames, lastPrice: res.lastPrice,
    dataSource: res.dataSource, engineVersion: res.engineVersion, warnings: res.warnings, generatedAt: res.generatedAt,
  };
  if (res.since === null || !prev || prev.chartTf !== res.chartTf) return { ...base, bars: res.bars, segments: sortSegments(segs) };
  const since = res.since;
  // Bars a live tick started that the provider doesn't have yet stay until it does.
  const newest = res.bars[res.bars.length - 1]?.t ?? -Infinity;
  const bars = [...prev.bars.filter((b) => b.t < since), ...res.bars, ...prev.bars.filter((b) => b.t >= since && b.t > newest)];
  const segments = sortSegments([...prev.segments.filter((s) => s.to <= since), ...segs]);
  // While live ticks flow they're ahead of the provider: merge its copy of the forming bar instead of
  // stepping it back (its open is the record; keep the wider range and the newer close).
  const ticking = prev.tickAt !== undefined && Date.parse(res.generatedAt) / 1000 - prev.tickAt < TICK_FRESH_S;
  const mine = prev.bars.find((b) => b.t === newest), theirs = res.bars[res.bars.length - 1];
  if (ticking && mine && theirs && !theirs.complete) {
    bars[bars.indexOf(theirs)] = { ...theirs, h: Math.max(theirs.h, mine.h), l: Math.min(theirs.l, mine.l), c: mine.c, v: Math.max(theirs.v, mine.v) };
    return { ...base, bars, segments, lastPrice: prev.lastPrice, tickAt: prev.tickAt };
  }
  return { ...base, bars, segments, tickAt: prev.tickAt };
}

/** A tick this recent means the live feed is ahead of the provider's forming bar. */
const TICK_FRESH_S = 15;
const BAR_SECONDS: Partial<Record<Timeframe, number>> = { '1m': 60, '5m': 300, '15m': 900, '30m': 1800, '1H': 3600 };

/**
 * Fold one live tick (a second of trading) into the forming candle, or start the
 * next intraday candle on the same grid. Daily and longer: only a forming bar moves;
 * the next one comes with the regular refresh. Levels are never touched.
 */
export function applyTick(prev: ChartState, t: LiveTick): ChartState {
  const last = prev.bars[prev.bars.length - 1];
  if (!last || t.sym !== prev.instrument.symbol || t.s < last.t) return prev;
  const span = BAR_SECONDS[prev.chartTf];
  const live = { lastPrice: { price: t.c, time: new Date(t.e * 1000).toISOString() }, generatedAt: new Date(t.e * 1000).toISOString(), tickAt: t.e };
  const fold = (b: ChartBar): ChartBar => ({ ...b, h: Math.max(b.h, t.h), l: Math.min(b.l, t.l), c: t.c, v: b.v + t.v });
  if (span === undefined) return last.complete ? prev : { ...prev, ...live, bars: [...prev.bars.slice(0, -1), fold(last)] };
  if (t.s < last.t + span) return { ...prev, ...live, bars: [...prev.bars.slice(0, -1), fold(last)] };
  // Whole bar spans from the last bar keep the session grid (9:30, 10:30 … for 1H), even across nights.
  const start = last.t + Math.floor((t.s - last.t) / span) * span;
  return { ...prev, ...live, bars: [...prev.bars, { t: start, o: t.o, h: t.h, l: t.l, c: t.c, v: t.v, complete: false }] };
}

/**
 * Ids of confirmed segments in `next` that replace a developing segment in `prev`
 * (same timeframe, level and window): the moment a forming bar's level becomes final.
 */
export function justConfirmed(prev: readonly Segment[], next: readonly Segment[]): Set<string> {
  const developing = new Set(prev.filter((s) => s.developing).map((s) => s.id));
  // Ids are `${tf}:${basis}:${key}:${from}`; tf has no colon, so the first ':0:' is the basis.
  return new Set(next.filter((s) => !s.developing && developing.has(s.id.replace(':0:', ':1:'))).map((s) => s.id));
}

const sortSegments = (s: Segment[]) => s.sort((a, b) => a.from - b.from || a.to - b.to);

export interface Interval {
  from: number;
  to: number;
  /** Indexes into the segment array active throughout [from, to). */
  active: number[];
}

/**
 * The instant the current-level labels describe. While the last bar is forming: its start. Once it is
 * complete: right after it, so a finished session hands over to the next one. Never past `now`, because
 * a bar can be shorter than its span (early closes, short weeks and months).
 */
export function labelTime(bars: readonly Pick<ChartBar, 't' | 'complete'>[], span: number, now: number): number | null {
  const last = bars[bars.length - 1];
  if (!last) return null;
  if (!last.complete) return last.t;
  return Number.isFinite(now) ? Math.max(last.t, Math.min(last.t + span, now)) : last.t + span;
}

/**
 * Segments to label at `at`: per timeframe, the levels valid then or, when that falls in closed hours,
 * those of the next window (the block drawn right after the last bar). Developing ones always.
 */
export function currentSegments(segments: readonly Segment[], at: number | null): Segment[] {
  if (at === null) return [];
  const live = new Set<Timeframe>(), next = new Map<Timeframe, number>();
  for (const s of segments) {
    if (s.developing || s.to <= at) continue;
    if (s.from <= at) live.add(s.tf);
    else next.set(s.tf, Math.min(next.get(s.tf) ?? Infinity, s.from));
  }
  return segments.filter((s) => s.developing || (s.to > at && (live.has(s.tf) ? s.from <= at : s.from === next.get(s.tf))));
}

/** Sweep segment windows into constant intervals (the set of active levels only changes at boundaries). */
export function buildTimeline(segments: readonly Segment[]): Interval[] {
  if (!segments.length) return [];
  const points = new Set<number>();
  for (const s of segments) { points.add(s.from); points.add(s.to); }
  const edges = [...points].sort((a, b) => a - b);
  const starts = new Map<number, number[]>(), ends = new Map<number, number[]>();
  segments.forEach((s, i) => {
    (starts.get(s.from) ?? starts.set(s.from, []).get(s.from)!).push(i);
    (ends.get(s.to) ?? ends.set(s.to, []).get(s.to)!).push(i);
  });
  const active = new Set<number>();
  const out: Interval[] = [];
  for (let e = 0; e < edges.length - 1; e++) {
    const t = edges[e]!;
    for (const i of ends.get(t) ?? []) active.delete(i);
    for (const i of starts.get(t) ?? []) active.add(i);
    if (active.size) out.push({ from: t, to: edges[e + 1]!, active: [...active] });
  }
  return out;
}

/** Interval containing t, by binary search; null in a gap with no levels. */
export function intervalAt(timeline: readonly Interval[], t: number): Interval | null {
  let lo = 0, hi = timeline.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1, iv = timeline[mid]!;
    if (t < iv.from) hi = mid - 1;
    else if (t >= iv.to) lo = mid + 1;
    else return iv;
  }
  return null;
}
