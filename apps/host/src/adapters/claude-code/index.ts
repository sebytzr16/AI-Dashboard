import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { CAPABILITY_KEYS } from '@aidash/contracts';
import type {
  Adapter, AdapterBackfill, AdapterCapabilities, AdapterDetection, AdapterEvent, AdapterHealthPayload,
  AgentStatus, ConnectionOptions, ConversationPage, EventAdmission, EventPayloads, EventType, Id, RuntimeSession,
  Timestamp, UsagePayload,
} from '@aidash/contracts';
import {
  BoundedContentBuffer, BoundedIdSet, DERIVED_PROVENANCE, REPORTED_PROVENANCE, addUsage, contentFingerprint,
  makeEvent, projectIdFor, projectNameFor, type EventContext, type EventDetails, type UsageTotals,
} from '../shared/eventSupport.js';
import { IncrementalJsonlTailer, DEFAULT_READ_CHUNK_BYTES, identityOf, isSameIdentity, type JsonlPollResult } from '../shared/incrementalJsonl.js';
import { PathDeniedError, PathGuard } from '../shared/pathGuard.js';
import { createRootGuard, type PassiveAdapterOptions } from '../shared/passiveOptions.js';
import { PollScheduler } from '../shared/pollScheduler.js';
import {
  DiscoveryIndex, readDiscoverySnapshot, type DiscoveryScanFile, type DiscoveryObserved,
} from '../shared/DiscoveryIndex.js';
import { DiscoveryDirectory, DiscoveryScanner, statTranscript, type DiscoveryFileKind, type DiscoveryScan } from '../shared/DiscoveryScanner.js';
import {
  MAX_PLAN_ITEMS, SUPPORTED_CLAUDE_VERSIONS, parseClaudeLine, parseClaudeSubagentMeta, sessionIdFromPath, textFromBlocks,
  type ClaudeContentBlock, type ClaudeLine, type ClaudePlanItem, type ClaudePlanUpdate, type ClaudeSpawnInfo,
  type ClaudeSubagentMeta, type ClaudeTaskOp, type ClaudeTaskResult,
} from './parse.js';

const MAX_PROJECT_DIRS = 200;
const RECENT_PROJECT_DIRS = 32;
const DEFAULT_MAX_SCAN_FILES = 5000;
const DEFAULT_HYDRATION_BATCH = 32;
const PROJECT_CACHE_MS = 30_000;
const RECONCILE_ACTIVE_MS = 1000;
const RECONCILE_IDLE_MS = 5000;
const RECONCILE_MIN_MS = 250;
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
  /** Which mechanism produced the current plan: a full list or native task nodes. */
  planSource: 'list' | 'native' | null;
  /** Explicit-id plan nodes from native TaskCreate/TaskUpdate records. */
  taskNodes: Map<string, ClaudePlanItem & { completedAt?: Timestamp }>;
  transcript: { generation: number; timestamp: Timestamp | null };
  titleCursor?: { generation: number; lineNumber: number; timestamp: Timestamp };
}

interface ToolState {
  name: string;
  startedAt: number | null;
}

interface PathMeta {
  sessionId: string;
  model: string | null;
  status: AgentStatus | null;
  cwd: string | null;
  agents?: Map<string, ClaudeAgentMetadata>;
}

interface ClaudeAgentMetadata {
  sessionId: string;
  cwd: string | null;
  model: string | null;
  status: AgentStatus | null;
  timestamp: Timestamp | null;
}

interface ClaudeHydration extends PathMeta {
  agents: Map<string, ClaudeAgentMetadata>;
}

interface ClaudeStartupSession extends ClaudeAgentMetadata {
  filePath: string;
  agentKey: string;
  subagent: boolean;
  generation: number;
}

function fileStatus(agents: ReadonlyMap<string, ClaudeAgentMetadata>): AgentStatus | null {
  let status: AgentStatus | null = null;
  for (const agent of agents.values()) {
    if (agent.status === 'active') return 'active';
    status ??= agent.status;
  }
  return status;
}

function storeAgent(agents: Map<string, ClaudeAgentMetadata>, key: string, agent: ClaudeAgentMetadata): void {
  agents.delete(key);
  agents.set(key, agent);
  if (agents.size > 256) {
    const oldest = agents.keys().next().value;
    if (oldest !== undefined) agents.delete(oldest);
  }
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

/** Only these tools carry the task contract; tool-result shape alone is never enough. */
function isTaskToolName(name: string | null): boolean {
  return name === 'TaskCreate' || name === 'TaskUpdate' || name === 'TaskList';
}

function agentKeyFor(sessionId: string, path: ReturnType<typeof sessionIdFromPath>, line: ClaudeLine): string {
  if (path.subagent) return `${sessionId}:sub:${path.agentKey}`;
  return line.isSidechain ? `${sessionId}:side:${line.agentId ?? 'sidechain'}` : sessionId;
}

/** Lifecycle status reported by a Claude record, or null when it does not carry one. */
function statusFromClaudeLine(line: ClaudeLine): AgentStatus | null {
  if (line.type === 'user' || line.role === 'user') return 'active';
  if (line.type === 'assistant' || line.role === 'assistant') {
    return line.stopReason === null || line.stopReason === 'tool_use' ? 'active' : 'idle';
  }
  return null;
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
  private readonly hydrationBatch: number;
  private readonly maxPathMeta: number;
  private readonly guard: PathGuard;
  private readonly index: DiscoveryIndex;
  private scanner: DiscoveryScanner;
  private scanPending = false;
  private connectedAtMs = 0;
  private readonly watchedDirectories = new Set<string>();
  private readonly tailers = new Map<string, { tailer: IncrementalJsonlTailer; generation: number }>();
  private transcriptGeneration = 0;
  private readonly sessions = new Map<Id, SessionState>();
  private readonly projectNames = new Map<Id, string>();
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
  private readonly pathMeta = new Map<string, PathMeta>();
  private readonly projectStats = new Map<string, number>();
  private lastProjectRefreshAt = 0;
  private projectRootMtime: number | null = null;
  private projectDirectory: DiscoveryDirectory | null = null;
  private readonly refreshingProjects = new Map<string, number>();
  private readonly unseededPaths = new Set<string>();
  private pendingStartup: ClaudeStartupSession[] = [];
  private readonly startupFiles = new Map<string, DiscoveryScanFile>();
  private hydrationQueue: string[] = [];
  private scheduler: PollScheduler | null = null;
  private stopSubscription: (() => void) | null = null;
  private collection: Promise<unknown> = Promise.resolve();
  private generation = 0;
  private connection: ConnectionOptions | null = null;
  private health: AdapterHealthPayload = { status: 'disconnected', lastEventAt: null };
  private sourceVersion: string | null = null;
  private boundaryMs = Number.NaN;
  private lastFullScanAt = 0;
  private startupRead = false;
  private outOfBoundaryLines = 0;
  private invalidLines = 0;
  private invalidMetadata = 0;
  private readFailures = 0;

  constructor(options: PassiveAdapterOptions = {}) {
    // CLAUDE_CONFIG_DIR points at the .claude directory itself; an explicit test home wins.
    const configDir = options.homeDir !== undefined ? join(options.homeDir, '.claude')
      : process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude');
    this.rootDir = resolve(configDir, 'projects');
    this.discoveryIntervalMs = Math.max(0, options.discoveryIntervalMs ?? 5000);
    this.chunkBytes = Math.max(1, options.chunkBytes ?? DEFAULT_READ_CHUNK_BYTES);
    this.maxTailers = Math.max(1, options.maxTailers ?? 64);
    this.hydrationBatch = Math.max(1, options.hydrationBatch ?? DEFAULT_HYDRATION_BATCH);
    this.maxPathMeta = Math.max(1, options.maxCheckpoints ?? 5000) + this.maxTailers;
    this.index = new DiscoveryIndex({
      maxHot: this.maxTailers,
      maxFiles: options.maxScanFiles ?? DEFAULT_MAX_SCAN_FILES,
      watchBoundary: resolve(configDir),
      ...(options.hotWindowMs !== undefined ? { hotWindowMs: options.hotWindowMs } : {}),
      ...(options.maxCheckpoints !== undefined ? { maxCheckpoints: options.maxCheckpoints } : {}),
      onDue: () => this.scheduler?.wake(),
    });
    this.guard = createRootGuard(this.rootDir, options);
    this.scanner = new DiscoveryScanner(this.guard);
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
    this.resetConnection();
    this.connection = options;
    this.connectedAtMs = Date.now();
    this.startupRead = true;
    const generation = this.generation;
    this.boundaryMs = Date.parse(options.boundary.startedAt);
    this.health = { status: 'connecting', lastEventAt: null };
    const startup = this.seedStartup();
    this.collection = startup;
    try {
      await startup;
    } catch (error) {
      // A failed seed must not leave the adapter stuck as already connected.
      if (this.generation === generation) this.resetConnection();
      throw error;
    }
    if (!this.isCurrent(generation)) {
      if (this.generation === generation) this.resetConnection();
      return;
    }
    this.lastFullScanAt = this.index.isEmpty() ? 0 : Date.now();
    const found = this.tailers.size;
    this.health = found > 0 || !this.index.isEmpty()
      ? { status: 'healthy', lastEventAt: null }
      : { status: 'degraded', lastEventAt: null, reason: 'No readable Claude Code session logs found' };
  }

  async disconnect(): Promise<void> {
    this.resetConnection();
  }

  private isCurrent(generation: number): boolean {
    return this.generation === generation && this.connection !== null && !this.connection.signal.aborted;
  }

  private resetConnection(): void {
    this.generation++;
    this.stopSubscription?.();
    this.collection = Promise.resolve();
    this.connection = null;
    this.index.clear();
    this.scanner.reset();
    this.scanner = new DiscoveryScanner(this.guard);
    this.scanPending = false;
    this.watchedDirectories.clear();
    this.lastFullScanAt = 0;
    this.startupRead = false;
    this.pendingStartup = [];
    this.hydrationQueue = [];
    this.startupFiles.clear();
    this.unseededPaths.clear();
    this.pathMeta.clear();
    this.projectStats.clear();
    this.refreshingProjects.clear();
    void this.projectDirectory?.close();
    this.projectDirectory = null;
    this.lastProjectRefreshAt = 0;
    this.projectRootMtime = null;
    this.tailers.clear();
    this.sessions.clear();
    this.projectNames.clear();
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
    // Newest first so the cap hides the oldest sessions, not the active ones.
    const states = [...this.sessions.values()].sort((left, right) => {
      const leftMs = left.lastObservedAt ? Date.parse(left.lastObservedAt) : Number.NaN;
      const rightMs = right.lastObservedAt ? Date.parse(right.lastObservedAt) : Number.NaN;
      return (Number.isFinite(rightMs) ? rightMs : 0) - (Number.isFinite(leftMs) ? leftMs : 0);
    });
    for (const state of states) {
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

  async subscribe(onEvent: (event: AdapterEvent, admission?: EventAdmission) => void): Promise<() => void> {
    const connection = this.connection;
    if (!connection || connection.signal.aborted) throw new Error('Claude Code adapter is not connected');
    if (this.stopSubscription) throw new Error('Adapter already has a subscription');
    const generation = this.generation;
    const scheduler = new PollScheduler();
    this.scheduler = scheduler;
    const stop = scheduler.start(async () => {
      const events = await this.collect();
      // The first poll re-reads session files at startup; admit it as backfill so a
      // burst waits for queue space instead of tripping the live-overload guard.
      const admission = this.startupRead ? { backfill: true } : undefined;
      this.startupRead = false;
      for (const event of events) {
        if (!this.isCurrent(generation) || this.scheduler !== scheduler) break;
        try {
          onEvent(event, admission);
        } catch {
          // A consumer failure must never break tailing or the coding tool.
        }
      }
      return events.length > 0 ? 'changed' : 'unchanged';
    }, connection.signal, () => this.lastFullScanAt + this.reconcileInterval() - Date.now());
    const unsubscribe = (): void => {
      stop();
      if (this.scheduler === scheduler) {
        this.scheduler = null;
        this.stopSubscription = null;
      }
    };
    this.stopSubscription = unsubscribe;
    return unsubscribe;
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
  collect(): Promise<readonly AdapterEvent[]> {
    const generation = this.generation;
    const next = this.collection.then(() => this.isCurrent(generation) ? this.collectCurrent(generation) : []);
    this.collection = next.catch(() => undefined);
    return next;
  }

  private async collectCurrent(generation: number): Promise<readonly AdapterEvent[]> {
    const events: AdapterEvent[] = [];

    try {
      await this.discover(generation, events);
      if (!this.isCurrent(generation)) return [];
      // Parent transcripts first so a spawn call and its tool_result are visible
      // before the child records in `subagents/` are linked to it.
      const transcripts = [...this.tailers].sort(([left], [right]) =>
        Number(sessionIdFromPath(left).subagent) - Number(sessionIdFromPath(right).subagent));
      for (const [filePath, transcript] of transcripts) {
        if (!this.isCurrent(generation)) return [];
        const pathInfo = sessionIdFromPath(filePath);
        let subagentMeta: ClaudeSubagentMeta | null = null;
        if (pathInfo.subagent) {
          try {
            subagentMeta = await this.readSubagentMeta(filePath);
            if (subagentMeta) this.applySubagentMetaForPath(pathInfo, subagentMeta, events);
          } catch (error) {
            if (!this.isCurrent(generation)) return [];
            this.noteReadFailure(error, events);
          }
        }
        let result: JsonlPollResult;
        try {
          result = await transcript.tailer.poll();
        } catch (error) {
          if (!this.isCurrent(generation)) return [];
          if (isMissingFile(error)) {
            this.forgetPath(filePath);
            this.subagentMeta.delete(filePath.replace(/\.jsonl$/i, '.meta.json'));
            continue;
          }
          this.noteReadFailure(error, events);
          continue;
        }
        if (!this.isCurrent(generation)) return [];
        if (result.rotated || result.truncated) {
          this.resetPathMetadata(filePath, transcript.generation);
          transcript.generation = ++this.transcriptGeneration;
        }
        for (const record of result.records) {
          if (!this.isCurrent(generation)) return [];
          const line = parseClaudeLine(record.value);
          if (!line) {
            this.invalidLines++;
            continue;
          }
          this.handleLine(filePath, transcript.generation, record.lineNumber, line, subagentMeta, events);
        }
        this.rememberPath(filePath, transcript.tailer);
        if (!result.atEnd) this.index.requestWake();
        this.index.settlePromotion(filePath, transcript.tailer.position);
      }
      this.prunePathMeta();
      if (this.isCurrent(generation)) this.finishSubagents(events);
    } catch (error) {
      if (!this.isCurrent(generation)) return [];
      this.noteReadFailure(error, events);
    }

    if (events.some((event) => event.type !== 'adapter.health')) {
      this.health = { status: 'healthy', lastEventAt: events.at(-1)?.sourceTimestamp ?? new Date().toISOString() };
    }
    return events;
  }

  private async discover(generation: number, events: AdapterEvent[]): Promise<void> {
    let forceScan = this.index.consumeRepairRequest();
    let transcriptChanged = false;
    const dirty = this.index.takeDirty().filter((path) => this.guard.isAllowed(path)
      && (!/\.(jsonl|zst)$/i.test(path) || this.fileKind(path) !== null));
    for (let offset = 0; offset < dirty.length; offset += 16) {
      const paths = dirty.slice(offset, offset + 16);
      const results = await Promise.allSettled(paths.map((path) => lstat(path)));
      if (!this.isCurrent(generation)) return;
      for (const [index, result] of results.entries()) {
        const path = paths[index]!;
        if (result.status === 'fulfilled') {
          const info = result.value;
          if (info.isSymbolicLink()) continue;
          if (info.isDirectory()) forceScan = true;
          if (!info.isFile()) continue;
          const kind = this.fileKind(path);

          if (kind === 'transcript') {
            transcriptChanged = true;
            this.noteObservation(this.index.observeOne({
              path, size: info.size, mtimeMs: info.mtimeMs, identity: identityOf(info),
            }));
          }
        } else if (isMissingFile(result.reason)) {
          this.forgetPath(path);
        } else {
          this.noteReadFailure(result.reason, events);
        }
      }
    }

    const now = Date.now();
    const due = now - this.lastFullScanAt >= this.reconcileInterval();
    const reconcile = due || forceScan;
    if (reconcile) this.lastFullScanAt = now;
    if (reconcile || (!transcriptChanged && (this.scanPending || this.projectDirectory))) {
      const scan = await this.scanFiles(RECENT_PROJECT_DIRS, generation, forceScan);
      if (!this.isCurrent(generation)) return;
      this.commitScan(scan, false);
      const absent = [...scan.completed].flatMap(([directory, present]) => this.index.absentFrom(directory, present));
      await this.repairColdPaths(generation, absent.slice(0, 128));
      if (!this.isCurrent(generation)) return;
      await this.watchRoot(generation);
      if (!this.isCurrent(generation)) return;
      this.index.watchDirectories(this.watchedDirectories);
    }
    if (transcriptChanged && !reconcile && this.scanPending) this.index.requestWake();
    if (reconcile) {
      await this.repairColdPaths(generation);
      if (!this.isCurrent(generation)) return;
    }
    if (!transcriptChanged || this.tailers.size === 0) {
      await this.hydrateBatch(events);
      if (!this.isCurrent(generation)) return;
    } else {
      // A busy host keeps transcriptChanged true; still hydrate a small bounded batch
      // so quiet live sessions queued past the startup slice are admitted.
      await this.hydrateBatch(events, Math.min(this.hydrationBatch, 16));
      if (!this.isCurrent(generation)) return;
    }
    await this.applySelection(events);
    if (!this.isCurrent(generation)) return;
    this.emitStartup(events);
    if (this.tailers.size === 0 && this.index.isEmpty()) {
      const reason = 'No readable Claude Code session logs found';
      if (this.health.reason !== reason) this.pushHealth(events, 'degraded', reason);
      this.health = { status: 'degraded', lastEventAt: this.health.lastEventAt, reason };
    }
  }

  private async watchRoot(generation: number): Promise<void> {
    try {
      const info = await this.guard.statPath(this.rootDir);
      if (!this.isCurrent(generation) || !info.isDirectory()) return;
    } catch (error) {
      if (!this.isCurrent(generation) || !isMissingFile(error)) return;
    }
    this.index.startWatching(this.rootDir);
  }

  private forgetPath(path: string): void {
    const meta = this.pathMeta.get(path);
    const agentKeys = new Set<string>([
      ...(meta?.agents ? meta.agents.keys() : []),
      ...this.pendingStartup.filter((session) => session.filePath === path).map((session) => session.agentKey),
    ]);
    // Drops sessions created from this file (and its path metadata) first.
    this.resetPathMetadata(path);
    if (this.connection) {
      for (const key of agentKeys) {
        const runtimeSessionId = `${this.id}:${this.connection.connectionId}:${key}`;
        this.sessions.delete(runtimeSessionId);
        this.usageTotals.delete(runtimeSessionId);
        const buffer = this.contentByAgent.get(runtimeSessionId);
        buffer?.purge();
        this.contentByAgent.delete(runtimeSessionId);
      }
    }
    this.index.forget(path);
    this.pathMeta.delete(path);
    this.startupFiles.delete(path);
    this.unseededPaths.delete(path);
    this.pendingStartup = this.pendingStartup.filter((session) => session.filePath !== path);
    this.tailers.delete(path);
  }

  private async repairColdPaths(generation: number, paths = this.index.repairPaths()): Promise<void> {
    for (let offset = 0; offset < paths.length; offset += 16) {
      const batch = paths.slice(offset, offset + 16);
      const stats = await Promise.allSettled(batch.map(statTranscript));
      if (!this.isCurrent(generation)) return;
      for (const [index, stat] of stats.entries()) {
        const path = batch[index]!;
        if (stat.status === 'fulfilled' && stat.value) {
          this.noteObservation(this.index.observeOne(stat.value));
        } else if (stat.status === 'fulfilled' || isMissingFile(stat.reason)) {
          this.forgetPath(path);
        }
      }
    }
  }

  private commitScan(scan: DiscoveryScan, startup: boolean): void {
    for (const observation of this.index.observe(scan.files, startup)) {
      if (startup) this.queueHydration(observation);
      else this.noteObservation(observation);
    }

    if (!this.scanPending) this.watchedDirectories.clear();
    for (const path of scan.directories) {
      if (this.watchedDirectories.size < 64) this.watchedDirectories.add(path);
    }
    this.scanPending = scan.pending;
    if (scan.pending) this.index.requestWake();
  }

  private queueHydration(file: DiscoveryScanFile): void {
    if (this.startupFiles.has(file.path) || this.startupFiles.size >= DEFAULT_MAX_SCAN_FILES) return;
    this.startupFiles.set(file.path, file);
    this.hydrationQueue.push(file.path);
  }

  private noteObservation(file: DiscoveryObserved): void {
    if (file.isNew) {
      const birthtime = file.identity?.birthtimeMs;
      if (birthtime && birthtime >= this.connectedAtMs) {
        this.unseededPaths.add(file.path);
        // Born after connect, so this is new data: admit it even when a copied
        // file kept an older mtime that falls outside the hot window.
        this.index.requestPromotion(file.path, file.size);
      } else this.queueHydration(file);
    }
    if (file.changed) this.index.requestPromotion(file.path, file.size);
  }

  private reconcileInterval(): number {
    const base = this.tailers.size > 0 ? RECONCILE_ACTIVE_MS : RECONCILE_IDLE_MS;
    const configured = this.discoveryIntervalMs > 0 ? this.discoveryIntervalMs : RECONCILE_MIN_MS;
    return Math.max(RECONCILE_MIN_MS, Math.min(base, configured));
  }

  private hydrate(filePath: string, tail: readonly unknown[]): ClaudeHydration {
    const path = sessionIdFromPath(filePath);
    const agents = new Map<string, ClaudeAgentMetadata>();
    const fallback = path.parentSessionId ?? path.sessionId;
    const result: ClaudeHydration = { sessionId: fallback, cwd: null, model: null, status: null, agents };
    const lines = tail.map(parseClaudeLine);
    result.sessionId = path.parentSessionId ?? lines.find((line) => line?.sessionId && !line.isSidechain)?.sessionId ?? fallback;
    for (const line of lines) {
      if (!line || line.customTitle) continue;
      const sessionId = path.parentSessionId ?? line.sessionId ?? result.sessionId;
      const key = agentKeyFor(sessionId, path, line);
      const previous = agents.get(key);
      storeAgent(agents, key, {
        sessionId,
        cwd: line.cwd ?? previous?.cwd ?? null,
        model: line.model ?? previous?.model ?? null,
        status: statusFromClaudeLine(line) ?? previous?.status ?? null,
        timestamp: line.timestamp ?? previous?.timestamp ?? null,
      });
    }
    const primary = agents.get(path.subagent ? `${result.sessionId}:sub:${path.agentKey}` : result.sessionId);
    result.cwd = primary?.cwd ?? null;
    result.model = primary?.model ?? null;
    result.status = fileStatus(agents);
    return result;
  }

  private queueStartup(path: string, info: ClaudeHydration, generation: number): void {
    const { subagent } = sessionIdFromPath(path);
    for (const [agentKey, agent] of info.agents) {
      if (agent.status === 'active') {
        this.pendingStartup.push({ ...agent, filePath: path, agentKey, subagent, generation });
      }
    }
  }

  /** Hydrates older startup snapshots in bounded batches. */
  private async hydrateBatch(events?: AdapterEvent[], allowance = this.hydrationBatch): Promise<void> {
    const generation = this.generation;
    const paths = this.hydrationQueue.splice(0, allowance);
    for (let offset = 0; offset < paths.length; offset += 12) {
      const batch = paths.slice(offset, offset + 12);
      const results = await Promise.allSettled(batch.map((path) => this.loadHydration(path, generation)));
      if (!this.isCurrent(generation)) return;
      for (const [index, result] of results.entries()) {
        const path = batch[index]!;
        this.startupFiles.delete(path);
        if (result.status === 'fulfilled') {
          if (result.value) this.commitHydration(result.value);
        } else if (!isMissingFile(result.reason)) {
          this.noteReadFailure(result.reason, events);
        }
      }
    }
    if (this.hydrationQueue.length > 0) this.index.requestWake();
  }

  private async loadHydration(
    path: string, generation: number,
  ): Promise<{ file: DiscoveryScanFile; offset: number; info: ClaudeHydration } | null> {
    const file = this.startupFiles.get(path);
    if (!file) return null;
    const current = (): boolean => this.isCurrent(generation);
    const snapshot = await readDiscoverySnapshot(this.guard, file, current);
    if (!current() || !snapshot) return null;
    return { file, offset: snapshot.offset, info: this.hydrate(path, snapshot.tail) };
  }

  private commitHydration({ file, offset, info }: { file: DiscoveryScanFile; offset: number; info: ClaudeHydration }): void {
    const { path } = file;
    const meta: PathMeta = info;
    if (!this.index.has(path) && meta.status !== 'active') return;
    this.pathMeta.set(path, meta);
    this.index.saveCheckpoint(path, {
      offset, size: file.size, mtimeMs: file.mtimeMs, sessionId: meta.sessionId,
      model: meta.model, status: meta.status, cwd: meta.cwd,
      ...(file.identity ? { identity: file.identity } : {}),
    });
    if (!this.index.has(path)) this.index.observeOne(file);
    if (info.status === 'active') this.queueStartup(path, info, ++this.transcriptGeneration);
  }

  private async seedStartup(): Promise<void> {
    const generation = this.generation;
    await this.watchRoot(generation);
    if (!this.isCurrent(generation)) return;
    const scan = await this.scanFiles(MAX_PROJECT_DIRS, generation, true, true);
    if (!this.isCurrent(generation)) return;
    scan.files.sort((left, right) => right.mtimeMs - left.mtimeMs);
    this.commitScan(scan, true);
    this.index.watchDirectories(this.watchedDirectories);
    await this.hydrateBatch(undefined, Math.max(this.maxTailers, 32));
    if (!this.isCurrent(generation)) return;
    await this.applySelection();
  }

  private storeSession(state: SessionState): void {
    // Delete-then-set so re-storing refreshes recency, like storeAgent.
    this.sessions.delete(state.runtimeSessionId);
    if (this.sessions.size >= 256) {
      const oldest = this.sessions.keys().next().value;
      if (oldest !== undefined) this.sessions.delete(oldest);
    }
    this.sessions.set(state.runtimeSessionId, state);
  }

  private emitStartup(events: AdapterEvent[]): void {
    if (this.pendingStartup.length === 0) return;
    const pending = this.pendingStartup;
    this.pendingStartup = [];
    const connection = this.connection;
    if (!connection) return;
    for (const item of pending) {
      if (item.status !== 'active') continue;
      const { agentKey } = item;
      const inferred = !item.subagent && agentKey !== item.sessionId;
      const runtimeSessionId = `${this.id}:${connection.connectionId}:${agentKey}`;
      if (this.sessions.has(runtimeSessionId)) continue;
      const parentAgentId = item.subagent || inferred ? `${this.id}:${connection.connectionId}:${item.sessionId}` : null;
      const projectId = projectIdFor(item.cwd);
      this.rememberProject(projectId, item.cwd);
      const baseName = item.subagent ? 'Claude Code subagent' : inferred ? 'Claude Code sidechain' : 'Claude Code';
      const state: SessionState = {
        runtimeSessionId,
        sourceSessionId: item.sessionId,
        agentId: runtimeSessionId,
        parentAgentId,
        spawnToolUseId: null,
        subagentMeta: null,
        stopped: false,
        ...(projectId ? { projectId } : {}),
        name: connection.captureContent ? baseName : `${baseName} ${agentKey.slice(-12)}`,
        model: item.model,
        announcedModel: item.model,
        startedAt: null,
        lastObservedAt: item.timestamp,
        inferred,
        taskTitle: null,
        taskSuffix: '',
        taskStatus: null,
        plan: [],
        planTruncated: false,
        planSource: null,
        taskNodes: new Map(),
        transcript: { generation: item.generation, timestamp: item.timestamp },
      };
      this.storeSession(state);
      this.push(events, 'agent.started', {
        status: 'active',
        statusProvenance: inferred ? DERIVED_PROVENANCE : REPORTED_PROVENANCE,
        name: state.name,
        ...(item.model ? { model: item.model } : {}),
      }, {
        eventId: `agent:${runtimeSessionId}:started`,
        ...(item.timestamp ? { sourceTimestamp: item.timestamp } : {}),
        projectId: state.projectId,
        runtimeSessionId,
        agentId: runtimeSessionId,
        parentAgentId: parentAgentId ?? undefined,
      }, this.eventContext(item.sessionId));
    }
  }

  private async applySelection(events?: AdapterEvent[]): Promise<void> {
    const generation = this.generation;
    const statusOf = (path: string): AgentStatus | null => this.pathMeta.get(path)?.status ?? null;
    const selection = this.index.selectHot({
      openPaths: this.tailers.keys(),
      isActive: (path) => {
        const status = statusOf(path);
        return status === 'active' || status === 'awaiting_tool' || status === 'awaiting_other_agent'
          || (status === null && this.index.isActive(path));
      },
      isTerminal: (path) => {
        const status = statusOf(path);
        return status === 'completed' || status === 'idle' || status === 'failed' || status === 'disconnected';
      },
    });
    for (const path of selection.evict) {
      const transcript = this.tailers.get(path);
      if (!transcript) continue;
      this.rememberPath(path, transcript.tailer);
      transcript.tailer.reset();
      this.tailers.delete(path);
    }
    for (const path of selection.admit) {
      if (this.tailers.has(path)) continue;
      const tailer = new IncrementalJsonlTailer(path, this.guard, this.chunkBytes);
      try {
        if (!this.index.checkpoint(path) && !this.unseededPaths.has(path) && !this.startupFiles.has(path)) {
          const entry = this.index.entry(path);
          if (entry) this.startupFiles.set(path, entry);
        }
        if (this.startupFiles.has(path)) {
          const hydrated = await this.loadHydration(path, generation);
          if (!this.isCurrent(generation)) return;
          this.startupFiles.delete(path);
          if (hydrated) this.commitHydration(hydrated);
        }
        const checkpoint = this.index.checkpoint(path);
        if (checkpoint) {
          const resumed = await tailer.seedAt(checkpoint.offset, checkpoint.identity ?? null, checkpoint.size);
          if (!this.isCurrent(generation)) return;
          if (resumed) {
            const agents = this.pathMeta.get(path)?.agents;
            this.pathMeta.set(path, {
              ...(agents ? { agents } : {}),
              sessionId: checkpoint.sessionId ?? sessionIdFromPath(path).sessionId,
              model: checkpoint.model,
              status: checkpoint.status as AgentStatus | null,
              cwd: checkpoint.cwd ?? null,
            });
          } else {
            this.resetPathMetadata(path);
            this.pathMeta.set(path, {
              sessionId: sessionIdFromPath(path).sessionId,
              model: null,
              status: null,
              cwd: null,
            });
          }
        } else if (this.unseededPaths.has(path)) {
          await tailer.seed(false);
          if (!this.isCurrent(generation)) return;
          this.pathMeta.set(path, {
            sessionId: sessionIdFromPath(path).sessionId,
            model: null,
            status: null,
            cwd: null,
          });
        } else {
          continue;
        }
      } catch (error) {
        if (!this.isCurrent(generation)) return;
        if (!isMissingFile(error)) this.noteReadFailure(error, events);
        continue;
      }
      if (!this.isCurrent(generation)) return;
      this.unseededPaths.delete(path);
      this.tailers.set(path, { tailer, generation: ++this.transcriptGeneration });
      this.index.settlePromotion(path, tailer.position);
    }
    this.index.applyHot(new Set(this.tailers.keys()));
    this.prunePathMeta();
  }

  private resetPathMetadata(path: string, generation?: number): void {
    const meta = this.pathMeta.get(path);
    const connection = this.connection;
    if (generation !== undefined) {
      for (const [id, session] of this.sessions) {
        if (session.transcript.generation === generation) this.sessions.delete(id);
      }
    } else if (connection && meta?.agents) {
      for (const key of meta.agents.keys()) this.sessions.delete(`${this.id}:${connection.connectionId}:${key}`);
    }
    this.pathMeta.delete(path);
    this.pendingStartup = this.pendingStartup.filter((session) => session.filePath !== path);
    this.index.invalidateCheckpoint(path);
    this.index.clearPromotion(path);
  }

  private rememberPath(filePath: string, tailer: IncrementalJsonlTailer): void {
    const identity = tailer.fileIdentity;
    const meta = this.pathMeta.get(filePath);
    const entry = this.index.entry(filePath);
    this.index.saveCheckpoint(filePath, {
      offset: tailer.checkpointPosition,
      size: tailer.observedSize,
      ...(entry ? { mtimeMs: entry.mtimeMs } : {}),
      sessionId: meta?.sessionId ?? null,
      model: meta?.model ?? null,
      status: meta?.status ?? null,
      cwd: meta?.cwd ?? null,
      ...(identity ? { identity } : {}),
    });
  }

  /** Drops auxiliary metadata once its inventory entry or checkpoint is gone. */
  private prunePathMeta(): void {
    for (const path of this.unseededPaths) {
      if (!this.index.has(path)) this.unseededPaths.delete(path);
    }
    for (const path of this.pathMeta.keys()) {
      if (this.tailers.has(path) || this.index.has(path) || this.index.checkpoint(path)) continue;
      this.pathMeta.delete(path);
    }
    for (const path of this.pathMeta.keys()) {
      if (this.pathMeta.size <= this.maxPathMeta) break;
      if (!this.tailers.has(path) && !this.index.isActive(path)) this.pathMeta.delete(path);
    }
  }

  /** Paths currently being tailed. Read-only, used by tests and diagnostics. */
  hotPaths(): readonly string[] {
    return [...this.tailers.keys()];
  }


  private fileKind(path: string): DiscoveryFileKind {
    const parts = relative(this.rootDir, path).split(/[\\/]/);
    if (parts[0] === '..' || !parts.at(-1)?.toLowerCase().endsWith('.jsonl')) return null;
    if (parts.length === 2) return 'transcript';
    return parts.length === 4 && UUID_PATTERN.test(parts[1] ?? '') && parts[2] === 'subagents' ? 'transcript' : null;
  }

  private subagentsDirectory(path: string): string | null {
    const parts = relative(this.rootDir, path).split(/[\\/]/);
    return parts.length === 2 && UUID_PATTERN.test(parts[1] ?? '') ? join(path, 'subagents') : null;
  }

  private async scanFiles(maxProjects: number, generation: number, refresh: boolean, startup = false): Promise<DiscoveryScan> {
    const current = (): boolean => this.isCurrent(generation);
    const projects = this.scanPending ? [] : await this.recentProjects(maxProjects, refresh, current);
    const scan = await this.scanner.scan(projects, (path) => this.fileKind(path),
      (path) => this.subagentsDirectory(path), current, startup);
    if (current() && this.projectDirectory) this.index.requestWake();
    return scan;
  }

  private async recentProjects(maxProjects: number, refresh: boolean, current: () => boolean): Promise<string[]> {
    if (!current()) return [];
    try {
      const root = await this.guard.statPath(this.rootDir);
      if (!current()) return [];
      refresh ||= this.projectRootMtime !== root.mtimeMs;
      this.projectRootMtime = root.mtimeMs;
    } catch {
      if (current()) this.projectRootMtime = null;
      return [];
    }
    if (refresh || Date.now() - this.lastProjectRefreshAt >= PROJECT_CACHE_MS) {
      this.projectDirectory ??= new DiscoveryDirectory(this.rootDir, this.guard);
    }
    const cursor = this.projectDirectory;
    if (cursor) {
      try {
        const { entries, complete } = await cursor.read(256, current);
        if (!current()) return [];
        const directories = entries.filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
          .map((entry) => join(this.rootDir, entry.name)).filter((path) => this.guard.isAllowed(path));
        for (let offset = 0; offset < directories.length; offset += 16) {
          const paths = directories.slice(offset, offset + 16);
          const stats = await Promise.allSettled(paths.map((path) => lstat(path)));
          if (!current()) return [];
          for (const [index, stat] of stats.entries()) {
            if (stat.status === 'fulfilled' && stat.value.isDirectory() && !stat.value.isSymbolicLink()) {
              this.refreshingProjects.set(paths[index]!, stat.value.mtimeMs);
            }
          }
        }
        const ranked = [...this.refreshingProjects].sort((left, right) => right[1] - left[1]).slice(0, MAX_PROJECT_DIRS);
        this.refreshingProjects.clear();
        for (const [path, mtime] of ranked) this.refreshingProjects.set(path, mtime);
        if (complete) {
          await cursor.close();
          if (!current()) return [];
          this.projectDirectory = null;
          this.projectStats.clear();
          for (const [path, mtime] of ranked) this.projectStats.set(path, mtime);
          this.refreshingProjects.clear();
          this.lastProjectRefreshAt = Date.now();
        }
      } catch {
        await cursor.close();
        if (!current()) return [];
        this.projectDirectory = null;
        this.refreshingProjects.clear();
      }
    }
    const ranked = new Map([...this.projectStats, ...this.refreshingProjects]);
    return [...ranked].sort((left, right) => right[1] - left[1]).slice(0, maxProjects).map(([path]) => path);
  }

  private handleLine(
    filePath: string, generation: number, lineNumber: number, line: ClaudeLine,
    subagentMeta: ClaudeSubagentMeta | null, events: AdapterEvent[],
  ): void {
    const connection = this.connection;
    if (!connection) return;
    if (line.version) this.sourceVersion = line.version;
    const pathInfo = sessionIdFromPath(filePath);
    const previousMeta = this.pathMeta.get(filePath);
    const sessionId = pathInfo.parentSessionId ?? line.sessionId ?? previousMeta?.sessionId ?? pathInfo.sessionId;
    const agentKey = agentKeyFor(sessionId, pathInfo, line);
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

    const agents = previousMeta?.agents ?? new Map<string, ClaudeAgentMetadata>();
    const previousAgent = agents.get(agentKey);
    const state = this.ensureSession(sessionId, pathInfo, line, subagentMeta, timestamp, generation, events, previousAgent);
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

    const agent = {
      sessionId,
      model: state.model,
      status: statusFromClaudeLine(line) ?? previousAgent?.status ?? null,
      cwd: line.cwd ?? previousAgent?.cwd ?? null,
      timestamp,
    };
    storeAgent(agents, agentKey, agent);
    const primary = pathInfo.subagent || !line.isSidechain ? agent : previousMeta;
    this.pathMeta.set(filePath, {
      sessionId: primary?.sessionId ?? pathInfo.sessionId,
      model: primary?.model ?? null,
      status: fileStatus(agents),
      cwd: primary?.cwd ?? null,
      agents,
    });
  }

  private ensureSession(
    sessionId: string,
    pathInfo: ReturnType<typeof sessionIdFromPath>,
    line: ClaudeLine,
    subagentMeta: ClaudeSubagentMeta | null,
    timestamp: Timestamp,
    generation: number,
    events: AdapterEvent[],
    meta?: ClaudeAgentMetadata,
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
    if (state) {
      // Refresh recency so the eviction cap drops idle sessions before active ones.
      this.sessions.delete(runtimeSessionId);
      this.sessions.set(runtimeSessionId, state);
    }
    if (!state) {
      const projectId = projectIdFor(line.cwd ?? meta?.cwd ?? null);
      this.rememberProject(projectId, line.cwd ?? meta?.cwd ?? null);
      const initialModel = line.model ?? meta?.model ?? null;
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
        model: initialModel,
        announcedModel: line.model === null ? initialModel : null,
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
      this.storeSession(state);
      this.push(events, 'agent.started', {
        status: 'active',
        statusProvenance: inferred ? DERIVED_PROVENANCE : REPORTED_PROVENANCE,
        name: state.name,
        ...(initialModel ? { model: initialModel } : {}),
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
    if (state.transcript.generation !== generation || !state.transcript.timestamp || timestamp > state.transcript.timestamp) {
      state.transcript = { generation, timestamp };
    }
    if (state.startedAt === null || Date.parse(timestamp) < Date.parse(state.startedAt)) state.startedAt = timestamp;
    if (!state.model && meta?.model) state.model = meta.model;
    if (line.model && line.model !== state.model) state.model = line.model;
    if (!state.projectId) {
      const projectId = projectIdFor(line.cwd ?? meta?.cwd ?? null);
      this.rememberProject(projectId, line.cwd ?? meta?.cwd ?? null);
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
    let taskToolName: string | null = null;
    for (const block of line.blocks) {
      if (block.type === 'tool_result' && block.toolUseId) {
        const toolName = this.toolState.get(`${state.runtimeSessionId}:${block.toolUseId}`)?.name ?? null;
        if (isTaskToolName(toolName)) taskToolName = toolName;
        this.recordToolResult(state, sessionId, block.toolUseId, block.isError, timestamp, events);
        this.completeSpawningTool(block.toolUseId, timestamp, events);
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
    const projectName = details.projectName ?? (details.projectId ? this.projectNames.get(details.projectId) : undefined);
    events.push(makeEvent(context, type, payload, projectName === undefined ? details : { ...details, projectName }));
    return true;
  }

  private rememberProject(projectId: Id | undefined, cwd: string | null): void {
    const projectName = projectNameFor(cwd);
    if (projectId && projectName) this.projectNames.set(projectId, projectName);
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
    filesSeen: number; hot: number; cold: number; evicted: number; skipped: number;
    skippedReasons: Record<string, number>; newestIgnoredAgeMs: number | null;
  } {
    const discovery = this.index.diagnostics();
    return {
      tailers: this.tailers.size,
      sessions: this.sessions.size,
      outOfBoundaryLines: this.outOfBoundaryLines,
      invalidLines: this.invalidLines,
      invalidMetadata: this.invalidMetadata,
      readFailures: this.readFailures,
      sourceVersion: this.sourceVersion,
      filesSeen: discovery.filesSeen,
      hot: discovery.hot,
      cold: discovery.cold,
      evicted: discovery.evicted,
      skipped: discovery.skipped,
      skippedReasons: discovery.skippedReasons,
      newestIgnoredAgeMs: discovery.newestIgnoredAgeMs,
    };
  }
}

export function createClaudeCodeAdapter(options: PassiveAdapterOptions = {}): ClaudeCodeAdapter {
  return new ClaudeCodeAdapter(options);
}
