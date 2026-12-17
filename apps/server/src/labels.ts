/**
 * The ONE place public naming lives. Engine plot keys are exact vendor labels
 * (kept for traceability against captures); nothing below the API boundary
 * sends them to clients. Review these labels against Paradise's public naming
 * rules — changing a label here changes it everywhere.
 *
 * Charts show a level as its timeframe, then this label ("Weekly Exhaust Resistance"), or as the timeframe's
 * code and the short code ("W-ER"); see TIMEFRAME_NAMES in the contract. The seven structure levels, top to
 * bottom: Outlier Resistance, Exhaust Resistance, Resistance, Pivot, Support, Exhaust Support, Outlier Support.
 */
import type { LevelGroup } from '@paradise/contract';

export interface PublicName { slug: string; label: string; short: string; group: LevelGroup; family: string }

const T = (fam: string, short: string) => ({
  sell: { slug: `${short}.s`, label: `${fam.replace(/^t/, 'T')} S`, short: `${fam.replace(/^t/, 'T')}S`, group: 'termination' as const, family: fam },
  buy: { slug: `${short}.b`, label: `${fam.replace(/^t/, 'T')} B`, short: `${fam.replace(/^t/, 'T')}B`, group: 'termination' as const, family: fam },
});
const t51 = T('t5-1', 't51'), t52 = T('t5-2', 't52'), t52x = T('t5-2x', 't52x'), t53 = T('t5-3', 't53'), t59 = T('t5-9', 't59'),
  t59x = T('t5-9x', 't59x'), t61 = T('t6-1', 't61'), t65 = T('t6-5', 't65'), t66 = T('t6-6', 't66'), t67 = T('t6-7', 't67');

export const PUBLIC_NAMES: Record<string, PublicName> = {
  // Slugs stay as they were (stable ids); only what members read changed.
  'Zone Six Top': { slug: 'zone.u2', label: 'Outlier Resistance', short: 'OR', group: 'structure', family: 'zones' },
  'Zone Five Top': { slug: 'zone.u1', label: 'Exhaust Resistance', short: 'ER', group: 'structure', family: 'zones' },
  'Envelope Top': { slug: 'band.upper', label: 'Resistance', short: 'R', group: 'structure', family: 'bands' },
  PLDot: { slug: 'pivot', label: 'Pivot', short: 'P', group: 'structure', family: 'pivot' },
  'Envelope Bottom': { slug: 'band.lower', label: 'Support', short: 'S', group: 'structure', family: 'bands' },
  'Zone Two Bottom': { slug: 'zone.l1', label: 'Exhaust Support', short: 'ES', group: 'structure', family: 'zones' },
  'Zone One Bottom': { slug: 'zone.l2', label: 'Outlier Support', short: 'OS', group: 'structure', family: 'zones' },
  'Main Channel': { slug: 'channel', label: 'Pivot Channel', short: 'PC', group: 'structure', family: 'channel' },
  'H 1-1': { slug: 'range.high', label: 'Range High', short: 'RH', group: 'range', family: 'range' },
  'L 1-1': { slug: 'range.low', label: 'Range Low', short: 'RL', group: 'range', family: 'range' },
  '1-1 Dot': { slug: 'range.mid', label: 'Range Mid', short: 'RM', group: 'range', family: 'range' },
  '5-1 Sell': t51.sell, '5-1 Buy': t51.buy,
  '5-2 Sell': t52.sell, '5-2 Buy': t52.buy,
  '5-2 Ex Sell': t52x.sell, '5-2 Ex Buy': t52x.buy,
  '5-3 Sell': t53.sell, '5-3 Buy': t53.buy,
  '5-9 Sell': t59.sell, '5-9 Buy': t59.buy,
  '5-9 Ex Sell': t59x.sell, '5-9 Ex Buy': t59x.buy,
  '6-1 Sell': t61.sell, '6-1 Buy': t61.buy,
  '6-5 Sell': t65.sell, '6-5 Buy': t65.buy,
  '6-6 Sell': t66.sell, '6-6 Buy': t66.buy,
  '6-7 Sell': t67.sell, '6-7 Buy': t67.buy,
  POC: { slug: 'poc', label: 'Profile POC', short: 'POC', group: 'profile', family: 'profile' },
  VAH: { slug: 'vah', label: 'Value High', short: 'VAH', group: 'profile', family: 'profile' },
  VAL: { slug: 'val', label: 'Value Low', short: 'VAL', group: 'profile', family: 'profile' },
};

export function publicName(plot: string): PublicName {
  const n = PUBLIC_NAMES[plot];
  if (!n) throw new Error(`no public name for plot "${plot}"`);
  return n;
}

/** Location bands, indexed by how many of the seven structure levels sit below price. */
export const LOCATION_LABELS = [
  'Below Outlier Support',
  'Outlier Support – Exhaust Support',
  'Exhaust Support – Support',
  'Support – Pivot',
  'Pivot – Resistance',
  'Resistance – Exhaust Resistance',
  'Exhaust Resistance – Outlier Resistance',
  'Above Outlier Resistance',
] as const;
