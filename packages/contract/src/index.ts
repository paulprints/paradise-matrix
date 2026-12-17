/**
 * Public API contract (v2).
 *
 * Everything the browser receives is described here. Level *prices* are
 * outputs; the formulas that produce them stay in @paradise/engine on the
 * server. Public ids/labels are assigned at the server edge (labels.ts) so
 * vendor naming never reaches the client.
 */

export type Timeframe = 'M' | 'W' | 'D' | '1H' | '30m' | '15m' | '5m' | '1m';
/** Coarse to fine. */
export const TIMEFRAMES: readonly Timeframe[] = ['M', 'W', 'D', '1H', '30m', '15m', '5m', '1m'];

/** How a level is named on charts: timeframe first, then the label. `full` reads "Weekly …", `code` goes in "W-ER". */
export const TIMEFRAME_NAMES: Record<Timeframe, { full: string; code: string }> = {
  M: { full: 'Monthly', code: 'M' },
  W: { full: 'Weekly', code: 'W' },
  D: { full: 'Daily', code: 'D' },
  '1H': { full: 'Hourly', code: '1H' },
  '30m': { full: '30-Minute', code: '30m' },
  '15m': { full: '15-Minute', code: '15m' },
  '5m': { full: '5-Minute', code: '5m' },
  '1m': { full: '1-Minute', code: '1m' },
};

/** Level labels on charts: full names, short codes, or none (lines only). */
export type LevelLabelMode = 'full' | 'short' | 'off';

/** "Weekly Exhaust Resistance" (full) or "W-ER" (short). */
export function levelName(tf: Timeframe, key: { label: string; short: string }, mode: 'full' | 'short' = 'full'): string {
  const n = TIMEFRAME_NAMES[tf];
  return mode === 'short' ? `${n.code}-${key.short}` : `${n.full} ${key.label}`;
}

/** Bars between the source bar used for arithmetic and the bar a level is drawn on. Normal is 1. */
export type Displacement = 0 | 1;

/**
 * active      – the line exists for this bar; price is set.
 * inactive    – its availability condition is false; price is null.
 * boundary    – a condition sits within 1e-8 of equality; vendor behaviour unresolved. price is null.
 */
export type LevelState = 'active' | 'inactive' | 'boundary';

/** confirmed: source bar is complete. developing: source bar is still forming (provisional). */
export type LevelBasis = 'confirmed' | 'developing';

/** UI grouping; also the unit of the visibility toggles. */
export type LevelGroup = 'structure' | 'range' | 'termination' | 'profile';

export interface BarRef {
  /** ISO-8601 UTC instant of the period start. */
  time: string;
  /** Exchange-local label: 2026-09-21 (D), wk 2026-09-21 (W), 2026-09 (M), 2026-09-21 10:30 (intraday). */
  label: string;
}

export interface Level {
  /** Unique within a response: `${tf}:${basis}:${slug}`. */
  id: string;
  /** Stable public slug, e.g. `pivot`, `band.upper`, `t51.s`. */
  slug: string;
  /** Public display label, without the timeframe ("Exhaust Resistance"). */
  label: string;
  /** Short code ("ER"), written after the timeframe code: "W-ER". */
  short: string;
  group: LevelGroup;
  /** Family slug used for toggles/legend, e.g. `zones`, `t5-1`, `profile`. */
  family: string;
  side?: 'buy' | 'sell';
  tf: Timeframe;
  state: LevelState;
  /** Full precision. Null unless state === 'active'. Round only for display. */
  price: number | null;
  basis: LevelBasis;
  source: BarRef & { complete: boolean };
  /** Bar the level is drawn on. label/time null when the calendar can't name it (never invented). */
  display: { time: string | null; label: string | null };
  displacement: Displacement;
  /** e.g. `dg-candidate@20260923-v1`, `profile-tpo@1`. */
  provenance: string;
}

export interface LocationFact {
  /** 0 = below the lowest zone … 7 = above the highest zone. */
  band: number;
  label: string;
}

export interface FrameFacts {
  /** Where the latest price sits among this frame's confirmed structure levels. */
  location: LocationFact | null;
  /** Direction of the pivot over consecutive source bars (sign and run length). */
  pivotDirection: { sign: -1 | 0 | 1; bars: number } | null;
  /** Consecutive closes on one side of the pivot drawn on their bar. */
  closesVsPivot: { side: 'above' | 'below' | 'on'; bars: number } | null;
}

export interface Frame {
  tf: Timeframe;
  /** Last complete bar used for confirmed levels (null when history is insufficient). */
  source: BarRef | null;
  display: { time: string | null; label: string | null };
  /** Forming bar used for developing levels, when requested and available. */
  developingSource: BarRef | null;
  /** Mean true range of the last 14 complete bars ending at source. Drives heat kernel width. */
  atr: number | null;
  facts: FrameFacts;
  barCount: number;
  warnings: string[];
}

/** Longest symbol a request may carry (fits the friendly option form, e.g. `GOOGL 12/18/2026 1077.5C`). */
export const SYMBOL_MAX = 32;

export type InstrumentKind = 'equity' | 'future' | 'crypto' | 'option';

/** A listed equity/ETF option contract (OCC symbology). */
export interface OptionContract {
  /** OCC root, e.g. AAPL (adjusted contracts can carry a digit, e.g. AAPL1). */
  underlying: string;
  /** Expiration date, YYYY-MM-DD. */
  expiry: string;
  right: 'call' | 'put';
  /** Strike price, full precision. */
  strike: number;
}

/** A contract the way people write it: `QQQ 12/18/26 640C` (accepted back as a symbol). */
export function optionLabel(o: OptionContract): string {
  const [y, m, d] = o.expiry.split('-');
  return `${o.underlying} ${Number(m)}/${Number(d)}/${y!.slice(2)} ${o.strike}${o.right === 'call' ? 'C' : 'P'}`;
}

/** One strike of one root in an option chain. Symbols are Massive's (O:…); null = not listed. */
export interface OptionChainRow {
  strike: number;
  /** OCC root: the underlying (QQQ), a weekly/PM root (SPXW), or an adjusted one ending in a digit (QQQ1). */
  root: string;
  /** False for adjusted contracts left by corporate actions (root ends in a digit). */
  standard: boolean;
  call: string | null;
  put: string | null;
}

/** One at-the-money contract whose volume the Buy Calls / Buy Puts signals read. */
export interface SignalVolumeSide {
  /** Massive symbol (O:…) and how the symbol box writes it. */
  symbol: string;
  label: string;
  strike: number;
  /** [bar start (unix s), volume] on the chart's timeframe grid, for its session only, oldest first; periods with no trades have no row. */
  bars: Array<[number, number]>;
}

/**
 * One trading session's inputs for the signals: that day's own at-the-money call and put, chosen from that
 * day's price and that day's listed expirations, and their volume on that day's bars only.
 */
export interface SignalSession {
  /** Trading date, YYYY-MM-DD (New York). */
  date: string;
  /** The underlying's price that day (its close, or the latest price for a session still trading): the at-the-money reference. */
  price: number | null;
  /** Of the expirations listed that day (nearest 12), the one whose at-the-money call + put traded most that day. */
  mostTraded: string | null;
  /** The expiration used that day: the chosen one if it was listed then, else the most traded. */
  expiry: string | null;
  call: SignalVolumeSide | null;
  put: SignalVolumeSide | null;
  warnings: string[];
}

export interface SignalVolumeResponse {
  underlying: string;
  /** The underlying's latest price. */
  price: { value: number; time: string } | null;
  /** Expirations listed now (for the picker); `volume` = their at-the-money call + put volume in the latest session asked for (null = not checked). */
  expiries: Array<{ date: string; volume: number | null }>;
  /** The latest session's most traded expiration. */
  mostTraded: string | null;
  /** The sessions asked for, oldest first; bars of any other session have no option volume. */
  sessions: SignalSession[];
  generatedAt: string;
  warnings: string[];
}

export interface OptionChainResponse {
  underlying: string;
  /** Last price of the underlying, when it could be fetched (used to centre the chain). */
  price: { value: number; time: string } | null;
  /** Listed, unexpired expirations, YYYY-MM-DD ascending. */
  expiries: string[];
  /** The expiration the rows are for (the requested one, else the nearest). */
  expiry: string | null;
  rows: OptionChainRow[];
  generatedAt: string;
  warnings: string[];
}

export interface Instrument {
  /** Normalised provider symbol, e.g. QQQ, NQ=F, NQZ26.CME, O:AAPL261218C00330000 */
  symbol: string;
  /** Root / display symbol, e.g. QQQ, NQ, AAPL */
  root: string;
  kind: InstrumentKind;
  /** Present when kind === 'option'. */
  option?: OptionContract;
  tick: number;
  calendar: string;
  /** exact = full holiday calendar; approximate = weekday session rules only (see docs/CONTRACT.md). */
  calendarFidelity: 'exact' | 'approximate';
  timezone: string;
  session: string;
  /** Price adjustment policy of the bars. */
  adjustment: 'split' | 'none';
}

export interface LevelsRequest {
  symbol: string;
  /** Finest first or any order; the server sorts. One timeframe = single view; several = stacked view. */
  timeframes: Timeframe[];
  displacement?: Displacement;
  /** ISO instant. Null/absent = live. Past instants use only bars complete at that instant. */
  asOf?: string | null;
  developing?: boolean;
  profile?: boolean;
}

export interface LevelsResponse {
  instrument: Instrument;
  asOf: string | null;
  generatedAt: string;
  dataSource: string;
  engineVersion: string;
  /** Latest traded price (developing bar close when live; source close when as-of). */
  lastPrice: { price: number; time: string } | null;
  frames: Frame[];
  levels: Level[];
  /** Completed bars of the finest requested timeframe, newest first. Send `end` back as asOf to step back. */
  anchors: Array<BarRef & { end: string }>;
  warnings: string[];
}

export interface User {
  id: number;
  username: string;
  isAdmin: boolean;
}

export interface LoginResponse {
  token: string;
  user: User;
}

export interface ApiError {
  error: string;
  details?: unknown;
}

// ---------------------------------------------------------------------------
// Chart (v2.1): candles + level history with validity windows
// ---------------------------------------------------------------------------

export interface ChartRequest {
  symbol: string;
  /** Candle timeframe shown on the chart. */
  chartTf: Timeframe;
  /** Timeframes whose levels are overlaid (may include chartTf). */
  overlays: Timeframe[];
  displacement?: Displacement;
  developing?: boolean;
  profile?: boolean;
  /** Most recent N chart bars (default 1000, max 5000). Level history covers the same window. */
  bars?: number;
  /**
   * Incremental update: unix seconds. Returns only chart bars with t ≥ since and segments
   * whose window ends after since. The client keeps everything older, which never changes.
   */
  since?: number;
}

export interface ChartBar {
  /** Period start, unix seconds. */
  t: number;
  o: number; h: number; l: number; c: number; v: number;
  complete: boolean;
}

/** Shared description of a level slot; segments refer to it by index. */
export interface LevelKey {
  slug: string;
  /** Display label without the timeframe ("Exhaust Resistance"); charts prefix TIMEFRAME_NAMES ("Weekly Exhaust Resistance"). */
  label: string;
  /** Short code ("ER"); charts write it after the timeframe code ("W-ER"). */
  short: string;
  group: LevelGroup;
  family: string;
  side?: 'buy' | 'sell';
}

/**
 * One level, valid on one display bar of its timeframe.
 * [keyIndex, timeframe, price, from, to, basis (0 confirmed | 1 developing), sourceStart]
 * from/to: unix seconds of the display bar's start and end. sourceStart: start of the bar the arithmetic used.
 * Compact on purpose — a chart carries thousands of these.
 */
export type LevelSegment = [key: number, tf: Timeframe, price: number, from: number, to: number, basis: 0 | 1, source: number];

export interface ChartResponse {
  instrument: Instrument;
  generatedAt: string;
  dataSource: string;
  engineVersion: string;
  chartTf: Timeframe;
  bars: ChartBar[];
  keys: LevelKey[];
  segments: LevelSegment[];
  /** Current state of each overlay timeframe (same as /api/levels frames). */
  frames: Frame[];
  lastPrice: { price: number; time: string } | null;
  /** Echo of the request's since (null for a full load). */
  since: number | null;
  warnings: string[];
}

// ---------------------------------------------------------------------------
// TPO (Market Profile) chart
// ---------------------------------------------------------------------------

export const TPO_BLOCKS = ['5m', '30m', '1H', '4H'] as const;
export type TpoBlockSize = (typeof TPO_BLOCKS)[number];

export interface TpoRequest {
  symbol: string;
  /** One profile per day, week or month. */
  session: 'D' | 'W' | 'M';
  /** Time each letter covers. */
  block: TpoBlockSize;
  /** Row height in ticks; omitted = automatic (same as the Market Profile levels). */
  rowTicks?: number;
  /** Value area percent, 50–95 (default 70). */
  valueArea?: number;
  vaMethod?: 'two' | 'one';
  /** Initial balance length, 15–240 in steps of 15 (default 60). */
  ibMinutes?: number;
  /** Minimum single-print rows for a buying/selling tail (default 2, 0 = never). */
  tailMin?: number;
  /** Most recent N profiles (default 20, max 120). */
  profiles?: number;
}

/** A level's naked state: unix seconds when price first traded back to it after its profile, or null (still naked). */
export type Touched = number | null;

export interface TpoProfile {
  key: string;
  label: string;
  /** Session bounds, unix seconds. */
  start: number;
  end: number;
  complete: boolean;
  /** Start time of each letter period (index = letter). */
  periods: number[];
  /** Price of rows[0]; row i is at base + i × rowSize. */
  base: number;
  /** Letter indexes per row, bottom → top. */
  rows: number[][];
  /** Estimated volume per row (block volume spread evenly over its rows). */
  volume: number[];
  poc: number; vah: number; val: number;
  vpoc: number; vvah: number; vval: number;
  high: number; low: number; mid: number; open: number; close: number;
  ibHigh: number; ibLow: number;
  tpos: number; above: number; below: number;
  poorHigh: boolean; poorLow: boolean;
  singles: Array<[low: number, high: number]>;
  buyTail: number; sellTail: number;
  /** [POC, VAH, VAL] after each letter period. */
  developing: Array<[number, number, number]>;
  touched: Record<'poc' | 'vah' | 'val' | 'vpoc' | 'vvah' | 'vval' | 'high' | 'low', Touched>;
  /** Same order as singles. */
  singlesTouched: Touched[];
}

export interface TpoResponse {
  instrument: Instrument;
  generatedAt: string;
  dataSource: string;
  engineVersion: string;
  session: 'D' | 'W' | 'M';
  block: TpoBlockSize;
  rowSize: number;
  rowTicks: number;
  valueArea: number;
  ibMinutes: number;
  profiles: TpoProfile[];
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Live ticks (GET /api/ticks, a text/event-stream of these)
// ---------------------------------------------------------------------------

/** One second of trading in a stock during its session: unix seconds, OHLCV. Only the forming candle uses it. */
export interface LiveTick { sym: string; s: number; e: number; o: number; h: number; l: number; c: number; v: number }

// ---------------------------------------------------------------------------
// Drawings (per member, per instrument)
// ---------------------------------------------------------------------------

/** A chart anchor: unix seconds and price. */
export interface Anchor { t: number; p: number }

export const DRAWING_COLORS = ['paper', 'ink', 'seal', 'alert', 'sky'] as const;
export type DrawingColor = (typeof DRAWING_COLORS)[number];

interface DrawingBase { id: string; color: DrawingColor }
export type Drawing =
  | (DrawingBase & { kind: 'trend'; a: Anchor; b: Anchor; extend: boolean })
  | (DrawingBase & { kind: 'hline'; p: number })
  | (DrawingBase & { kind: 'vline'; t: number })
  | (DrawingBase & { kind: 'rect'; a: Anchor; b: Anchor })
  | (DrawingBase & { kind: 'text'; a: Anchor; text: string })
  | (DrawingBase & { kind: 'brush'; pts: Anchor[] });
export type DrawingKind = Drawing['kind'];

export const DRAWING_LIMITS = { perSymbol: 500, brushPoints: 2000, textLength: 200 } as const;

export interface DrawingsResponse { symbol: string; drawings: Drawing[]; updatedAt: string | null }

// ---------------------------------------------------------------------------
// Shared charts (collaboration)
// ---------------------------------------------------------------------------

/** The view a shared chart opens with. The symbol is fixed for the share (drawings belong to it). */
export interface ShareConfig {
  symbol: string;
  chartTf: Timeframe;
  timeframes: Timeframe[];
  displacement: Displacement;
  developing: boolean;
  profile: boolean;
  heat: boolean;
  heatStyle: 'matrix' | 'halftone';
  groups: LevelGroup[];
}

export type ShareRole = 'owner' | 'editor' | 'viewer';
/** What someone gets the first time they open a shared chart's link. 'approval': they wait until the owner lets them in. */
export type LinkAccess = 'viewer' | 'editor' | 'approval';
/** A person's standing on a share. Pending: asked to join. Removed: the owner took access away (the link no longer works for them). */
export type MemberRole = 'viewer' | 'editor' | 'pending' | 'removed';
export const LINK_ACCESS: readonly LinkAccess[] = ['viewer', 'editor', 'approval'];

export interface ShareMember {
  userId: number;
  username: string;
  role: MemberRole;
  joinedAt: string;
  lastSeen: string;
  /** Connected right now. */
  online: boolean;
}

export interface ShareInfo {
  id: string;
  title: string;
  config: ShareConfig;
  owner: { id: number; username: string };
  /** Locked shares are read-only for everyone, owner included, until unlocked. */
  locked: boolean;
  createdAt: string;
  updatedAt: string;
  /** What people opening the link for the first time get. */
  linkAccess: LinkAccess;
}

/**
 * A drawing with its collaboration version. `v` increases with every edit; `n` is a
 * random tie-break regenerated on each edit. Highest v wins; on equal v, lower n wins.
 */
export type VersionedDrawing = Drawing & { v: number; n: number };

/** One change to one drawing. `d` is the full drawing (absent when deleted). */
export interface LiveOp { id: string; v: number; n: number; del?: true; d?: Drawing }

export interface ShareOpenResponse { share: ShareInfo; role: ShareRole; drawings: VersionedDrawing[] }
/** `details` of a 403 from GET /api/shares/:id: why you can't open it yet. */
export interface ShareDenied { access: 'pending' | 'removed'; title: string; owner: string }

/** What a presenter is looking at; followers mirror it. Times are unix seconds. */
export interface PresenterView { chartTf: Timeframe; timeframes: Timeframe[]; from: number; to: number }

export interface Peer {
  /** Connection id (one member can be connected from two tabs). */
  id: string;
  userId: number;
  username: string;
  role: ShareRole;
  color: string;
}

export type LiveClientMessage =
  | { type: 'auth'; token: string; share: string }
  | { type: 'ops'; ops: LiveOp[] }
  | { type: 'presence'; cursor: Anchor | null; view?: PresenterView }
  | { type: 'present'; on: boolean }
  | { type: 'ping' };

export type LiveServerMessage =
  | { type: 'welcome'; you: Peer; peers: Peer[]; drawings: VersionedDrawing[]; presenter: string | null; share: ShareInfo }
  | { type: 'ops'; by: string; ops: LiveOp[] }
  /** Your ops that lost; each carries the server's current state for that drawing. */
  | { type: 'reject'; ops: LiveOp[]; reason: string }
  | { type: 'peer'; event: 'join' | 'leave' | 'update'; peer: Peer }
  | { type: 'presence'; from: string; cursor: Anchor | null; view?: PresenterView }
  | { type: 'present'; presenter: string | null }
  /** The share changed (title, lock, link access) or your role did. */
  | { type: 'share'; share: ShareInfo; role: ShareRole }
  /** Owner only: the people list changed (someone joined, asked to join, came online, or had their access changed). */
  | { type: 'members'; members: ShareMember[] }
  | { type: 'error'; message: string }
  | { type: 'pong' };

/** WebSocket close codes used by the live hub. */
export const LIVE_CLOSE = { auth: 4401, forbidden: 4403, gone: 4404, policy: 4408 } as const;
export const SHARE_LIMITS = { titleLength: 80, perOwner: 200 } as const;
/** Live edit budget per connection: `capacity` ops, refilled evenly over `windowMs`; at most `perMessage` per message. */
export const LIVE_OPS_BUDGET = { capacity: 200, windowMs: 10_000, perMessage: 100 } as const;

/**
 * Per-drawing convergence rule (Excalidraw's model), shared by server and
 * browser. Every edit bumps the drawing's version `v` and picks a fresh random
 * nonce `n`. Higher version wins; on a tie the lower nonce wins. Deletes are
 * tombstones, so a stale copy can't resurrect a deleted drawing.
 */
export function stampWins(incoming: { v: number; n: number }, current: { v: number; n: number } | null | undefined): boolean {
  if (!current) return true;
  return incoming.v > current.v || (incoming.v === current.v && incoming.n < current.n);
}
/** Random tie-break nonce in [0, 2^31). */
export const stampNonce = (): number => Math.floor(Math.random() * 2 ** 31);
