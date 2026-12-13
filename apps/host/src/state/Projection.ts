import { SCHEMA_VERSION } from '@aidash/contracts';
import type {
  AdapterCapabilities, AdapterHealthPayload, AgentGroup, AgentInstance, AgentPayload, Alert, Connection,
  DashboardSnapshot, EventPayloads, EventSource, Id, Measured, MetricRollup, MetricSample, MetricScope,
  NormalizedEvent, Note, Project, Provenance, Quality, Task, TaskReview, Timestamp, ToolIntegration, UsagePayload,
  WorkSession, Worktree,
} from '@aidash/contracts';
import { orderTimeline } from './Timeline.js';
import { attentionFromAlerts } from '../attention/AttentionRequests.js';

/** How long a value may go unrefreshed before it is labelled stale. */
export const DEFAULT_STALENESS_MS = 120_000;
const MAX_AGENTS = 256;
const MAX_TASKS = 512;
const MAX_WORKTREES = 256;
const MAX_ALERTS = 128;
const MAX_NOTES = 256;
const MAX_SAMPLES = 512;
const MAX_USAGE_KEYS = 16;
const MAX_CONNECTIONS = 64;
const DEFAULT_STALL_MS = 5 * 60_000;
/** A display project name is a single folder segment; anything path-like is rejected. */
const MAX_PROJECT_NAME_LENGTH = 128;

function displayProjectName(value: string | undefined): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_PROJECT_NAME_LENGTH) return undefined;
  if (/[\/\\\u0000-\u001f\u007f]/.test(value)) return undefined;
  return value;
}

/** Old adapter-scoped ids (`project:<tool>:<digest>`) map onto the shared `project:<digest>`. */
function canonicalProjectId(id: Id): Id {
  const match = /^project:[^:]+:([^:]+)$/.exec(id);
  return match ? `project:${match[1]}` : id;
}

function isLogEvidence(method: EventSource['method']): boolean {
  return method === 'jsonl' || method === 'read_only_sqlite';
}

/** What the host knows about an integration beyond the ids observed on events. */
export interface IntegrationDescription {
  /** Catalog id the observed integration id resolves to (for example `claude`). */
  id: Id;
  name: string;
  supportedVersions: readonly string[];
  capabilities: AdapterCapabilities;
}

interface TrackedConnection {
  integrationId: Id;
  health: AdapterHealthPayload;
  sourceVersion: string | null;
}

/** The trailing, human-readable part of a connection id (for example `adapter:claude-code`). */
function connectionSuffix(connectionId: Id): string {
  const separator = connectionId.lastIndexOf(':');
  return separator >= 0 && separator < connectionId.length - 1 ? connectionId.slice(separator + 1) : connectionId;
}

interface Tokens {
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  reasoning: number | null;
  quality: Quality;
  asOf: Timestamp | null;
}

interface UsageRecord {
  mode: 'cumulative' | 'delta' | 'snapshot';
  epoch: string;
  attribution: 'self' | 'includes_descendants' | 'unknown';
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  reasoning: number | null;
  quality: Quality;
  asOf: Timestamp;
  source: EventSource;
  model?: string;
  provider?: string;
}

interface AgentMetrics {
  usage: Map<string, UsageRecord>;
  contextUsed: Measured<number> | null;
  contextMax: Measured<number> | null;
  throughput: Measured<number> | null;
  responseDuration: Measured<number> | null;
  requests: number;
  errors: number;
  streamStart: { atMs: number; outputAtStart: number } | null;
  turnStartOutput: number;
  source: EventSource | null;
}

const EMPTY_TOKENS: Tokens = {
  input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: null,
  quality: 'unavailable', asOf: null,
};

function timestampMs(value: Timestamp | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * The event's own timestamp when it carries a parseable one, else the time the host
 * read it. Backfilling old logs must not make historical agents look freshly active.
 */
function eventTimestamp(event: NormalizedEvent): Timestamp {
  const source = timestampMs(event.sourceTimestamp);
  const observed = timestampMs(event.observedTimestamp);
  // A source clock ahead of the host must not keep an agent "active" into the future.
  if (source !== null && (observed === null || source <= observed)) return event.sourceTimestamp as Timestamp;
  return event.observedTimestamp;
}

function qualityRank(quality: Quality): number {
  switch (quality) {
    case 'exact': return 0;
    case 'derived': return 1;
    case 'estimated': return 2;
    case 'stale': return 3;
    default: return 4;
  }
}

function worseQuality(left: Quality, right: Quality): Quality {
  return qualityRank(left) >= qualityRank(right) ? left : right;
}

function combineQuality(qualities: readonly Quality[]): Quality {
  if (qualities.length === 0) return 'unavailable';
  return qualities.reduce<Quality>((acc, quality) => worseQuality(acc, quality), 'exact');
}

function latestTimestamps(values: readonly (Timestamp | null)[]): Timestamp | null {
  let best: Timestamp | null = null;
  let bestMs = Number.NEGATIVE_INFINITY;
  for (const value of values) {
    const ms = timestampMs(value ?? undefined);
    if (ms !== null && ms > bestMs) {
      bestMs = ms;
      best = value;
    }
  }
  return best;
}

function sumNullable(left: number | null, right: number | null): number | null {
  if (left === null && right === null) return null;
  return (left ?? 0) + (right ?? 0);
}

function maxNullable(left: number | null, right: number | null): number | null {
  if (left === null) return right;
  if (right === null) return left;
  return Math.max(left, right);
}

function addTokens(target: Tokens, record: UsageRecord): Tokens {
  return mergeTokens(target, record);
}

/** True when a token record carries no count at all, whether or not it was observed. */
function hasNoTokenCounts(tokens: Tokens): boolean {
  return tokens.input === null && tokens.output === null && tokens.cacheRead === null &&
    tokens.cacheWrite === null && tokens.reasoning === null;
}

/** The additive identity: no observation at all, as opposed to a member that reported an unknown count. */
function isEmptyTokens(tokens: Tokens): boolean {
  return tokens.asOf === null && hasNoTokenCounts(tokens);
}

function mergeTokens(target: Tokens, extra: Tokens): Tokens {
  // A silent member contributes nothing; a member that observed usage but could not report
  // a count is unknown. Both are all-null, so the timestamp tells them apart: an observation
  // carries an asOf, while the empty accumulator never does.
  if (isEmptyTokens(extra)) return target;
  const targetEmpty = isEmptyTokens(target);
  // Once any member is unknown, the sum is unknown. Do not let a later known member revive it.
  // An all-null observation stays unknown even when its source claims `exact` quality.
  const unknown = extra.quality === 'unavailable' || hasNoTokenCounts(extra) ||
    (!targetEmpty && target.quality === 'unavailable');
  if (unknown) {
    return {
      input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: null,
      quality: 'unavailable',
      asOf: latestTimestamps([target.asOf, extra.asOf]),
    };
  }
  return {
    input: sumNullable(target.input, extra.input),
    output: sumNullable(target.output, extra.output),
    cacheRead: sumNullable(target.cacheRead, extra.cacheRead),
    cacheWrite: sumNullable(target.cacheWrite, extra.cacheWrite),
    reasoning: sumNullable(target.reasoning, extra.reasoning),
    quality: targetEmpty ? extra.quality : worseQuality(target.quality, extra.quality),
    asOf: latestTimestamps([target.asOf, extra.asOf]),
  };
}

function tokensFromUsage(payload: UsagePayload, previous: UsageRecord | null, event: NormalizedEvent): UsageRecord {
  const epoch = payload.counterEpoch ?? '0';
  const base: Omit<UsageRecord, 'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'reasoning'> = {
    mode: payload.usageMode,
    epoch,
    attribution: payload.attribution ?? 'self',
    quality: event.quality,
    asOf: event.observedTimestamp,
    source: event.source,
    ...(payload.model ? { model: payload.model } : {}),
    ...(payload.provider ? { provider: payload.provider } : {}),
  };

  if (!previous || previous.epoch !== epoch) {
    return {
      ...base,
      input: payload.inputTokens, output: payload.outputTokens, cacheRead: payload.cacheReadTokens,
      cacheWrite: payload.cacheWriteTokens, reasoning: payload.reasoningTokens,
    };
  }

  if (payload.usageMode === 'cumulative') {
    // Cumulative snapshots are absolute; keep the highest watermark so replays never double count.
    return {
      ...base,
      input: maxNullable(previous.input, payload.inputTokens),
      output: maxNullable(previous.output, payload.outputTokens),
      cacheRead: maxNullable(previous.cacheRead, payload.cacheReadTokens),
      cacheWrite: maxNullable(previous.cacheWrite, payload.cacheWriteTokens),
      reasoning: maxNullable(previous.reasoning, payload.reasoningTokens),
      quality: worseQuality(previous.quality, event.quality),
    };
  }

  if (payload.usageMode === 'delta') {
    return {
      ...base,
      input: sumNullable(previous.input, payload.inputTokens),
      output: sumNullable(previous.output, payload.outputTokens),
      cacheRead: sumNullable(previous.cacheRead, payload.cacheReadTokens),
      cacheWrite: sumNullable(previous.cacheWrite, payload.cacheWriteTokens),
      reasoning: sumNullable(previous.reasoning, payload.reasoningTokens),
      quality: worseQuality(previous.quality, event.quality),
    };
  }

  return {
    ...base,
    input: payload.inputTokens, output: payload.outputTokens, cacheRead: payload.cacheReadTokens,
    cacheWrite: payload.cacheWriteTokens, reasoning: payload.reasoningTokens,
    quality: worseQuality(previous.quality, event.quality),
  };
}

function measuredNumber(value: number | null, quality: Quality, asOf: Timestamp | null, note: string | undefined,
  nowMs: number, stalenessMs: number): Measured<number> {
  if (value === null) {
    return note ? { value: null, quality: 'unavailable', note } : { value: null, quality: 'unavailable' };
  }
  const age = asOf ? nowMs - (timestampMs(asOf) ?? nowMs) : null;
  const stale = age !== null && age > stalenessMs;
  const effective = stale ? 'stale' : quality;
  const effectiveNote = stale
    ? `stale: ${Math.max(1, Math.round((age ?? 0) / 1000))}s since last observation`
    : note;
  return {
    value, quality: effective,
    ...(asOf ? { asOf } : {}),
    ...(effectiveNote ? { note: effectiveNote } : {}),
  };
}

function measuredString(value: string | null, quality: Quality, asOf: Timestamp,
  note: string | undefined): Measured<string> {
  if (value === null) {
    return note ? { value: null, quality: 'unavailable', note } : { value: null, quality: 'unavailable' };
  }
  return { value, quality, ...(asOf ? { asOf } : {}), ...(note ? { note } : {}) };
}

function measuredBoolean(value: boolean | null, quality: Quality, asOf: Timestamp,
  note: string | undefined): Measured<boolean> {
  if (value === null) {
    return note ? { value: null, quality: 'unavailable', note } : { value: null, quality: 'unavailable' };
  }
  return { value, quality, ...(asOf ? { asOf } : {}), ...(note ? { note } : {}) };
}

/** Projects normalized metadata into a consistent, bounded snapshot. */
export class Projection {
  private readonly agents = new Map<Id, AgentInstance>();
  private readonly metrics = new Map<Id, AgentMetrics>();
  private readonly tasks = new Map<Id, Task>();
  private readonly taskAgents = new Map<Id, Id>();
  private readonly terminalAgents = new Set<Id>();
  private readonly liveLogAgents = new Set<Id>();
  private readonly worktrees = new Map<Id, Worktree>();
  private readonly projects = new Map<Id, Project>();
  /** Integrations that observed each project, so a disabled-only project can be hidden. */
  private readonly projectIntegrations = new Map<Id, Set<Id>>();
  private readonly alerts = new Map<Id, { alert: Alert; integrationId?: Id }>();
  private readonly notes: Note[] = [];
  /** Integration label observed for each projected agent or runtime session id. */
  private readonly agentIntegrations = new Map<Id, Id>();
  /**
   * Integrations that reported each runtime session. Retained after the owning agent is
   * evicted so captured content does not lose its disabled-integration provenance.
   */
  private readonly runtimeIntegrations = new Map<Id, Set<Id>>();
  /** Connection metadata observed on events, bounded to MAX_CONNECTIONS. */
  private readonly connections = new Map<Id, TrackedConnection>();
  private throughHostSequence = 0;
  private asOfMs = Date.now();
  private stateRevision = 0;
  private agentsDropped = 0;
  private tasksDropped = 0;
  private workSessionId: string | null = null;
  private mode: 'demo' | 'live' = 'demo';

  constructor(
    private readonly stalenessMs = DEFAULT_STALENESS_MS,
    private readonly isIntegrationEnabled: (integrationId: Id) => boolean = () => true,
    private readonly describeIntegration: (integrationId: Id) => IntegrationDescription | null = () => null,
    private readonly stallMs: () => number = () => DEFAULT_STALL_MS,
    private readonly hideProjectNames: () => boolean = () => false,
  ) {}

  get revision(): number {
    return this.stateRevision;
  }

  private advance(nowMs = Date.now()): void {
    this.asOfMs = nowMs;
    this.stateRevision++;
  }

  setMode(mode: 'demo' | 'live'): void {
    if (mode === this.mode) return;
    this.mode = mode;
    this.advance();
  }

  apply(event: NormalizedEvent): void {
    if (event.workSessionId !== this.workSessionId || event.hostSequence <= this.throughHostSequence) return;
    this.throughHostSequence = event.hostSequence;
    this.advance();

    // Legacy adapter-scoped ids (`project:<tool>:<digest>`) must resolve to the shared
    // `project:<digest>` before any path records them, or a project filter misses the
    // agents, tasks and worktrees that still carry the old id.
    const normalized: NormalizedEvent = event.projectId
      ? { ...event, projectId: canonicalProjectId(event.projectId) }
      : event;

    this.touchConnection(normalized);
    if (normalized.agentId && !this.touchAgent(normalized)) {
      if (normalized.type.startsWith('task.') && normalized.taskId && !this.tasks.has(normalized.taskId)) this.tasksDropped++;
      return;
    }
    if (normalized.projectId) {
      const projectId = normalized.projectId;
      const projectName = displayProjectName(normalized.projectName);
      const project = this.projects.get(projectId);
      if (!project) {
        this.projects.set(projectId, {
          id: projectId,
          name: projectName ?? projectId,
          provenance: { quality: 'derived', method: 'inferred', note: 'observed in normalized events', asOf: normalized.observedTimestamp },
        });
      } else if (projectName !== undefined && project.name !== projectName) {
        project.name = projectName;
      }
      this.rememberProjectIntegration(projectId, normalized.source.integrationId);
    }

    switch (normalized.type) {
      case 'agent.started':
      case 'agent.status':
      case 'agent.idle':
      case 'agent.stopped':
        this.applyAgent(normalized, normalized.payload as AgentPayload);
        break;
      case 'task.assigned':
      case 'task.started':
      case 'task.updated':
      case 'task.blocked':
      case 'task.completed':
      case 'task.failed':
        this.applyTask(normalized);
        break;
      case 'review.requested':
      case 'review.passed':
      case 'review.rejected':
        this.applyReview(normalized);
        break;
      case 'git.changed':
        this.applyGit(normalized);
        break;
      case 'metric.usage':
        this.applyUsage(normalized, normalized.payload as UsagePayload);
        break;
      case 'metric.context':
        this.applyContext(normalized, normalized.payload as EventPayloads['metric.context']);
        break;
      case 'response.started':
      case 'response.delta':
      case 'response.completed':
        this.applyResponse(normalized);
        break;
      case 'tool.failed': {
        const payload = normalized.payload as EventPayloads['tool.failed'];
        // Denied, interrupted or cancelled calls are not tool errors, mirroring the alert rule.
        if (payload.outcome !== undefined && payload.outcome !== 'error') break;
        this.metricsFor(normalized.agentId, normalized.workSessionId).errors++;
        break;
      }
      default:
        break;
    }
  }

  /** Clears session-scoped state, retaining the host high-water mark. */
  reset(workSessionId: string | null): void {
    this.agents.clear();
    this.metrics.clear();
    this.tasks.clear();
    this.taskAgents.clear();
    this.terminalAgents.clear();
    this.liveLogAgents.clear();
    this.worktrees.clear();
    this.projects.clear();
    this.projectIntegrations.clear();
    this.alerts.clear();
    this.notes.length = 0;
    this.agentIntegrations.clear();
    this.runtimeIntegrations.clear();
    this.connections.clear();
    this.workSessionId = workSessionId;
    this.agentsDropped = 0;
    this.tasksDropped = 0;
    this.advance();
  }

  /**
   * Drops remembered connections whose integration changed enablement, so a tool that
   * is disabled and enabled again starts from fresh health instead of the old report.
   */
  forgetConnections(matches: (integrationId: Id) => boolean): void {
    for (const [id, tracked] of [...this.connections]) {
      if (matches(tracked.integrationId)) this.connections.delete(id);
    }
    // Enablement also changes which existing entities are visible.
    this.advance();
  }

  applyAlert(alert: Alert, integrationId = this.alerts.get(alert.id)?.integrationId): void {
    if (alert.workSessionId !== this.workSessionId) return;
    this.alerts.delete(alert.id);
    this.alerts.set(alert.id, { alert, ...(integrationId === undefined ? {} : { integrationId }) });
    while (this.alerts.size > MAX_ALERTS) {
      const oldest = this.alerts.keys().next().value;
      if (oldest === undefined) break;
      this.alerts.delete(oldest);
    }
    this.advance();
  }

  acknowledgeAlert(alertId: Id): Alert | null {
    const entry = this.alerts.get(alertId);
    if (!entry) return null;
    const next = { ...entry.alert, acknowledged: true };
    this.alerts.set(alertId, { ...entry, alert: next });
    this.advance();
    return next;
  }

  addNote(text: string, scope: { workSessionId: Id; agentId?: Id; taskId?: Id; projectId?: Id }): Note | null {
    if (scope.workSessionId !== this.workSessionId) return null;
    if (this.notes.length >= MAX_NOTES || text.length === 0) return null;
    const note: Note = {
      id: `note:${this.notes.length + 1}:${Date.now()}`,
      createdAt: new Date().toISOString(),
      text: text.slice(0, 2000),
      workSessionId: scope.workSessionId,
      ...(scope.agentId ? { agentId: scope.agentId } : {}),
      ...(scope.taskId ? { taskId: scope.taskId } : {}),
      ...(scope.projectId ? { projectId: scope.projectId } : {}),
    };
    this.notes.push(note);
    this.advance();
    return note;
  }

  agentList(): AgentInstance[] {
    return [...this.agents.values()].filter((agent) => this.isAgentVisible(agent.id));
  }

  /** True when the agent is unknown or belongs to an enabled integration. */
  acceptsAgent(agentId: Id | undefined): boolean {
    return agentId === undefined || this.isAgentVisible(agentId);
  }

  acceptsAlert(alert: Alert): boolean {
    const integrationId = this.alerts.get(alert.id)?.integrationId;
    return this.acceptsAgent(alert.agentId) &&
      (integrationId === undefined || this.isIntegrationEnabled(integrationId) ||
        (alert.ruleId === 'adapter_health' && alert.state === 'resolved'));
  }

  /** True when the runtime session is unknown or belongs only to enabled agents. */
  acceptsRuntimeSession(runtimeSessionId: Id): boolean {
    // A runtime bucket shared by an enabled and a disabled agent is mixed-visibility:
    // the content route reads the whole bucket, so it must not be exposed at all.
    for (const agent of this.agents.values()) {
      if (!agent.runtimeSessionIds.includes(runtimeSessionId)) continue;
      if (!this.isAgentVisible(agent.id)) return false;
    }
    // Evicted agents no longer appear above, but their captured content stays in the
    // RAM store; retained provenance keeps a disabled owner hidden.
    const seen = this.runtimeIntegrations.get(runtimeSessionId);
    if (seen) {
      for (const integrationId of seen) {
        if (!this.isIntegrationEnabled(integrationId)) return false;
      }
    }
    return true;
  }

  private rememberRuntimeIntegration(runtimeSessionId: Id, integrationId: Id): void {
    const seen = this.runtimeIntegrations.get(runtimeSessionId);
    if (seen) {
      seen.add(integrationId);
      // Refresh recency so a still-active runtime bucket is evicted by last-seen,
      // not by its first appearance, keeping retained provenance for hidden agents.
      this.runtimeIntegrations.delete(runtimeSessionId);
      this.runtimeIntegrations.set(runtimeSessionId, seen);
    } else {
      this.runtimeIntegrations.set(runtimeSessionId, new Set([integrationId]));
    }
    while (this.runtimeIntegrations.size > MAX_AGENTS * 2) {
      const oldest = this.runtimeIntegrations.keys().next().value;
      if (oldest === undefined) break;
      this.runtimeIntegrations.delete(oldest);
    }
  }

  private rememberIntegration(id: Id, integrationId: Id): void {
    if (this.agentIntegrations.get(id) === integrationId) return;
    this.agentIntegrations.delete(id);
    this.agentIntegrations.set(id, integrationId);
    while (this.agentIntegrations.size > MAX_AGENTS * 2) {
      const oldest = this.agentIntegrations.keys().next().value;
      if (oldest === undefined) break;
      this.agentIntegrations.delete(oldest);
    }
  }

  private rememberProjectIntegration(projectId: Id, integrationId: Id): void {
    const seen = this.projectIntegrations.get(projectId);
    if (seen) seen.add(integrationId);
    else this.projectIntegrations.set(projectId, new Set([integrationId]));
  }

  /** A project observed only through disabled integrations is as hidden as their agents. */
  private isProjectVisible(projectId: Id): boolean {
    const seen = this.projectIntegrations.get(projectId);
    if (!seen || seen.size === 0) return true;
    for (const integrationId of seen) {
      if (this.isIntegrationEnabled(integrationId)) return true;
    }
    return false;
  }

  private integrationOf(agentId: Id): Id | null {
    return this.agentIntegrations.get(agentId) ?? this.metrics.get(agentId)?.source?.integrationId ?? null;
  }

  private isAgentVisible(agentId: Id): boolean {
    const integrationId = this.integrationOf(agentId);
    return integrationId === null || this.isIntegrationEnabled(integrationId);
  }

  isEmpty(): boolean {
    return this.agents.size === 0 && this.metrics.size === 0 && this.tasks.size === 0 &&
      this.worktrees.size === 0 && this.projects.size === 0 && this.alerts.size === 0 && this.notes.length === 0;
  }

  count(): number {
    return this.agents.size + this.tasks.size + this.worktrees.size + this.projects.size + this.alerts.size + this.notes.length;
  }

  snapshot(
    workSession: WorkSession | null,
    recentEvents: readonly NormalizedEvent[],
    samples: readonly MetricSample[] = [],
  ): DashboardSnapshot {
    const closing = workSession?.status === 'closing';
    const nowMs = this.asOfMs;
    const agents = closing ? [] : this.agentList();
    const groups = closing ? [] : this.buildGroups(agents);
    const rollups = closing ? [] : this.buildRollups(nowMs, groups);
    const computedSamples = closing ? [] : this.buildSamples(nowMs);
    const mergedSamples = closing ? [] : this.boundSamples(computedSamples, samples);
    const tasks = closing ? [] : [...this.tasks.values()]
      .filter((task) => this.acceptsAgent(task.ownerAgentId ?? this.taskAgents.get(task.id)));
    const worktrees = closing ? [] : [...this.worktrees.values()].filter((worktree) => this.acceptsAgent(worktree.ownerAgentId));
    const projects = closing ? [] : [...this.projects.values()]
      .filter((project) => this.isProjectVisible(project.id))
      .map((project) => this.hideProjectNames() ? { ...project, name: project.id } : project);
    const alerts = closing ? [] : [...this.alerts.values()].map(({ alert }) => alert).filter((alert) => this.acceptsAlert(alert));
    const attention = closing ? [] : attentionFromAlerts(alerts);
    const integrationViews = closing ? { connections: [], integrations: [] } : this.buildIntegrationViews();
    return {
      schemaVersion: SCHEMA_VERSION,
      mode: this.mode,
      asOf: new Date(nowMs).toISOString(),
      revision: this.revision,
      capacity: { agentsDropped: closing ? 0 : this.agentsDropped, tasksDropped: closing ? 0 : this.tasksDropped },
      throughHostSequence: this.throughHostSequence,
      workSession,
      integrations: integrationViews.integrations,
      connections: integrationViews.connections,
      projects,
      runtimeSessions: [],
      agents,
      groups,
      panels: [
        { id: 'panel:1', slot: 1, target: null }, { id: 'panel:2', slot: 2, target: null },
        { id: 'panel:3', slot: 3, target: null }, { id: 'panel:4', slot: 4, target: null },
        { id: 'panel:5', slot: 5, target: null }, { id: 'panel:6', slot: 6, target: null },
        { id: 'panel:7', slot: 7, target: null }, { id: 'panel:8', slot: 8, target: null },
      ],
      tasks,
      worktrees,
      alerts,
      attention,
      notes: closing ? [] : this.notes.filter((note) => this.acceptsAgent(note.agentId)),
      rollups,
      samples: mergedSamples,
      recentEvents: closing ? [] : orderTimeline(recentEvents),
    };
  }

  private touchConnection(event: NormalizedEvent): void {
    // Health is reported per connection; any other event only identifies a tool
    // connection when it belongs to an agent or runtime session. Host-owned streams
    // such as local Git or hardware samplers are not tool integrations.
    if (event.type !== 'adapter.health' && event.agentId === undefined && event.runtimeSessionId === undefined) return;
    const integrationId = event.source.integrationId;
    const connectionId = event.source.connectionId;
    if (!integrationId || !connectionId) return;
    const previous = this.connections.get(connectionId);
    // Adapter health events are authoritative. Any other traffic proves the connection
    // is delivering again, so a failure reported earlier must not stick forever.
    const health: AdapterHealthPayload = event.type === 'adapter.health'
      ? event.payload as AdapterHealthPayload
      : { status: 'healthy', lastEventAt: event.observedTimestamp };
    this.connections.delete(connectionId);
    this.connections.set(connectionId, {
      integrationId,
      health,
      sourceVersion: event.source.sourceVersion ?? previous?.sourceVersion ?? null,
    });
    while (this.connections.size > MAX_CONNECTIONS) {
      const oldest = this.connections.keys().next().value;
      if (oldest === undefined) break;
      this.connections.delete(oldest);
    }
  }

  private buildIntegrationViews(): { connections: Connection[]; integrations: ToolIntegration[] } {
    const visible = [...this.connections.entries()]
      .flatMap(([id, tracked]): { id: Id; tracked: TrackedConnection; described: IntegrationDescription }[] => {
        if (!this.isIntegrationEnabled(tracked.integrationId)) return [];
        const described = this.describeIntegration(tracked.integrationId);
        // An id the host cannot resolve to a catalog integration would only publish a
        // fabricated zero-capability entry; omit it until an adapter describes it.
        if (described === null) return [];
        return [{ id, tracked, described }];
      });
    const perIntegration = new Map<Id, number>();
    for (const entry of visible) {
      perIntegration.set(entry.described.id, (perIntegration.get(entry.described.id) ?? 0) + 1);
    }
    const integrations = new Map<Id, ToolIntegration>();
    const connections: Connection[] = [];
    for (const { id, tracked, described } of visible) {
      const integrationId = described.id;
      const name = described.name;
      const shared = (perIntegration.get(integrationId) ?? 0) > 1;
      connections.push({
        id,
        integrationId,
        label: shared ? `${name} · ${connectionSuffix(id)}` : name,
        health: tracked.health,
      });
      const previous = integrations.get(integrationId);
      integrations.set(integrationId, {
        id: integrationId,
        name,
        supportedVersions: described.supportedVersions,
        detectedVersion: tracked.sourceVersion ?? previous?.detectedVersion ?? null,
        capabilities: described.capabilities,
      });
    }
    return { connections, integrations: [...integrations.values()] };
  }

  private touchAgent(event: NormalizedEvent): boolean {
    const id = event.agentId;
    if (!id) return false;
    this.rememberIntegration(id, event.source.integrationId);
    if (event.runtimeSessionId) {
      this.rememberRuntimeIntegration(event.runtimeSessionId, event.source.integrationId);
    }
    const previous = this.agents.get(id);
    if (!previous && this.agents.size >= MAX_AGENTS && !this.evictTerminalAgent(event.parentAgentId)) {
      this.agentsDropped++;
      return false;
    }
    const runtimeSessionIds = new Set(previous?.runtimeSessionIds ?? []);
    if (event.runtimeSessionId && runtimeSessionIds.size < 32) runtimeSessionIds.add(event.runtimeSessionId);
    const projectId = event.projectId ?? previous?.projectId;
    const worktreeId = event.worktreeId ?? previous?.worktreeId;
    const taskId = event.taskId ?? previous?.taskId;
    const parentId = event.parentAgentId ?? previous?.parentAgentId ?? null;
    const previousEvidence = previous?.liveness?.evidence;
    const evidence = previousEvidence && !isLogEvidence(previousEvidence) && isLogEvidence(event.source.method)
      ? previousEvidence : event.source.method;
    const candidateAt = eventTimestamp(event);
    const previousAt = previous?.liveness?.lastEventAt;
    // Out-of-order events must not move liveness backwards.
    const lastEventAt = previousAt && (timestampMs(previousAt) ?? 0) > (timestampMs(candidateAt) ?? 0) ? previousAt : candidateAt;
    const agent: AgentInstance = {
      id,
      workSessionId: event.workSessionId,
      connectionId: event.source.connectionId,
      name: previous?.name ?? id,
      runtimeSessionIds: [...runtimeSessionIds],
      parentAgentId: parentId,
      status: previous?.status ?? 'unknown',
      liveness: { evidence, lastEventAt },
      statusProvenance: previous?.statusProvenance ?? {
        quality: 'unavailable', method: 'unknown', note: 'no status reported', asOf: event.observedTimestamp,
      },
      lastObservedAt: lastEventAt,
      ...(event.parentAgentId && !previous?.parentAgentId
        ? { parentProvenance: { quality: 'exact' as const, method: 'reported' as const, note: 'reported parent/child edge', asOf: event.observedTimestamp } }
        : previous?.parentProvenance ? { parentProvenance: previous.parentProvenance } : {}),
      ...(projectId ? { projectId } : {}),
      ...(worktreeId ? { worktreeId } : {}),
      ...(taskId ? { taskId } : {}),
      ...(previous?.role ? { role: previous.role } : {}),
      ...(previous?.model ? { model: previous.model } : {}),
      ...(previous?.provider ? { provider: previous.provider } : {}),
      ...(previous?.activity ? { activity: previous.activity } : {}),
    };
    this.updateAgentLiveness(agent);
    return true;
  }

  private applyAgent(event: NormalizedEvent, payload: AgentPayload): void {
    if (!event.agentId) return;
    const previous = this.agents.get(event.agentId);
    const agent = this.agents.get(event.agentId);
    if (!agent) return;
    const statusProvenance: Provenance = {
      quality: payload.statusProvenance.quality,
      method: payload.statusProvenance.method,
      ...(payload.statusProvenance.note ? { note: payload.statusProvenance.note } : {}),
      ...(payload.statusProvenance.asOf ? { asOf: payload.statusProvenance.asOf } : {}),
    };
    const role = payload.role ?? previous?.role;
    const model = payload.model ?? previous?.model;
    const provider = payload.provider ?? previous?.provider;
    const activity = payload.activity ?? previous?.activity;
    // Passive session logs can report the completion of a turn on a reusable agent.
    const completedTurn = payload.status === 'completed' && event.type !== 'agent.stopped' &&
      isLogEvidence(event.source.method);
    if ((payload.status === 'completed' && !completedTurn) || payload.status === 'failed' || payload.status === 'cancelled') {
      this.terminalAgents.add(agent.id);
    } else {
      this.terminalAgents.delete(agent.id);
    }
    this.updateAgentLiveness({
      ...agent,
      status: payload.status,
      statusProvenance,
      name: payload.name ?? previous?.name ?? agent.name,
      ...(role ? { role } : {}),
      ...(model ? { model } : {}),
      ...(provider ? { provider } : {}),
      ...(activity ? { activity } : {}),
    });
  }

  private updateAgentLiveness(agent: AgentInstance): void {
    const terminal = this.terminalAgents.has(agent.id);
    if (!terminal && agent.liveness && isLogEvidence(agent.liveness.evidence)) this.liveLogAgents.add(agent.id);
    else this.liveLogAgents.delete(agent.id);
    const effectiveStatus = !terminal && agent.status === 'completed' ? 'idle' : agent.status;
    this.agents.set(agent.id, { ...agent, effectiveStatus });
  }

  /** Commit a single revision for all freshness changes observed at this tick. */
  tick(nowMs = Date.now()): boolean {
    // Terminal agents keep their rollups, so those metrics can still age out.
    if (this.agents.size === this.terminalAgents.size) {
      if (!this.rollupFreshnessChanged(nowMs)) return false;
      this.advance(nowMs);
      return true;
    }
    const stallMs = this.stallMs();
    let changed = false;
    for (const id of this.liveLogAgents) {
      const agent = this.agents.get(id);
      if (!agent || !this.isAgentVisible(id)) continue;
      const lastMs = timestampMs(agent.liveness?.lastEventAt ?? undefined);
      if (lastMs === null) continue;
      const effectiveStatus = nowMs - lastMs >= stallMs ? 'stale' : agent.status === 'completed' ? 'idle' : agent.status;
      if (effectiveStatus === agent.effectiveStatus) continue;
      this.agents.set(id, { ...agent, effectiveStatus });
      changed = true;
    }
    if (changed || this.rollupFreshnessChanged(nowMs)) {
      this.advance(nowMs);
      return true;
    }
    return false;
  }

  private rollupFreshnessChanged(nowMs: number): boolean {
    const wasFresh = this.asOfMs - this.stalenessMs;
    const isFresh = nowMs - this.stalenessMs;
    for (const [id, metrics] of this.metrics) {
      if (!this.agents.has(id) || !this.isAgentVisible(id)) continue;
      const times = [
        timestampMs(this.ownTotals(id).asOf ?? undefined),
        timestampMs(metrics.throughput?.asOf),
        timestampMs(metrics.contextUsed?.asOf),
        timestampMs(metrics.contextMax?.asOf),
        timestampMs(metrics.responseDuration?.asOf),
      ];
      if (times.some((at) => at !== null && at >= wasFresh && at < isFresh)) return true;
    }
    return false;
  }

  private evictTerminalAgent(incomingParentId: Id | undefined): boolean {
    if (!this.terminalAgents.size) return false;
    const protectedIds = new Set<Id>();
    const liveParents = [...this.agents.values()]
      .filter((agent) => !this.terminalAgents.has(agent.id))
      .map((agent) => agent.parentAgentId);
    for (let parentId of [incomingParentId, ...liveParents]) {
      while (parentId && !protectedIds.has(parentId)) {
        protectedIds.add(parentId);
        parentId = this.agents.get(parentId)?.parentAgentId ?? null;
      }
    }
    let oldest: AgentInstance | undefined;
    for (const agent of this.agents.values()) {
      if (!this.terminalAgents.has(agent.id) || protectedIds.has(agent.id)) continue;
      if (!oldest || (agent.lastObservedAt ?? '') < (oldest.lastObservedAt ?? '')) oldest = agent;
    }
    if (!oldest) return false;
    this.agents.delete(oldest.id);
    this.terminalAgents.delete(oldest.id);
    this.metrics.delete(oldest.id);
    for (const task of this.tasks.values()) {
      const owner = task.ownerAgentId ?? this.taskAgents.get(task.id);
      if (owner === oldest.id || (owner === undefined && task.id === oldest.taskId)) {
        this.tasks.delete(task.id);
        this.taskAgents.delete(task.id);
      }
    }
    return true;
  }

  private evictTerminalTask(): boolean {
    let oldest: Task | undefined;
    for (const task of this.tasks.values()) {
      if (!task.completedAt) continue;
      if (!oldest?.completedAt || task.completedAt < oldest.completedAt) oldest = task;
    }
    if (!oldest) return false;
    this.tasks.delete(oldest.id);
    this.taskAgents.delete(oldest.id);
    return true;
  }

  private applyTask(event: NormalizedEvent): void {
    const id = event.taskId;
    if (!id) return;
    const payload = event.payload as EventPayloads['task.assigned'];
    const previous = this.tasks.get(id);
    if (!previous && this.tasks.size >= MAX_TASKS && !this.evictTerminalTask()) {
      this.tasksDropped++;
      return;
    }
    if (previous?.completedAt && event.type !== 'task.updated') {
      const observedOrder = Date.parse(event.observedTimestamp) - Date.parse(previous.completedAt);
      const sourceOrder = event.sourceTimestamp && previous.completedSourceAt
        ? Date.parse(event.sourceTimestamp) - Date.parse(previous.completedSourceAt) : undefined;
      if (observedOrder < 0 || (sourceOrder ?? observedOrder) <= 0) return;
    }

    let status: Task['status'] = previous?.status ?? 'unknown';
    switch (event.type) {
      case 'task.assigned': status = 'queued'; break;
      case 'task.started': status = 'active'; break;
      case 'task.blocked': status = 'blocked'; break;
      case 'task.completed': status = 'completed'; break;
      case 'task.failed': status = 'failed'; break;
      case 'task.updated': status = previous?.status ?? 'active'; break;
      default: break;
    }

    const assignedAt = event.type === 'task.assigned' ? event.observedTimestamp : previous?.assignedAt;
    const startedAt = event.type === 'task.started' ? event.observedTimestamp : previous?.startedAt;
    const terminal = event.type === 'task.completed' || event.type === 'task.failed';
    const completedAt = terminal ? event.observedTimestamp
      : event.type === 'task.updated' ? previous?.completedAt : undefined;
    const completedSourceAt = terminal ? event.sourceTimestamp
      : event.type === 'task.updated' ? previous?.completedSourceAt : undefined;
    const stage = payload.stage ?? previous?.stage;
    const milestones = payload.milestones ?? previous?.milestones;
    const ownerAgentId = payload.ownerAgentId ?? previous?.ownerAgentId;
    const projectId = event.projectId ?? previous?.projectId;
    const worktreeId = event.worktreeId ?? previous?.worktreeId;
    const dependsOnTaskIds = payload.dependsOnTaskIds ?? previous?.dependsOnTaskIds;
    const waitingForAgentId = payload.waitingForAgentId ?? previous?.waitingForAgentId;
    const relationshipProvenance = payload.relationshipProvenance ?? previous?.relationshipProvenance;
    const blockingReason = event.type === 'task.blocked' && payload.reason ? payload.reason : previous?.blockingReason;

    this.tasks.set(id, {
      id,
      workSessionId: event.workSessionId,
      title: payload.title ?? previous?.title ?? id,
      status,
      // Stages are shown only when a source reports them; never inferred from status.
      ...(stage ? { stage } : {}),
      ...(ownerAgentId ? { ownerAgentId } : {}),
      ...(projectId ? { projectId } : {}),
      ...(worktreeId ? { worktreeId } : {}),
      ...(assignedAt ? { assignedAt } : {}),
      ...(startedAt ? { startedAt } : {}),
      ...(completedAt ? { completedAt } : {}),
      ...(completedSourceAt ? { completedSourceAt } : {}),
      ...(milestones ? { milestones } : {}),
      ...(previous?.reviews ? { reviews: previous.reviews } : {}),
      ...(dependsOnTaskIds ? { dependsOnTaskIds } : {}),
      ...(waitingForAgentId ? { waitingForAgentId } : {}),
      ...(relationshipProvenance ? { relationshipProvenance } : {}),
      ...(blockingReason ? { blockingReason } : {}),
    });
    if (event.agentId && !this.taskAgents.has(id)) this.taskAgents.set(id, event.agentId);
    if (event.type === 'task.failed') this.metricsFor(event.agentId ?? ownerAgentId, event.workSessionId).errors++;
  }

  private applyReview(event: NormalizedEvent): void {
    const id = event.taskId;
    if (!id) return;
    const payload = event.payload as EventPayloads['review.requested'];
    const previous = this.tasks.get(id);
    if (!previous) return;
    const status: TaskReview['status'] = event.type === 'review.requested' ? 'requested'
      : event.type === 'review.passed' ? 'passed' : 'rejected';
    const review: TaskReview = {
      status,
      ...(payload.reviewerAgentId ? { reviewerAgentId: payload.reviewerAgentId } : {}),
      ...(payload.escalationAgentId ? { escalatedToAgentId: payload.escalationAgentId } : {}),
      timestamp: event.observedTimestamp,
      provenance: payload.provenance,
    };
    const reviews = [...(previous.reviews ?? []), review].slice(-32);
    const stage = payload.stage ?? previous.stage;
    this.tasks.set(id, {
      ...previous,
      reviews,
      ...(status === 'requested' ? { status: 'reviewing' as const } : {}),
      ...(stage ? { stage } : {}),
    });
  }

  private applyGit(event: NormalizedEvent): void {
    const id = event.worktreeId;
    if (!id) return;
    const payload = event.payload as EventPayloads['git.changed'];
    const previous = this.worktrees.get(id);
    if (!previous && this.worktrees.size >= MAX_WORKTREES) return;
    const quality = payload.attribution?.quality ?? event.quality;
    const attribution: Provenance = payload.attribution ?? { quality, method: 'reported', asOf: event.observedTimestamp };
    const ownerAgentId = event.agentId ?? previous?.ownerAgentId;
    const nowMs = Date.now();
    this.worktrees.set(id, {
      id,
      projectId: event.projectId ?? previous?.projectId ?? 'project:unknown',
      ...(ownerAgentId ? { ownerAgentId } : {}),
      attribution,
      branch: measuredString(payload.branch, quality, event.observedTimestamp, undefined),
      dirty: measuredBoolean(payload.dirty, quality, event.observedTimestamp, undefined),
      changedFiles: measuredNumber(payload.changedFiles, quality, event.observedTimestamp, undefined, nowMs, this.stalenessMs),
      insertions: measuredNumber(payload.insertions, quality, event.observedTimestamp, undefined, nowMs, this.stalenessMs),
      deletions: measuredNumber(payload.deletions, quality, event.observedTimestamp, undefined, nowMs, this.stalenessMs),
    });
  }

  private applyUsage(event: NormalizedEvent, payload: UsagePayload): void {
    const id = event.agentId ?? event.runtimeSessionId;
    if (!id) return;
    const metrics = this.metricsFor(id, event.workSessionId);
    const key = payload.usageKey ?? `${event.source.integrationId}:${event.source.connectionId}:${payload.model ?? ''}`;
    this.rememberIntegration(id, event.source.integrationId);
    const previous = metrics.usage.get(key) ?? null;
    const next = tokensFromUsage(payload, previous, event);
    metrics.usage.delete(key);
    metrics.usage.set(key, next);
    while (metrics.usage.size > MAX_USAGE_KEYS) {
      const oldest = metrics.usage.keys().next().value;
      if (oldest === undefined) break;
      metrics.usage.delete(oldest);
    }
    metrics.source = event.source;
    const agent = this.agents.get(id);
    if (agent) {
      this.agents.set(id, {
        ...agent,
        ...(next.model ? { model: next.model } : {}),
        ...(next.provider ? { provider: next.provider } : {}),
      });
    }
  }

  private applyContext(event: NormalizedEvent, payload: EventPayloads['metric.context']): void {
    const id = event.agentId ?? event.runtimeSessionId;
    if (!id) return;
    this.rememberIntegration(id, event.source.integrationId);
    const metrics = this.metricsFor(id, event.workSessionId);
    metrics.contextUsed = measuredNumber(
      payload.usedTokens,
      payload.usedTokens === null ? 'unavailable' : event.quality,
      event.observedTimestamp,
      payload.usedTokens === null ? 'context usage not reported' : undefined,
      Date.now(),
      this.stalenessMs,
    );
    metrics.contextMax = measuredNumber(
      payload.maxTokens,
      payload.maxTokens === null ? 'unavailable' : event.quality,
      event.observedTimestamp,
      payload.maxTokens === null ? 'context capacity not reported' : undefined,
      Date.now(),
      this.stalenessMs,
    );
  }

  private applyResponse(event: NormalizedEvent): void {
    const id = event.agentId ?? event.runtimeSessionId;
    if (!id) return;
    const metrics = this.metricsFor(id, event.workSessionId);
    const payload = event.payload as EventPayloads['response.completed'];
    const nowMs = timestampMs(event.observedTimestamp) ?? Date.now();
    const output = this.outputTotal(metrics);

    if (event.type === 'response.started' || (event.type === 'response.delta' && !metrics.streamStart)) {
      metrics.streamStart = { atMs: nowMs, outputAtStart: output };
      metrics.turnStartOutput = output;
      return;
    }

    if (event.type !== 'response.completed') return;

    metrics.requests++;
    const stream = metrics.streamStart;
    const durationMs = payload.durationMs ?? (stream ? Math.max(0, nowMs - stream.atMs) : null);
    const outputDelta = stream ? Math.max(0, output - stream.outputAtStart) : Math.max(0, output - metrics.turnStartOutput);
    if (durationMs !== null && durationMs > 0 && outputDelta > 0) {
      const note = stream
        ? 'derived: tokens/s over measured streaming interval'
        : 'derived: average response throughput';
      metrics.throughput = {
        value: outputDelta / (durationMs / 1000),
        quality: 'derived',
        asOf: event.observedTimestamp,
        note,
      };
    } else if (!metrics.throughput) {
      metrics.throughput = { value: null, quality: 'unavailable', note: 'no measured generation interval' };
    }
    if (durationMs !== null) {
      metrics.responseDuration = measuredNumber(
        durationMs, 'derived', event.observedTimestamp, 'derived: response wall time', Date.now(), this.stalenessMs,
      );
    }
    metrics.streamStart = null;
    metrics.turnStartOutput = output;
  }

  private metricsFor(agentId: Id | undefined, workSessionId: Id): AgentMetrics {
    const key = agentId ?? `session:${workSessionId}`;
    const existing = this.metrics.get(key);
    if (existing) return existing;
    const created: AgentMetrics = {
      usage: new Map(), contextUsed: null, contextMax: null, throughput: null, responseDuration: null,
      requests: 0, errors: 0, streamStart: null, turnStartOutput: 0, source: null,
    };
    this.metrics.set(key, created);
    return created;
  }

  private outputTotal(metrics: AgentMetrics): number {
    let total = 0;
    for (const record of metrics.usage.values()) total += record.output ?? 0;
    return total;
  }

  private ownTotals(agentId: Id): Tokens {
    const metrics = this.metrics.get(agentId);
    if (!metrics) return { ...EMPTY_TOKENS };
    let totals: Tokens = { ...EMPTY_TOKENS };
    for (const record of metrics.usage.values()) totals = addTokens(totals, record);
    return totals;
  }

  private hasInclusiveUsage(agentId: Id): boolean {
    const metrics = this.metrics.get(agentId);
    if (!metrics) return false;
    for (const record of metrics.usage.values()) {
      if (record.attribution === 'includes_descendants') return true;
    }
    return false;
  }

  /** True when an inclusive ancestor inside `members` already covers this agent's usage. */
  private coveredWithin(agentId: Id, members: ReadonlySet<Id>): boolean {
    let cursor = this.agents.get(agentId)?.parentAgentId ?? null;
    let guard = 0;
    while (cursor && guard++ < 64) {
      if (members.has(cursor) && this.hasInclusiveUsage(cursor)) return true;
      cursor = this.agents.get(cursor)?.parentAgentId ?? null;
    }
    return false;
  }

  private aggregate(agentIds: readonly Id[]): Tokens {
    const members = new Set(agentIds);
    let totals: Tokens = { ...EMPTY_TOKENS };
    for (const id of agentIds) {
      if (this.coveredWithin(id, members)) continue;
      totals = mergeTokens(totals, this.ownTotals(id));
    }
    return totals;
  }

  private buildGroups(agents: readonly AgentInstance[]): AgentGroup[] {
    const children = new Map<Id, AgentInstance[]>();
    for (const agent of agents) {
      if (!agent.parentAgentId) continue;
      const list = children.get(agent.parentAgentId) ?? [];
      list.push(agent);
      children.set(agent.parentAgentId, list);
    }
    const groups: AgentGroup[] = [];
    for (const [parentId, list] of children) {
      const parent = this.agents.get(parentId);
      // A group whose parent belongs to a disabled integration is not a view of
      // that integration; hide it rather than expose the disabled parent's name.
      if (parent && !this.isAgentVisible(parent.id)) continue;
      const runtimeSessionIds = new Set<Id>();
      for (const child of list) for (const id of child.runtimeSessionIds) runtimeSessionIds.add(id);
      groups.push({
        id: `group:${parentId}`,
        name: parent ? `${parent.name} team` : `${parentId} team`,
        agentIds: list.map((agent) => agent.id),
        runtimeSessionIds: [...runtimeSessionIds],
      });
    }
    return groups;
  }

  private throughputFor(agentIds: readonly Id[], nowMs: number): Measured<number> {
    const values: number[] = [];
    let asOf: Timestamp | null = null;
    let quality: Quality = 'derived';
    let note: string | undefined;
    for (const id of agentIds) {
      const measured = this.metrics.get(id)?.throughput;
      if (!measured || measured.value === null) continue;
      values.push(measured.value);
      asOf = latestTimestamps([asOf, measured.asOf ?? null]);
      if (measured.quality !== 'derived') quality = worseQuality(quality, measured.quality);
      if (measured.note) note = measured.note;
    }
    if (values.length === 0) {
      return { value: null, quality: 'unavailable', note: 'throughput unavailable: no measured generation interval' };
    }
    const value = values.reduce((sum, item) => sum + item, 0) / values.length;
    return measuredNumber(value, quality, asOf, values.length > 1 ? 'derived: mean of per-agent throughputs' : note,
      nowMs, this.stalenessMs);
  }

  private buildRollups(nowMs: number, groups: readonly AgentGroup[]): MetricRollup[] {
    const rollups: MetricRollup[] = [];
    const agentIds = [...this.agents.keys()].filter((id) => this.isAgentVisible(id));

    for (const id of agentIds) {
      const metrics = this.metrics.get(id) ?? null;
      rollups.push(this.rollup({ kind: 'agent', id }, this.ownTotals(id), [id], metrics, nowMs));
    }

    for (const group of groups) {
      rollups.push(this.rollup({ kind: 'group', id: group.id }, this.aggregate(group.agentIds), group.agentIds, null, nowMs));
    }

    const projects = new Map<Id, Id[]>();
    const connections = new Map<Id, Id[]>();
    for (const agent of this.agents.values()) {
      if (!this.isAgentVisible(agent.id)) continue;
      const projectId = agent.projectId ?? 'project:unknown';
      const projectList = projects.get(projectId) ?? [];
      projectList.push(agent.id);
      projects.set(projectId, projectList);
      const connectionList = connections.get(agent.connectionId) ?? [];
      connectionList.push(agent.id);
      connections.set(agent.connectionId, connectionList);
    }
    for (const [projectId, members] of projects) {
      rollups.push(this.rollup({ kind: 'project', id: projectId }, this.aggregate(members), members, null, nowMs));
    }
    for (const [connectionId, members] of connections) {
      rollups.push(this.rollup({ kind: 'connection', id: connectionId }, this.aggregate(members), members, null, nowMs));
    }
    if (this.workSessionId) {
      rollups.push(this.rollup(
        { kind: 'workSession', id: this.workSessionId }, this.aggregate(agentIds), agentIds, null, nowMs,
      ));
    }
    return rollups;
  }

  private rollup(scope: MetricScope, totals: Tokens, agentIds: readonly Id[], metrics: AgentMetrics | null,
    nowMs: number): MetricRollup {
    const totalTokens = totals.input === null && totals.output === null ? null : (totals.input ?? 0) + (totals.output ?? 0);
    const contextUsed = metrics?.contextUsed ?? null;
    const contextMax = metrics?.contextMax ?? null;
    const active = agentIds.filter((id) => {
      const status = this.agents.get(id)?.effectiveStatus;
      return status === 'active' || status === 'awaiting_tool' || status === 'awaiting_other_agent' || status === 'connecting';
    }).length;
    return {
      scope,
      inputTokens: measuredNumber(totals.input, totals.quality, totals.asOf, undefined, nowMs, this.stalenessMs),
      outputTokens: measuredNumber(totals.output, totals.quality, totals.asOf, undefined, nowMs, this.stalenessMs),
      totalTokens: measuredNumber(totalTokens, totals.quality, totals.asOf, 'sum of input and output tokens', nowMs, this.stalenessMs),
      cacheReadTokens: measuredNumber(totals.cacheRead, totals.quality, totals.asOf, undefined, nowMs, this.stalenessMs),
      cacheWriteTokens: measuredNumber(totals.cacheWrite, totals.quality, totals.asOf, undefined, nowMs, this.stalenessMs),
      reasoningTokens: measuredNumber(totals.reasoning, totals.quality, totals.asOf, undefined, nowMs, this.stalenessMs),
      tokensPerSecond: this.throughputFor(agentIds, nowMs),
      firstTokenLatencyMs: { value: null, quality: 'unavailable', note: 'first-token timing not reported by source' },
      responseDurationMs: metrics?.responseDuration
        ?? { value: null, quality: 'unavailable', note: 'no completed response timing' },
      contextUsedTokens: metrics
        ? (contextUsed ?? { value: null, quality: 'unavailable', note: 'context usage not reported' })
        : { value: null, quality: 'unavailable', note: 'context is per agent; not summed' },
      contextMaxTokens: metrics
        ? (contextMax ?? { value: null, quality: 'unavailable', note: 'context capacity not reported' })
        : { value: null, quality: 'unavailable', note: 'context is per agent; not summed' },
      quotaUsedPercent: { value: null, quality: 'unavailable', note: 'quota not exposed by source' },
      cost: { value: null, quality: 'unavailable', note: 'no reported or verified price' },
      requests: metrics
        ? { value: metrics.requests, quality: 'derived', note: 'counted from completed responses', ...(totals.asOf ? { asOf: totals.asOf } : {}) }
        : { value: null, quality: 'unavailable', note: 'request counts are per agent' },
      errors: metrics
        ? { value: metrics.errors, quality: 'derived', note: 'counted from observed failure events', ...(totals.asOf ? { asOf: totals.asOf } : {}) }
        : { value: null, quality: 'unavailable', note: 'error counts are per agent' },
      retries: { value: null, quality: 'unavailable', note: 'retry count not reported by source' },
      activeAgents: { value: active, quality: 'derived', asOf: new Date(nowMs).toISOString() },
    };
  }

  private buildSamples(nowMs: number): MetricSample[] {
    const workSessionId = this.workSessionId;
    if (!workSessionId) return [];
    const samples: MetricSample[] = [];
    const asOf = new Date(nowMs).toISOString();
    for (const [agentId, metrics] of this.metrics) {
      if (!this.isAgentVisible(agentId)) continue;
      const used = metrics.contextUsed;
      if (!used || used.value === null) continue;
      const max = metrics.contextMax;
      const maxValue = max?.value ?? null;
      const known = maxValue !== null && maxValue > 0;
      const percent = known ? ((used.value ?? 0) / (maxValue ?? 1)) * 100 : null;
      const source = metrics.source ?? {
        integrationId: 'derived', sourceVersion: null, connectionId: 'host', sourceSessionId: null, method: 'derived' as const,
      };
      samples.push({
        workSessionId,
        agentId,
        metric: 'context.percent',
        scope: { kind: 'agent', id: agentId },
        source,
        measurement: measuredNumber(
          percent, percent === null ? 'unavailable' : 'derived', used.asOf ?? null,
          percent === null ? 'context capacity not reported; percent unavailable' : 'derived from reported used and capacity',
          nowMs, this.stalenessMs,
        ),
        unit: 'percent',
        periodStart: used.asOf ?? asOf,
        periodEnd: used.asOf ?? asOf,
        mode: 'snapshot',
      });
    }

    const providerTotals = new Map<string, { totals: Tokens; source: EventSource | null }>();
    const modelTotals = new Map<string, { totals: Tokens; source: EventSource | null }>();
    const visibleMetrics = new Set([...this.metrics.keys()].filter((id) => this.isAgentVisible(id)));
    for (const [agentId, metrics] of this.metrics) {
      if (!visibleMetrics.has(agentId)) continue;
      if (this.coveredWithin(agentId, visibleMetrics)) continue;
      for (const record of metrics.usage.values()) {
        const provider = record.provider ?? 'unknown';
        const model = record.model ?? 'unknown';
        const providerEntry = providerTotals.get(provider) ?? { totals: { ...EMPTY_TOKENS }, source: metrics.source };
        providerEntry.totals = addTokens(providerEntry.totals, record);
        providerTotals.set(provider, providerEntry);
        const modelEntry = modelTotals.get(model) ?? { totals: { ...EMPTY_TOKENS }, source: metrics.source };
        modelEntry.totals = addTokens(modelEntry.totals, record);
        modelTotals.set(model, modelEntry);
      }
    }
    for (const [provider, entry] of providerTotals) {
      samples.push(this.aggregateSample('tokens.total.byProvider', provider, entry.totals, entry.source, nowMs));
    }
    for (const [model, entry] of modelTotals) {
      samples.push(this.aggregateSample('tokens.total.byModel', model, entry.totals, entry.source, nowMs));
    }
    return samples;
  }

  private aggregateSample(baseMetric: string, label: string, totals: Tokens, source: EventSource | null,
    nowMs: number): MetricSample {
    const value = totals.input === null && totals.output === null ? null : (totals.input ?? 0) + (totals.output ?? 0);
    const resolvedSource = source ?? {
      integrationId: 'derived', sourceVersion: null, connectionId: 'host', sourceSessionId: null, method: 'derived' as const,
    };
    const asOf = totals.asOf ?? new Date(nowMs).toISOString();
    return {
      workSessionId: this.workSessionId ?? '',
      // The group label is a structured suffix so each provider/model keeps its own
      // dashboard series key; equal timestamps then cannot overwrite another group.
      metric: `${baseMetric}:${label}`,
      // The scope stays the WorkSession so session-scoped metric queries include this
      // aggregate; the provider/model label is carried by the metric key above.
      scope: { kind: 'workSession', id: this.workSessionId ?? '' },
      source: resolvedSource,
      measurement: measuredNumber(value, totals.quality, totals.asOf, `aggregate for ${label}`, nowMs, this.stalenessMs),
      unit: 'tokens',
      periodStart: asOf,
      periodEnd: asOf,
      mode: 'cumulative',
      assumptions: `leaf-reported usage grouped by ${baseMetric.endsWith('byProvider') ? 'provider' : 'model'}`,
    };
  }

  /**
   * The projection's own samples (per-agent context, provider/model aggregates) are kept
   * first; the aggregator's series are trimmed by the oldest `periodEnd` so a late or
   * out-of-order delivery cannot displace newer points. This reserves the headroom the
   * aggregator budget was designed for.
   */
  private boundSamples(computed: readonly MetricSample[], external: readonly MetricSample[]): MetricSample[] {
    const reserved = computed.length > MAX_SAMPLES
      ? computed.slice(computed.length - MAX_SAMPLES)
      : computed;
    const room = Math.max(0, MAX_SAMPLES - reserved.length);
    const keptExternal = external.length > room
      ? [...external]
        .sort((left, right) =>
          (timestampMs(left.periodEnd) ?? Number.NEGATIVE_INFINITY) -
          (timestampMs(right.periodEnd) ?? Number.NEGATIVE_INFINITY))
        .slice(external.length - room)
      : external;
    return [...reserved, ...keptExternal];
  }
}
