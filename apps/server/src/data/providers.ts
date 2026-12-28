/**
 * Market data providers. Each returns raw rows only — no completeness, no
 * alignment; bars.ts owns the contract.
 *
 * Adjustment policy: split-adjusted, NOT dividend-adjusted, for every provider
 * (Yahoo chart `quote` arrays are split-adjusted; the bundled data server uses
 * auto_adjust=False). Mixing policies across providers is what made the old
 * stack disagree with itself.
 */
import type { Timeframe } from '@paradise/contract';
import type { RawBar } from './bars.ts';
import { monthKey, weekKey } from './calendar.ts';
import { localYmd } from './time.ts';
import { massiveClient } from './massive.ts';

export interface Provider {
  readonly id: string;
  fetch(symbol: string, tf: Timeframe, signal?: AbortSignal): Promise<RawBar[]>;
  /** Symbols this provider serves. Absent = every symbol. */
  accepts?(symbol: string): boolean;
}

/** Option contracts arrive in Massive's form (O:AAPL261218C00330000). */
export const isOptionSymbol = (symbol: string) => symbol.startsWith('O:');
const notOption = (symbol: string) => !isOptionSymbol(symbol);

export class ProviderError extends Error {
  constructor(readonly provider: string, message: string) { super(`${provider}: ${message}`); }
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Longest span one bar of each timeframe can cover — bounds the session-summary match. */
const BAR_SPAN_S: Record<Timeframe, number> = { '1m': 60, '5m': 300, '15m': 900, '30m': 1800, '1H': 3600, D: 86_400, W: 7 * 86_400, M: 32 * 86_400 };

/** No range = all history by explicit dates: with `range=max` Yahoo silently sends 3-MONTH bars for long-lived symbols (AAPL, MSFT, ^GSPC). */
const YAHOO_PARAMS: Record<Timeframe, { interval: string; range?: string }> = {
  '1m': { interval: '1m', range: '7d' },
  '5m': { interval: '5m', range: '60d' },
  '15m': { interval: '15m', range: '60d' },
  '30m': { interval: '30m', range: '60d' },
  '1H': { interval: '60m', range: '730d' },
  D: { interval: '1d', range: '5y' },
  W: { interval: '1wk', range: '10y' },
  M: { interval: '1mo' },
};

export function yahooProvider(fetchImpl: FetchLike = fetch, base = 'https://query1.finance.yahoo.com', clock: () => number = () => Date.now() / 1000): Provider {
  async function load(symbol: string, tf: Timeframe, p: { interval: string; range?: string }, signal?: AbortSignal): Promise<{ rows: RawBar[]; tz: string; granularity?: string }> {
    const span = p.range ? `range=${p.range}` : `period1=0&period2=${Math.floor(clock())}`;
    const url = `${base}/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${p.interval}&${span}&includePrePost=false&events=div%2Csplit`;
    const res = await fetchImpl(url, { headers: { 'User-Agent': 'Mozilla/5.0 (paradise-matrix)' }, signal: signal ?? AbortSignal.timeout(15_000) });
    if (!res.ok) throw new ProviderError('yahoo', `HTTP ${res.status} for ${symbol} ${tf}`);
    const json: any = await res.json();
    const r = json?.chart?.result?.[0];
    if (!r) throw new ProviderError('yahoo', json?.chart?.error?.description ?? `no data for ${symbol}`);
    const ts: number[] = r.timestamp ?? [];
    const q = r.indicators?.quote?.[0] ?? {};
    const meta = r.meta ?? {};
    const out: RawBar[] = [];
    for (let i = 0; i < ts.length; i++) {
      let o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i];
      let note: string | undefined;
      // Yahoo sometimes publishes the latest bar with open/high/low but a blank close
      // for a while after the session ends. Its session summary (meta) carries the
      // real last price for that same session — use it only when the summary's
      // timestamp falls inside this exact bar.
      const last = i === ts.length - 1;
      const price = meta.regularMarketPrice, at = meta.regularMarketTime;
      if (last && c == null && o != null && h != null && l != null && Number.isFinite(price)
          && Number.isFinite(at) && at >= ts[i]! && at < ts[i]! + BAR_SPAN_S[tf]) {
        c = price;
        h = Math.max(h, price);
        l = Math.min(l, price);
        note = `close ${price} taken from Yahoo's session price (bar row had a blank close)`;
      }
      // Incomplete rows are passed on as NaN so normalisation drops them WITH a warning.
      if (o == null || h == null || l == null || c == null) { o = h = l = c = NaN; }
      out.push({ t: ts[i]!, o, h, l, c, v: q.volume?.[i] ?? 0, ...(note ? { note } : {}) });
    }
    if (!out.some((b) => Number.isFinite(b.c))) throw new ProviderError('yahoo', `empty series for ${symbol} ${tf}`);
    return { rows: out, tz: meta.exchangeTimezoneName ?? 'America/New_York', granularity: meta.dataGranularity };
  }

  return {
    id: 'yahoo',
    accepts: notOption,
    async fetch(symbol, tf, signal) {
      const p = YAHOO_PARAMS[tf];
      const got = await load(symbol, tf, p, signal);
      // Yahoo can answer with coarser bars than asked for, and only says so in the metadata.
      const coarser = (tf === 'D' || tf === 'W' || tf === 'M') && got.granularity !== undefined && got.granularity !== p.interval;
      if (tf !== 'M') {
        if (coarser) throw new ProviderError('yahoo', `sent ${got.granularity} bars instead of ${p.interval} for ${symbol}`);
        return got.rows;
      }
      const monthly = coarser ? [] : got.rows;
      if (!coarser && !missingMonths(monthly, got.tz)) return monthly;
      const daily = await load(symbol, 'D', { interval: '1d' }, signal).catch(() => null);
      if (!daily || (daily.granularity !== undefined && daily.granularity !== '1d')) {
        if (coarser) throw new ProviderError('yahoo', `sent ${got.granularity} bars instead of 1mo for ${symbol}`);
        return monthly; // the gaps stay, and normalisation warns about them
      }
      return fillMonths(monthly, daily.rows, got.tz);
    },
  };
}

const opensMonth = (r: RawBar, tz: string) => Number.isFinite(r.c) && localYmd(r.t, tz).endsWith('-01');

/**
 * Yahoo stamps monthly bars on the 1st, and for futures leaves out every month whose 1st is a Sunday
 * (2026-02, 2026-03, 2026-11 ...). True when a month between the first and last row has no such bar.
 */
function missingMonths(rows: readonly RawBar[], tz: string): boolean {
  const has = new Set(rows.filter((r) => opensMonth(r, tz)).map((r) => monthKey(localYmd(r.t, tz))));
  const keys = rows.map((r) => monthKey(localYmd(r.t, tz))).sort();
  const last = keys[keys.length - 1];
  for (let k = keys[0]; k && last && k <= last; ) {
    if (!has.has(k)) return true;
    const [y, m] = k.split('-').map(Number) as [number, number];
    k = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
  }
  return false;
}

/** Yahoo's own monthly bars, with the months it left out built from its daily bars (the two agree wherever both exist). */
function fillMonths(monthly: readonly RawBar[], daily: readonly RawBar[], tz: string): RawBar[] {
  const key = (r: RawBar) => monthKey(localYmd(r.t, tz));
  const has = new Set(monthly.filter((r) => opensMonth(r, tz)).map(key));
  const built = groupDaily(daily, 'M', tz).filter((r) => !has.has(key(r)));
  const replaced = new Set(built.map(key));
  return [...monthly.filter((r) => !replaced.has(key(r))), ...built].sort((a, b) => a.t - b.t);
}

/** The bundled data-server (data-server/server.py) or any service returning [{time,open,high,low,close,volume}]. */
export function externalProvider(baseUrl: string, apiKey?: string, fetchImpl: FetchLike = fetch): Provider {
  return {
    id: 'external',
    accepts: notOption,
    async fetch(symbol, tf, signal) {
      const url = new URL('/ohlc', baseUrl);
      url.searchParams.set('ticker', symbol);
      url.searchParams.set('timeframe', tf);
      url.searchParams.set('limit', '5000');
      const headers: Record<string, string> = {};
      if (apiKey) headers['X-API-Key'] = apiKey;
      const res = await fetchImpl(url.toString(), { headers, signal: signal ?? AbortSignal.timeout(20_000) });
      if (!res.ok) throw new ProviderError('external', `HTTP ${res.status} for ${symbol} ${tf}`);
      const json: any = await res.json();
      const rows: any[] = Array.isArray(json) ? json : json?.candles ?? json?.data ?? [];
      const out: RawBar[] = rows.map((c) => {
        let t = typeof c.time === 'string' ? Date.parse(c.time) / 1000 : Number(c.time);
        if (t > 1e12) t = Math.floor(t / 1000);
        // A blank (null) price must stay NaN, not become 0, so normalisation drops the row WITH a warning.
        return { t, o: Number(c.open ?? NaN), h: Number(c.high ?? NaN), l: Number(c.low ?? NaN), c: Number(c.close ?? NaN), v: Number(c.volume ?? 0) };
      });
      if (!out.length) throw new ProviderError('external', `empty series for ${symbol} ${tf}`);
      return out;
    },
  };
}

/**
 * Massive REST aggregates, for option contracts (O:AAPL261218C00330000) only; stocks keep their
 * configured providers. The key travels ONLY in the Authorization header, never in a URL, a log
 * line or an error message, and pagination is followed only on Massive's own host.
 *
 * Massive's own hour/week/month bars sit on the clock hour and on Sunday weeks, which do not match
 * the session grid (09:30 hours, ISO weeks). So 1H is fetched as 30-minute rows (normalisation merges
 * them onto the 09:30 grid) and W/M are built here from daily rows by NYSE trading date.
 * Quiet minutes have no row; nothing is filled in.
 */
const MASSIVE_PLAN: Record<Timeframe, { mult: number; span: 'minute' | 'day'; days: number; group?: 'W' | 'M' }> = {
  // Long enough to fill the chart's 5,000-bar scroll-back; Massive returns what the plan and the contract's life allow.
  '1m': { mult: 1, span: 'minute', days: 30 },
  '5m': { mult: 5, span: 'minute', days: 120 },
  '15m': { mult: 15, span: 'minute', days: 240 },
  '30m': { mult: 30, span: 'minute', days: 365 },
  '1H': { mult: 30, span: 'minute', days: 730 },
  D: { mult: 1, span: 'day', days: 1825 },
  W: { mult: 1, span: 'day', days: 1825, group: 'W' },
  M: { mult: 1, span: 'day', days: 3650, group: 'M' },
};
const MASSIVE_MAX_PAGES = 10;
const OCC_EXPIRY = /^O:[A-Z][A-Z0-9]{0,5}(\d{2})(\d{2})(\d{2})[CP]\d{8}$/;

export function massiveProvider(apiKey: string, fetchImpl: FetchLike = fetch, base = 'https://api.massive.com', clock: () => number = () => Date.now()): Provider {
  const client = massiveClient(apiKey, fetchImpl, base);
  return {
    id: 'massive',
    accepts: isOptionSymbol,
    async fetch(symbol, tf, signal) {
      if (!isOptionSymbol(symbol)) throw new ProviderError('massive', `serves option contracts only, not ${symbol}`);
      const plan = MASSIVE_PLAN[tf];
      // An expired contract has no data after its expiry: end the window there so it still charts.
      const e = OCC_EXPIRY.exec(symbol);
      const expiryEnd = e ? Date.parse(`20${e[1]}-${e[2]}-${e[3]}T23:59:59Z`) + 5 * 3_600_000 : Infinity; // end of expiry day, ET
      const to = Math.min(clock(), expiryEnd);
      // Massive lines multi-minute buckets up with `from`, so start on a UTC midnight: 5m/15m/30m bars then sit on
      // their clock boundaries (09:30, 09:35 ...) instead of wherever the request happened to start.
      const DAY_MS = 86_400_000;
      const from = Math.floor((to - plan.days * DAY_MS) / DAY_MS) * DAY_MS;
      let results: any[];
      try {
        ({ results } = await client.getAll(`/v2/aggs/ticker/${encodeURIComponent(symbol)}/range/${plan.mult}/${plan.span}/${Math.floor(from)}/${Math.floor(to)}?adjusted=true&sort=asc&limit=50000`, MASSIVE_MAX_PAGES, signal));
      } catch (err) {
        // MassiveError messages are already scrubbed of the key.
        throw new ProviderError('massive', `${(err as Error).message.replace(/^(HTTP \d+|ERROR|NOT_AUTHORIZED)/, `$1 for ${symbol} ${tf}`)}`);
      }
      // Massive stamps aggregates with their start in ms. Blank prices stay NaN so normalisation drops them WITH a warning.
      const rows: RawBar[] = results.map((r) => ({ t: Math.floor(Number(r.t) / 1000), o: Number(r.o ?? NaN), h: Number(r.h ?? NaN), l: Number(r.l ?? NaN), c: Number(r.c ?? NaN), v: Number(r.v ?? 0) }));
      return plan.group ? groupDaily(rows, plan.group) : rows;
    },
  };
}

/** Daily rows → ISO weeks / calendar months by trading date in `tz` (first open, high, low, last close, summed volume). */
function groupDaily(rows: readonly RawBar[], by: 'W' | 'M', tz = 'America/New_York'): RawBar[] {
  const out = new Map<string, RawBar>();
  for (const r of [...rows].sort((a, b) => a.t - b.t)) {
    if (![r.t, r.o, r.h, r.l, r.c].every(Number.isFinite)) continue;
    const ymd = localYmd(r.t, tz);
    const key = by === 'W' ? weekKey(ymd) : monthKey(ymd);
    const g = out.get(key);
    out.set(key, g ? { ...g, h: Math.max(g.h, r.h), l: Math.min(g.l, r.l), c: r.c, v: g.v + r.v } : { ...r });
  }
  return [...out.values()];
}

/** Replays recorded rows; used by tests and offline demos. */
export function staticProvider(id: string, data: Record<string, RawBar[]>): Provider {
  return {
    id,
    async fetch(symbol, tf) {
      const rows = data[`${symbol}:${tf}`];
      if (!rows) throw new ProviderError(id, `no fixture for ${symbol}:${tf}`);
      return rows;
    },
  };
}
