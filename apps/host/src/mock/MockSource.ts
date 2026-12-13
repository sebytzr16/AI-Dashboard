import { CAPABILITY_KEYS, SCHEMA_VERSION } from '@aidash/contracts';
import type {
  Adapter, AdapterBackfill, AdapterCapabilities, AdapterDetection, AdapterEvent, AdapterHealthPayload,
  ConnectionOptions, ConversationMessage, ConversationPage, EventPayloads, EventType, Provenance, Quality,
  RuntimeSession, Severity, UsagePayload,
} from '@aidash/contracts';
import { ManualClock, systemClock } from './clock.js';
import type { MockClock, MockTimer } from './clock.js';
import { createRng, hashSeed } from './prng.js';
import type { MockRng } from './prng.js';
import {
  INCIDENT_AWAITING_TOOL_KEY, INCIDENT_COMPLETED_KEYS, INCIDENT_FAILING_KEY, INCIDENT_LEAD_KEY,
  agentSpecsFor, tasksFor,
} from './scenarios.js';
import type { DemoAgentSpec, DemoToolId } from './scenarios.js';

export const MOCK_SCENARIOS = ['solo', 'founder', 'swarm20', 'incident', 'swarm50', 'unsupported'] as const;
export type MockScenario = (typeof MOCK_SCENARIOS)[number];
/** Historic scenario name retained as an input alias only. */
export type MockScenarioInput = MockScenario | 'unsupported-telemetry';

export const SCENARIO_ENV_VAR = 'AIDASH_SCENARIO';
export const DEFAULT_SCENARIO: MockScenario = 'founder';

export function listScenarios(): readonly MockScenario[] {
  return MOCK_SCENARIOS;
}

/** Resolves config or environment input; unknown values fall back deterministically. */
export function resolveScenario(input: unknown, fallback: MockScenario = DEFAULT_SCENARIO): MockScenario {
  const normalized = typeof input === 'string' ? input.trim().toLowerCase() : '';
  for (const scenario of MOCK_SCENARIOS) {
    if (scenario === normalized) return scenario;
  }
  if (normalized === 'unsupported-telemetry') return 'unsupported';
  return fallback;
}

export interface MockSourceOptions {
  /** Numeric or text seed; identical seeds produce identical event streams. */
  seed?: number | string;
  /** Injectable time source; defaults to the system clock. */
  clock?: MockClock;
  /** Environment map used when no scenario argument is supplied. Defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
}

interface UsageCounters {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
}

interface AgentState {
  spec: DemoAgentSpec;
  id: string;
  runtimeSessionId: string;
  projectId: string;
  worktreeId: string | null;
  usage: UsageCounters;
  /** Tokens accrued since the last usage sample was emitted. */
  usageAccrual: UsageCounters;
  /** Clock time the last accrual was booked. */
  accruedAtMs: number;
  /** Clock time the last cumulative usage sample was emitted. */
  usageReportedAtMs: number;
  contextUsed: number;
  contextMax: number | null;
  messages: ConversationMessage[];
  messageCount: number;
  currentTool: string;
  gitChangedFiles: number;
  gitInsertions: number;
  gitDeletions: number;
}

interface StreamingMessage {
  id: string;
  deltasLeft: number;
  chunks: number;
}

interface PendingTool {
  tool: string;
  invocationId: string;
  failing: boolean;
}

type TaskPhase = 'queued' | 'working' | 'streaming' | 'self_audit' | 'peer_review' | 'rework' | 'completed';

interface FounderTask {
  id: string;
  baseTitle: string;
  title: string;
  workerKey: string;
  worktreeId: string;
  branch: string;
  phase: TaskPhase;
  cycle: number;
  toolsDone: number;
  toolsTarget: number;
  prompted: boolean;
  message: StreamingMessage | null;
  pendingTool: PendingTool | null;
  rejections: number;
  completedAtTick: number;
  changedFiles: number;
  insertions: number;
  deletions: number;
}

interface EmitSpec<K extends EventType> {
  type: K;
  payload: EventPayloads[K];
  agent: AgentState | null;
  sourceTool?: DemoToolId;
  projectId?: string;
  taskId?: string;
  worktreeId?: string;
  severity?: Severity;
  quality?: Quality;
  sensitive?: boolean;
  provenance?: Provenance;
}

const REPORTED: Provenance = { quality: 'exact', method: 'reported' };
const GIT_ATTRIBUTION: Provenance = {
  quality: 'derived', method: 'derived',
  note: 'Synthetic demo worktree counts derived from simulated edits.',
};
const PRICING_NOTE =
  'Token counts are synthetic demo values; any cost shown is an estimate from published list prices, never a billed amount.';
const TOOL_NAMES = ['edit', 'bash', 'read', 'grep'] as const;
const REVIEW_REASONS = [
  'Rejected: the demo auth edge case needs an orchestration decision.',
  'Rejected: coverage for the demo worktree regression is still missing.',
  'Rejected: reuse the bounded helper instead of a second scan.',
  'Rejected: the demo perf change needs a measured before/after.',
] as const;
const MESSAGE_BUFFER_LIMIT = 6;
const HEALTH_DEGRADED_AT = 120;
const HEALTH_RECOVERED_AT = 150;
/** One usage sample per agent per second keeps the 1 Hz series in step with totals. */
const USAGE_REPORT_INTERVAL_MS = 1_000;

interface UsageRate {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * Tokens generated per wall-clock second. Token deltas are accrued against the
 * simulated clock, so the per-second series and the cumulative totals advance at
 * the same rate instead of the series bursting once per response.
 */
const USAGE_RATES: Readonly<Record<string, UsageRate>> = {
  anthropic: { input: 120, output: 60, cacheRead: 240, cacheWrite: 40 },
  openai: { input: 90, output: 50, cacheRead: 180, cacheWrite: 0 },
  deepseek: { input: 160, output: 80, cacheRead: 220, cacheWrite: 0 },
  default: { input: 50, output: 25, cacheRead: 0, cacheWrite: 0 },
};

/** Deterministic synthetic adapter. Emits demo-labeled metadata through the adapter boundary. */
export class MockSource implements Adapter {
  readonly id = 'mock';
  readonly name = 'Synthetic demo';
  readonly supportedVersions = ['1'];
  readonly scenario: MockScenario;

  private readonly clock: MockClock;
  private readonly seed: number;
  private rng: MockRng;
  private options: ConnectionOptions | null = null;
  private listener: ((event: AdapterEvent) => void) | null = null;
  private timer: MockTimer | null = null;
  private abortHandler: (() => void) | null = null;

  private readonly agents = new Map<string, AgentState>();
  private readonly streamStartedAt = new Map<string, number>();
  private founderTasks: FounderTask[] = [];
  private swarmAgents: AgentState[] = [];
  private readonly swarmStep = new Map<string, number>();
  private incidentChildren: AgentState[] = [];
  private readonly incidentStep = new Map<string, number>();
  private readonly incidentSettled = new Set<string>();
  private incidentLeadStep = 0;
  private incidentQuiet = true;
  private incidentQuietTicks = 0;
  private taskCursor = 0;
  private orchestratorStep = 0;
  private reviewerStep = 0;
  private soloStep = 0;
  private unsupportedStep = 0;
  private tickCount = 0;
  private eventCount = 0;
  private forcedRejectionPending = true;
  private healthBlipDone = false;
  private healthStatus: AdapterHealthPayload['status'] = 'disconnected';
  private healthReason: string | null = null;
  private lastEventAt: string | null = null;
  private burst = true;
  private burstTicks = 0;

  constructor(scenario?: MockScenarioInput | null, options: MockSourceOptions = {}) {
    const env = options.env ?? process.env;
    this.scenario = resolveScenario(scenario ?? env[SCENARIO_ENV_VAR], DEFAULT_SCENARIO);
    this.clock = options.clock ?? systemClock;
    const seedSource = options.seed;
    this.seed = typeof seedSource === 'number'
      ? seedSource >>> 0
      : hashSeed(seedSource ?? `aidash-demo:${this.scenario}`);
    this.rng = createRng(this.seed);
  }

  async detect(): Promise<AdapterDetection> {
    return { detected: true, sourceVersion: '1', permissionRequired: false };
  }

  async connect(options: ConnectionOptions): Promise<void> {
    if (!options || typeof options !== 'object') throw new TypeError('Connection options are required');
    if (typeof options.workSessionId !== 'string' || options.workSessionId.length === 0 || options.workSessionId.length > 128) {
      throw new TypeError('Invalid WorkSession id');
    }
    if (typeof options.connectionId !== 'string' || options.connectionId.length === 0 || options.connectionId.length > 128) {
      throw new TypeError('Invalid connection id');
    }
    if (!options.boundary || typeof options.boundary.startedAt !== 'string') throw new TypeError('Invalid boundary');
    if (!options.signal || typeof options.signal.aborted !== 'boolean') throw new TypeError('An AbortSignal is required');

    this.stop();
    if (this.options && this.abortHandler) this.options.signal.removeEventListener('abort', this.abortHandler);
    this.options = options;
    this.abortHandler = () => this.stop();
    options.signal.addEventListener('abort', this.abortHandler, { once: true });
    this.resetState();
    this.healthStatus = 'connecting';
    this.healthReason = null;
  }

  async disconnect(): Promise<void> {
    this.stop();
    if (this.options && this.abortHandler) this.options.signal.removeEventListener('abort', this.abortHandler);
    this.abortHandler = null;
    this.options = null;
    this.healthStatus = 'disconnected';
    this.healthReason = null;
  }

  async listSessions(): Promise<readonly RuntimeSession[]> {
    const options = this.options;
    if (!options || options.signal.aborted) return [];
    return [...this.agents.values()].map((agent) => ({
      id: agent.runtimeSessionId,
      workSessionId: options.workSessionId,
      connectionId: this.connectionIdFor(options.connectionId, agent.spec.tool),
      sourceSessionId: agent.spec.key,
      agentIds: [agent.id],
      projectId: agent.projectId,
      ...(agent.worktreeId ? { worktreeId: agent.worktreeId } : {}),
      startedAt: options.boundary.startedAt,
      lastObservedAt: this.lastEventAt,
    }));
  }

  async backfill(_sinceCursor: string | null, _limit: number): Promise<AdapterBackfill> {
    return { events: [], nextCursor: null, hasMore: false };
  }

  async subscribe(onEvent: (event: AdapterEvent) => void): Promise<() => void> {
    const options = this.options;
    if (!options || options.signal.aborted) throw new Error('Mock source is disconnected');
    if (this.listener) throw new Error('Mock source is already subscribed');
    this.listener = onEvent;
    this.healthStatus = 'healthy';
    this.healthReason = null;
    this.emitInitial();
    this.schedule();
    return () => this.stop();
  }

  getCapabilities(): AdapterCapabilities {
    const supported = new Set<string>(['sessions', 'status', 'toolCalls']);
    const add = (keys: readonly string[]): void => {
      for (const key of keys) supported.add(key);
    };
    switch (this.scenario) {
      case 'founder':
        add(['messageContents', 'messageMetadata', 'tokenTotals', 'streamDeltas', 'contextCapacity',
          'subagents', 'taskRelationships', 'fileChanges', 'worktrees', 'reviewEvents']);
        break;
      case 'solo':
        add(['messageContents', 'messageMetadata', 'tokenTotals', 'streamDeltas', 'fileChanges']);
        break;
      case 'swarm20':
        add(['messageContents', 'messageMetadata', 'tokenTotals', 'streamDeltas', 'contextCapacity', 'fileChanges']);
        break;
      case 'incident':
        add(['messageContents', 'messageMetadata', 'tokenTotals', 'streamDeltas', 'contextCapacity',
          'subagents', 'fileChanges']);
        break;
      case 'swarm50':
        add(['messageContents', 'messageMetadata', 'tokenTotals', 'streamDeltas', 'contextCapacity', 'fileChanges']);
        break;
      case 'unsupported':
        break;
    }
    return Object.fromEntries(CAPABILITY_KEYS.map((key) => [key, supported.has(key)])) as AdapterCapabilities;
  }

  getHealth(): AdapterHealthPayload {
    if (!this.options) return { status: 'disconnected', lastEventAt: null };
    return {
      status: this.healthStatus,
      lastEventAt: this.lastEventAt,
      ...(this.healthReason ? { reason: this.healthReason } : {}),
    };
  }

  async getMessageHistory(runtimeSessionId: string, cursor: string | null, limit: number): Promise<ConversationPage> {
    const options = this.options;
    if (!options || this.scenario === 'unsupported') {
      return { messages: [], nextCursor: null, availability: 'unsupported' };
    }
    const agent = this.findAgent(runtimeSessionId);
    if (!agent) return { messages: [], nextCursor: null, availability: 'unsupported' };
    if (!options.captureContent) return { messages: [], nextCursor: null, availability: 'capture_disabled' };

    const boundedLimit = Math.min(Math.max(Number.isSafeInteger(limit) ? limit : 20, 1), 50);
    const start = cursor === null ? 0 : this.parseCursor(cursor, agent.messages.length);
    const page = agent.messages.slice(start, start + boundedLimit).map((message) => ({ ...message }));
    const next = start + page.length < agent.messages.length ? String(start + page.length) : null;
    return { messages: page, nextCursor: next, availability: 'available' };
  }

  async getUsage(runtimeSessionId: string): Promise<UsagePayload | null> {
    if (this.scenario === 'unsupported') return null;
    const agent = this.findAgent(runtimeSessionId);
    if (!agent) return null;
    return this.usagePayload(agent);
  }

  private parseCursor(cursor: string, size: number): number {
    const parsed = Number.parseInt(cursor, 10);
    if (!Number.isSafeInteger(parsed) || parsed < 0) return 0;
    return Math.min(parsed, size);
  }

  private findAgent(runtimeSessionId: string): AgentState | null {
    if (typeof runtimeSessionId !== 'string' || runtimeSessionId.length === 0) return null;
    for (const agent of this.agents.values()) {
      if (agent.runtimeSessionId === runtimeSessionId) return agent;
    }
    return null;
  }

  private stop(): void {
    if (this.timer !== null) {
      this.clock.clearTimeout(this.timer);
      this.timer = null;
    }
    this.listener = null;
  }

  private resetState(): void {
    this.agents.clear();
    this.streamStartedAt.clear();
    this.founderTasks = [];
    this.swarmAgents = [];
    this.swarmStep.clear();
    this.incidentChildren = [];
    this.incidentStep.clear();
    this.incidentSettled.clear();
    this.incidentLeadStep = 0;
    this.incidentQuiet = true;
    this.incidentQuietTicks = 0;
    this.taskCursor = 0;
    this.orchestratorStep = 0;
    this.reviewerStep = 0;
    this.soloStep = 0;
    this.unsupportedStep = 0;
    this.tickCount = 0;
    this.eventCount = 0;
    this.forcedRejectionPending = true;
    this.healthBlipDone = false;
    this.healthReason = null;
    this.lastEventAt = null;
    this.burst = true;
    this.burstTicks = 0;
    this.rng = createRng(this.seed);

    for (const spec of agentSpecsFor(this.scenario)) {
      const agent: AgentState = {
        spec,
        id: this.idPart('agent', spec.key),
        runtimeSessionId: this.idPart('runtime', spec.key),
        projectId: this.idPart('project', spec.projectKey),
        worktreeId: spec.worktreeSlug ? this.idPart('worktree', spec.worktreeSlug) : null,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
        usageAccrual: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
        accruedAtMs: this.clock.now(),
        usageReportedAtMs: this.clock.now(),
        contextUsed: this.initialContextUsed(spec),
        contextMax: this.initialContextMax(spec),
        messages: [],
        messageCount: 0,
        currentTool: 'read',
        gitChangedFiles: 0,
        gitInsertions: 0,
        gitDeletions: 0,
      };
      this.agents.set(spec.key, agent);
    }

    this.swarmAgents = [...this.agents.values()].filter((agent) => agent.spec.key.startsWith('swarm'));
    this.incidentChildren = [...this.agents.values()]
      .filter((agent) => agent.spec.key.startsWith('luna-') && agent.spec.key !== INCIDENT_LEAD_KEY);
    if (this.scenario === 'incident') this.incidentQuietTicks = this.rng.int(2, 3);
    this.founderTasks = tasksFor(this.scenario).map((task): FounderTask => ({
      id: this.idPart('task', task.key),
      baseTitle: task.title,
      title: task.title,
      workerKey: task.workerKey,
      worktreeId: this.idPart('worktree', task.key),
      branch: task.branch,
      phase: 'queued',
      cycle: 0,
      toolsDone: 0,
      toolsTarget: 0,
      prompted: false,
      message: null,
      pendingTool: null,
      rejections: 0,
      completedAtTick: 0,
      changedFiles: 0,
      insertions: 0,
      deletions: 0,
    }));
  }

  private initialContextUsed(spec: DemoAgentSpec): number {
    switch (this.scenario) {
      case 'founder':
        if (spec.key === 'orchestrator') return 42_000;
        if (spec.key === 'reviewer') return 18_500;
        if (spec.key === 'opencode-group') return 0;
        return this.rng.int(6_500, 9_800);
      case 'swarm20':
        return this.rng.int(2_000, 42_000);
      case 'incident':
        return this.rng.int(2_000, 30_000);
      case 'swarm50':
        return this.rng.int(2_000, 42_000);
      default:
        return 0;
    }
  }

  private initialContextMax(spec: DemoAgentSpec): number | null {
    if (this.scenario === 'founder') {
      return spec.key === 'orchestrator' || spec.key === 'reviewer' ? 200_000 : null;
    }
    if (this.scenario === 'swarm20' || this.scenario === 'swarm50') {
      return spec.tool === 'opencode' ? null : 200_000;
    }
    if (this.scenario === 'incident') return 200_000;
    return null;
  }

  private idPart(kind: string, key: string): string {
    return `demo:${this.scenario}:${kind}:${key}`;
  }

  /** Each simulated tool is its own synthetic connection, never one shared pipe. */
  private connectionIdFor(connectionId: string, tool: DemoToolId): string {
    return `${connectionId}:${tool}`;
  }

  private agentState(key: string): AgentState {
    const agent = this.agents.get(key);
    if (!agent) throw new Error(`Unknown demo agent ${key}`);
    return agent;
  }

  private captureContent(): boolean {
    return this.options?.captureContent === true;
  }

  private isoNow(): string {
    return new Date(this.clock.now()).toISOString();
  }

  private schedule(): void {
    if (!this.listener) return;
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      this.tick();
    }, this.nextDelay());
  }

  private nextDelay(): number {
    switch (this.scenario) {
      case 'founder':
        return this.rng.int(36, 52);
      case 'solo':
        return this.rng.int(140, 210);
      case 'unsupported':
        return this.rng.int(150, 220);
      case 'swarm20': {
        this.burstTicks -= 1;
        if (this.burstTicks <= 0) {
          this.burst = !this.burst;
          this.burstTicks = this.burst ? this.rng.int(16, 34) : this.rng.int(6, 12);
        }
        return this.burst ? this.rng.int(25, 34) : this.rng.int(140, 210);
      }
      case 'incident': {
        // Activity comes in short bursts separated by long quiet gaps.
        this.incidentQuietTicks -= 1;
        if (this.incidentQuietTicks <= 0) {
          this.incidentQuiet = !this.incidentQuiet;
          this.incidentQuietTicks = this.incidentQuiet ? this.rng.int(2, 3) : this.rng.int(6, 10);
        }
        return this.incidentQuiet ? this.rng.int(5_000, 9_000) : this.rng.int(700, 1_300);
      }
      case 'swarm50': {
        this.burstTicks -= 1;
        if (this.burstTicks <= 0) {
          this.burst = !this.burst;
          this.burstTicks = this.burst ? this.rng.int(12, 24) : this.rng.int(5, 10);
        }
        return this.burst ? this.rng.int(40, 60) : this.rng.int(200, 300);
      }
    }
  }

  private tick(): void {
    if (!this.options || !this.listener) return;
    this.tickCount += 1;
    try {
      this.maybeHealthBlip();
      switch (this.scenario) {
        case 'founder': this.founderTick(); break;
        case 'solo': this.soloTick(); break;
        case 'swarm20': this.swarmTick(); break;
        case 'incident': this.incidentTick(); break;
        case 'swarm50': this.swarmTick(); break;
        case 'unsupported': this.unsupportedTick(); break;
      }
      this.accrueUsage();
    } finally {
      this.schedule();
    }
  }

  private emitInitial(): void {
    for (const agent of this.agents.values()) this.emitAgentStarted(agent);
    if (this.scenario === 'incident') {
      const lead = this.agentState(INCIDENT_LEAD_KEY);
      for (const child of this.incidentChildren) {
        this.emit({
          type: 'task.assigned', agent: lead, taskId: this.incidentTaskId(child.spec.key),
          payload: {
            title: this.incidentTaskTitle(child.spec.key), stage: 'queued',
            ownerAgentId: child.id, relationshipProvenance: REPORTED,
          },
        });
      }
      return;
    }
    if (this.scenario !== 'founder') return;
    const orchestrator = this.agentState('orchestrator');
    for (const task of this.founderTasks) {
      const worker = this.agentState(task.workerKey);
      this.emit({
        type: 'git.changed', agent: worker, taskId: task.id, worktreeId: task.worktreeId, quality: 'derived',
        payload: { branch: task.branch, dirty: false, changedFiles: 0, insertions: 0, deletions: 0, attribution: GIT_ATTRIBUTION },
      });
      this.emit({
        type: 'task.assigned', agent: orchestrator, taskId: task.id, worktreeId: task.worktreeId,
        payload: { title: task.title, stage: 'queued', ownerAgentId: worker.id, relationshipProvenance: REPORTED },
      });
    }
  }

  private emitAgentStarted(agent: AgentState): void {
    const spec = agent.spec;
    this.emit({
      type: 'agent.started',
      agent,
      payload: {
        name: spec.name,
        status: 'active',
        statusProvenance: REPORTED,
        role: spec.role,
        ...(spec.model ? { model: spec.model } : {}),
        ...(spec.provider ? { provider: spec.provider } : {}),
      },
    });
  }

  private emit<K extends EventType>(spec: EmitSpec<K>): void {
    const options = this.options;
    const listener = this.listener;
    if (!options || !listener || options.signal.aborted) return;

    const agent = spec.agent;
    const taskId = spec.taskId ?? null;
    const worktreeId = spec.worktreeId ?? agent?.worktreeId ?? null;
    const projectId = spec.projectId ?? agent?.projectId ?? null;
    const tool: DemoToolId = spec.sourceTool ?? agent?.spec.tool ?? 'custom';
    const sourceTimestamp = this.isoNow();
    this.eventCount += 1;

    // The event union correlates `type` with `payload`; this factory keeps that pairing
    // by construction, which TypeScript cannot express through the generic parameter alone.
    const event = {
      eventId: `${agent?.id ?? this.idPart('session', 'connection')}:${spec.type}:${this.eventCount}`,
      schemaVersion: SCHEMA_VERSION,
      source: {
        integrationId: `demo-${tool}`,
        sourceVersion: '1',
        connectionId: this.connectionIdFor(options.connectionId, tool),
        sourceSessionId: agent?.spec.key ?? null,
        method: 'synthetic',
      },
      workSessionId: options.workSessionId,
      ...(projectId ? { projectId } : {}),
      ...(agent ? { runtimeSessionId: agent.runtimeSessionId, agentId: agent.id } : {}),
      ...(agent?.spec.parentKey ? { parentAgentId: this.idPart('agent', agent.spec.parentKey) } : {}),
      ...(taskId ? { taskId } : {}),
      ...(worktreeId ? { worktreeId } : {}),
      type: spec.type,
      payload: spec.payload,
      sourceTimestamp,
      severity: spec.severity ?? 'info',
      quality: spec.quality ?? 'exact',
      containsSensitiveContent: spec.sensitive ?? false,
      ...(spec.provenance ? { provenance: spec.provenance } : {}),
    } as unknown as AdapterEvent;

    this.lastEventAt = sourceTimestamp;
    if (spec.type === 'response.started' && agent) this.streamStartedAt.set(agent.id, this.clock.now());
    listener(event);
  }

  private maybeHealthBlip(): void {
    if (this.scenario !== 'founder') return;
    if (!this.healthBlipDone && this.eventCount >= HEALTH_DEGRADED_AT) {
      this.healthBlipDone = true;
      this.healthStatus = 'degraded';
      this.healthReason = 'Demo backpressure blip on the synthetic reviewer connection.';
      this.emit({
        type: 'adapter.health', agent: null, sourceTool: 'codex', severity: 'warning',
        payload: {
          status: 'degraded',
          lastEventAt: this.isoNow(),
          reason: this.healthReason,
          retryAt: new Date(this.clock.now() + 5_000).toISOString(),
        },
      });
      return;
    }
    if (this.healthStatus === 'degraded' && this.eventCount >= HEALTH_RECOVERED_AT) {
      this.healthStatus = 'healthy';
      this.healthReason = null;
      this.emit({
        type: 'adapter.health', agent: null, sourceTool: 'codex',
        payload: { status: 'healthy', lastEventAt: this.isoNow() },
      });
    }
  }

  private founderTick(): void {
    const roll = this.rng.next();
    if (roll < 0.16) {
      this.orchestratorTick();
      return;
    }
    if (roll < 0.22) {
      this.reviewerTick();
      return;
    }
    this.founderTaskTick(this.nextFounderTask());
  }

  private nextFounderTask(): FounderTask {
    const tasks = this.founderTasks;
    if (tasks.length === 0) throw new Error('Founder scenario has no tasks');
    const task = tasks[this.taskCursor % tasks.length]!;
    this.taskCursor = (this.taskCursor + 1) % tasks.length;
    return task;
  }

  private founderTaskTick(task: FounderTask): void {
    const worker = this.agentState(task.workerKey);
    const reviewer = this.agentState('reviewer');
    const orchestrator = this.agentState('orchestrator');
    const capture = this.captureContent();
    const model = worker.spec.model;

    switch (task.phase) {
      case 'queued': {
        this.emit({
          type: 'task.started', agent: worker, taskId: task.id, worktreeId: task.worktreeId,
          payload: { stage: 'implementation', ownerAgentId: worker.id, relationshipProvenance: REPORTED },
        });
        task.phase = 'working';
        task.toolsDone = 0;
        task.toolsTarget = this.rng.int(2, 4);
        task.prompted = false;
        return;
      }
      case 'working': {
        const pending = task.pendingTool;
        if (pending) {
          task.pendingTool = null;
          if (pending.failing) {
            this.emit({
              type: 'tool.failed', agent: worker, taskId: task.id, worktreeId: task.worktreeId, severity: 'warning',
              payload: {
                tool: pending.tool, invocationId: pending.invocationId, durationMs: this.rng.int(180, 1_200),
                summary: 'Synthetic demo tool failure; the worker retries in the same worktree.',
              },
            });
            return;
          }
          this.emit({
            type: 'tool.completed', agent: worker, taskId: task.id, worktreeId: task.worktreeId,
            payload: {
              tool: pending.tool, invocationId: pending.invocationId, durationMs: this.rng.int(180, 2_400),
              summary: pending.tool === 'edit' ? 'Edited files in the demo worktree.' : 'Read-only demo inspection.',
            },
          });
          if (pending.tool === 'edit' || pending.tool === 'bash') this.emitGitChanged(task, worker);
          return;
        }
        if (task.toolsDone < task.toolsTarget) {
          const tool = this.rng.pick(TOOL_NAMES);
          task.toolsDone += 1;
          const invocationId = `${worker.id}:tool:${this.eventCount}`;
          task.pendingTool = { tool, invocationId, failing: this.rng.chance(0.09) };
          this.emit({
            type: 'tool.started', agent: worker, taskId: task.id, worktreeId: task.worktreeId,
            payload: { tool, invocationId },
          });
          return;
        }
        if (!task.prompted) {
          const messageId = `${task.id}:prompt:${task.cycle}:${task.rejections}`;
          this.emit({
            type: 'prompt.created', agent: worker, taskId: task.id, worktreeId: task.worktreeId, sensitive: capture,
            payload: { messageId, ...(model ? { model } : {}), redacted: !capture },
          });
          this.rememberMessage(worker, 'prompt', `Demo prompt: ${task.title} in the ${task.branch} demo worktree.`);
          task.prompted = true;
          return;
        }
        const messageId = `${task.id}:response:${task.cycle}:${task.rejections}`;
        task.message = { id: messageId, deltasLeft: this.rng.int(2, 4), chunks: 0 };
        this.emit({
          type: 'response.started', agent: worker, taskId: task.id, worktreeId: task.worktreeId, sensitive: capture,
          payload: { messageId, ...(model ? { model } : {}), redacted: !capture },
        });
        task.phase = 'streaming';
        return;
      }
      case 'streaming': {
        const message = task.message;
        if (!message) {
          task.phase = 'self_audit';
          return;
        }
        if (message.deltasLeft > 0) {
          message.deltasLeft -= 1;
          message.chunks += 1;
          this.emit({
            type: 'response.delta', agent: worker, taskId: task.id, worktreeId: task.worktreeId, sensitive: capture,
            payload: { messageId: message.id, chunkCount: message.chunks },
          });
          return;
        }
        const durationMs = this.takeStreamDuration(worker);
        this.emit({
          type: 'response.completed', agent: worker, taskId: task.id, worktreeId: task.worktreeId, sensitive: capture,
          payload: {
            messageId: message.id, ...(model ? { model } : {}), chunkCount: message.chunks,
            durationMs, redacted: !capture,
          },
        });
        this.advanceContext(worker);
        this.emitContext(worker);
        this.rememberMessage(worker, 'response', `Demo response: updated ${task.title} with a small, reviewed patch.`);
        task.message = null;
        task.phase = 'self_audit';
        return;
      }
      case 'self_audit': {
        this.emit({
          type: 'review.passed', agent: worker, taskId: task.id, worktreeId: task.worktreeId,
          payload: {
            stage: 'self-audit', reviewerAgentId: worker.id,
            summary: 'Demo self-audit passed: types, lint and focused tests.', provenance: REPORTED,
          },
        });
        this.emit({
          type: 'review.requested', agent: worker, taskId: task.id, worktreeId: task.worktreeId,
          payload: { stage: 'peer review', reviewerAgentId: reviewer.id, provenance: REPORTED },
        });
        task.phase = 'peer_review';
        return;
      }
      case 'peer_review': {
        const reject = this.forcedRejectionPending || (task.rejections < 2 && !this.rng.chance(0.72));
        this.forcedRejectionPending = false;
        if (!reject) {
          this.emit({
            type: 'review.passed', agent: reviewer, taskId: task.id, worktreeId: task.worktreeId,
            payload: {
              stage: 'peer review', reviewerAgentId: reviewer.id,
              summary: 'Demo peer review passed.', provenance: REPORTED,
            },
          });
          this.advanceContext(reviewer);
          this.emit({
            type: 'task.completed', agent: worker, taskId: task.id, worktreeId: task.worktreeId,
            payload: { stage: 'complete', ownerAgentId: worker.id, relationshipProvenance: REPORTED },
          });
          task.phase = 'completed';
          task.completedAtTick = this.tickCount;
          task.cycle += 1;
          return;
        }
        const reason = this.rng.pick(REVIEW_REASONS);
        this.emit({
          type: 'review.rejected', agent: reviewer, taskId: task.id, worktreeId: task.worktreeId, severity: 'warning',
          payload: {
            stage: 'peer review', reviewerAgentId: reviewer.id, escalationAgentId: orchestrator.id,
            summary: reason, provenance: REPORTED,
          },
        });
        this.emit({
          type: 'task.blocked', agent: orchestrator, taskId: task.id, worktreeId: task.worktreeId, severity: 'warning',
          payload: {
            stage: 'blocked', ownerAgentId: worker.id, waitingForAgentId: orchestrator.id, reason,
          },
        });
        this.emit({
          type: 'task.updated', agent: orchestrator, taskId: task.id, worktreeId: task.worktreeId,
          payload: {
            stage: 'investigating', ownerAgentId: worker.id, reason: `Investigating: ${reason}`,
            relationshipProvenance: REPORTED,
          },
        });
        this.emit({
          type: 'task.assigned', agent: orchestrator, taskId: task.id, worktreeId: task.worktreeId,
          payload: { stage: 'reassigned', ownerAgentId: worker.id, reason, relationshipProvenance: REPORTED },
        });
        task.rejections += 1;
        task.phase = 'rework';
        task.toolsDone = 0;
        task.prompted = false;
        task.message = null;
        task.pendingTool = null;
        return;
      }
      case 'rework': {
        this.emit({
          type: 'task.started', agent: worker, taskId: task.id, worktreeId: task.worktreeId,
          payload: { stage: 'rework', ownerAgentId: worker.id, relationshipProvenance: REPORTED },
        });
        task.phase = 'working';
        task.toolsTarget = this.rng.int(1, 2);
        task.toolsDone = 0;
        return;
      }
      case 'completed': {
        if (this.tickCount < task.completedAtTick + 10) return;
        const followUp = `${task.baseTitle} (follow-up ${task.cycle})`;
        this.emit({
          type: 'task.assigned', agent: orchestrator, taskId: task.id, worktreeId: task.worktreeId,
          payload: { title: followUp, stage: 'queued', ownerAgentId: worker.id, relationshipProvenance: REPORTED },
        });
        task.title = followUp;
        task.phase = 'queued';
        task.rejections = 0;
        task.prompted = false;
        task.message = null;
        task.pendingTool = null;
        return;
      }
    }
  }

  private orchestratorTick(): void {
    const orchestrator = this.agentState('orchestrator');
    const capture = this.captureContent();
    const model = orchestrator.spec.model;
    const cycle = Math.floor(this.orchestratorStep / 6);
    const promptId = `${orchestrator.id}:prompt:${cycle}`;
    const messageId = `${orchestrator.id}:response:${cycle}`;
    const step = this.orchestratorStep % 6;
    this.orchestratorStep += 1;

    switch (step) {
      case 0:
        this.emit({
          type: 'prompt.created', agent: orchestrator, sensitive: capture,
          payload: { messageId: promptId, ...(model ? { model } : {}), redacted: !capture },
        });
        this.rememberMessage(orchestrator, 'prompt', 'Demo prompt: split the next slice of work across the worker group.');
        return;
      case 1:
        this.emit({
          type: 'response.started', agent: orchestrator, sensitive: capture,
          payload: { messageId, ...(model ? { model } : {}), redacted: !capture },
        });
        return;
      case 2:
      case 3:
        this.emit({
          type: 'response.delta', agent: orchestrator, sensitive: capture,
          payload: { messageId, chunkCount: step - 1 },
        });
        return;
      case 4:
        this.emit({
          type: 'response.completed', agent: orchestrator, sensitive: capture,
          payload: { messageId, ...(model ? { model } : {}), chunkCount: 2, durationMs: this.takeStreamDuration(orchestrator), redacted: !capture },
        });
        this.rememberMessage(orchestrator, 'response', 'Demo response: delegated the next slice to the worker group.');
        return;
      default:
        this.emitContext(orchestrator);
        return;
    }
  }

  private reviewerTick(): void {
    const reviewer = this.agentState('reviewer');
    const step = this.reviewerStep % 4;
    this.reviewerStep += 1;
    switch (step) {
      case 0:
        this.emit({
          type: 'agent.status', agent: reviewer,
          payload: {
            status: 'awaiting_other_agent', statusProvenance: REPORTED, role: reviewer.spec.role,
            activity: 'Reviewing queued demo changes',
          },
        });
        return;
      case 1:
        this.emitContext(reviewer);
        return;
      case 2:
        this.emit({
          type: 'agent.status', agent: reviewer,
          payload: { status: 'active', statusProvenance: REPORTED, activity: 'Reading the demo patch' },
        });
        return;
      default:
        this.advanceContext(reviewer);
        return;
    }
  }

  private soloTick(): void {
    const agent = this.agentState('solo');
    const capture = this.captureContent();
    const model = agent.spec.model;
    const cycle = Math.floor(this.soloStep / 10);
    const step = this.soloStep % 10;
    const messageId = `${agent.id}:response:${cycle}`;
    this.soloStep += 1;

    switch (step) {
      case 0:
        this.emit({
          type: 'prompt.created', agent, sensitive: capture,
          payload: { messageId: `${agent.id}:prompt:${cycle}`, ...(model ? { model } : {}), redacted: !capture },
        });
        this.rememberMessage(agent, 'prompt', 'Demo prompt: tighten the release checklist for the demo session.');
        return;
      case 1:
        this.emit({
          type: 'response.started', agent, sensitive: capture,
          payload: { messageId, ...(model ? { model } : {}), redacted: !capture },
        });
        return;
      case 2:
      case 3:
      case 4:
        this.emit({
          type: 'response.delta', agent, sensitive: capture,
          payload: { messageId, chunkCount: step - 1 },
        });
        return;
      case 5:
        this.emit({
          type: 'response.completed', agent, sensitive: capture,
          payload: { messageId, ...(model ? { model } : {}), chunkCount: 3, durationMs: this.takeStreamDuration(agent), redacted: !capture },
        });
        this.rememberMessage(agent, 'response', 'Demo response: checklist tightened, two checks added.');
        return;
      case 6:
        this.emit({ type: 'tool.started', agent, payload: { tool: 'read', invocationId: `${agent.id}:tool:${cycle}:read` } });
        return;
      case 7:
        this.emit({
          type: 'tool.completed', agent,
          payload: { tool: 'read', invocationId: `${agent.id}:tool:${cycle}:read`, durationMs: this.rng.int(60, 400) },
        });
        return;
      case 8:
        this.emit({ type: 'tool.started', agent, payload: { tool: 'edit', invocationId: `${agent.id}:tool:${cycle}:edit` } });
        return;
      default:
        this.emit({
          type: 'tool.completed', agent,
          payload: { tool: 'edit', invocationId: `${agent.id}:tool:${cycle}:edit`, durationMs: this.rng.int(120, 700) },
        });
        agent.gitChangedFiles += this.rng.int(1, 2);
        agent.gitInsertions += this.rng.int(4, 30);
        agent.gitDeletions += this.rng.int(0, 12);
        this.emit({
          type: 'git.changed', agent, quality: 'derived',
          payload: {
            branch: 'demo/solo', dirty: true, changedFiles: agent.gitChangedFiles,
            insertions: agent.gitInsertions, deletions: agent.gitDeletions, attribution: GIT_ATTRIBUTION,
          },
        });
        return;
    }
  }

  private swarmTick(): void {
    if (this.swarmAgents.length === 0) return;
    const agent = this.swarmAgents[this.rng.int(0, this.swarmAgents.length - 1)]!;
    const step = this.swarmStep.get(agent.spec.key) ?? 0;
    this.swarmStep.set(agent.spec.key, step + 1);
    const capture = this.captureContent();
    const model = agent.spec.model;
    const cycle = Math.floor(step / 8);
    const messageId = `${agent.id}:response:${cycle}`;

    switch (step % 8) {
      case 0:
        this.emit({
          type: 'agent.status', agent,
          payload: {
            status: 'active', statusProvenance: REPORTED, role: agent.spec.role,
            ...(agent.spec.provider ? { provider: agent.spec.provider } : {}),
            activity: 'Working on an independent demo task',
          },
        });
        return;
      case 1:
        agent.currentTool = this.rng.pick(TOOL_NAMES);
        this.emit({
          type: 'tool.started', agent,
          payload: { tool: agent.currentTool, invocationId: `${agent.id}:tool:${cycle}` },
        });
        return;
      case 2:
        this.emit({
          type: 'tool.completed', agent,
          payload: { tool: agent.currentTool, invocationId: `${agent.id}:tool:${cycle}`, durationMs: this.rng.int(90, 1_800) },
        });
        return;
      case 3:
        this.emit({
          type: 'response.started', agent, sensitive: capture,
          payload: { messageId, ...(model ? { model } : {}), redacted: !capture },
        });
        return;
      case 4:
        this.emit({
          type: 'response.delta', agent, sensitive: capture,
          payload: { messageId, chunkCount: 1 },
        });
        return;
      case 5:
        this.emit({
          type: 'response.completed', agent, sensitive: capture,
          payload: { messageId, ...(model ? { model } : {}), chunkCount: 1, durationMs: this.takeStreamDuration(agent), redacted: !capture },
        });
        return;
      case 6:
        this.emitContext(agent);
        return;
      default:
        if (this.rng.chance(0.35)) {
          agent.gitChangedFiles += this.rng.int(1, 3);
          agent.gitInsertions += this.rng.int(4, 40);
          agent.gitDeletions += this.rng.int(0, 18);
          this.emit({
            type: 'git.changed', agent, quality: 'derived',
            payload: {
              branch: `demo/${agent.spec.key}`, dirty: true, changedFiles: agent.gitChangedFiles,
              insertions: agent.gitInsertions, deletions: agent.gitDeletions, attribution: GIT_ATTRIBUTION,
            },
          });
          return;
        }
        this.emit({
          type: 'tool.started', agent,
          payload: { tool: 'edit', invocationId: `${agent.id}:tool:${cycle}:edit` },
        });
        return;
    }
  }

  private incidentTick(): void {
    if (this.incidentChildren.length === 0) return;
    if (this.tickCount % 6 === 0) this.incidentLeadTick();
    // Every unsettled child advances on each tick so finishing, failing and
    // awaiting-tool states land within a few ticks; the long quiet gaps between
    // ticks come from `nextDelay`, and a tick never runs with no events.
    for (const agent of this.incidentChildren) {
      if (this.incidentSettled.has(agent.spec.key)) continue;
      this.incidentChildTick(agent);
    }
  }

  private incidentChildTick(agent: AgentState): void {
    const key = agent.spec.key;
    const step = this.incidentStep.get(key) ?? 0;
    this.incidentStep.set(key, step + 1);
    const taskId = this.incidentTaskId(key);

    if (key === INCIDENT_FAILING_KEY) {
      this.incidentFailingTick(agent, step, taskId);
      return;
    }
    if (key === INCIDENT_AWAITING_TOOL_KEY) {
      this.incidentAwaitingToolTick(agent, step, taskId);
      return;
    }
    if (INCIDENT_COMPLETED_KEYS.includes(key)) {
      this.incidentFinishingTick(agent, step, taskId);
      return;
    }
    this.incidentWorkingTick(agent, step, taskId);
  }

  private incidentWorkingTick(agent: AgentState, step: number, taskId: string): void {
    const capture = this.captureContent();
    const model = agent.spec.model;
    const cycle = Math.floor(step / 6);
    const messageId = `${agent.id}:response:${cycle}`;

    switch (step % 6) {
      case 0:
        if (cycle === 0) {
          this.emit({
            type: 'task.started', agent, taskId,
            payload: { stage: 'implementation', ownerAgentId: agent.id, relationshipProvenance: REPORTED },
          });
        }
        agent.currentTool = this.rng.pick(TOOL_NAMES);
        this.emit({
          type: 'tool.started', agent, taskId,
          payload: { tool: agent.currentTool, invocationId: `${agent.id}:tool:${cycle}` },
        });
        return;
      case 1:
        this.emit({
          type: 'tool.completed', agent, taskId,
          payload: {
            tool: agent.currentTool, invocationId: `${agent.id}:tool:${cycle}`,
            durationMs: this.rng.int(90, 1_800),
          },
        });
        return;
      case 2:
        this.emit({
          type: 'response.started', agent, taskId, sensitive: capture,
          payload: { messageId, ...(model ? { model } : {}), redacted: !capture },
        });
        return;
      case 3:
        this.emit({
          type: 'response.delta', agent, taskId, sensitive: capture,
          payload: { messageId, chunkCount: 1 },
        });
        return;
      case 4:
        this.emit({
          type: 'response.completed', agent, taskId, sensitive: capture,
          payload: {
            messageId, ...(model ? { model } : {}), chunkCount: 1,
            durationMs: this.takeStreamDuration(agent), redacted: !capture,
          },
        });
        this.advanceContext(agent);
        this.emitContext(agent);
        return;
      default:
        this.emit({
          type: 'agent.status', agent, taskId,
          payload: {
            status: 'active', statusProvenance: REPORTED, role: agent.spec.role,
            activity: 'Working an incident slice',
          },
        });
        return;
    }
  }

  private incidentFinishingTick(agent: AgentState, step: number, taskId: string): void {
    const capture = this.captureContent();
    const model = agent.spec.model;
    const messageId = `${agent.id}:response:0`;

    switch (step) {
      case 0:
        this.emit({
          type: 'task.started', agent, taskId,
          payload: { stage: 'implementation', ownerAgentId: agent.id, relationshipProvenance: REPORTED },
        });
        this.emit({
          type: 'tool.started', agent, taskId,
          payload: { tool: 'bash', invocationId: `${agent.id}:tool:0` },
        });
        return;
      case 1:
        this.emit({
          type: 'tool.completed', agent, taskId,
          payload: { tool: 'bash', invocationId: `${agent.id}:tool:0`, durationMs: this.rng.int(400, 2_400) },
        });
        return;
      case 2:
        this.emit({
          type: 'response.started', agent, taskId, sensitive: capture,
          payload: { messageId, ...(model ? { model } : {}), redacted: !capture },
        });
        this.emit({
          type: 'response.delta', agent, taskId, sensitive: capture,
          payload: { messageId, chunkCount: 1 },
        });
        return;
      case 3:
        this.emit({
          type: 'response.completed', agent, taskId, sensitive: capture,
          payload: {
            messageId, ...(model ? { model } : {}), chunkCount: 1,
            durationMs: this.takeStreamDuration(agent), redacted: !capture,
          },
        });
        this.advanceContext(agent);
        this.emitContext(agent);
        this.emit({
          type: 'task.completed', agent, taskId,
          payload: { stage: 'complete', ownerAgentId: agent.id, relationshipProvenance: REPORTED },
        });
        this.emit({
          type: 'agent.status', agent,
          payload: { status: 'completed', statusProvenance: REPORTED, role: agent.spec.role },
        });
        this.incidentSettled.add(agent.spec.key);
        return;
      default:
        this.incidentSettled.add(agent.spec.key);
        return;
    }
  }

  private incidentFailingTick(agent: AgentState, step: number, taskId: string): void {
    switch (step) {
      case 0:
        this.emit({
          type: 'task.started', agent, taskId,
          payload: { stage: 'implementation', ownerAgentId: agent.id, relationshipProvenance: REPORTED },
        });
        this.emit({
          type: 'tool.started', agent, taskId,
          payload: { tool: 'bash', invocationId: `${agent.id}:tool:0` },
        });
        return;
      case 1:
        this.emit({
          type: 'tool.failed', agent, taskId, severity: 'warning',
          payload: {
            tool: 'bash', invocationId: `${agent.id}:tool:0`, durationMs: this.rng.int(180, 1_200),
            summary: 'Luna retry budget exhausted on the recorded failing command.',
            outcome: 'error',
          },
        });
        this.emit({
          type: 'task.failed', agent, taskId, severity: 'warning',
          payload: {
            stage: 'implementation', ownerAgentId: agent.id,
            reason: 'The Luna child exhausted its retry budget on the same command.',
          },
        });
        return;
      default:
        this.emit({
          type: 'agent.status', agent, severity: 'warning',
          payload: { status: 'failed', statusProvenance: REPORTED, role: agent.spec.role },
        });
        this.incidentSettled.add(agent.spec.key);
        return;
    }
  }

  private incidentAwaitingToolTick(agent: AgentState, step: number, taskId: string): void {
    switch (step) {
      case 0:
        this.emit({
          type: 'task.started', agent, taskId,
          payload: { stage: 'implementation', ownerAgentId: agent.id, relationshipProvenance: REPORTED },
        });
        this.emit({
          type: 'tool.started', agent, taskId,
          payload: { tool: 'bash', invocationId: `${agent.id}:tool:0` },
        });
        return;
      default:
        this.emit({
          type: 'agent.status', agent,
          payload: {
            status: 'awaiting_tool', statusProvenance: REPORTED, role: agent.spec.role,
            activity: 'Waiting on a long-running local command',
          },
        });
        this.incidentSettled.add(agent.spec.key);
        return;
    }
  }

  private incidentLeadTick(): void {
    const lead = this.agentState(INCIDENT_LEAD_KEY);
    const capture = this.captureContent();
    const model = lead.spec.model;
    const cycle = Math.floor(this.incidentLeadStep / 5);
    const step = this.incidentLeadStep % 5;
    const messageId = `${lead.id}:response:${cycle}`;
    this.incidentLeadStep += 1;

    switch (step) {
      case 0:
        this.emit({
          type: 'prompt.created', agent: lead, sensitive: capture,
          payload: { messageId: `${lead.id}:prompt:${cycle}`, ...(model ? { model } : {}), redacted: !capture },
        });
        return;
      case 1:
        this.emit({
          type: 'response.started', agent: lead, sensitive: capture,
          payload: { messageId, ...(model ? { model } : {}), redacted: !capture },
        });
        return;
      case 2:
        this.emit({
          type: 'response.delta', agent: lead, sensitive: capture,
          payload: { messageId, chunkCount: 1 },
        });
        return;
      case 3:
        this.emit({
          type: 'response.completed', agent: lead, sensitive: capture,
          payload: {
            messageId, ...(model ? { model } : {}), chunkCount: 1,
            durationMs: this.takeStreamDuration(lead), redacted: !capture,
          },
        });
        return;
      default:
        this.emit({
          type: 'agent.status', agent: lead,
          payload: {
            status: 'active', statusProvenance: REPORTED, role: lead.spec.role,
            activity: 'Coordinating fifteen Luna subagents',
          },
        });
        return;
    }
  }

  private incidentTaskId(key: string): string {
    return this.idPart('task', key);
  }

  private incidentTaskTitle(key: string): string {
    const index = Number.parseInt(key.slice('luna-'.length), 10);
    return Number.isSafeInteger(index) ? `Luna slice ${index}: verify the incident timeline` : 'Luna slice';
  }

  private unsupportedTick(): void {
    const agent = this.agentState('metadata-only');
    const cycle = Math.floor(this.unsupportedStep / 6);
    const step = this.unsupportedStep % 6;
    this.unsupportedStep += 1;

    switch (step) {
      case 0:
        this.emit({
          type: 'agent.status', agent,
          payload: { status: 'active', statusProvenance: REPORTED, activity: 'Reading local project files' },
        });
        return;
      case 1:
        this.emit({
          type: 'tool.started', agent,
          payload: { tool: 'read', invocationId: `${agent.id}:tool:${cycle}:read` },
        });
        return;
      case 2:
        this.emit({
          type: 'tool.completed', agent,
          payload: { tool: 'read', invocationId: `${agent.id}:tool:${cycle}:read` },
        });
        return;
      case 3:
        this.emit({
          type: 'agent.status', agent,
          payload: { status: 'awaiting_tool', statusProvenance: REPORTED, activity: 'Waiting on a local command' },
        });
        return;
      case 4:
        this.emit({
          type: 'tool.started', agent,
          payload: { tool: 'bash', invocationId: `${agent.id}:tool:${cycle}:bash` },
        });
        return;
      default:
        this.emit({
          type: 'tool.completed', agent,
          payload: { tool: 'bash', invocationId: `${agent.id}:tool:${cycle}:bash` },
        });
        return;
    }
  }

  private emitGitChanged(task: FounderTask, worker: AgentState): void {
    task.changedFiles += this.rng.int(1, 3);
    task.insertions += this.rng.int(6, 70);
    task.deletions += this.rng.int(0, 28);
    this.emit({
      type: 'git.changed', agent: worker, taskId: task.id, worktreeId: task.worktreeId, quality: 'derived',
      payload: {
        branch: task.branch, dirty: true, changedFiles: task.changedFiles,
        insertions: task.insertions, deletions: task.deletions, attribution: GIT_ATTRIBUTION,
      },
    });
  }

  /** Context only grows when a simulated response completes; token totals accrue on the clock. */
  private advanceContext(agent: AgentState): void {
    agent.contextUsed = Math.min(agent.contextUsed + this.rng.int(500, 1_800), agent.contextMax ?? 240_000);
  }

  private takeStreamDuration(agent: AgentState): number {
    const startedAt = this.streamStartedAt.get(agent.id);
    this.streamStartedAt.delete(agent.id);
    if (startedAt === undefined) return 1;
    return Math.max(1, this.clock.now() - startedAt);
  }

  private usageRateFor(agent: AgentState): UsageRate {
    return USAGE_RATES[agent.spec.provider ?? 'default'] ?? USAGE_RATES.default!;
  }

  /**
   * Accrues tokens against elapsed simulated time and flushes at most one cumulative
   * usage sample per agent per second. The emitted delta therefore matches both the
   * 1 Hz `tokensPerSecond` bucket and the growth of the cumulative token total. Elapsed
   * time is capped at one report interval so a host stall or PC suspend cannot book the
   * whole gap into a single sample and spike totals and throughput.
   */
  private accrueUsage(): void {
    if (this.scenario === 'unsupported') return;
    const now = this.clock.now();
    for (const agent of this.agents.values()) {
      const elapsedMs = Math.min(Math.max(0, now - agent.accruedAtMs), USAGE_REPORT_INTERVAL_MS);
      agent.accruedAtMs = now;
      if (elapsedMs > 0) {
        const seconds = elapsedMs / 1000;
        const rate = this.usageRateFor(agent);
        agent.usageAccrual.input += rate.input * seconds;
        agent.usageAccrual.output += rate.output * seconds;
        agent.usageAccrual.cacheRead += rate.cacheRead * seconds;
        agent.usageAccrual.cacheWrite += rate.cacheWrite * seconds;
      }
      if (now - agent.usageReportedAtMs < USAGE_REPORT_INTERVAL_MS) continue;
      const pending = agent.usageAccrual;
      const total = pending.input + pending.output + pending.cacheRead + pending.cacheWrite;
      if (total <= 0) {
        agent.usageReportedAtMs = now;
        continue;
      }
      agent.usage.input += Math.round(pending.input);
      agent.usage.output += Math.round(pending.output);
      agent.usage.cacheRead += Math.round(pending.cacheRead);
      agent.usage.cacheWrite += Math.round(pending.cacheWrite);
      agent.usageAccrual = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
      agent.usageReportedAtMs = now;
      this.emitUsage(agent);
    }
  }

  private usagePayload(agent: AgentState): UsagePayload {
    const usage = agent.usage;
    return {
      usageMode: 'cumulative',
      inputTokens: usage.input,
      outputTokens: usage.output,
      cacheReadTokens: usage.cacheRead,
      cacheWriteTokens: usage.cacheWrite,
      reasoningTokens: usage.reasoning,
      usageKey: `${agent.id}:usage:session`,
      counterEpoch: 'demo-epoch-1',
      attribution: 'self',
      ...(agent.spec.model ? { model: agent.spec.model } : {}),
      ...(agent.spec.provider ? { provider: agent.spec.provider } : {}),
      billing: this.billingFor(agent.spec.tool),
    };
  }

  private billingFor(tool: DemoToolId): 'api' | 'subscription' | 'unknown' {
    if (tool === 'opencode') return 'api';
    if (tool === 'custom') return 'unknown';
    return 'subscription';
  }

  private emitUsage(agent: AgentState): void {
    if (this.scenario === 'unsupported') return;
    this.emit({
      type: 'metric.usage', agent, provenance: { quality: 'exact', method: 'reported', note: PRICING_NOTE },
      payload: this.usagePayload(agent),
    });
  }

  private emitContext(agent: AgentState): void {
    if (this.scenario === 'solo' || this.scenario === 'unsupported') return;
    if (agent.contextUsed <= 0) return;
    this.emit({
      type: 'metric.context', agent,
      payload: { usedTokens: agent.contextUsed, maxTokens: agent.contextMax },
    });
  }

  private rememberMessage(agent: AgentState, kind: 'prompt' | 'response', text: string): void {
    if (!this.captureContent()) return;
    agent.messageCount += 1;
    agent.messages.push({
      id: `${agent.id}:message:${agent.messageCount}`,
      kind,
      observedAt: this.isoNow(),
      text,
      state: 'complete',
      ...(agent.spec.model ? { model: agent.spec.model } : {}),
    });
    if (agent.messages.length > MESSAGE_BUFFER_LIMIT) {
      agent.messages.splice(0, agent.messages.length - MESSAGE_BUFFER_LIMIT);
    }
  }
}

export { ManualClock, systemClock };
export type { MockClock, MockTimer };
