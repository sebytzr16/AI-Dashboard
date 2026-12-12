import type { Id, MetricSample, MetricScope } from '@aidash/contracts';

/** One plotted metric observation. `t` is epoch milliseconds, `v` a finite value. */
export interface MetricPoint {
  t: number;
  v: number;
}

/**
 * Metric names produced by the host rollups. The host emits `MetricSample.metric`
 * strings; these are the names the dashboard renders. Unknown names are ignored
 * by the built-in charts and remain available in `state.samples`.
 */
export const METRIC_NAMES = {
  totalTokens: 'totalTokens',
  inputTokens: 'inputTokens',
  outputTokens: 'outputTokens',
  tokensPerSecond: 'tokensPerSecond',
  contextUsedTokens: 'contextUsedTokens',
  contextMaxTokens: 'contextMaxTokens',
  cost: 'cost',
  activeAgents: 'activeAgents',
  requests: 'requests',
  errors: 'errors',
} as const;

export type MetricName = (typeof METRIC_NAMES)[keyof typeof METRIC_NAMES] | (string & {});

/** Every chart plots only the newest minute of samples. */
export const CHART_WINDOW_MS = 60 * 1000;

export function scopeKey(scope: MetricScope): string {
  return `${scope.kind}:${scope.id}`;
}

/** Series key used by the store. Components can build it from `kind`/`id` without a scope object. */
export function seriesKey(kind: MetricScope['kind'], id: Id, metric: string): string {
  return `${metric}|${kind}:${id}`;
}

export function metricKey(sample: MetricSample): string {
  return seriesKey(sample.scope.kind, sample.scope.id, sample.metric);
}

function sampleTime(sample: MetricSample): number {
  const parsed = Date.parse(sample.periodEnd);
  return Number.isFinite(parsed) ? parsed : Date.parse(sample.periodStart);
}

/**
 * Sort oldest-first, drop points older than CHART_WINDOW_MS relative to the newest
 * point (never relative to the wall clock, so a paused session keeps its chart) and
 * cap the count.
 */
function sortAndTrim(points: MetricPoint[], limit: number): MetricPoint[] {
  points.sort((a, b) => a.t - b.t);
  const newest = points[points.length - 1];
  const inWindow = newest === undefined
    ? points
    : points.filter((point) => point.t >= newest.t - CHART_WINDOW_MS);
  return inWindow.length > limit ? inWindow.slice(-limit) : inWindow;
}

/** Samples with unavailable values are skipped so charts show a real gap, never a zero. */
export function pointsFromSamples(samples: readonly MetricSample[], limit: number): MetricPoint[] {
  const byTime = new Map<number, number>();
  for (const sample of samples) {
    const value = sample.measurement.value;
    if (value === null || !Number.isFinite(value)) continue;
    const time = sampleTime(sample);
    if (!Number.isFinite(time)) continue;
    byTime.set(time, value);
  }
  return sortAndTrim([...byTime].map(([t, v]) => ({ t, v })), limit);
}

/** Append-only merge that keeps the previous array identity when no new point lands. */
export function appendPoints(
  previous: readonly MetricPoint[] | undefined,
  samples: readonly MetricSample[],
  limit: number,
): readonly MetricPoint[] {
  const incoming = pointsFromSamples(samples, limit);
  if (!incoming.length) return previous ?? [];
  const byTime = new Map<number, number>();
  for (const point of previous ?? []) byTime.set(point.t, point.v);
  for (const point of incoming) byTime.set(point.t, point.v);
  return sortAndTrim([...byTime].map(([t, v]) => ({ t, v })), limit);
}

/** Rebuild the whole series index from a snapshot. Used when a snapshot replaces client state. */
export function buildSeries(
  samples: readonly MetricSample[],
  limit: number,
): Record<string, MetricPoint[]> {
  const grouped = new Map<string, MetricSample[]>();
  for (const sample of samples) {
    const key = metricKey(sample);
    const bucket = grouped.get(key);
    if (bucket) bucket.push(sample);
    else grouped.set(key, [sample]);
  }
  const series: Record<string, MetricPoint[]> = {};
  for (const [key, bucket] of grouped) series[key] = pointsFromSamples(bucket, limit);
  return series;
}

/**
 * Mean tokens per second over the span the points actually cover within the chart
 * window ending at `endMs`, from points that each hold the tokens seen in one second.
 * The delta compares the newer half of the window with the older half; null when the
 * older half saw nothing.
 */
export function windowRate(points: readonly MetricPoint[], endMs: number): { rate: number | null; deltaPercent: number | null; peak: number | null } {
  if (points.length === 0 || endMs <= 0) return { rate: null, deltaPercent: null, peak: null };
  const half = endMs - CHART_WINDOW_MS / 2;
  let older = 0;
  let newer = 0;
  let peak: number | null = null;
  let firstTime: number | null = null;
  const start = endMs - CHART_WINDOW_MS;
  for (const point of points) {
    if (point.t <= start || point.t > endMs) continue;
    // Only the covered span counts: a series shorter than the window must not be
    // divided by a full 60 s, or a fresh series under-reports its rate.
    firstTime = firstTime === null ? point.t : Math.min(firstTime, point.t);
    peak = peak === null ? point.v : Math.max(peak, point.v);
    if (point.t > half) newer += point.v;
    else older += point.v;
  }
  const seconds = Math.max(1, Math.min(CHART_WINDOW_MS / 1000, (endMs - Math.max(start, firstTime ?? endMs)) / 1000));
  const rate = (older + newer) / seconds;
  const deltaPercent = older > 0 ? ((newer - older) / older) * 100 : null;
  return { rate, deltaPercent, peak };
}

export interface WorkSessionRate {
  /** Trailing-minute mean tokens/s, or the rollup value when the series is empty. */
  value: number | null;
  /** True when `value` came from the trailing-minute mean of the series. */
  windowed: boolean;
  /** Busiest single one-second bucket in the window; null with no samples. */
  peak: number | null;
  /** Change of the newer half over the older half of the window, in percent. */
  deltaPercent: number | null;
}

/**
 * The one WorkSession tokens/s figure the Overview, Performance and Workflow tiles
 * show. It is the mean over the trailing minute ending at the newest sample, and the
 * host rollup only fills in when the throughput series has no samples. `peak` stays
 * the busiest one-second bucket so "Busiest second" is unaffected.
 */
export function workSessionRate(
  points: readonly MetricPoint[],
  rollupValue: number | null = null,
): WorkSessionRate {
  const summary = windowRate(points, points[points.length - 1]?.t ?? 0);
  return {
    value: summary.rate ?? rollupValue,
    windowed: summary.rate !== null,
    peak: summary.peak,
    deltaPercent: summary.deltaPercent,
  };
}
