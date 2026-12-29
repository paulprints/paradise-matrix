import { useEffect, useRef, useState } from 'react';
import { type AutoscaleInfo, CandlestickSeries, createChart, createSeriesMarkers, CrosshairMode, type IChartApi, type ISeriesMarkersPluginApi, type SeriesMarker, type ISeriesApi, type MouseEventParams, type Time, type UTCTimestamp } from 'lightweight-charts';
import type { LevelGroup, LevelLabelMode, SignalVolumeResponse, TpoResponse } from '@paradise/contract';
import { contribution, zoneOf, type HeatRow, type HeatStyle } from '../lib/heat.ts';
import { decimalsForTick, formatBarTime, formatPrice, formatTick } from '../lib/format.ts';
import { reducedMotion } from '../lib/motion.ts';
import { HeatLayer } from './heatLayer.ts';
import { LevelsLayer } from './levelsLayer.ts';
import { TpoLayer, type TpoHit } from './tpoLayer.ts';
import { DEFAULT_TPO, tpoLetter, type TpoSettings } from '../lib/tpo.ts';
import { candleColors, type CandleColors } from '../lib/candles.ts';
import { RenderModel } from './model.ts';
import { intervalAt, labelTime, type ChartState } from './state.ts';
import { readPalette, withAlpha, type Palette } from './theme.ts';
import { barIndexAt, barSpan, logicalToTime } from './time.ts';
import { optionSignals, sessionVolumes } from '../lib/optionSignals.ts';

export interface ChartHandles {
  chart: IChartApi;
  series: ISeriesApi<'Candlestick'>;
  model: RenderModel;
  container: HTMLDivElement;
}

interface Props {
  state: ChartState;
  groups: LevelGroup[];
  heat: boolean;
  heatStyle: HeatStyle;
  theme: string;
  onInspect: (row: HeatRow | null) => void;
  onNeedMore: () => void;
  onReady?: (h: ChartHandles | null) => void;
  /** TPO profiles to draw (null = off). */
  tpo?: { data: TpoResponse | null; settings: TpoSettings } | null;
  /** The member's own candle colors (unset parts follow the theme). */
  candles?: CandleColors;
  /** Buy Calls / Buy Puts signals on a stock chart, with the at-the-money option volume they read (null until it arrives). */
  signals?: { calls: boolean; puts: boolean; volume: SignalVolumeResponse | null } | null;
  /** Current-level labels: full names, short codes, or off (lines only). */
  levelLabels?: LevelLabelMode;
  /** Looking back at an earlier day: start of that day's last bar. The chart ends there. Null = live. */
  until?: number | null;
}

/** thinkorswim's dark_green and dark_red, lifted a little so they read on both themes. */
const SIGNAL_COLOR = { calls: '#1e7d32', puts: '#b3261e' } as const;

const INTRADAY = new Set(['1m', '5m', '15m', '30m', '1H']);
/**
 * Empty space right of the newest bar, where current-level labels and next-bar levels live.
 * Set as a bar count: `rightOffsetPixels` is accepted but not applied on 5.2.1 (observed).
 */
const labelGutter = (width: number) => Math.round(Math.min(200, Math.max(110, width * 0.22)));
const INITIAL_BARS = 160;

function chartColors(P: Palette) {
  return {
    layout: { background: { color: P.plate }, textColor: P.sage, fontFamily: 'Archivo, system-ui, sans-serif', fontSize: 11, attributionLogo: true },
    grid: { vertLines: { color: withAlpha(P.rule, 0.35) }, horzLines: { color: withAlpha(P.rule, 0.35) } },
    rightPriceScale: { borderColor: P.rule },
    timeScale: { borderColor: P.rule },
    crosshair: {
      vertLine: { color: withAlpha(P.paperDim, 0.5), labelBackgroundColor: P.plate2 },
      horzLine: { color: withAlpha(P.paperDim, 0.5), labelBackgroundColor: P.plate2 },
    },
  };
}

/** Put the bar at `index` where the newest bar normally sits, at the current zoom. */
function showUpTo(chart: IChartApi, series: ISeriesApi<'Candlestick'>, index: number, count: number) {
  series.priceScale().setAutoScale(true);
  const ts = chart.timeScale();
  ts.scrollToPosition(index - (count - 1) + Math.ceil(labelGutter(ts.width()) / ts.options().barSpacing), false);
}

/**
 * Latest bars (or, looking back, the bar `at.index` of `at.count`), default zoom, price axis fitted to the candles.
 * With `at` the jump isn't animated: the animated scroll stops partway when the chart is resized meanwhile (observed).
 */
export function resetView(chart: IChartApi, series: ISeriesApi<'Candlestick'>, at?: { index: number; count: number }) {
  series.priceScale().setAutoScale(true);
  const width = chart.timeScale().width(), gutter = labelGutter(width);
  const spacing = Math.max(2, Math.min(14, (width - gutter) / INITIAL_BARS));
  chart.timeScale().applyOptions({ barSpacing: spacing, rightOffset: Math.ceil(gutter / spacing) });
  if (at) showUpTo(chart, series, at.index, at.count);
  else chart.timeScale().scrollToRealTime();
}

export function ChartView({ state, groups, heat, heatStyle, theme, onInspect, onNeedMore, onReady, tpo, candles, signals, levelLabels = 'full', until = null }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const h = useRef<{ chart: IChartApi; series: ISeriesApi<'Candlestick'>; model: RenderModel; heat: HeatLayer; levels: LevelsLayer; tpo: TpoLayer; markers: ISeriesMarkersPluginApi<Time> } | null>(null);
  const shown = useRef<{ symbol: string; tf: string; first: number; times: number[] } | null>(null);
  const segsShown = useRef<{ segments: unknown; groups: unknown }>({ segments: null, groups: null });
  const cb = useRef({ onInspect, onNeedMore });
  cb.current = { onInspect, onNeedMore };
  const [tip, setTip] = useState<{ x: number; y: number; hit: TpoHit } | null>(null);
  const tpoHover = useRef(false);
  const barsRef = useRef(state.bars);
  barsRef.current = state.bars;
  tpoHover.current = !!tpo?.data && !!tpo.settings.hover;

  // Mount once.
  useEffect(() => {
    const el = box.current!;
    const P = readPalette();
    const chart = createChart(el, {
      autoSize: true,
      ...chartColors(P),
      crosshair: { mode: CrosshairMode.Normal, ...chartColors(P).crosshair },
      timeScale: { ...chartColors(P).timeScale, rightOffset: 24, barSpacing: 7, minBarSpacing: 0.5 },
      rightPriceScale: { ...chartColors(P).rightPriceScale, scaleMargins: { top: 0.08, bottom: 0.08 } },
    });
    const series = chart.addSeries(CandlestickSeries, { ...candleColors(P, candles), priceLineColor: P.seal, priceLineWidth: 1, lastValueVisible: true });
    const model = new RenderModel();
    model.palette = P;
    const heatL = new HeatLayer(model), levelsL = new LevelsLayer(model), tpoL = new TpoLayer(model);
    series.attachPrimitive(heatL);
    series.attachPrimitive(tpoL);
    series.attachPrimitive(levelsL);
    const markers = createSeriesMarkers(series, []);
    // Looking back: fit the price axis to the bars shown, not to the covered ones.
    series.applyOptions({ autoscaleInfoProvider: (original: () => AutoscaleInfo | null) => {
      const r = model.until === null ? null : chart.timeScale().getVisibleLogicalRange();
      if (!r) return original();
      const seen = barsRef.current.slice(Math.max(0, Math.floor(r.from)), Math.max(0, Math.min(Math.ceil(r.to), barIndexAt(model.times, model.until!)) + 1));
      if (!seen.length) return original();
      return { priceRange: { minValue: Math.min(...seen.map((b) => b.l)), maxValue: Math.max(...seen.map((b) => b.h)) } };
    } });
    h.current = { chart, series, model, heat: heatL, levels: levelsL, tpo: tpoL, markers };

    const onMove = (p: MouseEventParams<Time>) => {
      const covered = model.until !== null && p.logical !== undefined && p.logical > barIndexAt(model.times, model.until);
      const hit = tpoHover.current && p.point && !covered ? tpoL.hit(p.point.x, p.point.y) : null;
      setTip(hit && p.point ? { x: p.point.x, y: p.point.y, hit } : null);
      if (!p.point || p.logical === undefined || covered) return cb.current.onInspect(null);
      const price = series.coordinateToPrice(p.point.y);
      if (price === null) return cb.current.onInspect(null);
      const iv = intervalAt(model.timeline, logicalToTime(model.times, model.span, p.logical, model.timeline));
      const contributors: HeatRow['contributors'] = [];
      let score = 0;
      for (const idx of iv?.active ?? []) {
        const s = model.segments[idx]!;
        const w = contribution(s.tf, s.developing, s.price, price, model.bandwidth);
        if (w > 0) { score += w; contributors.push({ id: s.id, weight: w }); }
      }
      contributors.sort((a, b) => b.weight - a.weight);
      const intensity = Math.min(1, score / model.reference);
      cb.current.onInspect({ price, score, intensity, zone: zoneOf(intensity), contributors });
    };
    chart.subscribeCrosshairMove(onMove);
    const onRange = (r: { from: number; to: number } | null) => { if (r && r.from < 15) cb.current.onNeedMore(); };
    chart.timeScale().subscribeVisibleLogicalRangeChange(onRange);
    onReady?.({ chart, series, model, container: el });
    if (import.meta.env.DEV) (window as unknown as { __pm?: unknown }).__pm = { chart, series, model };
    return () => {
      onReady?.(null);
      chart.unsubscribeCrosshairMove(onMove);
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(onRange);
      chart.remove();
      h.current = null;
      shown.current = null;
      segsShown.current = { segments: null, groups: null };
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Theme.
  useEffect(() => {
    const c = h.current;
    if (!c) return;
    const P = readPalette();
    c.model.palette = P;
    c.chart.applyOptions(chartColors(P));
    c.series.applyOptions({ priceLineColor: P.seal });
    c.heat.invalidate();
    c.tpo.invalidate();
  }, [theme]);

  // Level label style.
  useEffect(() => { const c = h.current; if (!c) return; c.model.levelLabels = levelLabels; c.levels.invalidate(); }, [levelLabels]);

  // TPO profiles; candles in the member's colors, or hidden (transparent) so the TPO letters read cleanly.
  useEffect(() => { h.current?.tpo.set(tpo?.data ?? null, tpo?.settings ?? DEFAULT_TPO); }, [tpo?.data, tpo?.settings]);
  const hideCandles = !!tpo?.settings.hideCandles;
  useEffect(() => {
    const c = h.current;
    if (!c) return;
    const clear = 'rgba(0, 0, 0, 0)';
    c.series.applyOptions(hideCandles
      ? { upColor: clear, downColor: clear, borderUpColor: clear, borderDownColor: clear, wickUpColor: clear, wickDownColor: clear }
      : candleColors(readPalette(), candles));
  }, [hideCandles, theme, candles]);

  // Data.
  useEffect(() => {
    const c = h.current;
    if (!c) return;
    const { instrument, chartTf, bars } = state;
    const tz = instrument.timezone, tick = instrument.tick;
    const data = bars.map((b) => ({ time: b.t as UTCTimestamp, open: b.o, high: b.h, low: b.l, close: b.c }));
    const prev = shown.current;
    const first = bars[0]?.t ?? 0;
    const sameSeries = prev && prev.symbol === instrument.symbol && prev.tf === chartTf;

    if (!sameSeries) {
      // A new symbol or timeframe: fit the price axis to the new candles. Scrolling or dragging
      // the axis turns auto-scale off, and the library would otherwise keep the old symbol's range.
      c.series.priceScale().setAutoScale(true);
      c.chart.applyOptions({
        localization: { timeFormatter: (t: Time) => formatBarTime(t as number, chartTf, tz), priceFormatter: (p: number) => formatPrice(p, tick) },
        timeScale: { timeVisible: INTRADAY.has(chartTf), secondsVisible: false, tickMarkFormatter: (t: Time, kind: number) => formatTick(t as number, kind, tz) },
      });
      c.series.applyOptions({ priceFormat: { type: 'price', precision: decimalsForTick(tick), minMove: tick } });
      c.series.setData(data);
      resetView(c.chart, c.series);
    } else if (first < prev.first) {
      // More history arrived on the left: keep the view where it was.
      const range = c.chart.timeScale().getVisibleLogicalRange();
      const shift = bars.findIndex((b) => b.t === prev.first);
      c.series.setData(data);
      if (range && shift > 0) c.chart.timeScale().setVisibleLogicalRange({ from: range.from + shift, to: range.to + shift });
    } else {
      // Live increment: update the forming bar and append new ones.
      const lastShown = prev.times[prev.times.length - 1] ?? -Infinity;
      for (const d of data) if ((d.time as number) >= lastShown) c.series.update(d);
    }
    shown.current = { symbol: instrument.symbol, tf: chartTf, first, times: bars.map((b) => b.t) };

    const m = c.model;
    m.times = bars.map((b) => b.t);
    m.span = barSpan(m.times);
    m.until = until;
    m.labelAt = labelTime(bars, m.span, Date.parse(state.generatedAt) / 1000);
    m.tick = tick;
    m.tz = tz;
    m.heat = heat;
    m.heatStyle = heatStyle;
    // A live tick changes only the candles: rebuilding levels and heat every second would be wasted work.
    if (segsShown.current.segments !== state.segments || segsShown.current.groups !== groups) {
      segsShown.current = { segments: state.segments, groups };
      const finest = state.frames[state.frames.length - 1];
      m.setSegments(state.segments.filter((s) => groups.includes(s.key.group)), finest?.atr ?? null, !!sameSeries && !reducedMotion());
    }
    c.heat.invalidate();
    c.levels.invalidate();
  }, [state, groups, heat, heatStyle, until]);

  // Looking back: end the view at that day; back to live returns to the newest bars. After the data effect, so the bars exist.
  const wasUntil = useRef<number | null>(null);
  useEffect(() => {
    const c = h.current;
    if (!c) return;
    c.series.applyOptions({ priceLineVisible: until === null, lastValueVisible: until === null });
    c.chart.timeScale().applyOptions({ shiftVisibleRangeOnNewBar: until === null }); // new live bars must not move a past day
    if (until !== null) showUpTo(c.chart, c.series, barIndexAt(c.model.times, until), c.model.times.length);
    else if (wasUntil.current !== null) resetView(c.chart, c.series, { index: c.model.times.length - 1, count: c.model.times.length });
    wasUntil.current = until;
  }, [until, state.chartTf, state.instrument.symbol]);

  // Buy Calls / Buy Puts, recomputed with the bars and the option volume; set after the data effect so the times exist.
  const sigCalls = !!signals?.calls, sigPuts = !!signals?.puts, sigVolume = signals?.volume ?? null;
  useEffect(() => {
    const c = h.current;
    if (!c) return;
    if ((!sigCalls && !sigPuts) || !sigVolume) return void c.markers.setMarkers([]);
    const bars = state.bars, times = bars.map((b) => b.t), tz = state.instrument.timezone;
    // Each session's own contracts on its own bars; bars of sessions not covered have no volume and never fire.
    const callVol = sessionVolumes(times, tz, sigVolume.sessions, 'call'), putVol = sessionVolumes(times, tz, sigVolume.sessions, 'put');
    const out: SeriesMarker<Time>[] = [];
    for (const s of optionSignals(bars, callVol, putVol)) {
      if ((s.kind === 'calls' ? !sigCalls : !sigPuts) || (until !== null && bars[s.index]!.t > until)) continue;
      out.push({ time: bars[s.index]!.t as UTCTimestamp, position: 'aboveBar', shape: 'arrowDown', color: SIGNAL_COLOR[s.kind], text: s.kind === 'calls' ? 'Buy Calls' : 'Buy Puts' });
    }
    c.markers.setMarkers(out);
  }, [state.bars, sigCalls, sigPuts, sigVolume, until]);

  return (
    <>
      <div ref={box} className="chart-box" />
      {tip && tpo?.data && <TpoTip tip={tip} data={tpo.data} stats={tpo.settings.hoverStats} tz={state.instrument.timezone} flip={tip.x > (box.current?.clientWidth ?? 0) - 300} up={tip.y > (box.current?.clientHeight ?? 0) - 190} />}
      <button
        className="btn chart-reset" title={until === null ? 'Jump to the latest bars and fit the price axis (or double-click the price axis)' : 'Jump to the day you are looking back at and fit the price axis'}
        onClick={() => {
          const c = h.current;
          if (!c) return;
          resetView(c.chart, c.series, until === null ? undefined : { index: barIndexAt(c.model.times, until), count: c.model.times.length });
        }}
      >Reset view</button>
    </>
  );
}

const TIP_TF: Record<string, string> = { '5m': '5m', '30m': '30m', '1H': '1H', '4H': '1H' };

/** TPO hover card: the cell under the pointer, plus the profile's figures when asked. */
function TpoTip({ tip, data, stats, tz, flip, up }: { tip: { x: number; y: number; hit: TpoHit }; data: TpoResponse; stats: boolean; tz: string; flip: boolean; up: boolean }) {
  const { profile: p, price, count, letter } = tip.hit;
  const tick = data.instrument.tick;
  const f = (v: number) => formatPrice(v, tick);
  const rows: Array<[string, string]> = [];
  if (letter !== null) rows.push([`Letter ${tpoLetter(letter)}`, formatBarTime(p.periods[letter]!, TIP_TF[data.block]!, tz)]);
  if (price !== null) rows.push([f(price), `${count} TPO${count === 1 ? '' : 's'}`]);
  if (stats) {
    rows.push(['POC', f(p.poc)], ['Value area', `${f(p.val)} – ${f(p.vah)}`], ['High / low', `${f(p.high)} / ${f(p.low)}`],
      ['Initial balance', `${f(p.ibLow)} – ${f(p.ibHigh)}`], ['TPOs', `${p.tpos} (${p.above} above, ${p.below} below POC)`], ['Span', `${p.periods.length} letters of ${data.block}`]);
  }
  return (
    <div className="tpo-tip" role="tooltip" style={{ ...(flip ? { right: `calc(100% - ${tip.x - 14}px)` } : { left: tip.x + 14 }), ...(up ? { bottom: `calc(100% - ${tip.y - 14}px)` } : { top: tip.y + 14 }) }}>
      <strong>{p.label}{p.complete ? '' : ' · developing'}</strong>
      {rows.map(([k, v]) => <div key={k}><span className="muted">{k}</span> {v}</div>)}
    </div>
  );
}
