import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import { InstrumentError, parseOption, resolveInstrument } from '../src/data/instruments.ts';
import { massiveProvider, staticProvider, yahooProvider, type Provider } from '../src/data/providers.ts';
import { createMarket, MarketDataError } from '../src/data/market.ts';
import { normalizeBars, type RawBar } from '../src/data/bars.ts';
import { XNYS, XNYS_OPTIONS } from '../src/data/calendar.ts';
import { computeChart } from '../src/chart.ts';
import { TickStream, type SocketLike } from '../src/data/stream.ts';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { UserStore } from '../src/auth/db.ts';

const KEY = 'SECRETKEY_abcdefghijklmnopqrstu1';
const at = (s: string) => Date.parse(s) / 1000;
const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));

describe('option symbols', () => {
  it.each([
    ['AAPL261218C00330000'],
    ['O:AAPL261218C00330000'],
    ['o:aapl261218c00330000'],
    ['AAPL 12/18/26 330C'],
    ['aapl 12/18/2026 330 c'],
    ['AAPL  12/18/26  330 CALL'],
  ])('%s → the AAPL 18 Dec 2026 330 call', (input) => {
    const r = resolveInstrument(input);
    expect([r.symbol, r.root, r.kind, r.tick, r.calendar, r.adjustment]).toEqual(['O:AAPL261218C00330000', 'AAPL', 'option', 0.01, 'XNYS-OPTIONS', 'none']);
    expect(r.option).toEqual({ underlying: 'AAPL', expiry: '2026-12-18', right: 'call', strike: 330 });
  });

  it('decimal strikes, puts and class shares', () => {
    expect(resolveInstrument('SPY 1/16/27 597.5P').symbol).toBe('O:SPY270116P00597500');
    expect(resolveInstrument('BRK.B 1/16/27 500 PUT').symbol).toBe('O:BRKB270116P00500000');
    expect(resolveInstrument('O:SPY270116P00597500').option!.strike).toBe(597.5);
  });

  it('refuses impossible contracts instead of guessing', () => {
    expect(() => resolveInstrument('AAPL 2/30/27 330C')).toThrow(/expiry/);
    expect(() => resolveInstrument('AAPL261318C00330000')).toThrow(InstrumentError);
    expect(() => resolveInstrument('AAPL 12/18/26 0C')).toThrow(/strike/);
    expect(() => resolveInstrument('AAPL 12/18/26 330.1234C')).toThrow(InstrumentError);
    expect(() => resolveInstrument('O:AAPL')).toThrow(InstrumentError);
  });

  it('leaves every other symbol as it was', () => {
    expect(parseOption('QQQ')).toBeNull();
    expect(parseOption('MNQ 12-26')).toBeNull();
    expect(resolveInstrument('MNQ 12-26').symbol).toBe('MNQZ26.CME');
    expect(resolveInstrument('QQQ').kind).toBe('equity');
    expect(resolveInstrument('NQZ26').kind).toBe('future');
  });
});

describe('massiveProvider', () => {
  const now = Date.parse('2026-12-16T20:00:00Z');
  const OPT = 'O:AAPL261218C00330000';

  it('sends the key only in the Authorization header, never in the URL', async () => {
    const f = vi.fn((_url: string, _init?: RequestInit) => json({ status: 'OK', results: [{ t: Date.parse('2026-12-16T15:00:00Z'), o: 2, h: 2.2, l: 1.9, c: 2.1, v: 34 }] }));
    const rows = await massiveProvider(KEY, f as any, undefined, () => now).fetch(OPT, '1m');
    expect(rows).toEqual([{ t: at('2026-12-16T15:00:00Z'), o: 2, h: 2.2, l: 1.9, c: 2.1, v: 34 }]);
    const [url, init] = f.mock.calls[0]!;
    expect(url).not.toContain(KEY);
    expect(url).toMatch(/^https:\/\/api\.massive\.com\/v2\/aggs\/ticker\/O%3AAAPL261218C00330000\/range\/1\/minute\/\d+\/\d+\?adjusted=true&sort=asc&limit=50000$/);
    expect((init!.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
  });

  it('fetches 1H as 30-minute rows (merged onto the 09:30 grid later) and D as days', async () => {
    const f = vi.fn((_url: string) => json({ status: 'OK', results: [] }));
    const p = massiveProvider(KEY, f as any, undefined, () => now);
    await p.fetch(OPT, '1H');
    await p.fetch(OPT, 'D');
    expect(f.mock.calls[0]![0]).toContain('/range/30/minute/');
    expect(f.mock.calls[1]![0]).toContain('/range/1/day/');
  });

  it('starts the window on a UTC midnight, so 5/15/30-minute buckets sit on their clock boundaries', async () => {
    const f = vi.fn((_url: string) => json({ status: 'OK', results: [] }));
    const odd = Date.parse('2026-12-16T20:04:37Z'); // a request at any minute
    for (const tf of ['5m', '15m', '30m'] as const) await massiveProvider(KEY, f as any, undefined, () => odd).fetch(OPT, tf);
    for (const [url] of f.mock.calls) {
      const from = Number(/\/minute\/(\d+)\//.exec(url)![1]);
      expect(from % 86_400_000).toBe(0);
    }
  });

  it('follows pagination on Massive only, never to another host', async () => {
    const pages = [
      { status: 'OK', results: [{ t: 1_000_000, o: 1, h: 1, l: 1, c: 1, v: 1 }], next_url: 'https://api.massive.com/v2/aggs/ticker/X/range/1/minute/1/2?cursor=abc' },
      { status: 'OK', results: [{ t: 2_000_000, o: 2, h: 2, l: 2, c: 2, v: 1 }], next_url: 'https://evil.example.com/steal?cursor=def' },
    ];
    const f = vi.fn((_url: string) => json(pages.shift()));
    const rows = await massiveProvider(KEY, f as any, undefined, () => now).fetch(OPT, '1m');
    expect(rows.map((r) => r.c)).toEqual([1, 2]);
    expect(f).toHaveBeenCalledTimes(2);
    expect(f.mock.calls[1]![0]).toContain('cursor=abc');
  });

  it('builds ISO weeks and months from daily rows by NYSE date', async () => {
    const day = (d: string, o: number, h: number, l: number, c: number) => ({ t: Date.parse(`${d}T05:00:00Z`), o, h, l, c, v: 10 }); // Massive stamps days at 00:00 ET
    const f = vi.fn(() => json({ status: 'OK', results: [day('2026-12-07', 1, 2, 0.5, 1.5), day('2026-12-11', 1.5, 3, 1, 2.5), day('2026-12-14', 2.5, 2.6, 2, 2.2)] }));
    const w = await massiveProvider(KEY, f as any, undefined, () => now).fetch(OPT, 'W');
    expect(w.map(({ o, h, l, c, v }) => ({ o, h, l, c, v }))).toEqual([{ o: 1, h: 3, l: 0.5, c: 2.5, v: 20 }, { o: 2.5, h: 2.6, l: 2, c: 2.2, v: 10 }]);
    const n = normalizeBars(w, 'W', XNYS, at('2026-12-16T20:00:00Z'));
    expect(n.bars.map((b) => b.key)).toEqual(['2026-12-07', '2026-12-14']);
  });

  it('redacts the key from errors, and reports plan refusals', async () => {
    const f = () => json({ status: 'NOT_AUTHORIZED', message: `Your plan doesn't include this data. key=${KEY}` }, 403);
    const err = (await massiveProvider(KEY, f as any, undefined, () => now).fetch(OPT, 'D').then(() => new Error('expected a refusal'), (e: unknown) => e)) as Error;
    expect(err.message).toMatch(/HTTP 403 .*plan doesn't include/);
    expect(err.message).not.toContain(KEY);
    expect(err.message).toContain('<redacted>');
  });

  it('ends an expired contract\'s window at its expiry', async () => {
    const f = vi.fn((_url: string) => json({ status: 'OK', results: [] }));
    await massiveProvider(KEY, f as any, undefined, () => now).fetch('O:AAPL261120C00330000', '1m');
    const to = Number(/\/(\d+)\/(\d+)\?/.exec(f.mock.calls[0]![0])![2]);
    expect(to).toBeLessThanOrEqual(Date.parse('2026-11-21T05:00:00Z'));
    expect(to).toBeGreaterThan(Date.parse('2026-11-20T21:00:00Z'));
  });

  it('serves option contracts only', async () => {
    const p = massiveProvider(KEY, (() => json({})) as any);
    expect(p.accepts!('QQQ')).toBe(false);
    expect(p.accepts!('O:AAPL261218C00330000')).toBe(true);
    await expect(p.fetch('QQQ', 'D')).rejects.toThrow(/option contracts only/);
  });
});

describe('market routing', () => {
  const row: RawBar = { t: 1, o: 1, h: 1, l: 1, c: 1, v: 0 };
  it('sends options to Massive and stocks to Yahoo; one provider per response', async () => {
    const yahoo = vi.fn(async () => [row]), massive = vi.fn(async () => [row]);
    const m = createMarket([{ id: 'yahoo', fetch: yahoo, accepts: yahooProvider().accepts }, { id: 'massive', fetch: massive, accepts: massiveProvider(KEY).accepts }]);
    expect((await m.fetchSet('O:AAPL261218C00330000', ['D'])).provider).toBe('massive');
    expect((await m.fetchSet('QQQ', ['D'])).provider).toBe('yahoo');
    expect([yahoo.mock.calls.length, massive.mock.calls.length]).toEqual([1, 1]);
  });
  it('says what is missing when no provider serves options', async () => {
    const m = createMarket([{ id: 'yahoo', fetch: async () => [row], accepts: yahooProvider().accepts }]);
    const err = await m.fetchSet('O:AAPL261218C00330000', ['D']).catch((e) => e);
    expect(err).toBeInstanceOf(MarketDataError);
    expect(err.attempts[0]).toMatch(/MASSIVE_API_KEY/);
  });
});

describe('thinly traded bars (thinlyTraded)', () => {
  const m = (hhmm: string, c: number): RawBar => ({ t: at(`2026-12-16T${hhmm}:00Z`), o: c, h: c, l: c, c, v: 1 });
  // 14:30Z = 09:30 ET. 09:32 has no trade; 13:01Z (08:01 ET) is before the open.
  const rows = [m('13:01', 3.15), m('14:30', 2), m('14:31', 2.1), m('14:33', 2.2), m('14:34', 2.3)];

  it('keeps a pre-open print as its own bar and flags the quiet minute as a gap (no bar is made up for it)', () => {
    const n = normalizeBars(rows, '1m', XNYS_OPTIONS, at('2026-12-16T15:00:00Z'), { thinlyTraded: true });
    expect(n.bars.map((b) => b.c)).toEqual([3.15, 2, 2.1, 2.2, 2.3]);
    expect(n.bars[0]!.t).toBe(at('2026-12-16T13:01:00Z'));
    expect(n.dropped).toBe(0);
    expect(n.gaps).toEqual([1, 3]); // 08:02 → 09:30 and 09:32
    expect(n.warnings).toContain('1 1m trade row(s) outside US options 09:30–16:15 ET kept');
  });
  it('keeps the 16:00–16:15 quarter hour (index and ETF options) inside the session', () => {
    const late = [m('20:59', 1), m('21:00', 1.1), m('21:14', 1.2)]; // 15:59, 16:00, 16:14 ET
    const n = normalizeBars(late, '1m', XNYS_OPTIONS, at('2026-12-16T22:00:00Z'), { thinlyTraded: true });
    expect(n.bars.map((b) => b.c)).toEqual([1, 1.1, 1.2]);
    expect(n.warnings.join(' ')).not.toMatch(/outside/);
    expect(XNYS_OPTIONS.sessionClose('2026-12-16')).toBe(at('2026-12-16T21:15:00Z'));
    expect(XNYS_OPTIONS.sessionClose('2026-12-24')).toBe(at('2026-12-24T18:15:00Z')); // early close: 13:15 ET
  });
  it('keeps an after-hours trade past 16:15 as well', () => {
    const n = normalizeBars([m('21:14', 1), m('21:40', 1.3)], '1m', XNYS_OPTIONS, at('2026-12-16T22:00:00Z'), { thinlyTraded: true });
    expect(n.bars.map((b) => [b.t, b.c])).toEqual([[at('2026-12-16T21:14:00Z'), 1], [at('2026-12-16T21:40:00Z'), 1.3]]);
  });
  it('treats the overnight step from the close to the next open as continuous', () => {
    const n = normalizeBars([m('21:14', 1), { ...m('14:30', 1), t: at('2026-12-17T14:30:00Z') }], '1m', XNYS_OPTIONS, at('2026-12-17T15:00:00Z'), { thinlyTraded: true });
    expect(n.gaps).toEqual([]);
  });
  it('is off by default, so stocks behave exactly as before', () => {
    expect(normalizeBars(rows, '1m', XNYS, at('2026-12-16T15:00:00Z')).gaps).toEqual([]);
  });
  it('summarises missing days in one line for options; stocks keep one line per gap', () => {
    const day = (d: string): RawBar => ({ t: at(`${d}T14:30:00Z`), o: 1, h: 1, l: 1, c: 1, v: 1 });
    const days = [day('2026-12-01'), day('2026-12-03'), day('2026-12-07'), day('2026-12-08')]; // 12-02 and 12-04 missing
    const opt = normalizeBars(days, 'D', XNYS, at('2026-12-16T15:00:00Z'), { thinlyTraded: true });
    const stock = normalizeBars(days, 'D', XNYS, at('2026-12-16T15:00:00Z'));
    expect(opt.gaps).toEqual(stock.gaps);
    expect(opt.gaps).toEqual([1, 2]);
    expect(opt.warnings).toEqual(['D: 2 period(s) with no trades (no bar is drawn for them); levels whose bars span one are shown but may be off']);
    expect(stock.warnings).toHaveLength(2);
  });
});

describe('option chart end to end', () => {
  it('charts the friendly symbol from Massive rows and shows levels across quiet stretches, with a warning', async () => {
    const rows: RawBar[] = [];
    let price = 2;
    for (let i = 0; i < 60; i++) {
      if (i === 30) continue; // one quiet 5-minute bar
      const t = at('2026-12-15T14:30:00Z') + i * 300;
      if (t >= at('2026-12-15T21:00:00Z')) break;
      price += i % 3 === 0 ? 0.05 : -0.02;
      rows.push({ t, o: price, h: price + 0.03, l: price - 0.03, c: price + 0.01, v: 5 });
    }
    const massive: Provider = { ...staticProvider('massive', { 'O:AAPL261218C00330000:5m': rows }), accepts: (s) => s.startsWith('O:') };
    const yahoo: Provider = { id: 'yahoo', fetch: async () => { throw new Error('yahoo must not be asked for options'); }, accepts: (s) => !s.startsWith('O:') };
    const now = at('2026-12-16T13:00:00Z');
    const res = await computeChart({ symbol: 'AAPL 12/18/26 330C', chartTf: '5m', overlays: ['5m'] }, { market: createMarket([yahoo, massive], () => now), now: () => now });
    expect(res.dataSource).toBe('massive');
    expect(res.instrument).toMatchObject({ symbol: 'O:AAPL261218C00330000', kind: 'option', option: { strike: 330, right: 'call' } });
    expect(res.bars).toHaveLength(rows.length);
    // Normalisation warnings live on their frame.
    expect(res.frames.find((f) => f.tf === '5m')!.warnings.join(' ')).toMatch(/1 stretch\(es\) with no trades .*shown but may be off/);
    // A level reads bars source−4 … source and is drawn one bar later. Owner decision: for options, levels whose
    // window spans the missing bar are shown, not withheld.
    const gapStart = at('2026-12-15T14:30:00Z') + 30 * 300;
    const spanning = res.segments.filter((s) => s[6] >= gapStart - 300 && s[6] - 4 * 300 < gapStart);
    expect(spanning.length).toBeGreaterThan(0);
  });
});

/** Stand-in for Massive's socket (as in stream.test.ts). */
class FakeSocket extends EventEmitter implements SocketLike {
  sent: any[] = [];
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.emit('close'); }
  push(msgs: unknown) { this.emit('message', Buffer.from(JSON.stringify(msgs))); }
}

describe('GET /api/ticks for option contracts', () => {
  async function server(withOptions: boolean) {
    const sockets: FakeSocket[] = [];
    const optionTicks = withOptions ? new TickStream('KEY', 'wss://options', () => { const s = new FakeSocket(); sockets.push(s); return s; }, () => {}) : null;
    const config = loadConfig({ NODE_ENV: 'test', DATA_PROVIDERS: 'yahoo' });
    const store = await UserStore.open(':memory:');
    await store.create('alice', 'password-aaa');
    const app = createApp({ config, store, market: createMarket([staticProvider('none', {})]), optionTicks });
    const http = app.listen(0);
    await new Promise((r) => http.once('listening', r));
    const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    const token = (await (await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'alice', password: 'password-aaa' }) })).json()).token;
    return { base, token, sockets, close: async () => { optionTicks?.close(); http.closeAllConnections(); http.close(); await store.close(); } };
  }

  it('streams the contract from the options socket when switched on', async () => {
    const s = await server(true);
    try {
      const ctrl = new AbortController();
      const res = await fetch(`${s.base}/api/ticks?symbol=${encodeURIComponent('AAPL 12/18/26 330C')}`, { headers: { Authorization: `Bearer ${s.token}` }, signal: ctrl.signal });
      expect(res.status).toBe(200);
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
      await reader.read(); // ": live"
      const sock = s.sockets[0]!;
      sock.push([{ ev: 'status', status: 'connected' }]);
      sock.push([{ ev: 'status', status: 'auth_success' }]);
      expect(sock.sent.at(-1)).toEqual({ action: 'subscribe', params: 'A.O:AAPL261218C00330000' });
      const sMs = Date.parse('2026-12-16T15:00:00Z');
      sock.push([{ ev: 'A', sym: 'O:AAPL261218C00330000', o: 2, h: 2.1, l: 2, c: 2.05, v: 3, s: sMs, e: sMs + 1000 }]);
      const { value } = await reader.read();
      expect(JSON.parse(value!.trim().slice(6))).toMatchObject({ sym: 'O:AAPL261218C00330000', c: 2.05 });
      // Option trades outside regular hours are passed on too (16:10 and 16:40 ET).
      const late = Date.parse('2026-12-16T21:10:00Z'), after = Date.parse('2026-12-16T21:40:00Z');
      sock.push([{ ev: 'A', sym: 'O:AAPL261218C00330000', o: 2, h: 2, l: 2, c: 2.07, v: 1, s: late, e: late + 1000 }]);
      expect((await reader.read()).value).toContain('"c":2.07');
      sock.push([{ ev: 'A', sym: 'O:AAPL261218C00330000', o: 2, h: 2, l: 2, c: 2.09, v: 1, s: after, e: after + 1000 }]);
      expect((await reader.read()).value).toContain('"c":2.09');
      ctrl.abort();
    } finally { await s.close(); }
  });

  it('answers 204 (charts still refresh) when the options stream is off', async () => {
    const s = await server(false);
    try {
      const res = await fetch(`${s.base}/api/ticks?symbol=O:AAPL261218C00330000`, { headers: { Authorization: `Bearer ${s.token}` } });
      expect(res.status).toBe(204);
    } finally { await s.close(); }
  });
});

describe('config', () => {
  it('keeps the live options stream off unless MASSIVE_OPTIONS_STREAM is on', () => {
    expect(loadConfig({ NODE_ENV: 'test', DATA_PROVIDERS: 'yahoo' }).massiveOptionsStream).toBe(false);
    expect(loadConfig({ NODE_ENV: 'test', DATA_PROVIDERS: 'yahoo', MASSIVE_OPTIONS_STREAM: 'on' }).massiveOptionsStream).toBe(true);
    expect(loadConfig({ NODE_ENV: 'test', DATA_PROVIDERS: 'yahoo', MASSIVE_OPTIONS_STREAM: '0' }).massiveOptionsStream).toBe(false);
  });
});
