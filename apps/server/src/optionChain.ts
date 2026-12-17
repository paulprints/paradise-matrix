/**
 * Options reference data from Massive, for the Chain panel and the stock-chart signals.
 *
 * /api/options/chain — listed contracts for an underlying (no prices: picking a contract opens its chart).
 * Massive has no "list expirations" call, so expirations are collected from listed calls near the money
 * (±10% of the underlying's last price; all strikes if that finds none or the price is unknown).
 *
 * /api/options/signal-volume — the volume the Buy Calls / Buy Puts studies read: thinkorswim's
 * volume(GetATMOption(underlying, expiration, CALL|PUT)), worked out SESSION BY SESSION. A contract only
 * stands for its own day, so each session asked for gets that day's own contracts:
 *   - the at-the-money strike from that day's price (its close; the latest price for a session still trading),
 *   - among the expirations listed that day (Massive's `as_of`), the nearest SCAN_EXPIRIES, and of those the
 *     one whose at-the-money call + put traded most that day (or the chosen expiration, if it was listed then),
 *   - and that call's and put's volume on that day's bars only.
 * Bars of sessions not asked for get no option volume at all (the browser asks for the latest session by default).
 *
 * Cached: finished sessions for 12 hours (they no longer change); a session still trading for a minute or two.
 */
import { TIMEFRAMES, type OptionChainResponse, type OptionChainRow, type SignalSession, type SignalVolumeResponse, type SignalVolumeSide, type Timeframe, optionLabel } from '@paradise/contract';
import type { MassiveClient } from './data/massive.ts';
import type { Market } from './data/market.ts';
import { normalizeBars } from './data/bars.ts';
import { XNYS_OPTIONS } from './data/calendar.ts';
import { iso, localYmd } from './data/time.ts';
import { RequestError } from './levels.ts';

const EXPIRIES_TTL_S = 3600;
const ROWS_TTL_S = 600;
/** A finished session's contracts, volumes and bars never change. */
const PAST_TTL_S = 12 * 3600;
/** A session still trading: its most-traded pick, and its bars. */
const TODAY_PICK_TTL_S = 300;
const TODAY_BARS_TTL_S = 30;
const MAX_ENTRIES = 2000;
const EXPIRY_PAGES = 20;
const ROW_PAGES = 10;
const DAY_LIST_PAGES = 5;
const BAND = 0.1;
/** Strikes listed within ±5% of a day's price are enough to find that day's at-the-money contracts. */
const DAY_BAND = 0.05;
/** How far ahead a day's expirations are listed when looking for its most traded one. */
const DAY_HORIZON_DAYS = 45;
/** How many of a day's nearest expirations are checked for the most traded one (two small requests each). */
export const SCAN_EXPIRIES = 12;
/** Most sessions one request may ask for. */
export const MAX_SESSIONS = 10;
const SCAN_CONCURRENCY = 6;
const SESSION_CONCURRENCY = 3;

/** Where to read an index underlying's price (Yahoo symbols); anything else uses its own ticker. */
const PRICE_SYMBOL: Record<string, string> = { SPX: '^GSPC', SPXW: '^GSPC', NDX: '^NDX', NDXP: '^NDX', RUT: '^RUT', RUTW: '^RUT', VIX: '^VIX', VIXW: '^VIX' };
/** A stock chart's index symbols → the options underlying. */
const INDEX_UNDERLYING: Record<string, string> = { '^GSPC': 'SPX', '^SPX': 'SPX', '^NDX': 'NDX', '^RUT': 'RUT', '^VIX': 'VIX' };
const OCC_ROOT = /^O:([A-Z][A-Z0-9]{0,5})\d{6}[CP]\d{8}$/;
const UNDERLYING = /^[A-Z][A-Z0-9.]{0,9}$/;
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
const NY = 'America/New_York';

export type OptionChainFn = (underlying: string, expiry?: string | null) => Promise<OptionChainResponse>;
export type SignalVolumeFn = (symbol: string, tf: string, expiry?: string | null, dates?: readonly string[] | null) => Promise<SignalVolumeResponse>;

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

/** Massive contract-reference rows → chain rows (call and put per root and strike), standard root first, strikes ascending. */
function groupRows(results: readonly any[]): OptionChainRow[] {
  const byKey = new Map<string, OptionChainRow>();
  for (const c of results) {
    const ticker = String(c.ticker ?? '');
    const root = OCC_ROOT.exec(ticker)?.[1];
    const strike = Number(c.strike_price);
    if (!root || !Number.isFinite(strike) || (c.contract_type !== 'call' && c.contract_type !== 'put')) continue;
    const key = `${root}|${strike}`;
    const row = byKey.get(key) ?? { strike, root, standard: !/\d$/.test(root), call: null, put: null };
    row[c.contract_type as 'call' | 'put'] = ticker;
    byKey.set(key, row);
  }
  return [...byKey.values()].sort((a, b) => a.strike - b.strike || Number(b.standard) - Number(a.standard) || a.root.localeCompare(b.root));
}

const addDays = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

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
  const today = () => localYmd(clock(), NY);
  const finished = (date: string) => date < today();

  /** The underlying's daily closes by New York date (the latest is today's price while it trades). */
  async function dailyCloses(u: string): Promise<Map<string, { value: number; t: number }>> {
    const out = new Map<string, { value: number; t: number }>();
    try {
      const symbol = PRICE_SYMBOL[u] ?? u.replace(/\./g, '-');
      for (const r of (await market.fetchSet(symbol, ['D'])).rows.get('D') ?? []) {
        if (Number.isFinite(r.c) && r.c > 0) out.set(localYmd(r.t, NY), { value: r.c, t: r.t });
      }
    } catch { /* no price: the chain still works, the signals say so */ }
    return out;
  }
  async function underlyingPrice(u: string): Promise<OptionChainResponse['price']> {
    const last = [...(await dailyCloses(u)).values()].pop();
    return last ? { value: last.value, time: iso(last.t) } : null;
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
      return { rows: groupRows(got.results), truncated: got.truncated };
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

  // ---- Signals: one trading session at a time ----

  /** Contracts listed on `date` near that day's price, by expiration (`expiries` limits the query to those). */
  function dayListing(u: string, date: string, price: number, only?: string): Promise<Map<string, OptionChainRow[]>> {
    const ttl = finished(date) ? PAST_TTL_S : ROWS_TTL_S;
    return cached(`daylist|${u}|${date}|${Math.round(price)}|${only ?? ''}`, ttl, async () => {
      const exp = only ? `&expiration_date=${only}` : `&expiration_date.gte=${date}&expiration_date.lte=${addDays(date, DAY_HORIZON_DAYS)}`;
      const band = `&strike_price.gte=${(price * (1 - DAY_BAND)).toFixed(2)}&strike_price.lte=${(price * (1 + DAY_BAND)).toFixed(2)}`;
      const { results } = await client.getAll(`/v3/reference/options/contracts?underlying_ticker=${encodeURIComponent(u)}&as_of=${date}${exp}${band}&sort=expiration_date&order=asc&limit=1000`, DAY_LIST_PAGES);
      const byExp = new Map<string, any[]>();
      for (const r of results) {
        const d = String(r.expiration_date);
        if (YMD.test(d) && d >= date) byExp.set(d, [...(byExp.get(d) ?? []), r]);
      }
      return new Map([...byExp].sort(([a], [b]) => a.localeCompare(b)).map(([d, rs]) => [d, groupRows(rs)]));
    });
  }

  /** A contract's volume on one trading date (its daily bar; 0 when it did not trade). */
  function dayVolume(occ: string, date: string): Promise<number> {
    return cached(`dayvol|${occ}|${date}`, finished(date) ? PAST_TTL_S : TODAY_PICK_TTL_S, async () => {
      const { results } = await client.getAll(`/v2/aggs/ticker/${encodeURIComponent(occ)}/range/1/day/${date}/${date}?adjusted=true`, 1);
      const v = Number(results[0]?.v ?? 0);
      return Number.isFinite(v) ? v : 0;
    });
  }

  /** That day's expirations (nearest SCAN_EXPIRIES), their at-the-money call + put volume that day, and the most traded. */
  function dayPick(u: string, date: string, price: number) {
    return cached(`daypick|${u}|${date}|${Math.round(price)}`, finished(date) ? PAST_TTL_S : TODAY_PICK_TTL_S, async () => {
      const listing = await dayListing(u, date, price);
      const near = [...listing.keys()].slice(0, SCAN_EXPIRIES);
      const vols = await pool(near, SCAN_CONCURRENCY, async (d) => {
        try {
          const rows = listing.get(d)!;
          const c = atTheMoney(rows, price, 'call', u), p = atTheMoney(rows, price, 'put', u);
          if (!c && !p) return null;
          const [cv, pv] = await Promise.all([c ? dayVolume(c.call!, date) : 0, p ? dayVolume(p.put!, date) : 0]);
          return cv + pv;
        } catch { return null; }
      });
      const volumes = new Map<string, number | null>(near.map((d, i) => [d, vols[i]!]));
      let mostTraded: string | null = null;
      for (const [d, v] of volumes) if (v !== null && v > 0 && (mostTraded === null || v > (volumes.get(mostTraded) ?? -1))) mostTraded = d;
      return { listing, volumes, mostTraded };
    });
  }

  /** One contract's volume bars on the chart's grid, for one trading date only. */
  function dayBars(occ: string, tf: Timeframe, date: string): Promise<Array<[number, number]>> {
    return cached(`daybars|${occ}|${tf}|${date}`, finished(date) ? PAST_TTL_S : TODAY_BARS_TTL_S, async () => {
      const set = await market.fetchSet(occ, [tf]);
      const { bars } = normalizeBars(set.rows.get(tf) ?? [], tf, XNYS_OPTIONS, Math.floor(clock()), { thinlyTraded: true });
      return bars.filter((b) => XNYS_OPTIONS.sessionDateOf(b.t) === date).map((b): [number, number] => [b.t, b.v]);
    });
  }

  async function session(u: string, tf: Timeframe, date: string, price: number | null, wanted: string | null): Promise<SignalSession & { volumes: Map<string, number | null> }> {
    const warnings: string[] = [];
    const none = { date, price, mostTraded: null, expiry: null, call: null, put: null, volumes: new Map<string, number | null>() };
    if (price === null) return { ...none, warnings: [`${date}: no ${u} price that day, so no at-the-money contract`] };
    const { listing, volumes, mostTraded } = await dayPick(u, date, price);
    let expiry = mostTraded ?? [...listing.keys()][0] ?? null;
    let rows = expiry ? listing.get(expiry)! : [];
    if (wanted) {
      const chosen = wanted < date ? null : listing.get(wanted) ?? (await dayListing(u, date, price, wanted)).get(wanted) ?? null;
      if (chosen?.length) { expiry = wanted; rows = chosen; }
      else warnings.push(`${date}: ${wanted} was not listed that day; using ${expiry ?? 'none'}`);
    } else if (!mostTraded && expiry) warnings.push(`${date}: no at-the-money volume that day to rank expirations; using the nearest, ${expiry}`);
    if (!expiry) return { ...none, warnings: [...warnings, `${date}: no ${u} options listed near the money that day`] };
    const side = async (right: 'call' | 'put'): Promise<SignalVolumeSide | null> => {
      const row = atTheMoney(rows, price, right, u);
      if (!row) { warnings.push(`${date}: no ${right} listed near the money for ${expiry}`); return null; }
      const symbol = row[right]!;
      try {
        return { symbol, label: optionLabel({ underlying: row.root, expiry: expiry!, right, strike: row.strike }), strike: row.strike, bars: await dayBars(symbol, tf, date) };
      } catch (e) {
        warnings.push(`${date}: ${right} volume unavailable: ${(e as Error).message}`);
        return null;
      }
    };
    const [call, put] = await Promise.all([side('call'), side('put')]);
    return { date, price, mostTraded, expiry, call, put, warnings, volumes };
  }

  const signalVolume: SignalVolumeFn = async (symbolRaw, tfRaw, expiryRaw, datesRaw) => {
    const u = underlyingForChart(symbolRaw);
    if (!u) throw new RequestError(`"${symbolRaw}" has no listed options`);
    if (!(TIMEFRAMES as readonly string[]).includes(tfRaw)) throw new RequestError('tf must be a chart timeframe');
    const tf = tfRaw as Timeframe;
    if (tf === 'W' || tf === 'M') throw new RequestError('the signals need an intraday or daily chart: a weekly or monthly bar spans many days\' contracts');
    const wanted = expiryRaw?.trim() || null;
    if (wanted && !YMD.test(wanted)) throw new RequestError('expiry must be YYYY-MM-DD');
    const dates = [...new Set((datesRaw ?? []).map((d) => d.trim()).filter(Boolean))].sort();
    if (dates.some((d) => !YMD.test(d))) throw new RequestError('dates must be YYYY-MM-DD');
    if (dates.length > MAX_SESSIONS) throw new RequestError(`at most ${MAX_SESSIONS} sessions at a time`);

    const closes = await dailyCloses(u);
    const latest = [...closes.entries()].pop();
    const price = latest ? { value: latest[1].value, time: iso(latest[1].t) } : null;
    // No dates: the latest session the underlying has a price for.
    if (!dates.length && latest) dates.push(latest[0]);

    const sessions = await pool(dates, SESSION_CONCURRENCY, (d) => session(u, tf, d, closes.get(d)?.value ?? null, wanted));
    const last = sessions[sessions.length - 1];
    const { expiries } = await listExpiries(u, price?.value ?? null);
    const warnings = sessions.flatMap((s) => s.warnings);
    if (!expiries.length) warnings.unshift(`no listed options found for ${u}`);
    return {
      underlying: u, price,
      expiries: expiries.filter((d) => d >= today()).map((date) => ({ date, volume: last?.volumes.has(date) ? last.volumes.get(date)! : null })),
      mostTraded: last?.mostTraded ?? null,
      sessions: sessions.map(({ volumes: _v, ...s }) => s),
      generatedAt: iso(Math.floor(clock())), warnings,
    };
  };

  return { chain, signalVolume };
}

/** The chain alone (kept for callers that need only it). */
export const createOptionChain = (client: MassiveClient, market: Market, clock?: () => number): OptionChainFn => createOptionsService(client, market, clock).chain;
