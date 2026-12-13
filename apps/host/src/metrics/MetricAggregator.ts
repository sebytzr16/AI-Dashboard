import type {
  EventSource, MetricRollup, MetricSample, MetricScope, NormalizedEvent, Quality, Timestamp, UsagePayload,
} from '@aidash/contracts';
import { DEMO_PRICE_CURRENCY, DEMO_PRICE_NOTE, demoPriceFor } from './demoPrices.js';

const DEFAULT_BUCKET_SECONDS = 1800; // last 30 minutes at 1 Hz
const DEFAULT_READ_LIMIT = 120;
const MAX_AGENTS = 256;
/** Sample budget per read, leaving headroom under the projection's 512-sample cap. */
const SAMPLE_BUDGET = 460;
/** Agent and WorkSession series keep both the per-bucket tokens and the aggregate rate. */
const SESSION_KINDS: readonly { metric: string; unit: 'tokens' | 'tokens/s'; note: string }[] = [
  {
    metric: 'totalTokens',
    unit: 'tokens',
    note: 'derived: sum of agent token deltas in one second bucket',
  },
  {
    metric: 'tokensPerSecond',
    unit: 'tokens/s',
    note: 'derived: aggregate tokens per one-second bucket',
  },
];

interface Bucket {
  second: number;
  /** Tokens observed in this bucket; the delta series. */
  tokens: number;
  /** Running total through this bucket; the cumulative series the workflow card reads. */
  cumulative: number;
  source: EventSource;
  quality: Quality;
}

interface UsageTotals {
  model: string | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
}

interface AgentSeries {
  workSessionId: string;
  agentId: string;
  buckets: Bucket[];
  current: Bucket | null;
  /** Monotonic token total across every observed delta for this agent. */
  cumulative: number;
  /** Last seen cumulative counter per usage key, plus the second it was observed. */
  baselines: Map<string, { value: number; second: number }>;
  /**
   * Keys whose next cumulative value is only an opening baseline, recorded by
   * `rebaseline()` so a key that has not reported since stays a baseline when it returns.
   */
  rebaselinedKeys: Set<string>;
  /**
   * Last cumulative total per usage key, kept beyond the baseline cap so a key whose
   * baseline was evicted still advances from its own high-water mark.
   */
  highWater: Map<string, number>;
  /** Cumulative counters per usage key, used only for the estimated demo cost. */
  totals: Map<string, UsageTotals>;
  source: EventSource;
}

function usageTotal(payload: UsagePayload): number {
  return (payload.inputTokens ?? 0) + (payload.outputTokens ?? 0);
}

function isoFromSecond(second: number): Timestamp {
  return new Date(second * 1000).toISOString();
}

function parseMs(timestamp: Timestamp): number | null {
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) ? parsed : null;
}

function qualityRank(quality: Quality): number {
  switch (quality) {
    case 'exact': return 0;
    case 'derived': return 1;
    case 'estimated': return 2;
    case 'stale': return 3;
    default: return 4;
  }
}

/**
 * Downsamples usage into 1 Hz per-agent series. Charts query at ~1 Hz, so a second of raw
 * activity becomes one bounded bucket instead of one point per event.
 */
export class MetricAggregator {
  private readonly agents = new Map<string, AgentSeries>();

  constructor(
    private readonly bucketSeconds = DEFAULT_BUCKET_SECONDS,
    private readonly readLimit = DEFAULT_READ_LIMIT,
    private readonly isIntegrationEnabled: (integrationId: string) => boolean = () => true,
  ) {}

  apply(event: NormalizedEvent): void {
    if (event.type !== 'metric.usage') return;
    const agentId = event.agentId ?? event.runtimeSessionId;
    if (!agentId) return;
    const ms = parseMs(event.observedTimestamp);
    if (ms === null) return;
    const second = Math.floor(ms / 1000);
    const payload = event.payload as UsagePayload;
    const series = this.seriesFor(agentId, event.workSessionId, event.source);

    // A resumed/compacted source session restarts its cumulative counter; the epoch keeps
    // the new counter from being compared against the previous session's high-water mark.
    const counterEpoch = payload.counterEpoch ?? '0';
    const usageKey = payload.usageKey ?? `${event.source.integrationId}:${event.source.connectionId}:${payload.model ?? ''}`;
    const baselineKey = `${usageKey}:${counterEpoch}`;
    const total = usageTotal(payload);
    const previous = series.baselines.get(baselineKey)?.value;
    let delta = 0;
    if (payload.usageMode === 'cumulative') {
      if (previous === undefined) {
        // No baseline: a key rebaselined by a disable opens at its current value, a
        // brand-new key counts from the implicit zero baseline so charts are not blank
        // until a second update arrives, and a key whose baseline was evicted by the cap
        // advances only from its own high-water mark instead of replaying the whole total.
        delta = series.rebaselinedKeys.has(baselineKey)
          ? 0
          : Math.max(0, total - (series.highWater.get(baselineKey) ?? 0));
      } else {
        delta = Math.max(0, total - previous);
      }
      // The key has now been seen since the rebaseline, so later observations are deltas.
      series.rebaselinedKeys.delete(baselineKey);
      // Delete then set so an actively reported key moves to the newest position and
      // the cap evicts the least recently used baseline instead of a live one.
      series.baselines.delete(baselineKey);
      series.baselines.set(baselineKey, { value: Math.max(previous ?? 0, total), second });
      this.trackHighWater(series, baselineKey, total, true);
    } else if (payload.usageMode === 'delta') {
      delta = Math.max(0, total);
    } else {
      delta = previous === undefined ? 0 : Math.max(0, total - previous);
      series.baselines.delete(baselineKey);
      series.baselines.set(baselineKey, { value: total, second });
      series.rebaselinedKeys.delete(baselineKey);
      this.trackHighWater(series, baselineKey, total, false);
    }
    if (series.baselines.size > 16) {
      // Prefer a baseline whose key has gone idle beyond the bucket window; a key still
      // reporting keeps its baseline, so its next total is diffed instead of spiking.
      const idleBefore = second - this.bucketSeconds;
      const oldest = series.baselines.keys().next().value;
      let idle: string | undefined;
      for (const [key, baseline] of series.baselines) {
        if (baseline.second <= idleBefore) {
          idle = key;
          break;
        }
      }
      const evicted = idle ?? oldest;
      if (evicted !== undefined) series.baselines.delete(evicted);
    }
    this.trackTotals(series, baselineKey, payload);
    if (delta <= 0) {
      // Idle or unchanged usage still advances the window so stale buckets expire.
      this.prune(series, second);
      return;
    }

    const quality = event.quality;
    if (series.current && series.current.second === second) {
      series.current.tokens += delta;
      series.current.cumulative += delta;
      if (qualityRank(quality) >= qualityRank(series.current.quality)) series.current.quality = quality;
    } else {
      this.closeBucket(series);
      const cumulative = series.cumulative + delta;
      series.current = {
        second, tokens: delta, cumulative, source: event.source, quality,
      };
    }
    series.cumulative += delta;
    this.prune(series, second);
  }

  /** Rollups are produced by the projection; this module owns the bounded 1 Hz series. */
  read(): { rollups: readonly MetricRollup[]; samples: readonly MetricSample[] } {
    const samples: MetricSample[] = [];
    const now = new Date().toISOString();
    const nowSecond = Math.floor(Date.now() / 1000);
    const agents = [...this.agents.values()]
      .filter((series) => this.isIntegrationEnabled(series.source.integrationId));
    const sessionBuckets = new Map<string, Map<number, Bucket>>();
    const sessionCosts = new Map<string, { amount: number; source: EventSource }>();
    // Each agent keeps a fair share of buckets; nothing is trimmed by a global front slice.
    const perAgent = this.agentBucketLimit(agents.length);

    // Per-agent series first so every agent in a group gets a trend, then session rollups.
    for (const series of agents) {
      // Prune against wall-clock time, not the series' own latest bucket: an agent that
      // stopped reporting must lose its expired buckets instead of republishing them.
      this.prune(series, nowSecond);
      // The pending bucket is published now instead of waiting for the next event, so the
      // last second of usage is visible and an idle agent keeps no expired buckets.
      const published = series.current ? [...series.buckets, series.current] : series.buckets;
      const recent = perAgent > 0 ? published.slice(-perAgent) : [];
      for (const bucket of recent) {
        const periodStart = isoFromSecond(bucket.second);
        const periodEnd = isoFromSecond(bucket.second + 1);
        for (const kind of SESSION_KINDS) {
          if (samples.length >= SAMPLE_BUDGET) break;
          const cumulative = kind.metric === 'totalTokens';
          samples.push({
            workSessionId: series.workSessionId,
            agentId: series.agentId,
            metric: kind.metric,
            scope: { kind: 'agent', id: series.agentId },
            source: bucket.source,
            measurement: {
              // The workflow card treats totalTokens as a running total; keep the per-second
              // delta in tokensPerSecond so the change indicator stays meaningful.
              value: cumulative ? bucket.cumulative : bucket.tokens,
              quality: bucket.quality,
              asOf: periodEnd,
              note: cumulative
                ? 'cumulative tokens through this one-second bucket'
                : 'derived: tokens per one-second bucket',
            },
            unit: kind.unit,
            periodStart,
            periodEnd,
            mode: cumulative ? 'cumulative' : 'delta',
          });
        }
      }

      // Fold the newest buckets into the WorkSession series; older ones can never be
      // published because the per-session limit is capped by `readLimit` too.
      const sessionSource = published.length > this.readLimit
        ? published.slice(-this.readLimit)
        : published;
      for (const bucket of sessionSource) {
        const perSession = sessionBuckets.get(series.workSessionId) ?? new Map<number, Bucket>();
        const existing = perSession.get(bucket.second);
        if (existing) {
          existing.tokens += bucket.tokens;
          if (qualityRank(bucket.quality) >= qualityRank(existing.quality)) existing.quality = bucket.quality;
        } else {
          perSession.set(bucket.second, { ...bucket });
        }
        sessionBuckets.set(series.workSessionId, perSession);
      }

      const estimated = this.estimatedCost(series);
      if (estimated !== null && samples.length < SAMPLE_BUDGET) {
        samples.push(this.costSample(series.workSessionId, { kind: 'agent', id: series.agentId }, estimated, series.source, now));
        const entry = sessionCosts.get(series.workSessionId);
        if (entry) entry.amount += estimated;
        else sessionCosts.set(series.workSessionId, { amount: estimated, source: series.source });
      }
    }

    const sessionCount = sessionBuckets.size;
    const remaining = Math.max(0, SAMPLE_BUDGET - samples.length);
    // Keep room for one WorkSession cost sample per session before the trend share.
    const sessionTrendBudget = Math.max(0, remaining - sessionCount);
    // Keep the WorkSession trend at the per-agent bucket resolution. Otherwise one session
    // with a small agent count can publish far more points than each agent's own trend.
    const perSession = perAgent > 0
      ? Math.min(this.sessionBucketLimit(sessionTrendBudget, sessionCount), perAgent)
      : this.sessionBucketLimit(sessionTrendBudget, sessionCount);
    for (const [workSessionId, buckets] of sessionBuckets) {
      if (perSession <= 0) break;
      const source = agents.find((series) => series.workSessionId === workSessionId)?.source;
      if (!source) continue;
      const ordered = [...buckets.values()]
        .sort((left, right) => left.second - right.second)
        .slice(-perSession);
      for (const bucket of ordered) {
        const periodStart = isoFromSecond(bucket.second);
        const periodEnd = isoFromSecond(bucket.second + 1);
        for (const kind of SESSION_KINDS) {
          if (samples.length >= SAMPLE_BUDGET) break;
          samples.push({
            workSessionId,
            metric: kind.metric,
            scope: { kind: 'workSession', id: workSessionId },
            source,
            measurement: {
              value: bucket.tokens,
              quality: bucket.quality,
              asOf: periodEnd,
              note: kind.note,
            },
            unit: kind.unit,
            periodStart,
            periodEnd,
            mode: 'delta',
          });
        }
      }
    }
    for (const [workSessionId, entry] of sessionCosts) {
      if (samples.length >= SAMPLE_BUDGET) break;
      samples.push(this.costSample(
        workSessionId,
        { kind: 'workSession', id: workSessionId },
        Math.round(entry.amount * 1e6) / 1e6,
        entry.source,
        now,
      ));
    }
    return { rollups: [], samples };
  }

  /**
   * Buckets per agent. Two cost samples per agent are reserved (one agent cost and
   * one possible WorkSession cost), so priced agents and per-session totals never
   * push the read over budget and cut the first agents' whole series.
   */
  private agentBucketLimit(agentCount: number): number {
    const count = Math.max(1, agentCount);
    const resourceSamples = count * 2;
    const trendBudget = Math.max(0, SAMPLE_BUDGET - resourceSamples);
    const samplesPerBucket = count * SESSION_KINDS.length;
    let perAgent = Math.floor((trendBudget * 0.55) / samplesPerBucket);
    // A single bucket each may still fit even when the 55 % share rounds down to zero.
    if (perAgent === 0 && trendBudget >= samplesPerBucket) perAgent = 1;
    return Math.min(this.readLimit, perAgent);
  }

  /** Buckets per WorkSession, sharing the budget left after agent samples and costs. */
  private sessionBucketLimit(budget: number, sessionCount: number): number {
    if (sessionCount <= 0) return 0;
    const samplesPerBucket = sessionCount * SESSION_KINDS.length;
    let perSession = Math.floor(budget / samplesPerBucket);
    if (perSession === 0 && budget >= samplesPerBucket) perSession = 1;
    return Math.min(this.readLimit, perSession);
  }

  private costSample(
    workSessionId: string,
    scope: MetricScope,
    amount: number,
    source: EventSource,
    asOf: Timestamp,
  ): MetricSample {
    return {
      workSessionId,
      ...(scope.kind === 'agent' ? { agentId: scope.id } : {}),
      metric: 'cost',
      scope,
      source,
      measurement: { value: amount, quality: 'estimated', asOf, note: DEMO_PRICE_NOTE },
      unit: 'currency',
      currency: DEMO_PRICE_CURRENCY,
      periodStart: asOf,
      periodEnd: asOf,
      mode: 'cumulative',
      assumptions: DEMO_PRICE_NOTE,
    };
  }

  /** Estimated session cost for one agent; null when nothing is priced. */
  private estimatedCost(series: AgentSeries): number | null {
    if (series.source.method !== 'synthetic') return null;
    let amount = 0;
    let priced = 0;
    for (const totals of series.totals.values()) {
      const price = demoPriceFor(totals.model);
      if (!price) continue;
      const input = totals.input + totals.cacheRead + totals.cacheWrite;
      const output = totals.output + totals.reasoning;
      amount += (input * price.inputPerMillion + output * price.outputPerMillion) / 1_000_000;
      priced += 1;
    }
    if (priced === 0) return null;
    return Math.round(amount * 1e6) / 1e6;
  }

  private trackTotals(series: AgentSeries, key: string, payload: UsagePayload): void {
    const previous = series.totals.get(key);
    const model = payload.model ?? previous?.model ?? null;
    const values = {
      input: Math.max(0, payload.inputTokens ?? 0),
      output: Math.max(0, payload.outputTokens ?? 0),
      cacheRead: Math.max(0, payload.cacheReadTokens ?? 0),
      cacheWrite: Math.max(0, payload.cacheWriteTokens ?? 0),
      reasoning: Math.max(0, payload.reasoningTokens ?? 0),
    };
    const next: UsageTotals = payload.usageMode === 'delta' && previous
      ? {
          model,
          input: previous.input + values.input,
          output: previous.output + values.output,
          cacheRead: previous.cacheRead + values.cacheRead,
          cacheWrite: previous.cacheWrite + values.cacheWrite,
          reasoning: previous.reasoning + values.reasoning,
        }
      : { model, ...values };
    // Delete then set so an actively reported key moves to the newest position and the
    // cap evicts the least recently used total instead of a live one.
    series.totals.delete(key);
    series.totals.set(key, next);
    while (series.totals.size > 16) {
      const oldest = series.totals.keys().next().value;
      if (oldest === undefined) break;
      series.totals.delete(oldest);
    }
  }

  /**
   * Last cumulative total per usage key. The cap is wider than the baseline cap (16) and a
   * key only leaves it when it is the least recently reported, so an evicted baseline still
   * has a high-water mark to advance from.
   */
  private trackHighWater(series: AgentSeries, key: string, total: number, monotonic: boolean): void {
    const previous = series.highWater.get(key) ?? 0;
    series.highWater.delete(key);
    series.highWater.set(key, monotonic ? Math.max(previous, total) : total);
    while (series.highWater.size > 64) {
      const oldest = series.highWater.keys().next().value;
      if (oldest === undefined) break;
      series.highWater.delete(oldest);
    }
  }

  purge(workSessionId: string): void {
    for (const [key, series] of this.agents) {
      if (series.workSessionId === workSessionId) this.agents.delete(key);
    }
  }

  /**
   * Drops the cumulative baselines of matching integrations so a re-enabled
   * source's first absolute counter is a fresh opening value, not a delta over
   * activity observed while the integration was disabled.
   */
  rebaseline(matches: (integrationId: string) => boolean): void {
    for (const series of this.agents.values()) {
      if (!matches(series.source.integrationId)) continue;
      // Snapshot the known keys first: each one's next cumulative value is only an opening
      // baseline, while a key seen for the first time afterwards keeps its normal delta.
      series.rebaselinedKeys = new Set(series.baselines.keys());
      series.baselines.clear();
    }
  }

  count(): number {
    let total = 0;
    for (const series of this.agents.values()) {
      total += series.buckets.length + (series.current ? 1 : 0);
    }
    return total;
  }

  private seriesFor(agentId: string, workSessionId: string, source: EventSource): AgentSeries {
    const key = `${workSessionId}:${agentId}`;
    const existing = this.agents.get(key);
    if (existing) {
      existing.source = source;
      return existing;
    }
    if (this.agents.size >= MAX_AGENTS) {
      const oldest = this.agents.keys().next().value;
      if (oldest !== undefined) this.agents.delete(oldest);
    }
    const created: AgentSeries = {
      workSessionId, agentId, buckets: [], current: null, cumulative: 0, baselines: new Map(),
      rebaselinedKeys: new Set(), highWater: new Map(), totals: new Map(), source,
    };
    this.agents.set(key, created);
    return created;
  }

  private closeBucket(series: AgentSeries): void {
    if (!series.current || series.current.tokens <= 0) {
      series.current = null;
      return;
    }
    series.buckets.push(series.current);
    series.current = null;
  }

  private prune(series: AgentSeries, latestSecond: number): void {
    const cutoff = latestSecond - this.bucketSeconds;
    while (series.buckets.length > 0 && (series.buckets[0]?.second ?? latestSecond) < cutoff) {
      series.buckets.shift();
    }
    while (series.buckets.length > this.bucketSeconds) series.buckets.shift();
    if (series.current && series.current.second < cutoff) series.current = null;
  }
}
