import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { CAPABILITY_KEYS } from '@aidash/contracts';
import type {
  Adapter, AdapterBackfill, AdapterCapabilities, AdapterDetection, AdapterEvent, AdapterHealthPayload,
  ConnectionOptions, ConversationPage, EventPayloads, EventType, Id, RuntimeSession, Timestamp, UsagePayload,
} from '@aidash/contracts';
import {
  BoundedContentBuffer, BoundedIdSet, DERIVED_PROVENANCE, REPORTED_PROVENANCE, addUsage, contentFingerprint,
  makeEvent, type EventContext, type EventDetails, type UsageTotals,
} from '../shared/eventSupport.js';
import { IncrementalJsonlTailer, DEFAULT_READ_CHUNK_BYTES, type JsonlPollResult } from '../shared/incrementalJsonl.js';
import { PathDeniedError, PathGuard, type DirectoryCursor } from '../shared/pathGuard.js';
import { createRootGuard, type PassiveAdapterOptions } from '../shared/passiveOptions.js';
import { PollScheduler } from '../shared/pollScheduler.js';
import {
  SUPPORTED_GEMINI_VERSIONS, parseGeminiJsonlRecord, parseGeminiSessionFile, sessionIdFromFilename,
  type GeminiMessage, type GeminiSessionMeta, type GeminiUsageSummary,
} from './parse.js';
import { geminiRoots, qwenRoots, type GeminiPathOptions } from './paths.js';

export { geminiRoots, qwenRoots } from './paths.js';
export type { GeminiPathOptions } from './paths.js';

const MAX_PROJECT_DIRS = 200;
const MAX_FILES = 500;
/** Raw directory entries one discovery pass may examine across every listing. */
const MAX_DISCOVERY_ENTRIES = 16_384;
const MAX_LISTED_SESSIONS = 128;
const MAX_SESSIONS = 256;
const MAX_USAGE_TOTALS = 64;
const MAX_CONTENT_AGENTS = 32;
const MAX_MESSAGE_TEXT = 16_384;
const MAX_MESSAGES_PER_FILE = 10_000;
const MAX_TRACKED_FILE_IDS = 16_384;
const MAX_COUNTED_USAGE = 65_536;
const MAX_JSON_BYTES = 8 * 1024 * 1024;
/** Only files with this name shape are session transcripts; nothing else is statted. */
const SESSION_FILE_PATTERN = /^session-.+\.(?:json|jsonl)$/i;
/** Total source bytes one poll may read; unread files continue on later polls. */
const MAX_POLL_BYTES = 16 * 1024 * 1024;

interface AdapterIdentity {
  id: 'gemini' | 'qwen';
  name: string;
  configDirectory: string;
  errorTitle: string;
  roots: (options: GeminiPathOptions) => string[];
}

const GEMINI_IDENTITY: AdapterIdentity = {
  id: 'gemini',
  name: 'Gemini CLI',
  configDirectory: '.gemini',
  errorTitle: 'Gemini CLI reported an error',
  roots: geminiRoots,
};

const QWEN_IDENTITY: AdapterIdentity = {
  id: 'qwen',
  name: 'Qwen Code',
  configDirectory: '.qwen',
  errorTitle: 'Qwen Code reported an error',
  roots: qwenRoots,
};

interface SessionState {
  runtimeSessionId: Id;
  sourceSessionId: string;
  agentId: Id;
  parentAgentId: Id | null;
  name: string;
  model: string | null;
  announcedModel: string | null;
  startedAt: Timestamp | null;
  lastObservedAt: Timestamp | null;
  startedEmitted: boolean;
}

interface JsonFileState {
  mtimeMs: number;
  size: number;
  /** The file left tracking and must be re-baselined instead of recounted. */
  baselinePending: boolean;
  usageCapped?: boolean;
}

interface FileMeta {
  sourceSessionId: string;
  /** Session metadata only: ids, times, kind and counts. Message text is never retained here. */
  meta: FileSessionMeta;
}

interface FileSessionMeta {
  sessionId: string | null;
  startTime: Timestamp | null;
  lastUpdated: Timestamp | null;
  kind: string | null;
  parentSessionId: string | null;
  messageCount: number;
}

interface UsageObservation {
  inputTokens: boolean;
  outputTokens: boolean;
  cacheReadTokens: boolean;
  cacheWriteTokens: boolean;
  reasoningTokens: boolean;
}

interface UsageState {
  totals: UsageTotals;
  observed: UsageObservation;
}

/** Byte allowance shared by every file read in one poll. */
interface PollBudget {
  remainingBytes: number;
}

type ToolEventType = 'tool.started' | 'tool.completed' | 'tool.failed';

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT';
}

/** Opaque identity for a source-supplied value; the raw string never reaches an id. */
function opaqueId(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

/** Identity used to remember an admitted file; path casing is normalised on Windows. */
function fileIdentity(filePath: string): string {
  return opaqueId(process.platform === 'win32' ? filePath.toLowerCase() : filePath);
}

/**
 * Stable per-message identity used for events and for exactly-once usage accounting.
 *
 * The key is a function of the message and its occurrence index among messages
 * sharing the same identity. Gemini CLI normally gives each message a unique id
 * (occurrence 0 -> opaqueId(id)); some writers (the A2A server under
 * ~/.gemini/tmp) reuse one id for every turn, sometimes with an identical or
 * absent timestamp, so each further occurrence is suffixed with its index. That
 * keeps distinct turns apart while a replay of the same ordered stream still
 * deduplicates, and it never collapses two same-id/same-time messages.
 */
function messageKeyFor(sourceSessionId: string, message: GeminiMessage, occurrence: number): string {
  const id = message.id;
  if (!id) {
    const fallback = `${sourceSessionId}:${message.type}:${message.timestamp ?? ''}`;
    return occurrence === 0 ? opaqueId(fallback) : opaqueId(`${fallback}#${occurrence}`);
  }
  return occurrence === 0 ? opaqueId(id) : opaqueId(`${id}#${occurrence}`);
}

interface OccurrenceEntry {
  message: GeminiMessage;
  /** 0-based index among messages sharing the same id (or type+timestamp when id is absent). */
  occurrence: number;
}

/** Takes the next occurrence index for one message and records it in the ledger. */
function takeOccurrence(counts: Map<string, number>, message: GeminiMessage): number {
  const id = message.id ?? `${message.type}|${message.timestamp ?? ''}`;
  const current = counts.get(id);
  // An existing id keeps counting from where its last occurrence left off.
  if (current !== undefined) {
    counts.set(id, current + 1);
    return current;
  }
  // An unseen id is always a distinct occurrence, never a refused one: at the cap the
  // oldest tracked key gives up its slot, so a later turn of a reused id still counts.
  if (counts.size >= MAX_MESSAGES_PER_FILE) {
    const oldest = counts.keys().next().value;
    if (oldest !== undefined) counts.delete(oldest);
  }
  counts.set(id, 1);
  return 0;
}

/** Assigns each message in one ordered snapshot its occurrence index. */
function withOccurrences(messages: readonly GeminiMessage[], counts: Map<string, number>): OccurrenceEntry[] {
  return messages.map((message) => ({ message, occurrence: takeOccurrence(counts, message) }));
}

function fileMetaFrom(meta: GeminiSessionMeta): FileSessionMeta {
  return {
    sessionId: meta.sessionId,
    startTime: meta.startTime,
    lastUpdated: meta.lastUpdated,
    kind: meta.kind,
    parentSessionId: meta.parentSessionId,
    messageCount: meta.messages?.length ?? 0,
  };
}

function noteObservedUsage(observed: UsageObservation, usage: GeminiUsageSummary): void {
  if (usage.inputTokens !== null) observed.inputTokens = true;
  if (usage.outputTokens !== null) observed.outputTokens = true;
  if (usage.cacheReadTokens !== null) observed.cacheReadTokens = true;
  if (usage.cacheWriteTokens !== null) observed.cacheWriteTokens = true;
  if (usage.reasoningTokens !== null) observed.reasoningTokens = true;
}

function toolEventType(status: string | null): ToolEventType {
  const normalized = status?.toLowerCase() ?? '';
  if (normalized === 'success' || normalized === 'completed' || normalized === 'done') return 'tool.completed';
  if (
    normalized === 'error' || normalized === 'failed' || normalized === 'failure'
    || normalized === 'cancelled' || normalized === 'canceled'
  ) return 'tool.failed';
  return 'tool.started';
}

/** Joins assistant text and its reported thoughts into one buffered response. */
function mergeText(...parts: Array<string | null>): string | null {
  const joined = parts.filter((part): part is string => part !== null && part.length > 0).join('\n');
  return joined.length === 0 ? null : joined;
}

/**
 * Passive read-only Gemini CLI / Qwen Code transcript adapter.
 *
 * Sources: <home>/.gemini/tmp/<projectHash>/chats/session-*.{json,jsonl} and the
 * equivalent .qwen tree. Field mapping follows the documented shapes; message
 * text, thoughts and tool output never enter an event payload. Writes nothing,
 * spawns nothing and opens no sockets.
 *
 * Whole-file JSON is re-read only when mtime or size changed and is capped at
 * 8 MiB (larger files are skipped and counted in diagnostics). JSONL files are
 * tailed from EOF and deduplicated by stable message ids, so a `$set` rewrite
 * never double-counts usage.
 */
class GeminiTranscriptAdapter implements Adapter {
  readonly id: Id;
  readonly name: string;
  readonly supportedVersions: readonly string[] = SUPPORTED_GEMINI_VERSIONS;

  private readonly identity: AdapterIdentity;
  private readonly rootDir: string;
  private readonly discoveryIntervalMs: number;
  private readonly chunkBytes: number;
  private readonly maxFiles: number;
  private readonly guard: PathGuard;
  private readonly tailers = new Map<string, IncrementalJsonlTailer>();
  private readonly jsonFiles = new Map<string, JsonFileState>();
  private readonly fileMeta = new Map<string, FileMeta>();
  private readonly sessions = new Map<Id, SessionState>();
  private readonly usageTotals = new Map<Id, UsageState>();
  private readonly contentByAgent = new Map<Id, BoundedContentBuffer>();
  private readonly seenEvents = new BoundedIdSet(20_000);
  /** Whole-file JSON only, with per-file and aggregate key limits. */
  private readonly countedUsage = new Map<string, Set<string>>();
  private countedUsageSize = 0;
  /** Vendor session ids already claimed by a source file, so a reused id cannot merge sessions. */
  private readonly sessionIdOwners = new Map<string, string>();
  /** Per-runtime-session occurrence counts, so a reused id cannot collapse standalone lines. */
  private readonly messageOccurrences = new Map<Id, Map<string, number>>();
  /** Admitted file identities survive retirement for the duration of the connection. */
  private readonly trackedFileIds = new Set<string>();
  private trackingCapped = false;
  private trackingCappedPending = false;
  /** A whole-file rewrite ledger hit its cap; its usage can never be counted again. */
  private usageLedgerCapped = false;
  private readonly seenContent = new BoundedIdSet(5000);
  private connection: ConnectionOptions | null = null;
  private health: AdapterHealthPayload = { status: 'disconnected', lastEventAt: null };
  private sourceVersion: string | null = null;
  private boundaryMs = Number.NaN;
  private lastDiscoveryAt = 0;
  private rootDenied = false;
  private rootDenialPending = false;
  private projectCursor: DirectoryCursor | null = null;
  private projectPage: readonly string[] = [];
  private projectIndex = 0;
  /** Last file a poll worked on; the next poll resumes after it, so a hot file cannot starve the rest. */
  private rotationCursor: string | null = null;
  private outOfBoundaryMessages = 0;
  private invalidRecords = 0;
  private invalidFiles = 0;
  private oversizeFiles = 0;
  private readFailures = 0;

  constructor(identity: AdapterIdentity, options: PassiveAdapterOptions = {}) {
    this.identity = identity;
    this.id = identity.id;
    this.name = identity.name;
    const pathOptions: GeminiPathOptions = options.homeDir !== undefined
      ? { home: options.homeDir, env: {} }
      : {};
    const roots = identity.roots(pathOptions);
    this.rootDir = roots[0] ?? join(homedir(), identity.configDirectory, 'tmp');
    this.discoveryIntervalMs = Math.max(0, options.discoveryIntervalMs ?? 5000);
    this.chunkBytes = Math.max(1, Math.min(options.chunkBytes ?? DEFAULT_READ_CHUNK_BYTES, MAX_JSON_BYTES));
    this.maxFiles = Math.max(1, Math.min(options.maxTailers ?? MAX_FILES, MAX_FILES));
    this.guard = createRootGuard(this.rootDir, options);
  }

  async detect(signal: AbortSignal): Promise<AdapterDetection> {
    if (signal.aborted) return { detected: false, sourceVersion: null, permissionRequired: false, reason: 'Aborted' };
    try {
      const info = await this.guard.statPath(this.rootDir);
      if (!info.isDirectory()) {
        return {
          detected: false, sourceVersion: this.sourceVersion, permissionRequired: false,
          reason: `${this.name} transcript path is not a directory`,
        };
      }
      return { detected: true, sourceVersion: this.sourceVersion, permissionRequired: false };
    } catch {
      return {
        detected: false, sourceVersion: null, permissionRequired: false,
        reason: `${this.name} transcript directory not found or not readable`,
      };
    }
  }

  async connect(options: ConnectionOptions): Promise<void> {
    if (this.connection && !this.connection.signal.aborted) throw new Error(`${this.name} adapter is already connected`);
    await this.disconnect();
    this.connection = options;
    this.boundaryMs = Date.parse(options.boundary.startedAt);
    this.health = { status: 'connecting', lastEventAt: null };
    await this.discover(true);
    this.lastDiscoveryAt = Date.now();
    if (this.fileCount() > 0) {
      this.health = { status: 'healthy', lastEventAt: null };
    } else if (this.health.reason !== 'root_denied') {
      this.health = { status: 'degraded', lastEventAt: null, reason: `No readable ${this.name} session logs found` };
    }
  }

  async disconnect(): Promise<void> {
    this.connection = null;
    this.tailers.clear();
    this.jsonFiles.clear();
    this.fileMeta.clear();
    this.sessions.clear();
    this.usageTotals.clear();
    this.purgeContent();
    this.seenEvents.clear();
    this.countedUsage.clear();
    this.countedUsageSize = 0;
    this.sessionIdOwners.clear();
    this.messageOccurrences.clear();
    this.trackedFileIds.clear();
    this.trackingCapped = false;
    this.trackingCappedPending = false;
    this.usageLedgerCapped = false;
    this.seenContent.clear();
    this.sourceVersion = null;
    this.boundaryMs = Number.NaN;
    this.lastDiscoveryAt = 0;
    this.rootDenied = false;
    this.rootDenialPending = false;
    await this.resetProjectScan();
    this.rotationCursor = null;
    this.health = { status: 'disconnected', lastEventAt: null };
  }

  async listSessions(): Promise<readonly RuntimeSession[]> {
    const connection = this.connection;
    if (!connection) return [];
    const result: RuntimeSession[] = [];
    const time = (value: Timestamp | null): number => {
      const parsed = value ? Date.parse(value) : Number.NaN;
      return Number.isFinite(parsed) ? parsed : 0;
    };
    const ordered = [...this.sessions.values()].sort(
      (left, right) => time(right.lastObservedAt ?? right.startedAt) - time(left.lastObservedAt ?? left.startedAt),
    );
    for (const state of ordered) {
      if (result.length >= MAX_LISTED_SESSIONS) break;
      result.push({
        id: state.runtimeSessionId,
        workSessionId: connection.workSessionId,
        connectionId: connection.connectionId,
        sourceSessionId: state.sourceSessionId,
        agentIds: [state.agentId],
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
    if (!connection || connection.signal.aborted) throw new Error(`${this.name} adapter is not connected`);
    const scheduler = new PollScheduler();
    return scheduler.start(async () => {
      const events = await this.collect();
      for (const event of events) {
        try {
          onEvent(event);
        } catch {
          // A consumer failure must never break tailing or the coding tool.
        }
      }
      return events.length > 0 ? 'changed' : 'unchanged';
    }, connection.signal);
  }

  getCapabilities(): AdapterCapabilities {
    const supported = new Set<string>([
      'sessions', 'messageContents', 'messageMetadata', 'tokenTotals', 'toolCalls', 'subagents', 'status',
    ]);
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
    const entry = this.usageTotals.get(runtimeSessionId);
    if (!entry) return null;
    const { totals, observed } = entry;
    const state = this.sessions.get(runtimeSessionId);
    return {
      usageMode: 'cumulative',
      inputTokens: observed.inputTokens ? totals.inputTokens : null,
      outputTokens: observed.outputTokens ? totals.outputTokens : null,
      cacheReadTokens: observed.cacheReadTokens ? totals.cacheReadTokens : null,
      cacheWriteTokens: observed.cacheWriteTokens ? totals.cacheWriteTokens : null,
      reasoningTokens: observed.reasoningTokens ? totals.reasoningTokens : null,
      usageKey: runtimeSessionId,
      attribution: 'self',
      ...(state?.model ? { model: state.model } : {}),
    };
  }

  /** Runs one bounded poll. Public for deterministic tests and the supervisor's wiring. */
  async collect(): Promise<readonly AdapterEvent[]> {
    const connection = this.connection;
    if (!connection || connection.signal.aborted) return [];
    const events: AdapterEvent[] = [];

    try {
      const now = Date.now();
      if (now - this.lastDiscoveryAt >= this.discoveryIntervalMs) {
        this.lastDiscoveryAt = now;
        await this.discover(false, events);
      }
      if (this.rootDenialPending) {
        this.rootDenialPending = false;
        this.pushHealth(events, 'degraded', 'root_denied');
      } else if (!this.rootDenied && this.fileCount() === 0) {
        this.pushHealth(events, 'degraded', `No readable ${this.name} session logs found`);
      }
      const budget: PollBudget = { remainingBytes: MAX_POLL_BYTES };
      // One stably ordered list across both formats, walked from a rotating
      // cursor so a file that keeps exhausting the budget cannot starve later
      // JSONL files or the whole-file JSON sessions.
      const filePaths = [...this.tailers.keys(), ...this.jsonFiles.keys()].sort((left, right) =>
        (left < right ? -1 : left > right ? 1 : 0));
      const startIndex = this.nextRotationIndex(filePaths);
      for (let step = 0; step < filePaths.length; step++) {
        if (connection.signal.aborted) break;
        const filePath = filePaths[(startIndex + step) % filePaths.length];
        if (filePath === undefined) continue;
        const tailer = this.tailers.get(filePath);
        if (tailer) {
          // Defer to a later poll when a full chunk no longer fits: the read never
          // crosses the remaining allowance, and the file stays queued.
          if (budget.remainingBytes < this.chunkBytes) break;
          this.rotationCursor = filePath;
          let result: JsonlPollResult;
          try {
            result = await tailer.poll();
          } catch (error) {
            if (isMissingFile(error)) {
              this.tailers.delete(filePath);
              this.fileMeta.delete(filePath);
              this.forgetFile(filePath);
              continue;
            }
            this.noteReadFailure(error, events);
            continue;
          }
          budget.remainingBytes = Math.max(0, budget.remainingBytes - result.bytesRead);
          for (const record of result.records) {
            if (connection.signal.aborted) break;
            this.handleJsonlRecord(filePath, record.value, events);
          }
          continue;
        }
        const state = this.jsonFiles.get(filePath);
        if (!state) continue;
        // A file that no longer fits the remaining allowance keeps the cursor on the
        // previous file, so it leads the next poll and gets the full budget first.
        const consumed = await this.pollJsonFile(filePath, state, events, budget);
        if (!consumed) break;
        this.rotationCursor = filePath;
      }
    } catch (error) {
      this.noteReadFailure(error, events);
    }

    if (events.some((event) => event.type !== 'adapter.health')) {
      this.health = { status: 'healthy', lastEventAt: events.at(-1)?.sourceTimestamp ?? new Date().toISOString() };
    }
    // A recovery reset must not hide a condition that is still true.
    if (this.rootDenied) {
      this.health = { status: 'degraded', lastEventAt: this.health.lastEventAt, reason: 'root_denied' };
    }
    if (this.trackingCappedPending) {
      this.trackingCappedPending = false;
      this.health = { status: 'degraded', lastEventAt: this.health.lastEventAt, reason: 'tracking_capped' };
      this.pushHealth(events, 'degraded', 'tracking_capped');
    }
    if (this.trackingCapped) {
      this.health = { status: 'degraded', lastEventAt: this.health.lastEventAt, reason: 'tracking_capped' };
    }
    return events;
  }

  private fileCount(): number {
    return this.tailers.size + this.jsonFiles.size;
  }

  /** Index of the file after the rotation cursor, wrapping to the start. */
  private nextRotationIndex(filePaths: readonly string[]): number {
    if (filePaths.length === 0 || this.rotationCursor === null) return 0;
    const index = filePaths.indexOf(this.rotationCursor);
    return index === -1 ? 0 : (index + 1) % filePaths.length;
  }

  private async discover(seedAtEnd: boolean, events?: AdapterEvent[]): Promise<void> {
    const { files, completed } = await this.discoverFiles(events);
    for (const filePath of files) {
      if (this.tailers.has(filePath) || this.jsonFiles.has(filePath)) continue;
      if (this.fileCount() >= this.maxFiles) break;
      const fileId = fileIdentity(filePath);
      const rebaseline = this.trackedFileIds.has(fileId);
      if (!rebaseline && this.trackedFileIds.size >= MAX_TRACKED_FILE_IDS) {
        this.noteTrackingCapped();
        continue;
      }
      if (filePath.toLowerCase().endsWith('.jsonl')) {
        const tailer = new IncrementalJsonlTailer(filePath, this.guard, this.chunkBytes);
        try {
          // A file dropped from tracking is seeded at EOF so its existing rows are
          // never replayed; a new file is tailed from the start.
          await tailer.seed(seedAtEnd || rebaseline);
          this.tailers.set(filePath, tailer);
        } catch (error) {
          this.noteReadFailure(error, events);
          continue;
        }
      } else {
        this.jsonFiles.set(filePath, { mtimeMs: -1, size: -1, baselinePending: rebaseline });
      }
      this.trackedFileIds.add(fileId);
    }
    if (completed) this.pruneTrackedFileIds();
  }

  /**
   * Drops identities of files that left tracking after a full discovery pass, so the
   * identity cap counts live files and a tree that shrank lifts tracking_capped.
   */
  private pruneTrackedFileIds(): void {
    // Retired identities are kept while there is room: they stop a rediscovered file
    // from replaying its usage. Pruning only matters once the cap is reached.
    if (this.trackedFileIds.size < MAX_TRACKED_FILE_IDS && !this.trackingCapped) return;
    const live = new Set<string>();
    for (const filePath of this.tailers.keys()) live.add(fileIdentity(filePath));
    for (const filePath of this.jsonFiles.keys()) live.add(fileIdentity(filePath));
    for (const identity of this.trackedFileIds) {
      if (!live.has(identity)) this.trackedFileIds.delete(identity);
    }
    if (this.trackedFileIds.size < MAX_TRACKED_FILE_IDS && this.countedUsageSize < MAX_COUNTED_USAGE
      && !this.usageLedgerCapped) {
      this.trackingCapped = false;
      this.trackingCappedPending = false;
    }
  }

  /**
   * Bounded discovery through the PathGuard: the root is validated with a
   * stat, then only immediate children are listed with a raw-entry cap. Links
   * are rejected by the guard, so no walker ever opens a directory itself.
   *
   * One pass examines at most MAX_DISCOVERY_ENTRIES raw entries and starts at
   * the project after the previous pass's cursor, so a wide projects directory
   * can never starve the project hashes that come after it. `completed` reports
   * that the projects directory was walked to its end in this pass.
   */
  private async discoverFiles(events?: AdapterEvent[]): Promise<{ files: string[]; completed: boolean }> {
    const connection = this.connection;
    const files: string[] = [];
    let remaining = MAX_DISCOVERY_ENTRIES;
    const stale = (): boolean => this.connection !== connection || connection?.signal.aborted === true;
    try {
      const rootInfo = await this.guard.statPath(this.rootDir);
      if (stale()) return { files, completed: false };
      if (!rootInfo.isDirectory()) {
        await this.resetProjectScan();
        this.clearRootDenial();
        return { files, completed: false };
      }
      if (this.projectIndex >= this.projectPage.length) {
        const cursor = this.projectCursor ?? await this.guard.openDirectoryCursor(this.rootDir, MAX_PROJECT_DIRS);
        if (stale()) {
          // Never leave a closed cursor behind for a later pass to close again.
          this.projectCursor = null;
          await cursor.close();
          return { files, completed: false };
        }
        this.projectCursor = cursor;
        const page = await cursor.read(MAX_PROJECT_DIRS);
        if (!page.truncated) {
          this.projectCursor = null;
          await cursor.close();
        }
        if (stale()) return { files, completed: false };
        this.projectPage = page.children;
        this.projectIndex = 0;
        remaining -= MAX_PROJECT_DIRS;
      }
    } catch (error) {
      if (stale()) return { files, completed: false };
      await this.resetProjectScan();
      if (error instanceof PathDeniedError) this.reportRootDenied();
      else {
        this.clearRootDenial();
        if (!isMissingFile(error)) this.noteReadFailure(error, events);
      }
      return { files, completed: false };
    }
    this.clearRootDenial();

    while (this.projectIndex < this.projectPage.length && remaining > 0 && files.length < MAX_FILES) {
      if (stale()) return { files: [], completed: false };
      const projectDir = this.projectPage[this.projectIndex++];
      if (projectDir === undefined) continue;
      let projectInfo: Stats;
      try {
        projectInfo = await this.guard.statPath(projectDir);
      } catch {
        continue;
      }
      if (!projectInfo.isDirectory()) continue;
      const cap = Math.min(remaining, MAX_FILES);
      remaining -= await this.listChatFiles(projectDir, files, cap);
    }
    if (stale()) return { files: [], completed: false };
    const completed = this.projectIndex >= this.projectPage.length && this.projectCursor === null;
    return { files, completed };
  }

  private async resetProjectScan(): Promise<void> {
    const cursor = this.projectCursor;
    this.projectCursor = null;
    this.projectPage = [];
    this.projectIndex = 0;
    await cursor?.close().catch(() => undefined);
  }

  /**
   * Lists `session-*.json[l]` files of one project through the guard, bounded by
   * `cap` raw entries. Returns the raw-entry allowance consumed so the caller can
   * share it across projects. Only name-matched candidates are statted.
   */
  private async listChatFiles(projectDir: string, files: string[], cap: number): Promise<number> {
    const chatsDir = join(projectDir, 'chats');
    try {
      const chatsInfo = await this.guard.statPath(chatsDir);
      if (!chatsInfo.isDirectory()) return 0;
    } catch {
      return 0;
    }

    let chatEntries: readonly string[];
    try {
      chatEntries = await this.guard.listDirectory(chatsDir, cap);
    } catch {
      return 0;
    }

    for (const filePath of chatEntries) {
      if (files.length >= MAX_FILES) break;
      if (!SESSION_FILE_PATTERN.test(basename(filePath))) continue;
      try {
        const fileInfo = await this.guard.statPath(filePath);
        if (!fileInfo.isFile()) continue;
      } catch {
        continue;
      }
      if (!files.includes(filePath)) files.push(filePath);
    }
    return chatEntries.length;
  }

  /**
   * Reads one whole-file JSON session. Returns false when the file did not fit
   * into the remaining poll budget, so the caller must not rotate past it.
   */
  private async pollJsonFile(
    filePath: string,
    state: JsonFileState,
    events: AdapterEvent[],
    budget: PollBudget,
  ): Promise<boolean> {
    let info: Stats;
    try {
      info = await this.guard.statFile(filePath);
    } catch (error) {
      if (isMissingFile(error)) {
        this.jsonFiles.delete(filePath);
        this.fileMeta.delete(filePath);
        this.forgetFile(filePath);
        return true;
      }
      this.noteReadFailure(error, events);
      return true;
    }

    if (info.size > MAX_JSON_BYTES) {
      if (state.size !== info.size || state.mtimeMs !== info.mtimeMs) this.oversizeFiles++;
      state.size = info.size;
      state.mtimeMs = info.mtimeMs;
      return true;
    }
    if (state.size === info.size && state.mtimeMs === info.mtimeMs) return true;
    // Defer to a later poll without recording the identity; the change is retried.
    if (info.size > budget.remainingBytes) return false;

    let text: string | null;
    try {
      text = await this.readWholeFile(filePath, info.size);
    } catch (error) {
      this.noteReadFailure(error, events);
      return true;
    }
    budget.remainingBytes = Math.max(0, budget.remainingBytes - info.size);
    // A file that changed under the reader is retried on the next poll.
    if (text === null) return true;
    state.size = info.size;
    state.mtimeMs = info.mtimeMs;

    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      this.invalidFiles++;
      return true;
    }
    const meta = parseGeminiSessionFile(parsed);
    if (!meta) {
      this.invalidFiles++;
      return true;
    }
    if (state.baselinePending) {
      state.baselinePending = false;
      // Rediscovered after leaving tracking: remember the usage it already reports so
      // the rewrite is never counted, and publish none of its historical messages.
      const fileMeta = this.rememberFileMeta(filePath, meta);
      const session = this.ensureSession(fileMeta.sourceSessionId, fileMeta.meta);
      if (meta.messages) this.markUsageCounted(filePath, session, meta.messages);
      return true;
    }
    // Only metadata survives this call; the parsed messages are handled once and dropped.
    const fileMeta = this.rememberFileMeta(filePath, meta);
    const session = this.ensureSession(fileMeta.sourceSessionId, fileMeta.meta);
    this.applyMeta(session, fileMeta.meta, events);
    if (meta.messages) this.handleMessages(session, meta.messages, filePath, events);
    return true;
  }

  private async readWholeFile(filePath: string, size: number): Promise<string | null> {
    const handle = await this.guard.openReadOnly(filePath);
    try {
      const buffer = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        const result = await handle.read(buffer, offset, size - offset, offset);
        if (result.bytesRead <= 0) break;
        offset += result.bytesRead;
      }
      if (offset !== size) return null;
      return buffer.toString('utf8');
    } finally {
      await handle.close();
    }
  }

  private handleJsonlRecord(filePath: string, value: unknown, events: AdapterEvent[]): void {
    const record = parseGeminiJsonlRecord(value);
    if (!record) {
      this.invalidRecords++;
      return;
    }

    if (record.kind === 'metadata') {
      const fileMeta = this.rememberFileMeta(filePath, record.meta);
      const session = this.ensureSession(fileMeta.sourceSessionId, fileMeta.meta);
      // A header starts (or restarts, after truncation) this file's ordered stream.
      this.messageCounts(session).clear();
      this.applyMeta(session, fileMeta.meta, events);
      if (record.meta.messages) this.handleMessages(session, record.meta.messages, filePath, events);
      return;
    }

    const known = this.fileMeta.get(filePath);
    const sourceSessionId = known?.sourceSessionId ?? sessionIdFromFilename(filePath);
    const session = this.ensureSession(sourceSessionId, known?.meta ?? null);

    if (record.kind === 'replace') {
      if (record.lastUpdated) this.observeLastUpdated(session, record.lastUpdated);
      this.handleMessages(session, record.messages, filePath, events);
      return;
    }
    // A standalone line continues the stream the last snapshot left behind.
    const occurrence = takeOccurrence(this.messageCounts(session), record.message);
    this.handleMessage(session, record.message, filePath, events, occurrence);
  }

  /**
   * Stores only the session metadata for a file; parsed message objects (and the
   * prompt/response text they carry) are never kept beyond the current poll.
   */
  private rememberFileMeta(filePath: string, meta: GeminiSessionMeta): FileMeta {
    const existing = this.fileMeta.get(filePath);
    const fileMeta: FileMeta = {
      sourceSessionId: this.resolveSourceSessionId(filePath, meta.sessionId, existing?.sourceSessionId),
      meta: fileMetaFrom(meta),
    };
    this.fileMeta.set(filePath, fileMeta);
    return fileMeta;
  }

  /**
   * A vendor session id is trusted only while one source file owns it. Gemini's
   * A2A recorder writes every run with the same sessionId, so a repeated id is
   * scoped to the file that reported it; the file hash keeps the disambiguated
   * id opaque and stable across polls.
   */
  private resolveSourceSessionId(
    filePath: string, metaSessionId: string | null, existing: string | undefined,
  ): string {
    if (metaSessionId === null && existing !== undefined) return existing;
    const fileKey = fileIdentity(filePath);
    const candidate = metaSessionId ?? existing ?? sessionIdFromFilename(filePath);
    const owner = this.sessionIdOwners.get(candidate);
    if (owner === undefined) {
      if (this.sessionIdOwners.size >= MAX_TRACKED_FILE_IDS) return `${candidate}#${fileKey}`;
      this.sessionIdOwners.set(candidate, fileKey);
      return candidate;
    }
    return owner === fileKey ? candidate : `${candidate}#${fileKey}`;
  }

  /** Per-runtime-session occurrence counts; bounded like the session map. */
  private messageCounts(state: SessionState): Map<string, number> {
    let counts = this.messageOccurrences.get(state.runtimeSessionId);
    if (!counts) {
      if (this.messageOccurrences.size >= MAX_SESSIONS) {
        const oldest = this.messageOccurrences.keys().next().value;
        if (oldest !== undefined) this.messageOccurrences.delete(oldest);
      }
      counts = new Map();
      this.messageOccurrences.set(state.runtimeSessionId, counts);
    }
    return counts;
  }

  /** Message keys are a pure function of the message and its occurrence in the snapshot. */
  private messageKeyFor(state: SessionState, message: GeminiMessage, occurrence: number): string {
    return messageKeyFor(state.sourceSessionId, message, occurrence);
  }

  private ensureSession(sourceSessionId: string, meta: FileSessionMeta | null): SessionState {
    const connection = this.connection;
    if (!connection) throw new Error('not connected');
    const runtimeSessionId = `${this.id}:${connection.connectionId}:${opaqueId(sourceSessionId)}`;

    let state = this.sessions.get(runtimeSessionId);
    if (!state) {
      if (this.sessions.size >= MAX_SESSIONS) {
        const oldest = this.sessions.keys().next().value;
        if (oldest !== undefined) this.sessions.delete(oldest);
      }
      const parentSourceId = meta?.parentSessionId ?? null;
      const isSubagent = parentSourceId !== null && meta?.kind !== 'main';
      state = {
        runtimeSessionId,
        sourceSessionId,
        agentId: runtimeSessionId,
        parentAgentId: isSubagent
          ? `${this.id}:${connection.connectionId}:${opaqueId(parentSourceId)}`
          : null,
        name: isSubagent ? `${this.name} subagent` : this.name,
        model: null,
        announcedModel: null,
        startedAt: meta?.startTime ?? null,
        lastObservedAt: meta?.lastUpdated ?? null,
        startedEmitted: false,
      };
      this.sessions.set(runtimeSessionId, state);
    }
    return state;
  }

  private applyMeta(state: SessionState, meta: FileSessionMeta, events: AdapterEvent[]): void {
    if (meta.startTime) this.noteStartedAt(state, meta.startTime);
    if (meta.lastUpdated) this.observeLastUpdated(state, meta.lastUpdated);
    if (meta.parentSessionId && meta.kind !== 'main' && state.parentAgentId === null) {
      const connection = this.connection;
      if (connection) {
        state.parentAgentId = `${this.id}:${connection.connectionId}:${opaqueId(meta.parentSessionId)}`;
        state.name = `${this.name} subagent`;
      }
    }
    if (meta.startTime && this.withinBoundary(meta.startTime)) {
      this.startAgent(state, meta.startTime, events);
    }
  }

  private handleMessages(
    state: SessionState,
    messages: readonly GeminiMessage[],
    filePath: string,
    events: AdapterEvent[],
  ): void {
    const bounded = messages.length > MAX_MESSAGES_PER_FILE ? messages.slice(-MAX_MESSAGES_PER_FILE) : messages;
    // A snapshot is a complete ordered list: restart its counts so a replay maps to
    // the same keys. Standalone lines continue from the last snapshot's counts.
    const counts = this.messageCounts(state);
    counts.clear();
    for (const { message, occurrence } of withOccurrences(bounded, counts)) {
      if (this.connection?.signal.aborted) break;
      this.handleMessage(state, message, filePath, events, occurrence);
    }
  }

  private handleMessage(
    state: SessionState, message: GeminiMessage, filePath: string, events: AdapterEvent[], occurrence: number,
  ): void {
    const timestamp = message.timestamp;
    if (!timestamp || !this.withinBoundary(timestamp)) {
      this.outOfBoundaryMessages++;
      return;
    }

    this.noteStartedAt(state, timestamp);
    this.observeLastUpdated(state, timestamp);
    if (message.model) state.model = message.model;
    this.startAgent(state, timestamp, events);
    this.announceModel(state, timestamp, events);

    // Source ids never reach an id string directly: the message key is a digest.
    const messageKey = this.messageKeyFor(state, message, occurrence);
    if (message.type === 'user') {
      this.handlePrompt(state, message, messageKey, timestamp, events);
    } else if (message.type === 'gemini') {
      this.handleResponse(state, message, messageKey, timestamp, filePath, events);
    } else if (message.type === 'error') {
      this.handleError(state, messageKey, timestamp, events);
    }
  }

  private startAgent(state: SessionState, timestamp: Timestamp, events: AdapterEvent[]): void {
    if (state.startedEmitted) return;
    state.startedEmitted = true;
    if (state.startedAt === null) state.startedAt = timestamp;
    if (state.model) state.announcedModel = state.model;
    this.push(events, 'agent.started', {
      status: 'active',
      statusProvenance: state.parentAgentId ? DERIVED_PROVENANCE : REPORTED_PROVENANCE,
      name: state.name,
      ...(state.model ? { model: state.model } : {}),
    }, {
      eventId: `agent:${state.runtimeSessionId}:started`,
      sourceTimestamp: timestamp,
      runtimeSessionId: state.runtimeSessionId,
      agentId: state.agentId,
      ...(state.parentAgentId ? { parentAgentId: state.parentAgentId } : {}),
    }, this.eventContext(state.sourceSessionId));
  }

  private announceModel(state: SessionState, timestamp: Timestamp, events: AdapterEvent[]): void {
    const model = state.model;
    if (!model || !state.startedEmitted || state.announcedModel === model) return;
    state.announcedModel = model;
    this.push(events, 'agent.status', {
      status: 'active',
      statusProvenance: state.parentAgentId ? DERIVED_PROVENANCE : REPORTED_PROVENANCE,
      name: state.name,
      model,
    }, {
      eventId: `agent:${state.runtimeSessionId}:model:${opaqueId(model)}`,
      sourceTimestamp: timestamp,
      runtimeSessionId: state.runtimeSessionId,
      agentId: state.agentId,
      ...(state.parentAgentId ? { parentAgentId: state.parentAgentId } : {}),
    }, this.eventContext(state.sourceSessionId));
  }

  private handlePrompt(
    state: SessionState, message: GeminiMessage, messageKey: string, timestamp: Timestamp, events: AdapterEvent[],
  ): void {
    const model = message.model ?? state.model;
    this.push(events, 'prompt.created', {
      messageId: messageKey,
      ...(model ? { model } : {}),
    }, {
      eventId: `prompt:${state.runtimeSessionId}:${messageKey}`,
      sourceTimestamp: timestamp,
      runtimeSessionId: state.runtimeSessionId,
      agentId: state.agentId,
      ...(state.parentAgentId ? { parentAgentId: state.parentAgentId } : {}),
    }, this.eventContext(state.sourceSessionId));

    if (this.connection?.captureContent && message.content) {
      this.capture(state, 'prompt', messageKey, message.content, timestamp, model);
    }
  }

  private handleResponse(
    state: SessionState,
    message: GeminiMessage,
    messageKey: string,
    timestamp: Timestamp,
    filePath: string,
    events: AdapterEvent[],
  ): void {
    const model = message.model ?? state.model;
    this.push(events, 'response.completed', {
      messageId: messageKey,
      ...(model ? { model } : {}),
    }, {
      eventId: `response:${state.runtimeSessionId}:${messageKey}:completed`,
      sourceTimestamp: timestamp,
      runtimeSessionId: state.runtimeSessionId,
      agentId: state.agentId,
      ...(state.parentAgentId ? { parentAgentId: state.parentAgentId } : {}),
    }, this.eventContext(state.sourceSessionId));

    const tokens = message.tokens;
    const usageKey = `${this.id}:${opaqueId(state.sourceSessionId)}:${messageKey}`;
    // Only whole-file rewrites need a separate usage ledger. JSONL uses the
    // tailer's offset and shared event IDs, including for repeated snapshots.
    if (tokens && this.rememberUsageKey(filePath, messageKey)) {
      const emitted = this.push(events, 'metric.usage', {
        usageMode: 'delta',
        inputTokens: tokens.inputTokens,
        outputTokens: tokens.outputTokens,
        cacheReadTokens: tokens.cacheReadTokens,
        cacheWriteTokens: tokens.cacheWriteTokens,
        reasoningTokens: tokens.reasoningTokens,
        usageKey,
        attribution: 'self',
        ...(model ? { model } : {}),
      }, {
        eventId: `usage:${state.runtimeSessionId}:${messageKey}`,
        sourceTimestamp: timestamp,
        runtimeSessionId: state.runtimeSessionId,
        agentId: state.agentId,
        ...(state.parentAgentId ? { parentAgentId: state.parentAgentId } : {}),
      }, this.eventContext(state.sourceSessionId));

      if (emitted) {
        const entry = this.usageTotals.get(state.runtimeSessionId) ?? {
          totals: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
          observed: {
            inputTokens: false, outputTokens: false, cacheReadTokens: false, cacheWriteTokens: false,
            reasoningTokens: false,
          },
        };
        addUsage(entry.totals, tokens);
        noteObservedUsage(entry.observed, tokens);
        this.rememberUsage(state.runtimeSessionId, entry);

        if (tokens.totalTokens !== null) {
          this.push(events, 'metric.context', { usedTokens: tokens.totalTokens, maxTokens: null }, {
            eventId: `context:${state.runtimeSessionId}:${messageKey}`,
            sourceTimestamp: timestamp,
            runtimeSessionId: state.runtimeSessionId,
            agentId: state.agentId,
            ...(state.parentAgentId ? { parentAgentId: state.parentAgentId } : {}),
            quality: 'derived',
          }, this.eventContext(state.sourceSessionId));
        }
      }
    }

    message.toolCalls.forEach((call, index) => {
      this.recordTool(
        state, call.id ?? `${messageKey}:tool:${index}`, call.name, call.status, call.timestamp, timestamp, events,
      );
    });

    if (this.connection?.captureContent) {
      const responseText = mergeText(message.content, message.thoughts);
      if (responseText) this.capture(state, 'response', messageKey, responseText, timestamp, model);
    }
  }

  private handleError(state: SessionState, messageKey: string, timestamp: Timestamp, events: AdapterEvent[]): void {
    const alertId = `alert:${state.runtimeSessionId}:error:${messageKey}`;
    this.push(events, 'alert.raised', {
      alertId,
      ruleId: `${this.id}:session-error`,
      title: this.identity.errorTitle,
    }, {
      eventId: alertId,
      sourceTimestamp: timestamp,
      runtimeSessionId: state.runtimeSessionId,
      agentId: state.agentId,
      ...(state.parentAgentId ? { parentAgentId: state.parentAgentId } : {}),
      severity: 'warning',
    }, this.eventContext(state.sourceSessionId));
  }

  private recordTool(
    state: SessionState,
    invocationId: string,
    tool: string,
    status: string | null,
    callTimestamp: Timestamp | null,
    parentTimestamp: Timestamp,
    events: AdapterEvent[],
  ): void {
    const type = toolEventType(status);
    const suffix = type === 'tool.started' ? 'started' : type === 'tool.completed' ? 'completed' : 'failed';
    // A call that carries its own timestamp is published at that time only: one that
    // happened before the boundary belongs to an earlier session and is dropped, never
    // re-stamped with the parent message's newer time.
    let sourceTimestamp: Timestamp;
    if (callTimestamp !== null) {
      if (!this.withinBoundary(callTimestamp)) return;
      sourceTimestamp = callTimestamp;
    } else {
      sourceTimestamp = this.withinBoundary(parentTimestamp)
        ? parentTimestamp
        : (state.lastObservedAt ?? parentTimestamp);
    }
    const invocationKey = opaqueId(invocationId);
    const payload: EventPayloads['tool.completed'] = { tool, invocationId: invocationKey };
    const details: EventDetails = {
      eventId: `tool:${state.runtimeSessionId}:${invocationKey}:${suffix}`,
      sourceTimestamp,
      runtimeSessionId: state.runtimeSessionId,
      agentId: state.agentId,
      ...(state.parentAgentId ? { parentAgentId: state.parentAgentId } : {}),
      correlationId: `${this.id}:${opaqueId(state.sourceSessionId)}:${invocationKey}`,
      severity: type === 'tool.failed' ? 'warning' : 'info',
    };
    const context = this.eventContext(state.sourceSessionId);
    if (type === 'tool.completed') this.push(events, 'tool.completed', payload, details, context);
    else if (type === 'tool.failed') this.push(events, 'tool.failed', payload, details, context);
    else this.push(events, 'tool.started', payload, details, context);
  }

  private capture(
    state: SessionState,
    kind: 'prompt' | 'response',
    messageId: string,
    text: string,
    timestamp: Timestamp,
    model: string | null,
  ): void {
    if (!this.connection?.captureContent) return;
    const key = contentFingerprint(state.runtimeSessionId, kind, messageId, text);
    if (!this.seenContent.add(key)) return;
    this.contentFor(state.runtimeSessionId).appendOrExtend({
      id: `${state.runtimeSessionId}:${kind}:${messageId}`,
      kind,
      observedAt: timestamp,
      text: text.slice(0, MAX_MESSAGE_TEXT),
      state: 'complete',
      ...(model ? { model } : {}),
    });
  }

  private rememberUsage(runtimeSessionId: Id, entry: UsageState): void {
    if (!this.usageTotals.has(runtimeSessionId) && this.usageTotals.size >= MAX_USAGE_TOTALS) {
      const oldest = this.usageTotals.keys().next().value;
      if (oldest !== undefined) this.usageTotals.delete(oldest);
    }
    this.usageTotals.set(runtimeSessionId, entry);
  }

  private rememberUsageKey(filePath: string, key: string): boolean {
    const state = this.jsonFiles.get(filePath);
    if (!state) return true;
    if (state.usageCapped) return false;
    let counted = this.countedUsage.get(filePath);
    if (counted?.has(key)) return false;
    if (this.countedUsageSize >= MAX_COUNTED_USAGE || (counted?.size ?? 0) >= MAX_MESSAGES_PER_FILE) {
      // Continuing without a complete ledger could replay counters on rewrites.
      state.usageCapped = true;
      this.usageLedgerCapped = true;
      this.noteTrackingCapped();
      return false;
    }
    if (!counted) {
      counted = new Set<string>();
      this.countedUsage.set(filePath, counted);
    }
    counted.add(key);
    this.countedUsageSize++;
    return true;
  }

  /** Records the usage a re-baselined file already reports without emitting it. */
  private markUsageCounted(
    filePath: string, session: SessionState, messages: readonly GeminiMessage[],
  ): void {
    // Occurrence indices are derived over the same tail window the live path
    // publishes, so a message maps to the identical key on both paths.
    const bounded = messages.length > MAX_MESSAGES_PER_FILE ? messages.slice(-MAX_MESSAGES_PER_FILE) : messages;
    const counts = this.messageCounts(session);
    counts.clear();
    for (const { message, occurrence } of withOccurrences(bounded, counts)) {
      if (this.jsonFiles.get(filePath)?.usageCapped) break;
      if (!message.timestamp || !this.withinBoundary(message.timestamp)) continue;
      const messageKey = this.messageKeyFor(session, message, occurrence);
      if (message.type !== 'gemini' || !message.tokens) continue;
      this.rememberUsageKey(filePath, messageKey);
    }
  }

  /** Drops active usage keys. The admitted identity remains reserved for re-baselining. */
  private forgetFile(filePath: string): void {
    this.countedUsageSize -= this.countedUsage.get(filePath)?.size ?? 0;
    this.countedUsage.delete(filePath);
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

  private noteStartedAt(state: SessionState, timestamp: Timestamp): void {
    const parsed = Date.parse(timestamp);
    if (!Number.isFinite(parsed)) return;
    if (state.startedAt === null || parsed < Date.parse(state.startedAt)) state.startedAt = timestamp;
  }

  private observeLastUpdated(state: SessionState, timestamp: Timestamp): void {
    const parsed = Date.parse(timestamp);
    if (!Number.isFinite(parsed)) return;
    if (state.lastObservedAt === null || parsed > Date.parse(state.lastObservedAt)) state.lastObservedAt = timestamp;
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
    const reason = error instanceof PathDeniedError
      ? 'A denied source path was skipped'
      : `A ${this.name} session log could not be read`;
    this.health = { status: 'degraded', lastEventAt: this.health.lastEventAt, reason };
    if (events) this.pushHealth(events, 'degraded', reason);
  }

  /** A denied transcript root is skipped; the reason is fixed and never contains a path. */
  private reportRootDenied(): void {
    if (this.rootDenied) return;
    this.rootDenied = true;
    this.rootDenialPending = true;
    this.readFailures++;
    this.health = { status: 'degraded', lastEventAt: this.health.lastEventAt, reason: 'root_denied' };
  }

  private clearRootDenial(): void {
    this.rootDenied = false;
    this.rootDenialPending = false;
    if (this.health.reason === 'root_denied') {
      // Recovery must not claim "nothing readable" while files are still tracked.
      const { lastEventAt } = this.health;
      this.health = this.fileCount() > 0
        ? { status: 'healthy', lastEventAt }
        : { status: 'degraded', lastEventAt, reason: `No readable ${this.name} session logs found` };
    }
  }

  /** The file or usage ledger reached its cap; reported once instead of silently stopping. */
  private noteTrackingCapped(): void {
    if (this.trackingCapped) return;
    this.trackingCapped = true;
    this.trackingCappedPending = true;
  }

  private pushHealth(events: AdapterEvent[], status: AdapterHealthPayload['status'], reason: string): void {
    const connection = this.connection;
    if (!connection) return;
    // The fixed reason is part of the identity so two different reasons reported at
    // the same read-failure count never collide; tracking_capped stays once per
    // connection and is queued only on the transition.
    const key = reason === 'tracking_capped' ? reason : `${this.readFailures}:${opaqueId(reason)}`;
    this.push(events, 'adapter.health', { status, lastEventAt: this.health.lastEventAt, reason }, {
      eventId: `health:${this.id}:${connection.connectionId}:${key}`,
      severity: status === 'failed' ? 'critical' : 'warning',
    }, this.eventContext(null));
  }

  /** Diagnostics without exposing paths or content. */
  getDiagnostics(): {
    files: number; jsonlFiles: number; jsonFiles: number; sessions: number; outOfBoundaryMessages: number;
    invalidRecords: number; invalidFiles: number; oversizeFiles: number; readFailures: number;
    sourceVersion: string | null;
  } {
    return {
      files: this.fileCount(),
      jsonlFiles: this.tailers.size,
      jsonFiles: this.jsonFiles.size,
      sessions: this.sessions.size,
      outOfBoundaryMessages: this.outOfBoundaryMessages,
      invalidRecords: this.invalidRecords,
      invalidFiles: this.invalidFiles,
      oversizeFiles: this.oversizeFiles,
      readFailures: this.readFailures,
      sourceVersion: this.sourceVersion,
    };
  }
}

export class GeminiAdapter extends GeminiTranscriptAdapter {
  constructor(options: PassiveAdapterOptions = {}) {
    super(GEMINI_IDENTITY, options);
  }
}

export class QwenAdapter extends GeminiTranscriptAdapter {
  constructor(options: PassiveAdapterOptions = {}) {
    super(QWEN_IDENTITY, options);
  }
}

export function createGeminiAdapter(options: PassiveAdapterOptions = {}): GeminiAdapter {
  return new GeminiAdapter(options);
}

export function createQwenAdapter(options: PassiveAdapterOptions = {}): QwenAdapter {
  return new QwenAdapter(options);
}
