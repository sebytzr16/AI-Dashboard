import { SCHEMA_VERSION } from '@aidash/contracts';
import type { AdapterHealthPayload, HealthResponse, Id } from '@aidash/contracts';
import type { EventBus } from '../events/EventBus.js';

const MAX_ADAPTERS = 64;
const MAX_REASON_CHARS = 200;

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
  private degradedSince: string | null = null;
  private lastIngestionOverloadAt: string | null = null;

  constructor(private readonly version = '1.0.0') {}

  noteIngestionOverload(): void {
    this.lastIngestionOverloadAt = new Date().toISOString();
  }

  resetIngestion(): void {
    this.lastIngestionOverloadAt = null;
  }

  ingestion(bus: EventBus) {
    return { ...bus.statsSnapshot(), lastOverloadAt: this.lastIngestionOverloadAt };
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
    return { status: degraded ? 'degraded' : 'ok', version: this.version, schemaVersion: SCHEMA_VERSION };
  }

  count(): number {
    return this.adapterHealthMap.size;
  }
}
