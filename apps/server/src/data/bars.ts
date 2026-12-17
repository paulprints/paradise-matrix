/**
 * The bar contract. Providers hand over raw rows; this module turns them into
 * period-aligned bars with explicit start/end and completeness, judged against
 * the exchange calendar at a given instant.
 */
import type { Timeframe } from '@paradise/contract';
import type { EngineBar } from '@paradise/engine';
import { calendarCovers, INTRADAY_SECONDS, nextPeriodKey, nextTradingDay, periodBounds, periodKeyOf, periodLabel, type ExchangeCalendar } from './calendar.ts';

export interface RawBar {
  t: number; o: number; h: number; l: number; c: number; v: number;
  /** Set by a provider when a field came from somewhere other than the bar row itself. */
  note?: string;
}

export interface Bar extends EngineBar {
  readonly key: string;
  readonly label: string;
  /** Instant (unix s) from which the bar counts as final: end + graceFor(tf). */
  readonly ready: number;
}

/**
 * `gaps`: indexes i where bars[i] is not the period right after bars[i-1] (the provider skipped one).
 * D/W/M always; intraday only for `thinlyTraded` instruments (options), whose quiet minutes have no
 * bar: no trade, no bar — never a made-up flat one. Their gap warnings are summarised in one line, and
 * (an owner decision, 2026-12-16) their levels are NOT withheld across gaps: chart.ts/levels.ts show them with that warning.
 * `thinlyTraded` also KEEPS every trade outside the session (pre-market prints, index options'
 * overnight session) as bars on the same grid, instead of dropping them: for options nothing is thrown away.
 */
export interface NormalizeResult { bars: Bar[]; dropped: number; warnings: string[]; gaps: number[] }
export interface NormalizeOptions { thinlyTraded?: boolean }

/** Bars before the source bar that a level's formulas read (the engine's five-bar window). */
const WINDOW_BACK = 4;
/** True when the window a level reads (source − 4 … display) spans a skipped period, so it would be computed and drawn off by one. */
export const crossesGap = (gaps: readonly number[], sourceIndex: number, displacement: number) =>
  gaps.some((g) => g > sourceIndex - WINDOW_BACK && g <= sourceIndex + displacement);

/** Daily/weekly/monthly feeds settle late: wait 15 minutes after the close. */
export const COMPLETION_GRACE_S = 15 * 60;

/**
 * Grace before a bar counts as final. Intraday bars settle within seconds; a
 * 15-minute grace there would hold a 5m chart three bars behind.
 */
export function graceFor(tf: Timeframe): number {
  const span = INTRADAY_SECONDS[tf];
  return span ? Math.min(60, span / 4) : COMPLETION_GRACE_S;
}

const finite = (r: RawBar) => [r.t, r.o, r.h, r.l, r.c].every((x) => typeof x === 'number' && Number.isFinite(x));
const sane = (r: RawBar) => r.h >= r.l && r.h >= Math.min(r.o, r.c) && r.l <= Math.max(r.o, r.c) && r.l > 0;

export function normalizeBars(raw: readonly RawBar[], tf: Timeframe, cal: ExchangeCalendar, now: number, opts: NormalizeOptions = {}): NormalizeResult {
  const warnings: string[] = [];
  let dropped = 0, offSession = 0, keptOutside = 0;
  const byKey = new Map<string, { r: RawBar; start: number; end: number; key: string }>();

  for (const r of [...raw].sort((a, b) => a.t - b.t)) {
    if (!finite(r) || !sane(r)) { dropped++; continue; }
    let key: string, start: number, end: number;
    if (tf === 'D' || tf === 'W' || tf === 'M') {
      key = periodKeyOf(cal, tf, r.t);
      const b = periodBounds(cal, tf, key);
      if (!b) { dropped++; continue; } // a row on a non-trading period
      ({ start, end } = b);
    } else {
      const span = INTRADAY_SECONDS[tf]!;
      const date = cal.sessionDateOf(r.t), open = cal.sessionOpen(date), sessionEnd = cal.sessionClose(date);
      const outside = r.t >= sessionEnd || r.t < open;
      // A row outside its session (Yahoo's 16:00 ET closing stub) is no session bar, and its window would run past the close.
      // Thinly traded instruments keep it: a real trade, placed on the same grid extended past the session.
      if (outside && !opts.thinlyTraded) { dropped++; offSession++; continue; }
      if (outside) keptOutside++;
      // On the session's bar grid: Yahoo's trailing live-quote row is stamped "now" (e.g. 18:58 on a 5m chart).
      start = open + Math.floor((r.t - open) / span) * span;
      key = String(start);
      end = outside ? start + span : Math.min(start + span, sessionEnd);
      const prev = byKey.get(key);
      if (prev && r.t > prev.r.t) {
        // A later tick inside an existing bar: extend that bar instead of replacing it with a flat one-price row.
        const p = prev.r;
        byKey.set(key, { ...prev, r: { ...p, h: Math.max(p.h, r.h), l: Math.min(p.l, r.l), c: r.c, v: p.v + r.v } });
        continue;
      }
    }
    // Two rows in one period (D/W/M: a provider's trailing "live" row is the whole period so far): keep the later one.
    const prev = byKey.get(key);
    if (!prev || r.t >= prev.r.t) byKey.set(key, { r, start, end, key });
  }
  if (dropped > offSession) warnings.push(`${dropped - offSession} malformed or off-calendar ${tf} row(s) dropped`);
  if (offSession) warnings.push(`${offSession} ${tf} row(s) outside the session dropped (the provider's closing stubs)`);
  if (keptOutside) warnings.push(`${keptOutside} ${tf} trade row(s) outside ${cal.session.split(' (')[0]} kept`);
  for (const { r, key } of byKey.values()) if (r.note) warnings.push(`${tf} ${periodLabel(tf, key, cal, r.t)}: ${r.note}`);

  const grace = graceFor(tf);
  const bars = [...byKey.values()]
    .sort((a, b) => a.start - b.start)
    .map(({ r, start, end, key }) => ({
      key, t: start, end, o: r.o, h: r.h, l: r.l, c: r.c, v: r.v || 0,
      ready: end + grace,
      complete: now >= end + grace,
      label: periodLabel(tf, key, cal, start),
    }));

  // Completeness is monotonic: anything before a complete bar is complete.
  let seen = false, repaired = false;
  for (let i = bars.length - 1; i >= 0; i--) {
    if (bars[i]!.complete) seen = true;
    else if (seen) { bars[i] = { ...bars[i]!, complete: true }; repaired = true; }
  }
  if (repaired) warnings.push('completeness ordering repaired');
  const gaps: number[] = [];
  if (tf === 'D' || tf === 'W' || tf === 'M') {
    for (let i = 1; i < bars.length; i++) {
      if (nextPeriodKey(cal, tf, bars[i - 1]!.key) === bars[i]!.key) continue;
      // Outside the tabulated holiday years a holiday looks like a skipped day: only flag what the calendar can vouch for.
      if (!calendarCovers(cal, bars[i - 1]!.t) || !calendarCovers(cal, bars[i]!.t)) continue;
      gaps.push(i);
      if (!opts.thinlyTraded) warnings.push(`${tf} bar missing between ${bars[i - 1]!.label} and ${bars[i]!.label}; levels whose bars span it are withheld`);
    }
    if (opts.thinlyTraded && gaps.length) warnings.push(`${tf}: ${gaps.length} period(s) with no trades (no bar is drawn for them); levels whose bars span one are shown but may be off`);
  } else if (opts.thinlyTraded) {
    for (let i = 1; i < bars.length; i++) {
      const prev = bars[i - 1]!;
      const date = cal.sessionDateOf(prev.t);
      const expected = prev.end < cal.sessionClose(date) ? prev.end : cal.sessionOpen(nextTradingDay(cal, date));
      // Only missing time is a gap; a kept after-hours or pre-market bar arriving before the next open is not.
      if (bars[i]!.t <= expected) continue;
      if (!calendarCovers(cal, prev.t) || !calendarCovers(cal, bars[i]!.t)) continue;
      gaps.push(i);
    }
    // One summary, not one line per quiet minute.
    if (gaps.length) warnings.push(`${tf}: ${gaps.length} stretch(es) with no trades (no bar is drawn for them); levels whose bars span one are shown but may be off`);
  }
  return { bars, dropped, warnings, gaps };
}

/** Index of the last bar complete at `asOf` (unix s). −1 when none. */
export function confirmedIndexAt(bars: readonly Bar[], asOf: number | null): number {
  for (let i = bars.length - 1; i >= 0; i--) {
    const b = bars[i]!;
    if (asOf === null ? b.complete : b.ready <= asOf && b.complete) return i;
  }
  return -1;
}

/**
 * Name the display bar at `index`, which may be past the data, with its time window.
 * D/W/M: the next calendar periods. Intraday: steps bar by bar, rolling into the next
 * trading session's open at a session close. Null when there is nothing to anchor to.
 */
export function displayRef(bars: readonly Bar[], index: number, tf: Timeframe, cal: ExchangeCalendar): { time: number; end: number; label: string } | null {
  const b = bars[index];
  if (b) return { time: b.t, end: b.end, label: b.label };
  const last = bars[bars.length - 1];
  if (!last || index < 0) return null;
  const k = index - (bars.length - 1);
  if (tf === 'D' || tf === 'W' || tf === 'M') {
    const key = nextPeriodKey(cal, tf, last.key, k);
    const bounds = periodBounds(cal, tf, key);
    return bounds ? { time: bounds.start, end: bounds.end, label: periodLabel(tf, key, cal, bounds.start) } : null;
  }
  const span = INTRADAY_SECONDS[tf]!;
  let t = last.t;
  for (let n = 0; n < k; n++) {
    const date = cal.sessionDateOf(t);
    const next = t + span;
    t = next < cal.sessionClose(date) ? next : cal.sessionOpen(nextTradingDay(cal, date));
  }
  const close = cal.sessionClose(cal.sessionDateOf(t));
  return { time: t, end: Math.min(t + span, close > t ? close : t + span), label: periodLabel(tf, String(t), cal, t) };
}
