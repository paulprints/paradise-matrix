import { describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { massiveClient } from '../src/data/massive.ts';
import { staticProvider } from '../src/data/providers.ts';
import { createMarket } from '../src/data/market.ts';
import { createOptionChain } from '../src/optionChain.ts';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { UserStore } from '../src/auth/db.ts';
import { optionLabel } from '@paradise/contract';

const KEY = 'SECRETKEY_abcdefghijklmnopqrstu1';
const NOW = Date.parse('2026-12-16T15:00:00Z') / 1000;
const c = (ticker: string, type: 'call' | 'put', strike: number, exp: string) => ({ ticker, contract_type: type, strike_price: strike, expiration_date: exp, underlying_ticker: 'QQQ' });

/** Fake Massive: answers the contracts reference by query, records every request. */
function fakeMassive(opts: { expiries?: any[]; rows?: Record<string, any[]>; nearEmpty?: boolean } = {}) {
  const calls: { url: string; auth: string | null }[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    calls.push({ url, auth: new Headers(init?.headers).get('Authorization') });
    const q = new URL(url).searchParams;
    if (q.get('expiration_date')) return new Response(JSON.stringify({ status: 'OK', results: opts.rows?.[q.get('expiration_date')!] ?? [] }));
    const near = q.has('strike_price.gte');
    return new Response(JSON.stringify({ status: 'OK', results: near && opts.nearEmpty ? [] : opts.expiries ?? [] }));
  };
  return { calls, client: massiveClient(KEY, fetchImpl) };
}
const priced = (close: number) => createMarket([staticProvider('fx', { 'QQQ:D': [{ t: NOW - 86400, o: close, h: close, l: close, c: close, v: 1 }] })]);
const noPrice = () => createMarket([staticProvider('none', {})]);

const EXPS = [c('O:QQQ261218C00600000', 'call', 600, '2026-12-18'), c('O:QQQ261218C00610000', 'call', 610, '2026-12-18'), c('O:QQQ261215C00600000', 'call', 600, '2026-12-15'), c('O:QQQ270115C00600000', 'call', 600, '2027-01-15')];
const ROWS = {
  '2026-12-18': [
    c('O:QQQ261218P00610000', 'put', 610, '2026-12-18'),
    c('O:QQQ261218C00600000', 'call', 600, '2026-12-18'),
    c('O:QQQ1261218C00600000', 'call', 600, '2026-12-18'), // adjusted contract (QQQ1)
    c('O:QQQ261218P00600000', 'put', 600, '2026-12-18'),
    c('O:QQQ261218C00610000', 'call', 610, '2026-12-18'),
    { ticker: 'garbage', contract_type: 'call', strike_price: 1 },
  ],
};

describe('option chain', () => {
  it('lists expirations near the money and opens on the first one not yet expired', async () => {
    const m = fakeMassive({ expiries: EXPS, rows: ROWS });
    const r = await createOptionChain(m.client, priced(605), () => NOW)('qqq');
    expect(r.underlying).toBe('QQQ');
    expect(r.price?.value).toBe(605);
    expect(r.expiries).toEqual(['2026-12-15', '2026-12-18', '2027-01-15']);
    expect(r.expiry).toBe('2026-12-18'); // 15 Dec is before today (16 Dec, New York)
    const first = new URL(m.calls[0]!.url).searchParams;
    expect([first.get('underlying_ticker'), first.get('strike_price.gte'), first.get('strike_price.lte'), first.get('expired')]).toEqual(['QQQ', '544.50', '665.50', 'false']);
  });

  it('pairs calls and puts by root and strike, standard root first', async () => {
    const m = fakeMassive({ expiries: EXPS, rows: ROWS });
    const r = await createOptionChain(m.client, priced(605), () => NOW)('QQQ', '2026-12-18');
    expect(r.rows).toEqual([
      { strike: 600, root: 'QQQ', standard: true, call: 'O:QQQ261218C00600000', put: 'O:QQQ261218P00600000' },
      { strike: 600, root: 'QQQ1', standard: false, call: 'O:QQQ1261218C00600000', put: null },
      { strike: 610, root: 'QQQ', standard: true, call: 'O:QQQ261218C00610000', put: 'O:QQQ261218P00610000' },
    ]);
    expect(r.warnings).toEqual([]);
  });

  it('falls back to every strike when none are near the money, or the price is unknown', async () => {
    const m = fakeMassive({ expiries: EXPS, rows: ROWS, nearEmpty: true });
    const r = await createOptionChain(m.client, priced(5), () => NOW)('QQQ');
    expect(r.expiries).toHaveLength(3);
    expect(new URL(m.calls[1]!.url).searchParams.has('strike_price.gte')).toBe(false);
    const m2 = fakeMassive({ expiries: EXPS, rows: ROWS });
    const r2 = await createOptionChain(m2.client, noPrice(), () => NOW)('QQQ');
    expect(r2.price).toBeNull();
    expect(new URL(m2.calls[0]!.url).searchParams.has('strike_price.gte')).toBe(false);
  });

  it('caches, so browsing does not refetch', async () => {
    const m = fakeMassive({ expiries: EXPS, rows: ROWS });
    let now = NOW;
    const chain = createOptionChain(m.client, priced(605), () => now);
    await chain('QQQ', '2026-12-18');
    const n = m.calls.length;
    await chain('QQQ', '2026-12-18');
    expect(m.calls.length).toBe(n);
    now += 601; // strikes expire after ten minutes, expirations after an hour
    await chain('QQQ', '2026-12-18');
    expect(m.calls.length).toBe(n + 1);
  });

  it('says so when nothing is listed, and refuses bad input', async () => {
    const m = fakeMassive();
    const chain = createOptionChain(m.client, priced(605), () => NOW);
    const r = await chain('ZZZZ');
    expect(r.expiries).toEqual([]);
    expect(r.expiry).toBeNull();
    expect(r.warnings).toEqual(['no listed options found for ZZZZ']);
    await expect(chain('QQQ; DROP')).rejects.toThrow(/Unrecognised/);
    await expect(chain('QQQ', '18/12/2026')).rejects.toThrow(/YYYY-MM-DD/);
  });

  it('sends the key only in the Authorization header', async () => {
    const m = fakeMassive({ expiries: EXPS, rows: ROWS });
    await createOptionChain(m.client, priced(605), () => NOW)('QQQ');
    for (const call of m.calls) {
      expect(call.url).not.toContain(KEY);
      expect(call.auth).toBe(`Bearer ${KEY}`);
    }
  });

  it('labels contracts the way the symbol box reads them', () => {
    expect(optionLabel({ underlying: 'QQQ', expiry: '2026-12-18', right: 'call', strike: 640 })).toBe('QQQ 12/18/26 640C');
    expect(optionLabel({ underlying: 'SPY', expiry: '2027-01-16', right: 'put', strike: 597.5 })).toBe('SPY 1/16/27 597.5P');
  });
});

describe('GET /api/options/chain', () => {
  async function server(chain: ReturnType<typeof createOptionChain> | null) {
    const config = loadConfig({ NODE_ENV: 'test', DATA_PROVIDERS: 'yahoo' });
    const store = await UserStore.open(':memory:');
    await store.create('alice', 'password-aaa');
    const app = createApp({ config, store, market: noPrice(), chain });
    const http = app.listen(0);
    await new Promise((r) => http.once('listening', r));
    const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    const token = (await (await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'alice', password: 'password-aaa' }) })).json()).token;
    return { base, token, close: async () => { http.closeAllConnections(); http.close(); await store.close(); } };
  }

  it('needs a sign-in, answers the chain, 400 on bad input', async () => {
    const m = fakeMassive({ expiries: EXPS, rows: ROWS });
    const s = await server(createOptionChain(m.client, noPrice(), () => NOW));
    try {
      expect((await fetch(`${s.base}/api/options/chain?underlying=QQQ`)).status).toBe(401);
      const res = await fetch(`${s.base}/api/options/chain?underlying=QQQ&expiry=2026-12-18`, { headers: { Authorization: `Bearer ${s.token}` } });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.rows).toHaveLength(3);
      expect((await fetch(`${s.base}/api/options/chain?underlying=${encodeURIComponent('a b')}`, { headers: { Authorization: `Bearer ${s.token}` } })).status).toBe(400);
    } finally { await s.close(); }
  });

  it('passes Massive errors on as 502, without the key', async () => {
    const client = massiveClient(KEY, async () => new Response(JSON.stringify({ status: 'NOT_AUTHORIZED', message: `bad key ${KEY}` }), { status: 403 }));
    const s = await server(createOptionChain(client, noPrice(), () => NOW));
    try {
      const res = await fetch(`${s.base}/api/options/chain?underlying=QQQ`, { headers: { Authorization: `Bearer ${s.token}` } });
      expect(res.status).toBe(502);
      const text = await res.text();
      expect(text).toContain('403');
      expect(text).not.toContain(KEY);
    } finally { await s.close(); }
  });

  it('answers 503 when the server has no Massive key', async () => {
    const s = await server(null);
    try {
      const res = await fetch(`${s.base}/api/options/chain?underlying=QQQ`, { headers: { Authorization: `Bearer ${s.token}` } });
      expect(res.status).toBe(503);
      expect((await res.json()).error).toMatch(/MASSIVE_API_KEY/);
    } finally { await s.close(); }
  });
});
