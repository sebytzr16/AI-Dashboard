import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import type { Dirent, Stats } from 'node:fs';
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
  SUPPORTED_CLAUDE_VERSIONS, parseClaudeLine, parseClaudeSubagentMeta, sessionIdFromPath, textFromBlocks,
  type ClaudeContentBlock, type ClaudeLine, type ClaudePlanItem, type ClaudePlanUpdate, type ClaudeSpawnInfo,
  type ClaudeSubagentMeta,
} from './parse.js';

const MAX_PROJECT_DIRS = 200;
const MAX_FILES = 500;
const MAX_LISTED_SESSIONS = 128;
const MAX_TOOL_STATE = 2048;
const MAX_SPAWN_LINKS = 2048;
const MAX_CONTENT_AGENTS = 32;
const MAX_MESSAGE_TEXT = 16_384;
const MAX_METADATA_BYTES = 65_536;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface SessionState {
  runtimeSessionId: Id;
  sourceSessionId: string;
  agentId: Id;
  parentAgentId: Id | null;
  /** Parent Task/Agent tool_use id when the source reports the spawn call. */
  spawnToolUseId: string | null;
  subagentMeta: ClaudeSubagentMeta | null;
  stopped: boolean;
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
  transcript: { generation: number; timestamp: Timestamp };
  titleCursor?: { generation: number; lineNumber: number; timestamp: Timestamp };
}

interface ToolState {
  name: string;
  startedAt: number | null;
}

/** Minimal child identity retained so completion survives session eviction. */
interface PendingChild {
  runtimeSessionId: Id;
  sourceSessionId: string;
  parentAgentId: Id;
  name: string;
  model: string | null;
  projectId?: Id;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT';
}

function nameForTitle(title: string): string {
  return `Claude Code · ${title.length > 60 ? `${title.slice(0, 59)}…` : title}`;
}

function agentKeyFor(sessionId: string, path: ReturnType<typeof sessionIdFromPath>, line: ClaudeLine): string {
  if (path.subagent) return `${sessionId}:sub:${path.agentKey}`;
  return line.isSidechain ? `${sessionId}:side:${line.agentId ?? 'sidechain'}` : sessionId;
}

function subagentName(agentKey: string, label: string | null): string {
  if (label) return nameForTitle(label);
  return `Claude Code subagent ${agentKey.slice(-12)}`;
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
  private readonly subagentMeta = new Map<string, { hash: string; meta: ClaudeSubagentMeta | null }>();
  private readonly toolState = new Map<string, ToolState>();
  /** Ordered Task/Agent tool_use ids per assistant message uuid. */
  private readonly spawnToolByMessage = new Map<string, string[]>();
  private readonly spawnTools = new Map<string, ClaudeSpawnInfo>();
  /** Completed (non-background) spawn calls, independent of session retention. */
  private readonly spawnCompletions = new Map<string, Timestamp>();
  private readonly pendingChildren = new Map<string, PendingChild>();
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
  private invalidMetadata = 0;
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
    this.subagentMeta.clear();
    this.toolState.clear();
    this.spawnToolByMessage.clear();
    this.spawnTools.clear();
    this.spawnCompletions.clear();
    this.pendingChildren.clear();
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
      // Parent transcripts first so a spawn call and its tool_result are visible
      // before the child records in `subagents/` are linked to it.
      const transcripts = [...this.tailers].sort(([left], [right]) =>
        Number(sessionIdFromPath(left).subagent) - Number(sessionIdFromPath(right).subagent));
      for (const [filePath, transcript] of transcripts) {
        if (connection.signal.aborted) break;
        const pathInfo = sessionIdFromPath(filePath);
        let subagentMeta: ClaudeSubagentMeta | null = null;
        if (pathInfo.subagent) {
          try {
            subagentMeta = await this.readSubagentMeta(filePath);
            if (subagentMeta) this.applySubagentMetaForPath(pathInfo, subagentMeta, events);
          } catch (error) {
            this.noteReadFailure(error, events);
          }
        }
        let result: JsonlPollResult;
        try {
          result = await transcript.tailer.poll();
        } catch (error) {
          if (isMissingFile(error)) {
            this.tailers.delete(filePath);
            this.subagentMeta.delete(filePath.replace(/\.jsonl$/i, '.meta.json'));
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
          this.handleLine(filePath, transcript.generation, record.lineNumber, line, subagentMeta, events);
        }
      }
      if (!connection.signal.aborted) this.finishSubagents(events);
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

  private handleLine(
    filePath: string, generation: number, lineNumber: number, line: ClaudeLine,
    subagentMeta: ClaudeSubagentMeta | null, events: AdapterEvent[],
  ): void {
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
        state.taskStatus = null;
        state.taskSuffix = `:${createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
      }
      state.taskTitle = line.customTitle;
      if (connection.captureContent && !state.stopped) {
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

    const state = this.ensureSession(sessionId, pathInfo, line, subagentMeta, timestamp, generation, events);
    if (line.type === 'assistant' || line.role === 'assistant') {
      for (const [index, block] of line.blocks.entries()) {
        const update = block.plan;
        if (!update) continue;
        const key = this.taskRecordKey(`plan:${block.id ?? line.uuid ?? line.messageId ?? lineNumber}:${index}`, update);
        if (this.seenPlans.add(`${state.agentId}:${key}`) && this.applyPlan(state, update, timestamp)) {
          this.reportTask(state, timestamp, `plan:${generation}:${lineNumber}:${index}`, events);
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
    subagentMeta: ClaudeSubagentMeta | null,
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
    const child = pathInfo.subagent || line.isSidechain;
    const spawnToolUseId = child ? this.spawnToolUseIdFor(line, subagentMeta) : null;

    let state = this.sessions.get(runtimeSessionId);
    if (!state) {
      if (this.sessions.size >= 256) {
        const oldest = this.sessions.keys().next().value;
        if (oldest !== undefined) this.sessions.delete(oldest);
      }
      const projectId = projectIdFor(this.id, line.cwd);
      const label = child ? this.childLabel(subagentMeta, spawnToolUseId, connection.captureContent) : null;
      const baseName = pathInfo.subagent
        ? subagentName(pathInfo.agentKey, label)
        : inferred
          ? label ? nameForTitle(label) : `Claude Code sidechain ${(line.agentId ?? 'sidechain').slice(-12)}`
          : 'Claude Code';
      state = {
        runtimeSessionId,
        sourceSessionId: sessionId,
        agentId: runtimeSessionId,
        parentAgentId,
        spawnToolUseId,
        subagentMeta,
        stopped: false,
        ...(projectId ? { projectId } : {}),
        name: pathInfo.subagent || inferred || connection.captureContent ? baseName : `${baseName} ${agentKey.slice(-12)}`,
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
        correlationId: this.spawnCorrelation(state),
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
    if (subagentMeta) this.applySubagentMeta(state, subagentMeta, timestamp, events);
    if (!state.stopped && line.model && state.announcedModel !== line.model) {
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
        correlationId: this.spawnCorrelation(state),
      }, context);
    }
    if (!state.stopped && state.parentAgentId) {
      this.rememberPendingChild(state);
      if (state.spawnToolUseId) {
        const completedAt = this.spawnCompletions.get(state.spawnToolUseId);
        if (completedAt) this.finishChildByToolUse(state.spawnToolUseId, completedAt, events);
      }
    }
    return state;
  }

  private applySubagentMetaForPath(
    pathInfo: ReturnType<typeof sessionIdFromPath>, meta: ClaudeSubagentMeta, events: AdapterEvent[],
  ): void {
    const connection = this.connection;
    if (!connection || !pathInfo.parentSessionId) return;
    const runtimeSessionId = `${this.id}:${connection.connectionId}:${pathInfo.parentSessionId}:sub:${pathInfo.agentKey}`;
    const state = this.sessions.get(runtimeSessionId);
    if (!state) return;
    const timestamp = state.lastObservedAt ?? state.startedAt;
    if (timestamp) this.applySubagentMeta(state, meta, timestamp, events);
  }

  private applySubagentMeta(
    state: SessionState, meta: ClaudeSubagentMeta, timestamp: Timestamp, events: AdapterEvent[],
  ): void {
    state.subagentMeta = meta;
    if (!state.spawnToolUseId && meta.toolUseId) state.spawnToolUseId = meta.toolUseId;
    const label = this.childLabel(meta, state.spawnToolUseId, this.connection?.captureContent === true);
    if (!state.stopped && label) {
      const name = nameForTitle(label);
      if (name !== state.name) {
        state.name = name;
        const digest = createHash('sha256').update(name).digest('hex').slice(0, 16);
        this.push(events, 'agent.status', {
          status: 'active',
          statusProvenance: state.inferred ? DERIVED_PROVENANCE : REPORTED_PROVENANCE,
          name,
          ...(state.model ? { model: state.model } : {}),
        }, {
          eventId: `agent:${state.runtimeSessionId}:label:${digest}`,
          sourceTimestamp: timestamp,
          projectId: state.projectId,
          runtimeSessionId: state.runtimeSessionId,
          agentId: state.agentId,
          parentAgentId: state.parentAgentId ?? undefined,
          correlationId: this.spawnCorrelation(state),
        }, this.eventContext(state.sourceSessionId));
      }
    }
    if (!state.stopped && state.parentAgentId) this.rememberPendingChild(state);
    if (!state.stopped && state.spawnToolUseId) {
      const completedAt = this.spawnCompletions.get(state.spawnToolUseId);
      if (completedAt) this.finishChildByToolUse(state.spawnToolUseId, completedAt, events);
    }
  }

  private taskRecordKey(recordId: string, metadata: unknown): string {
    const digest = createHash('sha256').update(JSON.stringify(metadata)).digest('hex').slice(0, 16);
    return `${recordId}:${digest}`;
  }

  private applyPlan(state: SessionState, update: ClaudePlanUpdate, timestamp: Timestamp): boolean {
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
    return true;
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
    if (!state.taskTitle) return;
    const captureContent = this.connection?.captureContent === true;
    const taskId = `task:${state.runtimeSessionId}${state.taskSuffix}`;
    const context = this.eventContext(state.sourceSessionId);
    const scope = { ...this.taskEventScope(state, timestamp), taskId };
    const title = { title: captureContent ? state.taskTitle : 'Task', ownerAgentId: state.agentId };
    const visible = state.plan.filter((item) => item.label);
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
        if (block.name === 'Task' || block.name === 'Agent') this.recordSpawnTool(line, block);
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
    for (const block of line.blocks) {
      if (block.type === 'tool_result' && block.toolUseId) {
        this.recordToolResult(state, sessionId, block.toolUseId, block.isError, timestamp, events);
        this.completeSpawningTool(block.toolUseId, timestamp, events);
      }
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

  private spawnCorrelation(state: SessionState): string | undefined {
    return state.spawnToolUseId ? `${this.id}:${state.sourceSessionId}:${state.spawnToolUseId}` : undefined;
  }

  /** Remembers which assistant messages issued spawns so a sidechain can link back to one. */
  private recordSpawnTool(line: ClaudeLine, block: ClaudeContentBlock): void {
    const toolUseId = block.id;
    if (!toolUseId) return;
    if (!this.spawnTools.has(toolUseId)) {
      if (this.spawnTools.size >= MAX_SPAWN_LINKS) {
        const oldest = this.spawnTools.keys().next().value;
        if (oldest !== undefined) this.spawnTools.delete(oldest);
      }
      this.spawnTools.set(toolUseId, block.spawn ?? { background: false, label: null });
    }
    if (!line.uuid) return;
    const links = this.spawnToolByMessage.get(line.uuid);
    if (links) {
      if (!links.includes(toolUseId)) links.push(toolUseId);
      return;
    }
    if (this.spawnToolByMessage.size >= MAX_SPAWN_LINKS) {
      const oldest = this.spawnToolByMessage.keys().next().value;
      if (oldest !== undefined) this.spawnToolByMessage.delete(oldest);
    }
    this.spawnToolByMessage.set(line.uuid, [toolUseId]);
  }

  /** Links a child only when exactly one recorded spawn belongs to the parent message. */
  private spawnToolUseIdFor(line: ClaudeLine, subagentMeta: ClaudeSubagentMeta | null): string | null {
    if (subagentMeta?.toolUseId) return subagentMeta.toolUseId;
    if (!line.parentUuid) return null;
    const links = this.spawnToolByMessage.get(line.parentUuid);
    return links && links.length === 1 ? links[0] ?? null : null;
  }

  private childLabel(
    meta: ClaudeSubagentMeta | null, spawnToolUseId: string | null, captureContent: boolean,
  ): string | null {
    if (!captureContent) return null;
    const spawnLabel = spawnToolUseId ? this.spawnTools.get(spawnToolUseId)?.label ?? null : null;
    return meta?.description ?? spawnLabel ?? meta?.agentType ?? null;
  }

  private rememberPendingChild(state: SessionState): void {
    if (!state.spawnToolUseId || !state.parentAgentId) return;
    if (!this.pendingChildren.has(state.spawnToolUseId) && this.pendingChildren.size >= MAX_SPAWN_LINKS) {
      const oldest = this.pendingChildren.keys().next().value;
      if (oldest !== undefined) this.pendingChildren.delete(oldest);
    }
    this.pendingChildren.set(state.spawnToolUseId, {
      runtimeSessionId: state.runtimeSessionId,
      sourceSessionId: state.sourceSessionId,
      parentAgentId: state.parentAgentId,
      name: state.name,
      model: state.model,
      ...(state.projectId ? { projectId: state.projectId } : {}),
    });
  }

  /** A foreground spawn's tool_result proves the child finished; background spawns do not. */
  private completeSpawningTool(toolUseId: string, timestamp: Timestamp, events: AdapterEvent[]): void {
    const spawn = this.spawnTools.get(toolUseId);
    if (!spawn || spawn.background) return;
    if (!this.spawnCompletions.has(toolUseId) && this.spawnCompletions.size >= MAX_SPAWN_LINKS) {
      const oldest = this.spawnCompletions.keys().next().value;
      if (oldest !== undefined) this.spawnCompletions.delete(oldest);
    }
    this.spawnCompletions.set(toolUseId, timestamp);
    this.finishChildByToolUse(toolUseId, timestamp, events);
  }

  private finishChildByToolUse(toolUseId: string, timestamp: Timestamp, events: AdapterEvent[]): void {
    const pending = this.pendingChildren.get(toolUseId);
    if (!pending) return;
    const state = this.sessions.get(pending.runtimeSessionId) ?? null;
    this.emitChildStopped(state, pending, toolUseId, timestamp, events);
  }

  /** Emits child completion without touching the parent agent. */
  private emitChildStopped(
    state: SessionState | null, child: PendingChild, spawnToolUseId: string | null,
    timestamp: Timestamp, events: AdapterEvent[],
  ): void {
    if (state?.stopped) {
      if (spawnToolUseId) this.pendingChildren.delete(spawnToolUseId);
      return;
    }
    if (state) state.stopped = true;
    if (spawnToolUseId) this.pendingChildren.delete(spawnToolUseId);
    const name = state?.name ?? child.name;
    const model = state?.model ?? child.model;
    this.push(events, 'agent.stopped', {
      status: 'completed',
      statusProvenance: REPORTED_PROVENANCE,
      name,
      ...(model ? { model } : {}),
    }, {
      eventId: `agent:${child.runtimeSessionId}:stopped`,
      sourceTimestamp: timestamp,
      projectId: state?.projectId ?? child.projectId,
      runtimeSessionId: child.runtimeSessionId,
      agentId: child.runtimeSessionId,
      parentAgentId: child.parentAgentId,
      correlationId: spawnToolUseId ? `${this.id}:${child.sourceSessionId}:${spawnToolUseId}` : undefined,
    }, this.eventContext(child.sourceSessionId));
  }

  /**
   * Reads the optional sibling `.meta.json` for a subagent transcript. Content is
   * hashed rather than keyed on mtime/size so a same-size rewrite is never missed.
   */
  private async readSubagentMeta(transcriptPath: string): Promise<ClaudeSubagentMeta | null> {
    const metaPath = transcriptPath.replace(/\.jsonl$/i, '.meta.json');
    if (metaPath === transcriptPath || !this.guard.isAllowed(metaPath)) return null;
    let info: Stats;
    try {
      info = await this.guard.statFile(metaPath);
    } catch (error) {
      if (isMissingFile(error)) {
        this.subagentMeta.delete(metaPath);
        return null;
      }
      throw error;
    }
    if (info.size > MAX_METADATA_BYTES) {
      this.invalidMetadata++;
      this.subagentMeta.set(metaPath, { hash: `size:${info.size}`, meta: null });
      return null;
    }
    const handle = await this.guard.openReadOnly(metaPath);
    let bytes: Buffer | null = null;
    try {
      const buffer = Buffer.alloc(info.size);
      let offset = 0;
      while (offset < info.size) {
        const result = await handle.read(buffer, offset, info.size - offset, offset);
        if (result.bytesRead <= 0) break;
        offset += result.bytesRead;
      }
      if (offset === info.size) bytes = buffer;
    } finally {
      await handle.close();
    }
    if (bytes === null) {
      this.invalidMetadata++;
      this.subagentMeta.set(metaPath, { hash: 'unreadable', meta: null });
      return null;
    }
    const hash = createHash('sha256').update(bytes).digest('hex');
    const cached = this.subagentMeta.get(metaPath);
    if (cached && cached.hash === hash) return cached.meta;
    let meta: ClaudeSubagentMeta | null = null;
    try {
      meta = parseClaudeSubagentMeta(JSON.parse(bytes.toString('utf8')) as unknown);
    } catch {
      this.invalidMetadata++;
    }
    this.subagentMeta.set(metaPath, { hash, meta });
    return meta;
  }

  /** Emits child completion from reported metadata without touching the parent agent. */
  private finishSubagents(events: AdapterEvent[]): void {
    for (const state of this.sessions.values()) {
      if (state.stopped || !state.parentAgentId || !state.subagentMeta?.finished) continue;
      if (!state.lastObservedAt) continue;
      this.emitChildStopped(state, {
        runtimeSessionId: state.runtimeSessionId,
        sourceSessionId: state.sourceSessionId,
        parentAgentId: state.parentAgentId,
        name: state.name,
        model: state.model,
        ...(state.projectId ? { projectId: state.projectId } : {}),
      }, state.spawnToolUseId, state.lastObservedAt, events);
    }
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
    tailers: number; sessions: number; outOfBoundaryLines: number; invalidLines: number; invalidMetadata: number;
    readFailures: number; sourceVersion: string | null;
  } {
    return {
      tailers: this.tailers.size,
      sessions: this.sessions.size,
      outOfBoundaryLines: this.outOfBoundaryLines,
      invalidLines: this.invalidLines,
      invalidMetadata: this.invalidMetadata,
      readFailures: this.readFailures,
      sourceVersion: this.sourceVersion,
    };
  }
}

export function createClaudeCodeAdapter(options: PassiveAdapterOptions = {}): ClaudeCodeAdapter {
  return new ClaudeCodeAdapter(options);
}
