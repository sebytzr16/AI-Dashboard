import type { DashboardSnapshot, MetricRollup, Project, Quality } from '@aidash/contracts';
import { isLiveStatus } from '../../store/selectors';

/** Project token total from the host rollup; estimates are not a reported total. */
export interface ProjectTokens {
  value: number;
  quality: Quality;
  asOf?: string;
}

export interface ProjectSummary {
  project: Project;
  liveAgents: number;
  /**
   * Newest `lastObservedAt` among the project's agents. This is when the host
   * observed its last event, not a source activity time, so the UI labels it
   * "last observed" and never claims it as activity.
   */
  lastObservedAt: string | null;
  tokens: ProjectTokens | null;
}

function observedMs(agent: DashboardSnapshot['agents'][number]): number {
  const parsed = agent.lastObservedAt ? Date.parse(agent.lastObservedAt) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function projectTokens(rollup: MetricRollup | undefined): ProjectTokens | null {
  const measured = rollup?.totalTokens;
  if (!measured) return null;
  const value = measured.value;
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  // The dashboard reports only observed usage; an estimated token total stays unknown.
  if (measured.quality === 'unavailable' || measured.quality === 'estimated') return null;
  return {
    value,
    quality: measured.quality,
    ...(measured.asOf === undefined ? {} : { asOf: measured.asOf }),
  };
}

/**
 * One row per snapshot project with the live agent count, newest observation and
 * reported token total. Counts use `effectiveStatus ?? status`, matching the
 * dashboard's liveness rule; a project with no agents keeps an explicit zero.
 */
export function projectSummaries(snapshot: DashboardSnapshot): ProjectSummary[] {
  const rollups = new Map(snapshot.rollups.map((rollup): [string, MetricRollup] =>
    [`${rollup.scope.kind}:${rollup.scope.id}`, rollup]));
  return snapshot.projects.map((project) => {
    const agents = snapshot.agents.filter((agent) => agent.projectId === project.id);
    let lastObservedMs = Number.NEGATIVE_INFINITY;
    let liveAgents = 0;
    for (const agent of agents) {
      if (isLiveStatus(agent.effectiveStatus ?? agent.status)) liveAgents += 1;
      lastObservedMs = Math.max(lastObservedMs, observedMs(agent));
    }
    return {
      project,
      liveAgents,
      lastObservedAt: Number.isFinite(lastObservedMs) ? new Date(lastObservedMs).toISOString() : null,
      tokens: projectTokens(rollups.get(`project:${project.id}`)),
    };
  });
}

/**
 * The Overview's agent panels follow the same project filter as the other screens.
 * Keeps the snapshot identity for "all projects" and drops groups that would have
 * no remaining member, plus panels pinned to an agent or group that is no longer in
 * scope so no slot can render another project's agent.
 */
export function scopeSnapshotToProject(
  snapshot: DashboardSnapshot,
  projectId: string | null,
): DashboardSnapshot {
  if (!projectId) return snapshot;
  const agents = snapshot.agents.filter((agent) => agent.projectId === projectId);
  const ids = new Set(agents.map((agent) => agent.id));
  const groups = snapshot.groups
    .map((group) => ({ ...group, agentIds: group.agentIds.filter((id) => ids.has(id)) }))
    .filter((group) => group.agentIds.length > 0);
  const groupIds = new Set(groups.map((group) => group.id));
  const panels = snapshot.panels.filter((panel) => {
    const target = panel.target;
    if (!target || (target.kind !== 'agent' && target.kind !== 'group')) return true;
    return target.kind === 'agent' ? ids.has(target.id) : groupIds.has(target.id);
  });
  return { ...snapshot, agents, groups, panels };
}
