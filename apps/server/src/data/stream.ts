/**
 * Live stock prices from Massive's real-time WebSocket: per-second aggregates
 * (`A.<SYM>`), each an OHLCV for one second of trading. Massive allows one
 * connection per asset class per key, so this is ONE upstream connection
 * shared by every member; symbols are subscribed while someone watches them.
 *
 * Only the chart's forming candle uses these. Yahoo stays the source of
 * record: its bars replace the forming one on every normal refresh, and
 * levels never read ticks.
 */
import WebSocket from 'ws';

/** One second of trading. Times are unix seconds. */
export interface StreamAgg { s: number; e: number; o: number; h: number; l: number; c: number; v: number }
type Listener = (a: StreamAgg) => void;

/** The parts of a WebSocket this client uses (so tests can pass a fake). */
export interface SocketLike {
  send(data: string): void;
  close(): void;
  on(event: 'message', fn: (raw: unknown) => void): unknown;
  on(event: 'close' | 'error', fn: (...args: unknown[]) => void): unknown;
}

export const MASSIVE_STOCKS_URL = 'wss://socket.massive.com/stocks';
/** Options socket: subscriptions are A.O:AAPL261218C00330000. A separate connection from stocks. */
export const MASSIVE_OPTIONS_URL = 'wss://socket.massive.com/options';
const MAX_BACKOFF_MS = 30_000;

export class TickStream {
  private ws: SocketLike | null = null;
  private ready = false;
  private closed = false;
  private retry = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly listeners = new Map<string, Set<Listener>>();

  constructor(
    private readonly key: string,
    private readonly url = MASSIVE_STOCKS_URL,
    private readonly open: (url: string) => SocketLike = (u) => new WebSocket(u) as unknown as SocketLike,
    private readonly log: (msg: string) => void = (m) => console.warn(m),
  ) {}

  /** Call `fn` with each second of trading in `symbol` (Massive's ticker, e.g. BRK.B). Returns the unsubscribe. */
  watch(symbol: string, fn: Listener): () => void {
    let set = this.listeners.get(symbol);
    if (!set) { this.listeners.set(symbol, (set = new Set())); this.send('subscribe', [symbol]); }
    set.add(fn);
    this.connect();
    return () => {
      set.delete(fn);
      if (set.size || this.listeners.get(symbol) !== set) return;
      this.listeners.delete(symbol);
      this.send('unsubscribe', [symbol]);
    };
  }

  close() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.ws?.close();
  }

  private send(action: 'subscribe' | 'unsubscribe', symbols: string[]) {
    if (this.ready && symbols.length) this.ws!.send(JSON.stringify({ action, params: symbols.map((s) => `A.${s}`).join(',') }));
  }

  private connect() {
    if (this.ws || this.closed) return;
    const ws = (this.ws = this.open(this.url));
    ws.on('message', (raw) => {
      let msgs: unknown;
      try { msgs = JSON.parse(String(raw)); } catch { return; }
      // Massive sends arrays, but may send a single event object.
      for (const m of ([] as any[]).concat(msgs)) {
        if (m?.ev === 'status') this.status(String(m.status), String(m.message ?? ''));
        else if (m?.ev === 'A' && Number.isFinite(m.c)) {
          const agg: StreamAgg = { s: m.s / 1000, e: m.e / 1000, o: m.o, h: m.h, l: m.l, c: m.c, v: m.v ?? 0 };
          for (const fn of this.listeners.get(m.sym) ?? []) fn(agg);
        }
      }
    });
    ws.on('error', () => { /* 'close' follows and reconnects */ });
    ws.on('close', () => {
      this.ws = null;
      this.ready = false;
      if (this.closed || !this.listeners.size) return;
      const wait = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** this.retry++);
      this.timer = setTimeout(() => { this.timer = null; this.connect(); }, wait);
    });
  }

  private status(status: string, message: string) {
    if (status === 'connected') this.ws!.send(JSON.stringify({ action: 'auth', params: this.key }));
    else if (status === 'auth_success') {
      this.ready = true;
      this.retry = 0;
      this.send('subscribe', [...this.listeners.keys()]);
    } else if (status === 'auth_failed' || status === 'error' || status === 'max_connections') {
      // e.g. a second server using the same key: Massive allows one stocks connection per key.
      this.log(`[stream] massive ${status}: ${message}`);
    }
  }
}
