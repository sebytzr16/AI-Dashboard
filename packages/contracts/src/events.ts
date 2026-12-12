import type {
  AgentStatus, EventSource, Id, Provenance, Quality, SCHEMA_VERSION, Scope, Severity, Timestamp,
} from './common.js';

export interface UsagePayload {
  usageMode: 'cumulative' | 'delta' | 'snapshot';
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  /** Stable semantic identity shared by overlapping source paths when known. */
  usageKey?: string;
  counterEpoch?: string;
  attribution?: 'self' | 'includes_descendants' | 'unknown';
  model?: string;
  provider?: string;
  billing?: 'api' | 'subscription' | 'unknown';
}

export interface ContextPayload {
  usedTokens: number | null;
  maxTokens: number | null;
}

export interface AgentPayload {
  status: AgentStatus;
  statusProvenance: Provenance;
  name?: string;
  role?: string;
  model?: string;
  provider?: string;
  activity?: string;
}

export interface TaskPayload {
  title?: string;
  stage?: string;
  /** Full replacement list. Labels are content-bearing tool input and must be masked in privacy mode. */
  milestones?: readonly { label: string; completedAt?: Timestamp }[];
  ownerAgentId?: Id;
  dependsOnTaskIds?: readonly Id[];
  waitingForAgentId?: Id;
  relationshipProvenance?: Provenance;
  reason?: string;
}

export interface ReviewPayload {
  reviewerAgentId?: Id;
  escalationAgentId?: Id;
  stage?: string;
  summary?: string;
  provenance: Provenance;
}

export interface MessageMetadataPayload {
  messageId: Id;
  model?: string;
  chunkCount?: number;
  durationMs?: number;
  redacted?: boolean;
}

export interface ToolPayload {
  tool: string;
  invocationId?: Id;
  durationMs?: number;
  summary?: string;
  /** Why a failed call did not succeed; absent when the call completed or the source does not say. */
  outcome?: 'error' | 'denied' | 'interrupted' | 'cancelled';
}

export interface GitPayload {
  branch: string | null;
  dirty: boolean | null;
  changedFiles: number | null;
  insertions: number | null;
  deletions: number | null;
  attribution?: Provenance;
}

export interface AlertPayload {
  alertId: Id;
  ruleId: Id;
  title: string;
  summary?: string;
}

export interface AdapterHealthPayload {
  status: 'disconnected' | 'connecting' | 'healthy' | 'degraded' | 'failed';
  lastEventAt: Timestamp | null;
  reason?: string;
  retryAt?: Timestamp;
}

export interface ProcessResourcePayload {
  pid?: number;
  cpuPercent: number | null;
  ramBytes: number | null;
  gpuPercent: number | null;
  vramBytes: number | null;
}

export interface EventPayloads {
  'agent.started': AgentPayload;
  'agent.status': AgentPayload;
  'agent.idle': AgentPayload;
  'agent.stopped': AgentPayload;
  'task.assigned': TaskPayload;
  'task.started': TaskPayload;
  'task.updated': TaskPayload;
  'task.blocked': TaskPayload;
  'task.completed': TaskPayload;
  'task.failed': TaskPayload;
  'prompt.created': MessageMetadataPayload;
  'response.started': MessageMetadataPayload;
  'response.delta': MessageMetadataPayload;
  'response.completed': MessageMetadataPayload;
  'tool.started': ToolPayload;
  'tool.completed': ToolPayload;
  'tool.failed': ToolPayload;
  'git.changed': GitPayload;
  'review.requested': ReviewPayload;
  'review.passed': ReviewPayload;
  'review.rejected': ReviewPayload;
  'alert.raised': AlertPayload;
  'metric.usage': UsagePayload;
  'metric.context': ContextPayload;
  'process.resource': ProcessResourcePayload;
  'adapter.health': AdapterHealthPayload;
  'ingestion.gap': { reason: 'retry_capacity' };
}

export type EventType = keyof EventPayloads;
export const EVENT_TYPES = [
  'agent.started', 'agent.status', 'agent.idle', 'agent.stopped',
  'task.assigned', 'task.started', 'task.updated', 'task.blocked', 'task.completed', 'task.failed',
  'prompt.created', 'response.started', 'response.delta', 'response.completed',
  'tool.started', 'tool.completed', 'tool.failed', 'git.changed',
  'review.requested', 'review.passed', 'review.rejected', 'alert.raised',
  'metric.usage', 'metric.context', 'process.resource', 'adapter.health', 'ingestion.gap',
] as const satisfies readonly EventType[];

export const EVENT_FEED_CLASS: Readonly<Record<EventType, 'render' | 'ignore'>> = {
  'agent.started': 'render',
  'agent.status': 'render',
  'agent.idle': 'render',
  'agent.stopped': 'render',
  'task.assigned': 'render',
  'task.started': 'render',
  'task.updated': 'render',
  'task.blocked': 'render',
  'task.completed': 'render',
  'task.failed': 'render',
  'prompt.created': 'render',
  'response.started': 'render',
  'response.delta': 'ignore',
  'response.completed': 'render',
  'tool.started': 'render',
  'tool.completed': 'render',
  'tool.failed': 'render',
  'git.changed': 'render',
  'review.requested': 'render',
  'review.passed': 'render',
  'review.rejected': 'render',
  'alert.raised': 'render',
  'metric.usage': 'ignore',
  'metric.context': 'ignore',
  'process.resource': 'ignore',
  'adapter.health': 'render',
  'ingestion.gap': 'render',
};

interface EventEnvelope extends Scope {
  /** Stable namespaced source identity across rescans. */
  eventId: Id;
  schemaVersion: typeof SCHEMA_VERSION;
  source: EventSource;
  sourceTimestamp?: Timestamp;
  observedTimestamp: Timestamp;
  severity: Severity;
  quality: Quality;
  /** Sensitive events must be rejected before entering the metadata stream. */
  containsSensitiveContent: boolean;
  /** Display-only project label (a folder basename, never a full path). */
  projectName?: string;
  provenance?: Provenance;
  correlationId?: Id;
  sourceCursor?: string;
}

/** Adapter output. The host alone assigns observation time and cursor. */
export type AdapterEvent<T extends EventType = EventType> = {
  [K in T]: Omit<EventEnvelope, 'observedTimestamp'> & { type: K; payload: EventPayloads[K] };
}[T];

export type NormalizedEvent<T extends EventType = EventType> = AdapterEvent<T> & {
  observedTimestamp: Timestamp;
  hostSequence: number;
};

export function isEventType(value: unknown): value is EventType {
  return EVENT_TYPES.some((type) => type === value);
}
