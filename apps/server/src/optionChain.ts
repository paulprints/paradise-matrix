/**
 * Options reference data from Massive, for the Chain panel and the stock-chart signals.
 *
 * /api/options/chain — listed contracts for an underlying (no prices: picking a contract opens its chart).
 * Massive has no "list expirations" call, so expirations are collected from listed calls near the money
 * (±10% of the underlying's last price; all strikes if that finds none or the price is unknown).
 *
 * /api/options/signal-volume — the volume series the Buy Calls / Buy Puts studies read: thinkorswim's
 * volume(GetATMOption(underlying, expiration, CALL|PUT)). Like GetATMOption, the at-the-money contract is
 * chosen once, at the underlying's current price, and its volume is read on every bar of the chart.
 * The default expiration is the most traded one: of the nearest SCAN_EXPIRIES expirations, the one whose
 * at-the-money call and put traded most in their latest session (daily bars, so it works outside market hours too).
 *
 * Cached: expirations and the most-traded pick for an hour, an expiry's strikes for ten minutes, volume bars 30 s.
 */
import { TIMEFRAMES, type OptionChainResponse, type OptionChainRow, type SignalVolumeResponse, type SignalVolumeSide, type Timeframe, optionLabel } from '@paradise/contract';
import type { MassiveClient } from './data/massive.ts';
import type { Market } from './data/market.ts';
import { normalizeBars } from './data/bars.ts';
import { XNYS_OPTIONS } from './data/calendar.ts';
import { iso, localYmd } from './data/time.ts';
import { RequestError } from './levels.ts';

const EXPIRIES_TTL_S = 3600;
const ROWS_TTL_S = 600;
const MOST_TRADED_TTL_S = 3600;
const VOLUME_TTL_S = 30;
const MAX_ENTRIES = 400;
const EXPIRY_PAGES = 20;
const ROW_PAGES = 10;
const BAND = 0.1;
/** How many of the nearest expirations are checked for the most traded one (two small requests each). */
export const SCAN_EXPIRIES = 12;
const SCAN_CONCURRENCY = 6;

/** Where to read an index underlying's price (Yahoo symbols); anything else uses its own ticker. */
const PRICE_SYMBOL: Record<string, string> = { SPX: '^GSPC', SPXW: '^GSPC', NDX: '^NDX', NDXP: '^NDX', RUT: '^RUT', RUTW: '^RUT', VIX: '^VIX', VIXW: '^VIX' };
/** A stock chart's index symbols → the options underlying. */
const INDEX_UNDERLYING: Record<string, string> = { '^GSPC': 'SPX', '^SPX': 'SPX', '^NDX': 'NDX', '^RUT': 'RUT', '^VIX': 'VIX' };
const OCC_ROOT = /^O:([A-Z][A-Z0-9]{0,5})\d{6}[CP]\d{8}$/;
const UNDERLYING = /^[A-Z][A-Z0-9.]{0,9}$/;
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

export type OptionChainFn = (underlying: string, expiry?: string | null) => Promise<OptionChainResponse>;
export type SignalVolumeFn = (symbol: string, tf: string, expiry?: string | null) => Promise<SignalVolumeResponse>;

/** The options underlying for a stock chart's symbol (^GSPC → SPX, BRK-B → BRK.B); null when it can have none. */
export function underlyingForChart(symbol: string): string | null {
  const s = symbol.trim().toUpperCase();
  if (INDEX_UNDERLYING[s]) return INDEX_UNDERLYING[s]!;
  if (/[=:\s]|-USD$/.test(s) || s.startsWith('^')) return null; // futures, crypto, other indices, option contracts
  const u = s.replace(/-/g, '.');
  return UNDERLYING.test(u) ? u : null;
}

/** The contract nearest the money for one side: the underlying's own root first (QQQ over QQQ1, SPX over SPXW). */
export function atTheMoney(rows: readonly OptionChainRow[], price: number, right: 'call' | 'put', underlying: string): OptionChainRow | null {
  const listed = rows.filter((r) => r[right] && r.standard);
  const own = listed.filter((r) => r.root === underlying);
  let best: OptionChainRow | null = null;
  for (const r of own.length ? own : listed) if (!best || Math.abs(r.strike - price) < Math.abs(best.strike - price)) best = r;
  return best;
}

async function pool<T, R>(items: readonly T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]!); }
  }));
  return out;
}

export function createOptionsService(client: MassiveClient, market: Market, clock: () => number = () => Date.now() / 1000) {
  const cache = new Map<string, { at: number; value: Promise<unknown> }>();
  /** Concurrent callers share one request; a failed load is not kept. */
  function cached<T>(key: string, ttl: number, load: () => Promise<T>): Promise<T> {
    const hit = cache.get(key);
    if (hit && clock() - hit.at < ttl) return hit.value as Promise<T>;
    const value = load();
    cache.delete(key);
    cache.set(key, { at: clock(), value });
    value.catch(() => { if (cache.get(key)?.value === value) cache.delete(key); });
    while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value!);
    return value;
  }
  const today = () => localYmd(clock(), 'America/New_York');

  async function underlyingPrice(u: string): Promise<OptionChainResponse['price']> {
    try {
      const symbol = PRICE_SYMBOL[u] ?? u.replace(/\./g, '-');
      const rows = (await market.fetchSet(symbol, ['D'])).rows.get('D') ?? [];
      for (let i = rows.length - 1; i >= 0; i--) {
        const r = rows[i]!;
        if (Number.isFinite(r.c) && r.c > 0) return { value: r.c, time: iso(r.t) };
      }
    } catch { /* the chain still works without a price */ }
    return null;
  }

  function listExpiries(u: string, price: number | null): Promise<{ expiries: string[]; truncated: boolean }> {
    return cached(`exp|${u}|${price === null ? '' : Math.round(price)}`, EXPIRIES_TTL_S, async () => {
      const base = `/v3/reference/options/contracts?underlying_ticker=${encodeURIComponent(u)}&expired=false&contract_type=call&sort=expiration_date&order=asc&limit=1000`;
      const band = price ? `&strike_price.gte=${(price * (1 - BAND)).toFixed(2)}&strike_price.lte=${(price * (1 + BAND)).toFixed(2)}` : '';
      let got = await client.getAll(base + band, EXPIRY_PAGES);
      if (!got.results.length && band) got = await client.getAll(base, EXPIRY_PAGES);
      const expiries = [...new Set(got.results.map((r) => String(r.expiration_date)).filter((d) => YMD.test(d)))].sort();
      return { expiries, truncated: got.truncated };
    });
  }

  function listRows(u: string, expiry: string): Promise<{ rows: OptionChainRow[]; truncated: boolean }> {
    return cached(`rows|${u}|${expiry}`, ROWS_TTL_S, async () => {
      const got = await client.getAll(`/v3/reference/options/contracts?underlying_ticker=${encodeURIComponent(u)}&expiration_date=${expiry}&sort=strike_price&order=asc&limit=1000`, ROW_PAGES);
      const byKey = new Map<string, OptionChainRow>();
      for (const c of got.results) {
        const ticker = String(c.ticker ?? '');
        const root = OCC_ROOT.exec(ticker)?.[1];
        const strike = Number(c.strike_price);
        if (!root || !Number.isFinite(strike) || (c.contract_type !== 'call' && c.contract_type !== 'put')) continue;
        const key = `${root}|${strike}`;
        const row = byKey.get(key) ?? { strike, root, standard: !/\d$/.test(root), call: null, put: null };
        row[c.contract_type as 'call' | 'put'] = ticker;
        byKey.set(key, row);
      }
      // Standard roots first within a strike (QQQ before QQQ1); strikes ascending.
      const rows = [...byKey.values()].sort((a, b) => a.strike - b.strike || Number(b.standard) - Number(a.standard) || a.root.localeCompare(b.root));
      return { rows, truncated: got.truncated };
    });
  }

  function normalizeUnderlying(raw: string): string {
    const u = raw.trim().toUpperCase().replace(/^[$^]/, '');
    if (!UNDERLYING.test(u)) throw new RequestError(`Unrecognised underlying "${raw}"`);
    return u;
  }

  const chain: OptionChainFn = async (underlyingRaw, expiryRaw) => {
    const u = normalizeUnderlying(underlyingRaw);
    const wanted = expiryRaw?.trim() || null;
    if (wanted && !YMD.test(wanted)) throw new RequestError('expiry must be YYYY-MM-DD');
    const warnings: string[] = [];
    const price = await underlyingPrice(u);
    const { expiries, truncated: expTrunc } = await listExpiries(u, price?.value ?? null);
    if (expTrunc) warnings.push('the expiration list is long and was cut short; far-dated expirations may be missing');
    if (!expiries.length) warnings.push(`no listed options found for ${u}`);
    const expiry = wanted ?? expiries.find((d) => d >= today()) ?? expiries[0] ?? null;
    let rows: OptionChainRow[] = [];
    if (expiry) {
      const got = await listRows(u, expiry);
      rows = got.rows;
      if (got.truncated) warnings.push(`the strike list for ${expiry} is long and was cut short`);
      if (!rows.length) warnings.push(`no contracts listed for ${u} on ${expiry}`);
    }
    return { underlying: u, price, expiries, expiry, rows, generatedAt: iso(Math.floor(clock())), warnings };
  };

  /** A contract's volume in its latest session (daily bars; 0 when it has not traded in the last ten days). */
  function lastSessionVolume(occ: string): Promise<number> {
    return cached(`dayvol|${occ}`, MOST_TRADED_TTL_S, async () => {
      const to = Math.floor(clock()) * 1000, from = Math.floor((to - 10 * DAY_MS) / DAY_MS) * DAY_MS;
      const { results } = await client.getAll(`/v2/aggs/ticker/${encodeURIComponent(occ)}/range/1/day/${from}/${to}?adjusted=true&sort=desc&limit=10`, 1);
      const v = Number(results[0]?.v ?? 0);
      return Number.isFinite(v) ? v : 0;
    });
  }

  /** Volume of the nearest expirations' at-the-money call + put, and the most traded of them. */
  function scanExpiries(u: string, price: number, expiries: readonly string[]): Promise<{ volumes: Map<string, number | null>; mostTraded: string | null }> {
    return cached(`most|${u}`, MOST_TRADED_TTL_S, async () => {
      const near = expiries.filter((d) => d >= today()).slice(0, SCAN_EXPIRIES);
      const vols = await pool(near, SCAN_CONCURRENCY, async (d) => {
        try {
          const { rows } = await listRows(u, d);
          const c = atTheMoney(rows, price, 'call', u), p = atTheMoney(rows, price, 'put', u);
          if (!c && !p) return null;
          const [cv, pv] = await Promise.all([c ? lastSessionVolume(c.call!) : 0, p ? lastSessionVolume(p.put!) : 0]);
          return cv + pv;
        } catch { return null; }
      });
      const volumes = new Map<string, number | null>(near.map((d, i) => [d, vols[i]!]));
      let mostTraded: string | null = null;
      for (const [d, v] of volumes) if (v !== null && (mostTraded === null || v > (volumes.get(mostTraded) ?? -1))) mostTraded = d;
      return { volumes, mostTraded };
    });
  }

  /** One contract's volume on the chart's grid (the same normalisation as its own chart). */
  function volumeBars(occ: string, tf: Timeframe): Promise<Array<[number, number]>> {
    return cached(`vol|${occ}|${tf}`, VOLUME_TTL_S, async () => {
      const set = await market.fetchSet(occ, [tf]);
      const { bars } = normalizeBars(set.rows.get(tf) ?? [], tf, XNYS_OPTIONS, Math.floor(clock()), { thinlyTraded: true });
      return bars.map((b): [number, number] => [b.t, b.v]);
    });
  }

  const signalVolume: SignalVolumeFn = async (symbolRaw, tfRaw, expiryRaw) => {
    const u = underlyingForChart(symbolRaw);
    if (!u) throw new RequestError(`"${symbolRaw}" has no listed options`);
    if (!(TIMEFRAMES as readonly string[]).includes(tfRaw)) throw new RequestError('tf must be a chart timeframe');
    const tf = tfRaw as Timeframe;
    const wanted = expiryRaw?.trim() || null;
    if (wanted && !YMD.test(wanted)) throw new RequestError('expiry must be YYYY-MM-DD');
    const warnings: string[] = [];
    const generatedAt = iso(Math.floor(clock()));
    const price = await underlyingPrice(u);
    const { expiries } = await listExpiries(u, price?.value ?? null);
    const empty = { underlying: u, price, mostTraded: null, expiry: null, call: null, put: null, generatedAt };
    if (!expiries.length) return { ...empty, expiries: [], warnings: [`no listed options found for ${u}`] };
    if (!price) return { ...empty, expiries: expiries.map((date) => ({ date, volume: null })), warnings: [`no current price for ${u}, so no at-the-money contract can be chosen`] };

    const { volumes, mostTraded } = await scanExpiries(u, price.value, expiries);
    let expiry = mostTraded ?? expiries.find((d) => d >= today()) ?? expiries[0]!;
    if (wanted && expiries.includes(wanted)) expiry = wanted;
    else if (wanted) warnings.push(`${wanted} is not a listed ${u} expiration; using ${expiry}`);
    if (!mostTraded) warnings.push('could not tell which expiration trades most; using the nearest');

    const { rows } = await listRows(u, expiry);
    const side = async (right: 'call' | 'put'): Promise<SignalVolumeSide | null> => {
      const row = atTheMoney(rows, price.value, right, u);
      if (!row) { warnings.push(`no ${right} listed near the money for ${expiry}`); return null; }
      const symbol = row[right]!;
      try {
        return { symbol, label: optionLabel({ underlying: row.root, expiry, right, strike: row.strike }), strike: row.strike, bars: await volumeBars(symbol, tf) };
      } catch (e) {
        warnings.push(`${right} volume unavailable: ${(e as Error).message}`);
        return null;
      }
    };
    const [call, put] = await Promise.all([side('call'), side('put')]);
    return {
      underlying: u, price, expiries: expiries.map((date) => ({ date, volume: volumes.has(date) ? volumes.get(date)! : null })),
      mostTraded, expiry, call, put, generatedAt, warnings,
    };
  };

  return { chain, signalVolume };
}

/** The chain alone (kept for callers that need only it). */
export const createOptionChain = (client: MassiveClient, market: Market, clock?: () => number): OptionChainFn => createOptionsService(client, market, clock).chain;
