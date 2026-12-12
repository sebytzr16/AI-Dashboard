/**
 * One JSON summary per load run. All values are measurements or explicit nulls:
 * the harness never substitutes 0 for a metric it did not observe.
 */

export interface Percentiles {
  p50: number | null;
  p95: number | null;
  p99: number | null;
}

export interface EventLoopLag extends Percentiles {
  max: number | null;
}

export interface HostLoadMetrics {
  /** Percent of total machine capacity used by the host process. */
  cpuPercent: number;
  cpuCores: number;
  rssBytes: number;
  peakRssBytes: number;
  eventLoopLagMs: EventLoopLag;
}

export interface LoadSummaryInput {
  agents: number;
  seconds: number;
  ratePerAgent: number;
  generatedEvents: number;
  /** Null when no client was attached, so the rate stays unmeasured rather than 0. */
  receivedEvents: number | null;
  deliveryDelaysMs: readonly number[];
  host: HostLoadMetrics | null;
  gapCount: number | null;
  generatorErrors: number;
  /** Records the generator skipped (rate lag or write backpressure). */
  generatorDropped: number;
  measuredSeconds?: number;
}

export interface LoadSummary {
  schemaVersion: 1;
  agents: number;
  seconds: number;
  ratePerAgent: number;
  measuredSeconds: number | null;
  generatedEvents: number;
  receivedEvents: number | null;
  /** Host events delivered to the WebSocket client per measured second. */
  eventsPerSecond: number | null;
  generatedEventsPerSecond: number | null;
  gapCount: number | null;
  generatorErrors: number;
  generatorDropped: number;
  deliveryDelayMs: Percentiles;
  host: HostLoadMetrics | null;
}

export function summarize(input: LoadSummaryInput): LoadSummary {
  const measuredSeconds = input.measuredSeconds ?? input.seconds;
  const divisor = measuredSeconds > 0 ? measuredSeconds : 0;
  const delivery = input.receivedEvents;
  return {
    schemaVersion: 1,
    agents: input.agents,
    seconds: input.seconds,
    ratePerAgent: input.ratePerAgent,
    measuredSeconds: round2(measuredSeconds),
    generatedEvents: input.generatedEvents,
    receivedEvents: delivery,
    eventsPerSecond: delivery === null || divisor === 0 ? null : round2(delivery / divisor),
    generatedEventsPerSecond: divisor === 0 ? null : round2(input.generatedEvents / divisor),
    gapCount: input.gapCount,
    generatorErrors: input.generatorErrors,
    generatorDropped: input.generatorDropped,
    deliveryDelayMs: {
      p50: percentile(input.deliveryDelaysMs, 50),
      p95: percentile(input.deliveryDelaysMs, 95),
      p99: percentile(input.deliveryDelaysMs, 99),
    },
    host: input.host,
  };
}

export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  if (sorted.length === 1) return round2(Math.max(0, sorted[0]!));
  const rank = ((sorted.length - 1) * Math.min(100, Math.max(0, p))) / 100;
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  const lowValue = sorted[low]!;
  const highValue = sorted[high]!;
  return round2(Math.max(0, lowValue + (highValue - lowValue) * (rank - low)));
}

/** Rounds a measured value; a non-finite measurement stays unknown (null), never 0. */
export function round2(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  return Math.round(value * 100) / 100;
}
