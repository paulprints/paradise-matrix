/**
 * /api/options/chain — listed option contracts for an underlying, from Massive's contract reference
 * (no prices: picking a contract opens its chart, which loads its bars).
 *
 * Massive has no "list expirations" call, so expirations are collected from listed calls near the money
 * (±10% of the underlying's last price; all strikes if that finds none or the price is unknown).
 * Expirations are cached for an hour, one expiry's strikes for ten minutes.
 */
import type { OptionChainResponse, OptionChainRow } from '@paradise/contract';
import type { MassiveClient } from './data/massive.ts';
import type { Market } from './data/market.ts';
import { iso, localYmd } from './data/time.ts';
import { RequestError } from './levels.ts';

const EXPIRIES_TTL_S = 3600;
const ROWS_TTL_S = 600;
const MAX_ENTRIES = 200;
const EXPIRY_PAGES = 20;
const ROW_PAGES = 10;
const BAND = 0.1;

/** Where to read an index underlying's price (Yahoo symbols); anything else uses its own ticker. */
const PRICE_SYMBOL: Record<string, string> = { SPX: '^GSPC', SPXW: '^GSPC', NDX: '^NDX', NDXP: '^NDX', RUT: '^RUT', RUTW: '^RUT', VIX: '^VIX', VIXW: '^VIX' };
const OCC_ROOT = /^O:([A-Z][A-Z0-9]{0,5})\d{6}[CP]\d{8}$/;
const UNDERLYING = /^[A-Z][A-Z0-9.]{0,9}$/;
const YMD = /^\d{4}-\d{2}-\d{2}$/;

export type OptionChainFn = (underlying: string, expiry?: string | null) => Promise<OptionChainResponse>;

export function createOptionChain(client: MassiveClient, market: Market, clock: () => number = () => Date.now() / 1000): OptionChainFn {
  const cache = new Map<string, { at: number; value: unknown }>();
  async function cached<T>(key: string, ttl: number, load: () => Promise<T>): Promise<T> {
    const hit = cache.get(key);
    if (hit && clock() - hit.at < ttl) return hit.value as T;
    const value = await load();
    cache.delete(key);
    cache.set(key, { at: clock(), value });
    while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value!);
    return value;
  }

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

  async function listExpiries(u: string, price: number | null): Promise<{ expiries: string[]; truncated: boolean }> {
    return cached(`exp|${u}|${price === null ? '' : Math.round(price)}`, EXPIRIES_TTL_S, async () => {
      const base = `/v3/reference/options/contracts?underlying_ticker=${encodeURIComponent(u)}&expired=false&contract_type=call&sort=expiration_date&order=asc&limit=1000`;
      const band = price ? `&strike_price.gte=${(price * (1 - BAND)).toFixed(2)}&strike_price.lte=${(price * (1 + BAND)).toFixed(2)}` : '';
      let got = await client.getAll(base + band, EXPIRY_PAGES);
      if (!got.results.length && band) got = await client.getAll(base, EXPIRY_PAGES);
      const expiries = [...new Set(got.results.map((r) => String(r.expiration_date)).filter((d) => YMD.test(d)))].sort();
      return { expiries, truncated: got.truncated };
    });
  }

  async function listRows(u: string, expiry: string): Promise<{ rows: OptionChainRow[]; truncated: boolean }> {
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

  return async (underlyingRaw, expiryRaw) => {
    const u = underlyingRaw.trim().toUpperCase().replace(/^[$^]/, '');
    if (!UNDERLYING.test(u)) throw new RequestError(`Unrecognised underlying "${underlyingRaw}"`);
    const wanted = expiryRaw?.trim() || null;
    if (wanted && !YMD.test(wanted)) throw new RequestError('expiry must be YYYY-MM-DD');
    const warnings: string[] = [];
    const price = await underlyingPrice(u);
    const { expiries, truncated: expTrunc } = await listExpiries(u, price?.value ?? null);
    if (expTrunc) warnings.push('the expiration list is long and was cut short; far-dated expirations may be missing');
    if (!expiries.length) warnings.push(`no listed options found for ${u}`);
    const expiry = wanted ?? expiries.find((d) => d >= localYmd(clock(), 'America/New_York')) ?? expiries[0] ?? null;
    let rows: OptionChainRow[] = [];
    if (expiry) {
      const got = await listRows(u, expiry);
      rows = got.rows;
      if (got.truncated) warnings.push(`the strike list for ${expiry} is long and was cut short`);
      if (!rows.length) warnings.push(`no contracts listed for ${u} on ${expiry}`);
    }
    return { underlying: u, price, expiries, expiry, rows, generatedAt: iso(Math.floor(clock())), warnings };
  };
}
