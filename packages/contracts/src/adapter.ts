import type { EventSource, Id, Timestamp } from './common.js';
import type { RuntimeSession } from './entities.js';
import type { AdapterEvent, AdapterHealthPayload, UsagePayload } from './events.js';

export const CAPABILITY_KEYS = [
  'sessions', 'messageContents', 'messageMetadata', 'tokenTotals', 'streamDeltas', 'contextCapacity',
  'quota', 'costs', 'toolCalls', 'subagents', 'taskRelationships', 'fileChanges', 'worktrees',
  'reviewEvents', 'status', 'processMetrics',
] as const;
export type AdapterCapabilities = Readonly<Record<(typeof CAPABILITY_KEYS)[number], boolean>>;

export interface ConnectionOptions {
  connectionId: Id;
  workSessionId: Id;
  /** Per-source lower bound established when monitoring starts. */
  boundary: { startedAt: Timestamp; sourceCursor: string | null };
  captureContent: boolean;
  /** Host-only; these values never leave via client DTOs. */
  localSource?: string;
  signal: AbortSignal;
}

export interface AdapterDetection {
  detected: boolean;
  sourceVersion: string | null;
  permissionRequired: boolean;
  reason?: string;
}

export interface AdapterBackfill {
  events: readonly AdapterEvent[];
  nextCursor: string | null;
  hasMore: boolean;
}

/** Optional host-admission hint an adapter attaches to the events it emits. */
export interface EventAdmission {
  /**
   * Historic/backfill observation from a startup read. The host waits for queue
   * space instead of rejecting it as an overload; live floods still report overload.
   */
  backfill?: boolean;
}

export interface ConversationMessage {
  id: Id;
  kind: 'prompt' | 'response';
  observedAt: Timestamp;
  text: string | null;
  state: 'complete' | 'partial' | 'redacted' | 'unavailable';
  model?: string;
}

export interface ConversationPage {
  messages: readonly ConversationMessage[];
  nextCursor: string | null;
  availability: 'available' | 'capture_disabled' | 'unsupported' | 'secure_transport_required';
}

/** One passive adapter instance per connection. Cursors are opaque and source-local. */
export interface Adapter {
  readonly id: Id;
  readonly name: string;
  readonly supportedVersions: readonly string[];
  detect(signal: AbortSignal): Promise<AdapterDetection>;
  connect(options: ConnectionOptions): Promise<void>;
  disconnect(): Promise<void>;
  listSessions(): Promise<readonly RuntimeSession[]>;
  backfill(sinceCursor: string | null, limit: number): Promise<AdapterBackfill>;
  /** Returns an unsubscribe callback. All emitted events belong to the captured boundary. */
  subscribe(onEvent: (event: AdapterEvent, admission?: EventAdmission) => void): Promise<() => void>;
  /** Optionally flag the next passive read to reconcile status after a host ingestion gap. */
  requestReconciliation?(source: EventSource, lastCommittedCursor: string | null): void;
  getCapabilities(): AdapterCapabilities;
  getHealth(): AdapterHealthPayload;
  getMessageHistory?(runtimeSessionId: Id, cursor: string | null, limit: number): Promise<ConversationPage>;
  getUsage?(runtimeSessionId: Id): Promise<UsagePayload | null>;
}
