import type { DashboardSnapshot } from '@aidash/contracts';

/**
 * One stable pseudonym index per entity, derived from snapshot order.
 * Every screen must resolve an entity through this map so privacy mode gives
 * the same agent, group or project the same label everywhere. A per-screen
 * index would let a reviewer match two masks and recover the real name.
 */
export interface PseudonymIndex {
  agents: ReadonlyMap<string, number>;
  groups: ReadonlyMap<string, number>;
  projects: ReadonlyMap<string, number>;
  worktrees: ReadonlyMap<string, number>;
}

function indexOf(items: readonly { id: string }[] | undefined): ReadonlyMap<string, number> {
  const index = new Map<string, number>();
  items?.forEach((item, position) => index.set(item.id, position));
  return index;
}

export interface PseudonymSources {
  agents?: readonly { id: string }[] | undefined;
  groups?: readonly { id: string }[] | undefined;
  projects?: readonly { id: string }[] | undefined;
  worktrees?: readonly { id: string }[] | undefined;
}

/**
 * Index from the entity arrays a view already holds, so a memo keyed on those
 * arrays can keep one index across snapshot batches that change nothing it shows.
 */
export function buildPseudonymIndexFrom(sources: PseudonymSources): PseudonymIndex {
  return {
    agents: indexOf(sources.agents),
    groups: indexOf(sources.groups),
    projects: indexOf(sources.projects),
    worktrees: indexOf(sources.worktrees),
  };
}

export function buildPseudonymIndex(snapshot: DashboardSnapshot | null | undefined): PseudonymIndex {
  return buildPseudonymIndexFrom(snapshot ?? {});
}

export function agentPseudonymIndex(index: PseudonymIndex, agentId: string | null | undefined): number {
  return (agentId ? index.agents.get(agentId) : undefined) ?? 0;
}

export function groupPseudonymIndex(index: PseudonymIndex, groupId: string | null | undefined): number {
  return (groupId ? index.groups.get(groupId) : undefined) ?? 0;
}

export function projectPseudonymIndex(index: PseudonymIndex, projectId: string | null | undefined): number {
  return (projectId ? index.projects.get(projectId) : undefined) ?? 0;
}

export function worktreePseudonymIndex(index: PseudonymIndex, worktreeId: string | null | undefined): number {
  return (worktreeId ? index.worktrees.get(worktreeId) : undefined) ?? 0;
}
