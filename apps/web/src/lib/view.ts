/**
 * View state lives in the URL, so a view can be bookmarked or shared with
 * another member and reopens exactly (symbol, frames, as-of, options).
 */
import { SYMBOL_MAX, TIMEFRAMES, type LevelGroup, type LevelLabelMode, type Timeframe } from '@paradise/contract';
import type { HeatStyle } from './heat.ts';

export interface ViewState {
  view: 'chart' | 'ladder';
  /** Candle timeframe for the chart view. */
  chartTf: Timeframe;
  symbol: string;
  timeframes: Timeframe[];
  displacement: 0 | 1;
  asOf: string | null;
  developing: boolean;
  groups: LevelGroup[];
  heat: boolean;
  heatStyle: HeatStyle;
  /** Visible span as a multiple of the finest frame's ATR. */
  zoom: number;
  /** TPO profiles on the chart (their settings are kept per browser). */
  tpo: boolean;
  /** Stock charts: the Buy Calls and Buy Puts signals, and the option expiration whose at-the-money volume they read (null = most traded). */
  sigCalls: boolean;
  sigPuts: boolean;
  sigExpiry: string | null;
  /** 'latest': signals on the latest session only. 'days': earlier sessions too, each from its own day's contracts. */
  sigLookback: 'latest' | 'days';
  /** Level labels: "Weekly Exhaust Resistance" (full), "W-ER" (short), or none (lines only). */
  levelLabels: LevelLabelMode;
}

export const DEFAULT_VIEW: ViewState = {
  view: 'chart',
  chartTf: '5m',
  symbol: 'QQQ',
  timeframes: ['D', '15m'],
  displacement: 1,
  asOf: null,
  developing: false,
  groups: ['structure', 'range', 'profile'],
  heat: true,
  heatStyle: 'matrix',
  zoom: 8,
  tpo: false,
  sigCalls: true,
  sigPuts: true,
  sigExpiry: null,
  sigLookback: 'latest',
  levelLabels: 'full',
};

const GROUPS: LevelGroup[] = ['structure', 'range', 'termination', 'profile'];
export const ZOOM_STEPS = [3, 5, 8, 12, 20, 40];

export function parseView(search: string): ViewState {
  const q = new URLSearchParams(search);
  const v = { ...DEFAULT_VIEW };
  if (q.get('v') === 'ladder') v.view = 'ladder';
  const ct = q.get('ct');
  if (ct && (TIMEFRAMES as string[]).includes(ct)) v.chartTf = ct as Timeframe;
  const sym = q.get('s');
  // Option contracts may arrive as O:AAPL261218C00330000 or AAPL 12/18/26 330C; the server validates the rest.
  if (sym && sym.length <= SYMBOL_MAX && /^[A-Za-z0-9./=^: -]+$/.test(sym)) v.symbol = sym.toUpperCase();
  const tf = q.get('tf')?.split(',').filter((t): t is Timeframe => (TIMEFRAMES as string[]).includes(t));
  if (tf?.length) v.timeframes = TIMEFRAMES.filter((t) => tf.includes(t));
  if (q.get('d') === '0') v.displacement = 0;
  const asOf = q.get('asof');
  if (asOf && !Number.isNaN(Date.parse(asOf))) v.asOf = new Date(asOf).toISOString();
  v.developing = q.get('dev') === '1';
  const g = q.get('g')?.split(',').filter((x): x is LevelGroup => (GROUPS as string[]).includes(x));
  if (g) v.groups = g;
  if (q.get('heat') === '0') v.heat = false;
  if (q.get('hs') === 'halftone') v.heatStyle = 'halftone';
  const z = Number(q.get('z'));
  if (ZOOM_STEPS.includes(z)) v.zoom = z;
  v.tpo = q.get('tpo') === '1';
  v.sigCalls = q.get('bc') !== '0';
  v.sigPuts = q.get('bp') !== '0';
  const sx = q.get('sx');
  if (sx && /^\d{4}-\d{2}-\d{2}$/.test(sx)) v.sigExpiry = sx;
  if (q.get('sl') === 'days') v.sigLookback = 'days';
  const ll = q.get('ll');
  if (ll === 'short' || ll === 'off') v.levelLabels = ll;
  return v;
}

export function serializeView(v: ViewState): string {
  const q = new URLSearchParams();
  if (v.view !== 'chart') q.set('v', v.view);
  if (v.chartTf !== DEFAULT_VIEW.chartTf) q.set('ct', v.chartTf);
  q.set('s', v.symbol);
  q.set('tf', v.timeframes.join(','));
  if (v.displacement === 0) q.set('d', '0');
  if (v.asOf) q.set('asof', v.asOf);
  if (v.developing) q.set('dev', '1');
  if (v.groups.join(',') !== DEFAULT_VIEW.groups.join(',')) q.set('g', v.groups.join(','));
  if (!v.heat) q.set('heat', '0');
  if (v.heatStyle !== DEFAULT_VIEW.heatStyle) q.set('hs', v.heatStyle);
  if (v.zoom !== DEFAULT_VIEW.zoom) q.set('z', String(v.zoom));
  if (v.tpo) q.set('tpo', '1');
  if (!v.sigCalls) q.set('bc', '0');
  if (!v.sigPuts) q.set('bp', '0');
  if (v.sigExpiry) q.set('sx', v.sigExpiry);
  if (v.sigLookback === 'days') q.set('sl', 'days');
  if (v.levelLabels !== 'full') q.set('ll', v.levelLabels);
  return `?${q.toString()}`;
}
