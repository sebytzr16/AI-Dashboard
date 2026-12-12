import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CAPABILITY_KEYS } from '@aidash/contracts';
import type {
  Adapter, AdapterBackfill, AdapterCapabilities, AdapterDetection, AdapterEvent, AdapterHealthPayload,
  ConnectionOptions, ConversationPage, EventPayloads, EventType, Id, RuntimeSession, Timestamp, UsagePayload,
} from '@aidash/contracts';
import {
  BoundedContentBuffer, BoundedIdSet, DERIVED_PROVENANCE, REPORTED_PROVENANCE, addUsage, contentFingerprint,
  makeEvent, projectIdFor, type EventContext, type EventDetails, type UsageTotals,
} from '../shared/eventSupport.js';
import { IncrementalJsonlTailer, DEFAULT_READ_CHUNK_BYTES, type JsonlPollResult } from '../shared/incrementalJsonl.js';
import { PathDeniedError, PathGuard } from '../shared/pathGuard.js';
import { createRootGuard, type PassiveAdapterOptions } from '../shared/passiveOptions.js';
import { PollScheduler } from '../shared/pollScheduler.js';
import {
  MAX_PLAN_ITEMS, SUPPORTED_CLAUDE_VERSIONS, parseClaudeLine, sessionIdFromPath, textFromBlocks, type ClaudeLine,
  type ClaudePlanItem, type ClaudePlanUpdate, type ClaudeTaskOp, type ClaudeTaskResult,
} from './parse.js';

const MAX_PROJECT_DIRS = 200;
const MAX_FILES = 500;
const MAX_LISTED_SESSIONS = 128;
const MAX_TOOL_STATE = 2048;
const MAX_CONTENT_AGENTS = 32;
const MAX_MESSAGE_TEXT = 16_384;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface SessionState {
  runtimeSessionId: Id;
  sourceSessionId: string;
  agentId: Id;
  parentAgentId: Id | null;
  projectId?: Id;
  name: string;
  model: string | null;
  announcedModel: string | null;
  startedAt: Timestamp | null;
  lastObservedAt: Timestamp | null;
  inferred: boolean;
  taskTitle: string | null;
  taskSuffix: string;
  taskStatus: 'active' | 'completed' | null;
  plan: Array<ClaudePlanItem & { completedAt?: Timestamp }>;
  planTruncated: boolean;
  /** Which mechanism produced the current plan: a full list or native task nodes. */
  planSource: 'list' | 'native' | null;
  /** Explicit-id plan nodes from native TaskCreate/TaskUpdate records. */
  taskNodes: Map<string, ClaudePlanItem & { completedAt?: Timestamp }>;
  transcript: { generation: number; timestamp: Timestamp };
  titleCursor?: { generation: number; lineNumber: number; timestamp: Timestamp };
}

interface ToolState {
  name: string;
  startedAt: number | null;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT';
}

function nameForTitle(title: string): string {
  return `Claude Code · ${title.length > 60 ? `${title.slice(0, 59)}…` : title}`;
}

/** Only these tools carry the task contract; tool-result shape alone is never enough. */
function isTaskToolName(name: string | null): boolean {
  return name === 'TaskCreate' || name === 'TaskUpdate' || name === 'TaskList';
}

function agentKeyFor(sessionId: string, path: ReturnType<typeof sessionIdFromPath>, line: ClaudeLine): string {
  if (path.subagent) return `${sessionId}:sub:${path.agentKey}`;
  return line.isSidechain ? `${sessionId}:side:${line.agentId ?? 'sidechain'}` : sessionId;
}

/**
 * Passive read-only Claude Code adapter.
 *
 * Sources: ~/.claude/projects/<slug>/*.jsonl and optional
 * <slug>/<sessionId>/subagents/*.jsonl. Field mapping was verified read-only
 * against this machine's installed format on 2026-11-28 (key names/types only);
 * no transcript content was copied. Writes nothing and sends nothing.
 *
 * WorkSession boundary: connect() seeds every existing file at EOF, and any
 * line older than the boundary is discarded, so a new session never re-imports
 * prior prompts (T13). Truncation/rotation reseeds from byte 0; stable event
 * and usage identities keep already-counted usage from being counted twice.
 *
 * Prompt/response text is never placed in an event payload. With capture
 * enabled it lives only in a bounded per-agent RAM buffer served through
 * getMessageHistory; without capture the buffer stays empty.
 */
export class ClaudeCodeAdapter implements Adapter {
  readonly id: Id = 'claude-code';
  readonly name = 'Claude Code';
  readonly supportedVersions: readonly string[] = SUPPORTED_CLAUDE_VERSIONS;

  private readonly rootDir: string;
  private readonly discoveryIntervalMs: number;
  private readonly chunkBytes: number;
  private readonly maxTailers: number;
  private readonly guard: PathGuard;
  private readonly tailers = new Map<string, { tailer: IncrementalJsonlTailer; generation: number }>();
  private transcriptGeneration = 0;
  private readonly sessions = new Map<Id, SessionState>();
  private readonly toolState = new Map<string, ToolState>();
  private readonly usageTotals = new Map<Id, UsageTotals>();
  private readonly contentByAgent = new Map<Id, BoundedContentBuffer>();
  private readonly seenEvents = new BoundedIdSet(20_000);
  private readonly seenUsage = new BoundedIdSet(20_000);
  private readonly seenContent = new BoundedIdSet(5000);
  private readonly seenPlans = new BoundedIdSet(20_000);
  private connection: ConnectionOptions | null = null;
  private health: AdapterHealthPayload = { status: 'disconnected', lastEventAt: null };
  private sourceVersion: string | null = null;
  private boundaryMs = Number.NaN;
  private lastDiscoveryAt = 0;
  private outOfBoundaryLines = 0;
  private invalidLines = 0;
  private readFailures = 0;

  constructor(options: PassiveAdapterOptions = {}) {
    this.rootDir = join(options.homeDir ?? homedir(), '.claude', 'projects');
    this.discoveryIntervalMs = Math.max(0, options.discoveryIntervalMs ?? 5000);
    this.chunkBytes = Math.max(1, options.chunkBytes ?? DEFAULT_READ_CHUNK_BYTES);
    this.maxTailers = Math.max(1, options.maxTailers ?? 200);
    this.guard = createRootGuard(this.rootDir, options);
  }

  async detect(signal: AbortSignal): Promise<AdapterDetection> {
    if (signal.aborted) return { detected: false, sourceVersion: null, permissionRequired: false, reason: 'Aborted' };
    try {
      const info = await this.guard.statPath(this.rootDir);
      if (!info.isDirectory()) {
        return { detected: false, sourceVersion: this.sourceVersion, permissionRequired: false, reason: 'Claude Code project path is not a directory' };
      }
      return { detected: true, sourceVersion: this.sourceVersion, permissionRequired: false };
    } catch {
      return { detected: false, sourceVersion: null, permissionRequired: false, reason: 'Claude Code project directory not found or not readable' };
    }
  }

  async connect(options: ConnectionOptions): Promise<void> {
    if (this.connection && !this.connection.signal.aborted) throw new Error('Claude Code adapter is already connected');
    await this.disconnect();
    this.connection = options;
    this.boundaryMs = Date.parse(options.boundary.startedAt);
    this.health = { status: 'connecting', lastEventAt: null };
    await this.discover(true);
    this.lastDiscoveryAt = Date.now();
    const found = this.tailers.size;
    this.health = found > 0
      ? { status: 'healthy', lastEventAt: null }
      : { status: 'degraded', lastEventAt: null, reason: 'No readable Claude Code session logs found' };
  }

  async disconnect(): Promise<void> {
    this.connection = null;
    this.tailers.clear();
    this.sessions.clear();
    this.toolState.clear();
    this.usageTotals.clear();
    this.purgeContent();
    this.seenEvents.clear();
    this.seenUsage.clear();
    this.seenContent.clear();
    this.seenPlans.clear();
    this.sourceVersion = null;
    this.boundaryMs = Number.NaN;
    this.health = { status: 'disconnected', lastEventAt: null };
  }

  async listSessions(): Promise<readonly RuntimeSession[]> {
    const connection = this.connection;
    if (!connection) return [];
    const result: RuntimeSession[] = [];
    for (const state of this.sessions.values()) {
      if (result.length >= MAX_LISTED_SESSIONS) break;
      result.push({
        id: state.runtimeSessionId,
        workSessionId: connection.workSessionId,
        connectionId: connection.connectionId,
        sourceSessionId: state.sourceSessionId,
        agentIds: [state.agentId],
        ...(state.projectId ? { projectId: state.projectId } : {}),
        ...(state.startedAt ? { startedAt: state.startedAt } : {}),
        lastObservedAt: state.lastObservedAt,
      });
    }
    return result;
  }

  async backfill(_sinceCursor: string | null, _limit: number): Promise<AdapterBackfill> {
    // Passive tail only: no historical backfill is claimed for this adapter.
    return { events: [], nextCursor: null, hasMore: false };
  }

  async subscribe(onEvent: (event: AdapterEvent) => void): Promise<() => void> {
    const connection = this.connection;
    if (!connection || connection.signal.aborted) throw new Error('Claude Code adapter is not connected');
    const scheduler = new PollScheduler();
    return scheduler.start(async () => {
      const events = await this.collect();
      for (const event of events) {
        if (connection.signal.aborted) break;
        try {
          onEvent(event);
        } catch {
          // A consumer failure must never break tailing or the coding tool.
        }
        await Promise.resolve();
      }
      return events.length > 0 ? 'changed' : 'unchanged';
    }, connection.signal);
  }

  getCapabilities(): AdapterCapabilities {
    const supported = new Set<string>(['sessions', 'messageContents', 'messageMetadata', 'tokenTotals', 'toolCalls', 'subagents', 'status']);
    return Object.fromEntries(CAPABILITY_KEYS.map((key) => [key, supported.has(key)])) as AdapterCapabilities;
  }

  getHealth(): AdapterHealthPayload {
    return { ...this.health };
  }

  async getMessageHistory(runtimeSessionId: Id, cursor: string | null, limit: number): Promise<ConversationPage> {
    if (!this.connection?.captureContent) return { messages: [], nextCursor: null, availability: 'capture_disabled' };
    const buffer = this.contentByAgent.get(runtimeSessionId);
    if (!buffer) return { messages: [], nextCursor: null, availability: 'available' };
    return buffer.page(cursor, limit);
  }

  async getUsage(runtimeSessionId: Id): Promise<UsagePayload | null> {
    const totals = this.usageTotals.get(runtimeSessionId);
    if (!totals) return null;
    const state = this.sessions.get(runtimeSessionId);
    return {
      usageMode: 'cumulative',
      inputTokens: totals.inputTokens,
      outputTokens: totals.outputTokens,
      cacheReadTokens: totals.cacheReadTokens,
      cacheWriteTokens: totals.cacheWriteTokens,
      reasoningTokens: totals.reasoningTokens,
      usageKey: runtimeSessionId,
      attribution: 'self',
      ...(state?.model ? { model: state.model } : {}),
      provider: 'anthropic',
    };
  }

  /** Runs one bounded poll. Public for deterministic tests and the supervisor's wiring. */
  async collect(): Promise<readonly AdapterEvent[]> {
    const connection = this.connection;
    if (!connection || connection.signal.aborted) return [];
    const events: AdapterEvent[] = [];

    try {
      if (this.tailers.size === 0) {
        this.pushHealth(events, 'degraded', 'No readable Claude Code session logs found');
      }
      const now = Date.now();
      if (now - this.lastDiscoveryAt >= this.discoveryIntervalMs) {
        this.lastDiscoveryAt = now;
        await this.discover(false, events);
      }
      for (const [filePath, transcript] of [...this.tailers]) {
        if (connection.signal.aborted) break;
        let result: JsonlPollResult;
        try {
          result = await transcript.tailer.poll();
        } catch (error) {
          if (isMissingFile(error)) {
            this.tailers.delete(filePath);
            continue;
          }
          this.noteReadFailure(error, events);
          continue;
        }
        if (result.rotated || result.truncated) transcript.generation = ++this.transcriptGeneration;
        for (const record of result.records) {
          if (connection.signal.aborted) break;
          const line = parseClaudeLine(record.value);
          if (!line) {
            this.invalidLines++;
            continue;
          }
          this.handleLine(filePath, transcript.generation, record.lineNumber, line, events);
        }
      }
    } catch (error) {
      this.noteReadFailure(error, events);
    }

    if (events.some((event) => event.type !== 'adapter.health')) {
      this.health = { status: 'healthy', lastEventAt: events.at(-1)?.sourceTimestamp ?? new Date().toISOString() };
    }
    return events;
  }

  private async discover(seedAtEnd: boolean, events?: AdapterEvent[]): Promise<void> {
    const files = await this.discoverFiles();
    for (const filePath of files) {
      if (this.tailers.has(filePath)) continue;
      if (this.tailers.size >= this.maxTailers) break;
      const tailer = new IncrementalJsonlTailer(filePath, this.guard, this.chunkBytes);
      try {
        await tailer.seed(seedAtEnd);
        this.tailers.set(filePath, { tailer, generation: ++this.transcriptGeneration });
      } catch (error) {
        this.noteReadFailure(error, events);
      }
    }
  }

  private async discoverFiles(): Promise<string[]> {
    const files: string[] = [];
    const add = (filePath: string): void => {
      if (files.length >= MAX_FILES) return;
      if (!filePath.toLowerCase().endsWith('.jsonl')) return;
      if (!this.guard.isAllowed(filePath)) return;
      if (!files.includes(filePath)) files.push(filePath);
    };

    let projectEntries: Dirent[];
    try {
      projectEntries = await readdir(this.rootDir, { withFileTypes: true });
    } catch {
      return files;
    }

    let projectCount = 0;
    let subagentDirs = 0;
    for (const projectEntry of projectEntries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (projectCount >= MAX_PROJECT_DIRS || files.length >= MAX_FILES) break;
      if (!projectEntry.isDirectory() || projectEntry.isSymbolicLink()) continue;
      projectCount++;
      const projectDir = join(this.rootDir, projectEntry.name);
      let entries: Dirent[];
      try {
        entries = await readdir(projectDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        if (entry.isFile()) add(join(projectDir, entry.name));
        else if (entry.isDirectory() && UUID_PATTERN.test(entry.name) && subagentDirs < MAX_PROJECT_DIRS) {
          subagentDirs++;
          await this.addSubagentFiles(join(projectDir, entry.name, 'subagents'), add);
        }
      }
    }
    return files;
  }

  private async addSubagentFiles(subagentsDir: string, add: (filePath: string) => void): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await readdir(subagentsDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isFile() && !entry.isSymbolicLink()) add(join(subagentsDir, entry.name));
    }
  }

  private handleLine(filePath: string, generation: number, lineNumber: number, line: ClaudeLine, events: AdapterEvent[]): void {
    const connection = this.connection;
    if (!connection) return;
    if (line.version) this.sourceVersion = line.version;
    const pathInfo = sessionIdFromPath(filePath);
    const sessionId = pathInfo.parentSessionId ?? line.sessionId ?? pathInfo.sessionId;
    if (line.customTitle) {
      const runtimeId = `${this.id}:${connection.connectionId}:${agentKeyFor(sessionId, pathInfo, line)}`;
      const state = this.sessions.get(runtimeId);
      const timestamp = line.timestamp ?? state?.transcript.timestamp;
      if (!state || state.transcript.generation !== generation || !timestamp
        || !this.withinBoundary(timestamp) || (state.lastObservedAt && timestamp < state.lastObservedAt)) {
        this.outOfBoundaryLines++;
        return;
      }
      const cursor = state.titleCursor;
      if (cursor && (cursor.generation === generation
        ? lineNumber <= cursor.lineNumber || timestamp < cursor.timestamp
        : timestamp <= cursor.timestamp)) return;
      state.titleCursor = { generation, lineNumber, timestamp };
      if (state.taskTitle === line.customTitle) return;
      const key = `title:${generation}:${lineNumber}`;
      if (state.taskStatus === 'completed') {
        state.plan = [];
        state.planTruncated = false;
        state.planSource = null;
        state.taskNodes.clear();
        state.taskStatus = null;
        state.taskSuffix = `:${createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
      }
      state.taskTitle = line.customTitle;
      if (connection.captureContent) {
        const name = nameForTitle(line.customTitle);
        if (name !== state.name) {
          state.name = name;
          this.push(events, 'agent.status', {
            status: 'active', statusProvenance: DERIVED_PROVENANCE, name,
          }, {
            ...this.taskEventScope(state, timestamp),
            eventId: `agent:${state.agentId}:${key}`,
          }, this.eventContext(sessionId));
        }
      }
      this.reportTask(state, timestamp, key, events);
      return;
    }
    const timestamp = line.timestamp;
    if (!timestamp || !this.withinBoundary(timestamp)) {
      this.outOfBoundaryLines++;
      return;
    }

    const state = this.ensureSession(sessionId, pathInfo, line, timestamp, generation, events);
    if (line.type === 'assistant' || line.role === 'assistant') {
      for (const [index, block] of line.blocks.entries()) {
        const update = block.plan;
        if (update) {
          const key = this.taskRecordKey(`plan:${block.id ?? line.uuid ?? line.messageId ?? lineNumber}:${index}`, update);
          if (this.seenPlans.add(`${state.agentId}:${key}`) && this.applyPlan(state, update, timestamp)) {
            this.reportTask(state, timestamp, `plan:${generation}:${lineNumber}:${index}`, events);
          }
        }
        const taskOp = block.taskOp;
        if (taskOp) {
          const key = this.taskRecordKey(
            `task:${block.id ?? line.uuid ?? line.messageId ?? lineNumber}:${index}`, taskOp,
          );
          if (this.seenPlans.add(`${state.agentId}:${key}`) && this.applyTaskOp(state, taskOp, timestamp)) {
            this.reportTask(state, timestamp, `task:${generation}:${lineNumber}:${index}`, events);
          }
        }
      }
      this.handleAssistant(state, sessionId, line, timestamp, events);
    } else if (line.type === 'user' || line.role === 'user') {
      this.handleUser(state, sessionId, line, timestamp, events);
    }
  }

  private ensureSession(
    sessionId: string,
    pathInfo: ReturnType<typeof sessionIdFromPath>,
    line: ClaudeLine,
    timestamp: Timestamp,
    generation: number,
    events: AdapterEvent[],
  ): SessionState {
    const connection = this.connection;
    if (!connection) throw new Error('not connected');
    const context = this.eventContext(sessionId);

    const agentKey = agentKeyFor(sessionId, pathInfo, line);
    const runtimeSessionId = `${this.id}:${connection.connectionId}:${agentKey}`;
    const parentAgentId = pathInfo.subagent || line.isSidechain
      ? `${this.id}:${connection.connectionId}:${sessionId}`
      : null;
    const inferred = !pathInfo.subagent && line.isSidechain;

    let state = this.sessions.get(runtimeSessionId);
    if (!state) {
      if (this.sessions.size >= 256) {
        const oldest = this.sessions.keys().next().value;
        if (oldest !== undefined) this.sessions.delete(oldest);
      }
      const projectId = projectIdFor(this.id, line.cwd);
      const baseName = pathInfo.subagent ? 'Claude Code subagent' : inferred ? 'Claude Code sidechain' : 'Claude Code';
      state = {
        runtimeSessionId,
        sourceSessionId: sessionId,
        agentId: runtimeSessionId,
        parentAgentId,
        ...(projectId ? { projectId } : {}),
        name: connection.captureContent ? baseName : `${baseName} ${agentKey.slice(-12)}`,
        model: line.model,
        announcedModel: null,
        startedAt: timestamp,
        lastObservedAt: timestamp,
        inferred,
        taskTitle: null,
        taskSuffix: '',
        taskStatus: null,
        plan: [],
        planTruncated: false,
        planSource: null,
        taskNodes: new Map(),
        transcript: { generation, timestamp },
      };
      this.sessions.set(runtimeSessionId, state);
      this.push(events, 'agent.started', {
        status: 'active',
        statusProvenance: inferred ? DERIVED_PROVENANCE : REPORTED_PROVENANCE,
        name: state.name,
        ...(line.model ? { model: line.model } : {}),
      }, {
        eventId: `agent:${runtimeSessionId}:started`,
        sourceTimestamp: timestamp,
        projectId: state.projectId,
        runtimeSessionId,
        agentId: runtimeSessionId,
        parentAgentId: parentAgentId ?? undefined,
      }, context);
    }

    if (!state.lastObservedAt || timestamp > state.lastObservedAt) state.lastObservedAt = timestamp;
    if (state.transcript.generation !== generation || timestamp > state.transcript.timestamp) {
      state.transcript = { generation, timestamp };
    }
    if (state.startedAt === null || Date.parse(timestamp) < Date.parse(state.startedAt)) state.startedAt = timestamp;
    if (line.model && line.model !== state.model) state.model = line.model;
    if (line.cwd && !state.projectId) {
      const projectId = projectIdFor(this.id, line.cwd);
      if (projectId) state.projectId = projectId;
    }
    if (line.model && state.announcedModel !== line.model) {
      state.announcedModel = line.model;
      this.push(events, 'agent.status', {
        status: 'active',
        statusProvenance: state.inferred ? DERIVED_PROVENANCE : REPORTED_PROVENANCE,
        name: state.name,
        model: line.model,
      }, {
        eventId: `agent:${runtimeSessionId}:model:${line.model}`,
        sourceTimestamp: timestamp,
        projectId: state.projectId,
        runtimeSessionId,
        agentId: runtimeSessionId,
        parentAgentId: state.parentAgentId ?? undefined,
      }, context);
    }
    return state;
  }

  private taskRecordKey(recordId: string, metadata: unknown): string {
    const digest = createHash('sha256').update(JSON.stringify(metadata)).digest('hex').slice(0, 16);
    return `${recordId}:${digest}`;
  }

  private applyPlan(state: SessionState, update: ClaudePlanUpdate, timestamp: Timestamp): boolean {
    // A full list from TodoWrite/update_plan replaces any native task-node plan.
    if (update.items !== null) {
      state.taskNodes.clear();
      state.planSource = 'list';
    }
    const items = (update.items ?? state.plan).map(({ label, status }) => ({ label, status }));
    if (update.items === null) {
      if (update.advance) {
        const current = items.findIndex((item) => item.status === 'in_progress');
        const active = items[current];
        if (active) active.status = 'completed';
        const next = items.find((item, index) => index > current && item.label && item.status === 'pending');
        if (next) next.status = 'in_progress';
      }
      for (const index of update.done) {
        const item = items[index - 1];
        if (item) item.status = 'completed';
      }
      const start = update.start === null ? undefined : items[update.start - 1];
      if (start) {
        for (const item of items) if (item.status === 'in_progress') item.status = 'pending';
        start.status = 'in_progress';
      }
    }

    const truncated = update.items === null ? state.planTruncated : update.truncated;
    const changed = truncated !== state.planTruncated || items.length !== state.plan.length || items.some((item, index) =>
      item.label !== state.plan[index]?.label || item.status !== state.plan[index]?.status,
    );
    if (!changed) return false;
    state.planTruncated = truncated;
    state.plan = items.map((item, index) => {
      if (item.status !== 'completed') return item;
      const previous = state.plan[index];
      const completedAt = (previous?.label === item.label ? previous.completedAt : undefined) ?? timestamp;
      return { ...item, completedAt };
    });
    if (update.items === null && state.planSource === 'native') {
      // A null-items update mutates the plan; reseed the native nodes so the next
      // op cannot rebuild the plan from stale statuses.
      const keys = [...state.taskNodes.keys()];
      state.taskNodes = new Map(state.plan.map((item, index) => [keys[index] ?? `plan:${index}`, { ...item }]));
    }
    return true;
  }

  /**
   * Seeds a list-owned plan as native nodes so a stray native task op merges into
   * it instead of replacing the whole plan (which would wipe the list and could
   * fabricate a completion).
   */
  private adoptListIntoNodes(state: SessionState): void {
    if (state.planSource === 'native') return;
    const seeded = new Map<string, ClaudePlanItem & { completedAt?: Timestamp }>();
    state.plan.forEach((item, index) => {
      if (!item.label) return;
      seeded.set(`list:${index}`, { ...item });
    });
    state.taskNodes = seeded;
    state.planSource = 'native';
  }

  /** Applies a native TaskCreate/TaskUpdate call. Task ids are explicit; array position is never identity. */
  private applyTaskOp(state: SessionState, op: ClaudeTaskOp, timestamp: Timestamp): boolean {
    this.adoptListIntoNodes(state);
    if (op.kind === 'create') {
      const key = `create:${op.toolUseId ?? createHash('sha256').update(`${op.label ?? ''}:${timestamp}`).digest('hex').slice(0, 16)}`;
      if (state.taskNodes.has(key)) return false;
      if (state.taskNodes.size >= MAX_PLAN_ITEMS) {
        // Keep the plan bounded; the extra task is unknown, so completion cannot be declared.
        return this.syncTaskPlan(state, true);
      }
      state.taskNodes.set(key, { label: op.label ?? '', status: 'pending' });
      return this.syncTaskPlan(state);
    }
    if (!op.taskId) return false;
    const existing = state.taskNodes.get(op.taskId);
    if (op.status === 'deleted') {
      if (!existing) return false;
      state.taskNodes.delete(op.taskId);
      return this.syncTaskPlan(state);
    }
    if (!existing) {
      if (!op.label) return false;
      const completedAt = op.status === 'completed' ? timestamp : undefined;
      state.taskNodes.set(op.taskId, {
        label: op.label, status: op.status ?? 'pending', ...(completedAt ? { completedAt } : {}),
      });
      return this.syncTaskPlan(state);
    }
    const label = op.label ?? existing.label;
    const status = op.status ?? existing.status;
    if (label === existing.label && status === existing.status) return false;
    const completedAt = status === 'completed' ? existing.completedAt ?? timestamp : undefined;
    state.taskNodes.set(op.taskId, { label, status, ...(completedAt ? { completedAt } : {}) });
    return this.syncTaskPlan(state);
  }

  /** Pairs a TaskCreate with the id and subject reported in its tool result, preserving order. */
  private applyTaskResult(state: SessionState, toolUseId: string, result: ClaudeTaskResult, timestamp: Timestamp): boolean {
    this.adoptListIntoNodes(state);
    const pendingKey = `create:${toolUseId}`;
    const existing = state.taskNodes.get(pendingKey);
    if (!existing) return false;
    const label = result.label ?? existing.label;
    const status = result.status ?? existing.status;
    const completedAt = status === 'completed' ? existing.completedAt ?? timestamp : undefined;
    const node = { label, status, ...(completedAt ? { completedAt } : {}) };
    const next = new Map<string, ClaudePlanItem & { completedAt?: Timestamp }>();
    for (const [key, value] of state.taskNodes) {
      if (key === pendingKey) next.set(result.taskId, node);
      else next.set(key, value);
    }
    state.taskNodes = next;
    return this.syncTaskPlan(state);
  }

  /**
   * Applies an authoritative TaskList snapshot. List-seeded nodes are dropped and
   * replaced by the snapshot (their synthetic keys can never match a task id);
   * explicit-id nodes survive so a stray native op is not lost.
   */
  private applyTaskList(
    state: SessionState, list: readonly ClaudeTaskResult[], truncated: boolean, timestamp: Timestamp,
  ): boolean {
    const mergeList = state.planSource !== 'native';
    this.adoptListIntoNodes(state);
    const next = new Map<string, ClaudePlanItem & { completedAt?: Timestamp }>();
    if (mergeList) {
      // The snapshot replaces the list-seeded nodes; only explicit-id nodes survive.
      for (const [key, value] of state.taskNodes) {
        if (!key.startsWith('list:')) next.set(key, value);
      }
    }
    for (const item of list) {
      const existing = state.taskNodes.get(item.taskId);
      const label = item.label ?? existing?.label ?? '';
      const status = item.status ?? existing?.status ?? 'pending';
      const completedAt = status === 'completed' ? existing?.completedAt ?? timestamp : undefined;
      next.set(item.taskId, { label, status, ...(completedAt ? { completedAt } : {}) });
    }
    const overflow = next.size > MAX_PLAN_ITEMS;
    state.taskNodes = overflow ? new Map([...next.entries()].slice(0, MAX_PLAN_ITEMS)) : next;
    return this.syncTaskPlan(state, truncated || overflow);
  }

  /** Assigns the truncation flag only when the caller knows it; otherwise it stays sticky. */
  private syncTaskPlan(state: SessionState, truncated?: boolean): boolean {
    const nodes = [...state.taskNodes.values()];
    const nextTruncated = truncated ?? state.planTruncated;
    const changed = nextTruncated !== state.planTruncated || nodes.length !== state.plan.length || nodes.some((node, index) =>
      node.label !== state.plan[index]?.label || node.status !== state.plan[index]?.status,
    );
    state.planTruncated = nextTruncated;
    state.plan = nodes.map((node) => ({ ...node }));
    return changed;
  }

  private taskEventScope(state: SessionState, timestamp: Timestamp) {
    return {
      sourceTimestamp: timestamp,
      projectId: state.projectId,
      runtimeSessionId: state.runtimeSessionId,
      agentId: state.agentId,
      parentAgentId: state.parentAgentId ?? undefined,
    };
  }

  private reportTask(state: SessionState, timestamp: Timestamp, key: string, events: AdapterEvent[]): void {
    const captureContent = this.connection?.captureContent === true;
    const taskId = `task:${state.runtimeSessionId}${state.taskSuffix}`;
    const context = this.eventContext(state.sourceSessionId);
    const scope = { ...this.taskEventScope(state, timestamp), taskId };
    // A plan must surface even without a custom title. The fallback is the
    // session display label; message text is never used as a title.
    const label = state.taskTitle ?? state.name;
    const title = { title: captureContent ? label : 'Task', ownerAgentId: state.agentId };
    const visible = state.plan.filter((item) => item.label);
    if (visible.length === 0 && state.taskStatus !== null && !state.taskTitle) {
      // A plan that drops to empty is terminal; report it rather than leaving a
      // stale active task with its old milestones.
      if (state.taskStatus !== 'active') return;
      const details = captureContent ? { stage: '', milestones: [] as const } : {};
      if (state.planTruncated) {
        // Truncated items are unknown, so completion is never declared.
        this.push(events, 'task.updated', { ...title, ...details }, { ...scope, eventId: `${taskId}:${key}` }, context);
        return;
      }
      state.taskStatus = 'completed';
      this.push(events, 'task.completed', { ...title, ...details }, { ...scope, eventId: `${taskId}:${key}` }, context);
      return;
    }
    if (!state.taskTitle && visible.length === 0) return;
    const completed = !state.planTruncated && visible.length > 0 && visible.every((item) => item.status === 'completed');
    const status = completed ? 'completed' : 'active';
    if (!state.taskStatus) {
      this.push(events, 'task.assigned', title, { ...scope, eventId: `${taskId}:assigned` }, context);
    }
    const type = status === state.taskStatus ? 'task.updated' : completed ? 'task.completed' : 'task.started';
    state.taskStatus = status;
    const details = captureContent ? {
      stage: visible.find((item) => item.status === 'in_progress')?.label ?? '',
      milestones: visible.map(({ label, completedAt }) => completedAt ? { label, completedAt } : { label }),
    } : {};
    this.push(events, type, { ...title, ...details }, { ...scope, eventId: `${taskId}:${key}` }, context);
  }

  private handleAssistant(state: SessionState, sessionId: string, line: ClaudeLine, timestamp: Timestamp, events: AdapterEvent[]): void {
    const context = this.eventContext(sessionId);
    const usage = line.usage;
    const messageId = line.messageId ?? line.requestId ?? line.uuid
      ?? `${timestamp}:${usage?.inputTokens ?? 'na'}:${usage?.outputTokens ?? 'na'}`;

    if (line.messageId) {
      this.push(events, 'response.started', {
        messageId: line.messageId,
        ...(line.model ? { model: line.model } : {}),
      }, {
        eventId: `response:${state.runtimeSessionId}:${line.messageId}:started`,
        sourceTimestamp: timestamp,
        projectId: state.projectId,
        runtimeSessionId: state.runtimeSessionId,
        agentId: state.agentId,
        parentAgentId: state.parentAgentId ?? undefined,
      }, context);
    }

    if (line.messageId && line.stopReason) {
      this.push(events, 'response.completed', {
        messageId: line.messageId,
        ...(line.model ? { model: line.model } : {}),
      }, {
        eventId: `response:${state.runtimeSessionId}:${line.messageId}:completed`,
        sourceTimestamp: timestamp,
        projectId: state.projectId,
        runtimeSessionId: state.runtimeSessionId,
        agentId: state.agentId,
        parentAgentId: state.parentAgentId ?? undefined,
      }, context);
    }

    if (usage && this.seenUsage.add(`claude-code:${sessionId}:${messageId}`)) {
      const emitted = this.push(events, 'metric.usage', {
        usageMode: 'delta',
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
        reasoningTokens: usage.reasoningTokens,
        usageKey: `claude-code:${sessionId}:${messageId}`,
        attribution: 'self',
        ...(line.model ? { model: line.model } : {}),
        provider: 'anthropic',
      }, {
        eventId: `usage:${state.runtimeSessionId}:${messageId}`,
        sourceTimestamp: timestamp,
        projectId: state.projectId,
        runtimeSessionId: state.runtimeSessionId,
        agentId: state.agentId,
        parentAgentId: state.parentAgentId ?? undefined,
      }, context);
      if (emitted) {
        const parts = [usage.inputTokens, usage.cacheReadTokens, usage.cacheWriteTokens];
        const usedTokens = parts.some((value) => value === null) ? null : parts.reduce<number>((sum, value) => sum + (value ?? 0), 0);
        this.push(events, 'metric.context', { usedTokens, maxTokens: null }, {
          eventId: `context:${state.runtimeSessionId}:${messageId}`,
          sourceTimestamp: timestamp,
          projectId: state.projectId,
          runtimeSessionId: state.runtimeSessionId,
          agentId: state.agentId,
          parentAgentId: state.parentAgentId ?? undefined,
          quality: 'derived',
        }, context);

        const totals = this.usageTotals.get(state.runtimeSessionId) ?? {
          inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
        };
        addUsage(totals, usage);
        this.usageTotals.set(state.runtimeSessionId, totals);
      }
    }

    for (const block of line.blocks) {
      if (block.type === 'tool_use' && block.id && block.name) {
        this.recordToolStart(state, sessionId, block.id, block.name, timestamp, events);
      }
    }

    const text = textFromBlocks(line.blocks, 'text');
    if (text && line.messageId && this.connection?.captureContent) {
      const key = contentFingerprint(state.runtimeSessionId, 'response', line.messageId, text);
      if (this.seenContent.add(key)) {
        this.contentFor(state.runtimeSessionId).appendOrExtend({
          id: `claude:${state.runtimeSessionId}:response:${line.messageId}`,
          kind: 'response',
          observedAt: timestamp,
          text: text.slice(0, MAX_MESSAGE_TEXT),
          state: line.stopReason ? 'complete' : 'partial',
          ...(line.model ? { model: line.model } : {}),
        });
      }
    }
  }

  private handleUser(state: SessionState, sessionId: string, line: ClaudeLine, timestamp: Timestamp, events: AdapterEvent[]): void {
    const context = this.eventContext(sessionId);
    let taskToolName: string | null = null;
    for (const block of line.blocks) {
      if (block.type === 'tool_result' && block.toolUseId) {
        const toolName = this.toolState.get(`${state.runtimeSessionId}:${block.toolUseId}`)?.name ?? null;
        if (isTaskToolName(toolName)) taskToolName = toolName;
        this.recordToolResult(state, sessionId, block.toolUseId, block.isError, timestamp, events);
        if (line.taskResult && isTaskToolName(toolName)
          && this.applyTaskResult(state, block.toolUseId, line.taskResult, timestamp)) {
          this.reportTask(state, timestamp, `taskresult:${block.toolUseId}`, events);
        }
      }
    }
    if (line.taskList && isTaskToolName(taskToolName)
      && this.applyTaskList(state, line.taskList, line.taskListTruncated, timestamp)) {
      this.reportTask(state, timestamp, `tasklist:${line.uuid ?? timestamp}`, events);
    }

    const text = textFromBlocks(line.blocks, 'text');
    if (!text) return;
    const messageId = line.uuid ?? `${sessionId}:${timestamp}`;
    this.push(events, 'prompt.created', {
      messageId,
      ...(line.model ? { model: line.model } : {}),
    }, {
      eventId: `prompt:${state.runtimeSessionId}:${messageId}`,
      sourceTimestamp: timestamp,
      projectId: state.projectId,
      runtimeSessionId: state.runtimeSessionId,
      agentId: state.agentId,
      parentAgentId: state.parentAgentId ?? undefined,
    }, context);

    if (this.connection?.captureContent) {
      const key = contentFingerprint(state.runtimeSessionId, 'prompt', messageId, text);
      if (this.seenContent.add(key)) {
        this.contentFor(state.runtimeSessionId).appendOrExtend({
          id: `claude:${state.runtimeSessionId}:prompt:${messageId}`,
          kind: 'prompt',
          observedAt: timestamp,
          text: text.slice(0, MAX_MESSAGE_TEXT),
          state: 'complete',
        });
      }
    }
  }

  private recordToolStart(
    state: SessionState, sessionId: string, toolUseId: string, tool: string, timestamp: Timestamp, events: AdapterEvent[],
  ): void {
    const key = `${state.runtimeSessionId}:${toolUseId}`;
    if (this.toolState.size >= MAX_TOOL_STATE) {
      const oldest = this.toolState.keys().next().value;
      if (oldest !== undefined) this.toolState.delete(oldest);
    }
    this.toolState.set(key, { name: tool, startedAt: Date.parse(timestamp) });
    this.push(events, 'tool.started', { tool, invocationId: toolUseId }, {
      eventId: `tool:${state.runtimeSessionId}:${toolUseId}:started`,
      sourceTimestamp: timestamp,
      projectId: state.projectId,
      runtimeSessionId: state.runtimeSessionId,
      agentId: state.agentId,
      parentAgentId: state.parentAgentId ?? undefined,
      correlationId: `${this.id}:${sessionId}:${toolUseId}`,
    }, this.eventContext(sessionId));
  }

  private recordToolResult(
    state: SessionState, sessionId: string, toolUseId: string, failed: boolean, timestamp: Timestamp, events: AdapterEvent[],
  ): void {
    const key = `${state.runtimeSessionId}:${toolUseId}`;
    const known = this.toolState.get(key);
    this.toolState.delete(key);
    const durationMs = known !== undefined && known.startedAt !== null
      ? Math.max(0, Date.parse(timestamp) - known.startedAt)
      : null;
    const payload = {
      tool: known?.name ?? 'tool',
      invocationId: toolUseId,
      ...(durationMs !== null ? { durationMs } : {}),
    };
    this.push(events, failed ? 'tool.failed' : 'tool.completed', payload, {
      eventId: `tool:${state.runtimeSessionId}:${toolUseId}:${failed ? 'failed' : 'completed'}`,
      sourceTimestamp: timestamp,
      projectId: state.projectId,
      runtimeSessionId: state.runtimeSessionId,
      agentId: state.agentId,
      parentAgentId: state.parentAgentId ?? undefined,
      correlationId: `${this.id}:${sessionId}:${toolUseId}`,
      severity: failed ? 'warning' : 'info',
    }, this.eventContext(sessionId));
  }

  private contentFor(agentId: Id): BoundedContentBuffer {
    let buffer = this.contentByAgent.get(agentId);
    if (!buffer) {
      if (this.contentByAgent.size >= MAX_CONTENT_AGENTS) {
        const oldest = this.contentByAgent.keys().next().value;
        if (oldest !== undefined) this.contentByAgent.delete(oldest);
      }
      buffer = new BoundedContentBuffer();
      this.contentByAgent.set(agentId, buffer);
    }
    return buffer;
  }

  private purgeContent(): void {
    for (const buffer of this.contentByAgent.values()) buffer.purge();
    this.contentByAgent.clear();
  }

  private eventContext(sourceSessionId: string | null): EventContext {
    const connection = this.connection;
    return {
      integrationId: this.id,
      connectionId: connection?.connectionId ?? 'unknown',
      workSessionId: connection?.workSessionId ?? 'unknown',
      sourceVersion: this.sourceVersion,
      method: 'jsonl',
      sourceSessionId,
    };
  }

  private push<K extends EventType>(
    events: AdapterEvent[], type: K, payload: EventPayloads[K], details: EventDetails, context: EventContext,
  ): boolean {
    if (!this.seenEvents.add(details.eventId)) return false;
    events.push(makeEvent(context, type, payload, details));
    return true;
  }

  private withinBoundary(timestamp: Timestamp): boolean {
    if (!Number.isFinite(this.boundaryMs)) return false;
    const parsed = Date.parse(timestamp);
    return Number.isFinite(parsed) && parsed >= this.boundaryMs;
  }

  private noteReadFailure(error: unknown, events?: AdapterEvent[]): void {
    this.readFailures++;
    const reason = error instanceof PathDeniedError ? 'A denied source path was skipped' : 'A Claude Code session log could not be read';
    this.health = { status: 'degraded', lastEventAt: this.health.lastEventAt, reason };
    if (events) this.pushHealth(events, 'degraded', reason);
  }

  private pushHealth(events: AdapterEvent[], status: AdapterHealthPayload['status'], reason: string): void {
    const connection = this.connection;
    if (!connection) return;
    this.push(events, 'adapter.health', { status, lastEventAt: this.health.lastEventAt, reason }, {
      eventId: `health:${this.id}:${connection.connectionId}:${this.readFailures}:${status}`,
      severity: status === 'failed' ? 'critical' : 'warning',
    }, this.eventContext(null));
  }

  /** Diagnostics without exposing paths or content. */
  getDiagnostics(): {
    tailers: number; sessions: number; outOfBoundaryLines: number; invalidLines: number;
    readFailures: number; sourceVersion: string | null;
  } {
    return {
      tailers: this.tailers.size,
      sessions: this.sessions.size,
      outOfBoundaryLines: this.outOfBoundaryLines,
      invalidLines: this.invalidLines,
      readFailures: this.readFailures,
      sourceVersion: this.sourceVersion,
    };
  }
}

export function createClaudeCodeAdapter(options: PassiveAdapterOptions = {}): ClaudeCodeAdapter {
  return new ClaudeCodeAdapter(options);
}
