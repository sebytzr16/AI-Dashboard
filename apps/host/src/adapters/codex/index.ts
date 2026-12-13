import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import { CAPABILITY_KEYS } from '@aidash/contracts';
import type {
  Adapter, AdapterBackfill, AdapterCapabilities, AdapterDetection, AdapterEvent, AdapterHealthPayload,
  AgentStatus, ConnectionOptions, ConversationPage, EventAdmission, EventPayloads, EventType, Id, RuntimeSession,
  Timestamp, UsagePayload,
} from '@aidash/contracts';
import {
  BoundedContentBuffer, BoundedIdSet, REPORTED_PROVENANCE, addUsage, contentFingerprint, makeEvent, projectIdFor,
  projectNameFor, type EventContext, type EventDetails, type UsageTotals,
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
  SUPPORTED_CODEX_VERSIONS, agentToolKind, parseCodexLine, sessionIdFromFilename,
  type CodexAgentTool, type CodexLine, type CodexPlanItem, type CodexPlanUpdate, type CodexRateLimitWindow,
  type CodexToolOutput, type CodexTurnEvent, type CodexUsageSummary,
} from './parse.js';
import { recoverSeededModel, sourceSessionIdFor, type SeededModelInfo } from './seededModel.js';

const MAX_DAY_DIRS = 64;
const RECENT_DAY_DIRS = 2;
const DEFAULT_MAX_SCAN_FILES = 5000;
const DEFAULT_HYDRATION_BATCH = 32;
const RECONCILE_ACTIVE_MS = 1000;
const RECONCILE_IDLE_MS = 5000;
const RECONCILE_MIN_MS = 250;
const MAX_LISTED_SESSIONS = 128;
const MAX_TOOL_STATE = 2048;
const MAX_CONTENT_AGENTS = 32;
const MAX_MESSAGE_TEXT = 16_384;
const MAX_USAGE_TOTALS = 64;
const MAX_SEEDED_MODELS = 512;
const MAX_SUBAGENTS = 256;

interface SessionState {
  runtimeSessionId: Id;
  sourceSessionId: string;
  agentId: Id;
  projectId?: Id;
  name: string;
  model: string | null;
  announcedModel: string | null;
  /** Increments whenever the source reports a different model within one session. */
  modelSegment: number;
  /** Last reported absolute total_token_usage, used as the next segment's baseline. */
  lastCumulative: CodexUsageSummary | null;
  /** Absolute total_token_usage at the start of the current model segment. */
  segmentBaseline: CodexUsageSummary | null;
  /** Increments on a model change or a counter re-seed so epochs never mix. */
  segmentEpoch: number;
  /** Model observed for each usage segment index; a segment with no entry stayed unknown. */
  segmentModels: Map<number, string>;
  /** Latest source-reported turn lifecycle state for this session. */
  status: AgentStatus;
  startedAt: Timestamp | null;
  lastObservedAt: Timestamp | null;
  /** Latest update_plan snapshot; no title is required to report it. */
  plan: Array<CodexPlanItem & { completedAt?: Timestamp }>;
  planTruncated: boolean;
  taskStatus: 'active' | 'completed' | null;
}

/** A spawned Codex agent observed only through native multi-agent tool calls. */
interface SubagentState {
  agentId: Id;
  parentAgentId: Id;
  name: string;
  status: AgentStatus;
  projectId?: Id;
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
}

interface StartupSession {
  filePath: string;
  sourceSessionId: string;
  model: string | null;
  cwd: string | null;
  status: AgentStatus | null;
  startedAt: Timestamp | null;
  lastObservedAt: Timestamp | null;
}

/** Quota is source-reported session metadata; it is never inferred or fetched. */
export interface CodexQuotaSnapshot {
  sourceReported: true;
  asOf: Timestamp;
  sourceSessionId: string;
  planType: string | null;
  primary: CodexRateLimitWindow | null;
  secondary: CodexRateLimitWindow | null;
  creditsBalance: string | null;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT';
}

function fingerprint(line: CodexLine): string {
  const last = line.lastUsage;
  const total = line.totalUsage;
  return [
    line.ordinal ?? 'x', line.timestamp ?? 'x',
    last?.inputTokens ?? 'n', last?.outputTokens ?? 'n',
    total?.inputTokens ?? 'n', total?.outputTokens ?? 'n',
  ].join(':');
}

function zeroUsageSummary(): CodexUsageSummary {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
}

/** Growth past a known segment baseline; an unknown baseline stays unknown, never zero. */
function relativeUsage(value: number | null, baseline: number | null | undefined): number | null {
  if (value === null || baseline === null || baseline === undefined) return null;
  return value >= baseline ? value - baseline : null;
}

/** True when a source-reported total moved backwards for any field. */
function usageRegressed(total: CodexUsageSummary, baseline: CodexUsageSummary): boolean {
  return (['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const)
    .some((field) => total[field] !== null && baseline[field] !== null && total[field]! < baseline[field]!);
}

/**
 * Passive read-only Codex CLI adapter.
 *
 * Sources: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl. Field mapping was
 * verified read-only against this machine's installed format on 2026-11-28
 * (key names/types only); no transcript content was copied. Writes nothing and
 * sends nothing. `.zst` rollouts are skipped and reported as a capability note.
 *
 * WorkSession boundary: connect() seeds existing files at EOF and any line
 * older than the boundary is discarded (T13). Truncation/rotation reseeds from
 * byte 0; stable event identities keep already-counted usage from counting twice.
 *
 * token_count usage: `last_token_usage` is emitted as a delta; `total_token_usage`
 * is cumulative and is only used when last is absent. The two are never added
 * together. Rate limits are exposed only through getQuotaSnapshot(), labelled
 * source-reported, never as a calculated quota.
 */
export class CodexAdapter implements Adapter {
  readonly id: Id = 'codex';
  readonly name = 'Codex';
  readonly supportedVersions: readonly string[] = SUPPORTED_CODEX_VERSIONS;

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
  private readonly tailers = new Map<string, IncrementalJsonlTailer>();
  private readonly sessions = new Map<Id, SessionState>();
  private readonly projectNames = new Map<Id, string>();
  private readonly toolState = new Map<string, ToolState>();
  private readonly usageTotals = new Map<Id, UsageTotals | null>();
  private readonly seededModels = new Map<string, string>();
  private readonly subagents = new Map<Id, SubagentState>();
  private readonly subagentSourceIds = new Map<string, Id>();
  private readonly contentByAgent = new Map<Id, BoundedContentBuffer>();
  private readonly seenEvents = new BoundedIdSet(20_000);
  private readonly seenContent = new BoundedIdSet(5000);
  private readonly compressedPaths = new Set<string>();
  private readonly pathMeta = new Map<string, PathMeta>();
  private readonly unseededPaths = new Set<string>();
  private pendingStartup: StartupSession[] = [];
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
  private quota: CodexQuotaSnapshot | null = null;
  private outOfBoundaryLines = 0;
  private invalidLines = 0;
  private readFailures = 0;

  constructor(options: PassiveAdapterOptions = {}) {
    // CODEX_HOME points at the .codex directory itself; an explicit test home wins.
    const configDir = options.homeDir !== undefined ? join(options.homeDir, '.codex')
      : process.env.CODEX_HOME?.trim() || join(homedir(), '.codex');
    this.rootDir = resolve(configDir, 'sessions');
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
        return { detected: false, sourceVersion: this.sourceVersion, permissionRequired: false, reason: 'Codex session path is not a directory' };
      }
      return { detected: true, sourceVersion: this.sourceVersion, permissionRequired: false };
    } catch {
      return { detected: false, sourceVersion: null, permissionRequired: false, reason: 'Codex session directory not found or not readable' };
    }
  }

  async connect(options: ConnectionOptions): Promise<void> {
    if (this.connection && !this.connection.signal.aborted) throw new Error('Codex adapter is already connected');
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
      if (this.isCurrent(generation)) this.resetConnection();
      throw error;
    }
    if (!this.isCurrent(generation)) return;
    this.lastFullScanAt = this.index.isEmpty() ? 0 : Date.now();
    const found = this.tailers.size;
    this.health = found > 0 || !this.index.isEmpty() || this.compressedPaths.size > 0
      ? { status: 'healthy', lastEventAt: null }
      : { status: 'degraded', lastEventAt: null, reason: 'No readable Codex session logs found' };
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
    this.tailers.clear();
    this.sessions.clear();
    this.projectNames.clear();
    this.toolState.clear();
    this.usageTotals.clear();
    this.compressedPaths.clear();
    this.seededModels.clear();
    this.subagents.clear();
    this.subagentSourceIds.clear();
    this.purgeContent();
    this.seenEvents.clear();
    this.seenContent.clear();
    this.sourceVersion = null;
    this.boundaryMs = Number.NaN;
    this.quota = null;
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

  async subscribe(onEvent: (event: AdapterEvent, admission?: EventAdmission) => void): Promise<() => void> {
    const connection = this.connection;
    if (!connection || connection.signal.aborted) throw new Error('Codex adapter is not connected');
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
    const supported = new Set<string>(['sessions', 'messageContents', 'messageMetadata', 'tokenTotals', 'toolCalls', 'subagents', 'quota', 'status']);
    return Object.fromEntries(CAPABILITY_KEYS.map((key) => [key, supported.has(key)])) as AdapterCapabilities;
  }

  getHealth(): AdapterHealthPayload {
    return { ...this.health };
  }

  /** Honest capability limits for diagnostics and the integrations screen. */
  getCapabilityNotes(): readonly string[] {
    const notes: string[] = [
      'Quota values are source-reported Codex rate limits, never calculated or fetched by AI Dashboard.',
      'Subagents are derived only from spawn_agent/wait/close_agent tool calls; an agent the log does not name stays unknown.',
    ];
    if (this.compressedPaths.size > 0) {
      notes.push('Compressed Codex session logs (.zst) are not decoded; those sessions are unavailable to this adapter.');
    }
    return notes;
  }

  /** Latest source-reported quota snapshot, or null when the source did not report it. */
  getQuotaSnapshot(): CodexQuotaSnapshot | null {
    return this.quota ? { ...this.quota } : null;
  }

  async getMessageHistory(runtimeSessionId: Id, cursor: string | null, limit: number): Promise<ConversationPage> {
    if (!this.connection?.captureContent) return { messages: [], nextCursor: null, availability: 'capture_disabled' };
    const buffer = this.contentByAgent.get(runtimeSessionId);
    if (!buffer) return { messages: [], nextCursor: null, availability: 'available' };
    return buffer.page(cursor, limit);
  }

  async getUsage(runtimeSessionId: Id): Promise<UsagePayload | null> {
    const state = this.sessions.get(runtimeSessionId);
    const prefix = `${runtimeSessionId}:seg:`;
    const segments: Array<{ index: number; totals: UsageTotals | null }> = [];
    for (const [key, segmentTotals] of this.usageTotals) {
      if (!key.startsWith(prefix)) continue;
      const index = Number(key.slice(prefix.length));
      if (!Number.isInteger(index)) continue;
      segments.push({ index, totals: segmentTotals });
    }
    if (segments.length === 0) return null;
    const totals: UsageTotals = {
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
    };
    // A segment with unknown growth is not a zero: it makes the summed total unknown.
    let unknown = false;
    for (const segment of segments) {
      if (segment.totals === null) {
        unknown = true;
        continue;
      }
      addUsage(totals, segment.totals);
    }
    const models = new Set<string>();
    let modelKnown = true;
    for (const segment of segments) {
      const model = state?.segmentModels.get(segment.index);
      if (!model) {
        modelKnown = false;
        break;
      }
      models.add(model);
    }
    // Only attribute the summed total to a model when every segment shares one.
    const model = modelKnown && models.size === 1 ? [...models][0] : null;
    return {
      usageMode: 'cumulative',
      inputTokens: unknown ? null : totals.inputTokens,
      outputTokens: unknown ? null : totals.outputTokens,
      cacheReadTokens: unknown ? null : totals.cacheReadTokens,
      cacheWriteTokens: unknown ? null : totals.cacheWriteTokens,
      reasoningTokens: unknown ? null : totals.reasoningTokens,
      usageKey: runtimeSessionId,
      attribution: 'self',
      ...(model ? { model } : {}),
      provider: 'openai',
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
      for (const [filePath, tailer] of [...this.tailers]) {
        if (!this.isCurrent(generation)) return [];
        let result: JsonlPollResult;
        try {
          result = await tailer.poll();
        } catch (error) {
          if (!this.isCurrent(generation)) return [];
          if (isMissingFile(error)) {
            this.forgetPath(filePath);
            continue;
          }
          this.noteReadFailure(error, events);
          continue;
        }
        if (!this.isCurrent(generation)) return [];
        if (result.rotated || result.truncated) this.resetPathMetadata(filePath);
        for (const record of result.records) {
          if (!this.isCurrent(generation)) return [];
          const line = parseCodexLine(record.value);
          if (!line) {
            this.invalidLines++;
            continue;
          }
          this.handleLine(filePath, line, events);
        }
        this.rememberPath(filePath, tailer);
        if (!result.atEnd) this.index.requestWake();
        this.index.settlePromotion(filePath, tailer.position);
      }
      this.prunePathMeta();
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
          if (kind === 'compressed') this.noteCompressed(path);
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
    if (reconcile || (!transcriptChanged && this.scanPending)) {
      const scan = await this.scanFiles(RECENT_DAY_DIRS, generation);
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
      const reason = 'No readable Codex session logs found';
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
    for (const path of scan.compressed) this.noteCompressed(path);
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
  ): Promise<{ file: DiscoveryScanFile; offset: number; info: SeededModelInfo } | null> {
    const file = this.startupFiles.get(path);
    if (!file) return null;
    const current = (): boolean => this.isCurrent(generation);
    const snapshot = await readDiscoverySnapshot(this.guard, file, current, { tailBytes: 256 * 1024, headBytes: 64 * 1024 });
    if (!current() || !snapshot) return null;
    return { file, offset: snapshot.offset, info: recoverSeededModel(snapshot) };
  }

  private commitHydration({ file, offset, info }: { file: DiscoveryScanFile; offset: number; info: SeededModelInfo }): void {
    const { path } = file;
    const meta: PathMeta = {
      sessionId: sourceSessionIdFor(path, info), model: info.model, status: info.status, cwd: info.cwd,
    };
    if (!this.index.has(path) && meta.status !== 'active') return;
    this.pathMeta.set(path, meta);
    this.index.saveCheckpoint(path, {
      offset, size: file.size, mtimeMs: file.mtimeMs, sessionId: meta.sessionId,
      model: meta.model, status: meta.status, cwd: meta.cwd,
      ...(file.identity ? { identity: file.identity } : {}),
    });
    if (!this.index.has(path)) this.index.observeOne(file);
    if (info.model) {
      if (this.seededModels.size >= MAX_SEEDED_MODELS) {
        const oldest = this.seededModels.keys().next().value;
        if (oldest !== undefined) this.seededModels.delete(oldest);
      }
      this.seededModels.set(meta.sessionId, info.model);
    }
    if (info.status === 'active') {
      this.pendingStartup.push({
        filePath: path, sourceSessionId: meta.sessionId, model: meta.model, cwd: meta.cwd,
        status: info.status, startedAt: info.startedAt, lastObservedAt: info.timestamp,
      });
    }
  }

  private async seedStartup(): Promise<void> {
    const generation = this.generation;
    await this.watchRoot(generation);
    if (!this.isCurrent(generation)) return;
    const scan = await this.scanFiles(MAX_DAY_DIRS, generation, true);
    if (!this.isCurrent(generation)) return;
    scan.files.sort((left, right) => right.mtimeMs - left.mtimeMs);
    this.commitScan(scan, true);
    this.index.watchDirectories(this.watchedDirectories);
    await this.hydrateBatch(undefined, Math.max(this.maxTailers, 32));
    if (!this.isCurrent(generation)) return;
    await this.applySelection();
  }

  private storeSession(state: SessionState): void {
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
      const runtimeSessionId = `${this.id}:${connection.connectionId}:${item.sourceSessionId}`;
      if (this.sessions.has(runtimeSessionId)) continue;
      const projectId = projectIdFor(item.cwd);
      this.rememberProject(projectId, item.cwd);
      const state: SessionState = {
        runtimeSessionId,
        sourceSessionId: item.sourceSessionId,
        agentId: runtimeSessionId,
        ...(projectId ? { projectId } : {}),
        name: 'Codex',
        model: item.model,
        announcedModel: item.model,
        modelSegment: 0,
        lastCumulative: null,
        // The session's first segment starts from the source's implicit zero.
        segmentBaseline: zeroUsageSummary(),
        segmentEpoch: 0,
        segmentModels: new Map<number, string>(),
        status: 'active',
        startedAt: item.startedAt,
        lastObservedAt: item.lastObservedAt,
        plan: [],
        planTruncated: false,
        taskStatus: null,
      };
      this.storeSession(state);
      this.push(events, 'agent.started', {
        status: 'active',
        statusProvenance: REPORTED_PROVENANCE,
        name: state.name,
        ...(item.model ? { model: item.model } : {}),
      }, {
        eventId: `agent:${runtimeSessionId}:started`,
        ...(item.lastObservedAt ? { sourceTimestamp: item.lastObservedAt } : {}),
        projectId: state.projectId,
        runtimeSessionId,
        agentId: runtimeSessionId,
      }, this.eventContext(item.sourceSessionId));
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
      const tailer = this.tailers.get(path);
      if (!tailer) continue;
      this.rememberPath(path, tailer);
      tailer.reset();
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
            const sessionId = checkpoint.sessionId ?? sessionIdFromFilename(basename(path));
            this.pathMeta.set(path, {
              sessionId,
              model: checkpoint.model,
              status: checkpoint.status as AgentStatus | null,
              cwd: checkpoint.cwd ?? null,
            });
          } else {
            this.resetPathMetadata(path);
            this.pathMeta.set(path, {
              sessionId: sessionIdFromFilename(basename(path)),
              model: null,
              status: null,
              cwd: null,
            });
          }
        } else if (this.unseededPaths.has(path)) {
          await tailer.seed(false);
          if (!this.isCurrent(generation)) return;
          this.pathMeta.set(path, { sessionId: sessionIdFromFilename(basename(path)), model: null, status: null, cwd: null });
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
      this.tailers.set(path, tailer);
      this.index.settlePromotion(path, tailer.position);
    }
    this.index.applyHot(new Set(this.tailers.keys()));
    this.prunePathMeta();
  }

  private resetPathMetadata(path: string): void {
    const prior = this.pathMeta.get(path);
    if (prior && this.connection) this.sessions.delete(`${this.id}:${this.connection.connectionId}:${prior.sessionId}`);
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

  private noteCompressed(filePath: string): void {
    if (this.compressedPaths.has(filePath) || this.compressedPaths.size >= 1000) return;
    this.compressedPaths.add(filePath);
    this.index.noteSkipped('compressed');
  }

  private fileKind(path: string): DiscoveryFileKind {
    const [year, month, day, name, extra] = relative(this.rootDir, path).split(/[\\/]/);
    if (extra !== undefined || !year || !month || !day || !name
      || !/^\d{4}$/.test(year) || !/^\d{2}$/.test(month) || !/^\d{2}$/.test(day)) return null;
    if (name.toLowerCase().endsWith('.zst')) return 'compressed';
    return /^rollout-.*\.jsonl$/i.test(name) ? 'transcript' : null;
  }

  private async scanFiles(maxDays: number, generation: number, startup = false): Promise<DiscoveryScan> {
    const current = (): boolean => this.isCurrent(generation);
    const days: string[] = [];
    const parents = [this.rootDir];
    if (!this.scanPending) {
      const years = await this.readDirectories(this.rootDir, /^\d{4}$/, 4, current);
      outer: for (const year of years) {
        if (!current()) break;
        parents.push(year);
        const months = await this.readDirectories(year, /^\d{2}$/, 12, current);
        for (const month of months) {
          if (!current()) break outer;
          parents.push(month);
          days.push(...await this.readDirectories(month, /^\d{2}$/, maxDays - days.length, current));
          if (days.length >= maxDays) break outer;
        }
      }
    }
    const scan = await this.scanner.scan(days, (path) => this.fileKind(path), () => null, current, startup);
    if (!current()) return scan;
    scan.directories.push(...parents);
    return scan;
  }

  private async readDirectories(
    path: string, pattern: RegExp, limit: number, current: () => boolean,
  ): Promise<string[]> {
    const directory = new DiscoveryDirectory(path, this.guard);
    try {
      const { entries } = await directory.read(128, current);
      if (!current()) return [];
      return entries.filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && pattern.test(entry.name))
        .map((entry) => join(path, entry.name)).sort((left, right) => right.localeCompare(left)).slice(0, limit);
    } catch {
      return [];
    } finally {
      await directory.close();
    }
  }

  private handleLine(filePath: string, line: CodexLine, events: AdapterEvent[]): void {
    const connection = this.connection;
    if (!connection) return;
    if (line.cliVersion) this.sourceVersion = line.cliVersion;
    const timestamp = line.timestamp;
    if (!timestamp || !this.withinBoundary(timestamp)) {
      this.outOfBoundaryLines++;
      return;
    }

    const previousMeta = this.pathMeta.get(filePath);
    const sourceSessionId = line.sessionId ?? previousMeta?.sessionId ?? sessionIdFromFilename(basename(filePath));
    const state = this.ensureSession(sourceSessionId, line, timestamp, events, previousMeta);

    if (line.turn) this.handleTurn(state, sourceSessionId, line.turn, timestamp, events);

    if (line.plan) {
      // Always apply the snapshot: a plan may return to earlier content (A→B→A) and
      // must update state again. Reporting is gated by the actual change, while the
      // timestamp keeps a re-read line's event id stable for replay dedupe.
      const key = `${this.planKey(line.plan)}:${timestamp}`;
      if (this.applyPlan(state, line.plan, timestamp)) {
        this.reportTask(state, timestamp, key, events);
      }
    }

    if (line.rateLimits) {
      this.quota = {
        sourceReported: true,
        asOf: timestamp,
        sourceSessionId,
        planType: line.rateLimits.planType,
        primary: line.rateLimits.primary,
        secondary: line.rateLimits.secondary,
        creditsBalance: line.rateLimits.creditsBalance,
      };
    }

    if (line.lastUsage || line.totalUsage) {
      this.handleUsage(state, sourceSessionId, line, timestamp, events);
    }

    if (line.tool) {
      this.recordToolStart(state, sourceSessionId, line, timestamp, events);
    }
    if (line.agentTool) {
      this.handleAgentTool(state, sourceSessionId, line.agentTool, timestamp, events);
    }
    if (line.toolOutput) {
      this.linkSpawnedAgentOutput(state, sourceSessionId, line.toolOutput, timestamp, events);
      this.recordToolResult(state, sourceSessionId, line.toolOutput.callId, line.toolOutput.failed, timestamp, events);
    }

    if (line.type === 'response_item' && line.role === 'user' && line.text) {
      this.handleMessage(state, sourceSessionId, line, timestamp, events, 'prompt');
    } else if (line.type === 'response_item' && line.role === 'assistant' && line.text) {
      this.handleMessage(state, sourceSessionId, line, timestamp, events, 'response');
    }

    this.pathMeta.set(filePath, {
      sessionId: sourceSessionId,
      model: state.model,
      status: state.status,
      cwd: line.cwd ?? previousMeta?.cwd ?? null,
    });
  }

  private ensureSession(
    sourceSessionId: string,
    line: CodexLine,
    timestamp: Timestamp,
    events: AdapterEvent[],
    meta?: PathMeta,
  ): SessionState {
    const connection = this.connection;
    if (!connection) throw new Error('not connected');
    const runtimeSessionId = `${this.id}:${connection.connectionId}:${sourceSessionId}`;
    const context = this.eventContext(sourceSessionId);
    const seededModel = this.seededModels.get(sourceSessionId) ?? meta?.model ?? null;
    if (seededModel !== null) this.seededModels.delete(sourceSessionId);

    let state = this.sessions.get(runtimeSessionId);
    if (!state) {
      const projectId = projectIdFor(line.cwd ?? meta?.cwd ?? null);
      this.rememberProject(projectId, line.cwd ?? meta?.cwd ?? null);
      const initialModel = line.model ?? seededModel;
      state = {
        runtimeSessionId,
        sourceSessionId,
        agentId: runtimeSessionId,
        ...(projectId ? { projectId } : {}),
        name: 'Codex',
        model: initialModel,
        announcedModel: line.model ? null : initialModel,
        modelSegment: 0,
        lastCumulative: null,
        // The session's first segment starts from the source's implicit zero.
        segmentBaseline: zeroUsageSummary(),
        segmentEpoch: 0,
        segmentModels: new Map<number, string>(),
        status: 'active',
        startedAt: timestamp,
        lastObservedAt: timestamp,
        plan: [],
        planTruncated: false,
        taskStatus: null,
      };
      this.storeSession(state);
      this.push(events, 'agent.started', {
        status: state.status,
        statusProvenance: REPORTED_PROVENANCE,
        name: state.name,
        ...(initialModel ? { model: initialModel } : {}),
      }, {
        eventId: `agent:${runtimeSessionId}:started`,
        sourceTimestamp: timestamp,
        projectId: state.projectId,
        runtimeSessionId,
        agentId: runtimeSessionId,
      }, context);
    }

    state.lastObservedAt = timestamp;
    if (state.startedAt === null || Date.parse(timestamp) < Date.parse(state.startedAt)) state.startedAt = timestamp;
    const previousModel = state.model;
    if (!state.model && seededModel) state.model = seededModel;
    if (line.model && line.model !== state.model) state.model = line.model;
    if (previousModel !== null && state.model !== previousModel) {
      // A new model starts a new usage segment. Its cumulative baseline is the
      // last reported session total, so the next segment is not double counted.
      state.modelSegment += 1;
      state.segmentEpoch += 1;
      state.segmentBaseline = state.lastCumulative ? { ...state.lastCumulative } : null;
    }
    if (state.model) state.segmentModels.set(state.modelSegment, state.model);
    if (!state.projectId) {
      const projectId = projectIdFor(line.cwd ?? meta?.cwd ?? null);
      this.rememberProject(projectId, line.cwd ?? meta?.cwd ?? null);
      if (projectId) state.projectId = projectId;
    }
    if (line.model && state.announcedModel !== line.model) {
      state.announcedModel = line.model;
      this.push(events, 'agent.status', {
        status: state.status,
        statusProvenance: REPORTED_PROVENANCE,
        name: state.name,
        model: line.model,
      }, {
        eventId: `agent:${runtimeSessionId}:model:${line.model}:${timestamp}`,
        sourceTimestamp: timestamp,
        projectId: state.projectId,
        runtimeSessionId,
        agentId: runtimeSessionId,
      }, context);
    }
    return state;
  }

  /**
   * Turn lifecycle from event_msg: task_started re-activates a session;
   * task_complete and an abort/interrupt return it to idle. A finished turn is
   * not a finished agent: only a session end or an explicit close ends it.
   * Identity is derived from the turn id and record timestamp; no text is read.
   */
  private handleTurn(
    state: SessionState, sourceSessionId: string, turn: CodexTurnEvent, timestamp: Timestamp, events: AdapterEvent[],
  ): void {
    const status: AgentStatus = turn.kind === 'started' ? 'active' : 'idle';
    state.status = status;
    this.push(events, 'agent.status', {
      status,
      statusProvenance: REPORTED_PROVENANCE,
      name: state.name,
      ...(state.model ? { model: state.model } : {}),
    }, {
      eventId: `agent:${state.runtimeSessionId}:turn:${turn.turnId ?? timestamp}:${turn.kind}`,
      sourceTimestamp: timestamp,
      projectId: state.projectId,
      runtimeSessionId: state.runtimeSessionId,
      agentId: state.agentId,
    }, this.eventContext(sourceSessionId));
  }

  /** Content-free identity for a plan snapshot, so a reseed cannot duplicate a task event. */
  private planKey(plan: CodexPlanUpdate): string {
    const digest = createHash('sha256').update(JSON.stringify(plan.items)).digest('hex').slice(0, 16);
    return `plan:${digest}:${plan.truncated ? 1 : 0}`;
  }

  /** Every update_plan call is a complete snapshot; compare it with the previous one. */
  private applyPlan(state: SessionState, update: CodexPlanUpdate, timestamp: Timestamp): boolean {
    const changed = update.truncated !== state.planTruncated || update.items.length !== state.plan.length
      || update.items.some((item, index) =>
        item.label !== state.plan[index]?.label || item.status !== state.plan[index]?.status,
      );
    if (!changed) return false;
    // Match prior completion times by label, not array position, so reordering
    // or editing the snapshot does not fabricate a new completion.
    const previouslyCompleted = new Map<string, Timestamp>();
    for (const item of state.plan) {
      if (item.completedAt) previouslyCompleted.set(item.label, item.completedAt);
    }
    state.planTruncated = update.truncated;
    state.plan = update.items.map((item) => {
      if (item.status !== 'completed') return item;
      return { ...item, completedAt: previouslyCompleted.get(item.label) ?? timestamp };
    });
    return true;
  }

  /** Reports the plan as the same task contract Claude uses; no title is required. */
  private reportTask(state: SessionState, timestamp: Timestamp, key: string, events: AdapterEvent[]): void {
    const captureContent = this.connection?.captureContent === true;
    const taskId = `task:${state.runtimeSessionId}`;
    const context = this.eventContext(state.sourceSessionId);
    const scope = { ...this.taskEventScope(state, timestamp), taskId };
    const title = { title: captureContent ? state.name : 'Task', ownerAgentId: state.agentId };
    const visible = state.plan.filter((item) => item.label);
    if (visible.length === 0) {
      // A plan that drops to empty is terminal; report it rather than leaving a
      // stale active task with its old milestones.
      if (state.taskStatus !== 'active') return;
      const details = captureContent ? { stage: '', milestones: [] as const } : {};
      if (state.planTruncated) {
        // Truncated items are unknown, so completion is never declared.
        this.push(events, 'task.updated', { ...title, ...details }, { ...scope, eventId: `${taskId}:${key}` }, context);
        return;
      }
      if (this.push(events, 'task.completed', { ...title, ...details }, { ...scope, eventId: `${taskId}:${key}` }, context)) {
        state.taskStatus = 'completed';
      }
      return;
    }
    const completed = !state.planTruncated && visible.every((item) => item.status === 'completed');
    const status = completed ? 'completed' : 'active';
    if (!state.taskStatus) {
      this.push(events, 'task.assigned', title, { ...scope, eventId: `${taskId}:assigned` }, context);
    }
    const type = status === state.taskStatus ? 'task.updated' : completed ? 'task.completed' : 'task.started';
    const details = captureContent ? {
      stage: visible.find((item) => item.status === 'in_progress')?.label ?? '',
      milestones: visible.map(({ label, completedAt }) => completedAt ? { label, completedAt } : { label }),
    } : {};
    if (this.push(events, type, { ...title, ...details }, { ...scope, eventId: `${taskId}:${key}` }, context)) {
      state.taskStatus = status;
    }
  }

  private taskEventScope(state: SessionState, timestamp: Timestamp) {
    return {
      sourceTimestamp: timestamp,
      projectId: state.projectId,
      runtimeSessionId: state.runtimeSessionId,
      agentId: state.agentId,
    };
  }

  private handleUsage(state: SessionState, sourceSessionId: string, line: CodexLine, timestamp: Timestamp, events: AdapterEvent[]): void {
    const context = this.eventContext(sourceSessionId);
    const identity = fingerprint(line);
    const segment = this.segmentKey(state.runtimeSessionId, state.modelSegment);
    // The absolute total is remembered even on delta lines so a later model
    // change starts its segment from the latest reported cumulative value.
    const previousTotal = state.lastCumulative;
    if (line.totalUsage) state.lastCumulative = { ...line.totalUsage };

    if (line.lastUsage) {
      const usage = line.lastUsage;
      const emitted = this.push(events, 'metric.usage', {
        usageMode: 'delta',
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
        reasoningTokens: usage.reasoningTokens,
        usageKey: `${segment}:response:${identity}`,
        attribution: 'self',
        ...(state.model ? { model: state.model } : {}),
        provider: 'openai',
      }, {
        eventId: `usage:${state.runtimeSessionId}:delta:${identity}`,
        sourceTimestamp: timestamp,
        projectId: state.projectId,
        runtimeSessionId: state.runtimeSessionId,
        agentId: state.agentId,
      }, context);
      if (!emitted) return;

      const totals = this.usageTotals.get(segment) ?? {
        inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
      };
      addUsage(totals, usage);
      this.rememberUsage(segment, totals);
      return;
    }

    if (line.totalUsage) {
      // total_token_usage is session-cumulative, so each model segment reports
      // only the growth past the absolute total observed when that segment began.
      const total = line.totalUsage;
      const baseline = state.segmentBaseline;
      const block = {
        eventId: `usage:${state.runtimeSessionId}:total:${identity}`,
        sourceTimestamp: timestamp,
        projectId: state.projectId,
        runtimeSessionId: state.runtimeSessionId,
        agentId: state.agentId,
      };
      const epoch = () => `${sourceSessionId}:seg:${state.modelSegment}:${state.segmentEpoch}`;
      if (
        baseline === null
        || usageRegressed(total, baseline)
        || (previousTotal !== null && usageRegressed(total, previousTotal))
      ) {
        // A model change seen before any reported total, or a source counter that
        // moved backwards, leaves this observation's growth unknown. Publish no
        // number and re-seed the epoch from the observed total for later diffs.
        state.segmentBaseline = { ...total };
        state.segmentEpoch += 1;
        this.rememberUsage(segment, null);
        this.push(events, 'metric.usage', {
          usageMode: 'cumulative',
          inputTokens: null,
          outputTokens: null,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          reasoningTokens: null,
          usageKey: `${segment}:totals`,
          counterEpoch: epoch(),
          attribution: 'self',
          ...(state.model ? { model: state.model } : {}),
          provider: 'openai',
        }, block, context);
        return;
      }
      const segmentUsage = {
        inputTokens: relativeUsage(total.inputTokens, baseline.inputTokens),
        outputTokens: relativeUsage(total.outputTokens, baseline.outputTokens),
        cacheReadTokens: relativeUsage(total.cacheReadTokens, baseline.cacheReadTokens),
        cacheWriteTokens: relativeUsage(total.cacheWriteTokens, baseline.cacheWriteTokens),
        reasoningTokens: relativeUsage(total.reasoningTokens, baseline.reasoningTokens),
      };
      const emitted = this.push(events, 'metric.usage', {
        usageMode: 'cumulative',
        ...segmentUsage,
        usageKey: `${segment}:totals`,
        counterEpoch: epoch(),
        attribution: 'self',
        ...(state.model ? { model: state.model } : {}),
        provider: 'openai',
      }, block, context);
      if (!emitted) return;

      this.rememberUsage(segment, {
        inputTokens: segmentUsage.inputTokens ?? 0,
        outputTokens: segmentUsage.outputTokens ?? 0,
        cacheReadTokens: segmentUsage.cacheReadTokens ?? 0,
        cacheWriteTokens: segmentUsage.cacheWriteTokens ?? 0,
        reasoningTokens: segmentUsage.reasoningTokens ?? 0,
      });
    }
  }

  private segmentKey(runtimeSessionId: Id, segment: number): Id {
    return `${runtimeSessionId}:seg:${segment}`;
  }

  private rememberUsage(key: Id, totals: UsageTotals | null): void {
    if (!this.usageTotals.has(key) && this.usageTotals.size >= MAX_USAGE_TOTALS) {
      const oldest = this.usageTotals.keys().next().value;
      if (oldest !== undefined) this.usageTotals.delete(oldest);
    }
    // Re-insert on every write so recency, not first insertion, decides eviction.
    this.usageTotals.delete(key);
    this.usageTotals.set(key, totals);
  }

  private recordToolStart(state: SessionState, sourceSessionId: string, line: CodexLine, timestamp: Timestamp, events: AdapterEvent[]): void {
    const tool = line.tool;
    if (!tool) return;
    const key = `${state.runtimeSessionId}:${tool.callId}`;
    if (this.toolState.size >= MAX_TOOL_STATE) {
      const oldest = this.toolState.keys().next().value;
      if (oldest !== undefined) this.toolState.delete(oldest);
    }
    this.toolState.set(key, { name: tool.name, startedAt: Date.parse(timestamp) });
    this.push(events, 'tool.started', { tool: tool.name, invocationId: tool.callId }, {
      eventId: `tool:${state.runtimeSessionId}:${tool.callId}:started`,
      sourceTimestamp: timestamp,
      projectId: state.projectId,
      runtimeSessionId: state.runtimeSessionId,
      agentId: state.agentId,
      correlationId: `${this.id}:${sourceSessionId}:${tool.callId}`,
    }, this.eventContext(sourceSessionId));
  }

  private recordToolResult(
    state: SessionState, sourceSessionId: string, callId: string, failed: boolean, timestamp: Timestamp, events: AdapterEvent[],
  ): void {
    const key = `${state.runtimeSessionId}:${callId}`;
    const known = this.toolState.get(key);
    this.toolState.delete(key);
    const durationMs = known !== undefined && known.startedAt !== null
      ? Math.max(0, Date.parse(timestamp) - known.startedAt)
      : null;
    this.push(events, failed ? 'tool.failed' : 'tool.completed', {
      tool: known?.name ?? 'tool',
      invocationId: callId,
      ...(durationMs !== null ? { durationMs } : {}),
    }, {
      eventId: `tool:${state.runtimeSessionId}:${callId}:${failed ? 'failed' : 'completed'}`,
      sourceTimestamp: timestamp,
      projectId: state.projectId,
      runtimeSessionId: state.runtimeSessionId,
      agentId: state.agentId,
      correlationId: `${this.id}:${sourceSessionId}:${callId}`,
      severity: failed ? 'warning' : 'info',
    }, this.eventContext(sourceSessionId));
  }

  /**
   * Native multi-agent tools: spawn_agent creates a child agent with a parent
   * edge, wait returns a child to idle (a finished turn is not a finished
   * agent), close_agent ends it. Agents the source does not name stay unknown.
   */
  private handleAgentTool(
    state: SessionState, sourceSessionId: string, tool: CodexAgentTool, timestamp: Timestamp, events: AdapterEvent[],
  ): void {
    if (tool.kind === 'spawn') {
      const sourceId = tool.targetAgentIds[0] ?? tool.callId;
      const child = this.ensureSubagent(state, sourceId, timestamp, events);
      this.rememberSubagentSource(state, tool.callId, child.agentId);
      for (const id of tool.targetAgentIds) this.rememberSubagentSource(state, id, child.agentId);
      return;
    }
    for (const id of tool.targetAgentIds) {
      const childId = this.resolveSubagent(state, id);
      if (childId) this.setSubagentStatus(state, sourceSessionId, childId, tool.kind === 'close' ? 'completed' : 'idle', timestamp, events);
    }
  }

  /**
   * A spawn output sometimes names the new agent id when the call arguments do
   * not. Only the id is read from the small JSON output; no output text is kept.
   * A failed spawn never produced an agent, so its optimistic child is dropped
   * instead of staying active without a source identity or close target.
   */
  private linkSpawnedAgentOutput(
    state: SessionState, sourceSessionId: string, output: CodexToolOutput, timestamp: Timestamp, events: AdapterEvent[],
  ): void {
    if (output.failed) {
      const known = this.toolState.get(`${state.runtimeSessionId}:${output.callId}`);
      if (!known || agentToolKind(known.name) !== 'spawn') return;
      const childId = this.resolveSubagent(state, output.callId);
      if (childId) this.evictSubagent(state, childId, timestamp, events, 'failed');
      return;
    }
    if (!output.agentId) return;
    const known = this.toolState.get(`${state.runtimeSessionId}:${output.callId}`);
    const spawned = this.resolveSubagent(state, output.callId);
    if (spawned) {
      this.rememberSubagentSource(state, output.agentId, spawned);
      return;
    }
    if (!known || agentToolKind(known.name) !== 'spawn') return;
    const created = this.ensureSubagent(state, output.agentId, timestamp, events);
    this.rememberSubagentSource(state, output.callId, created.agentId);
  }

  private ensureSubagent(state: SessionState, sourceId: string, timestamp: Timestamp, events: AdapterEvent[]): SubagentState {
    const agentId = `${state.runtimeSessionId}:sub:${sourceId}`;
    const existing = this.subagents.get(agentId);
    if (existing) return existing;
    if (this.subagents.size >= MAX_SUBAGENTS) {
      const oldest = this.subagents.keys().next().value;
      if (oldest !== undefined) this.evictSubagent(state, oldest, timestamp, events);
    }
    const child: SubagentState = {
      agentId,
      parentAgentId: state.agentId,
      name: 'Codex subagent',
      status: 'active',
      ...(state.projectId ? { projectId: state.projectId } : {}),
    };
    this.subagents.set(agentId, child);
    this.rememberSubagentSource(state, sourceId, agentId);
    this.push(events, 'agent.started', {
      status: child.status,
      statusProvenance: REPORTED_PROVENANCE,
      name: child.name,
    }, {
      eventId: `agent:${agentId}:started`,
      sourceTimestamp: timestamp,
      projectId: child.projectId,
      runtimeSessionId: agentId,
      agentId,
      parentAgentId: child.parentAgentId,
    }, this.eventContext(state.sourceSessionId));
    return child;
  }

  /**
   * Eviction must not leave a live child dangling or its source ids pointing at
   * a removed agent, so the child is stopped and its mappings are dropped.
   */
  private evictSubagent(
    state: SessionState, agentId: Id, timestamp: Timestamp, events: AdapterEvent[], status: AgentStatus = 'completed',
  ): void {
    const child = this.subagents.get(agentId);
    if (!child) return;
    this.subagents.delete(agentId);
    for (const [key, value] of [...this.subagentSourceIds]) {
      if (value === agentId) this.subagentSourceIds.delete(key);
    }
    if (child.status === 'completed') return;
    this.push(events, 'agent.stopped', {
      status,
      statusProvenance: REPORTED_PROVENANCE,
      name: child.name,
    }, {
      eventId: `agent:${agentId}:stopped`,
      sourceTimestamp: timestamp,
      projectId: child.projectId,
      runtimeSessionId: agentId,
      agentId,
      parentAgentId: child.parentAgentId,
    }, this.eventContext(state.sourceSessionId));
  }

  private setSubagentStatus(
    state: SessionState, sourceSessionId: string, agentId: Id, status: AgentStatus, timestamp: Timestamp, events: AdapterEvent[],
  ): void {
    const child = this.subagents.get(agentId);
    if (!child || child.status === 'completed') return;
    child.status = status;
    const details: EventDetails = {
      eventId: status === 'completed' ? `agent:${agentId}:stopped` : `agent:${agentId}:status:${status}`,
      sourceTimestamp: timestamp,
      projectId: child.projectId,
      runtimeSessionId: agentId,
      agentId,
      parentAgentId: child.parentAgentId,
    };
    const payload = { status, statusProvenance: REPORTED_PROVENANCE, name: child.name };
    if (status === 'completed') {
      this.push(events, 'agent.stopped', payload, details, this.eventContext(sourceSessionId));
    } else {
      this.push(events, 'agent.status', payload, details, this.eventContext(sourceSessionId));
    }
  }

  private resolveSubagent(state: SessionState, sourceId: string): Id | null {
    return this.subagentSourceIds.get(`${state.runtimeSessionId}:${sourceId}`) ?? null;
  }

  private rememberSubagentSource(state: SessionState, sourceId: string, agentId: Id): void {
    const key = `${state.runtimeSessionId}:${sourceId}`;
    this.subagentSourceIds.delete(key);
    this.subagentSourceIds.set(key, agentId);
    while (this.subagentSourceIds.size > MAX_SUBAGENTS * 4) {
      const oldest = this.subagentSourceIds.keys().next().value;
      if (oldest === undefined) break;
      this.subagentSourceIds.delete(oldest);
    }
  }

  private handleMessage(
    state: SessionState, sourceSessionId: string, line: CodexLine, timestamp: Timestamp,
    events: AdapterEvent[], kind: 'prompt' | 'response',
  ): void {
    const messageId = line.itemId ?? `${sourceSessionId}:${kind}:${line.turnId ?? timestamp}`;
    const context = this.eventContext(sourceSessionId);
    if (kind === 'prompt') {
      this.push(events, 'prompt.created', {
        messageId,
        ...(state.model ? { model: state.model } : {}),
      }, {
        eventId: `prompt:${state.runtimeSessionId}:${messageId}`,
        sourceTimestamp: timestamp,
        projectId: state.projectId,
        runtimeSessionId: state.runtimeSessionId,
        agentId: state.agentId,
      }, context);
    } else {
      this.push(events, 'response.completed', {
        messageId,
        ...(state.model ? { model: state.model } : {}),
      }, {
        eventId: `response:${state.runtimeSessionId}:${messageId}:completed`,
        sourceTimestamp: timestamp,
        projectId: state.projectId,
        runtimeSessionId: state.runtimeSessionId,
        agentId: state.agentId,
      }, context);
    }

    if (this.connection?.captureContent && line.text) {
      const key = contentFingerprint(state.runtimeSessionId, kind, messageId, line.text);
      if (this.seenContent.add(key)) {
        this.contentFor(state.runtimeSessionId).appendOrExtend({
          id: `codex:${state.runtimeSessionId}:${kind}:${messageId}`,
          kind,
          observedAt: timestamp,
          text: line.text.slice(0, MAX_MESSAGE_TEXT),
          state: 'complete',
          ...(state.model ? { model: state.model } : {}),
        });
      }
    }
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
    const reason = error instanceof PathDeniedError ? 'A denied source path was skipped' : 'A Codex session log could not be read';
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
    tailers: number; sessions: number; subagents: number; compressedSessions: number; outOfBoundaryLines: number;
    invalidLines: number; readFailures: number; sourceVersion: string | null;
    filesSeen: number; hot: number; cold: number; evicted: number; skipped: number;
    skippedReasons: Record<string, number>; newestIgnoredAgeMs: number | null;
  } {
    const discovery = this.index.diagnostics();
    return {
      tailers: this.tailers.size,
      sessions: this.sessions.size,
      subagents: this.subagents.size,
      compressedSessions: this.compressedPaths.size,
      outOfBoundaryLines: this.outOfBoundaryLines,
      invalidLines: this.invalidLines,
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

export function createCodexAdapter(options: PassiveAdapterOptions = {}): CodexAdapter {
  return new CodexAdapter(options);
}
