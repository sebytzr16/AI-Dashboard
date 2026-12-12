import { LatencyRecorder, SCHEMA_VERSION } from '@aidash/contracts';
import type { AdapterHealthPayload, HealthResponse, Id, LatencyStats, NormalizedEvent } from '@aidash/contracts';
import type { EventBus } from '../events/EventBus.js';

const MAX_ADAPTERS = 64;
const MAX_REASON_CHARS = 200;
/** Bounded intake marks so a slow peer cannot pin the map; older marks only lose ingest-to-send. */
const MAX_INGEST_MARKS = 4096;

/** Strips likely local paths and credentials so diagnostics never carry source-sensitive text. */
function redactReason(reason: string | undefined): string | undefined {
  if (!reason) return undefined;
  return reason
    .replace(/[A-Za-z]:\\(?:[^\\\s]+\\)*[^\\\s]*/g, '[redacted path]')
    .replace(/\/(?:home|Users|var|tmp)\/[^\s'"]+/g, '[redacted path]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .slice(0, MAX_REASON_CHARS);
}

/** Records bounded, redacted diagnostics without raw exception messages or source paths. */
export class DiagnosticsService {
  private readonly adapterHealthMap = new Map<Id, AdapterHealthPayload>();
  private readonly latency = new LatencyRecorder(2000);
  /** Host intake clock per hostSequence, so ingest-to-send never depends on adapter timestamps. */
  private readonly ingestAt = new Map<number, number>();
  private readonly startedAtMs = Date.now();
  private readonly startedAt = new Date(this.startedAtMs).toISOString();
  private degradedSince: string | null = null;
  private lastIngestionOverloadAt: string | null = null;

  constructor(private readonly version = '1.0.0') {}

  noteIngestionOverload(): void {
    this.lastIngestionOverloadAt = new Date().toISOString();
  }

  resetIngestion(): void {
    this.lastIngestionOverloadAt = null;
    this.ingestAt.clear();
  }

  ingestion(bus: EventBus) {
    return { ...bus.statsSnapshot(), lastOverloadAt: this.lastIngestionOverloadAt };
  }

  /**
   * Records source availability to host intake for one ingested event. `ingestAtMs`
   * is the host clock captured at intake, not the adapter's observed timestamp: an
   * adapter that stamps the source record (or lags behind a backlog) would otherwise
   * collapse source-to-ingest and absorb the whole delay into ingest-to-send. The
   * source timestamp exists only when the adapter reports it; a missing timestamp
   * stays unmeasured instead of being guessed.
   */
  recordIngest(event: Pick<NormalizedEvent, 'sourceTimestamp' | 'hostSequence'>, ingestAtMs: number): void {
    if (!Number.isFinite(ingestAtMs)) return;
    this.rememberIngest(event.hostSequence, ingestAtMs);
    if (event.sourceTimestamp === undefined) return;
    const source = Date.parse(event.sourceTimestamp);
    if (!Number.isFinite(source)) return;
    this.latency.record('sourceToIngest', ingestAtMs - source);
  }

  /**
   * Records host normalize/queue time when a batch is handed to the transport.
   * The intake mark is consumed after the first send so the same event replayed
   * to another peer cannot count ingest-to-send twice.
   */
  recordSend(sentAt: number, events: readonly Pick<NormalizedEvent, 'hostSequence'>[]): void {
    for (const event of events) {
      const ingest = this.ingestAt.get(event.hostSequence);
      // An event the host never recorded at intake is unmeasured, never zero.
      if (ingest === undefined) continue;
      this.ingestAt.delete(event.hostSequence);
      this.latency.record('ingestToSend', sentAt - ingest);
    }
  }

  private rememberIngest(hostSequence: number, at: number): void {
    this.ingestAt.delete(hostSequence);
    this.ingestAt.set(hostSequence, at);
    while (this.ingestAt.size > MAX_INGEST_MARKS) {
      const oldest = this.ingestAt.keys().next().value;
      if (oldest === undefined) break;
      this.ingestAt.delete(oldest);
    }
  }

  latencyStats(): LatencyStats {
    return this.latency.stats();
  }

  reportAdapter(adapterId: Id, health: AdapterHealthPayload): void {
    const reason = redactReason(health.reason);
    const bounded: AdapterHealthPayload = {
      status: health.status,
      lastEventAt: health.lastEventAt,
      ...(reason ? { reason } : {}),
      ...(health.retryAt ? { retryAt: health.retryAt } : {}),
    };
    this.adapterHealthMap.delete(adapterId);
    this.adapterHealthMap.set(adapterId, bounded);
    while (this.adapterHealthMap.size > MAX_ADAPTERS) {
      const oldest = this.adapterHealthMap.keys().next().value;
      if (oldest === undefined) break;
      this.adapterHealthMap.delete(oldest);
    }
    if (bounded.status === 'degraded' || bounded.status === 'failed') {
      this.degradedSince ??= new Date().toISOString();
    } else {
      this.degradedSince = null;
    }
  }

  adapterHealth(adapterId: Id): AdapterHealthPayload | null {
    return this.adapterHealthMap.get(adapterId) ?? null;
  }

  adapters(): ReadonlyMap<Id, AdapterHealthPayload> {
    return this.adapterHealthMap;
  }

  health(): HealthResponse {
    const degraded = [...this.adapterHealthMap.values()].some(
      (health) => health.status === 'degraded' || health.status === 'failed',
    );
    const uptimeSeconds = Math.max(0, Math.floor((Date.now() - this.startedAtMs) / 1000));
    return {
      status: degraded ? 'degraded' : 'ok',
      version: this.version,
      schemaVersion: SCHEMA_VERSION,
      startedAt: this.startedAt,
      uptimeSeconds,
    };
  }

  count(): number {
    return this.adapterHealthMap.size;
  }
}
