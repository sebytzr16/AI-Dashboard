import { expect } from 'vitest';
import {
  AGENT_ROLE_VALUES, AGENT_STATUSES, CAPABILITY_KEYS, METRIC_SCOPE_KINDS, PANEL_TARGET_KINDS,
  REDUCED_MOTION_VALUES, SEVERITIES, THEME_VALUES, isClientMessage, isEventType, isHostSequence,
  isQuality, isServerMessage,
} from '../../src/index.js';
import type {
  AdapterHealthPayload, Alert, ApiError, CapabilitiesResponse, ClientMessage,
  ConnectIntegrationResponse, ConversationMessage, ConversationPage, ConversationResponse,
  CurrentWorkSessionResponse, DashboardPanel, DashboardSnapshot, EndWorkSessionResponse, EventSource,
  EventsResponse, GapReason, HealthResponse, IntegrationDiscoveryState, IntegrationsResponse,
  LanListenerState, ListenerStatus, MetricSample, MetricUnit, MetricsResponse, NetworkCategory,
  NormalizedEvent, PairBeginResponse, PairCompleteResponse, PairDevicesResponse, PairRevokeResponse,
  ProjectedStatePatch, ProjectsResponse, Provenance, RestResponse, RotateDeviceResponse, ServerMessage,
  SettingsResponse, SnapshotResponse, StartWorkSessionResponse, Task, TaskReview, WorkSession,
} from '../../src/index.js';

type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;

/* Each table is tied to the source union in both directions: an unknown literal fails
   `satisfies`, and a new source value fails the completeness assertion below it. */
const EVENT_METHODS = [
  'hook', 'jsonl', 'read_only_sqlite', 'local_api', 'sampler', 'derived', 'synthetic', 'custom',
] as const satisfies readonly EventSource['method'][];
type _EventMethodsComplete = Assert<Equal<(typeof EVENT_METHODS)[number], EventSource['method']>>;

const TASK_STATUSES = [
  'queued', 'active', 'reviewing', 'blocked', 'completed', 'failed', 'unknown',
] as const satisfies readonly Task['status'][];
type _TaskStatusesComplete = Assert<Equal<(typeof TASK_STATUSES)[number], Task['status']>>;

const REVIEW_STATUSES = ['requested', 'passed', 'rejected'] as const satisfies readonly TaskReview['status'][];
type _ReviewStatusesComplete = Assert<Equal<(typeof REVIEW_STATUSES)[number], TaskReview['status']>>;

const METRIC_UNITS = [
  'tokens', 'tokens/s', 'count', 'percent', 'ms', 'bytes', 'currency',
] as const satisfies readonly MetricUnit[];
type _MetricUnitsComplete = Assert<Equal<(typeof METRIC_UNITS)[number], MetricUnit>>;

const METRIC_MODES = ['delta', 'cumulative', 'snapshot'] as const satisfies readonly MetricSample['mode'][];
type _MetricModesComplete = Assert<Equal<(typeof METRIC_MODES)[number], MetricSample['mode']>>;

const GAP_REASONS = ['retention', 'session_changed', 'cursor_ahead', 'overload'] as const satisfies readonly GapReason[];
type _GapReasonsComplete = Assert<Equal<(typeof GAP_REASONS)[number], GapReason>>;

type ResetReason = Extract<ServerMessage, { type: 'reset' }>['reason'];
const RESET_REASONS = ['session_closed', 'session_started', 'host_reset'] as const satisfies readonly ResetReason[];
type _ResetReasonsComplete = Assert<Equal<(typeof RESET_REASONS)[number], ResetReason>>;

const WORK_SESSION_STATUSES = ['active', 'closing', 'closed'] as const satisfies readonly WorkSession['status'][];
type _WorkSessionStatusesComplete = Assert<Equal<(typeof WORK_SESSION_STATUSES)[number], WorkSession['status']>>;

const ALERT_STATES = ['active', 'resolved'] as const satisfies readonly Alert['state'][];
type _AlertStatesComplete = Assert<Equal<(typeof ALERT_STATES)[number], Alert['state']>>;

const INTEGRATION_DISCOVERY_STATES = [
  'ok', 'degraded', 'unsupported',
] as const satisfies readonly IntegrationDiscoveryState[];
type _DiscoveryStatesComplete = Assert<
  Equal<(typeof INTEGRATION_DISCOVERY_STATES)[number], IntegrationDiscoveryState>
>;

const LISTENER_STATES = ['listening', 'failed', 'off'] as const satisfies readonly LanListenerState[];
type _ListenerStatesComplete = Assert<Equal<(typeof LISTENER_STATES)[number], LanListenerState>>;

const NETWORK_CATEGORIES = [
  'Public', 'Private', 'DomainAuthenticated', 'Unknown',
] as const satisfies readonly NetworkCategory[];
type _NetworkCategoriesComplete = Assert<Equal<(typeof NETWORK_CATEGORIES)[number], NetworkCategory>>;

const CONVERSATION_KINDS = ['prompt', 'response'] as const satisfies readonly ConversationMessage['kind'][];
type _ConversationKindsComplete = Assert<Equal<(typeof CONVERSATION_KINDS)[number], ConversationMessage['kind']>>;

const CONVERSATION_STATES = [
  'complete', 'partial', 'redacted', 'unavailable',
] as const satisfies readonly ConversationMessage['state'][];
type _ConversationStatesComplete = Assert<
  Equal<(typeof CONVERSATION_STATES)[number], ConversationMessage['state']>
>;

const CONVERSATION_AVAILABILITY = [
  'available', 'capture_disabled', 'unsupported', 'secure_transport_required',
] as const satisfies readonly ConversationPage['availability'][];
type _ConversationAvailabilityComplete = Assert<
  Equal<(typeof CONVERSATION_AVAILABILITY)[number], ConversationPage['availability']>
>;

const PROVENANCE_METHODS = [
  'reported', 'derived', 'inferred', 'manual', 'unknown',
] as const satisfies readonly Provenance['method'][];
type _ProvenanceMethodsComplete = Assert<Equal<(typeof PROVENANCE_METHODS)[number], Provenance['method']>>;

const ADAPTER_HEALTH_STATUSES = [
  'disconnected', 'connecting', 'healthy', 'degraded', 'failed',
] as const satisfies readonly AdapterHealthPayload['status'][];
type _AdapterHealthStatusesComplete = Assert<
  Equal<(typeof ADAPTER_HEALTH_STATUSES)[number], AdapterHealthPayload['status']>
>;

const SNAPSHOT_MODES = ['demo', 'live'] as const satisfies readonly DashboardSnapshot['mode'][];
type _SnapshotModesComplete = Assert<Equal<(typeof SNAPSHOT_MODES)[number], DashboardSnapshot['mode']>>;

const PANEL_SLOTS = [1, 2, 3, 4, 5, 6, 7, 8] as const satisfies readonly DashboardPanel['slot'][];
type _PanelSlotsComplete = Assert<Equal<(typeof PANEL_SLOTS)[number], DashboardPanel['slot']>>;

const LISTENER_KINDS = ['loopback', 'lan'] as const satisfies readonly ListenerStatus['kind'][];
type _ListenerKindsComplete = Assert<Equal<(typeof LISTENER_KINDS)[number], ListenerStatus['kind']>>;

const LISTENER_PROTOCOLS = ['http', 'https'] as const satisfies readonly ListenerStatus['protocol'][];
type _ListenerProtocolsComplete = Assert<Equal<(typeof LISTENER_PROTOCOLS)[number], ListenerStatus['protocol']>>;

type LanInterfaceFamily = SettingsResponse['lanInterfaces'][number]['family'];
const LAN_INTERFACE_FAMILIES = ['IPv4', 'IPv6'] as const satisfies readonly LanInterfaceFamily[];
type _LanInterfaceFamiliesComplete = Assert<
  Equal<(typeof LAN_INTERFACE_FAMILIES)[number], LanInterfaceFamily>
>;

const HEALTH_STATUSES = ['ok', 'degraded'] as const satisfies readonly HealthResponse['status'][];
type _HealthStatusesComplete = Assert<Equal<(typeof HEALTH_STATUSES)[number], HealthResponse['status']>>;

const ROLLUP_NUMERIC_KEYS = [
  'inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens',
  'reasoningTokens', 'tokensPerSecond', 'firstTokenLatencyMs', 'responseDurationMs',
  'contextUsedTokens', 'contextMaxTokens', 'quotaUsedPercent', 'requests', 'errors', 'retries',
  'activeAgents',
] as const;

export type Validator = (value: unknown, label: string) => void;

/** Resolves the response body type that belongs to each REST operation. */
export interface RestResponseByKind {
  health: HealthResponse;
  capabilities: CapabilitiesResponse;
  integrations: IntegrationsResponse;
  'connect-integration': ConnectIntegrationResponse;
  projects: ProjectsResponse;
  'current-work-session': CurrentWorkSessionResponse;
  'start-work-session': StartWorkSessionResponse;
  'end-work-session': EndWorkSessionResponse;
  snapshot: SnapshotResponse;
  events: EventsResponse;
  metrics: MetricsResponse;
  conversation: ConversationResponse;
  settings: SettingsResponse;
  'pair-begin': PairBeginResponse;
  'pair-complete': PairCompleteResponse;
  'pair-revoke': PairRevokeResponse;
  'pair-devices': PairDevicesResponse;
  'rotate-device': RotateDeviceResponse;
  'api-error': ApiError;
}

export type RestResponseKind = keyof RestResponseByKind;

type MappedRestResponse = RestResponseByKind[RestResponseKind];
/** Compile-time link to src: a new exported response type must be added to the map. */
type _EverySourceResponseIsMapped = Assert<RestResponse extends MappedRestResponse ? true : false>;
type _EveryMappedResponseIsExported = Assert<MappedRestResponse extends RestResponse ? true : false>;

export function expectRecord(value: unknown, label: string): Record<string, unknown> {
  expect(value, `${label} must not be null`).not.toBeNull();
  expect(typeof value, `${label} must be an object`).toBe('object');
  expect(Array.isArray(value), `${label} must not be an array`).toBe(false);
  return value as Record<string, unknown>;
}

export function expectString(value: unknown, label: string): string {
  expect(typeof value, `${label} must be a string`).toBe('string');
  expect((value as string).length, `${label} must not be empty`).toBeGreaterThan(0);
  return value as string;
}

export function expectNullableString(value: unknown, label: string): string | null {
  expect(value === null || typeof value === 'string', `${label} must be a string or null`).toBe(true);
  return value as string | null;
}

export function expectBoolean(value: unknown, label: string): boolean {
  expect(typeof value, `${label} must be a boolean`).toBe('boolean');
  return value as boolean;
}

export function expectSafeInteger(value: unknown, label: string, minimum = 0): number {
  expect(Number.isSafeInteger(value), `${label} must be a safe integer`).toBe(true);
  expect(value as number, `${label} must be >= ${minimum}`).toBeGreaterThanOrEqual(minimum);
  return value as number;
}

export function expectTimestamp(value: unknown, label: string): string {
  expectString(value, label);
  expect(Number.isNaN(Date.parse(value as string)), `${label} must be an RFC3339 timestamp`).toBe(false);
  return value as string;
}

export function expectArray(value: unknown, label: string): unknown[] {
  expect(Array.isArray(value), `${label} must be an array`).toBe(true);
  return value as unknown[];
}

export function expectMeasured(value: unknown, label: string, validate?: Validator): void {
  const measured = expectRecord(value, label);
  expect(Object.prototype.hasOwnProperty.call(measured, 'value'), `${label}.value`).toBe(true);
  expect(isQuality(measured.quality), `${label}.quality`).toBe(true);
  if (measured.quality === 'unavailable') {
    expect(measured.value, `${label}.value must be null when quality is unavailable`).toBeNull();
  } else {
    expect(measured.value, `${label}.value must not be null for quality ${String(measured.quality)}`)
      .not.toBeNull();
    expect(measured.value, `${label}.value must be present or null`).not.toBeUndefined();
    validate?.(measured.value, `${label}.value`);
  }
  if (measured.asOf !== undefined) expectTimestamp(measured.asOf, `${label}.asOf`);
  if (measured.note !== undefined) expectString(measured.note, `${label}.note`);
}

export function expectProvenance(value: unknown, label: string): void {
  const provenance = expectRecord(value, label);
  expect(isQuality(provenance.quality), `${label}.quality`).toBe(true);
  expect(PROVENANCE_METHODS, `${label}.method`).toContain(provenance.method);
  if (provenance.note !== undefined) expectString(provenance.note, `${label}.note`);
  if (provenance.asOf !== undefined) expectTimestamp(provenance.asOf, `${label}.asOf`);
}

export function expectScope(value: unknown, label: string): void {
  const scope = expectRecord(value, label);
  expectString(scope.workSessionId, `${label}.workSessionId`);
  for (const key of ['projectId', 'runtimeSessionId', 'agentId', 'parentAgentId', 'taskId', 'worktreeId']) {
    if (scope[key] !== undefined) expectString(scope[key], `${label}.${key}`);
  }
}

export function expectEventSource(value: unknown, label: string): void {
  const source = expectRecord(value, label);
  expectString(source.integrationId, `${label}.integrationId`);
  expectNullableString(source.sourceVersion, `${label}.sourceVersion`);
  expectString(source.connectionId, `${label}.connectionId`);
  expectNullableString(source.sourceSessionId, `${label}.sourceSessionId`);
  expect(EVENT_METHODS, `${label}.method`).toContain(source.method);
}

export function expectEvent(value: unknown, label: string): NormalizedEvent {
  const event = expectRecord(value, label);
  expect(isEventType(event.type), `${label}.type`).toBe(true);
  expectSafeInteger(event.schemaVersion, `${label}.schemaVersion`, 1);
  expectString(event.eventId, `${label}.eventId`);
  expectEventSource(event.source, `${label}.source`);
  expectTimestamp(event.observedTimestamp, `${label}.observedTimestamp`);
  if (event.sourceTimestamp !== undefined) expectTimestamp(event.sourceTimestamp, `${label}.sourceTimestamp`);
  expect(SEVERITIES, `${label}.severity`).toContain(event.severity);
  expect(isQuality(event.quality), `${label}.quality`).toBe(true);
  expectBoolean(event.containsSensitiveContent, `${label}.containsSensitiveContent`);
  expect(isHostSequence(event.hostSequence), `${label}.hostSequence`).toBe(true);
  expectRecord(event.payload, `${label}.payload`);
  expectScope(event, label);
  if (event.provenance !== undefined) expectProvenance(event.provenance, `${label}.provenance`);
  if (event.correlationId !== undefined) expectString(event.correlationId, `${label}.correlationId`);
  if (event.sourceCursor !== undefined) expectString(event.sourceCursor, `${label}.sourceCursor`);
  return value as NormalizedEvent;
}

export function expectWorkSession(value: unknown, label: string): void {
  if (value === null) return;
  const session = expectRecord(value, label);
  expectString(session.id, `${label}.id`);
  expectTimestamp(session.startedAt, `${label}.startedAt`);
  expect(WORK_SESSION_STATUSES, `${label}.status`).toContain(session.status);
  expectBoolean(session.captureContent, `${label}.captureContent`);
  expectBoolean(session.retainAnonymousAggregates, `${label}.retainAnonymousAggregates`);
  if (session.endedAt !== undefined) expectTimestamp(session.endedAt, `${label}.endedAt`);
}

export function expectCapabilities(value: unknown, label: string): void {
  const capabilities = expectRecord(value, label);
  for (const key of CAPABILITY_KEYS) expectBoolean(capabilities[key], `${label}.${key}`);
}

export function expectAdapterHealth(value: unknown, label: string): void {
  const health = expectRecord(value, label);
  expect(ADAPTER_HEALTH_STATUSES, `${label}.status`).toContain(health.status);
  expectNullableString(health.lastEventAt, `${label}.lastEventAt`);
  if (health.reason !== undefined) expectString(health.reason, `${label}.reason`);
  if (health.retryAt !== undefined) expectTimestamp(health.retryAt, `${label}.retryAt`);
}

export function expectIntegration(value: unknown, label: string): void {
  const integration = expectRecord(value, label);
  expectString(integration.id, `${label}.id`);
  expectString(integration.name, `${label}.name`);
  for (const [index, version] of expectArray(integration.supportedVersions, `${label}.supportedVersions`).entries()) {
    expectString(version, `${label}.supportedVersions[${index}]`);
  }
  expectNullableString(integration.detectedVersion, `${label}.detectedVersion`);
  expectCapabilities(integration.capabilities, `${label}.capabilities`);
}

export function expectConnection(value: unknown, label: string): void {
  const connection = expectRecord(value, label);
  expectString(connection.id, `${label}.id`);
  expectString(connection.integrationId, `${label}.integrationId`);
  expectString(connection.label, `${label}.label`);
  expectAdapterHealth(connection.health, `${label}.health`);
  if (connection.projectId !== undefined) expectString(connection.projectId, `${label}.projectId`);
}

export function expectProject(value: unknown, label: string): void {
  const project = expectRecord(value, label);
  expectString(project.id, `${label}.id`);
  expectString(project.name, `${label}.name`);
  if (project.rootPath !== undefined) expectString(project.rootPath, `${label}.rootPath`);
  expectProvenance(project.provenance, `${label}.provenance`);
}

export function expectRuntimeSession(value: unknown, label: string): void {
  const session = expectRecord(value, label);
  expectString(session.id, `${label}.id`);
  expectString(session.workSessionId, `${label}.workSessionId`);
  expectString(session.connectionId, `${label}.connectionId`);
  expectString(session.sourceSessionId, `${label}.sourceSessionId`);
  for (const [index, agentId] of expectArray(session.agentIds, `${label}.agentIds`).entries()) {
    expectString(agentId, `${label}.agentIds[${index}]`);
  }
  if (session.projectId !== undefined) expectString(session.projectId, `${label}.projectId`);
  if (session.worktreeId !== undefined) expectString(session.worktreeId, `${label}.worktreeId`);
  if (session.startedAt !== undefined) expectTimestamp(session.startedAt, `${label}.startedAt`);
  if (session.endedAt !== undefined) expectTimestamp(session.endedAt, `${label}.endedAt`);
  expectNullableString(session.lastObservedAt, `${label}.lastObservedAt`);
}

export function expectAgent(value: unknown, label: string): void {
  const agent = expectRecord(value, label);
  expectString(agent.id, `${label}.id`);
  expectString(agent.workSessionId, `${label}.workSessionId`);
  expectString(agent.connectionId, `${label}.connectionId`);
  expectString(agent.name, `${label}.name`);
  for (const [index, id] of expectArray(agent.runtimeSessionIds, `${label}.runtimeSessionIds`).entries()) {
    expectString(id, `${label}.runtimeSessionIds[${index}]`);
  }
  expectNullableString(agent.parentAgentId, `${label}.parentAgentId`);
  expect(AGENT_STATUSES, `${label}.status`).toContain(agent.status);
  if (agent.effectiveStatus !== undefined) {
    expect(AGENT_STATUSES, `${label}.effectiveStatus`).toContain(agent.effectiveStatus);
  }
  if (agent.liveness !== undefined) {
    const liveness = expectRecord(agent.liveness, `${label}.liveness`);
    expect(EVENT_METHODS, `${label}.liveness.evidence`).toContain(liveness.evidence);
    expectNullableString(liveness.lastEventAt, `${label}.liveness.lastEventAt`);
  }
  expectProvenance(agent.statusProvenance, `${label}.statusProvenance`);
  expectNullableString(agent.lastObservedAt, `${label}.lastObservedAt`);
  if (agent.parentProvenance !== undefined) expectProvenance(agent.parentProvenance, `${label}.parentProvenance`);
  for (const key of ['projectId', 'taskId', 'worktreeId', 'provider', 'model', 'role', 'activity']) {
    if (agent[key] !== undefined) expectString(agent[key], `${label}.${key}`);
  }
}

export function expectAgentGroup(value: unknown, label: string): void {
  const group = expectRecord(value, label);
  expectString(group.id, `${label}.id`);
  expectString(group.name, `${label}.name`);
  for (const key of ['agentIds', 'runtimeSessionIds']) {
    for (const [index, id] of expectArray(group[key], `${label}.${key}`).entries()) {
      expectString(id, `${label}.${key}[${index}]`);
    }
  }
}

export function expectPanel(value: unknown, label: string): void {
  const panel = expectRecord(value, label);
  expectString(panel.id, `${label}.id`);
  expect(PANEL_SLOTS, `${label}.slot`).toContain(panel.slot);
  if (panel.title !== undefined) expectString(panel.title, `${label}.title`);
  if (panel.target !== null) {
    const target = expectRecord(panel.target, `${label}.target`);
    expect(PANEL_TARGET_KINDS, `${label}.target.kind`).toContain(target.kind);
    expectString(target.id, `${label}.target.id`);
  }
}

export function expectTask(value: unknown, label: string): void {
  const task = expectRecord(value, label);
  expectString(task.id, `${label}.id`);
  expectString(task.workSessionId, `${label}.workSessionId`);
  expectString(task.title, `${label}.title`);
  expect(TASK_STATUSES, `${label}.status`).toContain(task.status);
  for (const key of ['stage', 'ownerAgentId', 'projectId', 'worktreeId', 'waitingForAgentId', 'blockingReason']) {
    if (task[key] !== undefined) expectString(task[key], `${label}.${key}`);
  }
  for (const key of ['assignedAt', 'startedAt', 'completedAt', 'completedSourceAt']) {
    if (task[key] !== undefined) expectTimestamp(task[key], `${label}.${key}`);
  }
  if (task.milestones !== undefined) {
    for (const [index, milestone] of expectArray(task.milestones, `${label}.milestones`).entries()) {
      const entry = expectRecord(milestone, `${label}.milestones[${index}]`);
      expectString(entry.label, `${label}.milestones[${index}].label`);
      if (entry.completedAt !== undefined) expectTimestamp(entry.completedAt, `${label}.milestones[${index}].completedAt`);
    }
  }
  if (task.reviews !== undefined) {
    for (const [index, review] of expectArray(task.reviews, `${label}.reviews`).entries()) {
      const entry = expectRecord(review, `${label}.reviews[${index}]`);
      expect(REVIEW_STATUSES, `${label}.reviews[${index}].status`).toContain(entry.status);
      for (const key of ['reviewerAgentId', 'escalatedToAgentId']) {
        if (entry[key] !== undefined) expectString(entry[key], `${label}.reviews[${index}].${key}`);
      }
      expectTimestamp(entry.timestamp, `${label}.reviews[${index}].timestamp`);
      expectProvenance(entry.provenance, `${label}.reviews[${index}].provenance`);
    }
  }
  if (task.dependsOnTaskIds !== undefined) {
    for (const [index, id] of expectArray(task.dependsOnTaskIds, `${label}.dependsOnTaskIds`).entries()) {
      expectString(id, `${label}.dependsOnTaskIds[${index}]`);
    }
  }
  if (task.relationshipProvenance !== undefined) {
    expectProvenance(task.relationshipProvenance, `${label}.relationshipProvenance`);
  }
}

export function expectWorktree(value: unknown, label: string): void {
  const worktree = expectRecord(value, label);
  expectString(worktree.id, `${label}.id`);
  expectString(worktree.projectId, `${label}.projectId`);
  if (worktree.rootPath !== undefined) expectString(worktree.rootPath, `${label}.rootPath`);
  if (worktree.ownerAgentId !== undefined) expectString(worktree.ownerAgentId, `${label}.ownerAgentId`);
  expectProvenance(worktree.attribution, `${label}.attribution`);
  expectMeasured(worktree.branch, `${label}.branch`, (branch, entryLabel) => expectString(branch, entryLabel));
  expectMeasured(worktree.dirty, `${label}.dirty`, (dirty, entryLabel) => expectBoolean(dirty, entryLabel));
  for (const key of ['changedFiles', 'insertions', 'deletions']) {
    expectMeasured(worktree[key], `${label}.${key}`, (count, entryLabel) =>
      expectSafeInteger(count, entryLabel));
  }
}

export function expectAlert(value: unknown, label: string): void {
  const alert = expectRecord(value, label);
  expectScope(alert, label);
  expectString(alert.id, `${label}.id`);
  expectString(alert.ruleId, `${label}.ruleId`);
  expectString(alert.title, `${label}.title`);
  if (alert.summary !== undefined) expectString(alert.summary, `${label}.summary`);
  expect(SEVERITIES, `${label}.severity`).toContain(alert.severity);
  expect(ALERT_STATES, `${label}.state`).toContain(alert.state);
  expectTimestamp(alert.raisedAt, `${label}.raisedAt`);
  expectBoolean(alert.acknowledged, `${label}.acknowledged`);
  expectBoolean(alert.suppressed, `${label}.suppressed`);
}

export function expectNote(value: unknown, label: string): void {
  const note = expectRecord(value, label);
  expectScope(note, label);
  expectString(note.id, `${label}.id`);
  expectTimestamp(note.createdAt, `${label}.createdAt`);
  expectString(note.text, `${label}.text`);
}

export function expectMetricSample(value: unknown, label: string): void {
  const sample = expectRecord(value, label);
  expectScope(sample, label);
  expectString(sample.metric, `${label}.metric`);
  const scope = expectRecord(sample.scope, `${label}.scope`);
  expect('id' in scope && 'kind' in scope, `${label}.scope`).toBe(true);
  expect(METRIC_SCOPE_KINDS, `${label}.scope.kind`).toContain(scope.kind);
  expectString(scope.id, `${label}.scope.id`);
  expectEventSource(sample.source, `${label}.source`);
  expectMeasured(sample.measurement, `${label}.measurement`, (measurement, entryLabel) =>
    expect(typeof measurement, entryLabel).toBe('number'));
  expect(METRIC_UNITS, `${label}.unit`).toContain(sample.unit);
  expectTimestamp(sample.periodStart, `${label}.periodStart`);
  expectTimestamp(sample.periodEnd, `${label}.periodEnd`);
  expect(METRIC_MODES, `${label}.mode`).toContain(sample.mode);
  if (sample.currency !== undefined) expectString(sample.currency, `${label}.currency`);
  if (sample.assumptions !== undefined) expectString(sample.assumptions, `${label}.assumptions`);
}

export function expectMetricRollup(value: unknown, label: string): void {
  const rollup = expectRecord(value, label);
  expectRecord(rollup.scope, `${label}.scope`);
  for (const key of ROLLUP_NUMERIC_KEYS) {
    expectMeasured(rollup[key], `${label}.${key}`, (measurement, entryLabel) =>
      expect(typeof measurement, entryLabel).toBe('number'));
  }
  expectMeasured(rollup.cost, `${label}.cost`, (cost, entryLabel) => {
    const amount = expectRecord(cost, entryLabel);
    expect(typeof amount.amount, `${entryLabel}.amount`).toBe('number');
    expectString(amount.currency, `${entryLabel}.currency`);
  });
}

export function expectSnapshot(value: unknown, label = 'snapshot'): DashboardSnapshot {
  const snapshot = expectRecord(value, label);
  expectSafeInteger(snapshot.schemaVersion, `${label}.schemaVersion`, 1);
  expect(SNAPSHOT_MODES, `${label}.mode`).toContain(snapshot.mode);
  expectTimestamp(snapshot.asOf, `${label}.asOf`);
  if (snapshot.revision !== undefined) expectSafeInteger(snapshot.revision, `${label}.revision`);
  if (snapshot.capacity !== undefined) {
    const capacity = expectRecord(snapshot.capacity, `${label}.capacity`);
    expectSafeInteger(capacity.agentsDropped, `${label}.capacity.agentsDropped`);
    expectSafeInteger(capacity.tasksDropped, `${label}.capacity.tasksDropped`);
  }
  expectSafeInteger(snapshot.throughHostSequence, `${label}.throughHostSequence`);
  expectWorkSession(snapshot.workSession, `${label}.workSession`);
  const validators: Readonly<Record<string, Validator>> = {
    integrations: expectIntegration,
    connections: expectConnection,
    projects: expectProject,
    runtimeSessions: expectRuntimeSession,
    agents: expectAgent,
    groups: expectAgentGroup,
    panels: expectPanel,
    tasks: expectTask,
    worktrees: expectWorktree,
    alerts: expectAlert,
    notes: expectNote,
    rollups: expectMetricRollup,
    samples: expectMetricSample,
    recentEvents: expectEvent,
  };
  for (const [key, validate] of Object.entries(validators)) {
    for (const [index, entry] of expectArray(snapshot[key], `${label}.${key}`).entries()) {
      validate(entry, `${label}.${key}[${index}]`);
    }
  }
  return value as DashboardSnapshot;
}

export function expectEntityPatch(
  value: unknown, label: string, validate: Validator,
): void {
  const patch = expectRecord(value, label);
  for (const [index, entry] of expectArray(patch.upsert, `${label}.upsert`).entries()) {
    validate(entry, `${label}.upsert[${index}]`);
  }
  for (const [index, id] of expectArray(patch.remove, `${label}.remove`).entries()) {
    expectString(id, `${label}.remove[${index}]`);
  }
  if (patch.order !== undefined) {
    for (const [index, id] of expectArray(patch.order, `${label}.order`).entries()) {
      expectString(id, `${label}.order[${index}]`);
    }
  }
}

export function expectProjectedStatePatch(value: unknown, label = 'state'): ProjectedStatePatch {
  const patch = expectRecord(value, label);
  expectSafeInteger(patch.baseRevision, `${label}.baseRevision`);
  expectSafeInteger(patch.revision, `${label}.revision`);
  expectTimestamp(patch.asOf, `${label}.asOf`);
  for (const [index, entry] of expectArray(patch.groups, `${label}.groups`).entries()) {
    expectAgentGroup(entry, `${label}.groups[${index}]`);
  }
  for (const [index, entry] of expectArray(patch.rollups, `${label}.rollups`).entries()) {
    expectMetricRollup(entry, `${label}.rollups[${index}]`);
  }
  if (patch.capacity !== undefined) {
    const capacity = expectRecord(patch.capacity, `${label}.capacity`);
    expectSafeInteger(capacity.agentsDropped, `${label}.capacity.agentsDropped`);
    expectSafeInteger(capacity.tasksDropped, `${label}.capacity.tasksDropped`);
  }
  if (patch.recentEvents !== undefined) {
    for (const [index, entry] of expectArray(patch.recentEvents, `${label}.recentEvents`).entries()) {
      expectEvent(entry, `${label}.recentEvents[${index}]`);
    }
  }
  const validators: Readonly<Record<string, Validator>> = {
    agents: expectAgent,
    tasks: expectTask,
    alerts: expectAlert,
    worktrees: expectWorktree,
    connections: expectConnection,
    integrations: expectIntegration,
    projects: expectProject,
    notes: expectNote,
  };
  for (const [key, validate] of Object.entries(validators)) {
    if (patch[key] !== undefined) expectEntityPatch(patch[key], `${label}.${key}`, validate);
  }
  return value as ProjectedStatePatch;
}

export function expectClientMessage(value: unknown): ClientMessage {
  expect(isClientMessage(value), 'client message must satisfy isClientMessage').toBe(true);
  const message = expectRecord(value, 'client message');
  expectNullableString(message.workSessionId, 'client message.workSessionId');
  if (message.type === 'hello') {
    expect(
      message.lastHostSequence === null || isHostSequence(message.lastHostSequence),
      'client hello.lastHostSequence',
    ).toBe(true);
  } else {
    expect(isHostSequence(message.hostSequence), 'client ack.hostSequence').toBe(true);
  }
  return value as ClientMessage;
}

export function expectServerMessage(value: unknown): ServerMessage {
  expect(isServerMessage(value), 'server message must satisfy isServerMessage').toBe(true);
  const message = expectRecord(value, 'server message');
  switch (message.type) {
    case 'hello':
      expectSafeInteger(message.schemaVersion, 'hello.schemaVersion', 1);
      expectSafeInteger(message.heartbeatMs, 'hello.heartbeatMs');
      expectNullableString(message.workSessionId, 'hello.workSessionId');
      expectSafeInteger(message.throughHostSequence, 'hello.throughHostSequence');
      break;
    case 'snapshot':
      expectSnapshot(message.snapshot, 'snapshot.snapshot');
      break;
    case 'event.batch':
      expectNullableString(message.workSessionId, 'event.batch.workSessionId');
      expectSafeInteger(message.throughHostSequence, 'event.batch.throughHostSequence');
      for (const [index, event] of expectArray(message.events, 'event.batch.events').entries()) {
        expectEvent(event, `event.batch.events[${index}]`);
      }
      if (message.state !== undefined) expectProjectedStatePatch(message.state, 'event.batch.state');
      break;
    case 'metric.batch':
      expectNullableString(message.workSessionId, 'metric.batch.workSessionId');
      expectSafeInteger(message.throughHostSequence, 'metric.batch.throughHostSequence');
      for (const [index, sample] of expectArray(message.samples, 'metric.batch.samples').entries()) {
        expectMetricSample(sample, `metric.batch.samples[${index}]`);
      }
      break;
    case 'alert':
      expectAlert(message.alert, 'alert.alert');
      expect(isHostSequence(message.hostSequence), 'alert.hostSequence').toBe(true);
      break;
    case 'adapter.health': {
      const event = expectEvent(message.event, 'adapter.health.event');
      expect(event.type, 'adapter.health.event.type').toBe('adapter.health');
      break;
    }
    case 'session.closed':
      expectString(message.workSessionId, 'session.closed.workSessionId');
      expectTimestamp(message.closedAt, 'session.closed.closedAt');
      break;
    case 'reset':
      expectNullableString(message.workSessionId, 'reset.workSessionId');
      expect(RESET_REASONS, 'reset.reason').toContain(message.reason);
      break;
    case 'heartbeat':
      expectTimestamp(message.sentAt, 'heartbeat.sentAt');
      break;
    case 'gap':
      expectNullableString(message.workSessionId, 'gap.workSessionId');
      expectSafeInteger(message.throughHostSequence, 'gap.throughHostSequence');
      expect(
        message.requestedHostSequence === null || isHostSequence(message.requestedHostSequence),
        'gap.requestedHostSequence',
      ).toBe(true);
      expect(
        message.oldestHostSequence === null || isHostSequence(message.oldestHostSequence),
        'gap.oldestHostSequence',
      ).toBe(true);
      expect(GAP_REASONS, 'gap.reason').toContain(message.reason);
      break;
    case 'error':
      expectString(message.code, 'error.code');
      expectString(message.message, 'error.message');
      break;
    default:
      throw new Error(`Unknown server message type: ${String(message.type)}`);
  }
  return value as ServerMessage;
}

function expectDetectedIntegration(value: unknown, label: string): void {
  const detected = expectRecord(value, label);
  expectString(detected.integrationId, `${label}.integrationId`);
  expectBoolean(detected.found, `${label}.found`);
  expectNullableString(detected.lastSeen, `${label}.lastSeen`);
  if (detected.reason !== undefined) expectString(detected.reason, `${label}.reason`);
}

function expectEventsResponse(value: unknown): void {
  const response = expectRecord(value, 'events response');
  if (response.kind === 'events') {
    expectNullableString(response.workSessionId, 'events.workSessionId');
    expectSafeInteger(response.throughHostSequence, 'events.throughHostSequence');
    for (const [index, event] of expectArray(response.events, 'events.events').entries()) {
      expectEvent(event, `events.events[${index}]`);
    }
    expectBoolean(response.hasMore, 'events.hasMore');
    return;
  }
  expect(response.kind, 'events.kind').toBe('gap');
  expectNullableString(response.workSessionId, 'events.workSessionId');
  expectSafeInteger(response.throughHostSequence, 'events.throughHostSequence');
  expect(
    response.requestedHostSequence === null || isHostSequence(response.requestedHostSequence),
    'events.requestedHostSequence',
  ).toBe(true);
  expect(
    response.oldestHostSequence === null || isHostSequence(response.oldestHostSequence),
    'events.oldestHostSequence',
  ).toBe(true);
  expect(GAP_REASONS, 'events.reason').toContain(response.reason);
}

function expectConversationPage(value: unknown): void {
  const page = expectRecord(value, 'conversation response');
  for (const [index, message] of expectArray(page.messages, 'conversation.messages').entries()) {
    const entry = expectRecord(message, `conversation.messages[${index}]`);
    expectString(entry.id, `conversation.messages[${index}].id`);
    expect(CONVERSATION_KINDS, `conversation.messages[${index}].kind`).toContain(entry.kind);
    expectTimestamp(entry.observedAt, `conversation.messages[${index}].observedAt`);
    expectNullableString(entry.text, `conversation.messages[${index}].text`);
    expect(CONVERSATION_STATES, `conversation.messages[${index}].state`).toContain(entry.state);
    if (entry.model !== undefined) expectString(entry.model, `conversation.messages[${index}].model`);
  }
  expectNullableString(page.nextCursor, 'conversation.nextCursor');
  expect(CONVERSATION_AVAILABILITY, 'conversation.availability').toContain(page.availability);
  if (page.reason !== undefined) expectString(page.reason, 'conversation.reason');
}

function expectNotificationSettings(value: unknown, label: string): void {
  const notifications = expectRecord(value, label);
  for (const key of ['agentErrors', 'stalled', 'taskCompleted', 'contextWarnings', 'budgetAlerts', 'sound']) {
    expectBoolean(notifications[key], `${label}.${key}`);
  }
}

function expectSettings(value: unknown): void {
  const settings = expectRecord(value, 'settings response');
  for (const key of [
    'lanEnabled', 'allowLoopbackWithoutToken', 'privacyMode', 'hideProjectNames', 'maskCode',
    'captureContent', 'retainAnonymousAggregates', 'resourceSampling', 'alertSound',
  ]) {
    expectBoolean(settings[key], `settings.${key}`);
  }
  expectNullableString(settings.lanInterface, 'settings.lanInterface');
  expectNullableString(settings.lanLastAddress, 'settings.lanLastAddress');
  expectSafeInteger(settings.port, 'settings.port', 1);
  expect(settings.autoDeleteHours === null || typeof settings.autoDeleteHours === 'number', 'settings.autoDeleteHours')
    .toBe(true);
  expect(typeof settings.maxContentMB, 'settings.maxContentMB').toBe('number');
  expect(THEME_VALUES, 'settings.theme').toContain(settings.theme);
  expect(REDUCED_MOTION_VALUES, 'settings.reducedMotion').toContain(settings.reducedMotion);
  expectNotificationSettings(settings.notifications, 'settings.notifications');
  const thresholds = expectRecord(settings.thresholds, 'settings.thresholds');
  expect(typeof thresholds.stallMinutes, 'settings.thresholds.stallMinutes').toBe('number');
  expect(typeof thresholds.contextWarnPct, 'settings.thresholds.contextWarnPct').toBe('number');
  for (const [index, panel] of expectArray(settings.panels, 'settings.panels').entries()) {
    expectPanel(panel, `settings.panels[${index}]`);
  }
  for (const [index, rule] of expectArray(settings.suppressedAlertRules, 'settings.suppressedAlertRules').entries()) {
    expectString(rule, `settings.suppressedAlertRules[${index}]`);
  }
  const roles = expectRecord(settings.agentRoles, 'settings.agentRoles');
  for (const [integrationId, role] of Object.entries(roles)) {
    expect(AGENT_ROLE_VALUES, `settings.agentRoles.${integrationId}`).toContain(role);
  }
  for (const [index, entry] of expectArray(settings.lanInterfaces, 'settings.lanInterfaces').entries()) {
    const address = expectRecord(entry, `settings.lanInterfaces[${index}]`);
    expectString(address.name, `settings.lanInterfaces[${index}].name`);
    expectString(address.address, `settings.lanInterfaces[${index}].address`);
    expect(LAN_INTERFACE_FAMILIES, `settings.lanInterfaces[${index}].family`).toContain(address.family);
    if (address.virtual !== undefined) expectBoolean(address.virtual, `settings.lanInterfaces[${index}].virtual`);
  }
  if (settings.lanResolvable !== undefined) expectBoolean(settings.lanResolvable, 'settings.lanResolvable');
  if (settings.automaticLanAddress !== undefined) {
    expectNullableString(settings.automaticLanAddress, 'settings.automaticLanAddress');
  }
  if (settings.restartRequired !== undefined) expectBoolean(settings.restartRequired, 'settings.restartRequired');
  if (settings.listeners !== undefined) {
    for (const [index, entry] of expectArray(settings.listeners, 'settings.listeners').entries()) {
      const listener = expectRecord(entry, `settings.listeners[${index}]`);
      expect(LISTENER_KINDS, `settings.listeners[${index}].kind`).toContain(listener.kind);
      expectNullableString(listener.address, `settings.listeners[${index}].address`);
      expect(
        listener.port === null || typeof listener.port === 'number',
        `settings.listeners[${index}].port`,
      ).toBe(true);
      expect(LISTENER_PROTOCOLS, `settings.listeners[${index}].protocol`).toContain(listener.protocol);
      expect(LISTENER_STATES, `settings.listeners[${index}].state`).toContain(listener.state);
      expectNullableString(listener.error, `settings.listeners[${index}].error`);
      expectNullableString(listener.savedInterface, `settings.listeners[${index}].savedInterface`);
      expectNullableString(listener.appliedInterface, `settings.listeners[${index}].appliedInterface`);
      expectNullableString(listener.appliedAddress, `settings.listeners[${index}].appliedAddress`);
      expectNullableString(listener.lastAddressChange, `settings.listeners[${index}].lastAddressChange`);
    }
  }
  if (settings.networkProfiles !== undefined) {
    for (const [index, entry] of expectArray(settings.networkProfiles, 'settings.networkProfiles').entries()) {
      const profile = expectRecord(entry, `settings.networkProfiles[${index}]`);
      expectString(profile.interfaceAlias, `settings.networkProfiles[${index}].interfaceAlias`);
      expect(NETWORK_CATEGORIES, `settings.networkProfiles[${index}].category`).toContain(profile.category);
    }
  }
}

export function expectRestResponse(kind: RestResponseKind, value: unknown): void {
  const body = expectRecord(value, `${kind} response`);
  switch (kind) {
    case 'health':
      expect(HEALTH_STATUSES, 'health.status').toContain(body.status);
      expectString(body.version, 'health.version');
      expectSafeInteger(body.schemaVersion, 'health.schemaVersion', 1);
      if (body.startedAt !== undefined) expectTimestamp(body.startedAt, 'health.startedAt');
      if (body.uptimeSeconds !== undefined) expectSafeInteger(body.uptimeSeconds, 'health.uptimeSeconds');
      break;
    case 'capabilities':
      expect(SNAPSHOT_MODES, 'capabilities.mode').toContain(body.mode);
      for (const key of ['lan', 'secureChat', 'resourceSampling', 'aggregateHistory']) {
        expectBoolean(body[key], `capabilities.${key}`);
      }
      break;
    case 'integrations': {
      const integrations = expectRecord(value, 'integrations response');
      for (const [index, entry] of expectArray(integrations.integrations, 'integrations.integrations').entries()) {
        expectIntegration(entry, `integrations.integrations[${index}]`);
      }
      for (const [index, entry] of expectArray(integrations.connections, 'integrations.connections').entries()) {
        expectConnection(entry, `integrations.connections[${index}]`);
      }
      for (const [index, entry] of expectArray(integrations.detected, 'integrations.detected').entries()) {
        expectDetectedIntegration(entry, `integrations.detected[${index}]`);
      }
      const health = expectRecord(integrations.health, 'integrations.health');
      for (const [integrationId, entry] of Object.entries(health)) {
        expectAdapterHealth(entry, `integrations.health.${integrationId}`);
      }
      expect(INTEGRATION_DISCOVERY_STATES, 'integrations.discovery').toContain(integrations.discovery);
      break;
    }
    case 'connect-integration':
      expectConnection(body.connection, 'connect-integration.connection');
      break;
    case 'projects':
      for (const [index, entry] of expectArray(body.projects, 'projects.projects').entries()) {
        expectProject(entry, `projects.projects[${index}]`);
      }
      break;
    case 'current-work-session':
      expectWorkSession(body.workSession, 'current-work-session.workSession');
      break;
    case 'start-work-session':
      expect(body.workSession, 'start-work-session.workSession must not be null').not.toBeNull();
      expectWorkSession(body.workSession, 'start-work-session.workSession');
      break;
    case 'end-work-session':
      expectString(body.workSessionId, 'end-work-session.workSessionId');
      expectTimestamp(body.closedAt, 'end-work-session.closedAt');
      expectBoolean(body.retainedAnonymousAggregates, 'end-work-session.retainedAnonymousAggregates');
      break;
    case 'snapshot':
      expectSnapshot(value, 'snapshot response');
      break;
    case 'events':
      expectEventsResponse(value);
      break;
    case 'metrics':
      for (const [index, entry] of expectArray(body.rollups, 'metrics.rollups').entries()) {
        expectMetricRollup(entry, `metrics.rollups[${index}]`);
      }
      for (const [index, entry] of expectArray(body.samples, 'metrics.samples').entries()) {
        expectMetricSample(entry, `metrics.samples[${index}]`);
      }
      break;
    case 'conversation':
      expectConversationPage(value);
      break;
    case 'settings':
      expectSettings(value);
      break;
    case 'pair-begin': {
      expectString(body.code, 'pair-begin.code');
      const url = new URL(expectString(body.pairingUrl, 'pair-begin.pairingUrl'));
      expect(['http:', 'https:'], 'pair-begin.pairingUrl protocol').toContain(url.protocol);
      expectTimestamp(body.expiresAt, 'pair-begin.expiresAt');
      break;
    }
    case 'pair-complete':
      expectString(body.deviceId, 'pair-complete.deviceId');
      expectString(body.deviceToken, 'pair-complete.deviceToken');
      break;
    case 'pair-revoke':
      expectString(body.deviceId, 'pair-revoke.deviceId');
      expect(body.revoked, 'pair-revoke.revoked').toBe(true);
      break;
    case 'pair-devices':
      for (const [index, entry] of expectArray(body.devices, 'pair-devices.devices').entries()) {
        const device = expectRecord(entry, `pair-devices.devices[${index}]`);
        expectString(device.deviceId, `pair-devices.devices[${index}].deviceId`);
        expectString(device.name, `pair-devices.devices[${index}].name`);
        expectTimestamp(device.createdAt, `pair-devices.devices[${index}].createdAt`);
        expectNullableString(device.lastSeen, `pair-devices.devices[${index}].lastSeen`);
      }
      break;
    case 'rotate-device':
      expectString(body.deviceId, 'rotate-device.deviceId');
      expectString(body.deviceToken, 'rotate-device.deviceToken');
      break;
    case 'api-error':
      expectString(body.code, 'api-error.code');
      expectString(body.message, 'api-error.message');
      break;
    default:
      throw new Error(`Unhandled REST response kind: ${String(kind)}`);
  }
}
