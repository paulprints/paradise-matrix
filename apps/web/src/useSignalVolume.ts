import { useEffect, useState } from 'react';
import type { SignalVolumeResponse, Timeframe } from '@paradise/contract';
import { api, ApiError } from './api.ts';

/** How often the at-the-money volume is refreshed while a live stock chart is open (the server caches 30 s). */
const REFRESH_MS = 60_000;

/**
 * The at-the-money call and put volume the Buy Calls / Buy Puts signals read, for a stock chart.
 * `expiry` null = the most traded expiration. Off (no requests) when neither signal is shown.
 */
export function useSignalVolume(symbol: string, tf: Timeframe, expiry: string | null, enabled: boolean) {
  const [data, setData] = useState<SignalVolumeResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => { setData(null); setError(null); }, [symbol, enabled]);

  useEffect(() => {
    if (!enabled) return;
    let ctrl = new AbortController();
    const load = (first: boolean) => {
      if (!first && document.visibilityState !== 'visible') return;
      ctrl.abort();
      ctrl = new AbortController();
      if (first) setLoading(true);
      api.signalVolume(symbol, tf, expiry, ctrl.signal)
        .then((r) => { setData(r); setError(null); })
        .catch((e: Error) => { if (e.name !== 'AbortError') setError(e instanceof ApiError || e.message ? e.message : 'Option volume unavailable'); })
        .finally(() => { if (first) setLoading(false); });
    };
    load(true);
    const id = setInterval(() => load(false), REFRESH_MS);
    return () => { clearInterval(id); ctrl.abort(); };
  }, [symbol, tf, expiry, enabled]);

  return { data, error, loading };
}
