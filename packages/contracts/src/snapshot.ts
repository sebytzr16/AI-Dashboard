import type { EventSource, Id, Measured, SCHEMA_VERSION, Scope, Timestamp } from './common.js';
import { PANEL_TARGET_KINDS } from './entities.js';
import type {
  AgentGroup, AgentInstance, Alert, AttentionRequest, Connection, DashboardPanel, Note, PanelTarget, Project,
  RuntimeSession, Task, ToolIntegration, WorkSession, Worktree,
} from './entities.js';
import type { NormalizedEvent } from './events.js';

/** Metric rollups may target any panel entity or the whole work session. */
export const METRIC_SCOPE_KINDS = [...PANEL_TARGET_KINDS, 'workSession'] as const;
export type MetricScopeKind = (typeof METRIC_SCOPE_KINDS)[number];
export type MetricScope = { kind: MetricScopeKind; id: Id };
export type MetricUnit = 'tokens' | 'tokens/s' | 'count' | 'percent' | 'ms' | 'bytes' | 'currency';

export interface MetricSample extends Scope {
  metric: string;
  scope: MetricScope;
  source: EventSource;
  measurement: Measured<number>;
  unit: MetricUnit;
  periodStart: Timestamp;
  periodEnd: Timestamp;
  mode: 'delta' | 'cumulative' | 'snapshot';
  currency?: string;
  assumptions?: string;
}

export interface MetricRollup {
  scope: MetricScope;
  inputTokens: Measured<number>;
  outputTokens: Measured<number>;
  totalTokens: Measured<number>;
  cacheReadTokens: Measured<number>;
  cacheWriteTokens: Measured<number>;
  reasoningTokens: Measured<number>;
  tokensPerSecond: Measured<number>;
  firstTokenLatencyMs: Measured<number>;
  responseDurationMs: Measured<number>;
  contextUsedTokens: Measured<number>;
  contextMaxTokens: Measured<number>;
  quotaUsedPercent: Measured<number>;
  cost: Measured<{ amount: number; currency: string }>;
  requests: Measured<number>;
  errors: Measured<number>;
  retries: Measured<number>;
  activeAgents: Measured<number>;
}

/** A consistent, bounded view at throughHostSequence. All data is metadata. */
export interface DashboardSnapshot {
  schemaVersion: typeof SCHEMA_VERSION;
  mode: 'demo' | 'live';
  asOf: Timestamp;
  /** Present on hosts that stream authoritative state. Independent of the event cursor. */
  revision?: number;
  capacity?: { agentsDropped: number; tasksDropped: number };
  throughHostSequence: number;
  workSession: WorkSession | null;
  integrations: readonly ToolIntegration[];
  connections: readonly Connection[];
  projects: readonly Project[];
  runtimeSessions: readonly RuntimeSession[];
  agents: readonly AgentInstance[];
  groups: readonly AgentGroup[];
  panels: readonly DashboardPanel[];
  tasks: readonly Task[];
  worktrees: readonly Worktree[];
  alerts: readonly Alert[];
  /** Evidence that an agent may need its owner; notification only. */
  attention?: readonly AttentionRequest[];
  notes: readonly Note[];
  rollups: readonly MetricRollup[];
  samples: readonly MetricSample[];
  recentEvents: readonly NormalizedEvent[];
}
