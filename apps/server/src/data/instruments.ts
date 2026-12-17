/**
 * Instrument resolution. One table replaces the old frontend regex guessing:
 * tick sizes, calendar and provider symbol all come from here.
 */
import { SYMBOL_MAX, type Instrument, type OptionContract } from '@paradise/contract';
import { CME_EQUITY, CRYPTO_UTC, XNYS, XNYS_OPTIONS, type ExchangeCalendar } from './calendar.ts';
import { pad } from './time.ts';

interface FutureSpec { tick: number; name: string; exchange: string; equityIndex?: boolean }

/** CME Group tick sizes (minimum price fluctuation, outright). */
export const FUTURES: Record<string, FutureSpec> = {
  ES: { tick: 0.25, name: 'E-mini S&P 500', exchange: 'CME', equityIndex: true },
  MES: { tick: 0.25, name: 'Micro E-mini S&P 500', exchange: 'CME', equityIndex: true },
  NQ: { tick: 0.25, name: 'E-mini Nasdaq-100', exchange: 'CME', equityIndex: true },
  MNQ: { tick: 0.25, name: 'Micro E-mini Nasdaq-100', exchange: 'CME', equityIndex: true },
  YM: { tick: 1, name: 'E-mini Dow', exchange: 'CBT', equityIndex: true },
  MYM: { tick: 1, name: 'Micro E-mini Dow', exchange: 'CBT', equityIndex: true },
  RTY: { tick: 0.1, name: 'E-mini Russell 2000', exchange: 'CME', equityIndex: true },
  M2K: { tick: 0.1, name: 'Micro E-mini Russell 2000', exchange: 'CME', equityIndex: true },
  GC: { tick: 0.1, name: 'Gold', exchange: 'CMX' },
  MGC: { tick: 0.1, name: 'Micro Gold', exchange: 'CMX' },
  SI: { tick: 0.005, name: 'Silver', exchange: 'CMX' },
  HG: { tick: 0.0005, name: 'Copper', exchange: 'CMX' },
  CL: { tick: 0.01, name: 'Crude Oil', exchange: 'NYM' },
  MCL: { tick: 0.01, name: 'Micro Crude Oil', exchange: 'NYM' },
  NG: { tick: 0.001, name: 'Natural Gas', exchange: 'NYM' },
  ZB: { tick: 1 / 32, name: '30-Year T-Bond', exchange: 'CBT' },
  ZN: { tick: 1 / 64, name: '10-Year T-Note', exchange: 'CBT' },
  ZF: { tick: 1 / 128, name: '5-Year T-Note', exchange: 'CBT' },
  ZT: { tick: 1 / 256, name: '2-Year T-Note', exchange: 'CBT' },
  '6E': { tick: 0.00005, name: 'Euro FX', exchange: 'CME' },
};

/** Crypto spot pairs on Yahoo (`BTC-USD`). Tick = the price precision Yahoo quotes. */
export const CRYPTO: Record<string, { tick: number }> = {
  BTC: { tick: 0.01 }, ETH: { tick: 0.01 }, SOL: { tick: 0.01 },
  XRP: { tick: 0.0001 }, DOGE: { tick: 0.00001 },
};

const MONTH_CODES = 'FGHJKMNQUVXZ';

export interface ResolvedInstrument extends Instrument {
  readonly cal: ExchangeCalendar;
}

export class InstrumentError extends Error {}

/** The public part of a resolved instrument (what responses carry). */
export function publicInstrument(inst: ResolvedInstrument): Instrument {
  return {
    symbol: inst.symbol, root: inst.root, kind: inst.kind, tick: inst.tick, calendar: inst.calendar,
    calendarFidelity: inst.calendarFidelity, timezone: inst.timezone, session: inst.session, adjustment: inst.adjustment,
    ...(inst.option ? { option: inst.option } : {}),
  };
}

/**
 * Accepts: QQQ, BRK.B, NQ, /NQ, NQ=F, NQZ26, NQZ26.CME, MNQ 12-26, BTC-USD,
 * and option contracts: AAPL261218C00330000, O:AAPL261218C00330000, AAPL 12/18/26 330C.
 * Continuous futures map to Yahoo's front month (=F); specific contracts keep their month.
 */
export function resolveInstrument(input: string): ResolvedInstrument {
  const raw = input.trim().toUpperCase().replace(/\s+/g, ' ');
  if (raw.length > SYMBOL_MAX) throw new InstrumentError(`Unrecognised symbol "${input}"`);
  const opt = parseOption(raw, input);
  if (opt) {
    // 09:30–16:15 ET so index/ETF options keep their last quarter hour; trades outside it are kept as well (bars.ts).
    const cal = XNYS_OPTIONS;
    return {
      symbol: occSymbol(opt), root: opt.underlying, kind: 'option', option: opt, tick: 0.01, cal,
      calendar: cal.id, calendarFidelity: cal.fidelity, timezone: cal.timezone, session: cal.session, adjustment: 'none',
    };
  }
  if (!/^[A-Z0-9./=^ -]{1,24}$/.test(raw)) throw new InstrumentError(`Unrecognised symbol "${input}"`);

  const fut = matchFuture(raw);
  if (fut) {
    const spec = FUTURES[fut.root]!;
    const cal = CME_EQUITY; // non-index products share the approximate Globex calendar
    return {
      symbol: fut.symbol, root: fut.root, kind: 'future', tick: spec.tick, cal,
      calendar: cal.id, calendarFidelity: cal.fidelity, timezone: cal.timezone,
      session: spec.equityIndex ? cal.session : `${cal.session}; ${spec.name} hours vary`,
      adjustment: 'none',
    };
  }
  const coin = /^([A-Z0-9]+)-USD$/.exec(raw)?.[1];
  if (coin) {
    // Unlisted coins are refused: the equity path would put them on NYSE hours.
    if (!CRYPTO[coin]) throw new InstrumentError(`Crypto "${input}" is not supported yet (supported: ${Object.keys(CRYPTO).map((c) => `${c}-USD`).join(', ')})`);
    return {
      symbol: raw, root: raw, kind: 'crypto', tick: CRYPTO[coin].tick, cal: CRYPTO_UTC,
      calendar: CRYPTO_UTC.id, calendarFidelity: CRYPTO_UTC.fidelity, timezone: CRYPTO_UTC.timezone, session: CRYPTO_UTC.session,
      adjustment: 'none',
    };
  }
  if (raw.endsWith('=F')) throw new InstrumentError(`Unknown futures root in "${input}"`);
  const symbol = raw.replace(/\./g, '-'); // Yahoo class shares: BRK.B → BRK-B
  if (!/^\^?[A-Z][A-Z0-9-]{0,9}$/.test(symbol)) throw new InstrumentError(`Unrecognised symbol "${input}"`);
  return {
    symbol, root: raw, kind: 'equity', tick: 0.01, cal: XNYS,
    calendar: XNYS.id, calendarFidelity: XNYS.fidelity, timezone: XNYS.timezone, session: XNYS.session,
    adjustment: 'split',
  };
}

function matchFuture(raw: string): { root: string; symbol: string } | null {
  const s = raw.replace(/^\//, '');
  // Continuous: NQ, NQ=F
  const cont = s.replace(/=F$/, '');
  if (FUTURES[cont]) return { root: cont, symbol: `${cont}=F` };
  // NinjaTrader style: MNQ 12-26
  const nt = /^([A-Z0-9]{1,4}) (\d{2})-(\d{2})$/.exec(s);
  if (nt && FUTURES[nt[1]!]) {
    const m = Number(nt[2]);
    if (m >= 1 && m <= 12) return contract(nt[1]!, MONTH_CODES[m - 1]!, nt[3]!);
  }
  // Specific: NQZ26 or NQZ26.CME
  const sp = /^([A-Z0-9]{1,4}?)([FGHJKMNQUVXZ])(\d{2})(?:\.[A-Z]{3})?$/.exec(s);
  if (sp && FUTURES[sp[1]!]) return contract(sp[1]!, sp[2]!, sp[3]!);
  return null;
}

/** OCC: root (1–6), YYMMDD, C/P, strike × 1000 in 8 digits. Massive prefixes `O:`. */
const OCC = /^(?:O:)?([A-Z][A-Z0-9]{0,5})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/;
/** Friendly: AAPL 12/18/26 330C · AAPL 12/18/2026 327.5 P · BRK.B 1/16/27 500 CALL */
const FRIENDLY = /^([A-Z][A-Z0-9.]{0,6}) (\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4}) (\d{1,5}(?:\.\d{1,3})?) ?(C|P|CALL|PUT)$/;

/** Parse an option contract, or null when the input is not shaped like one. Shaped like one but invalid → InstrumentError. */
export function parseOption(raw: string, input = raw): OptionContract | null {
  let root: string, y: number, m: number, d: number, right: 'call' | 'put', strike: number;
  const occ = OCC.exec(raw);
  const fr = occ ? null : FRIENDLY.exec(raw);
  if (occ) {
    root = occ[1]!; y = 2000 + Number(occ[2]); m = Number(occ[3]); d = Number(occ[4]);
    right = occ[5] === 'C' ? 'call' : 'put';
    strike = Number(occ[6]) / 1000;
  } else if (fr) {
    root = fr[1]!.replace(/\./g, ''); // OCC roots drop the class dot: BRK.B → BRKB
    if (root.length > 6) throw new InstrumentError(`Option root too long in "${input}"`);
    m = Number(fr[2]); d = Number(fr[3]); y = fr[4]!.length === 2 ? 2000 + Number(fr[4]) : Number(fr[4]);
    strike = Number(fr[5]);
    right = fr[6]!.startsWith('C') ? 'call' : 'put';
  } else return null;
  const expiry = `${y}-${pad(m)}-${pad(d)}`;
  const date = new Date(`${expiry}T00:00:00Z`);
  if (y < 2000 || y > 2099 || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== expiry) throw new InstrumentError(`Invalid expiry date in "${input}"`);
  const milli = Math.round(strike * 1000);
  if (!(milli > 0) || milli > 99_999_999 || Math.abs(milli - strike * 1000) > 1e-6) throw new InstrumentError(`Invalid strike in "${input}"`);
  return { underlying: root, expiry, right, strike: milli / 1000 };
}

/** Massive's ticker for a contract: O:AAPL261218C00330000. */
export function occSymbol(o: OptionContract): string {
  const [y, m, d] = o.expiry.split('-');
  return `O:${o.underlying}${y!.slice(2)}${m}${d}${o.right === 'call' ? 'C' : 'P'}${String(Math.round(o.strike * 1000)).padStart(8, '0')}`;
}

function contract(root: string, month: string, yy: string) {
  return { root, symbol: `${root}${month}${yy}.${FUTURES[root]!.exchange}` };
}
