/** Pipeline stages measured from source availability to first paint. */
export const LATENCY_STAGES = ['sourceToIngest', 'ingestToSend', 'sendToReceive', 'receiveToPaint'] as const;
export type LatencyStage = (typeof LATENCY_STAGES)[number];

export interface LatencyStageSummary {
  /** Samples that contributed to the percentiles; zero means the stage is unavailable. */
  count: number;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  /** True when the stage mixes two machine clocks and can only be an estimate. */
  estimated: boolean;
}

export type LatencyStats = Record<LatencyStage, LatencyStageSummary>;

/**
 * Same-clock deltas are exact: source/ingest/send share the host clock and
 * receive/paint share the tablet clock. Only transport crosses clocks.
 */
const ESTIMATED: Readonly<Record<LatencyStage, boolean>> = {
  sourceToIngest: false,
  ingestToSend: false,
  sendToReceive: true,
  receiveToPaint: false,
};

/**
 * Nearest-rank percentile over an ascending array. Returns null for an empty
 * input so an unmeasured stage is never reported as zero.
 */
export function percentileFromSorted(sorted: readonly number[], percentile: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.ceil((percentile / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index] ?? null;
}

/**
 * Fixed-capacity per-stage ring. Appending is O(1) and allocation free; the
 * percentiles are only computed when `stats()` is read.
 */
export class LatencyRecorder {
  private readonly rings: Record<LatencyStage, Float64Array>;
  private readonly heads: Record<LatencyStage, number>;
  private readonly counts: Record<LatencyStage, number>;

  constructor(private readonly capacity = 2000) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new RangeError('Latency capacity must be a positive integer');
    }
    this.rings = Object.fromEntries(
      LATENCY_STAGES.map((stage) => [stage, new Float64Array(capacity)]),
    ) as Record<LatencyStage, Float64Array>;
    this.heads = Object.fromEntries(LATENCY_STAGES.map((stage) => [stage, 0])) as Record<LatencyStage, number>;
    this.counts = Object.fromEntries(LATENCY_STAGES.map((stage) => [stage, 0])) as Record<LatencyStage, number>;
  }

  /** Ignores non-finite and negative values, which cannot be a real latency. */
  record(stage: LatencyStage, valueMs: number): void {
    if (!Number.isFinite(valueMs) || valueMs < 0) return;
    const ring = this.rings[stage];
    ring[this.heads[stage]] = valueMs;
    this.heads[stage] = (this.heads[stage] + 1) % ring.length;
    if (this.counts[stage] < ring.length) this.counts[stage] += 1;
  }

  count(stage: LatencyStage): number {
    return this.counts[stage];
  }

  stats(): LatencyStats {
    const result = {} as LatencyStats;
    for (const stage of LATENCY_STAGES) {
      const count = this.counts[stage];
      const sorted = Array.from(this.rings[stage].subarray(0, count)).sort((left, right) => left - right);
      result[stage] = {
        count,
        p50: percentileFromSorted(sorted, 50),
        p95: percentileFromSorted(sorted, 95),
        p99: percentileFromSorted(sorted, 99),
        estimated: ESTIMATED[stage],
      };
    }
    return result;
  }

  clear(): void {
    for (const stage of LATENCY_STAGES) {
      this.rings[stage].fill(0);
      this.heads[stage] = 0;
      this.counts[stage] = 0;
    }
  }
}
