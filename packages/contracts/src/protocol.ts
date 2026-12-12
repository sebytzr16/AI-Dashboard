import type { Id, SCHEMA_VERSION, Timestamp } from './common.js';
import type { Alert } from './entities.js';
import type { NormalizedEvent } from './events.js';
import type { DashboardSnapshot, MetricSample } from './snapshot.js';

export const STREAM_PATH = '/api/v1/stream';
export interface StreamCursor {
  workSessionId: Id | null;
  lastHostSequence: number | null;
}

export type ClientMessage =
  | ({ type: 'hello' } & StreamCursor)
  | { type: 'ack'; workSessionId: Id | null; hostSequence: number };

export interface StreamWindow {
  workSessionId: Id | null;
  throughHostSequence: number;
}

export type GapReason = 'retention' | 'session_changed' | 'cursor_ahead' | 'overload';
export type StreamGap = StreamWindow & {
  requestedHostSequence: number | null;
  oldestHostSequence: number | null;
  reason: GapReason;
};

export interface EntityPatch<T> {
  upsert: readonly T[];
  remove: readonly Id[];
  order?: readonly Id[];
}

/** Authoritative changes since the snapshot or state patch last sent to this peer. */
export interface ProjectedStatePatch extends Pick<DashboardSnapshot, 'groups' | 'rollups' | 'asOf' | 'capacity'> {
  baseRevision: number;
  revision: number;
  recentEvents?: DashboardSnapshot['recentEvents'];
  agents?: EntityPatch<DashboardSnapshot['agents'][number]>;
  tasks?: EntityPatch<DashboardSnapshot['tasks'][number]>;
  alerts?: EntityPatch<DashboardSnapshot['alerts'][number]>;
  worktrees?: EntityPatch<DashboardSnapshot['worktrees'][number]>;
  connections?: EntityPatch<DashboardSnapshot['connections'][number]>;
  integrations?: EntityPatch<DashboardSnapshot['integrations'][number]>;
  projects?: EntityPatch<DashboardSnapshot['projects'][number]>;
  notes?: EntityPatch<DashboardSnapshot['notes'][number]>;
}

export type ServerMessage =
  | ({ type: 'hello'; schemaVersion: typeof SCHEMA_VERSION; heartbeatMs: number } & StreamWindow)
  | { type: 'snapshot'; snapshot: DashboardSnapshot }
  | ({ type: 'event.batch'; events: readonly NormalizedEvent[]; state?: ProjectedStatePatch } & StreamWindow)
  | ({ type: 'metric.batch'; samples: readonly MetricSample[] } & StreamWindow)
  | { type: 'alert'; alert: Alert; hostSequence: number }
  | { type: 'adapter.health'; event: NormalizedEvent<'adapter.health'> }
  | { type: 'session.closed'; workSessionId: Id; closedAt: Timestamp }
  | { type: 'reset'; workSessionId: Id | null; reason: 'session_closed' | 'session_started' | 'host_reset' }
  | { type: 'heartbeat'; sentAt: Timestamp }
  | ({ type: 'gap' } & StreamGap)
  | { type: 'error'; code: string; message: string };

export function isClientMessage(value: unknown): value is ClientMessage {
  if (
    typeof value !== 'object'
    || value === null
    || !Object.hasOwn(value, 'type')
    || !Object.hasOwn(value, 'workSessionId')
  ) {
    return false;
  }
  const candidate = value as { type: unknown; workSessionId: unknown; [key: string]: unknown };
  if (candidate.workSessionId !== null && (typeof candidate.workSessionId !== 'string' || !candidate.workSessionId)) {
    return false;
  }
  if (candidate.type === 'hello' && Object.hasOwn(candidate, 'lastHostSequence')) {
    return candidate.lastHostSequence === null || isHostSequence(candidate.lastHostSequence);
  }
  return candidate.type === 'ack' && Object.hasOwn(candidate, 'hostSequence') && isHostSequence(candidate.hostSequence);
}

export function isHostSequence(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
