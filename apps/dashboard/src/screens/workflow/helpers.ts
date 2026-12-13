import type {
  AgentInstance, DashboardSnapshot, Measured, MetricRollup, NormalizedEvent, Quality, Task, TaskReview, Worktree,
} from '@aidash/contracts';
import { CHART_WINDOW_MS } from '../../store/metrics';
import type { MetricPoint } from '../../store/metrics';
import { isBusyStatus } from '../../store/selectors';
import { PRIVACY_PLACEHOLDER, maskAgentName, maskPath, maskTaskText, maskWorktreeLabel } from '../../store/privacy';
import { formatDuration } from '../../components/ui/format';
import type { TimelineCategory } from '../overview/helpers';
import { eventCategory, eventSummary, eventTime, isFeedEvent } from '../overview/helpers';

export type StageKey =
  | 'queued'
  | 'working'
  | 'reviewing'
  | 'blocked'
  | 'completed'
  | 'failed'
  | 'unknown'
  | 'unassigned';
export type StageCounts = Readonly<Record<StageKey, number>>;

export interface StageDefinition {
  key: StageKey;
  label: string;
  /** Reporting task status; absent for attribution-only stages such as `unassigned`. */
  status?: Task['status'];
}

export const PIPELINE_STAGES: readonly StageDefinition[] = [
  { key: 'queued', label: 'Queued', status: 'queued' },
  { key: 'working', label: 'Working', status: 'active' },
  { key: 'reviewing', label: 'Reviewing', status: 'reviewing' },
  { key: 'blocked', label: 'Blocked', status: 'blocked' },
  { key: 'completed', label: 'Completed', status: 'completed' },
  { key: 'failed', label: 'Failed', status: 'failed' },
  { key: 'unknown', label: 'Unknown', status: 'unknown' },
  { key: 'unassigned', label: 'Unassigned' },
];

export const STAGE_LABEL: Readonly<Record<StageKey, string>> = {
  queued: 'Queued',
  working: 'Working',
  reviewing: 'Reviewing',
  blocked: 'Blocked',
  completed: 'Completed',
  failed: 'Failed',
  unknown: 'Unknown',
  unassigned: 'Unassigned',
};

export const TASK_STATUS_LABEL: Readonly<Record<Task['status'], string>> = {
  queued: 'Queued',
  active: 'Working',
  reviewing: 'Reviewing',
  blocked: 'Blocked',
  completed: 'Completed',
  failed: 'Failed',
  unknown: 'Unknown',
};

/** Chip tone per pipeline stage; reuses the existing status tones and tokens. */
export const STAGE_TONE: Readonly<Record<StageKey, 'neutral' | 'iris' | 'cyan' | 'mint' | 'amber' | 'coral'>> = {
  queued: 'neutral',
  working: 'iris',
  reviewing: 'cyan',
  blocked: 'amber',
  completed: 'mint',
  failed: 'coral',
  unknown: 'neutral',
  unassigned: 'neutral',
};

export const TASK_STATUS_TONE: Readonly<Record<Task['status'], 'neutral' | 'iris' | 'cyan' | 'mint' | 'amber' | 'coral'>> = {
  queued: 'neutral',
  active: 'iris',
  reviewing: 'cyan',
  blocked: 'amber',
  completed: 'mint',
  failed: 'coral',
  unknown: 'neutral',
};

export const EVENT_CATEGORIES: readonly TimelineCategory[] = [
  'agent', 'task', 'tool', 'git', 'review', 'alert', 'message', 'health',
];

export type EventTag =
  | 'Test' | 'Build' | 'Change' | 'Task' | 'Tool' | 'Review' | 'Git' | 'Alert'
  | 'Agent' | 'Message' | 'Health';

export const EVENT_TAG_TONE: Readonly<Record<EventTag, 'neutral' | 'iris' | 'cyan' | 'mint' | 'amber' | 'coral'>> = {
  Test: 'mint',
  Build: 'cyan',
  Change: 'amber',
  Task: 'cyan',
  Tool: 'mint',
  Review: 'amber',
  Git: 'iris',
  Alert: 'coral',
  Agent: 'iris',
  Message: 'neutral',
  Health: 'amber',
};

const TEST_TOOL = /test|spec|jest|vitest|pytest|check/i;
const BUILD_TOOL = /build|compile|tsc|cargo|make|bundle|vite/i;
const CHANGE_TOOL = /write|edit|patch|apply|format|rename|move/i;

/** Display tag for an event; tool invocations are refined into Test/Build/Change by name. */
export function eventTag(event: NormalizedEvent): EventTag {
  switch (event.type) {
    case 'task.assigned':
    case 'task.started':
    case 'task.updated':
    case 'task.blocked':
    case 'task.completed':
    case 'task.failed':
      return 'Task';
    case 'review.requested':
    case 'review.passed':
    case 'review.rejected':
      return 'Review';
    case 'git.changed':
      return 'Git';
    case 'alert.raised':
      return 'Alert';
    case 'tool.started':
    case 'tool.completed':
    case 'tool.failed': {
      const tool = event.payload.tool;
      if (TEST_TOOL.test(tool)) return 'Test';
      if (BUILD_TOOL.test(tool)) return 'Build';
      if (CHANGE_TOOL.test(tool)) return 'Change';
      return 'Tool';
    }
    case 'agent.started':
    case 'agent.status':
    case 'agent.idle':
    case 'agent.stopped':
    case 'metric.usage':
    case 'metric.context':
      return 'Agent';
    case 'prompt.created':
    case 'response.started':
    case 'response.delta':
    case 'response.completed':
      return 'Message';
    case 'process.resource':
    case 'adapter.health':
      return 'Health';
    default:
      return 'Tool';
  }
}

/** What the source establishes about a task's ownership. */
export type OwnershipEvidence = 'assigned' | 'unassigned' | 'unknown';

export interface StageContext {
  /**
   * Ownership evidence: `assigned` when an owner is reported, `unassigned` only when the
   * source establishes no agent is assigned, and `unknown` when ownership data is missing
   * or incomplete. Absent context means ownership was not evaluated at all.
   */
  ownership?: OwnershipEvidence;
  /** Owner agent's effective status, so an agent failure is not hidden by a stale task status. */
  ownerStatus?: AgentInstance['status'];
}

function statusStage(status: Task['status']): StageKey {
  switch (status) {
    case 'queued': return 'queued';
    case 'active': return 'working';
    case 'reviewing': return 'reviewing';
    case 'blocked': return 'blocked';
    case 'completed': return 'completed';
    case 'failed': return 'failed';
    case 'unknown': return 'unknown';
    // Host data is external: an added or renamed status must stay visible as unknown
    // rather than disappear from every stage count.
    default: return 'unknown';
  }
}

/** Non-terminal statuses a failed owner can override; a completed task keeps its report. */
const FAILURE_OVERRIDE_STATUSES: ReadonlySet<Task['status']> = new Set([
  'queued', 'active', 'reviewing', 'blocked', 'unknown',
]);

/**
 * Pipeline stage for a task. Failure evidence wins even when the reported status is
 * stale, but only for non-terminal work: a completed task stays completed after its
 * agent fails. Without `context` only the reported status is mapped. With a context,
 * `unassigned` is used only for explicit no-owner evidence; missing/unknown ownership
 * keeps the reported status instead of hiding it as unknown.
 */
export function stageOf(status: Task['status'], context?: StageContext): StageKey {
  if (status === 'failed') return 'failed';
  if (context?.ownerStatus === 'failed' && FAILURE_OVERRIDE_STATUSES.has(status)) return 'failed';
  if (status === 'unknown') return 'unknown';
  if (context === undefined) return statusStage(status);
  switch (context.ownership) {
    case 'unassigned': return 'unassigned';
    case 'assigned':
    case 'unknown': return statusStage(status);
    default: return context.ownerStatus === undefined ? 'unknown' : statusStage(status);
  }
}

interface OwnershipState {
  ownership: OwnershipEvidence;
  ownerStatus?: AgentInstance['status'];
}

/**
 * Ownership from the task plus the supplied agent list. A referenced owner absent from the
 * list (pruned or historical) loses only the ownership signal; the task's reported status
 * still decides its stage. Only an unstarted queued task with no agent is positively
 * unassigned.
 */
function ownershipOf(
  task: Task,
  ownerStatuses: ReadonlyMap<string, AgentInstance['status']>,
): OwnershipState {
  if (task.ownerAgentId !== undefined) {
    const ownerStatus = ownerStatuses.get(task.ownerAgentId);
    if (ownerStatus === undefined) return { ownership: 'unknown' };
    return { ownership: 'assigned', ownerStatus };
  }
  if (task.status === 'queued' && task.assignedAt === undefined && task.startedAt === undefined) {
    return { ownership: 'unassigned' };
  }
  return { ownership: 'unknown' };
}

function stageForTask(
  task: Task,
  ownerStatuses: ReadonlyMap<string, AgentInstance['status']> | null,
): StageKey {
  // No agent data supplied: classify by the reported status alone rather than assuming
  // every task is unowned.
  if (ownerStatuses === null) return stageOf(task.status);
  const ownership = ownershipOf(task, ownerStatuses);
  return stageOf(task.status, {
    ownership: ownership.ownership,
    ...(ownership.ownerStatus === undefined ? {} : { ownerStatus: ownership.ownerStatus }),
  });
}

function ownerStatusIndex(agents: readonly AgentInstance[]): ReadonlyMap<string, AgentInstance['status']> {
  return new Map(agents.map((agent) => [agent.id, agent.effectiveStatus ?? agent.status]));
}

/** Stage shown in the task row; matches `countStages`/`tasksInStage` for the same agents. */
export function stageOfTask(task: Task, agents?: readonly AgentInstance[]): StageKey {
  return stageForTask(task, agents === undefined ? null : ownerStatusIndex(agents));
}

export function countStages(
  tasks: readonly Task[],
  agents?: readonly AgentInstance[],
): StageCounts {
  const counts: Record<StageKey, number> = {
    queued: 0, working: 0, reviewing: 0, blocked: 0, completed: 0,
    failed: 0, unknown: 0, unassigned: 0,
  };
  const ownerStatuses = agents === undefined ? null : ownerStatusIndex(agents);
  for (const task of tasks) counts[stageForTask(task, ownerStatuses)] += 1;
  return counts;
}

export function tasksInStage(
  tasks: readonly Task[],
  stage: StageKey | null,
  agents?: readonly AgentInstance[],
): Task[] {
  if (stage === null) return [...tasks];
  const ownerStatuses = agents === undefined ? null : ownerStatusIndex(agents);
  return tasks.filter((task) => stageForTask(task, ownerStatuses) === stage);
}

export interface ObservedTaskProgress {
  completed: number;
  total: number;
  /** null only when no tasks were observed, so the UI says "No evidence yet" instead of a placeholder. */
  percent: number | null;
}

/**
 * Evidence-only progress: explicit completed tasks over the tasks actually observed
 * in this WorkSession. Nothing is estimated; observed tasks with no completions are a
 * real 0 %, and only an empty task set reports no percentage.
 */
export function observedTaskProgress(tasks: readonly Task[]): ObservedTaskProgress {
  const total = tasks.length;
  let completed = 0;
  for (const task of tasks) {
    if (task.status === 'completed') completed += 1;
  }
  const percent = total === 0
    ? null
    : Math.round((completed / total) * 1000) / 10;
  return { completed, total, percent };
}

export type TaskAttemptOutcome =
  | 'queued' | 'active' | 'reviewing' | 'blocked' | 'completed' | 'failed' | 'passed' | 'unknown';

export interface TaskChainStep {
  id: string;
  kind: 'attempt' | 'review';
  /** 1-based attempt number, present on attempt steps. */
  attempt?: number;
  /** Review verdict, present on review steps. */
  review?: TaskReview['status'];
  /** Agent id only when that session is actually present in the snapshot. */
  agentId: string | null;
  timestamp: string | null;
  /** Attempt outcome from reported status or an explicit review verdict. */
  outcome?: TaskAttemptOutcome;
}

const ATTEMPT_OUTCOME: Readonly<Record<Task['status'], TaskAttemptOutcome>> = {
  queued: 'queued',
  active: 'active',
  reviewing: 'reviewing',
  blocked: 'blocked',
  completed: 'completed',
  failed: 'failed',
  unknown: 'unknown',
};

function parseTime(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Host appends reviews chronologically; re-sort only when timestamps are comparable. */
function chronologicalReviews(task: Task): TaskReview[] {
  return (task.reviews ?? [])
    .map((review, index) => ({ review, index }))
    .sort((left, right) => {
      const leftTime = Date.parse(left.review.timestamp);
      const rightTime = Date.parse(right.review.timestamp);
      if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) {
        return leftTime - rightTime;
      }
      return left.index - right.index;
    })
    .map((entry) => entry.review);
}

export interface TaskAgentIndex {
  /** Every agent id present in the snapshot. */
  observed: ReadonlySet<string>;
  /** Observed agent ids linked to a task via `agent.taskId`, in snapshot order. */
  linkedByTask: ReadonlyMap<string, readonly string[]>;
  /** Parsed last-observed time per agent, for placing a session inside an attempt window. */
  observedAt: ReadonlyMap<string, number>;
}

/** One pass over agents so a snapshot tick does not rescan them once per task. */
export function taskAgentIndex(agents: readonly AgentInstance[]): TaskAgentIndex {
  const observed = new Set<string>();
  const linkedByTask = new Map<string, string[]>();
  const observedAt = new Map<string, number>();
  for (const agent of agents) {
    observed.add(agent.id);
    const at = parseTime(agent.lastObservedAt);
    if (at !== null) observedAt.set(agent.id, at);
    if (!agent.taskId) continue;
    const list = linkedByTask.get(agent.taskId);
    if (list) list.push(agent.id);
    else linkedByTask.set(agent.taskId, [agent.id]);
  }
  return { observed, linkedByTask, observedAt };
}

/**
 * Attempt/review chain from existing snapshot links only: the task owner, agents
 * whose `taskId` points at this task, and review authors. A rejection starts the
 * next attempt; without a rejection there is exactly one attempt.
 *
 * Attempt 1 is the assignment, so it carries the reported owner (or the sole observed
 * session linked to the task). Later attempts have no per-attempt link, so a distinct
 * linked session is attached only when its last observation falls inside that attempt's
 * window (after the rejection that started it, before the next rejection). Links to
 * sessions that are not in the snapshot, or that cannot be placed by time, stay unknown
 * instead of being materialised.
 */
export function taskAttemptChain(
  task: Task,
  agents: readonly AgentInstance[],
  index?: TaskAgentIndex,
): TaskChainStep[] {
  const resolved = index ?? taskAgentIndex(agents);
  const observed = resolved.observed;
  const linked = resolved.linkedByTask.get(task.id) ?? [];
  const owner = task.ownerAgentId && observed.has(task.ownerAgentId) ? task.ownerAgentId : null;
  const firstAgent = owner ?? (linked.length === 1 ? linked[0] ?? null : null);
  const distinct = linked.filter((id) => id !== firstAgent);

  const steps: TaskChainStep[] = [];
  // Zero-based attempt starts: attempt 1 is the assignment, later attempts start at the
  // rejection that created them. Used to place linked sessions by time, never by order.
  const attemptStarts: (number | null)[] = [parseTime(task.startedAt ?? task.assignedAt)];
  let attemptNo = 1;
  let current: TaskChainStep = {
    id: `attempt:${attemptNo}`,
    kind: 'attempt',
    attempt: attemptNo,
    agentId: firstAgent,
    timestamp: task.startedAt ?? task.assignedAt ?? null,
  };
  steps.push(current);

  chronologicalReviews(task).forEach((review, index) => {
    steps.push({
      id: `review:${index}`,
      kind: 'review',
      review: review.status,
      agentId: review.reviewerAgentId && observed.has(review.reviewerAgentId) ? review.reviewerAgentId : null,
      timestamp: review.timestamp,
    });
    if (review.status === 'rejected') {
      current.outcome = 'failed';
      attemptNo += 1;
      attemptStarts.push(parseTime(review.timestamp));
      current = {
        id: `attempt:${attemptNo}`,
        kind: 'attempt',
        attempt: attemptNo,
        agentId: null,
        timestamp: null,
      };
      steps.push(current);
    } else if (review.status === 'passed' && current.outcome !== 'failed') {
      current.outcome = 'passed';
    }
  });

  // A reported status always wins over a review verdict; the review step keeps its own
  // verdict, so conflicting evidence stays visible instead of being dropped.
  if (task.status !== 'unknown') current.outcome = ATTEMPT_OUTCOME[task.status];
  else if (current.outcome === undefined) current.outcome = 'unknown';

  // Distinct linked sessions can only be attributed by timing: place each one in the
  // attempt whose window contains its last observation. An attempt window opens at its
  // rejection and closes at the next rejection; the last attempt has no upper bound.
  const candidates = distinct
    .map((id) => ({ id, at: resolved.observedAt.get(id) }))
    .filter((entry): entry is { id: string; at: number } => entry.at !== undefined)
    .sort((left, right) => left.at - right.at);
  for (const step of steps) {
    if (step.kind !== 'attempt' || (step.attempt ?? 0) <= 1) continue;
    const start = attemptStarts[(step.attempt ?? 1) - 1] ?? null;
    if (start === null) {
      step.agentId = null;
      continue;
    }
    const end = attemptStarts[step.attempt ?? 1] ?? null;
    const inWindow = candidates.filter(
      (entry) => entry.at > start && (end === null || entry.at < end),
    );
    step.agentId = inWindow.length === 1 ? inWindow[0]!.id : null;
  }
  return steps;
}

/** Busiest working agent; falls back to the most recently observed agent. */
export function pickBusiestAgent(
  agents: readonly AgentInstance[],
  rollups: readonly MetricRollup[],
): string | null {
  if (agents.length === 0) return null;
  const byId = new Map(
    rollups
      .filter((rollup) => rollup.scope.kind === 'agent')
      .map((rollup) => [rollup.scope.id, rollup]),
  );
  const busy = agents.filter((agent) => isBusyStatus(agent.effectiveStatus ?? agent.status));
  const pool = busy.length ? busy : agents;
  const sorted = [...pool].sort((left, right) => {
    const leftRollup = byId.get(left.id);
    const rightRollup = byId.get(right.id);
    const leftRate = leftRollup?.tokensPerSecond.value ?? -1;
    const rightRate = rightRollup?.tokensPerSecond.value ?? -1;
    if (rightRate !== leftRate) return rightRate - leftRate;
    const leftTokens = leftRollup?.totalTokens.value ?? -1;
    const rightTokens = rightRollup?.totalTokens.value ?? -1;
    if (rightTokens !== leftTokens) return rightTokens - leftTokens;
    return (right.lastObservedAt ?? '').localeCompare(left.lastObservedAt ?? '');
  });
  return sorted[0]?.id ?? null;
}

/**
 * Pseudonym indices always come from the full snapshot agent list, so an agent
 * keeps the same "Agent N" label in Performance, Workflow and every drilldown.
 */
export function agentMaskIndex(agents: readonly AgentInstance[]): ReadonlyMap<string, number> {
  return new Map(agents.map((agent, index) => [agent.id, index]));
}

export function maskedAgentName(
  agent: AgentInstance,
  maskIndex: ReadonlyMap<string, number>,
  privacyMode: boolean,
): string {
  if (!privacyMode) return agent.name;
  const index = maskIndex.get(agent.id);
  return index === undefined ? PRIVACY_PLACEHOLDER : maskAgentName(agent.name, index, true);
}

const QUALITY_RANK: Readonly<Record<Quality, number>> = {
  exact: 0, derived: 1, estimated: 2, stale: 3, unavailable: 4,
};

function worstQuality(left: Quality, right: Quality): Quality {
  return QUALITY_RANK[left] >= QUALITY_RANK[right] ? left : right;
}

export interface WorkflowTotals {
  totalTokens: Measured<number>;
  tokensPerSecond: Measured<number>;
}

const UNKNOWN_MEASURED: Measured<number> = { value: null, quality: 'unavailable' };

/** Host sentinel for agents/tasks whose source never reported a project. */
const UNKNOWN_PROJECT_ID = 'project:unknown';

/**
 * Tasks and alerts stay visible under a project filter when they carry no project
 * (or the host's unknown sentinel): hiding unattributed rows would make them vanish
 * entirely, and overview keeps them visible too.
 */
export function inProjectScope(projectId: string | undefined, globalProjectId: string | null): boolean {
  if (globalProjectId === null) return true;
  return projectId === undefined || projectId === UNKNOWN_PROJECT_ID || projectId === globalProjectId;
}

/** Privacy mode hides free-text task titles at render time only. */
export function maskTaskTitle(title: string, privacyMode: boolean): string {
  return maskTaskText(title, privacyMode);
}

export const UNTITLED_PLAN_LABEL = 'Untitled plan';

/**
 * Display title for a task or plan. A source can report a plan without a title, so an
 * empty title renders a stable fallback (the supplied session label, else
 * `Untitled plan`) instead of a blank row.
 */
export function displayTaskTitle(
  title: string | null | undefined,
  privacyMode: boolean,
  sessionLabel?: string | null,
): string {
  const trimmed = title?.trim() ?? '';
  if (trimmed.length > 0) return maskTaskText(trimmed, privacyMode);
  const fallback = sessionLabel?.trim() ?? '';
  if (fallback.length > 0) return maskTaskText(fallback, privacyMode);
  return UNTITLED_PLAN_LABEL;
}

function sumMeasured(
  rollups: readonly MetricRollup[],
  pick: (rollup: MetricRollup) => Measured<number>,
): Measured<number> {
  const first = rollups[0];
  if (!first) return UNKNOWN_MEASURED;
  if (rollups.length === 1) return pick(first);
  let total = 0;
  let quality: Quality = 'exact';
  let asOf: string | null = null;
  for (const rollup of rollups) {
    const measurement = pick(rollup);
    if (measurement.value === null || measurement.quality === 'unavailable') return UNKNOWN_MEASURED;
    total += measurement.value;
    quality = worstQuality(quality, measurement.quality);
    if (measurement.asOf && (asOf === null || measurement.asOf > asOf)) asOf = measurement.asOf;
  }
  return {
    value: total,
    quality: quality === 'exact' ? 'derived' : quality,
    ...(asOf === null ? {} : { asOf }),
  };
}

/**
 * KPI totals for the agents currently in scope. An unfiltered view keeps the
 * reconciled WorkSession rollup; a project-filtered view reads the host's project
 * rollup, which already resolves inclusive parent/child usage. When any in-scope
 * agent has no rollup every total stays unknown rather than becoming a partial sum.
 */
export function workflowTotals(
  snapshot: Pick<DashboardSnapshot, 'rollups' | 'workSession'>,
  agents: readonly AgentInstance[],
  globalProjectId: string | null,
): WorkflowTotals {
  if (globalProjectId !== null) {
    const projectRollup = snapshot.rollups.find(
      (rollup) => rollup.scope.kind === 'project' && rollup.scope.id === globalProjectId,
    );
    if (projectRollup) {
      return {
        totalTokens: projectRollup.totalTokens,
        tokensPerSecond: projectRollup.tokensPerSecond,
      };
    }
    return { totalTokens: UNKNOWN_MEASURED, tokensPerSecond: UNKNOWN_MEASURED };
  }
  const workSessionId = snapshot.workSession?.id ?? null;
  const sessionRollup = workSessionId === null
    ? undefined
    : snapshot.rollups.find(
      (rollup) => rollup.scope.kind === 'workSession' && rollup.scope.id === workSessionId,
    );
  if (sessionRollup) {
    return {
      totalTokens: sessionRollup.totalTokens,
      tokensPerSecond: sessionRollup.tokensPerSecond,
    };
  }
  const byId = new Map(
    snapshot.rollups
      .filter((rollup) => rollup.scope.kind === 'agent')
      .map((rollup) => [rollup.scope.id, rollup]),
  );
  const agentRollups: MetricRollup[] = [];
  for (const agent of agents) {
    const rollup = byId.get(agent.id);
    if (!rollup) return { totalTokens: UNKNOWN_MEASURED, tokensPerSecond: UNKNOWN_MEASURED };
    agentRollups.push(rollup);
  }
  return {
    totalTokens: sumMeasured(agentRollups, (rollup) => rollup.totalTokens),
    tokensPerSecond: sumMeasured(agentRollups, (rollup) => rollup.tokensPerSecond),
  };
}

/**
 * The agent's current task: an explicit `taskId` wins; otherwise the newest active
 * task by start/assignment time rather than array order.
 */
export function currentTaskFor(
  agent: AgentInstance,
  tasks: readonly Task[],
): Task | undefined {
  if (agent.taskId) {
    const picked = tasks.find((task) => task.id === agent.taskId);
    if (picked) return picked;
  }
  const active = tasks.filter(
    (task) => task.ownerAgentId === agent.id && task.status === 'active',
  );
  if (active.length === 0) return undefined;
  return [...active].sort((left, right) => {
    const leftTime = Date.parse(left.startedAt ?? left.assignedAt ?? '');
    const rightTime = Date.parse(right.startedAt ?? right.assignedAt ?? '');
    const leftRank = Number.isFinite(leftTime) ? leftTime : 0;
    const rightRank = Number.isFinite(rightTime) ? rightTime : 0;
    return rightRank - leftRank;
  })[0];
}

export const WORKFLOW_WINDOW_MS = CHART_WINDOW_MS;

export function lastTenMinutes(points: readonly MetricPoint[]): MetricPoint[] {
  const last = points[points.length - 1];
  const end = last && Number.isFinite(last.t) ? last.t : Date.now();
  return points.filter((point) => point.t >= end - WORKFLOW_WINDOW_MS);
}

export interface SeriesDelta {
  current: number | null;
  first: number | null;
  percent: number | null;
  average: number | null;
}

export function seriesDelta(points: readonly MetricPoint[]): SeriesDelta {
  const values: number[] = [];
  for (const point of points) {
    if (Number.isFinite(point.v)) values.push(point.v);
  }
  if (values.length === 0) return { current: null, first: null, percent: null, average: null };
  const first = values[0] ?? null;
  const current = values[values.length - 1] ?? null;
  const percent = first !== null && current !== null && first > 0
    ? ((current - first) / first) * 100
    : null;
  const total = values.reduce((sum, value) => sum + value, 0);
  return { current, first, percent, average: total / values.length };
}

export interface TotalChange {
  delta: number | null;
  percent: number | null;
  current: number | null;
}

export function totalChange(points: readonly MetricPoint[]): TotalChange {
  const delta = seriesDelta(points);
  if (delta.current === null || delta.first === null) return { delta: null, percent: null, current: delta.current };
  return { delta: delta.current - delta.first, percent: delta.percent, current: delta.current };
}

export interface GitView {
  branch: string | null;
  path: string | null;
  files: Measured<number>;
  insertions: Measured<number>;
  deletions: Measured<number>;
  dirty: Measured<boolean>;
}

/** Attribution is display-only; masking never mutates the snapshot. */
export function gitView(
  worktree: Worktree | null,
  privacyMode: boolean,
  index: number,
): GitView | null {
  if (!worktree) return null;
  return {
    branch: maskWorktreeLabel(worktree.branch.value, index, privacyMode),
    path: maskPath(worktree.rootPath, privacyMode),
    files: worktree.changedFiles,
    insertions: worktree.insertions,
    deletions: worktree.deletions,
    dirty: worktree.dirty,
  };
}

export interface RelationshipNode {
  agent: AgentInstance;
  index: number;
  children: RelationshipNode[];
}

/**
 * Parent/child tree from `parentAgentId`. Agents without a reported parent are
 * roots, so a flat list is rendered plainly instead of inventing a hierarchy.
 */
export function relationshipTree(
  agents: readonly AgentInstance[],
  maxDepth = 4,
): RelationshipNode[] {
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  const indexById = new Map(agents.map((agent, index) => [agent.id, index]));
  const childrenByParent = new Map<string, AgentInstance[]>();
  for (const agent of agents) {
    const parentId = agent.parentAgentId;
    if (!parentId || !byId.has(parentId)) continue;
    const list = childrenByParent.get(parentId);
    if (list) list.push(agent);
    else childrenByParent.set(parentId, [agent]);
  }

  function build(agent: AgentInstance, depth: number, visited: ReadonlySet<string>): RelationshipNode {
    const nextVisited = new Set(visited);
    nextVisited.add(agent.id);
    const children: RelationshipNode[] = [];
    if (depth < maxDepth) {
      for (const child of childrenByParent.get(agent.id) ?? []) {
        if (nextVisited.has(child.id)) continue;
        children.push(build(child, depth + 1, nextVisited));
      }
    }
    return { agent, index: indexById.get(agent.id) ?? 0, children };
  }

  const roots = agents
    .filter((agent) => !agent.parentAgentId || !byId.has(agent.parentAgentId))
    .map((agent) => build(agent, 0, new Set<string>()));

  // Malformed parent data (a cycle or a self-parent) never reaches a root above,
  // so append every agent unreachable from the roots as a flat extra root instead
  // of letting it vanish from the graph. Agents merely cut off by maxDepth stay
  // truncated, as before.
  const reachable = new Set<string>();
  const queue = agents.filter((agent) => !agent.parentAgentId || !byId.has(agent.parentAgentId));
  for (let index = 0; index < queue.length; index += 1) {
    const agent = queue[index]!;
    if (reachable.has(agent.id)) continue;
    reachable.add(agent.id);
    for (const child of childrenByParent.get(agent.id) ?? []) queue.push(child);
  }
  const visited = new Set<string>();
  const collect = (node: RelationshipNode): void => {
    visited.add(node.agent.id);
    for (const child of node.children) collect(child);
  };
  for (const agent of agents) {
    if (reachable.has(agent.id) || visited.has(agent.id)) continue;
    const extra = build(agent, 0, new Set<string>());
    collect(extra);
    roots.push(extra);
  }
  return roots;
}

export function reviewerIds(tasks: readonly Task[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const task of tasks) {
    for (const review of task.reviews ?? []) {
      if (review.reviewerAgentId) ids.add(review.reviewerAgentId);
    }
  }
  return ids;
}

const BLOCKED_HINT_MS = 10 * 60 * 1000;
const EMPTY_BLOCK_TIMES: Readonly<Record<string, number>> = {};

let cachedBlockEvents: readonly NormalizedEvent[] | null = null;
let cachedBlockTimes: Readonly<Record<string, number>> = EMPTY_BLOCK_TIMES;

/**
 * Latest `task.blocked` observation time per task, cached by event-batch identity so
 * a re-render never rescans the bounded event ring for the same batch.
 */
export function blockedTaskTimes(events: readonly NormalizedEvent[]): Readonly<Record<string, number>> {
  if (events === cachedBlockEvents) return cachedBlockTimes;
  cachedBlockEvents = events;
  const times: Record<string, number> = {};
  for (const event of events) {
    if (event.type !== 'task.blocked' || !event.taskId) continue;
    const parsed = Date.parse(event.observedTimestamp);
    if (!Number.isFinite(parsed)) continue;
    if (parsed > (times[event.taskId] ?? 0)) times[event.taskId] = parsed;
  }
  cachedBlockTimes = times;
  return times;
}

/** Store selector: shallow-compareable block times; unrelated batches keep the values. */
export function selectBlockedTaskTimes(state: { events: readonly NormalizedEvent[] }): Readonly<Record<string, number>> {
  return blockedTaskTimes(state.events);
}

/** Bottleneck hints only from real counts or reported block timestamps. */
export function bottleneckFromTimes(
  tasks: readonly Task[],
  blockTimes: Readonly<Record<string, number>>,
  now = Date.now(),
): string | null {
  const reviewing = tasks.filter((task) => task.status === 'reviewing').length;
  if (reviewing >= 3) return `${reviewing} tasks waiting for review`;

  const longBlocked = tasks.filter((task) => {
    if (task.status !== 'blocked') return false;
    const since = blockTimes[task.id];
    return since !== undefined && now - since > BLOCKED_HINT_MS;
  }).length;
  if (longBlocked > 0) {
    return `${longBlocked} task${longBlocked === 1 ? '' : 's'} blocked for more than 10 minutes`;
  }
  return null;
}

export function bottleneck(
  tasks: readonly Task[],
  events: readonly NormalizedEvent[],
  now = Date.now(),
): string | null {
  return bottleneckFromTimes(tasks, blockedTaskTimes(events), now);
}

/**
 * Worktree pseudonym index: the worktree's position in snapshot.worktrees, matching
 * the task list and Git panel. An event with no resolvable worktree falls back to 0.
 */
function worktreePosition(
  event: NormalizedEvent,
  worktreeIndex?: ReadonlyMap<string, number>,
): number {
  if (!event.worktreeId || !worktreeIndex) return 0;
  return worktreeIndex.get(event.worktreeId) ?? 0;
}

/** Metadata-only detail line; prompts, responses and tool output never appear here. */
export function eventDetail(
  event: NormalizedEvent,
  privacyMode = false,
  worktreeIndex?: ReadonlyMap<string, number>,
): string | null {
  switch (event.type) {
    case 'tool.started':
    case 'tool.completed':
    case 'tool.failed': {
      const parts = [event.payload.tool];
      if (!privacyMode && event.payload.summary) parts.push(event.payload.summary);
      if (event.payload.durationMs !== undefined) {
        const duration = formatDuration(event.payload.durationMs);
        if (duration) parts.push(duration);
      }
      return parts.join(' · ');
    }
    case 'task.assigned':
    case 'task.started':
    case 'task.updated':
    case 'task.blocked':
    case 'task.completed':
    case 'task.failed': {
      const parts: string[] = [];
      if (event.payload.stage) parts.push(`Stage: ${maskTaskText(event.payload.stage, privacyMode)}`);
      if (!privacyMode && event.payload.reason) parts.push(event.payload.reason);
      return parts.length ? parts.join(' · ') : null;
    }
    case 'review.requested':
    case 'review.passed':
    case 'review.rejected': {
      const parts: string[] = [];
      if (event.payload.stage) parts.push(`Stage: ${maskTaskText(event.payload.stage, privacyMode)}`);
      if (!privacyMode && event.payload.summary) parts.push(event.payload.summary);
      return parts.length ? parts.join(' · ') : null;
    }
    case 'git.changed': {
      const parts: string[] = [];
      const branch = maskWorktreeLabel(
        event.payload.branch,
        worktreePosition(event, worktreeIndex),
        privacyMode,
      );
      if (branch) parts.push(branch);
      if (event.payload.changedFiles !== null) parts.push(`${event.payload.changedFiles} files`);
      if (event.payload.insertions !== null) parts.push(`+${event.payload.insertions}`);
      if (event.payload.deletions !== null) parts.push(`−${event.payload.deletions}`);
      return parts.length ? parts.join(' · ') : null;
    }
    case 'adapter.health': {
      if (privacyMode) return `Adapter ${event.payload.status}`;
      return event.payload.reason ?? `Adapter ${event.payload.status}`;
    }
    case 'process.resource': {
      const parts: string[] = [];
      if (event.payload.cpuPercent !== null) parts.push(`CPU ${event.payload.cpuPercent.toFixed(0)}%`);
      if (event.payload.gpuPercent !== null) parts.push(`GPU ${event.payload.gpuPercent.toFixed(0)}%`);
      return parts.length ? parts.join(' · ') : null;
    }
    case 'agent.status':
    case 'agent.started':
    case 'agent.idle':
    case 'agent.stopped': {
      if (privacyMode) return null;
      return event.payload.activity ?? null;
    }
    default:
      return null;
  }
}

/**
 * Privacy mode must hide free-text task titles and review summaries from the feed,
 * and mask git branches the same way the Git panel does.
 */
function redactEvent(
  event: NormalizedEvent,
  worktreeIndex?: ReadonlyMap<string, number>,
): NormalizedEvent {
  switch (event.type) {
    case 'task.assigned':
    case 'task.started':
    case 'task.updated':
    case 'task.blocked':
    case 'task.completed':
    case 'task.failed': {
      const { title: _title, reason: _reason, ...payload } = event.payload;
      return { ...event, payload };
    }
    case 'review.requested':
    case 'review.passed':
    case 'review.rejected': {
      const { summary: _summary, stage: _stage, ...payload } = event.payload;
      return { ...event, payload };
    }
    case 'adapter.health': {
      const { reason: _reason, ...payload } = event.payload;
      return { ...event, payload };
    }
    case 'agent.started':
    case 'agent.status':
    case 'agent.idle':
    case 'agent.stopped': {
      const { activity: _activity, ...payload } = event.payload;
      return { ...event, payload };
    }
    case 'git.changed': {
      return {
        ...event,
        payload: {
          ...event.payload,
          branch: maskWorktreeLabel(
            event.payload.branch,
            worktreePosition(event, worktreeIndex),
            true,
          ),
        },
      };
    }
    case 'alert.raised': {
      return { ...event, payload: { ...event.payload, title: PRIVACY_PLACEHOLDER } };
    }
    default:
      return event;
  }
}

export interface EventRow {
  id: string;
  time: string;
  text: string;
  category: TimelineCategory;
  tag: EventTag;
  detail: string | null;
}

export function eventRows(
  events: readonly NormalizedEvent[],
  agentId: string,
  agents: readonly AgentInstance[],
  privacyMode: boolean,
  category: TimelineCategory | 'all',
  worktreeIndex?: ReadonlyMap<string, number>,
  limit = 30,
): EventRow[] {
  const index = new Map(agents.map((agent, position) => [agent.id, { agent, index: position }]));
  return events
    .filter((event) => event.agentId === agentId && isFeedEvent(event))
    .filter((event) => category === 'all' || eventCategory(event.type) === category)
    .slice(-limit)
    .reverse()
    .map((event) => {
      const display = privacyMode ? redactEvent(event, worktreeIndex) : event;
      return {
        id: event.eventId,
        time: eventTime(event),
        text: eventSummary(display, index, privacyMode),
        category: eventCategory(event.type),
        tag: eventTag(event),
        detail: eventDetail(event, privacyMode, worktreeIndex),
      };
    });
}
