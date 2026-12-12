import type { AgentStatus, EventSource, Id, Measured, Provenance, Scope, Severity, Timestamp } from './common.js';
import type { AdapterCapabilities } from './adapter.js';
import type { AdapterHealthPayload } from './events.js';

export interface ToolIntegration {
  id: Id;
  name: string;
  supportedVersions: readonly string[];
  detectedVersion: string | null;
  capabilities: AdapterCapabilities;
}

export interface Connection {
  id: Id;
  integrationId: Id;
  label: string;
  health: AdapterHealthPayload;
  projectId?: Id;
}

export interface Project {
  id: Id;
  name: string;
  rootPath?: string;
  provenance: Provenance;
}

export interface RuntimeSession {
  id: Id;
  workSessionId: Id;
  connectionId: Id;
  sourceSessionId: string;
  agentIds: readonly Id[];
  projectId?: Id;
  worktreeId?: Id;
  startedAt?: Timestamp;
  endedAt?: Timestamp;
  lastObservedAt: Timestamp | null;
}

export interface AgentInstance {
  id: Id;
  workSessionId: Id;
  connectionId: Id;
  name: string;
  runtimeSessionIds: readonly Id[];
  parentAgentId: Id | null;
  parentProvenance?: Provenance;
  status: AgentStatus;
  effectiveStatus?: AgentStatus;
  liveness?: {
    evidence: EventSource['method'];
    lastEventAt: Timestamp | null;
  };
  statusProvenance: Provenance;
  lastObservedAt: Timestamp | null;
  projectId?: Id;
  taskId?: Id;
  worktreeId?: Id;
  provider?: string;
  model?: string;
  role?: string;
  activity?: string;
}

export interface AgentGroup {
  id: Id;
  name: string;
  agentIds: readonly Id[];
  runtimeSessionIds: readonly Id[];
}

export const PANEL_TARGET_KINDS = ['runtimeSession', 'agent', 'group', 'connection', 'project'] as const;
export type PanelTarget = { kind: (typeof PANEL_TARGET_KINDS)[number]; id: Id };

/** Overview panel slots; the dashboard shows a subset chosen by `overviewPanelCount`. */
export const PANEL_SLOT_VALUES = [1, 2, 3, 4, 5, 6, 7, 8] as const;
export type PanelSlot = (typeof PANEL_SLOT_VALUES)[number];

/** Allowed overview card counts; a device may show fewer cards than slots exist. */
export const OVERVIEW_PANEL_COUNTS = [4, 6, 8] as const;
export type OverviewPanelCount = (typeof OVERVIEW_PANEL_COUNTS)[number];
export const DEFAULT_OVERVIEW_PANEL_COUNT: OverviewPanelCount = 4;

export interface DashboardPanel {
  id: Id;
  slot: PanelSlot;
  title?: string;
  target: PanelTarget | null;
}

export interface TaskReview {
  status: 'requested' | 'passed' | 'rejected';
  reviewerAgentId?: Id;
  escalatedToAgentId?: Id;
  timestamp: Timestamp;
  provenance: Provenance;
}

export interface Task {
  id: Id;
  workSessionId: Id;
  title: string;
  status: 'queued' | 'active' | 'reviewing' | 'blocked' | 'completed' | 'failed' | 'unknown';
  stage?: string;
  ownerAgentId?: Id;
  projectId?: Id;
  worktreeId?: Id;
  assignedAt?: Timestamp;
  startedAt?: Timestamp;
  completedAt?: Timestamp;
  /** Source timestamp of the terminal event, when available, for rejecting stale transitions. */
  completedSourceAt?: Timestamp;
  milestones?: readonly { label: string; completedAt?: Timestamp }[];
  reviews?: readonly TaskReview[];
  dependsOnTaskIds?: readonly Id[];
  waitingForAgentId?: Id;
  relationshipProvenance?: Provenance;
  blockingReason?: string;
}

export interface Worktree {
  id: Id;
  projectId: Id;
  rootPath?: string;
  ownerAgentId?: Id;
  attribution: Provenance;
  branch: Measured<string>;
  dirty: Measured<boolean>;
  changedFiles: Measured<number>;
  insertions: Measured<number>;
  deletions: Measured<number>;
}

export interface WorkSession {
  id: Id;
  startedAt: Timestamp;
  status: 'active' | 'closing' | 'closed';
  endedAt?: Timestamp;
  captureContent: boolean;
  retainAnonymousAggregates: boolean;
}

export interface Alert extends Scope {
  id: Id;
  ruleId: Id;
  title: string;
  summary?: string;
  severity: Severity;
  state: 'active' | 'resolved';
  raisedAt: Timestamp;
  acknowledged: boolean;
  suppressed: boolean;
}

export interface Note extends Scope {
  id: Id;
  createdAt: Timestamp;
  text: string;
}

export const ATTENTION_KINDS = ['approval', 'question', 'error', 'stalled'] as const;
export type AttentionKind = (typeof ATTENTION_KINDS)[number];

/**
 * Notification-only evidence that a monitored agent may need its owner. Nothing is
 * ever sent back to the agent; the dashboard shows the badge and the evidence only.
 */
export interface AttentionRequest {
  id: Id;
  agentId: Id;
  kind: AttentionKind;
  /** When the evidence behind this request was observed. */
  since: Timestamp;
  /** Short metadata describing the evidence; never prompt, response or tool output. */
  evidence: string;
}
