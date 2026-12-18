import { describe, expect, it } from 'vitest';
import { levelName, TIMEFRAMES, TIMEFRAME_NAMES } from '@paradise/contract';
import { LOCATION_LABELS, PUBLIC_NAMES } from '../src/labels.ts';
import { LEVEL_KEYS } from '../src/chart.ts';

/** The seven structure levels, top to bottom (engine plot → public slug). */
const STRUCTURE = ['Zone Six Top', 'Zone Five Top', 'Envelope Top', 'PLDot', 'Envelope Bottom', 'Zone Two Bottom', 'Zone One Bottom'];

describe('level names: timeframe first, then the label', () => {
  it('names the seven structure levels the partner\'s way, top to bottom, slugs unchanged', () => {
    expect(STRUCTURE.map((p) => [PUBLIC_NAMES[p]!.slug, PUBLIC_NAMES[p]!.label, PUBLIC_NAMES[p]!.short])).toEqual([
      ['zone.u2', 'Outlier Resistance', 'OR'],
      ['zone.u1', 'Exhaust Resistance', 'ER'],
      ['band.upper', 'Resistance', 'R'],
      ['pivot', 'Pivot', 'P'],
      ['band.lower', 'Support', 'S'],
      ['zone.l1', 'Exhaust Support', 'ES'],
      ['zone.l2', 'Outlier Support', 'OS'],
    ]);
  });

  it('reads "Weekly Outlier Resistance" … "Weekly Outlier Support", and W-OR … W-OS', () => {
    const keys = STRUCTURE.map((p) => PUBLIC_NAMES[p]!);
    expect(keys.map((k) => levelName('W', k))).toEqual([
      'Weekly Outlier Resistance', 'Weekly Exhaust Resistance', 'Weekly Resistance', 'Weekly Pivot',
      'Weekly Support', 'Weekly Exhaust Support', 'Weekly Outlier Support',
    ]);
    expect(keys.map((k) => levelName('W', k, 'short'))).toEqual(['W-OR', 'W-ER', 'W-R', 'W-P', 'W-S', 'W-ES', 'W-OS']);
  });

  it('uses the same pattern for every timeframe the app builds', () => {
    const er = PUBLIC_NAMES['Zone Five Top']!;
    expect(TIMEFRAMES.map((tf) => levelName(tf, er))).toEqual([
      'Monthly Exhaust Resistance', 'Weekly Exhaust Resistance', 'Daily Exhaust Resistance', 'Hourly Exhaust Resistance',
      '30-Minute Exhaust Resistance', '15-Minute Exhaust Resistance', '5-Minute Exhaust Resistance', '1-Minute Exhaust Resistance',
    ]);
    expect(TIMEFRAMES.map((tf) => levelName(tf, er, 'short'))).toEqual(['M-ER', 'W-ER', 'D-ER', '1H-ER', '30m-ER', '15m-ER', '5m-ER', '1m-ER']);
    expect(Object.keys(TIMEFRAME_NAMES).sort()).toEqual([...TIMEFRAMES].sort());
  });

  it('every level has a short code, and no two levels share one', () => {
    const shorts = Object.values(PUBLIC_NAMES).map((n) => n.short);
    expect(shorts.every((s) => s.length > 0 && !/\s/.test(s))).toBe(true);
    expect(new Set(shorts).size).toBe(shorts.length);
    expect(levelName('D', PUBLIC_NAMES['H 1-1']!, 'short')).toBe('D-RH');
    expect(levelName('D', PUBLIC_NAMES['5-1 Sell']!)).toBe('Daily T5-1 S');
    expect(levelName('D', PUBLIC_NAMES['5-1 Sell']!, 'short')).toBe('D-T5-1S');
    expect(levelName('W', PUBLIC_NAMES.POC!, 'short')).toBe('W-POC');
  });

  it('chart responses carry the short code with each level key', () => {
    expect(LEVEL_KEYS.every((k) => typeof k.short === 'string' && k.short.length > 0)).toBe(true);
    expect(LEVEL_KEYS.find((k) => k.slug === 'zone.u1')).toMatchObject({ label: 'Exhaust Resistance', short: 'ER' });
  });

  it('names where price sits with the same words', () => {
    expect(LOCATION_LABELS[0]).toBe('Below Outlier Support');
    expect(LOCATION_LABELS[4]).toBe('Pivot – Resistance');
    expect(LOCATION_LABELS[7]).toBe('Above Outlier Resistance');
  });
});
