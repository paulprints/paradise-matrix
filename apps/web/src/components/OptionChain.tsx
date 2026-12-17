import { useEffect, useMemo, useRef, useState } from 'react';
import { optionLabel, type OptionChainResponse, type OptionChainRow } from '@paradise/contract';
import { api } from '../api.ts';

/** The underlying to open the chain on, from whatever is in the symbol box (a stock, or an option on it). */
export function chainUnderlying(symbol: string): string {
  const s = symbol.trim().toUpperCase();
  const occ = /^O:([A-Z][A-Z0-9]{0,5}?)\d?\d{6}[CP]\d{8}$/.exec(s);
  if (occ) return occ[1]!.replace(/^(SPX|NDX|RUT|VIX)W$/, '$1');
  const friendly = /^([A-Z][A-Z0-9.]*) \d{1,2}\//.exec(s);
  if (friendly) return friendly[1]!.replace(/\d$/, '').replace(/^(SPX|NDX|RUT|VIX)W$/, '$1');
  return s.replace(/^\^/, '').replace(/^GSPC$/, 'SPX');
}

/** What the symbol box shows for a contract in the chain: "QQQ 12/18/26 640C" (adjusted roots such as QQQ1 kept). */
export function contractSymbol(row: OptionChainRow, expiry: string, right: 'call' | 'put'): string {
  return optionLabel({ underlying: row.root, expiry, right, strike: row.strike });
}

const DAY = 86_400_000;
function expiryText(ymd: string): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  const days = Math.round((Date.parse(`${ymd}T00:00:00Z`) - Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`)) / DAY);
  const date = d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: '2-digit', timeZone: 'UTC' });
  return `${date} · ${days <= 0 ? 'today' : `${days}d`}`;
}

export function OptionChain({ symbol, onPick }: { symbol: string; onPick: (symbol: string) => void }) {
  const [underlying, setUnderlying] = useState(() => chainUnderlying(symbol));
  const [query, setQuery] = useState<{ u: string; expiry: string | null }>(() => ({ u: chainUnderlying(symbol), expiry: null }));
  const [data, setData] = useState<OptionChainResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const atmRef = useRef<HTMLTableRowElement>(null);

  useEffect(() => {
    if (!query.u) return;
    const ctrl = new AbortController();
    setLoading(true);
    setError(null);
    api.optionChain(query.u, query.expiry, ctrl.signal)
      .then((r) => { setData(r); setLoading(false); })
      .catch((e: Error) => { if (!ctrl.signal.aborted) { setError(e.message); setLoading(false); } });
    return () => ctrl.abort();
  }, [query]);

  const multiRoot = useMemo(() => new Set(data?.rows.map((r) => r.root)).size > 1, [data]);
  const atmStrike = useMemo(() => {
    const p = data?.price?.value;
    if (!data || p == null) return null;
    let best: number | null = null;
    for (const r of data.rows) if (r.standard && (best === null || Math.abs(r.strike - p) < Math.abs(best - p))) best = r.strike;
    return best;
  }, [data]);
  useEffect(() => { atmRef.current?.scrollIntoView({ block: 'center' }); }, [data]);

  const current = symbol.trim().toUpperCase();
  const cell = (row: OptionChainRow, right: 'call' | 'put') => {
    const ticker = row[right];
    if (!ticker || !data?.expiry) return <td className="chain-empty">–</td>;
    const label = contractSymbol(row, data.expiry, right);
    const on = current === label || current === ticker;
    return (
      <td>
        <button className={`chain-pick ${on ? 'on' : ''}`} onClick={() => onPick(label)} title={`Chart ${label}${row.standard ? '' : ' (adjusted contract)'}`} aria-pressed={on}>
          {right === 'call' ? 'Call' : 'Put'}
        </button>
      </td>
    );
  };

  return (
    <div className="chain">
      <form className="chain-head" onSubmit={(e) => { e.preventDefault(); const u = chainUnderlying(underlying); if (u) { setUnderlying(u); setQuery({ u, expiry: null }); } }}>
        <label className="field compact">
          <span className="sr-only">Underlying</span>
          <input value={underlying} onChange={(e) => setUnderlying(e.target.value)} spellCheck={false} autoComplete="off" placeholder="QQQ" aria-label="Underlying" />
          <button className="btn quiet" type="submit" style={{ padding: '2px 6px' }}>Go</button>
        </label>
        {data && data.expiries.length > 0 && (
          <label className="field compact">
            <span className="sr-only">Expiry</span>
            <select value={data.expiry ?? ''} onChange={(e) => setQuery({ u: data.underlying, expiry: e.target.value })} aria-label="Expiry">
              {data.expiries.map((d) => <option key={d} value={d}>{expiryText(d)}</option>)}
            </select>
          </label>
        )}
      </form>
      {data?.price && <div className="chain-price num">{data.underlying} last {data.price.value.toFixed(2)}</div>}
      {loading && <div className="chain-note">Loading…</div>}
      {error && <div className="chain-note alert">{error}</div>}
      {data?.warnings.map((w) => <div key={w} className="chain-note">{w}</div>)}
      {data && data.rows.length > 0 && (
        <div className="chain-scroll">
          <table className="chain-table num">
            <thead><tr><th>Call</th><th>Strike</th>{multiRoot && <th>Root</th>}<th>Put</th></tr></thead>
            <tbody>
              {data.rows.map((r) => {
                const atm = r.standard && r.strike === atmStrike;
                const itmCall = data.price && r.strike < data.price.value;
                return (
                  <tr key={`${r.root}|${r.strike}`} ref={atm ? atmRef : undefined} className={`${atm ? 'atm' : ''} ${r.standard ? '' : 'adjusted'} ${itmCall ? 'itm-call' : 'itm-put'}`}>
                    {cell(r, 'call')}
                    <td className="chain-strike">{r.strike}</td>
                    {multiRoot && <td className="chain-root" title={r.standard ? undefined : 'Adjusted contract (after a split or special dividend): deliverable differs from 100 shares'}>{r.root}{r.standard ? '' : '*'}</td>}
                    {cell(r, 'put')}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {multiRoot && <div className="chain-note">* adjusted contract: its deliverable is not 100 shares</div>}
    </div>
  );
}
