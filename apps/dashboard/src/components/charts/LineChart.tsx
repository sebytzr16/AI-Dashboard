import { useEffect, useRef } from 'react';
import uPlot from 'uplot';
import { windowRate } from '../../store/metrics';
import type { MetricPoint } from '../../store/metrics';
import { CHART_COLORS, CHART_FILLS } from './palette';
import type { ChartTone } from './palette';
import { formatCompact } from '../ui/format';

export interface ChartPoint {
  /** Epoch milliseconds. */
  t: number;
  /** Null leaves a gap in the line. */
  v: number | null;
}

export interface LineChartProps {
  points: readonly ChartPoint[];
  label: string;
  height?: number;
  tone?: ChartTone;
  unit?: string;
  /** Grow with the host element instead of the fixed `height` (compact overview panels). */
  fill?: boolean;
  /**
   * Accessible-summary mode. Defaults to the newest value; `window-rate` reports the
   * trailing-window mean and is only correct for per-second rate charts.
   */
  summary?: 'window-rate';
}

/** Window (seconds) shown when a series holds a single sample. */
const SINGLE_SAMPLE_WINDOW_S = 60;

/**
 * uPlot widens a zero-width time span itself (by `round(86400 / ms)` seconds) before the `x`
 * scale `range` callback runs, so one sample ended up on a ~1000-day axis with midnight labels.
 * Pad that case with a null sample one minute earlier: the span becomes real, the line stays
 * empty, and the sample lands on the right edge of a last-60-seconds window.
 */
export function toAligned(points: readonly ChartPoint[]): [number[], (number | null)[]] {
  const xs: number[] = [];
  const ys: (number | null)[] = [];
  for (const point of points) {
    if (!Number.isFinite(point.t)) continue;
    xs.push(point.t / 1000);
    ys.push(typeof point.v === 'number' && Number.isFinite(point.v) ? point.v : null);
  }
  const only = xs[0];
  if (xs.length === 1 && only !== undefined) {
    xs.unshift(only - SINGLE_SAMPLE_WINDOW_S);
    ys.unshift(null);
  }
  return [xs, ys];
}

/**
 * x scale range for uPlot. One sample is padded by `toAligned` to a real minute; a still-degenerate
 * span (or no data) falls back to the minute before "now" instead of uPlot's default one-day span.
 */
export function timeRange(_u: unknown, min: number, max: number): [number, number] {
  const end = Number.isFinite(max) && max > 0 ? max : Date.now() / 1000;
  return max - min < 1 || !(max > 0) ? [end - SINGLE_SAMPLE_WINDOW_S, end] : [min, max];
}

/** One line per tick; HH:MM:SS when the ticks are not on whole minutes. */
export function formatTimeLabels(splits: readonly number[]): string[] {
  const withSeconds = splits.some((s) => Math.round(s) % 60 !== 0);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return splits.map((s) => {
    const d = new Date(s * 1000);
    const hm = `${d.getHours()}:${pad(d.getMinutes())}`;
    return withSeconds ? `${hm}:${pad(d.getSeconds())}` : hm;
  });
}

/**
 * uPlot canvas chart for larger time series. Repaints at most once per second,
 * pauses while the document is hidden and resizes through ResizeObserver.
 */
export function LineChart({ points, label, height = 120, tone = 'cyan', unit, fill = false, summary }: LineChartProps) {
  const host = useRef<HTMLDivElement>(null);
  const chartRef = useRef<uPlot | null>(null);
  const latest = useRef<readonly ChartPoint[]>(points);

  useEffect(() => {
    latest.current = points;
  }, [points]);

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const width = Math.max(120, Math.floor(element.clientWidth || 320));
    const heightFor = (): number => (fill
      ? Math.max(60, Math.floor(element.clientHeight || height))
      : height);
    const styles = window.getComputedStyle(element);
    const token = styles.getPropertyValue(`--${tone}`).trim();
    const color = token || CHART_COLORS[tone];
    const options = {
      width,
      height: heightFor(),
      padding: [8, 18, 0, 0] as [number, number, number, number],
      legend: { show: false },
      cursor: { show: false },
      // Token counts and rates are never negative: anchor y at 0 so small changes look small.
      scales: {
        // One sample is padded by `toAligned` to a real minute; a still-degenerate span (or no
        // data) falls back to the minute before "now" instead of uPlot's default one-day span.
        x: { time: true, range: timeRange },
        y: { range: (_u: unknown, _min: number, max: number): [number, number] => [0, max > 0 ? max * 1.1 : 1] } },
      axes: [
        {
          stroke: '#8b9bb4',
          font: '10px system-ui, sans-serif',
          size: 24,
          gap: 3,
          // At least ~90 px between time labels, so 1 s ticks never pile up.
          space: 90,
          // One line per tick; uPlot's default adds a second date row that the band clips.
          values: (_u: unknown, splits: number[]) => formatTimeLabels(splits),
          grid: { stroke: 'rgba(175, 189, 210, .10)', width: 1 },
          ticks: { stroke: 'rgba(175, 189, 210, .18)', width: 1, size: 4 },
        },
        {
          stroke: '#8b9bb4',
          font: '10px system-ui, sans-serif',
          size: 38,
          // Compact labels (10K, 1.2M) so six-digit values are never clipped.
          values: (_u: unknown, splits: number[]) => splits.map((s) => formatCompact(s) ?? ''),
          grid: { stroke: 'rgba(175, 189, 210, .10)', width: 1 },
          ticks: { show: false },
        },
      ],
      series: [{}, { stroke: color, width: 2, spanGaps: false, fill: CHART_FILLS[tone] }],
    };
    const chart = new uPlot(options, toAligned(latest.current), element);
    chartRef.current = chart;

    const paint = (): void => {
      if (document.hidden) return;
      chartRef.current?.setData(toAligned(latest.current));
    };
    const timer = window.setInterval(paint, 1000);
    const onVisibility = (): void => {
      if (!document.hidden) paint();
    };
    document.addEventListener('visibilitychange', onVisibility);

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      const active = chartRef.current;
      if (!entry || !active) return;
      const nextWidth = Math.floor(entry.contentRect.width);
      if (nextWidth > 40) active.setSize({ width: nextWidth, height: heightFor() });
    });
    observer.observe(element);

    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      observer.disconnect();
      chart.destroy();
      chartRef.current = null;
    };
  }, [fill, height, tone]);

  // A rate chart's legend shows the trailing-minute mean, so its accessible summary
  // must match; every other series (CPU %, RAM bytes, context %, tokens) reports the
  // newest value.
  const measured: MetricPoint[] = points.flatMap((point) => (
    Number.isFinite(point.t) && typeof point.v === 'number' && Number.isFinite(point.v)
      ? [{ t: point.t, v: point.v }]
      : []
  ));
  const lastValue = measured[measured.length - 1]?.v ?? null;
  const current = summary === 'window-rate'
    ? windowRate(measured, measured[measured.length - 1]?.t ?? 0).rate
    : lastValue;
  return (
    <div className="line-chart" role="img" aria-label={label}>
      <div ref={host} className="chart-frame" />
      {points.length === 0 ? (
        <span className="chart-overlay chart-empty">No samples yet</span>
      ) : null}
      <span className="sr-only">
        {`${label}: ${current === null ? 'not available' : String(current)}${unit ? ` ${unit}` : ''}`}
      </span>
    </div>
  );
}
