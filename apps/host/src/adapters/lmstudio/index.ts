import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { CAPABILITY_KEYS } from '@aidash/contracts';
import type {
  Adapter, AdapterBackfill, AdapterCapabilities, AdapterDetection, AdapterEvent, AdapterHealthPayload,
  ConnectionOptions, ConversationPage, EventPayloads, EventType, Id, RuntimeSession, Timestamp, UsagePayload,
} from '@aidash/contracts';
import {
  BoundedContentBuffer, BoundedIdSet, addUsage, makeEvent,
  type EventContext, type EventDetails, type UsageTotals,
} from '../shared/eventSupport.js';
import { PathDeniedError, PathGuard } from '../shared/pathGuard.js';
import type { PassiveAdapterOptions } from '../shared/passiveOptions.js';
import { PollScheduler } from '../shared/pollScheduler.js';
import {
  LM_STUDIO_CONVERSATION_SUFFIX, baselineStatsMasks, latestActivityMs, parseConversation, responseText, stepBit,
  type LmStudioConversation,
} from './parse.js';
import { lmStudioRoots } from './paths.js';

const MAX_DIRECTORY_ENTRIES = 1024;
const MAX_DISCOVERY_ENTRIES = 16_384;
const MAX_CACHED_DIRECTORIES = 512;
/** Aggregate child entries kept across every cached directory. */
const MAX_CACHED_CHILD_ENTRIES = 16_384;
const DIRECTORY_CHILD_CACHE_MS = 60_000;
const MAX_FILES = 500;
const MAX_LISTED_SESSIONS = 128;
const MAX_SESSIONS = 256;
/** Pending directories the resumable discovery walk may keep between passes. */
const MAX_DISCOVERY_STACK_ENTRIES = 4096;
const MAX_BASELINES = 512;
const MAX_TRACKED_TURNS = 65_536;
const MAX_TRACKED_FILE_IDS = 16_384;
const MAX_COUNTED_VERSIONS = 65_536;
const MAX_COUNTED_VERSIONS_PER_FILE = 1024;
const MAX_USAGE_TOTALS = 64;
const MAX_CONTENT_AGENTS = 32;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
/** Shared read allowance for one poll; files beyond it are deferred to later polls. */
const MAX_POLL_READ_BYTES = 16 * 1024 * 1024;
const DEFAULT_READ_CHUNK_BYTES = 65_536;
const DEFAULT_DISCOVERY_INTERVAL_MS = 5000;
const MAX_DEPTH = 8;
/** Bounded effort spent at connect() to learn which steps predate the boundary. */
const MAX_SEED_FILES = 50;
const MAX_SEED_BYTES = 32 * 1024 * 1024;

/** Chat name, system prompt and message text never appear in an agent name. */
const AGENT_NAME = 'LM Studio';

interface FileState {
  fileId: string;
  mtimeMs: number;
  size: number;
  /** The document existed at connect but its boundary shape has not been read yet. */
  baselinePending: boolean;
  rebaseline: boolean;
}

interface SessionState {
  runtimeSessionId: Id;
  sourceSessionId: string;
  agentId: Id;
  model: string | null;
  announcedModel: string | null;
  startedAt: Timestamp | null;
  lastObservedAt: Timestamp | null;
}

interface DiscoveredFile {
  path: string;
  fileId: string;
}

interface DiscoveryDirectory {
  root: string;
  directory: string;
  depth: number;
  /** Listing allowance to start from when a previous pass could not finish this directory. */
  cap?: number;
}

interface CachedDirectory {
  children: Map<string, 'directory' | 'file'>;
  expiresAt: number;
}

interface PollBudget {
  remainingBytes: number;
}

/** Raw shape of one message at the moment the WorkSession started. */
interface BaselineMessage {
  /** Number of versions the source entry carried at the boundary. */
  versionCount: number;
  /** Steps with stats at the boundary, indexed by version position. */
  statsMasks: readonly (bigint | undefined)[];
}

/** Metadata-only snapshot of a conversation as it existed before the boundary. */
interface ConversationBaseline {
  /** Number of raw message entries, including shapes the parser skips. */
  messageCount: number;
  messages: Map<number, BaselineMessage>;
}

/** Per-session counters plus which of them the source has actually reported. */
interface SessionUsage {
  totals: UsageTotals;
  inputObserved: boolean;
  outputObserved: boolean;
}

export interface LmStudioAdapterOptions extends PassiveAdapterOptions {
  /** Explicit conversation roots; defaults to lmStudioRoots({ home: homeDir }). */
  roots?: readonly string[];
  /** Refuse to parse files larger than this many bytes; clamped to the 8 MiB ceiling. */
  maxFileBytes?: number;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT';
}

function validEpochMs(value: number | null): number | null {
  return value !== null && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Passive read-only LM Studio adapter.
 *
 * Sources: `*.conversation.json` files under `~/.lmstudio/conversations/`
 * (recursively) and the legacy `~/.cache/lm-studio/conversations/` root. The
 * local inference server on 127.0.0.1:1234 is never contacted, and
 * `~/.lmstudio/.internal`, settings and credential files are never read.
 *
 * Whole-file JSON is re-read only when mtime or size changed; files above the
 * hard 8 MiB ceiling are skipped and counted in diagnostics. Reads share a
 * 16 MiB per-poll allowance, and files that do not fit are retried on a later
 * poll. One runtime session and agent map to one conversation file; the session
 * id is a hash of the file path relative to its root, never the chat name.
 *
 * WorkSession boundary: conversations created at or after the boundary are
 * fully in-session. Older conversations get a metadata-only baseline at connect
 * (message count and, per message, versions and steps with stats) or on their first read
 * when the bounded seed cannot reach them. Only turns and steps beyond that
 * baseline are published.
 *
 * Chat name, system prompt and message text are never placed in an event
 * payload. With capture enabled they live only in a bounded per-agent RAM
 * buffer served through getMessageHistory; without capture the buffer stays empty.
 */
export class LmStudioAdapter implements Adapter {
  readonly id: Id = 'lmstudio';
  readonly name = 'LM Studio';
  /** Conversation files carry no version marker, so no source version is claimed. */
  readonly supportedVersions: readonly string[] = [];

  private readonly roots: readonly string[];
  private readonly guard: PathGuard;
  private readonly discoveryIntervalMs: number;
  private readonly chunkBytes: number;
  private readonly maxFileBytes: number;
  private readonly files = new Map<string, FileState>();
  private readonly discoveryStack: DiscoveryDirectory[] = [];
  private readonly directoryChildren = new Map<string, CachedDirectory>();
  private readonly sessions = new Map<Id, SessionState>();
  private readonly baselines = new Map<string, ConversationBaseline>();
  private readonly usageBySession = new Map<Id, SessionUsage>();
  private readonly contentByAgent = new Map<Id, BoundedContentBuffer>();
  private readonly seenEvents = new BoundedIdSet(20_000);
  private readonly publishedTurns = new Set<string>();
  /** Per conversation file: version key -> fixed-width mask of counted steps. */
  private readonly countedSteps = new Map<string, Map<string, bigint>>();
  private countedVersionCount = 0;
  /** Admitted file identities survive retirement for the duration of the connection. */
  private readonly trackedFileIds = new Set<string>();
  /** Only published response ids are stored, bounded by MAX_TRACKED_TURNS. */
  private readonly capturedResponses = new Set<string>();
  /** Roots currently rejected by the guard; a denial is reported on each transition into this set. */
  private readonly deniedRoots = new Set<string>();
  private connection: ConnectionOptions | null = null;
  private health: AdapterHealthPayload = { status: 'disconnected', lastEventAt: null };
  private boundaryMs = Number.NaN;
  private lastDiscoveryAt = 0;
  private rootDenialPending = false;
  private listingTruncated = false;
  private listingTruncatedPending = false;
  private trackingCapped = false;
  private trackingCappedPending = false;
  private cachedChildEntries = 0;
  /** Rotating start offset so a poll that exhausts the read budget resumes fairly. */
  private pollCursor = 0;
  private outOfBoundaryFiles = 0;
  private invalidFiles = 0;
  private oversizeFiles = 0;
  private readFailures = 0;
  private readFailurePending = false;
  private readFailureReason: string | null = null;
  private seededFiles = 0;
  private seededBytes = 0;

  constructor(options: LmStudioAdapterOptions = {}) {
    this.roots = options.roots && options.roots.length > 0
      ? options.roots.map((root) => join(root))
      : lmStudioRoots(options.homeDir ? { home: options.homeDir } : {});
    this.guard = new PathGuard({
      roots: this.roots,
      ...(options.openFn ? { openFn: options.openFn } : {}),
    });
    this.discoveryIntervalMs = Math.max(0, options.discoveryIntervalMs ?? DEFAULT_DISCOVERY_INTERVAL_MS);
    this.chunkBytes = Math.max(1, options.chunkBytes ?? DEFAULT_READ_CHUNK_BYTES);
    // The configurable limit can only tighten the hard ceiling, never raise it.
    const requested = options.maxFileBytes !== undefined && Number.isFinite(options.maxFileBytes)
      ? Math.trunc(options.maxFileBytes)
      : MAX_FILE_BYTES;
    this.maxFileBytes = Math.min(Math.max(1, requested), MAX_FILE_BYTES);
  }

  async detect(signal: AbortSignal): Promise<AdapterDetection> {
    if (signal.aborted) return { detected: false, sourceVersion: null, permissionRequired: false, reason: 'Aborted' };
    for (const root of this.roots) {
      try {
        const info = await this.guard.statPath(root);
        if (info.isDirectory()) return { detected: true, sourceVersion: null, permissionRequired: false };
      } catch {
        continue;
      }
    }
    return {
      detected: false,
      sourceVersion: null,
      permissionRequired: false,
      reason: 'LM Studio conversation directory not found or not readable',
    };
  }

  async connect(options: ConnectionOptions): Promise<void> {
    if (this.connection && !this.connection.signal.aborted) throw new Error('LM Studio adapter is already connected');
    await this.disconnect();
    this.connection = options;
    this.boundaryMs = Date.parse(options.boundary.startedAt);
    this.health = { status: 'connecting', lastEventAt: null };
    await this.discover(true);
    this.lastDiscoveryAt = Date.now();
    this.health = this.files.size > 0
      ? { status: 'healthy', lastEventAt: null }
      : { status: 'degraded', lastEventAt: null, reason: 'No readable LM Studio conversations found' };
    this.preserveDegradedHealth();
  }

  async disconnect(): Promise<void> {
    this.connection = null;
    this.files.clear();
    this.discoveryStack.length = 0;
    this.directoryChildren.clear();
    this.cachedChildEntries = 0;
    this.sessions.clear();
    this.baselines.clear();
    this.usageBySession.clear();
    this.purgeContent();
    this.seenEvents.clear();
    this.publishedTurns.clear();
    this.countedSteps.clear();
    this.countedVersionCount = 0;
    this.trackedFileIds.clear();
    this.capturedResponses.clear();
    this.deniedRoots.clear();
    this.seededFiles = 0;
    this.seededBytes = 0;
    this.pollCursor = 0;
    this.boundaryMs = Number.NaN;
    this.rootDenialPending = false;
    this.readFailurePending = false;
    this.readFailureReason = null;
    this.listingTruncated = false;
    this.listingTruncatedPending = false;
    this.trackingCapped = false;
    this.trackingCappedPending = false;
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
        ...(state.startedAt ? { startedAt: state.startedAt } : {}),
        lastObservedAt: state.lastObservedAt,
      });
    }
    return result;
  }

  async backfill(_sinceCursor: string | null, _limit: number): Promise<AdapterBackfill> {
    // Passive file read only: no historical backfill is claimed for this adapter.
    return { events: [], nextCursor: null, hasMore: false };
  }

  async subscribe(onEvent: (event: AdapterEvent) => void): Promise<() => void> {
    const connection = this.connection;
    if (!connection || connection.signal.aborted) throw new Error('LM Studio adapter is not connected');
    const scheduler = new PollScheduler();
    return scheduler.start(async () => {
      const events = await this.collect();
      for (const event of events) {
        try {
          onEvent(event);
        } catch {
          // A consumer failure must never break polling or the coding tool.
        }
      }
      return events.length > 0 ? 'changed' : 'unchanged';
    }, connection.signal);
  }

  getCapabilities(): AdapterCapabilities {
    const supported = new Set<string>(['sessions', 'messageContents', 'messageMetadata', 'tokenTotals', 'status']);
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
    const usage = this.usageBySession.get(runtimeSessionId);
    if (!usage) return null;
    const state = this.sessions.get(runtimeSessionId);
    return {
      usageMode: 'cumulative',
      // A counter the source never reported stays unavailable; it is not zero.
      inputTokens: usage.inputObserved ? usage.totals.inputTokens : null,
      outputTokens: usage.outputObserved ? usage.totals.outputTokens : null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      reasoningTokens: null,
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
    const failuresAtStart = this.readFailures;

    try {
      if (this.files.size === 0) {
        this.pushHealth(events, 'degraded', 'No readable LM Studio conversations found');
      }
      const now = Date.now();
      if (now - this.lastDiscoveryAt >= this.discoveryIntervalMs) {
        this.lastDiscoveryAt = now;
        await this.discover(false);
      }
      this.flushDiscoveryHealth(events);
      const entries = [...this.files];
      // One shared allowance per poll: files that do not fit are retried on a later
      // poll, starting where this one stopped.
      const budget: PollBudget = { remainingBytes: MAX_POLL_READ_BYTES };
      const start = entries.length > 0 ? this.pollCursor % entries.length : 0;
      this.pollCursor = entries.length > 0 ? (start + 1) % entries.length : 0;
      for (let offset = 0; offset < entries.length; offset++) {
        if (connection.signal.aborted) break;
        const entry = entries[(start + offset) % entries.length];
        if (!entry) continue;
        await this.pollFile(entry[0], entry[1], events, budget);
      }
    } catch (error) {
      this.noteReadFailure(error, events);
    }

    if (events.some((event) => event.type !== 'adapter.health')) {
      this.health = { status: 'healthy', lastEventAt: events.at(-1)?.sourceTimestamp ?? new Date().toISOString() };
    }
    if (this.trackingCappedPending) {
      this.trackingCappedPending = false;
      this.emitHealthReason(events, 'tracking_capped', 'tracking_capped');
    }
    if (this.readFailures > failuresAtStart) {
      // One coalesced degraded event per poll, however many files failed.
      this.flushReadFailureHealth(events);
    } else {
      // A failure-free pass (successful reads, or signatures already consumed)
      // clears a stale read-failure degradation instead of leaving it forever.
      this.clearReadFailureHealth();
    }
    this.preserveDegradedHealth();
    return events;
  }

  /** Diagnostics without exposing paths or content. */
  getDiagnostics(): {
    files: number; sessions: number; seededFiles: number; outOfBoundaryFiles: number;
    invalidFiles: number; oversizeFiles: number; readFailures: number;
  } {
    return {
      files: this.files.size,
      sessions: this.sessions.size,
      seededFiles: this.seededFiles,
      outOfBoundaryFiles: this.outOfBoundaryFiles,
      invalidFiles: this.invalidFiles,
      oversizeFiles: this.oversizeFiles,
      readFailures: this.readFailures,
    };
  }

  private async pollFile(
    filePath: string, state: FileState, events: AdapterEvent[], budget: PollBudget,
  ): Promise<void> {
    if (this.isHiddenSourcePath(filePath)) return;
    let info: Stats;
    try {
      info = await this.guard.statFile(filePath);
    } catch (error) {
      if (isMissingFile(error)) {
        this.forgetFile(filePath, state.fileId);
        return;
      }
      this.noteReadFailure(error, events);
      return;
    }
    if (info.mtimeMs === state.mtimeMs && info.size === state.size) return;

    if (info.size > this.maxFileBytes) {
      // The signature is consumed so an oversize document is not re-read every poll.
      state.mtimeMs = info.mtimeMs;
      state.size = info.size;
      this.oversizeFiles++;
      return;
    }
    // Not enough allowance left in this poll: leave the signature untouched and retry
    // the change on a later poll instead of reading past the budget.
    if (info.size > budget.remainingBytes) return;

    // The signature is consumed even when the file is unreadable or malformed, so a
    // permanently broken document cannot turn every poll into a full re-read.
    state.mtimeMs = info.mtimeMs;
    state.size = info.size;

    let text: string;
    try {
      const read = await this.readFileText(filePath, Math.min(this.maxFileBytes, budget.remainingBytes));
      text = read.text;
      budget.remainingBytes = Math.max(0, budget.remainingBytes - read.bytesRead);
    } catch (error) {
      if (isMissingFile(error)) {
        this.forgetFile(filePath, state.fileId);
        return;
      }
      this.noteReadFailure(error, events);
      return;
    }

    const document = parseDocument(text);
    const conversation = parseConversation(document);
    if (!conversation) {
      this.invalidFiles++;
      return;
    }
    if (state.rebaseline) {
      state.rebaseline = false;
      this.recordBaseline(state.fileId, conversation, document);
      return;
    }
    if (state.baselinePending) {
      state.baselinePending = false;
      if (!this.withinBoundaryMs(conversation.createdAtMs)) {
        if (!this.baselines.has(state.fileId)) this.recordBaseline(state.fileId, conversation, document);
        return;
      }
    }
    try {
      this.processConversation(state.fileId, conversation, document, events);
    } catch (error) {
      this.noteReadFailure(error, events);
    }
  }

  private async discover(seed: boolean): Promise<void> {
    const { files: discovered, completed, truncated } = await this.discoverFiles();
    // Discovery sees only one slice of the tree. Polling retires missing files.
    const pending: Array<{ path: string; state: FileState; mtimeMs: number }> = [];
    for (const file of discovered) {
      if (this.files.has(file.path)) continue;
      const identity = fileIdentity(file.path);
      const rebaseline = this.trackedFileIds.has(identity);
      if (!rebaseline && this.trackedFileIds.size >= MAX_TRACKED_FILE_IDS) {
        this.noteTrackingCapped();
        continue;
      }
      const state: FileState = {
        fileId: file.fileId,
        mtimeMs: -1,
        size: -1,
        baselinePending: seed,
        rebaseline,
      };
      if (seed) {
        try {
          const info = await this.guard.statFile(file.path);
          state.mtimeMs = info.mtimeMs;
          state.size = info.size;
        } catch (error) {
          if (!isMissingFile(error)) this.noteReadFailure(error);
          continue;
        }
        pending.push({ path: file.path, state, mtimeMs: state.mtimeMs });
      }
      this.files.set(file.path, state);
      this.trackedFileIds.add(identity);
    }
    if (completed) {
      this.pruneTrackedFileIds();
      if (!truncated) this.clearListingTruncated();
    }
    if (!seed) return;
    // Newest conversations first, so the bounded seed budget covers what is most
    // likely to continue during this WorkSession.
    pending.sort((left, right) => right.mtimeMs - left.mtimeMs);
    for (const item of pending) {
      const handled = await this.seedFile(item.path, item.state);
      if (handled) {
        item.state.baselinePending = false;
        continue;
      }
      // The first poll reads deferred files and publishes any in-session turns.
      item.state.mtimeMs = -1;
      item.state.size = -1;
    }
  }

  /**
   * Records the metadata-only baseline of a pre-existing document: how many
   * messages it had and, per version, which steps carried stats. A later re-read
   * of the same conversation therefore only reports turns added during this
   * WorkSession, and content of the baselined turns is never captured.
   *
   * Bounded by file count and total bytes. Returns false when a file needs a
   * poll, either to publish in-session turns or because the seed deferred it.
   */
  private async seedFile(filePath: string, state: FileState): Promise<boolean> {
    if (this.isHiddenSourcePath(filePath)) return true;
    // Out of seed slots: leave the file for the first poll instead of pretending it was read.
    if (this.seededFiles >= MAX_SEED_FILES) return false;
    if (state.size > this.maxFileBytes) {
      this.oversizeFiles++;
      return true;
    }
    if (this.seededBytes + state.size > MAX_SEED_BYTES) return false;
    this.seededFiles++;
    this.seededBytes += state.size;
    let text: string;
    try {
      text = (await this.readFileText(filePath, this.maxFileBytes)).text;
    } catch (error) {
      if (!isMissingFile(error)) this.noteReadFailure(error);
      return true;
    }
    const document = parseDocument(text);
    const conversation = parseConversation(document);
    if (!conversation) return true;
    if (this.withinBoundaryMs(conversation.createdAtMs)) return false;
    this.recordBaseline(state.fileId, conversation, document);
    return true;
  }

  /**
   * Resumes a depth-first walk across passes. The stack retains only pending
   * siblings along the current branch and is capped at MAX_DISCOVERY_STACK_ENTRIES;
   * directories dropped past the cap surface as listing_truncated. All
   * enumeration stays inside the guard.
   *
   * One pass may examine at most MAX_DISCOVERY_ENTRIES raw directory entries. A
   * directory whose listing fills its allowance is widened in place so tens of
   * thousands of unrelated entries cannot hide the conversations behind them;
   * a wider attempt that exceeds the remaining pass budget is deferred.
   */
  private async discoverFiles(): Promise<{ files: DiscoveredFile[]; completed: boolean; truncated: boolean }> {
    const files: DiscoveredFile[] = [];
    if (this.discoveryStack.length === 0) {
      for (const root of [...this.roots].reverse()) {
        this.discoveryStack.push({ root, directory: root, depth: 0 });
      }
    }

    let truncatedThisPass = false;
    let remaining = MAX_DISCOVERY_ENTRIES;
    while (remaining > 0) {
      const item = this.discoveryStack.pop();
      if (!item || this.connection?.signal.aborted) break;
      if (item.cap !== undefined && item.cap > remaining) {
        this.discoveryStack.push(item);
        break;
      }

      let children: readonly string[] | null = null;
      let cap = Math.min(item.cap ?? MAX_DIRECTORY_ENTRIES, remaining);
      let truncated = false;
      for (;;) {
        try {
          // The guard caps raw entries per listing, including entries it filters
          // out. Charge the whole allowance per attempt because only allowed paths
          // are returned.
          ({ children, truncated } = await this.guard.listDirectoryPage(item.directory, cap));
        } catch (error) {
          this.forgetDirectory(item.directory);
          if (item.directory === item.root && error instanceof PathDeniedError) this.noteRootDenied(item.root);
          children = null;
          break;
        }
        remaining -= cap;
        if (item.directory === item.root) this.clearRootDenial(item.root);
        if (!truncated) break;
        // The listing filled its allowance: it may be truncated, so try wider
        // within the same visit while the pass budget permits.
        const wider = Math.min(cap * 2, MAX_DISCOVERY_ENTRIES, remaining);
        if (wider <= cap) break;
        cap = wider;
      }
      if (children === null) continue;
      const widenNextPass = truncated && cap < MAX_DISCOVERY_ENTRIES;
      if (truncated && !widenNextPass) {
        truncatedThisPass = true;
        this.noteListingTruncated();
      }

      const previousCached = this.directoryChildren.get(item.directory);
      const now = Date.now();
      // Refresh classifications occasionally so a path reused for another type is
      // discovered even if its name stays in the guarded listing.
      const previous = previousCached && previousCached.expiresAt > now ? previousCached : undefined;
      const childKinds = new Map<string, 'directory' | 'file'>();
      const subdirectories: DiscoveryDirectory[] = [];
      for (const child of children) {
        const name = basename(child);
        if (name.startsWith('.')) continue;
        let kind = previous?.children.get(child);
        if (!kind) {
          try {
            const info = await this.guard.statPath(child);
            kind = info.isDirectory() ? 'directory' : 'file';
          } catch {
            continue;
          }
        }
        childKinds.set(child, kind);
        if (kind === 'directory') {
          if (!widenNextPass && item.depth < MAX_DEPTH) {
            subdirectories.push({ root: item.root, directory: child, depth: item.depth + 1 });
          }
          continue;
        }
        if (this.files.size + files.length < MAX_FILES && !this.files.has(child)
          && name.toLowerCase().endsWith(LM_STUDIO_CONVERSATION_SUFFIX) && !this.isHiddenSourcePath(child)) {
          files.push({ path: child, fileId: fileIdFor(item.root, child) });
        }
      }
      this.cacheDirectory(item.directory, childKinds, previous?.expiresAt ?? now + DIRECTORY_CHILD_CACHE_MS);
      if (widenNextPass) {
        this.discoveryStack.push({ ...item, cap: Math.min(cap * 2, MAX_DISCOVERY_ENTRIES) });
        break;
      }
      if (this.pushDiscovery(subdirectories.reverse())) {
        truncatedThisPass = true;
        this.noteListingTruncated();
      }
    }
    // A pass that reaches the end of the tree without truncation lifts the flag, so
    // a one-off wide directory cannot leave health degraded forever.
    const completed = this.discoveryStack.length === 0 && !this.connection?.signal.aborted;
    return { files, completed, truncated: truncatedThisPass };
  }

  /**
   * Adds pending directories, dropping whatever would exceed the resume-stack cap:
   * a pathologically wide tree must not grow memory without bound, and the dropped
   * directories are surfaced as listing_truncated instead of vanishing silently.
   */
  private pushDiscovery(entries: readonly DiscoveryDirectory[]): boolean {
    let dropped = false;
    for (const entry of entries) {
      if (this.discoveryStack.length >= MAX_DISCOVERY_STACK_ENTRIES) {
        dropped = true;
        continue;
      }
      this.discoveryStack.push(entry);
    }
    return dropped;
  }

  /**
   * Drops identities of files that are no longer tracked, so the identity cap counts
   * live files and a tree that shrank below the cap lifts tracking_capped.
   */
  private pruneTrackedFileIds(): void {
    // Retired identities are kept while there is room: they stop a reappearing file
    // from replaying its counters. Pruning only matters once the cap is reached.
    if (this.trackedFileIds.size < MAX_TRACKED_FILE_IDS && !this.trackingCapped) return;
    const live = new Set<string>();
    for (const filePath of this.files.keys()) live.add(fileIdentity(filePath));
    for (const identity of this.trackedFileIds) {
      if (!live.has(identity)) this.trackedFileIds.delete(identity);
    }
    if (this.trackingCapped && this.trackedFileIds.size < MAX_TRACKED_FILE_IDS
      && this.publishedTurns.size < MAX_TRACKED_TURNS && this.countedVersionCount < MAX_COUNTED_VERSIONS) {
      this.trackingCapped = false;
      this.trackingCappedPending = false;
    }
  }

  /** Removes a directory's cached child classifications from the aggregate count. */
  private forgetDirectory(directory: string): void {
    const cached = this.directoryChildren.get(directory);
    if (!cached) return;
    this.directoryChildren.delete(directory);
    this.cachedChildEntries = Math.max(0, this.cachedChildEntries - cached.children.size);
  }

  /** Stores one directory's classifications, evicting the oldest directories past either cap. */
  private cacheDirectory(directory: string, children: Map<string, 'directory' | 'file'>, expiresAt: number): void {
    this.forgetDirectory(directory);
    this.directoryChildren.set(directory, { children, expiresAt });
    this.cachedChildEntries += children.size;
    while (
      this.directoryChildren.size > MAX_CACHED_DIRECTORIES
      || this.cachedChildEntries > MAX_CACHED_CHILD_ENTRIES
    ) {
      const oldest = this.directoryChildren.keys().next().value;
      if (oldest === undefined) break;
      this.forgetDirectory(oldest);
    }
  }

  /** True when any path segment below a known root starts with a dot. */
  private isHiddenSourcePath(filePath: string): boolean {
    for (const root of this.roots) {
      const rel = relative(resolve(root), resolve(filePath));
      if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
      return rel.split(/[\\/]+/).some((segment) => segment.length > 0 && segment.startsWith('.'));
    }
    // Not under any root: treat as unreadable rather than trusting the caller.
    return true;
  }

  /** Reads at most `maxBytes` from the start of the file, never past the allowance. */
  private async readFileText(filePath: string, maxBytes: number): Promise<{ text: string; bytesRead: number }> {
    const handle = await this.guard.openReadOnly(filePath);
    try {
      const chunks: Buffer[] = [];
      let total = 0;
      for (;;) {
        const remaining = maxBytes - total;
        if (remaining <= 0) break;
        const size = Math.min(this.chunkBytes, remaining);
        const buffer = Buffer.allocUnsafe(size);
        const { bytesRead } = await handle.read(buffer, 0, size, null);
        if (bytesRead <= 0) break;
        chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
        total += bytesRead;
      }
      return { text: Buffer.concat(chunks, total).toString('utf8'), bytesRead: total };
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  private processConversation(
    fileId: string, conversation: LmStudioConversation, document: unknown, events: AdapterEvent[],
  ): void {
    const connection = this.connection;
    if (!connection) return;
    const activityMs = latestActivityMs(conversation);
    if (activityMs === null || !this.withinBoundaryMs(activityMs)) {
      this.outOfBoundaryFiles++;
      if (!this.baselines.has(fileId)) this.recordBaseline(fileId, conversation, document);
      return;
    }

    const baseline = this.baselines.get(fileId) ?? null;
    if (baseline === null && !this.withinBoundaryMs(conversation.createdAtMs)) {
      // First sighting after connect: only a conversation created at or after the
      // boundary is new. An older one is baselined so its historical turns are never
      // republished with the latest activity timestamp.
      this.recordBaseline(fileId, conversation, document);
      return;
    }

    const plan = conversation.messages.map((message) => {
      const seen = baseline?.messages.get(message.index);
      // A version is new only when its position is at or beyond the boundary version
      // count. Appending a version while an older one stays selected is therefore not
      // new, and selecting a version that existed at the boundary reveals no history.
      const isNew = baseline === null
        || message.index >= baseline.messageCount
        || (seen !== undefined && message.versionIndex >= seen.versionCount);
      // An unknown baseline version has no reliable step history.
      const baselineStats = isNew ? 0n : seen && (seen.statsMasks[message.versionIndex] ?? 0n);
      return { message, isNew, baselineStats };
    });

    const hasNewTurn = plan.some(({ message, isNew, baselineStats }) => {
      if (message.role === 'user') return isNew;
      if (message.role !== 'assistant') return false;
      return isNew || (baselineStats !== undefined && message.steps.some(
        (step, index) => step.stats !== null && (baselineStats & stepBit(index)) === 0n,
      ));
    });
    // The boundary baseline stays as recorded at connect: advancing it here would
    // consume an in-session step before its counters arrive.
    if (!hasNewTurn) return;

    const timestamp = new Date(activityMs).toISOString();
    const runtimeSessionId = this.runtimeIdFor(connection, fileId);
    const context = this.eventContext(fileId);
    const state = this.ensureSession(fileId, conversation, timestamp, events);
    const model = conversation.modelIdentifier ?? state.model;
    const usage = this.usageFor(runtimeSessionId);

    for (const { message, isNew, baselineStats } of plan) {
      const messageId = `${fileId}:${message.index}`;
      if (message.role === 'user') {
        const eventId = `prompt:${runtimeSessionId}:${messageId}`;
        if (!isNew || !this.rememberTurn(eventId)) continue;
        const created = this.emit(events, 'prompt.created', { messageId, redacted: true }, {
          eventId,
          sourceTimestamp: timestamp,
          runtimeSessionId,
          agentId: runtimeSessionId,
        }, context);
        if (created) this.captureContent(runtimeSessionId, 'prompt', messageId, timestamp, message.content, true);
        continue;
      }
      if (message.role !== 'assistant') continue;

      const eventId = `response:${runtimeSessionId}:${messageId}:completed`;
      if (isNew && this.rememberTurn(eventId)) {
        this.emit(events, 'response.completed', {
          messageId,
          ...(model ? { model } : {}),
          redacted: true,
        }, {
          eventId,
          sourceTimestamp: timestamp,
          runtimeSessionId,
          agentId: runtimeSessionId,
        }, context);
      }
      if (connection.captureContent && isNew && this.publishedTurns.has(eventId)
        && message.steps.some((step) => step.stats !== null)) {
        const text = responseText(message);
        if (text) {
          this.captureContent(runtimeSessionId, 'response', messageId, timestamp, text, !this.capturedResponses.has(eventId));
          this.capturedResponses.add(eventId);
        }
      }

      if (baselineStats === undefined) continue;
      const versionKey = `${message.index}:${message.versionIndex}`;
      for (const [stepIndex, step] of message.steps.entries()) {
        const bit = stepBit(stepIndex);
        if ((baselineStats & bit) !== 0n) continue;
        const stats = step.stats;
        if (!stats) continue;
        const inputTokens = stats.promptTokensCount;
        const outputTokens = stats.predictedTokensCount;
        // No counter at all is an observation of nothing, not a zero.
        if (inputTokens === null && outputTokens === null) continue;
        if (!this.rememberCountedStep(fileId, versionKey, bit)) continue;
        const usageKey = `${fileId}:${versionKey}:${stepIndex}`;

        addUsage(usage.totals, {
          inputTokens, outputTokens, cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null,
        });
        if (inputTokens !== null) usage.inputObserved = true;
        if (outputTokens !== null) usage.outputObserved = true;
        this.rememberUsage(runtimeSessionId, usage);

        this.emit(events, 'metric.usage', {
          usageMode: 'delta',
          inputTokens,
          outputTokens,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          reasoningTokens: null,
          usageKey,
          attribution: 'self',
          ...(model ? { model } : {}),
        }, {
          eventId: `usage:${runtimeSessionId}:${usageKey}`,
          sourceTimestamp: timestamp,
          runtimeSessionId,
          agentId: runtimeSessionId,
        }, context);
      }
    }

    if (conversation.tokenCount !== null) {
      this.emit(events, 'metric.context', {
        usedTokens: conversation.tokenCount,
        maxTokens: null,
      }, {
        eventId: `context:${runtimeSessionId}:${conversation.tokenCount}`,
        sourceTimestamp: timestamp,
        runtimeSessionId,
        agentId: runtimeSessionId,
        quality: 'derived',
      }, context);
    }
  }

  private rememberTurn(eventId: string): boolean {
    // Retain published IDs for the connection so rewrites cannot replay turns.
    if (this.publishedTurns.has(eventId)) return false;
    if (this.publishedTurns.size >= MAX_TRACKED_TURNS) {
      // Keep the cap but surface it instead of dropping every later turn silently.
      this.noteTrackingCapped();
      return false;
    }
    this.publishedTurns.add(eventId);
    return true;
  }

  private rememberCountedStep(fileId: string, versionKey: string, bit: bigint): boolean {
    let versions = this.countedSteps.get(fileId);
    const mask = versions?.get(versionKey);
    if (mask !== undefined && (mask & bit) !== 0n) return false;
    if (mask === undefined && (this.countedVersionCount >= MAX_COUNTED_VERSIONS
      || (versions?.size ?? 0) >= MAX_COUNTED_VERSIONS_PER_FILE)) {
      this.noteTrackingCapped();
      return false;
    }
    if (!versions) {
      versions = new Map<string, bigint>();
      this.countedSteps.set(fileId, versions);
    }
    if (mask === undefined) this.countedVersionCount++;
    versions.set(versionKey, (mask ?? 0n) | bit);
    return true;
  }

  /**
   * Drops a document that left tracking. Its counted steps go with it, and the next
   * sighting is re-baselined like a conversation that existed at connect, so a
   * reappearing file never replays counters.
   */
  private forgetFile(filePath: string, fileId: string): void {
    this.files.delete(filePath);
    this.baselines.delete(fileId);
    this.countedVersionCount -= this.countedSteps.get(fileId)?.size ?? 0;
    this.countedSteps.delete(fileId);
  }

  /** Stores the metadata-only shape a conversation had before this WorkSession saw it. */
  private recordBaseline(fileId: string, conversation: LmStudioConversation, document: unknown): void {
    const messages = new Map<number, BaselineMessage>();
    for (const message of conversation.messages) {
      messages.set(message.index, {
        versionCount: message.versionCount,
        statsMasks: baselineStatsMasks(document, message.index),
      });
    }
    if (!this.baselines.has(fileId) && this.baselines.size >= MAX_BASELINES) {
      const oldest = this.baselines.keys().next().value;
      if (oldest !== undefined) this.baselines.delete(oldest);
    }
    this.baselines.set(fileId, { messageCount: conversation.messageCount, messages });
  }

  private ensureSession(
    fileId: string, conversation: LmStudioConversation, timestamp: Timestamp, events: AdapterEvent[],
  ): SessionState {
    const connection = this.connection;
    if (!connection) throw new Error('not connected');
    const runtimeSessionId = this.runtimeIdFor(connection, fileId);
    const context = this.eventContext(fileId);
    const createdMs = conversation.createdAtMs;
    const createdIso = createdMs === null ? null : new Date(createdMs).toISOString();

    let state = this.sessions.get(runtimeSessionId);
    if (!state) {
      if (this.sessions.size >= MAX_SESSIONS) {
        const oldest = this.sessions.keys().next().value;
        if (oldest !== undefined) this.sessions.delete(oldest);
      }
      state = {
        runtimeSessionId,
        sourceSessionId: fileId,
        agentId: runtimeSessionId,
        model: conversation.modelIdentifier,
        announcedModel: null,
        startedAt: createdIso ?? timestamp,
        lastObservedAt: timestamp,
      };
      this.sessions.set(runtimeSessionId, state);
      this.emit(events, 'agent.started', {
        status: 'active',
        statusProvenance: {
          quality: 'derived',
          method: 'inferred',
          note: 'Conversation activity time; LM Studio exposes no explicit lifecycle state',
        },
        name: AGENT_NAME,
        ...(conversation.modelIdentifier ? { model: conversation.modelIdentifier } : {}),
      }, {
        eventId: `agent:${runtimeSessionId}:started`,
        sourceTimestamp: timestamp,
        runtimeSessionId,
        agentId: runtimeSessionId,
      }, context);
    }

    if (createdIso && (state.startedAt === null || Date.parse(createdIso) < Date.parse(state.startedAt))) {
      state.startedAt = createdIso;
    }
    if (state.lastObservedAt === null || Date.parse(timestamp) > Date.parse(state.lastObservedAt)) {
      state.lastObservedAt = timestamp;
    }
    const model = conversation.modelIdentifier;
    if (model) {
      state.model = model;
      if (state.announcedModel !== model) {
        state.announcedModel = model;
        this.emit(events, 'agent.status', {
          status: 'active',
          statusProvenance: { quality: 'exact', method: 'reported' },
          name: AGENT_NAME,
          model,
        }, {
          // The source model string is hashed like every other source value in an id.
          eventId: `agent:${runtimeSessionId}:model:${digest16(model)}`,
          sourceTimestamp: timestamp,
          runtimeSessionId,
          agentId: runtimeSessionId,
        }, context);
      }
    }
    return state;
  }

  private usageFor(runtimeSessionId: Id): SessionUsage {
    return this.usageBySession.get(runtimeSessionId) ?? {
      totals: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
      inputObserved: false,
      outputObserved: false,
    };
  }

  private rememberUsage(runtimeSessionId: Id, usage: SessionUsage): void {
    if (!this.usageBySession.has(runtimeSessionId) && this.usageBySession.size >= MAX_USAGE_TOTALS) {
      const oldest = this.usageBySession.keys().next().value;
      if (oldest !== undefined) this.usageBySession.delete(oldest);
    }
    this.usageBySession.set(runtimeSessionId, usage);
  }

  private captureContent(
    agentId: Id, kind: 'prompt' | 'response', messageId: string, timestamp: Timestamp, text: string | null,
    appendMissing: boolean,
  ): void {
    if (!this.connection?.captureContent || !text) return;
    const buffer = appendMissing ? this.contentFor(agentId) : this.contentByAgent.get(agentId);
    buffer?.appendOrReplace({
      id: `${this.id}:${agentId}:${kind}:${messageId}`,
      kind,
      observedAt: timestamp,
      text,
      state: 'complete',
    }, appendMissing);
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

  private runtimeIdFor(connection: ConnectionOptions, fileId: string): Id {
    return `${this.id}:${connection.connectionId}:${fileId}`;
  }

  private eventContext(sourceSessionId: string | null): EventContext {
    const connection = this.connection;
    return {
      integrationId: this.id,
      connectionId: connection?.connectionId ?? 'unknown',
      workSessionId: connection?.workSessionId ?? 'unknown',
      sourceVersion: null,
      method: 'custom',
      sourceSessionId,
    };
  }

  private emit<K extends EventType>(
    events: AdapterEvent[], type: K, payload: EventPayloads[K], details: EventDetails, context: EventContext,
  ): boolean {
    if (!this.seenEvents.add(details.eventId)) return false;
    events.push(makeEvent(context, type, payload, details));
    return true;
  }

  private withinBoundaryMs(ms: number | null): boolean {
    if (!Number.isFinite(this.boundaryMs)) return false;
    const parsed = validEpochMs(ms);
    return parsed !== null && parsed >= this.boundaryMs;
  }

  /** Records one root becoming unreadable; the denial is reported once per transition. */
  private noteRootDenied(root: string): void {
    if (this.deniedRoots.has(root)) return;
    this.deniedRoots.add(root);
    this.readFailures++;
    this.rootDenialPending = true;
    this.health = { status: 'degraded', lastEventAt: this.health.lastEventAt, reason: 'root_denied' };
  }

  /** A root listing succeeded: the next denial is a new transition. */
  private clearRootDenial(root: string): void {
    if (!this.deniedRoots.delete(root)) return;
    if (this.deniedRoots.size > 0) return;
    this.rootDenialPending = false;
    if (this.health.reason === 'root_denied') {
      const { lastEventAt } = this.health;
      this.health = this.files.size > 0
        ? { status: 'healthy', lastEventAt }
        : { status: 'degraded', lastEventAt, reason: 'No readable LM Studio conversations found' };
    }
  }

  private preserveDegradedHealth(): void {
    const reason = this.trackingCapped ? 'tracking_capped'
      : this.deniedRoots.size > 0 ? 'root_denied'
      : this.listingTruncated ? 'listing_truncated' : null;
    if (reason) this.health = { status: 'degraded', lastEventAt: this.health.lastEventAt, reason };
  }

  /** A conversations directory filled the 16,384-entry ceiling; reported once. */
  private noteListingTruncated(): void {
    if (this.listingTruncated) return;
    this.listingTruncated = true;
    this.listingTruncatedPending = true;
    this.health = { status: 'degraded', lastEventAt: this.health.lastEventAt, reason: 'listing_truncated' };
  }

  /** A later pass listed the whole tree without truncation: the reason no longer applies. */
  private clearListingTruncated(): void {
    if (!this.listingTruncated && !this.listingTruncatedPending) return;
    this.listingTruncated = false;
    this.listingTruncatedPending = false;
    if (this.health.reason === 'listing_truncated') {
      const { lastEventAt } = this.health;
      this.health = this.files.size > 0
        ? { status: 'healthy', lastEventAt }
        : { status: 'degraded', lastEventAt, reason: 'No readable LM Studio conversations found' };
    }
  }

  /** The published-turn set reached its cap; reported once instead of silently stopping. */
  private noteTrackingCapped(): void {
    if (this.trackingCapped) return;
    this.trackingCapped = true;
    this.trackingCappedPending = true;
  }

  private flushDiscoveryHealth(events: AdapterEvent[]): void {
    if (!this.connection) return;
    if (this.rootDenialPending) {
      this.rootDenialPending = false;
      // Distinct identity per transition so a recovered-then-denied root reports again.
      this.emitHealthReason(events, 'root_denied', `root_denied:${this.readFailures}`);
    }
    if (this.listingTruncatedPending) {
      this.listingTruncatedPending = false;
      this.emitHealthReason(events, 'listing_truncated', 'listing_truncated');
    }
  }

  /** Fixed health reason for a bounded source; the path itself is never exposed. */
  private emitHealthReason(events: AdapterEvent[], reason: string, key: string): void {
    const connection = this.connection;
    this.health = { status: 'degraded', lastEventAt: this.health.lastEventAt, reason };
    if (!connection) return;
    this.emit(events, 'adapter.health', {
      status: 'degraded',
      lastEventAt: this.health.lastEventAt,
      reason,
    }, {
      eventId: `health:${this.id}:${connection.connectionId}:${key}`,
      severity: 'warning',
    }, this.eventContext(null));
  }

  private noteReadFailure(error: unknown, _events?: AdapterEvent[]): void {
    this.readFailures++;
    const reason = error instanceof PathDeniedError
      ? 'A denied LM Studio source path was skipped'
      : 'An LM Studio conversation file could not be read';
    this.readFailureReason = reason;
    this.readFailurePending = true;
    this.health = { status: 'degraded', lastEventAt: this.health.lastEventAt, reason };
    // No per-failure health event here: collect() coalesces a poll's failures
    // into a single degraded event (see flushReadFailureHealth).
  }

  /** Emits the single coalesced read-failure health event for this poll. */
  private flushReadFailureHealth(events: AdapterEvent[]): void {
    if (!this.readFailurePending || !this.readFailureReason) return;
    this.readFailurePending = false;
    const reason = this.readFailureReason;
    this.health = { status: 'degraded', lastEventAt: this.health.lastEventAt, reason };
    this.pushHealth(events, 'degraded', reason);
  }

  /** Restores health after a failure-free pass clears a read-failure degradation. */
  private clearReadFailureHealth(): void {
    const reason = this.readFailureReason;
    this.readFailureReason = null;
    this.readFailurePending = false;
    if (!reason || this.health.reason !== reason) return;
    const { lastEventAt } = this.health;
    this.health = this.files.size > 0
      ? { status: 'healthy', lastEventAt }
      : { status: 'degraded', lastEventAt, reason: 'No readable LM Studio conversations found' };
  }

  private pushHealth(events: AdapterEvent[], status: AdapterHealthPayload['status'], reason: string): void {
    const connection = this.connection;
    if (!connection) return;
    this.emit(events, 'adapter.health', { status, lastEventAt: this.health.lastEventAt, reason }, {
      eventId: `health:${this.id}:${connection.connectionId}:${this.readFailures}:${status}`,
      severity: status === 'failed' ? 'critical' : 'warning',
    }, this.eventContext(null));
  }
}

/** Opaque identity for a source string: sha256 hex, first 16 chars. */
function digest16(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

/** Identity used to remember an admitted file; path casing is normalised on Windows. */
function fileIdentity(filePath: string): string {
  return digest16(process.platform === 'win32' ? filePath.toLowerCase() : filePath);
}

/** Stable conversation identity: a digest of the path relative to its root, never the chat name. */
function fileIdFor(root: string, filePath: string): string {
  const relativePath = relative(root, filePath).replace(/\\/g, '/');
  return digest16(process.platform === 'win32' ? relativePath.toLowerCase() : relativePath);
}

function parseDocument(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

export function createLmStudioAdapter(options: LmStudioAdapterOptions = {}): LmStudioAdapter {
  return new LmStudioAdapter(options);
}
