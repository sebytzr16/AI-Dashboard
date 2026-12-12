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
  /** `sentAt` is the client clock (epoch ms) when the hello request left; used for the clock offset. */
  | ({ type: 'hello'; sentAt?: number } & StreamCursor)
  | { type: 'ack'; workSessionId: Id | null; hostSequence: number };

export interface StreamWindow {
  workSessionId: Id | null;
  throughHostSequence: number;
  /** Host clock (epoch ms) when the message was handed to the transport; absent on replay. */
  sentAt?: number;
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
  if (typeof value !== 'object' || value === null || !('type' in value) || !('workSessionId' in value)) {
    return false;
  }
  if (value.workSessionId !== null && (typeof value.workSessionId !== 'string' || !value.workSessionId)) {
    return false;
  }
  if (value.type === 'hello' && 'lastHostSequence' in value) {
    return value.lastHostSequence === null || isHostSequence(value.lastHostSequence);
  }
  return value.type === 'ack' && 'hostSequence' in value && isHostSequence(value.hostSequence);
}

export function isHostSequence(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
