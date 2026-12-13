import { isEventType, isQuality, SCHEMA_VERSION } from '@aidash/contracts';
import type { AdapterEvent, EventAdmission, EventType, NormalizedEvent, Quality } from '@aidash/contracts';

export type EnqueueResult =
  | 'queued' | 'deferred' | 'duplicate' | 'semantic_duplicate' | 'inactive' | 'sensitive' | 'too_large' | 'invalid' | 'overloaded';

export type AdmissionOutcome =
  | 'accepted' | 'duplicate' | 'overloaded' | 'invalid' | 'inactive' | 'sensitive' | 'too_large';

const PRIORITY: Readonly<Record<EventType, 'critical' | 'normal' | 'coalescible'>> = {
  'agent.started': 'critical',
  'agent.status': 'critical',
  'agent.idle': 'critical',
  'agent.stopped': 'critical',
  'task.assigned': 'critical',
  'task.started': 'critical',
  'task.updated': 'critical',
  'task.blocked': 'critical',
  'task.completed': 'critical',
  'task.failed': 'critical',
  'prompt.created': 'normal',
  'response.started': 'normal',
  'response.delta': 'coalescible',
  'response.completed': 'normal',
  'tool.started': 'normal',
  'tool.completed': 'normal',
  'tool.failed': 'normal',
  'git.changed': 'normal',
  'review.requested': 'critical',
  'review.passed': 'critical',
  'review.rejected': 'critical',
  'alert.raised': 'critical',
  'metric.usage': 'normal',
  'metric.context': 'coalescible',
  'process.resource': 'coalescible',
  'adapter.health': 'critical',
  'ingestion.gap': 'critical',
};

const MAX_RETRY_PER_SOURCE = 256;
const MAX_RETRY_SOURCES = 32;

interface RetrySource {
  events: Map<string, AdapterEvent>;
  /** Coalescible retry entries by semantic key, so the newest sample replaces the buffered one. */
  coalescibleIds: Map<string, string>;
  gap: AdapterEvent<'ingestion.gap'> | null;
}

function sourceKey(event: AdapterEvent): string {
  return JSON.stringify([event.workSessionId, event.source.integrationId, event.source.connectionId]);
}

function coalescingKey(event: AdapterEvent, source: string): string | null {
  if (PRIORITY[event.type] !== 'coalescible') return null;
  const item = event.type === 'response.delta' ? event.payload.messageId
    : event.type === 'process.resource' ? event.payload.pid : undefined;
  return JSON.stringify([source, event.type, event.source.sourceSessionId, event.runtimeSessionId,
    event.agentId, event.projectId, event.worktreeId, event.taskId, item]);
}

export interface EventBusStats {
  enqueued: number;
  delivered: number;
  duplicates: number;
  semanticDuplicates: number;
  lateDiscarded: number;
  overloaded: number;
  sensitive: number;
  tooLarge: number;
  truncated: number;
  invalid: number;
  coalesced: number;
  retried: number;
  gap: number;
}

function initialStats(): EventBusStats {
  return {
    enqueued: 0, delivered: 0, duplicates: 0, semanticDuplicates: 0, lateDiscarded: 0,
    overloaded: 0, sensitive: 0, tooLarge: 0, truncated: 0, invalid: 0,
    coalesced: 0, retried: 0, gap: 0,
  };
}

interface UsageSemantic {
  integrationId: string;
  mode: 'cumulative' | 'delta' | 'snapshot';
  fingerprint: string;
  total: number;
}

function byteLength(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value));
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** Recursively clones a value, shortening every string to `limit` characters. */
function truncateDeep<T>(value: T, limit: number): T {
  if (typeof value === 'string') return (value.length > limit ? value.slice(0, limit) : value) as T;
  if (Array.isArray(value)) return value.map((item) => truncateDeep(item, limit)) as T;
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source)) out[key] = truncateDeep(source[key], limit);
    return out as T;
  }
  return value;
}

function usageTotal(payload: { inputTokens?: number | null; outputTokens?: number | null; cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null; reasoningTokens?: number | null }): number {
  return (payload.inputTokens ?? 0) + (payload.outputTokens ?? 0) + (payload.cacheReadTokens ?? 0) +
    (payload.cacheWriteTokens ?? 0) + (payload.reasoningTokens ?? 0);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isQualityValue(value: unknown): value is Quality {
  return isQuality(value);
}

/** Bounded ingestion queue. The host alone assigns observation time and sequence. */
export class EventBus {
  private queue = new Map<string, NormalizedEvent>();
  private readonly coalescibleIds = new Map<string, string>();
  private readonly retrySources = new Map<string, RetrySource>();
  private readonly retryIds = new Set<string>();
  private readonly seen = new Set<string>();
  private readonly usageSeen = new Map<string, UsageSemantic>();
  private scheduled = false;
  private sequence = 0;
  private gapId = 0;
  private stats = initialStats();

  constructor(
    private readonly acceptEvent: (workSessionId: string, event: AdapterEvent) => boolean,
    private readonly deliver: (event: NormalizedEvent) => void,
    private readonly maxPending = 128,
    private readonly maxSeen = 2048,
    private readonly maxEventBytes = 4096,
    private readonly maxUsageSeen = 2048,
  ) {
    if (!Number.isInteger(maxPending) || maxPending < 1) throw new RangeError('Event queue capacity must be a positive integer');
  }

  /** Overloaded observations are retained for retry; coalescible samples keep only the newest value per key. */
  enqueueBatch(events: readonly AdapterEvent[], admission: EventAdmission = {}): AdmissionOutcome[] {
    return events.map((event) => {
      const result = this.enqueue(event, admission);
      if (result === 'queued' || result === 'deferred') return 'accepted';
      if (result === 'duplicate' || result === 'semantic_duplicate') return 'duplicate';
      // Permanent rejections stay distinct from transient backpressure so
      // callers do not retry events that can never be accepted.
      if (result === 'invalid' || result === 'inactive' || result === 'sensitive' || result === 'too_large') {
        return result;
      }
      return 'overloaded';
    });
  }

  /** Accepts trusted, normalized adapter output. Adapter boundaries must validate raw input. */
  enqueue(event: AdapterEvent, admission: EventAdmission = {}): EnqueueResult {
    if (!this.validate(event)) return this.reject('invalid');
    if (!this.acceptEvent(event.workSessionId, event)) return this.reject('inactive');
    if (event.containsSensitiveContent) return this.reject('sensitive');
    if (this.seen.has(event.eventId) || this.queue.has(event.eventId) || this.retryIds.has(event.eventId)) {
      return this.reject('duplicate');
    }
    if (this.isSemanticDuplicate(event)) return this.reject('semantic_duplicate');

    const fitted = this.fit(event);
    if (!fitted) return this.reject('too_large');
    if (fitted !== event) this.stats.truncated++;

    const source = sourceKey(fitted);
    const key = coalescingKey(fitted, source);
    if (!this.retrySources.has(source) && this.tryAdmit(fitted, key)) return 'queued';
    // A startup backfill burst waits in the bounded retry buffer for queue space
    // instead of counting as a live overload. A genuine flood still reports overload.
    const retained = this.defer(source, fitted);
    return retained && admission.backfill ? 'deferred' : this.reject('overloaded');
  }

  private tryAdmit(event: AdapterEvent, key: string | null = null): boolean {
    const replace = key === null ? undefined : this.coalescibleIds.get(key);
    const limit = PRIORITY[event.type] === 'critical' ? this.maxPending : Math.max(1, Math.floor(this.maxPending * 0.75));
    if (replace === undefined && this.queue.size >= limit) return false;
    if (replace !== undefined) {
      this.queue.delete(replace);
      this.stats.coalesced++;
    }
    this.remember(this.seen, event.eventId, this.maxSeen);
    this.rememberUsage(event);
    const normalized: NormalizedEvent = { ...event, observedTimestamp: new Date().toISOString(), hostSequence: ++this.sequence };
    this.queue.set(event.eventId, normalized);
    if (key !== null) this.coalescibleIds.set(key, event.eventId);
    this.stats.enqueued++;
    this.scheduleFlush();
    return true;
  }

  /** Returns true when the event was retained in the bounded retry buffer. */
  private defer(source: string, event: AdapterEvent): boolean {
    // Production sources are fixed connections. Drain synchronously if additional sources
    // ever exhaust the global bound, so each connection still gets its own gap marker.
    while (!this.retrySources.has(source) && this.retrySources.size >= MAX_RETRY_SOURCES) this.flush();
    let retry = this.retrySources.get(source);
    if (!retry) {
      retry = { events: new Map(), coalescibleIds: new Map(), gap: null };
      this.retrySources.set(source, retry);
    }
    if (retry.gap) return false;
    const key = coalescingKey(event, source);
    if (key !== null) {
      const previous = retry.coalescibleIds.get(key);
      if (previous !== undefined) {
        // Retain the newest value per key instead of dropping it behind an older buffered sample.
        retry.events.delete(previous);
        this.retryIds.delete(previous);
        retry.coalescibleIds.delete(key);
        this.stats.coalesced++;
      }
    }
    if (retry.events.size < MAX_RETRY_PER_SOURCE) {
      retry.events.set(event.eventId, event);
      this.retryIds.add(event.eventId);
      if (key !== null) retry.coalescibleIds.set(key, event.eventId);
      this.scheduleFlush();
      return true;
    }
    retry.gap = {
      type: 'ingestion.gap', payload: { reason: 'retry_capacity' }, eventId: `host:ingestion-gap:${++this.gapId}`,
      workSessionId: event.workSessionId, schemaVersion: SCHEMA_VERSION,
      source: { ...event.source, sourceSessionId: null, method: 'derived' },
      quality: 'exact', severity: 'warning', containsSensitiveContent: false,
    };
    this.scheduleFlush();
    return false;
  }

  private dropRetry(retry: RetrySource, source: string, id: string, event: AdapterEvent): void {
    retry.events.delete(id);
    this.retryIds.delete(id);
    const key = coalescingKey(event, source);
    if (key !== null && retry.coalescibleIds.get(key) === id) retry.coalescibleIds.delete(key);
  }

  private scheduleFlush(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.flush();
    });
  }

  /** Runs synchronously so acceptance, projection, and in-memory retention share an ordering boundary. */
  flush(): void {
    const pending = this.queue;
    this.queue = new Map();
    this.coalescibleIds.clear();
    for (const event of pending.values()) {
      // Session or integration enablement may have changed while queued.
      if (!this.acceptEvent(event.workSessionId, event)) {
        this.stats.lateDiscarded++;
        continue;
      }
      this.deliver(event);
      this.stats.delivered++;
      if (event.type === 'ingestion.gap') this.stats.gap++;
    }
    for (const [source, retry] of this.retrySources) {
      for (const [id, event] of retry.events) {
        if (!this.acceptEvent(event.workSessionId, event)) this.reject('inactive');
        else if (this.seen.has(id)) this.reject('duplicate');
        else if (this.isSemanticDuplicate(event)) this.reject('semantic_duplicate');
        else if (!this.tryAdmit(event)) break;
        else this.stats.retried++;
        this.dropRetry(retry, source, id, event);
      }
      if (retry.events.size > 0) continue;
      if (retry.gap && this.acceptEvent(retry.gap.workSessionId, retry.gap) && !this.tryAdmit(retry.gap)) continue;
      this.retrySources.delete(source);
    }
    const first = this.retrySources.entries().next().value;
    if (first) {
      // Give the next source first access to capacity on the following flush.
      this.retrySources.delete(first[0]);
      this.retrySources.set(...first);
      this.scheduleFlush();
    }
  }

  discardPending(keep: (event: AdapterEvent) => boolean): void {
    for (const [id, event] of this.queue) {
      if (keep(event)) continue;
      this.queue.delete(id);
      const key = coalescingKey(event, sourceKey(event));
      if (key !== null) this.coalescibleIds.delete(key);
      this.stats.lateDiscarded++;
    }
    for (const [source, retry] of this.retrySources) {
      for (const [id, event] of retry.events) {
        if (keep(event)) continue;
        this.dropRetry(retry, source, id, event);
        this.stats.lateDiscarded++;
      }
      if (retry.gap && !keep(retry.gap)) retry.gap = null;
      if (retry.events.size === 0 && !retry.gap) this.retrySources.delete(source);
    }
  }

  /**
   * Forgets duplicate-detection watermarks whose integration is rejected by
   * `keep`. After a disable, the next cumulative observation from that source
   * must be accepted and re-baselined instead of being treated as a duplicate.
   */
  forgetUsage(keep: (integrationId: string) => boolean): void {
    for (const [key, semantic] of [...this.usageSeen]) {
      if (!keep(semantic.integrationId)) this.usageSeen.delete(key);
    }
  }

  /** Called after closing blocks ingestion and before a new session can start. */
  purge(): void {
    this.queue.clear();
    this.coalescibleIds.clear();
    this.retrySources.clear();
    this.retryIds.clear();
    this.seen.clear();
    this.usageSeen.clear();
    this.stats = initialStats();
  }

  statsSnapshot(): Readonly<EventBusStats & { accepted: number; duplicate: number }> {
    return { ...this.stats, accepted: this.stats.enqueued, duplicate: this.stats.duplicates + this.stats.semanticDuplicates };
  }

  overloadCount(): number {
    return this.stats.overloaded;
  }

  pending(): number {
    return this.queue.size;
  }

  private reject(result: EnqueueResult): EnqueueResult {
    switch (result) {
      case 'duplicate': this.stats.duplicates++; break;
      case 'semantic_duplicate': this.stats.semanticDuplicates++; break;
      case 'inactive': this.stats.lateDiscarded++; break;
      case 'overloaded': this.stats.overloaded++; break;
      case 'sensitive': this.stats.sensitive++; break;
      case 'too_large': this.stats.tooLarge++; break;
      case 'invalid': this.stats.invalid++; break;
      default: break;
    }
    return result;
  }

  private validate(event: AdapterEvent): boolean {
    if (!isRecord(event)) return false;
    if (typeof event.eventId !== 'string' || event.eventId.length === 0 || event.eventId.length > 512) return false;
    if (typeof event.workSessionId !== 'string' || event.workSessionId.length === 0 || event.workSessionId.length > 256) {
      return false;
    }
    if (!isEventType(event.type)) return false;
    if (event.schemaVersion !== SCHEMA_VERSION) return false;
    if (typeof event.containsSensitiveContent !== 'boolean') return false;
    if (!isRecord(event.source) || typeof event.source.integrationId !== 'string' ||
        typeof event.source.connectionId !== 'string') return false;
    if (!isRecord(event.payload)) return false;
    if (!['info', 'warning', 'critical'].includes(event.severity)) return false;
    if (!isQualityValue(event.quality)) return false;
    const sourceTimestamp = event.sourceTimestamp;
    if (sourceTimestamp !== undefined &&
        (typeof sourceTimestamp !== 'string' || !Number.isFinite(Date.parse(sourceTimestamp)))) return false;
    return true;
  }

  /** Same semantic usage step arriving from overlapping source paths is counted once. */
  private isSemanticDuplicate(event: AdapterEvent): boolean {
    const semantic = this.usageSemantic(event);
    if (!semantic) return false;
    const previous = this.usageSeen.get(semantic.key);
    if (!previous) return false;
    if (semantic.value.mode === 'cumulative') return semantic.value.total <= previous.total;
    return previous.fingerprint === semantic.value.fingerprint;
  }

  private usageSemantic(event: AdapterEvent): { key: string; value: UsageSemantic } | null {
    if (event.type !== 'metric.usage') return null;
    const payload = event.payload;
    const turn = payload.usageKey ?? event.correlationId;
    if (!turn) return null;
    const key = [
      event.source.integrationId, event.source.connectionId,
      event.agentId ?? event.runtimeSessionId ?? 'root', turn, payload.counterEpoch ?? '0',
    ].join(':');
    return {
      key,
      value: {
        integrationId: event.source.integrationId,
        mode: payload.usageMode,
        fingerprint: [payload.inputTokens, payload.outputTokens, payload.cacheReadTokens,
          payload.cacheWriteTokens, payload.reasoningTokens, payload.usageMode].join('|'),
        total: usageTotal(payload),
      },
    };
  }

  private rememberUsage(event: AdapterEvent): void {
    const semantic = this.usageSemantic(event);
    if (!semantic) return;
    this.usageSeen.delete(semantic.key);
    this.usageSeen.set(semantic.key, semantic.value);
    this.trim(this.usageSeen, this.maxUsageSeen);
  }

  private remember<T>(set: Set<T>, value: T, max: number): void {
    set.add(value);
    while (set.size > max) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  }

  private trim<K, V>(map: Map<K, V>, max: number): void {
    while (map.size > max) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  /** Truncates oversized payloads instead of silently dropping a lifecycle observation. */
  private fit(event: AdapterEvent): AdapterEvent | null {
    if (byteLength(event) <= this.maxEventBytes) return event;
    // Keep a complete milestone replacement atomic. Check its byte budget separately
    // from the envelope so ordinary events retain the existing size limit.
    if ((event.type === 'task.started' || event.type === 'task.updated' || event.type === 'task.completed')
      && event.payload.milestones !== undefined) {
      const { milestones, ...payload } = event.payload;
      const bounded = Array.isArray(milestones) && milestones.length <= 50
        && milestones.every((item) => typeof item?.label === 'string' && item.label.length <= 200);
      if (bounded && byteLength(milestones) <= 36 * 1024
        && byteLength({ ...event, payload }) <= this.maxEventBytes) return event;
      return null;
    }
    for (const limit of [512, 128, 32, 8]) {
      const candidate = { ...event, payload: truncateDeep(event.payload, limit), provenance: truncateDeep(event.provenance, limit) };
      const provenance = {
        ...(candidate.provenance ?? { quality: candidate.quality, method: 'derived' as const }),
        note: 'payload truncated to host size cap',
      };
      const marked = { ...candidate, provenance } as unknown as AdapterEvent;
      if (byteLength(marked) <= this.maxEventBytes) return marked;
    }
    return null;
  }
}
