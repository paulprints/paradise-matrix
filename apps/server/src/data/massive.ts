/**
 * Minimal Massive REST client shared by option bars and the option chain.
 * The key travels ONLY in the Authorization header: never in a URL, a log line or an error message.
 * Pagination (`next_url`) is followed only on Massive's own host, so the key never goes anywhere else.
 */
type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export class MassiveError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export interface MassiveClient {
  /** GET a path (with query) and every following page, up to `maxPages`; returns all `results` rows. */
  getAll(pathAndQuery: string, maxPages: number, signal?: AbortSignal): Promise<{ results: any[]; truncated: boolean }>;
}

export function massiveClient(apiKey: string, fetchImpl: FetchLike = fetch, base = 'https://api.massive.com'): MassiveClient {
  if (!apiKey) throw new Error('Massive needs an API key');
  const origin = new URL(base).origin;
  const scrub = (s: string) => s.split(apiKey).join('<redacted>');
  return {
    async getAll(pathAndQuery, maxPages, signal) {
      let url: string | null = `${origin}${pathAndQuery}`;
      const results: any[] = [];
      let page = 0;
      for (; url && page < maxPages; page++) {
        const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' }, signal: signal ?? AbortSignal.timeout(20_000) });
        const json: any = await res.json().catch(() => ({}));
        const why = json?.message ?? json?.error;
        if (!res.ok) throw new MassiveError(res.status, scrub(`HTTP ${res.status}${why ?? json?.status ? `: ${String(why ?? json.status).slice(0, 200)}` : ''}`));
        if (json?.status === 'ERROR' || json?.status === 'NOT_AUTHORIZED') throw new MassiveError(res.status, scrub(`${json.status}: ${String(why ?? '').slice(0, 200)}`));
        for (const r of json?.results ?? []) results.push(r);
        const next: unknown = json?.next_url;
        url = null;
        if (typeof next === 'string' && next) {
          let u: URL | null = null;
          try { u = new URL(next); } catch { /* ignore a malformed link */ }
          if (u?.origin === origin) url = u.toString(); // never send the key to another host
        }
      }
      return { results, truncated: url !== null };
    },
  };
}
