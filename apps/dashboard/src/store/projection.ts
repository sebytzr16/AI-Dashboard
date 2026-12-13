import type {
  AdapterHealthPayload, AgentInstance, Alert, Connection, DashboardSnapshot, EntityPatch, Measured, NormalizedEvent,
  ProjectedStatePatch, Task, Worktree,
} from '@aidash/contracts';

const MAX_AGENTS = 256;
const MAX_TASKS = 512;
const MAX_ALERTS = 256;
const MAX_EVENTS = 256;
const MAX_CONNECTIONS = 64;

function applyEntityPatch<T extends { id: string }>(previous: readonly T[], patch?: EntityPatch<T>): readonly T[] {
  if (!patch) return previous;
  const byId = new Map(previous.map((entity) => [entity.id, entity]));
  for (const id of patch.remove) byId.delete(id);
  for (const entity of patch.upsert) byId.set(entity.id, entity);
  return patch.order ? patch.order.map((id) => byId.get(id)!) : [...byId.values()];
}

export function applyProjectedState(
  snapshot: DashboardSnapshot,
  patch: ProjectedStatePatch,
  throughHostSequence: number,
): DashboardSnapshot {
  return {
    ...snapshot,
    revision: patch.revision,
    asOf: patch.asOf,
    throughHostSequence,
    groups: patch.groups,
    rollups: patch.rollups,
    recentEvents: patch.recentEvents ?? snapshot.recentEvents,
    ...(patch.capacity ? { capacity: patch.capacity } : {}),
    agents: applyEntityPatch(snapshot.agents, patch.agents),
    tasks: applyEntityPatch(snapshot.tasks, patch.tasks),
    alerts: applyEntityPatch(snapshot.alerts, patch.alerts),
    ...(patch.attention ? { attention: applyEntityPatch(snapshot.attention ?? [], patch.attention) } : {}),
    worktrees: applyEntityPatch(snapshot.worktrees, patch.worktrees),
    connections: applyEntityPatch(snapshot.connections, patch.connections),
    integrations: applyEntityPatch(snapshot.integrations, patch.integrations),
    projects: applyEntityPatch(snapshot.projects, patch.projects),
    notes: applyEntityPatch(snapshot.notes, patch.notes),
  };
}

/** Compatibility for v1 hosts that stream events without authoritative state. */
export function applyEventsToSnapshot(
  snapshot: DashboardSnapshot,
  events: readonly NormalizedEvent[],
): DashboardSnapshot {
  if (!events.length) return snapshot;
  const sessionId = snapshot.workSession?.id ?? null;
  let agents: AgentInstance[] | undefined;
  let tasks: Task[] | undefined;
  let alerts: Alert[] | undefined;
  let worktrees: Worktree[] | undefined;
  let connections: Connection[] | undefined;
  let throughHostSequence = snapshot.throughHostSequence;

  const agentList = (): AgentInstance[] => (agents ??= [...snapshot.agents]);
  const taskList = (): Task[] => (tasks ??= [...snapshot.tasks]);
  const alertList = (): Alert[] => (alerts ??= [...snapshot.alerts]);
  const worktreeList = (): Worktree[] => (worktrees ??= [...snapshot.worktrees]);
  const connectionList = (): Connection[] => (connections ??= [...snapshot.connections]);

  for (const event of events) {
    if (event.workSessionId !== sessionId || event.hostSequence <= snapshot.throughHostSequence) continue;
    throughHostSequence = Math.max(throughHostSequence, event.hostSequence);

    // A client connected before a tool's first event has no connection for it in the
    // snapshot, and the host does not re-push one. Health events and tool-owned traffic
    // both identify the connection, so fold it in instead of leaving the card blank.
    if (event.type === 'adapter.health' || event.agentId !== undefined || event.runtimeSessionId !== undefined) {
      const { integrationId, connectionId } = event.source;
      if (integrationId && connectionId) {
        const list = connectionList();
        const index = list.findIndex((connection) => connection.id === connectionId);
        const existing = index >= 0 ? list[index] : undefined;
        const integration = snapshot.integrations.find((candidate) =>
          candidate.id === (existing?.integrationId ?? integrationId));
        const health: AdapterHealthPayload = event.type === 'adapter.health'
          ? event.payload
          : existing && existing.health.status !== 'healthy' &&
            (existing.health.lastEventAt === null ||
              Date.parse(event.observedTimestamp) < Date.parse(existing.health.lastEventAt))
            ? existing.health
            : { status: 'healthy', lastEventAt: event.observedTimestamp };
        const next: Connection = {
          ...existing,
          id: connectionId,
          integrationId: existing?.integrationId ?? integration?.id ?? integrationId,
          label: existing?.label ?? integration?.name ?? integrationId,
          health,
        };
        if (index >= 0) list.splice(index, 1);
        list.push(next);
        if (list.length > MAX_CONNECTIONS) list.splice(0, list.length - MAX_CONNECTIONS);
      }
    }

    switch (event.type) {
      case 'agent.started':
      case 'agent.status':
      case 'agent.idle':
      case 'agent.stopped': {
        if (!event.agentId) break;
        const list = agentList();
        const index = list.findIndex((agent) => agent.id === event.agentId);
        const previous = index >= 0 ? list[index] : undefined;
        const runtimeSessionIds = new Set(previous?.runtimeSessionIds ?? []);
        if (event.runtimeSessionId) runtimeSessionIds.add(event.runtimeSessionId);
        const projectId = event.projectId ?? previous?.projectId;
        const worktreeId = event.worktreeId ?? previous?.worktreeId;
        const role = event.payload.role ?? previous?.role;
        const model = event.payload.model ?? previous?.model;
        const provider = event.payload.provider ?? previous?.provider;
        const activity = event.payload.activity ?? previous?.activity;
        const taskId = event.taskId ?? previous?.taskId;
        const next: AgentInstance = {
          id: event.agentId,
          workSessionId: event.workSessionId,
          connectionId: event.source.connectionId,
          name: event.payload.name ?? previous?.name ?? event.agentId,
          runtimeSessionIds: [...runtimeSessionIds].slice(0, 32),
          parentAgentId: event.parentAgentId ?? previous?.parentAgentId ?? null,
          status: event.payload.status,
          statusProvenance: event.payload.statusProvenance,
          lastObservedAt: event.observedTimestamp,
          ...(projectId === undefined ? {} : { projectId }),
          ...(worktreeId === undefined ? {} : { worktreeId }),
          ...(role === undefined ? {} : { role }),
          ...(model === undefined ? {} : { model }),
          ...(provider === undefined ? {} : { provider }),
          ...(activity === undefined ? {} : { activity }),
          ...(taskId === undefined ? {} : { taskId }),
        };
        if (index >= 0) list[index] = next;
        else list.push(next);
        if (list.length > MAX_AGENTS) list.splice(0, list.length - MAX_AGENTS);
        break;
      }
      case 'task.assigned':
      case 'task.started':
      case 'task.updated':
      case 'task.blocked':
      case 'task.completed':
      case 'task.failed': {
        if (!event.taskId) break;
        const list = taskList();
        const index = list.findIndex((task) => task.id === event.taskId);
        const previous = index >= 0 ? list[index] : undefined;
        if (previous?.completedAt && event.type !== 'task.updated') {
          const observedOrder = Date.parse(event.observedTimestamp) - Date.parse(previous.completedAt);
          const sourceOrder = event.sourceTimestamp && previous.completedSourceAt
            ? Date.parse(event.sourceTimestamp) - Date.parse(previous.completedSourceAt) : undefined;
          if (observedOrder < 0 || (sourceOrder ?? observedOrder) <= 0) break;
        }
        const stage = event.payload.stage ?? previous?.stage;
        const milestones = event.payload.milestones ?? previous?.milestones;
        const { stage: _stage, completedAt, completedSourceAt, ...retained } = previous ?? ({} as Partial<Task>);
        const terminal = event.type === 'task.completed' || event.type === 'task.failed';
        const next: Task = {
          ...retained,
          id: event.taskId,
          workSessionId: event.workSessionId,
          title: event.payload.title ?? previous?.title ?? 'Task',
          status: taskStatus(event.type, previous),
          ...(stage ? { stage } : {}),
          ...(milestones === undefined ? {} : { milestones }),
          ...(event.payload.ownerAgentId === undefined ? {} : { ownerAgentId: event.payload.ownerAgentId }),
          ...(event.projectId === undefined ? {} : { projectId: event.projectId }),
          ...(event.worktreeId === undefined ? {} : { worktreeId: event.worktreeId }),
          ...(event.payload.dependsOnTaskIds === undefined ? {} : { dependsOnTaskIds: event.payload.dependsOnTaskIds }),
          ...(event.payload.waitingForAgentId === undefined ? {} : { waitingForAgentId: event.payload.waitingForAgentId }),
          ...(event.payload.relationshipProvenance === undefined ? {} : { relationshipProvenance: event.payload.relationshipProvenance }),
          ...(event.type === 'task.blocked' && event.payload.reason !== undefined ? { blockingReason: event.payload.reason } : {}),
          ...(event.type === 'task.assigned' ? { assignedAt: event.observedTimestamp } : {}),
          ...(event.type === 'task.started' ? { startedAt: event.observedTimestamp } : {}),
          ...(terminal
            ? { completedAt: event.observedTimestamp }
            : completedAt && event.type === 'task.updated' ? { completedAt } : {}),
          ...(terminal && event.sourceTimestamp ? { completedSourceAt: event.sourceTimestamp }
            : completedSourceAt && event.type === 'task.updated' ? { completedSourceAt } : {}),
        };
        if (index >= 0) list[index] = next;
        else list.push(next);
        if (list.length > MAX_TASKS) list.splice(0, list.length - MAX_TASKS);
        if (event.agentId) {
          const owners = agentList();
          const ownerIndex = owners.findIndex((agent) => agent.id === event.agentId);
          const owner = owners[ownerIndex];
          if (owner && owner.taskId !== event.taskId) owners[ownerIndex] = { ...owner, taskId: event.taskId };
        }
        break;
      }
      case 'alert.raised': {
        const list = alertList();
        const alertId = event.payload.alertId;
        const index = list.findIndex((alert) => alert.id === alertId);
        if (index >= 0) break;
        list.push({
          id: alertId,
          ruleId: event.payload.ruleId,
          title: event.payload.title,
          ...(event.payload.summary === undefined ? {} : { summary: event.payload.summary }),
          severity: event.severity,
          state: 'active',
          raisedAt: event.observedTimestamp,
          acknowledged: false,
          suppressed: false,
          workSessionId: event.workSessionId,
          ...(event.projectId === undefined ? {} : { projectId: event.projectId }),
          ...(event.agentId === undefined ? {} : { agentId: event.agentId }),
          ...(event.taskId === undefined ? {} : { taskId: event.taskId }),
        });
        if (list.length > MAX_ALERTS) list.splice(0, list.length - MAX_ALERTS);
        break;
      }
      case 'git.changed': {
        if (!event.worktreeId) break;
        const list = worktreeList();
        const index = list.findIndex((worktree) => worktree.id === event.worktreeId);
        const previous = index >= 0 ? list[index] : undefined;
        if (!previous) break;
        const measured = <T>(value: T | null): Measured<T> => ({
          value, quality: event.quality, asOf: event.observedTimestamp,
        });
        list[index] = {
          ...previous,
          branch: measured(event.payload.branch),
          dirty: measured(event.payload.dirty),
          changedFiles: measured(event.payload.changedFiles),
          insertions: measured(event.payload.insertions),
          deletions: measured(event.payload.deletions),
        };
        break;
      }
      default:
        break;
    }
  }

  let recentEvents: readonly NormalizedEvent[] = snapshot.recentEvents;
  const newest = events[events.length - 1];
  if (newest && (snapshot.recentEvents.length === 0 || newest.hostSequence > (snapshot.recentEvents.at(-1)?.hostSequence ?? -1))) {
    const byId = new Map(snapshot.recentEvents.map((event) => [event.eventId, event]));
    for (const event of events) byId.set(event.eventId, event);
    recentEvents = [...byId.values()]
      .sort((a, b) => a.hostSequence - b.hostSequence)
      .slice(-MAX_EVENTS);
  }

  return {
    ...snapshot,
    ...(agents === undefined ? {} : { agents }),
    ...(tasks === undefined ? {} : { tasks }),
    ...(alerts === undefined ? {} : { alerts }),
    ...(worktrees === undefined ? {} : { worktrees }),
    ...(connections === undefined ? {} : { connections }),
    recentEvents,
    throughHostSequence,
  };
}

function taskStatus(
  type: 'task.assigned' | 'task.started' | 'task.updated' | 'task.blocked' | 'task.completed' | 'task.failed',
  previous: Task | undefined,
): Task['status'] {
  switch (type) {
    case 'task.assigned': return 'queued';
    case 'task.started': return 'active';
    case 'task.updated': return previous?.status ?? 'unknown';
    case 'task.blocked': return 'blocked';
    case 'task.completed': return 'completed';
    case 'task.failed': return 'failed';
    default: return previous?.status ?? 'unknown';
  }
}
