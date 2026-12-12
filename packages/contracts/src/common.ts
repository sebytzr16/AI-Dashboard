export const SCHEMA_VERSION = 1;
export const QUALITIES = ['exact', 'derived', 'estimated', 'unavailable', 'stale'] as const;
export type Quality = (typeof QUALITIES)[number];
export const SEVERITIES = ['info', 'warning', 'critical'] as const;
export type Severity = (typeof SEVERITIES)[number];
export const AGENT_STATUSES = [
  'connecting', 'active', 'awaiting_tool', 'awaiting_other_agent', 'idle',
  'completed', 'blocked', 'failed', 'cancelled', 'disconnected', 'unknown', 'stale',
] as const;
export type AgentStatus = (typeof AGENT_STATUSES)[number];
/** UTC RFC3339 timestamp. */
export type Timestamp = string;
export type Id = string;
/** Unavailable values are null. Stale values retain their last observation and timestamp. */
export interface Measured<T> {
  value: T | null;
  quality: Quality;
  asOf?: Timestamp;
  note?: string;
}

export interface Provenance {
  quality: Quality;
  method: 'reported' | 'derived' | 'inferred' | 'manual' | 'unknown';
  note?: string;
  asOf?: Timestamp;
}

export interface Scope {
  workSessionId: Id;
  projectId?: Id;
  runtimeSessionId?: Id;
  agentId?: Id;
  parentAgentId?: Id;
  taskId?: Id;
  worktreeId?: Id;
}

export interface EventSource {
  integrationId: Id;
  sourceVersion: string | null;
  connectionId: Id;
  sourceSessionId: string | null;
  method: 'hook' | 'jsonl' | 'read_only_sqlite' | 'local_api' | 'sampler' | 'derived' | 'synthetic' | 'custom';
}

export function isQuality(value: unknown): value is Quality {
  return QUALITIES.some((quality) => quality === value);
}
