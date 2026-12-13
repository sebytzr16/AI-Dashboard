import { SCHEMA_VERSION, SEVERITIES, isQuality } from './common.js';
import type { Id, Timestamp } from './common.js';
import type { Alert, AttentionRequest } from './entities.js';
import { isEventType } from './events.js';
import type { NormalizedEvent } from './events.js';
import { METRIC_SCOPE_KINDS } from './snapshot.js';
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
  attention?: EntityPatch<AttentionRequest>;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A frame field must be an own property, never inherited from a prototype. */
function hasOwnFields(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return keys.every((key) => Object.hasOwn(value, key));
}

function isNullableId(value: unknown): boolean {
  return value === null || (typeof value === 'string' && value.length > 0);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

const SNAPSHOT_COLLECTIONS = [
  'integrations', 'connections', 'projects', 'runtimeSessions', 'agents', 'groups', 'panels',
  'tasks', 'worktrees', 'alerts', 'notes', 'rollups', 'samples', 'recentEvents',
] as const;

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isWorkSessionValue(value: unknown): value is DashboardSnapshot['workSession'] {
  if (value === null) return true;
  return isRecord(value)
    && isNonEmptyString(value.id)
    && isNonEmptyString(value.startedAt)
    && (value.status === 'active' || value.status === 'closing' || value.status === 'closed')
    && typeof value.captureContent === 'boolean'
    && typeof value.retainAnonymousAggregates === 'boolean';
}

function isEventSourceValue(value: unknown): boolean {
  return isRecord(value)
    && isNonEmptyString(value.integrationId)
    && isNullableString(value.sourceVersion)
    && isNonEmptyString(value.connectionId)
    && isNullableString(value.sourceSessionId)
    && (value.method === 'hook' || value.method === 'jsonl' || value.method === 'read_only_sqlite'
      || value.method === 'local_api' || value.method === 'sampler' || value.method === 'derived'
      || value.method === 'synthetic' || value.method === 'custom');
}

function isNormalizedEventValue(value: unknown): value is NormalizedEvent {
  return isRecord(value)
    && isEventType(value.type)
    && value.schemaVersion === SCHEMA_VERSION
    && isNonEmptyString(value.eventId)
    && isNonEmptyString(value.workSessionId)
    && isEventSourceValue(value.source)
    && isNonEmptyString(value.observedTimestamp)
    && SEVERITIES.some((severity) => severity === value.severity)
    && isQuality(value.quality)
    && typeof value.containsSensitiveContent === 'boolean'
    && isHostSequence(value.hostSequence)
    && isRecord(value.payload);
}

function isMetricSampleValue(value: unknown): value is MetricSample {
  if (!isRecord(value)) return false;
  const scope = value.scope;
  const measurement = value.measurement;
  return isNonEmptyString(value.workSessionId)
    && isNonEmptyString(value.metric)
    && isRecord(scope)
    && METRIC_SCOPE_KINDS.some((kind) => kind === scope.kind)
    && isNonEmptyString(scope.id)
    && isEventSourceValue(value.source)
    && isRecord(measurement)
    && isQuality(measurement.quality)
    && (measurement.value === null || typeof measurement.value === 'number')
    && isNonEmptyString(value.unit)
    && isNonEmptyString(value.periodStart)
    && isNonEmptyString(value.periodEnd)
    && (value.mode === 'delta' || value.mode === 'cumulative' || value.mode === 'snapshot');
}

function isAlertValue(value: unknown): value is Alert {
  return isRecord(value)
    && isNonEmptyString(value.id)
    && isNonEmptyString(value.ruleId)
    && isNonEmptyString(value.title)
    && isNonEmptyString(value.workSessionId)
    && SEVERITIES.some((severity) => severity === value.severity)
    && (value.state === 'active' || value.state === 'resolved')
    && isNonEmptyString(value.raisedAt)
    && typeof value.acknowledged === 'boolean'
    && typeof value.suppressed === 'boolean';
}

function isEntityPatchValue(value: unknown): boolean {
  return isRecord(value) && Array.isArray(value.upsert) && Array.isArray(value.remove);
}

function isProjectedStatePatchValue(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (!isHostSequence(value.baseRevision) || !isHostSequence(value.revision)) return false;
  if (!isNonEmptyString(value.asOf)) return false;
  if (!Array.isArray(value.groups) || !Array.isArray(value.rollups)) return false;
  for (const key of ['agents', 'tasks', 'alerts', 'worktrees', 'connections', 'integrations', 'projects', 'notes']) {
    if (value[key] !== undefined && !isEntityPatchValue(value[key])) return false;
  }
  if (value.recentEvents !== undefined && !Array.isArray(value.recentEvents)) return false;
  if (value.capacity !== undefined) {
    if (!isRecord(value.capacity)
      || !isHostSequence(value.capacity.agentsDropped)
      || !isHostSequence(value.capacity.tasksDropped)) return false;
  }
  return true;
}

function isSnapshotValue(value: unknown): value is DashboardSnapshot {
  if (!isRecord(value)) return false;
  if (value.schemaVersion !== SCHEMA_VERSION) return false;
  if (value.mode !== 'demo' && value.mode !== 'live') return false;
  if (!isNonEmptyString(value.asOf)) return false;
  if (!isHostSequence(value.throughHostSequence)) return false;
  if (!isWorkSessionValue(value.workSession)) return false;
  for (const key of SNAPSHOT_COLLECTIONS) {
    if (!Array.isArray(value[key])) return false;
  }
  if (value.revision !== undefined && !isHostSequence(value.revision)) return false;
  if (value.capacity !== undefined) {
    if (!isRecord(value.capacity)
      || !isHostSequence(value.capacity.agentsDropped)
      || !isHostSequence(value.capacity.tasksDropped)) return false;
  }
  return true;
}

/** Clients reject unknown or malformed host frames before applying them to state. */
export function isServerMessage(value: unknown): value is ServerMessage {
  if (!isRecord(value) || !Object.hasOwn(value, 'type')) return false;
  switch (value.type) {
    case 'hello':
      return hasOwnFields(value, ['schemaVersion', 'heartbeatMs', 'workSessionId', 'throughHostSequence'])
        && value.schemaVersion === SCHEMA_VERSION
        && isHostSequence(value.heartbeatMs)
        && isNullableId(value.workSessionId)
        && isHostSequence(value.throughHostSequence);
    case 'snapshot':
      return Object.hasOwn(value, 'snapshot') && isSnapshotValue(value.snapshot);
    case 'event.batch':
      return hasOwnFields(value, ['workSessionId', 'throughHostSequence', 'events'])
        && (value.state === undefined || Object.hasOwn(value, 'state'))
        && isNullableId(value.workSessionId)
        && isHostSequence(value.throughHostSequence)
        && Array.isArray(value.events)
        && value.events.every(isNormalizedEventValue)
        && (value.state === undefined || isProjectedStatePatchValue(value.state));
    case 'metric.batch':
      return hasOwnFields(value, ['workSessionId', 'throughHostSequence', 'samples'])
        && isNullableId(value.workSessionId)
        && isHostSequence(value.throughHostSequence)
        && Array.isArray(value.samples)
        && value.samples.every(isMetricSampleValue);
    case 'alert':
      return hasOwnFields(value, ['alert', 'hostSequence'])
        && isAlertValue(value.alert)
        && isHostSequence(value.hostSequence);
    case 'adapter.health': {
      if (!Object.hasOwn(value, 'event')) return false;
      const event = value.event;
      return isNormalizedEventValue(event) && event.type === 'adapter.health';
    }
    case 'session.closed':
      return hasOwnFields(value, ['workSessionId', 'closedAt'])
        && isNonEmptyString(value.workSessionId)
        && isNonEmptyString(value.closedAt);
    case 'reset':
      return hasOwnFields(value, ['workSessionId', 'reason'])
        && isNullableId(value.workSessionId)
        && (value.reason === 'session_closed' || value.reason === 'session_started'
          || value.reason === 'host_reset');
    case 'heartbeat':
      return Object.hasOwn(value, 'sentAt') && isNonEmptyString(value.sentAt);
    case 'gap':
      return hasOwnFields(value, [
        'workSessionId', 'throughHostSequence', 'requestedHostSequence', 'oldestHostSequence', 'reason',
      ])
        && isNullableId(value.workSessionId)
        && isHostSequence(value.throughHostSequence)
        && (value.requestedHostSequence === null || isHostSequence(value.requestedHostSequence))
        && (value.oldestHostSequence === null || isHostSequence(value.oldestHostSequence))
        && (value.reason === 'retention' || value.reason === 'session_changed'
          || value.reason === 'cursor_ahead' || value.reason === 'overload');
    case 'error':
      return hasOwnFields(value, ['code', 'message'])
        && isNonEmptyString(value.code)
        && isNonEmptyString(value.message);
    default:
      return false;
  }
}

export function isHostSequence(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
