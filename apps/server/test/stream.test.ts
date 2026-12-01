import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import { TickStream, type SocketLike } from '../src/data/stream.ts';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { UserStore } from '../src/auth/db.ts';
import { createMarket } from '../src/data/market.ts';
import { staticProvider } from '../src/data/providers.ts';

/** A stand-in for Massive's socket: records what the client sends, lets the test push messages. */
class FakeSocket extends EventEmitter implements SocketLike {
  sent: any[] = [];
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.emit('close'); }
  push(msgs: unknown) { this.emit('message', Buffer.from(JSON.stringify(msgs))); }
}

function connected() {
  const sockets: FakeSocket[] = [];
  const stream = new TickStream('KEY', 'wss://x', () => { const s = new FakeSocket(); sockets.push(s); return s; }, () => {});
  const handshake = (s: FakeSocket) => { s.push([{ ev: 'status', status: 'connected' }]); s.push([{ ev: 'status', status: 'auth_success' }]); };
  return { stream, sockets, handshake };
}

const agg = (sym: string, sMs: number, c: number) => ({ ev: 'A', sym, v: 100, o: c, h: c + 1, l: c - 1, c, s: sMs, e: sMs + 1000 });

describe('TickStream (Massive per-second aggregates)', () => {
  it('authenticates, subscribes once per symbol, and unsubscribes when the last watcher leaves', () => {
    const { stream, sockets, handshake } = connected();
    const stopA = stream.watch('SPY', () => {});
    const stopB = stream.watch('SPY', () => {});
    expect(sockets).toHaveLength(1);
    handshake(sockets[0]!);
    expect(sockets[0]!.sent).toEqual([{ action: 'auth', params: 'KEY' }, { action: 'subscribe', params: 'A.SPY' }]);
    stopA();
    expect(sockets[0]!.sent).toHaveLength(2); // someone still watches
    stopB();
    expect(sockets[0]!.sent.at(-1)).toEqual({ action: 'unsubscribe', params: 'A.SPY' });
  });

  it('routes each event to its symbol, in seconds; parses arrays and single objects', () => {
    const { stream, sockets, handshake } = connected();
    const spy: number[] = [], qqq: number[] = [];
    stream.watch('SPY', (a) => spy.push(a.c));
    stream.watch('QQQ', (a) => { qqq.push(a.c); expect(a.s).toBe(1_700_000_000); });
    handshake(sockets[0]!);
    sockets[0]!.push([agg('SPY', 1_700_000_000_000, 600), agg('QQQ', 1_700_000_000_000, 500)]);
    sockets[0]!.push(agg('SPY', 1_700_000_001_000, 601));
    expect([spy, qqq]).toEqual([[600, 601], [500]]);
  });

  it('reconnects after a drop and subscribes everything again', () => {
    vi.useFakeTimers();
    try {
      const { stream, sockets, handshake } = connected();
      stream.watch('SPY', () => {});
      stream.watch('BRK.B', () => {});
      handshake(sockets[0]!);
      sockets[0]!.emit('close');
      vi.advanceTimersByTime(1000);
      expect(sockets).toHaveLength(2);
      handshake(sockets[1]!);
      expect(sockets[1]!.sent.at(-1)).toEqual({ action: 'subscribe', params: 'A.SPY,A.BRK.B' });
    } finally { vi.useRealTimers(); }
  });
});

describe('GET /api/ticks', () => {
  async function server() {
    const { stream, sockets, handshake } = connected();
    const config = loadConfig({ NODE_ENV: 'test', DATA_PROVIDERS: 'yahoo' });
    const store = await UserStore.open(':memory:');
    await store.create('alice', 'password-aaa');
    const app = createApp({ config, store, market: createMarket([staticProvider('none', {})]), ticks: stream });
    const http = app.listen(0);
    await new Promise((r) => http.once('listening', r));
    const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    const token = (await (await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'alice', password: 'password-aaa' }) })).json()).token;
    return { base, token, sockets, handshake, close: async () => { stream.close(); http.closeAllConnections(); http.close(); await store.close(); } };
  }

  it('streams in-session seconds as events and drops pre- and after-market trading', async () => {
    const s = await server();
    try {
      const ctrl = new AbortController();
      const res = await fetch(`${s.base}/api/ticks?symbol=brk.b`, { headers: { Authorization: `Bearer ${s.token}` }, signal: ctrl.signal });
      expect(res.headers.get('content-type')).toMatch(/text\/event-stream/);
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
      await reader.read(); // ": live"
      s.handshake(s.sockets[0]!);
      expect(s.sockets[0]!.sent.at(-1)).toEqual({ action: 'subscribe', params: 'A.BRK.B' }); // Massive's dot form
      s.sockets[0]!.push([
        agg('BRK.B', Date.parse('2026-12-01T13:00:00Z'), 480), // 08:00 ET, pre-market: dropped
        agg('BRK.B', Date.parse('2026-12-01T15:00:00Z'), 481), // 10:00 ET: kept
      ]);
      const { value } = await reader.read();
      expect(value).toContain('"c":481');
      expect(value).not.toContain('"c":480');
      expect(JSON.parse(value!.trim().slice(6))).toMatchObject({ sym: 'BRK-B', c: 481, s: Date.parse('2026-12-01T15:00:00Z') / 1000 });
      ctrl.abort();
    } finally { await s.close(); }
  });

  it('answers 204 where there is no live stock feed, and 401 without a token', async () => {
    const s = await server();
    try {
      const get = (sym: string, auth = true) => fetch(`${s.base}/api/ticks?symbol=${sym}`, { headers: auth ? { Authorization: `Bearer ${s.token}` } : {} });
      expect((await get('NQ')).status).toBe(204);
      expect((await get('BTC-USD')).status).toBe(204);
      expect((await get('^VIX')).status).toBe(204);
      expect((await get('QQQ', false)).status).toBe(401);
    } finally { await s.close(); }
  });
});
