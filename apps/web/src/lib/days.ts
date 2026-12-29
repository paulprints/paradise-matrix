/** Looking back on the chart one trading day at a time. */
import type { ChartBar, Instrument, Timeframe } from '@paradise/contract';
import { sessionDate } from './optionSignals.ts';

/** CME sessions open at 17:00 Chicago the evening before, so their trading date is the date seven hours later. */
const EVENING_OPEN_S = 7 * 3600;
/** An intraday session counts as over once nothing has traded for this long after its last bar (delayed feeds run ~10 minutes behind). */
const QUIET_S = 15 * 60;

/** Trading date (YYYY-MM-DD) a bar belongs to. */
export const tradingDate = (t: number, inst: Pick<Instrument, 'calendar' | 'timezone'>) =>
  sessionDate(t + (inst.calendar === 'CME-EQUITY' ? EVENING_OPEN_S : 0), inst.timezone);

export interface Day { date: string; /** Start of the day's last bar. */ last: number }

/** The trading days among the bars, oldest first. */
export function tradingDays(times: readonly number[], inst: Pick<Instrument, 'calendar' | 'timezone'>): Day[] {
  const out: Day[] = [];
  for (const t of times) {
    const date = tradingDate(t, inst), d = out[out.length - 1];
    if (d?.date === date) d.last = t; else out.push({ date, last: t });
  }
  return out;
}

/** True once the newest session has ended: the live view then shows the NEXT session's levels, and one step back is the session itself. */
export function sessionOver(last: Pick<ChartBar, 't' | 'complete'> | undefined, tf: Timeframe, span: number, now: number): boolean {
  return !!last?.complete && (tf === 'D' || now - (last.t + span) > QUIET_S);
}

/** The day one step from `day` (null = live). `undefined` = no such day loaded. */
export function stepDay(days: readonly Day[], day: string | null, by: -1 | 1, over: boolean): string | null | undefined {
  const newest = days.length - (over ? 1 : 2); // the latest day that differs from the live view
  if (day === null) return by === 1 ? undefined : days[newest]?.date;
  if (by === 1) {
    const i = days.findIndex((d) => d.date > day);
    return i < 0 || i > newest ? null : days[i]!.date;
  }
  for (let i = days.length - 1; i >= 0; i--) if (days[i]!.date < day) return days[i]!.date;
  return undefined;
}

/** "Wed, Dec 23" */
export const dayLabel = (date: string) =>
  new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
