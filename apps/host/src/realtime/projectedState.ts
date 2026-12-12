import { isDeepStrictEqual } from 'node:util';
import type { DashboardSnapshot, EntityPatch, Id, ProjectedStatePatch } from '@aidash/contracts';

function diffEntities<T extends { id: Id }>(before: readonly T[], after: readonly T[]): EntityPatch<T> | undefined {
  const previous = new Map(before.map((entity) => [entity.id, entity]));
  const upsert: T[] = [];
  for (const entity of after) {
    if (!isDeepStrictEqual(previous.get(entity.id), entity)) upsert.push(entity);
    previous.delete(entity.id);
  }
  const remove = [...previous.keys()];
  const ids = new Set(before.map(({ id }) => id));
  for (const id of remove) ids.delete(id);
  for (const { id } of upsert) ids.add(id);
  const order = [...ids].some((id, index) => id !== after[index]?.id) ? after.map(({ id }) => id) : undefined;
  return upsert.length || remove.length || order ? { upsert, remove, ...(order ? { order } : {}) } : undefined;
}

export function diffProjectedState(before: DashboardSnapshot, after: DashboardSnapshot): ProjectedStatePatch | undefined {
  if (before.revision === undefined || after.revision === undefined || before.revision >= after.revision) return undefined;
  const agents = diffEntities(before.agents, after.agents);
  const tasks = diffEntities(before.tasks, after.tasks);
  const alerts = diffEntities(before.alerts, after.alerts);
  const attention = diffEntities(before.attention ?? [], after.attention ?? []);
  const worktrees = diffEntities(before.worktrees, after.worktrees);
  const connections = diffEntities(before.connections, after.connections);
  const integrations = diffEntities(before.integrations, after.integrations);
  const projects = diffEntities(before.projects, after.projects);
  const notes = diffEntities(before.notes, after.notes);
  return {
    baseRevision: before.revision,
    revision: after.revision,
    groups: after.groups,
    rollups: after.rollups,
    asOf: after.asOf,
    ...(!isDeepStrictEqual(before.recentEvents, after.recentEvents) ? { recentEvents: after.recentEvents } : {}),
    ...(after.capacity ? { capacity: after.capacity } : {}),
    ...(agents ? { agents } : {}),
    ...(tasks ? { tasks } : {}),
    ...(alerts ? { alerts } : {}),
    ...(attention ? { attention } : {}),
    ...(worktrees ? { worktrees } : {}),
    ...(connections ? { connections } : {}),
    ...(integrations ? { integrations } : {}),
    ...(projects ? { projects } : {}),
    ...(notes ? { notes } : {}),
  };
}
