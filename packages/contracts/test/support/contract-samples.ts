import { SCHEMA_VERSION } from '../../src/index.js';
import type {
  AdapterCapabilities, AdapterHealthPayload, AgentGroup, AgentInstance, Alert, ClientMessage,
  Connection, DashboardPanel, DashboardSnapshot, EventSource, MetricRollup, MetricSample,
  NormalizedEvent, Note, Project, ProjectedStatePatch, Provenance, RuntimeSession, ServerMessage,
  Task, ToolIntegration, WorkSession, Worktree,
} from '../../src/index.js';

export const AS_OF = '2026-12-12T09:00:00.000Z';
export const WORK_SESSION_ID = 'ws:fixture';
export const PROJECT_ID = 'project:fixture';
export const CONNECTION_ID = 'connection:fixture';
export const AGENT_ID = 'agent:fixture';
export const RUNTIME_SESSION_ID = 'runtime:fixture';
export const TASK_ID = 'task:fixture';
export const WORKTREE_ID = 'worktree:fixture';
export const HOST_SEQUENCE = 42;

export const provenance: Provenance = { quality: 'exact', method: 'reported', asOf: AS_OF };

export const capabilities: AdapterCapabilities = {
  sessions: true,
  messageContents: false,
  messageMetadata: true,
  tokenTotals: true,
  streamDeltas: false,
  contextCapacity: true,
  quota: false,
  costs: false,
  toolCalls: true,
  subagents: true,
  taskRelationships: true,
  fileChanges: true,
  worktrees: true,
  reviewEvents: false,
  status: true,
  processMetrics: false,
};

export const eventSource: EventSource = {
  integrationId: 'claude',
  sourceVersion: '2.1.156',
  connectionId: CONNECTION_ID,
  sourceSessionId: 'source-session-1',
  method: 'jsonl',
};

export const adapterHealth: AdapterHealthPayload = { status: 'healthy', lastEventAt: AS_OF };

export const workSession: WorkSession = {
  id: WORK_SESSION_ID,
  startedAt: AS_OF,
  status: 'active',
  captureContent: false,
  retainAnonymousAggregates: false,
};

export const integration: ToolIntegration = {
  id: 'claude',
  name: 'Claude Code',
  supportedVersions: ['2.1.x'],
  detectedVersion: '2.1.156',
  capabilities,
};

export const connection: Connection = {
  id: CONNECTION_ID,
  integrationId: 'claude',
  label: 'Claude Code',
  health: adapterHealth,
  projectId: PROJECT_ID,
};

export const project: Project = {
  id: PROJECT_ID,
  name: 'AI Dashboard',
  rootPath: '/work/aidash',
  provenance,
};

export const runtimeSession: RuntimeSession = {
  id: RUNTIME_SESSION_ID,
  workSessionId: WORK_SESSION_ID,
  connectionId: CONNECTION_ID,
  sourceSessionId: 'source-session-1',
  agentIds: [AGENT_ID],
  projectId: PROJECT_ID,
  worktreeId: WORKTREE_ID,
  startedAt: AS_OF,
  lastObservedAt: AS_OF,
};

export const agent: AgentInstance = {
  id: AGENT_ID,
  workSessionId: WORK_SESSION_ID,
  connectionId: CONNECTION_ID,
  name: 'Worker one',
  runtimeSessionIds: [RUNTIME_SESSION_ID],
  parentAgentId: null,
  status: 'active',
  effectiveStatus: 'active',
  liveness: { evidence: 'jsonl', lastEventAt: AS_OF },
  statusProvenance: provenance,
  lastObservedAt: AS_OF,
  projectId: PROJECT_ID,
  taskId: TASK_ID,
  worktreeId: WORKTREE_ID,
  provider: 'anthropic',
  model: 'claude-sonnet-4-5',
  role: 'worker',
  activity: 'Editing contract tests',
};

export const group: AgentGroup = {
  id: 'group:fixture',
  name: 'Fixture swarm',
  agentIds: [AGENT_ID],
  runtimeSessionIds: [RUNTIME_SESSION_ID],
};

export const panel: DashboardPanel = {
  id: 'panel:fixture',
  slot: 1,
  title: 'Worker one',
  target: { kind: 'agent', id: AGENT_ID },
};

export const task: Task = {
  id: TASK_ID,
  workSessionId: WORK_SESSION_ID,
  title: 'Round-trip the contracts',
  status: 'active',
  stage: 'implementation',
  ownerAgentId: AGENT_ID,
  projectId: PROJECT_ID,
  worktreeId: WORKTREE_ID,
  assignedAt: AS_OF,
  startedAt: AS_OF,
  milestones: [{ label: 'Write the tests' }, { label: 'Run vitest', completedAt: AS_OF }],
  reviews: [{ status: 'requested', reviewerAgentId: 'agent:fixture:reviewer', timestamp: AS_OF, provenance }],
  dependsOnTaskIds: ['task:fixture:prerequisite'],
  relationshipProvenance: provenance,
};

const measuredNumber = (value: number): { value: number; quality: 'exact'; asOf: string } => ({
  value, quality: 'exact', asOf: AS_OF,
});

export const worktree: Worktree = {
  id: WORKTREE_ID,
  projectId: PROJECT_ID,
  rootPath: '/work/aidash',
  ownerAgentId: AGENT_ID,
  attribution: provenance,
  branch: { value: 'v2/contracts', quality: 'exact', asOf: AS_OF },
  dirty: { value: false, quality: 'exact', asOf: AS_OF },
  changedFiles: measuredNumber(2),
  insertions: measuredNumber(40),
  deletions: measuredNumber(3),
};

export const alert: Alert = {
  id: 'alert:fixture',
  ruleId: 'context.warning',
  title: 'Context usage high',
  summary: 'Context passed the warning threshold.',
  severity: 'warning',
  state: 'active',
  raisedAt: AS_OF,
  acknowledged: false,
  suppressed: false,
  workSessionId: WORK_SESSION_ID,
  agentId: AGENT_ID,
};

export const note: Note = {
  id: 'note:fixture',
  createdAt: AS_OF,
  text: 'Reviewer note',
  workSessionId: WORK_SESSION_ID,
  agentId: AGENT_ID,
};

const eventEnvelope = {
  schemaVersion: SCHEMA_VERSION,
  source: eventSource,
  workSessionId: WORK_SESSION_ID,
  observedTimestamp: AS_OF,
  severity: 'info',
  quality: 'exact',
  containsSensitiveContent: false,
} as const;

export const agentStatusEvent: NormalizedEvent<'agent.status'> = {
  ...eventEnvelope,
  type: 'agent.status',
  payload: {
    status: 'active',
    statusProvenance: provenance,
    name: 'Worker one',
    role: 'worker',
    model: 'claude-sonnet-4-5',
    provider: 'anthropic',
    activity: 'Editing contract tests',
  },
  eventId: 'event:fixture:1',
  agentId: AGENT_ID,
  projectId: PROJECT_ID,
  taskId: TASK_ID,
  sourceTimestamp: AS_OF,
  hostSequence: HOST_SEQUENCE,
  provenance,
  correlationId: 'correlation:fixture',
  sourceCursor: 'cursor:fixture',
};

export const adapterHealthEvent: NormalizedEvent<'adapter.health'> = {
  ...eventEnvelope,
  type: 'adapter.health',
  payload: adapterHealth,
  eventId: 'event:fixture:2',
  hostSequence: HOST_SEQUENCE + 1,
};

export const metricSample: MetricSample = {
  workSessionId: WORK_SESSION_ID,
  agentId: AGENT_ID,
  metric: 'output_tokens_per_second',
  scope: { kind: 'agent', id: AGENT_ID },
  source: eventSource,
  measurement: { value: 18.5, quality: 'derived', asOf: AS_OF },
  unit: 'tokens/s',
  periodStart: '2026-12-12T08:59:59.000Z',
  periodEnd: AS_OF,
  mode: 'delta',
};

export const metricRollup: MetricRollup = {
  scope: { kind: 'agent', id: AGENT_ID },
  inputTokens: measuredNumber(1000),
  outputTokens: measuredNumber(320),
  totalTokens: measuredNumber(1320),
  cacheReadTokens: measuredNumber(800),
  cacheWriteTokens: measuredNumber(40),
  reasoningTokens: { value: null, quality: 'unavailable' },
  tokensPerSecond: { value: 18.5, quality: 'derived', asOf: AS_OF },
  firstTokenLatencyMs: measuredNumber(420),
  responseDurationMs: measuredNumber(2100),
  contextUsedTokens: measuredNumber(48000),
  contextMaxTokens: measuredNumber(200000),
  quotaUsedPercent: { value: null, quality: 'unavailable' },
  cost: { value: { amount: 0.42, currency: 'USD' }, quality: 'estimated', asOf: AS_OF },
  requests: measuredNumber(7),
  errors: measuredNumber(0),
  retries: measuredNumber(1),
  activeAgents: measuredNumber(1),
};

export const dashboardSnapshot: DashboardSnapshot = {
  schemaVersion: SCHEMA_VERSION,
  mode: 'demo',
  asOf: AS_OF,
  revision: 7,
  capacity: { agentsDropped: 0, tasksDropped: 0 },
  throughHostSequence: HOST_SEQUENCE,
  workSession,
  integrations: [integration],
  connections: [connection],
  projects: [project],
  runtimeSessions: [runtimeSession],
  agents: [agent],
  groups: [group],
  panels: [panel],
  tasks: [task],
  worktrees: [worktree],
  alerts: [alert],
  notes: [note],
  rollups: [metricRollup],
  samples: [metricSample],
  recentEvents: [agentStatusEvent],
};

export const projectedStatePatch: ProjectedStatePatch = {
  baseRevision: 6,
  revision: 7,
  groups: [group],
  rollups: [metricRollup],
  asOf: AS_OF,
  capacity: { agentsDropped: 0, tasksDropped: 0 },
  recentEvents: [agentStatusEvent],
  agents: { upsert: [agent], remove: ['agent:removed'], order: [AGENT_ID] },
  tasks: { upsert: [task], remove: [] },
  alerts: { upsert: [alert], remove: [] },
  worktrees: { upsert: [worktree], remove: [] },
  connections: { upsert: [connection], remove: [] },
  integrations: { upsert: [integration], remove: [] },
  projects: { upsert: [project], remove: [] },
  notes: { upsert: [note], remove: [] },
};

export const serverHello = {
  type: 'hello',
  schemaVersion: SCHEMA_VERSION,
  heartbeatMs: 25_000,
  workSessionId: WORK_SESSION_ID,
  throughHostSequence: HOST_SEQUENCE,
} satisfies ServerMessage;

export const snapshotMessage = { type: 'snapshot', snapshot: dashboardSnapshot } satisfies ServerMessage;

export const eventBatchMessage = {
  type: 'event.batch',
  events: [agentStatusEvent],
  workSessionId: WORK_SESSION_ID,
  throughHostSequence: HOST_SEQUENCE,
} satisfies ServerMessage;

export const eventBatchWithStateMessage = {
  ...eventBatchMessage,
  state: projectedStatePatch,
} satisfies ServerMessage;

export const metricBatchMessage = {
  type: 'metric.batch',
  samples: [metricSample],
  workSessionId: WORK_SESSION_ID,
  throughHostSequence: HOST_SEQUENCE,
} satisfies ServerMessage;

export const alertMessage = { type: 'alert', alert, hostSequence: HOST_SEQUENCE } satisfies ServerMessage;

export const adapterHealthMessage = { type: 'adapter.health', event: adapterHealthEvent } satisfies ServerMessage;

export const sessionClosedMessage = {
  type: 'session.closed', workSessionId: WORK_SESSION_ID, closedAt: AS_OF,
} satisfies ServerMessage;

export const resetMessage = {
  type: 'reset', workSessionId: WORK_SESSION_ID, reason: 'session_started',
} satisfies ServerMessage;

export const heartbeatMessage = { type: 'heartbeat', sentAt: AS_OF } satisfies ServerMessage;

export const gapMessage = {
  type: 'gap',
  workSessionId: WORK_SESSION_ID,
  throughHostSequence: HOST_SEQUENCE,
  requestedHostSequence: 10,
  oldestHostSequence: 20,
  reason: 'retention',
} satisfies ServerMessage;

export const errorMessage = {
  type: 'error', code: 'invalid_message', message: 'Invalid stream message',
} satisfies ServerMessage;

export const clientHello = {
  type: 'hello', workSessionId: WORK_SESSION_ID, lastHostSequence: HOST_SEQUENCE,
} satisfies ClientMessage;

export const clientHelloFresh = {
  type: 'hello', workSessionId: null, lastHostSequence: null,
} satisfies ClientMessage;

export const clientAck = {
  type: 'ack', workSessionId: WORK_SESSION_ID, hostSequence: HOST_SEQUENCE,
} satisfies ClientMessage;
