import { describe, expect, it } from 'vitest';
import { dayLabel, sessionOver, stepDay, tradingDate, tradingDays } from '../src/lib/days.ts';

const NYSE = { calendar: 'XNYS', timezone: 'America/New_York' } as const;
const CME = { calendar: 'CME-EQUITY', timezone: 'America/Chicago' } as const;
const t = (iso: string) => Date.parse(iso) / 1000;

describe('chart look-back by day', () => {
  it('dates stock bars by New York and futures evening bars by the next trading date', () => {
    expect(tradingDate(t('2026-12-23T20:30:00Z'), NYSE)).toBe('2026-12-23');
    expect(tradingDate(t('2026-12-22T21:00:00Z'), CME)).toBe('2026-12-22'); // 15:00 Chicago
    expect(tradingDate(t('2026-12-22T23:00:00Z'), CME)).toBe('2026-12-23'); // 17:00 Chicago, the new session
    expect(tradingDate(t('2026-12-27T23:00:00Z'), CME)).toBe('2026-12-28'); // Sunday evening is Monday's
    expect(tradingDate(t('2026-07-01T22:00:00Z'), CME)).toBe('2026-07-02'); // the same in summer time
  });

  const times = ['2026-12-22T14:30:00Z', '2026-12-22T20:30:00Z', '2026-12-23T14:30:00Z', '2026-12-23T20:30:00Z', '2026-12-24T14:30:00Z'].map(t);
  const days = tradingDays(times, NYSE);
  it('lists each day with its last bar', () => {
    expect(days).toEqual([{ date: '2026-12-22', last: times[1] }, { date: '2026-12-23', last: times[3] }, { date: '2026-12-24', last: times[4] }]);
  });

  it('during the session: one step back is the prior day', () => {
    expect(stepDay(days, null, -1, false)).toBe('2026-12-23');
    expect(stepDay(days, '2026-12-23', -1, false)).toBe('2026-12-22');
    expect(stepDay(days, '2026-12-22', -1, false)).toBeUndefined();
    expect(stepDay(days, '2026-12-22', 1, false)).toBe('2026-12-23');
    expect(stepDay(days, '2026-12-23', 1, false)).toBeNull();
    expect(stepDay(days, null, 1, false)).toBeUndefined();
  });
  it('after the close, when live shows the next session: one step back is the session that ended', () => {
    expect(stepDay(days, null, -1, true)).toBe('2026-12-24');
    expect(stepDay(days, '2026-12-23', 1, true)).toBe('2026-12-24');
    expect(stepDay(days, '2026-12-24', 1, true)).toBeNull();
    expect(stepDay([], null, -1, true)).toBeUndefined();
  });

  it('a session is over only after a quiet spell, not between two bars', () => {
    const last = { t: 1000, complete: true };
    expect(sessionOver(last, '5m', 300, 1300 + 60)).toBe(false);
    expect(sessionOver(last, '5m', 300, 1300 + 3600)).toBe(true);
    expect(sessionOver({ t: 1000, complete: false }, '5m', 300, 9999)).toBe(false);
    expect(sessionOver(last, 'D', 86400, 1000)).toBe(true);
    expect(sessionOver(undefined, 'D', 86400, 1000)).toBe(false);
  });

  it('labels the day', () => expect(dayLabel('2026-12-23')).toBe('Wed, Dec 23'));
});
