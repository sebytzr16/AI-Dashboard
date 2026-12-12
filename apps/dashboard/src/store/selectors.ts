import type {
  AgentGroup, AgentInstance, AgentRole, AgentStatus, DashboardPanel, DashboardSnapshot, Id, LatencyStats, MetricRollup,
  MetricSample, MetricScope, OverviewPanelCount, PanelSlot, PanelTarget, Project, Quality,
} from '@aidash/contracts';
import {
  DEFAULT_AGENT_ROLES, DEFAULT_OVERVIEW_PANEL_COUNT, PANEL_SLOT_VALUES, catalogIntegrationId,
} from '@aidash/contracts';
import { readLatencyStats } from './latency';
import type { ConnectionState, DashboardStore } from './index';
import type { MetricPoint } from './metrics';
import { METRIC_NAMES, seriesKey } from './metrics';
import { PRIVACY_PLACEHOLDER, maskProjectName } from './privacy';

const EMPTY_POINTS: readonly MetricPoint[] = [];
const EMPTY_AGENTS: readonly AgentInstance[] = [];
const EMPTY_GROUPS: readonly AgentGroup[] = [];
const BUSY_STATUSES: ReadonlySet<AgentStatus> = new Set(['active', 'awaiting_tool', 'awaiting_other_agent']);
const LIVE_STATUSES: ReadonlySet<AgentStatus> = new Set([
  'connecting', 'active', 'awaiting_tool', 'awaiting_other_agent', 'blocked',
]);
const FINISHED_STATUSES: ReadonlySet<AgentStatus> = new Set(['completed', 'failed', 'cancelled', 'stale']);
const HYSTERESIS_MS = 4_000;
/** A finished panel target keeps its pinned slot this long so the user sees it complete. */
const FINISHED_PANEL_GRACE_MS = 30_000;

const QUALITY_RANK: Readonly<Record<Quality, number>> = {
  exact: 0, derived: 1, estimated: 2, stale: 3, unavailable: 4,
};

/** Worst measured quality wins: a group is only as trustworthy as its weakest member. */
function worstQuality(left: Quality, right: Quality): Quality {
  return QUALITY_RANK[left] >= QUALITY_RANK[right] ? left : right;
}

export type ConnectionPillStatus = ConnectionState | 'demo';

export interface ConnectionPill {
  status: ConnectionPillStatus;
  label: string;
}

/**
 * Top-bar connection pill. Demo snapshots are not a live connection even though the
 * websocket is connected, so they get their own iris "Demo" state.
 */
export function connectionPill(connection: ConnectionState, mode: string | null | undefined): ConnectionPill {
  if (connection === 'connected' && mode === 'demo') return { status: 'demo', label: 'Demo' };
  switch (connection) {
    case 'connected': return { status: 'connected', label: 'Live' };
    case 'connecting': return { status: 'connecting', label: 'Connecting' };
    case 'reconnecting': return { status: 'reconnecting', label: 'Reconnecting' };
    default: return { status: 'disconnected', label: 'Offline' };
  }
}

/**
 * Dashboard-side pipeline percentiles (send→receive, receive→paint). The host
 * owns source→ingest and ingest→send and reports them via GET /api/v1/diagnostics,
 * so those two stages stay empty here instead of being guessed from adapter
 * timestamps. The recorder memoizes its result, so the returned object is stable
 * until a new sample is recorded — safe to use as a store selector. The store
 * bumps `latencyRevision` on every recorded batch, which is what re-runs a
 * `useDashboard(selectLatencyStats)` subscriber with fresh stats.
 */
export function selectLatencyStats(_state?: DashboardStore): LatencyStats {
  return readLatencyStats();
}

const PROJECT_ACRONYMS = new Set(['ai', 'api', 'ci', 'cd', 'cpu', 'db', 'gpu', 'id', 'llm', 'ui', 'ux']);

/** Readable fallback for demo project ids that only carry a slug as their name. */
function humanizeProjectId(projectId: string): string {
  const tail = projectId.split(':').filter(Boolean).pop() ?? projectId;
  const words = tail.split(/[-_]+/).filter(Boolean);
  if (words.length === 0) return projectId;
  return words
    .map((word) => (PROJECT_ACRONYMS.has(word.toLowerCase())
      ? word.toUpperCase()
      : `${word.charAt(0).toUpperCase()}${word.slice(1)}`))
    .join(' ');
}

/**
 * One project label for the top-bar switcher and the Performance chips. The snapshot's
 * project name wins; a project whose stored name is still its raw id (the demo source)
 * falls back to a readable slug, and a missing project keeps its id.
 */
export function projectDisplayName(
  projectId: string,
  projects: readonly Project[],
  privacyMode: boolean,
): string {
  const index = projects.findIndex((project) => project.id === projectId);
  if (index < 0) return privacyMode ? PRIVACY_PLACEHOLDER : projectId;
  const project = projects[index];
  if (!project) return privacyMode ? PRIVACY_PLACEHOLDER : projectId;
  const name = project.name && project.name !== project.id
    ? project.name
    : humanizeProjectId(project.id);
  return maskProjectName(name, index, privacyMode);
}

/** Latest cost sample per WorkSession, cached by the samples array identity. */
const costSampleCache = new WeakMap<readonly MetricSample[], Map<string, MetricSample | null>>();

export interface ResolvedPanel {
  slot: PanelSlot;
  panelId: Id;
  target: PanelTarget | null;
  /** True when the target comes from a saved pin rather than auto-assignment. */
  pinned: boolean;
}

export interface ContextUsage {
  used: number;
  max: number;
  percent: number;
  quality: Quality;
}

export interface MetricSummary {
  value: number | null;
  quality: Quality;
}

/** Member-derived totals for a group panel: host group rollup when present, else member sums. */
export interface GroupAggregate {
  totalTokens: MetricSummary;
  tokensPerSecond: MetricSummary;
  context: ContextUsage | null;
}

/** Estimated cost published as a metric sample by the host (demo price table). */
export interface CostEstimate {
  amount: number;
  currency: string;
  quality: Quality;
  asOf?: string;
  note?: string;
}

export function isBusyStatus(status: AgentStatus): boolean {
  return BUSY_STATUSES.has(status);
}

/**
 * True while the agent is still doing work in this WorkSession. Finished, idle,
 * unknown or disconnected agents are historical and never take an automatic panel
 * ahead of a live one. A future host `effectiveStatus` would replace the status
 * check in this one place.
 */
export function isLiveStatus(status: AgentStatus): boolean {
  return LIVE_STATUSES.has(status);
}

export type AgentRoleLabel = 'Orchestrator' | 'Worker' | 'Reviewer' | 'Subagent';

export interface AgentRoleSettings {
  agentRoles?: Readonly<Record<string, AgentRole>> | null;
}

/**
 * The integration a connection belongs to; agent ids carry it before the first
 * colon. Adapter ids resolve to their catalog id, because settings and the host
 * snapshot are keyed on the catalog id (`claude`, not the `claude-code` adapter).
 */
export function agentIntegrationId(
  snapshot: Pick<DashboardSnapshot, 'connections'> | null,
  agent: Pick<AgentInstance, 'connectionId' | 'id'>,
): string | null {
  const connection = snapshot?.connections.find((candidate) => candidate.id === agent.connectionId);
  const integrationId = connection?.integrationId ?? agent.id.split(':')[0];
  return integrationId ? catalogIntegrationId(integrationId) : null;
}

/**
 * Card role for one agent. A child of another agent is always a Subagent; every
 * other agent uses the configured role for its integration, and `none` renders
 * no chip at all.
 */
export function agentRole(
  agent: Pick<AgentInstance, 'parentAgentId'>,
  integrationId: string | null | undefined,
  settings?: AgentRoleSettings | null,
): AgentRoleLabel | null {
  if (agent.parentAgentId) return 'Subagent';
  const roles = settings?.agentRoles ?? DEFAULT_AGENT_ROLES;
  const catalogId = integrationId ? catalogIntegrationId(integrationId) : null;
  const configured = (catalogId ? roles[catalogId] : undefined) ?? 'none';
  switch (configured) {
    case 'orchestrator': return 'Orchestrator';
    case 'worker': return 'Worker';
    case 'reviewer': return 'Reviewer';
    default: return null;
  }
}

export function findRollup(
  snapshot: DashboardSnapshot | null,
  kind: MetricScope['kind'],
  id: Id,
): MetricRollup | null {
  if (!snapshot) return null;
  return snapshot.rollups.find((rollup) => rollup.scope.kind === kind && rollup.scope.id === id) ?? null;
}

export function workSessionRollup(state: DashboardStore): MetricRollup | null {
  const workSessionId = state.snapshot?.workSession?.id;
  if (!workSessionId) return null;
  return findRollup(state.snapshot, 'workSession', workSessionId);
}

export function selectActiveAgentCount(state: DashboardStore): number {
  return (state.snapshot?.agents ?? []).filter((agent) => isBusyStatus(agent.effectiveStatus ?? agent.status)).length;
}

export function selectAgents(state: DashboardStore): AgentInstance[] {
  const agents = state.snapshot?.agents ?? [];
  return state.projectId ? agents.filter((agent) => agent.projectId === state.projectId) : [...agents];
}

export function selectGroups(state: DashboardStore): AgentGroup[] {
  return [...(state.snapshot?.groups ?? [])];
}

export function selectAgent(state: DashboardStore, agentId: Id): AgentInstance | null {
  return state.snapshot?.agents.find((agent) => agent.id === agentId) ?? null;
}

export function selectGroup(state: DashboardStore, groupId: Id): AgentGroup | null {
  return state.snapshot?.groups.find((group) => group.id === groupId) ?? null;
}

export function selectGroupMembers(state: DashboardStore, groupId: Id): AgentInstance[] {
  const group = selectGroup(state, groupId);
  if (!group) return [];
  const members = new Map((state.snapshot?.agents ?? []).map((agent) => [agent.id, agent]));
  return group.agentIds.flatMap((id) => {
    const agent = members.get(id);
    return agent ? [agent] : [];
  });
}

export type SwarmGroupKind = 'group' | 'parent' | 'ungrouped';

/** One heading in the all-agents drawer: an explicit group, a parent's children, or the rest. */
export interface SwarmGroup {
  kind: SwarmGroupKind;
  id: Id;
  /** Parent agent id for `parent` groups, otherwise null. */
  parentId: Id | null;
  /** Raw, unmasked group/parent label; the view applies privacy masking. */
  label: string | null;
  members: readonly AgentInstance[];
  /** Members whose effective status is busy. */
  busyCount: number;
  /** Newest member observation in ms; -Infinity when no member reports activity. */
  activityMs: number;
}

export interface SwarmGrouping {
  groups: readonly SwarmGroup[];
  total: number;
}

export const EMPTY_SWARM_GROUPING: SwarmGrouping = { groups: [], total: 0 };
const SWARM_GROUP_KIND_RANK: Readonly<Record<SwarmGroupKind, number>> = { group: 0, parent: 1, ungrouped: 2 };

/** Latest evidence of work: reported liveness beats the coarse lastObservedAt. */
export function agentActivityMs(agent: Pick<AgentInstance, 'liveness' | 'lastObservedAt'>): number {
  const raw = agent.liveness?.lastEventAt ?? agent.lastObservedAt;
  const parsed = raw ? Date.parse(raw) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function swarmStatusRank(agent: AgentInstance): number {
  const status = agent.effectiveStatus ?? agent.status;
  if (isBusyStatus(status)) return 0;
  if (status === 'connecting') return 1;
  if (status === 'blocked') return 2;
  if (status === 'failed') return 3;
  if (status === 'stale') return 4;
  if (status === 'unknown') return 5;
  if (status === 'idle') return 6;
  if (status === 'completed') return 7;
  return 8;
}

function compareActivityDesc(left: AgentInstance, right: AgentInstance): number {
  const leftMs = agentActivityMs(left);
  const rightMs = agentActivityMs(right);
  if (leftMs === rightMs) return 0;
  return leftMs > rightMs ? -1 : 1;
}

/** Busy work first, then newest activity, then a stable id tiebreak. */
function compareSwarmMembers(left: AgentInstance, right: AgentInstance): number {
  const rank = swarmStatusRank(left) - swarmStatusRank(right);
  if (rank !== 0) return rank;
  const activity = compareActivityDesc(left, right);
  if (activity !== 0) return activity;
  return left.id.localeCompare(right.id);
}

function compareSwarmGroups(left: SwarmGroup, right: SwarmGroup): number {
  if (left.busyCount !== right.busyCount) return right.busyCount - left.busyCount;
  if (left.activityMs !== right.activityMs) return left.activityMs > right.activityMs ? -1 : 1;
  const kind = SWARM_GROUP_KIND_RANK[left.kind] - SWARM_GROUP_KIND_RANK[right.kind];
  if (kind !== 0) return kind;
  return left.id.localeCompare(right.id);
}

function makeSwarmGroup(
  kind: SwarmGroupKind,
  id: Id,
  parentId: Id | null,
  label: string | null,
  members: readonly AgentInstance[],
): SwarmGroup {
  const sorted = [...members].sort(compareSwarmMembers);
  let busyCount = 0;
  let activityMs = Number.NEGATIVE_INFINITY;
  for (const member of sorted) {
    if (isBusyStatus(member.effectiveStatus ?? member.status)) busyCount += 1;
    const observed = agentActivityMs(member);
    if (observed > activityMs) activityMs = observed;
  }
  return { kind, id, parentId, label, members: sorted, busyCount, activityMs };
}

function computeSwarmGrouping(
  agents: readonly AgentInstance[],
  groups: readonly AgentGroup[],
): SwarmGrouping {
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  const assigned = new Set<Id>();
  const result: SwarmGroup[] = [];

  for (const group of groups) {
    const members: AgentInstance[] = [];
    for (const id of group.agentIds) {
      if (assigned.has(id)) continue;
      const agent = byId.get(id);
      if (!agent) continue;
      assigned.add(id);
      members.push(agent);
    }
    if (members.length > 0) result.push(makeSwarmGroup('group', group.id, null, group.name, members));
  }

  const children = new Map<Id, AgentInstance[]>();
  for (const agent of agents) {
    if (assigned.has(agent.id) || !agent.parentAgentId) continue;
    const parentId = agent.parentAgentId;
    if (!byId.has(parentId)) continue;
    assigned.add(agent.id);
    const bucket = children.get(parentId);
    if (bucket) bucket.push(agent);
    else children.set(parentId, [agent]);
  }
  for (const [parentId, members] of children) {
    const parent = byId.get(parentId);
    // Keep the parent beside its swarm unless an explicit group already claims it.
    if (parent && !assigned.has(parent.id)) {
      assigned.add(parent.id);
      members.push(parent);
    }
    result.push(makeSwarmGroup('parent', parentId, parentId, parent?.name ?? parentId, members));
  }

  const ungrouped = agents.filter((agent) => !assigned.has(agent.id));
  if (ungrouped.length > 0) result.push(makeSwarmGroup('ungrouped', 'ungrouped', null, null, ungrouped));

  result.sort(compareSwarmGroups);
  return { groups: result, total: agents.length };
}

/** Grouping cached by snapshot array identity, so one store batch costs one pass. */
const swarmGroupingCache = new WeakMap<readonly AgentInstance[], WeakMap<readonly AgentGroup[], SwarmGrouping>>();

/**
 * All agents exactly once, grouped by explicit group then parent then the remainder.
 * Stable references keep a zustand selector from re-rendering when only metrics change.
 */
export function swarmGrouping(
  agents: readonly AgentInstance[],
  groups: readonly AgentGroup[],
): SwarmGrouping {
  let byGroups = swarmGroupingCache.get(agents);
  if (!byGroups) {
    byGroups = new WeakMap();
    swarmGroupingCache.set(agents, byGroups);
  }
  const cached = byGroups.get(groups);
  if (cached) return cached;
  const grouping = computeSwarmGrouping(agents, groups);
  byGroups.set(groups, grouping);
  return grouping;
}

export function selectSwarmGrouping(state: Pick<DashboardStore, 'snapshot'>): SwarmGrouping {
  const snapshot = state.snapshot;
  if (!snapshot) return EMPTY_SWARM_GROUPING;
  return swarmGrouping(snapshot.agents ?? EMPTY_AGENTS, snapshot.groups ?? EMPTY_GROUPS);
}

export function selectAgentSeries(state: DashboardStore, agentId: Id): readonly MetricPoint[] {
  return state.series[seriesKey('agent', agentId, METRIC_NAMES.tokensPerSecond)] ?? EMPTY_POINTS;
}

export function selectGroupSeries(state: DashboardStore, groupId: Id): readonly MetricPoint[] {
  const direct = state.series[seriesKey('group', groupId, METRIC_NAMES.tokensPerSecond)];
  if (direct) return direct;
  // The host aggregates at agent granularity; sum member agent series per bucket.
  const group = selectGroup(state, groupId);
  if (!group) return EMPTY_POINTS;
  const byTime = new Map<number, number>();
  for (const agentId of group.agentIds) {
    const points = state.series[seriesKey('agent', agentId, METRIC_NAMES.tokensPerSecond)];
    if (!points) continue;
    for (const point of points) byTime.set(point.t, (byTime.get(point.t) ?? 0) + point.v);
  }
  if (byTime.size === 0) return EMPTY_POINTS;
  return [...byTime].map(([t, v]) => ({ t, v })).sort((left, right) => left.t - right.t);
}

export function selectWorkSessionSeries(
  state: DashboardStore,
  metric: string = METRIC_NAMES.tokensPerSecond,
): readonly MetricPoint[] {
  const workSessionId = state.snapshot?.workSession?.id;
  if (!workSessionId) return EMPTY_POINTS;
  return state.series[seriesKey('workSession', workSessionId, metric)] ?? EMPTY_POINTS;
}

function lastSeriesValue(points: readonly MetricPoint[]): number | null {
  for (let index = points.length - 1; index >= 0; index -= 1) {
    const value = points[index]?.v;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return null;
}

/**
 * Newest WorkSession cost sample. Components subscribe to the sample (stable
 * reference) and read fields during render; `selectWorkSessionCost` wraps it for
 * non-React consumers and tests.
 */
export function selectWorkSessionCostSample(state: DashboardStore): MetricSample | null {
  const workSessionId = state.snapshot?.workSession?.id ?? null;
  const cacheKey = workSessionId ?? '';
  let bySession = costSampleCache.get(state.samples);
  if (!bySession) {
    bySession = new Map();
    costSampleCache.set(state.samples, bySession);
  } else if (bySession.has(cacheKey)) {
    return bySession.get(cacheKey) ?? null;
  }
  let best: MetricSample | null = null;
  for (const sample of state.samples) {
    if (sample.metric !== METRIC_NAMES.cost || sample.scope.kind !== 'workSession') continue;
    if (workSessionId !== null && sample.scope.id !== workSessionId) continue;
    const amount = sample.measurement.value;
    if (amount === null || !Number.isFinite(amount)) continue;
    if (best && best.periodEnd >= sample.periodEnd) continue;
    best = sample;
  }
  bySession.set(cacheKey, best);
  return best;
}

/** Latest WorkSession cost estimate; the host publishes it with quality `estimated`. */
export function selectWorkSessionCost(state: DashboardStore): CostEstimate | null {
  const sample = selectWorkSessionCostSample(state);
  if (!sample) return null;
  const amount = sample.measurement.value;
  if (amount === null || !Number.isFinite(amount)) return null;
  const note = sample.assumptions ?? sample.measurement.note;
  return {
    amount,
    currency: sample.currency ?? 'USD',
    quality: sample.measurement.quality,
    asOf: sample.periodEnd,
    ...(note ? { note } : {}),
  };
}

/**
 * Group tokens. The host group rollup already skips members covered by an
 * inclusive ancestor, so prefer it; only sum member rollups when it is missing.
 * A member with an unknown total makes the whole group unavailable, never zero.
 */
function groupTotalTokens(
  groupRollup: MetricRollup | undefined,
  memberIds: readonly Id[],
  rollups: ReadonlyMap<string, MetricRollup>,
): MetricSummary {
  const rolled = groupRollup?.totalTokens;
  if (rolled && rolled.value !== null && rolled.quality !== 'unavailable') {
    return { value: rolled.value, quality: rolled.quality };
  }
  if (memberIds.length === 0) return { value: null, quality: 'unavailable' };
  let sum = 0;
  let quality: Quality = 'exact';
  for (const id of memberIds) {
    const measured = rollups.get(`agent:${id}`)?.totalTokens;
    if (!measured || measured.value === null || measured.quality === 'unavailable') {
      return { value: null, quality: 'unavailable' };
    }
    sum += measured.value;
    quality = worstQuality(quality, measured.quality);
  }
  return { value: sum, quality };
}

/**
 * Group totals built from member agents. Token totals come from the host group
 * rollup when it exists (so inclusive ancestors are not counted twice), rates are
 * summed over members and context is only averaged when every member reports both
 * sides of the ratio. Quality is the worst member measurement, never a hard-coded
 * `derived`.
 */
export function groupAggregate(
  state: Pick<DashboardStore, 'snapshot' | 'series'>,
  groupId: Id,
): GroupAggregate {
  const snapshot = state.snapshot;
  const group = (snapshot?.groups ?? []).find((candidate) => candidate.id === groupId) ?? null;
  if (!group) {
    return {
      totalTokens: { value: null, quality: 'unavailable' },
      tokensPerSecond: { value: null, quality: 'unavailable' },
      context: null,
    };
  }

  const agentIds = new Set((snapshot?.agents ?? []).map((agent) => agent.id));
  const memberCount = group.agentIds.length;
  const memberIds = group.agentIds.filter((id) => agentIds.has(id));
  const rollups = new Map<string, MetricRollup>(
    (snapshot?.rollups ?? []).map((rollup) => [`${rollup.scope.kind}:${rollup.scope.id}`, rollup]),
  );
  const totalTokens = groupTotalTokens(rollups.get(`group:${group.id}`), memberIds, rollups);

  let rate = 0;
  let rateCount = 0;
  let rateQuality: Quality = 'exact';
  let usedSum = 0;
  let maxSum = 0;
  let contextCount = 0;
  let contextQuality: Quality = 'exact';

  for (const id of memberIds) {
    const rollup = rollups.get(`agent:${id}`);
    const seriesRate = lastSeriesValue(state.series[seriesKey('agent', id, METRIC_NAMES.tokensPerSecond)] ?? EMPTY_POINTS);
    const rollupRate = rollup?.tokensPerSecond.value ?? null;
    const memberRate = seriesRate ?? rollupRate;
    if (memberRate !== null) {
      rate += memberRate;
      rateCount += 1;
      const rollupQuality = rollup?.tokensPerSecond.quality;
      rateQuality = worstQuality(
        rateQuality,
        rollupQuality && rollupQuality !== 'unavailable' ? rollupQuality : 'derived',
      );
    }
    const context = contextFromRollup(rollup ?? null);
    if (context) {
      usedSum += context.used;
      maxSum += context.max;
      contextCount += 1;
      contextQuality = worstQuality(contextQuality, context.quality);
    }
  }

  // A member the group declares but the snapshot no longer lists is unreported, not zero.
  const rateKnown = memberCount > 0 && rateCount === memberCount;
  // A partial average would present three of five members as the whole group, so the
  // group context stays unavailable until every declared member reports used and capacity.
  const context: ContextUsage | null = memberCount > 0 &&
    contextCount === memberCount && maxSum > 0
    ? {
        used: usedSum / contextCount,
        max: maxSum / contextCount,
        percent: Math.min(100, (usedSum / maxSum) * 100),
        quality: contextQuality,
      }
    : null;

  return {
    totalTokens,
    tokensPerSecond: {
      value: rateKnown ? rate : null,
      quality: rateKnown ? rateQuality : 'unavailable',
    },
    context,
  };
}

export function selectGroupAggregate(state: DashboardStore, groupId: Id): GroupAggregate {
  return groupAggregate(state, groupId);
}

/** Context ratio is only reported when both sides are measured and the capacity is usable. */
export function contextFromRollup(rollup: MetricRollup | null): ContextUsage | null {
  if (!rollup) return null;
  const used = rollup.contextUsedTokens;
  const max = rollup.contextMaxTokens;
  const usedValue = used.value;
  const maxValue = max.value;
  if (usedValue === null || maxValue === null || maxValue <= 0 || usedValue < 0) return null;
  if (used.quality === 'unavailable' || max.quality === 'unavailable') return null;
  const quality = QUALITY_RANK[used.quality] >= QUALITY_RANK[max.quality] ? used.quality : max.quality;
  return {
    used: usedValue,
    max: maxValue,
    percent: Math.min(100, (usedValue / maxValue) * 100),
    quality,
  };
}

const ORCHESTRATOR_WINDOW_MS = 10 * 60 * 1000;
const RECENT_BUSY_WINDOW_MS = 2 * 60 * 1000;
const RATE_FRESH_WINDOW_MS = 2 * 60 * 1000;

function observedAtMs(agent: AgentInstance): number {
  const parsed = agent.lastObservedAt ? Date.parse(agent.lastObservedAt) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function observedWithin(agent: AgentInstance, nowMs: number, windowMs: number): boolean {
  if (!Number.isFinite(nowMs)) return false;
  const observed = observedAtMs(agent);
  if (!Number.isFinite(observed)) return false;
  // A timestamp ahead of the host clock is not evidence of recent activity.
  const age = nowMs - observed;
  return age >= 0 && age <= windowMs;
}

/**
 * A rollup rate is only a live signal while its asOf is fresh; a finished agent
 * keeps publishing its last rate long after it stopped working.
 */
function freshRate(agent: AgentInstance, rollups: Map<string, MetricRollup>, nowMs: number): number {
  const measured = rollups.get(`agent:${agent.id}`)?.tokensPerSecond;
  const value = measured?.value;
  if (value === null || value === undefined || !Number.isFinite(value)) return 0;
  // A timestamped rate older than the recent window is a finished agent's last
  // rate, not a live signal. Older payloads without asOf keep their derived rate.
  const asOfRaw = measured?.asOf;
  if (asOfRaw !== undefined) {
    const asOf = Date.parse(asOfRaw);
    if (!Number.isFinite(nowMs) || !Number.isFinite(asOf)) return 0;
    // A rate timestamped in the future cannot stay fresh forever on a skewed clock.
    const age = nowMs - asOf;
    if (age < 0 || age > RATE_FRESH_WINDOW_MS) return 0;
  }
  return value;
}

/**
 * Auto-slot priority: orchestrators first, then agents that are provably working
 * now. A rate whose asOf is stale never lifts a finished agent above a runner.
 */
function autoRank(
  agent: AgentInstance,
  snapshot: DashboardSnapshot,
  roles: Readonly<Record<string, AgentRole>>,
  nowMs: number,
): number {
  const role = agentRole(agent, agentIntegrationId(snapshot, agent), { agentRoles: roles });
  const busy = isBusyStatus(agent.effectiveStatus ?? agent.status);
  if (role === 'Orchestrator' && (busy || observedWithin(agent, nowMs, ORCHESTRATOR_WINDOW_MS))) return 0;
  if (busy && observedWithin(agent, nowMs, RECENT_BUSY_WINDOW_MS)) return 1;
  if (busy) return 2;
  return 3;
}

interface GroupCandidate {
  group: AgentGroup;
  parentId: Id | null;
  workers: number;
  live: number;
}

/** One automatic panel target: a live team or a single agent, with its ranking key. */
export interface AutoCandidate {
  target: PanelTarget;
  kind: 'agent' | 'group';
  /** Live members: one for a live agent, the live member count for a group. */
  score: number;
  live: boolean;
  /** A live orchestrator: gets the first slot through `idealTargets`, not the shared sort. */
  reserved: boolean;
  /** Shared ranking score for everything else; historical candidates score zero. */
  effectiveScore: number;
  activityMs: number;
  tieRate: number;
  /** Agents this target already represents; a group covers its members. */
  coveredIds: readonly Id[];
}

/**
 * A group panel is only useful when the parent really coordinates workers. One
 * child is a wrapper (a worker group behind an orchestrator), not a team.
 */
function groupCandidates(snapshot: DashboardSnapshot): GroupCandidate[] {
  const byId = new Map(snapshot.agents.map((agent) => [agent.id, agent]));
  const children = new Map<Id, number>();
  for (const agent of snapshot.agents) {
    if (!agent.parentAgentId) continue;
    children.set(agent.parentAgentId, (children.get(agent.parentAgentId) ?? 0) + 1);
  }
  return snapshot.groups
    .map((group) => {
      const parents = new Set<Id | null>(group.agentIds.map((id) => byId.get(id)?.parentAgentId ?? null));
      const [onlyParent] = parents;
      const parentId = parents.size === 1 && onlyParent !== undefined ? onlyParent : null;
      const workers = group.agentIds.filter((id) => (children.get(id) ?? 0) === 0).length;
      const live = group.agentIds.filter((id) => {
        const agent = byId.get(id);
        return agent ? isLiveStatus(agent.effectiveStatus ?? agent.status) : false;
      }).length;
      return { group, parentId, workers, live };
    })
    .filter((candidate) => candidate.workers >= 2);
}

/** Newest last observation across a team, so a quiet group does not outrank a running one. */
function coverageActivity(ids: readonly Id[], agentsById: ReadonlyMap<Id, AgentInstance>): number {
  return ids.reduce((newest, id) => {
    const agent = agentsById.get(id);
    return agent ? Math.max(newest, observedAtMs(agent)) : newest;
  }, Number.NEGATIVE_INFINITY);
}

/**
 * Automatic panel candidates in shown order. A team scores its live members and a
 * live agent scores one, so they compete in a single list. Only live work is a
 * candidate: finished, failed, cancelled and stale agents never take an overview
 * slot, and a team with no live member is never a candidate either.
 */
export function autoPanelCandidates(
  snapshot: DashboardSnapshot,
  agentRoles?: Readonly<Record<string, AgentRole>> | null,
  nowMs: number = Date.parse(snapshot.asOf),
): AutoCandidate[] {
  const roles = agentRoles ?? DEFAULT_AGENT_ROLES;
  const agentsById = new Map(snapshot.agents.map((agent) => [agent.id, agent]));
  const rollups = new Map(snapshot.rollups.map((rollup) => [`${rollup.scope.kind}:${rollup.scope.id}`, rollup]));
  const candidates: AutoCandidate[] = [];

  for (const candidate of groupCandidates(snapshot)) {
    if (candidate.live === 0) continue;
    const parent = candidate.parentId ? agentsById.get(candidate.parentId) : undefined;
    const parentIsOrchestrator = parent
      ? agentRole(parent, agentIntegrationId(snapshot, parent), { agentRoles: roles }) === 'Orchestrator'
      : false;
    const coveredIds = [...candidate.group.agentIds];
    // The group title already represents its parent agent, except an orchestrator
    // parent: the spec wants both its team tile and its own Orchestrator tile.
    if (candidate.parentId && !parentIsOrchestrator) coveredIds.push(candidate.parentId);
    candidates.push({
      target: { kind: 'group', id: candidate.group.id },
      kind: 'group',
      score: candidate.live,
      live: true,
      reserved: false,
      effectiveScore: candidate.live,
      activityMs: coverageActivity(candidate.group.agentIds, agentsById),
      tieRate: 0,
      coveredIds,
    });
  }

  for (const agent of snapshot.agents) {
    // Finished work lives in the timeline and the Recently finished list, never
    // in an overview panel, so it is not a candidate at all.
    if (!isLiveStatus(agent.effectiveStatus ?? agent.status)) continue;
    const rank = autoRank(agent, snapshot, roles, nowMs);
    candidates.push({
      target: { kind: 'agent', id: agent.id },
      kind: 'agent',
      score: 1,
      live: true,
      // A live orchestrator owns the first slot; everyone else joins the shared sort.
      reserved: rank === 0,
      effectiveScore: 1,
      activityMs: observedAtMs(agent),
      tieRate: rank === 1 ? freshRate(agent, rollups, nowMs) : 0,
      coveredIds: [agent.id],
    });
  }

  const originalOrder = new Map(snapshot.agents.map((agent, index) => [agent.id, index]));
  return candidates.sort((left, right) => {
    if (left.effectiveScore !== right.effectiveScore) return right.effectiveScore - left.effectiveScore;
    // Equal scores rank by most recent activity first; throughput only breaks a
    // full recency tie, so a busy older agent cannot jump a newer one.
    if (left.activityMs !== right.activityMs) return right.activityMs > left.activityMs ? 1 : -1;
    if (left.tieRate !== right.tieRate) return right.tieRate - left.tieRate;
    // Teams come before single agents on a full tie; stable order keeps the
    // ranking deterministic between frames.
    if (left.kind !== right.kind) return left.kind === 'group' ? -1 : 1;
    return (originalOrder.get(left.target.id) ?? 0) - (originalOrder.get(right.target.id) ?? 0);
  });
}

function conflictsWithCoverage(candidate: AutoCandidate, covered: ReadonlySet<Id>): boolean {
  return candidate.coveredIds.some((id) => covered.has(id));
}

function addCoverage(covered: Set<Id>, candidate: AutoCandidate): void {
  for (const id of candidate.coveredIds) covered.add(id);
}

function idealTargets(candidates: readonly AutoCandidate[], maxSlots: number): PanelTarget[] {
  const covered = new Set<Id>();
  const targets: PanelTarget[] = [];
  // The live orchestrator owns the first slot explicitly, so a larger live group
  // cannot outscore it into a later slot. Everyone else fills in shared rank order.
  const reserved = maxSlots > 0 ? candidates.find((candidate) => candidate.reserved) : undefined;
  if (reserved) {
    targets.push(reserved.target);
    addCoverage(covered, reserved);
  }
  for (const candidate of candidates) {
    if (targets.length >= maxSlots) break;
    if (candidate === reserved) continue;
    if (conflictsWithCoverage(candidate, covered)) continue;
    targets.push(candidate.target);
    addCoverage(covered, candidate);
  }
  return targets;
}

/**
 * The automatically chosen canvas between frames. `targets` is slot order;
 * `challenges` records when a stronger candidate first outranked the selection,
 * so a swap only happens after it held the lead for the hysteresis window.
 */
export interface PanelSelectionState {
  targets: readonly PanelTarget[];
  challenges: Readonly<Record<string, number>>;
}

function sameTargets(left: readonly PanelTarget[], right: readonly PanelTarget[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((target, index) => {
    const other = right[index];
    return other !== undefined && targetKey(target) === targetKey(other);
  });
}

function sameSelection(left: PanelSelectionState, right: PanelSelectionState): boolean {
  if (!sameTargets(left.targets, right.targets)) return false;
  const leftKeys = Object.keys(left.challenges);
  const rightKeys = Object.keys(right.challenges);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => left.challenges[key] === right.challenges[key]);
}

/**
 * Automatic slot selection with hysteresis: the previous live selection is kept
 * unless a challenger has a strictly higher score continuously for four seconds.
 * A target that stopped being live is released immediately, so a fresh live agent
 * takes a historical target's slot on the next frame. Ties never swap.
 */
export function applyPanelHysteresis(
  candidates: readonly AutoCandidate[],
  previousSelection: PanelSelectionState | null | undefined,
  nowMs: number,
  maxSlots: number = DEFAULT_OVERVIEW_PANEL_COUNT,
): PanelSelectionState {
  const ideal = idealTargets(candidates, maxSlots);
  const byKey = new Map(candidates.map((candidate) => [targetKey(candidate.target), candidate]));
  if (!previousSelection || previousSelection.targets.length === 0) {
    return { targets: ideal, challenges: {} };
  }

  // Keep the previous live targets that still exist. A target that stopped being
  // live is released at once so a live agent can take the slot immediately.
  const selected: PanelTarget[] = [];
  const covered = new Set<Id>();
  for (const target of previousSelection.targets) {
    if (selected.length >= maxSlots) break;
    const candidate = byKey.get(targetKey(target));
    if (!candidate || !candidate.live) continue;
    if (conflictsWithCoverage(candidate, covered)) continue;
    selected.push(target);
    addCoverage(covered, candidate);
  }

  // Top up from the ideal order. A candidate that would duplicate a kept target's
  // coverage is skipped, so no agent appears both alone and inside a group.
  const selectedKeys = new Set(selected.map(targetKey));
  for (const target of ideal) {
    if (selected.length >= maxSlots) break;
    const key = targetKey(target);
    if (selectedKeys.has(key)) continue;
    const candidate = byKey.get(key);
    if (!candidate || conflictsWithCoverage(candidate, covered)) continue;
    selected.push(target);
    selectedKeys.add(key);
    addCoverage(covered, candidate);
  }

  let weakestIndex = -1;
  let weakestScore = Number.POSITIVE_INFINITY;
  selected.forEach((target, index) => {
    const candidate = byKey.get(targetKey(target));
    if (!candidate || !candidate.live) return;
    if (candidate.effectiveScore < weakestScore) {
      weakestScore = candidate.effectiveScore;
      weakestIndex = index;
    }
  });

  const challenges: Record<string, number> = {};
  let swapKey: string | null = null;
  if (weakestIndex >= 0) {
    for (const candidate of candidates) {
      if (!candidate.live || candidate.effectiveScore <= weakestScore) continue;
      const key = targetKey(candidate.target);
      if (selectedKeys.has(key)) continue;
      if (conflictsWithCoverage(candidate, covered)) continue;
      const since = previousSelection.challenges[key] ?? nowMs;
      challenges[key] = since;
      if (swapKey === null && nowMs - since >= HYSTERESIS_MS) swapKey = key;
    }
  }

  if (swapKey !== null) {
    const challenger = byKey.get(swapKey);
    if (challenger) {
      selected[weakestIndex] = challenger.target;
      delete challenges[swapKey];
    }
  }

  const next: PanelSelectionState = { targets: selected, challenges };
  return sameSelection(previousSelection, next) ? previousSelection : next;
}

/**
 * A persisted panel target is only usable while its agent/group still exists in
 * the snapshot. Other target kinds stay as configured; the snapshot does not
 * always materialise them.
 */
function targetInSnapshot(snapshot: DashboardSnapshot, target: PanelTarget): boolean {
  switch (target.kind) {
    case 'agent': return snapshot.agents.some((agent) => agent.id === target.id);
    case 'group': return snapshot.groups.some((group) => group.id === target.id);
    default: return true;
  }
}

function targetKey(target: PanelTarget): string {
  return `${target.kind}:${target.id}`;
}

/** True when the target is still doing work; a group counts when any member is live. */
function targetIsLive(snapshot: DashboardSnapshot, target: PanelTarget): boolean {
  switch (target.kind) {
    case 'agent': {
      const agent = snapshot.agents.find((candidate) => candidate.id === target.id);
      return agent ? isLiveStatus(agent.effectiveStatus ?? agent.status) : false;
    }
    case 'group': {
      const group = snapshot.groups.find((candidate) => candidate.id === target.id);
      if (!group) return false;
      return group.agentIds.some((id) => {
        const agent = snapshot.agents.find((candidate) => candidate.id === id);
        return agent ? isLiveStatus(agent.effectiveStatus ?? agent.status) : false;
      });
    }
    default:
      return true;
  }
}

/** Latest evidence that a target finished; -Infinity when it never reported a time. */
function targetFinishedMs(snapshot: DashboardSnapshot, target: PanelTarget): number {
  switch (target.kind) {
    case 'agent': {
      const agent = snapshot.agents.find((candidate) => candidate.id === target.id);
      return agent ? agentActivityMs(agent) : Number.NEGATIVE_INFINITY;
    }
    case 'group': {
      const group = snapshot.groups.find((candidate) => candidate.id === target.id);
      if (!group) return Number.NEGATIVE_INFINITY;
      let newest = Number.NEGATIVE_INFINITY;
      for (const id of group.agentIds) {
        const agent = snapshot.agents.find((candidate) => candidate.id === id);
        if (agent) newest = Math.max(newest, agentActivityMs(agent));
      }
      return newest;
    }
    default:
      return Number.NEGATIVE_INFINITY;
  }
}

/**
 * A pinned target stays while it is live or during the short finished grace, so the
 * user still sees the completion; after that the slot refills from live work.
 */
function pinnedTargetUsable(snapshot: DashboardSnapshot, target: PanelTarget, nowMs: number): boolean {
  if (targetIsLive(snapshot, target)) return true;
  const finishedMs = targetFinishedMs(snapshot, target);
  return Number.isFinite(finishedMs) && nowMs - finishedMs < FINISHED_PANEL_GRACE_MS;
}

export interface ResolvedPanels {
  panels: ResolvedPanel[];
  selection: PanelSelectionState;
}

/**
 * Panels in slot order plus the automatic selection state to carry into the next
 * frame. A configured live target is pinned to its slot; a finished one is released
 * after a short grace. The other slots auto-fill from live teams and agents only,
 * and hysteresis keeps the canvas steady.
 */
export function resolvePanelsState(
  snapshot: DashboardSnapshot | null,
  configured: readonly DashboardPanel[] | null,
  agentRoles?: Readonly<Record<string, AgentRole>> | null,
  previousSelection?: PanelSelectionState | null,
  nowMs?: number,
  slotCount: OverviewPanelCount = DEFAULT_OVERVIEW_PANEL_COUNT,
): ResolvedPanels {
  const now = nowMs ?? Date.now();
  const source = configured ?? snapshot?.panels ?? [];
  const pinned = new Map<number, DashboardPanel & { target: PanelTarget }>();
  for (const panel of source) {
    const target = panel.target;
    if (!target || panel.slot > slotCount || pinned.has(panel.slot)) continue;
    if (snapshot && !targetInSnapshot(snapshot, target)) continue;
    if (snapshot && !pinnedTargetUsable(snapshot, target, now)) continue;
    pinned.set(panel.slot, { ...panel, target });
  }
  const used = new Set<string>();
  const usedAgents = new Set<Id>();
  for (const { target } of pinned.values()) {
    used.add(targetKey(target));
    if (target.kind === 'agent') usedAgents.add(target.id);
    if (target.kind === 'group') {
      const group = snapshot?.groups.find((candidate) => candidate.id === target.id);
      for (const id of group?.agentIds ?? []) usedAgents.add(id);
    }
  }
  // A pinned group or agent already claims its members, so auto-candidates that
  // would show one of them again are dropped before hysteresis sees them.
  const candidates = (snapshot ? autoPanelCandidates(snapshot, agentRoles) : []).filter((candidate) =>
    !used.has(targetKey(candidate.target)) &&
    !candidate.coveredIds.some((id) => usedAgents.has(id)));
  const maxSlots = Math.max(0, slotCount - pinned.size);
  const selection = applyPanelHysteresis(candidates, previousSelection ?? null, now, maxSlots);
  let cursor = 0;
  const slots = Array.from({ length: slotCount }, (_, index) => (index + 1) as PanelSlot);
  const panels = slots.map<ResolvedPanel>((slot) => {
    const panel = pinned.get(slot);
    if (panel) return { slot, panelId: panel.id, target: panel.target, pinned: true };
    return { slot, panelId: `auto-${slot}`, target: selection.targets[cursor++] ?? null, pinned: false };
  });
  return { panels, selection };
}

export function resolvePanels(
  snapshot: DashboardSnapshot | null,
  configured: readonly DashboardPanel[] | null,
  agentRoles?: Readonly<Record<string, AgentRole>> | null,
  previousSelection?: PanelSelectionState | null,
  nowMs?: number,
  slotCount: OverviewPanelCount = DEFAULT_OVERVIEW_PANEL_COUNT,
): ResolvedPanel[] {
  return resolvePanelsState(snapshot, configured, agentRoles, previousSelection, nowMs, slotCount).panels;
}

export interface LiveOverflow {
  count: number;
  agents: readonly AgentInstance[];
}

/**
 * Live agents the resolved panels do not represent. A group tile represents its
 * members, so a team does not push its own workers into the overflow list.
 */
export function selectLiveOverflow(
  snapshot: DashboardSnapshot | null,
  panels: readonly ResolvedPanel[],
): LiveOverflow {
  if (!snapshot) return { count: 0, agents: [] };
  const shown = new Set<Id>();
  for (const panel of panels) {
    const target = panel.target;
    if (!target) continue;
    if (target.kind === 'agent') {
      shown.add(target.id);
    } else if (target.kind === 'group') {
      const group = snapshot.groups.find((candidate) => candidate.id === target.id);
      for (const id of group?.agentIds ?? []) shown.add(id);
    }
  }
  const agents = snapshot.agents.filter((agent) => isLiveStatus(agent.effectiveStatus ?? agent.status) && !shown.has(agent.id));
  return { count: agents.length, agents };
}

export const RECENTLY_FINISHED_WINDOW_MS = 24 * 60 * 60 * 1000;
export const RECENTLY_FINISHED_LIMIT = 10;

export interface RecentlyFinishedAgent {
  agent: AgentInstance;
  integrationId: string | null;
  /** When the last evidence of this agent was observed. */
  finishedMs: number;
}

/**
 * Completed, failed, cancelled and stale agents whose last evidence is within the
 * last 24 hours, newest first, capped at ten. These no longer take overview panels;
 * they are listed in the compact Recently finished section instead.
 */
export function selectRecentlyFinished(
  snapshot: DashboardSnapshot | null,
  nowMs: number = Date.now(),
): RecentlyFinishedAgent[] {
  if (!snapshot) return [];
  const finished: RecentlyFinishedAgent[] = [];
  for (const agent of snapshot.agents) {
    const status = agent.effectiveStatus ?? agent.status;
    if (!FINISHED_STATUSES.has(status)) continue;
    const finishedMs = agentActivityMs(agent);
    if (!Number.isFinite(finishedMs)) continue;
    const age = nowMs - finishedMs;
    // A timestamp ahead of the host clock is not a recent finish.
    if (age < 0 || age > RECENTLY_FINISHED_WINDOW_MS) continue;
    finished.push({ agent, integrationId: agentIntegrationId(snapshot, agent), finishedMs });
  }
  finished.sort((left, right) => right.finishedMs - left.finishedMs);
  return finished.slice(0, RECENTLY_FINISHED_LIMIT);
}

/**
 * The configured panel list after pinning `target` into `slot` (or unpinning the
 * slot when `target` is null). The same target is unpinned from any other slot,
 * so each entity shows once; ids stay unique and at most eight panels remain.
 */
export function pinPanelTarget(
  current: readonly DashboardPanel[] | null,
  slot: PanelSlot,
  target: PanelTarget | null,
): DashboardPanel[] {
  const key = target ? targetKey(target) : null;
  const kept = (current ?? []).filter((panel) =>
    panel.target !== null &&
    panel.slot !== slot &&
    targetKey(panel.target) !== key);
  if (target) {
    const ids = new Set(kept.map((panel) => panel.id));
    let id = `pin-${slot}`;
    for (let n = 2; ids.has(id); n += 1) id = `pin-${slot}-${n}`;
    kept.push({ id, slot, target });
  }
  return kept.sort((a, b) => a.slot - b.slot).slice(0, PANEL_SLOT_VALUES.length);
}

export function selectPanels(state: DashboardStore): ResolvedPanel[] {
  return resolvePanels(
    state.snapshot,
    state.configuredPanels,
    state.agentRoles,
    state.panelSelection,
    undefined,
    state.overviewPanelCount,
  );
}
