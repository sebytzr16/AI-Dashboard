import type {
  AgentInstance, Id, Measured, MetricRollup, WorkSession,
} from '@aidash/contracts';

/** Host sentinel for agents whose source never reported a project. */
export const UNKNOWN_PROJECT_ID = 'project:unknown';

/**
 * Token counts for one scope, read straight from the host rollup. Each field keeps
 * its own quality and timestamp so a partial report never becomes a zero or a total.
 */
export interface TokenUsage {
  input: Measured<number>;
  output: Measured<number>;
  cacheRead: Measured<number>;
  cacheWrite: Measured<number>;
  total: Measured<number>;
}

export interface AgentUsageRow {
  agent: AgentInstance;
  /** Original catalog index, so privacy pseudonyms stay stable while rows sort. */
  index: number;
  usage: TokenUsage;
}

export interface ProjectUsageRow {
  projectId: Id;
  agentCount: number;
  usage: TokenUsage;
}

function unknownField(): Measured<number> {
  return { value: null, quality: 'unavailable' };
}

/** Empty usage: every count unknown, never zero. */
export function unknownUsage(): TokenUsage {
  return {
    input: unknownField(),
    output: unknownField(),
    cacheRead: unknownField(),
    cacheWrite: unknownField(),
    total: unknownField(),
  };
}

/**
 * A rollup already carries the source's input/output/cache/total measurements. A
 * missing rollup means this scope reported nothing, so every field stays unknown.
 */
export function usageFromRollup(rollup: MetricRollup | null | undefined): TokenUsage {
  if (!rollup) return unknownUsage();
  return {
    input: rollup.inputTokens,
    output: rollup.outputTokens,
    cacheRead: rollup.cacheReadTokens,
    cacheWrite: rollup.cacheWriteTokens,
    total: rollup.totalTokens,
  };
}

function findRollup(
  rollups: readonly MetricRollup[],
  kind: MetricRollup['scope']['kind'],
  id: Id,
): MetricRollup | null {
  return rollups.find((rollup) => rollup.scope.kind === kind && rollup.scope.id === id) ?? null;
}

function knownTotal(usage: TokenUsage): number | null {
  const value = usage.total.value;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Known totals first, descending; unknown totals keep their source order. */
function compareUsage(left: TokenUsage, right: TokenUsage, leftIndex: number, rightIndex: number): number {
  const leftTotal = knownTotal(left);
  const rightTotal = knownTotal(right);
  if (leftTotal !== null && rightTotal !== null) return rightTotal - leftTotal || leftIndex - rightIndex;
  if (leftTotal !== null) return -1;
  if (rightTotal !== null) return 1;
  return leftIndex - rightIndex;
}

/** One row per agent, from the host's agent rollup. Missing rollups are unknown. */
export function agentUsageRows(
  agents: readonly AgentInstance[],
  rollups: readonly MetricRollup[],
): AgentUsageRow[] {
  const byId = new Map(
    rollups
      .filter((rollup) => rollup.scope.kind === 'agent')
      .map((rollup) => [rollup.scope.id, rollup]),
  );
  return agents
    .map((agent, index) => ({ agent, index, usage: usageFromRollup(byId.get(agent.id)) }))
    .sort((left, right) => compareUsage(left.usage, right.usage, left.index, right.index));
}

/**
 * Project usage comes from the host project rollup, never from summing member
 * agents: a parent agent whose totals include its children would be double counted,
 * and a partial sum is not the project's total. A missing project rollup stays
 * unknown even when every member agent reports. Projects enter the list only when
 * an agent or a rollup refers to them, so an empty entity adds no unknown row.
 */
export function projectUsageRows(
  rollups: readonly MetricRollup[],
  agents: readonly AgentInstance[],
): ProjectUsageRow[] {
  const projectRollups = new Map(
    rollups
      .filter((rollup) => rollup.scope.kind === 'project')
      .map((rollup) => [rollup.scope.id, rollup]),
  );
  const counts = new Map<Id, number>();
  const order: Id[] = [];
  for (const agent of agents) {
    const projectId = agent.projectId ?? UNKNOWN_PROJECT_ID;
    if (!counts.has(projectId)) order.push(projectId);
    counts.set(projectId, (counts.get(projectId) ?? 0) + 1);
  }
  for (const projectId of projectRollups.keys()) {
    if (counts.has(projectId)) continue;
    order.push(projectId);
    counts.set(projectId, 0);
  }

  const rows = order.map((projectId, index) => ({
    projectId,
    agentCount: counts.get(projectId) ?? 0,
    usage: usageFromRollup(projectRollups.get(projectId)),
    index,
  }));
  rows.sort((left, right) => compareUsage(left.usage, right.usage, left.index, right.index));
  return rows.map(({ projectId, agentCount, usage }) => ({ projectId, agentCount, usage }));
}

/** The current WorkSession total; unknown when the host has no session rollup. */
export function sessionUsage(
  rollups: readonly MetricRollup[],
  workSession: Pick<WorkSession, 'id'> | null,
): TokenUsage {
  if (!workSession) return unknownUsage();
  return usageFromRollup(findRollup(rollups, 'workSession', workSession.id));
}

function sameLocalDay(leftMs: number, rightMs: number): boolean {
  if (!Number.isFinite(leftMs) || !Number.isFinite(rightMs)) return false;
  const left = new Date(leftMs);
  const right = new Date(rightMs);
  return left.getFullYear() === right.getFullYear() &&
    left.getMonth() === right.getMonth() &&
    left.getDate() === right.getDate();
}

/**
 * True when the current WorkSession began on the same local calendar day as nowMs.
 * The host publishes no daily aggregate, so a session that started today still does
 * not equal today's total: earlier sessions today are not part of it.
 */
export function sessionStartedToday(
  workSession: Pick<WorkSession, 'startedAt'> | null,
  nowMs: number,
): boolean {
  if (!workSession) return false;
  const startedMs = Date.parse(workSession.startedAt);
  return Number.isFinite(startedMs) && sameLocalDay(startedMs, nowMs);
}
