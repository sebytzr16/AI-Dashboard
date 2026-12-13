import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';
import { CAPABILITY_KEYS } from '@aidash/contracts';
import type {
  Adapter, AdapterBackfill, AdapterCapabilities, AdapterDetection, AdapterEvent, AdapterHealthPayload, AgentStatus,
  ConnectionOptions, EventPayloads, EventType, Id, Provenance, RuntimeSession, Timestamp, UsagePayload,
} from '@aidash/contracts';
import {
  BoundedIdSet, DERIVED_PROVENANCE, REPORTED_PROVENANCE, addUsage, makeEvent,
  type EventContext, type EventDetails, type UsageTotals,
} from '../shared/eventSupport.js';
import { DEFAULT_READ_CHUNK_BYTES, IncrementalJsonlTailer } from '../shared/incrementalJsonl.js';
import { PathDeniedError, type PathGuard } from '../shared/pathGuard.js';
import { createRootGuard, type PassiveAdapterOptions } from '../shared/passiveOptions.js';
import { PollScheduler } from '../shared/pollScheduler.js';
import { isCommandCodeEnvelope, parseCommandCodeLine, type CommandCodeLine, type CommandCodeUsage } from './parse.js';
import { CC_PARTIALS_DIR, CC_RUNS_DIR, commandCodeRoot } from './paths.js';

export { commandCodeRoot, commandCodeRoots, CC_RUNS_DIR, CC_PARTIALS_DIR } from './paths.js';
export type { CommandCodePathOptions } from './paths.js';

const MAX_FILES = 64;
const FILE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_LISTED_ENTRIES = 2048;
const MAX_READ_BYTES = 8 * 1024 * 1024;
const POLL_BYTE_BUDGET = 16 * 1024 * 1024;
const MAX_LISTED_SESSIONS = 128;
const IDLE_AFTER_MS = 60_000;
const NO_RUNS_REASON = 'No readable Command Code run files found';
const ROOT_DENIED_REASON = 'root_denied';
const PARTIAL_FILE_PREFIX = 'ccrun-';

interface SourceFile {
  path: string;
  /** Job part of the file name, used as the display name. */
  name: string;
  partial: boolean;
  mtimeMs: number;
  birthtimeMs: number;
  startedAt: Timestamp;
}

interface FileSession {
  path: string;
  name: string;
  fileHash: string;
  runtimeSessionId: Id;
  agentId: Id;
  model: string | null;
  announcedModel: string | null;
  status: AgentStatus;
  activity: string;
  startedAt: Timestamp;
  lastObservedAt: Timestamp | null;
  endedAt: Timestamp | null;
  terminal: boolean;
  idleEmitted: boolean;
  resultSeen: boolean;
  turns: number;
  toolCalls: number;
  pendingTools: Map<string, string>;
}

interface UsageObservation {
  inputTokens: boolean;
  outputTokens: boolean;
  cacheReadTokens: boolean;
  cacheWriteTokens: boolean;
}

interface Transition {
  status: AgentStatus;
  activity: string;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT';
}

/** Stable opaque identity for a raw file path; the path itself never becomes an id. */
function opaqueId(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function emptyTotals(): UsageTotals {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
}

function emptyObservation(): UsageObservation {
  return { inputTokens: false, outputTokens: false, cacheReadTokens: false, cacheWriteTokens: false };
}

function transitionFor(type: string): Transition | null {
  switch (type) {
    case 'run_start':
      return { status: 'active', activity: 'run started' };
    case 'turn_start':
      return { status: 'active', activity: 'turn started' };
    case 'model_request_start':
      return { status: 'active', activity: 'model request' };
    case 'model_request_end':
      return { status: 'active', activity: 'model request complete' };
    case 'tool_queued':
      return { status: 'awaiting_tool', activity: 'tool queued' };
    case 'tool_running':
      return { status: 'awaiting_tool', activity: 'tool running' };
    case 'tool_completed':
      return { status: 'active', activity: 'tool completed' };
    case 'turn_end':
      return { status: 'idle', activity: 'turn ended' };
    default:
      return null;
  }
}

/** Parses `<job>-<epochSecs>-<pid>.jsonl`; partials must additionally be `ccrun-*`. */
function parseSourceName(name: string, partial: boolean): { job: string; epochSecs: number } | null {
  if (!name.endsWith('.jsonl')) return null;
  if (partial && !name.startsWith(PARTIAL_FILE_PREFIX)) return null;
  const match = /^(.+)-(\d+)-(\d+)\.jsonl$/.exec(name);
  if (!match) return null;
  const job = match[1];
  const epochSecs = Number(match[2]);
  if (!job || !Number.isSafeInteger(epochSecs) || epochSecs <= 0) return null;
  return { job, epochSecs };
}

function startedAtFor(epochSecs: number, mtimeMs: number, birthtimeMs: number, partial: boolean): Timestamp {
  const epoch = epochSecs * 1000;
  if (!partial) {
    const value = Number.isFinite(epoch) && epoch > 0 ? epoch : mtimeMs;
    return new Date(value).toISOString();
  }
  // delegate.sh MOVES the file into `partials/` at the end of the run, so the
  // name epoch is the end time. The run started at the earliest trustworthy
  // instant: the name epoch, the birthtime (if the platform reports one) or
  // the mtime, which is also the endedAt. Never later than endedAt.
  const candidates = [epoch, mtimeMs];
  if (Number.isFinite(birthtimeMs) && birthtimeMs > 0) candidates.push(birthtimeMs);
  const valid = candidates.filter((value) => Number.isFinite(value) && value > 0);
  const value = valid.length > 0 ? Math.min(...valid) : mtimeMs;
  return new Date(value).toISOString();
}

export interface CommandCodeAdapterOptions extends PassiveAdapterOptions {
  /** Explicit DSH root; defaults to `$DSH_HOME` or `<home>/.dsh`. */
  rootDir?: string;
  /** Environment source for DSH_HOME; ignored when homeDir is an explicit test root. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Newest run files retained by mtime. */
  maxFiles?: number;
  /** Files older than this are ignored. */
  maxAgeMs?: number;
  /** How long a run may stay silent before it is surfaced as idle. */
  idleAfterMs?: number;
}

/**
 * Passive read-only observer for DeepSeek runs launched through Command Code.
 *
 * Sources: `<dshRoot>/cc-runs/*.jsonl` (live and finished runs) and the
 * `ccrun-*` failed partials under `<dshRoot>/partials`. `~/.commandcode/**` is
 * never read. One runtime session is reported per file; the session name is the
 * job part of the file name and the start time is the epoch embedded in it.
 *
 * Only metadata is decoded from each line (session id, turn number, model,
 * usage counters, tool name/call id and the presence of a result line). Prompt,
 * response, thinking, delta, tool input and tool result text is dropped.
 *
 * Status: a partial file is failed, a file with a result line is completed,
 * otherwise it is active while the file grew within 60 s, idle after that, and
 * ended (disconnected) once untouched for 24 h. Files are tailed by byte offset
 * and only the newest 64 modified within the last 24 h are tracked.
 */
export class CommandCodeAdapter implements Adapter {
  readonly id: Id = 'command-code';
  readonly name = 'Command Code';
  readonly supportedVersions: readonly string[] = [];

  private readonly rootDir: string;
  private readonly runsDir: string;
  private readonly partialsDir: string;
  private readonly discoveryIntervalMs: number;
  private readonly chunkBytes: number;
  private readonly maxFiles: number;
  private readonly maxAgeMs: number;
  private readonly idleAfterMs: number;
  private readonly guard: PathGuard;
  private readonly tailers = new Map<string, IncrementalJsonlTailer>();
  private readonly tailerMalformed = new Map<string, number>();
  private readonly tailerOversize = new Map<string, number>();
  private readonly inventory = new Map<string, SourceFile>();
  private readonly sessions = new Map<string, FileSession>();
  private readonly usageTotals = new Map<Id, UsageTotals>();
  private readonly usageObserved = new Map<Id, UsageObservation>();
  private readonly seenEvents = new BoundedIdSet(20_000);
  private readonly seenUsage = new BoundedIdSet(20_000);
  private readonly seenToolCalls = new BoundedIdSet(20_000);
  private connection: ConnectionOptions | null = null;
  private health: AdapterHealthPayload = { status: 'disconnected', lastEventAt: null };
  private boundaryMs = Number.NaN;
  private lastDiscoveryAt = 0;
  private rootDenied = false;
  private oldFilesSkipped = 0;
  private cappedFilesSkipped = 0;
  private outOfBoundaryLines = 0;
  private invalidLines = 0;
  private ignoredLines = 0;
  private readFailures = 0;

  constructor(options: CommandCodeAdapterOptions = {}) {
    const root = commandCodeRoot(
      options.homeDir !== undefined
        // An explicit home must stay hermetic: do not let the environment redirect it.
        ? { home: options.homeDir, env: {} }
        : { env: options.env ?? process.env },
    );
    this.rootDir = options.rootDir ?? root;
    this.runsDir = join(this.rootDir, CC_RUNS_DIR);
    this.partialsDir = join(this.rootDir, CC_PARTIALS_DIR);
    this.discoveryIntervalMs = Math.max(0, options.discoveryIntervalMs ?? 5000);
    this.chunkBytes = Math.max(1, Math.min(options.chunkBytes ?? DEFAULT_READ_CHUNK_BYTES, MAX_READ_BYTES));
    this.maxFiles = Math.min(MAX_FILES, Math.max(1, Math.trunc(options.maxFiles ?? MAX_FILES)));
    this.maxAgeMs = Math.min(FILE_MAX_AGE_MS, Math.max(0, options.maxAgeMs ?? FILE_MAX_AGE_MS));
    this.idleAfterMs = Math.max(0, options.idleAfterMs ?? IDLE_AFTER_MS);
    this.guard = createRootGuard(this.rootDir, options);
  }

  async detect(signal: AbortSignal): Promise<AdapterDetection> {
    if (signal.aborted) return { detected: false, sourceVersion: null, permissionRequired: false, reason: 'Aborted' };
    for (const directory of [this.runsDir, this.partialsDir]) {
      try {
        const info = await this.guard.statPath(directory);
        if (info.isDirectory()) return { detected: true, sourceVersion: null, permissionRequired: false };
      } catch (error) {
        if (error instanceof PathDeniedError) continue;
        if (!isMissingFile(error)) continue;
      }
    }
    return {
      detected: false, sourceVersion: null, permissionRequired: false,
      reason: 'Command Code source directory not found or not readable',
    };
  }

  async connect(options: ConnectionOptions): Promise<void> {
    if (this.connection && !this.connection.signal.aborted) throw new Error('Command Code adapter is already connected');
    await this.disconnect();
    this.connection = options;
    this.boundaryMs = Date.parse(options.boundary.startedAt);
    this.health = { status: 'connecting', lastEventAt: null };
    this.lastDiscoveryAt = Date.now();
    let rootDenied = false;
    try {
      rootDenied = await this.refresh(options);
    } catch (error) {
      if (this.connection === options) this.connection = null;
      throw error;
    }
    if (this.connection !== options || options.signal.aborted) return;
    if (rootDenied || this.rootDenied) {
      this.health = { status: 'degraded', lastEventAt: null, reason: ROOT_DENIED_REASON };
    } else if (this.inventory.size > 0) {
      this.health = { status: 'healthy', lastEventAt: null };
    } else {
      this.health = { status: 'degraded', lastEventAt: null, reason: NO_RUNS_REASON };
    }
  }

  async disconnect(): Promise<void> {
    this.connection = null;
    this.tailers.clear();
    this.tailerMalformed.clear();
    this.tailerOversize.clear();
    this.inventory.clear();
    this.sessions.clear();
    this.usageTotals.clear();
    this.usageObserved.clear();
    this.seenEvents.clear();
    this.seenUsage.clear();
    this.seenToolCalls.clear();
    this.boundaryMs = Number.NaN;
    this.lastDiscoveryAt = 0;
    this.rootDenied = false;
    this.oldFilesSkipped = 0;
    this.cappedFilesSkipped = 0;
    this.outOfBoundaryLines = 0;
    this.invalidLines = 0;
    this.ignoredLines = 0;
    this.readFailures = 0;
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
        sourceSessionId: state.fileHash,
        agentIds: [state.agentId],
        startedAt: state.startedAt,
        ...(state.endedAt ? { endedAt: state.endedAt } : {}),
        lastObservedAt: state.lastObservedAt,
      });
    }
    return result;
  }

  async backfill(_sinceCursor: string | null, _limit: number): Promise<AdapterBackfill> {
    // Passive metadata tail only: no historical backfill is claimed.
    return { events: [], nextCursor: null, hasMore: false };
  }

  async subscribe(onEvent: (event: AdapterEvent) => void): Promise<() => void> {
    const connection = this.connection;
    if (!connection || connection.signal.aborted) throw new Error('Command Code adapter is not connected');
    const scheduler = new PollScheduler();
    return scheduler.start(async () => {
      const events = await this.collect();
      for (const event of events) {
        try {
          onEvent(event);
        } catch {
          // A consumer failure must never break observation of the coding tool.
        }
      }
      return events.length > 0 ? 'changed' : 'unchanged';
    }, connection.signal);
  }

  getCapabilities(): AdapterCapabilities {
    const supported = new Set<string>(['sessions', 'tokenTotals', 'toolCalls', 'status']);
    return Object.fromEntries(CAPABILITY_KEYS.map((key) => [key, supported.has(key)])) as AdapterCapabilities;
  }

  getHealth(): AdapterHealthPayload {
    return { ...this.health };
  }

  async getUsage(runtimeSessionId: Id): Promise<UsagePayload | null> {
    const totals = this.usageTotals.get(runtimeSessionId);
    if (!totals) return null;
    const observed = this.usageObserved.get(runtimeSessionId) ?? emptyObservation();
    const state = [...this.sessions.values()].find((candidate) => candidate.runtimeSessionId === runtimeSessionId);
    return {
      usageMode: 'cumulative',
      // A counter the source never reported stays unknown, never a zero.
      inputTokens: observed.inputTokens ? totals.inputTokens : null,
      outputTokens: observed.outputTokens ? totals.outputTokens : null,
      cacheReadTokens: observed.cacheReadTokens ? totals.cacheReadTokens : null,
      cacheWriteTokens: observed.cacheWriteTokens ? totals.cacheWriteTokens : null,
      reasoningTokens: null,
      usageKey: runtimeSessionId,
      attribution: 'self',
      ...(state?.model ? { model: state.model } : {}),
      provider: 'deepseek',
    };
  }

  /** Runs one bounded poll. Public for deterministic tests and the supervisor's wiring. */
  async collect(): Promise<readonly AdapterEvent[]> {
    const connection = this.connection;
    if (!connection || connection.signal.aborted) return [];
    const current = (): boolean => this.connection === connection && !connection.signal.aborted;
    const events: AdapterEvent[] = [];
    const readFailuresBefore = this.readFailures;

    try {
      const now = Date.now();
      let rootDenied = false;
      if (now - this.lastDiscoveryAt >= this.discoveryIntervalMs) {
        this.lastDiscoveryAt = now;
        rootDenied = await this.refresh(connection, events);
        if (!current()) return events;
      }
      await this.pollFiles(events, current);
      if (!current()) return events;
      this.applyLifecycle(events);

      if (rootDenied || this.rootDenied) {
        this.reportRootDenied(events);
      } else if (this.inventory.size === 0) {
        this.pushHealth(events, 'degraded', NO_RUNS_REASON);
      }
    } catch (error) {
      // A poll racing a disconnect (or re-connect) is expected, not a source failure.
      if (this.connection !== connection) return events;
      this.noteReadFailure(error, events);
    }

    if (
      this.readFailures === readFailuresBefore && !this.rootDenied
      && events.some((event) => event.type !== 'adapter.health')
    ) {
      this.health = { status: 'healthy', lastEventAt: events.at(-1)?.sourceTimestamp ?? new Date().toISOString() };
    }
    return events;
  }

  private async refresh(connection: ConnectionOptions, events?: AdapterEvent[]): Promise<boolean> {
    this.rootDenied = false;
    const discovered = new Map<string, SourceFile>();
    await this.collectDirectory(this.runsDir, false, discovered, connection);
    await this.collectDirectory(this.partialsDir, true, discovered, connection);
    if (this.connection !== connection || connection.signal.aborted) return this.rootDenied;

    const now = Date.now();
    const fresh = [...discovered.values()].filter((entry) => entry.mtimeMs >= now - this.maxAgeMs);
    fresh.sort((left, right) => right.mtimeMs - left.mtimeMs || left.path.localeCompare(right.path));
    const selected = fresh.slice(0, this.maxFiles);
    this.oldFilesSkipped = discovered.size - fresh.length;
    this.cappedFilesSkipped = Math.max(0, fresh.length - selected.length);

    this.inventory.clear();
    for (const entry of selected) this.inventory.set(entry.path, entry);

    for (const path of [...this.sessions.keys()]) {
      if (!this.inventory.has(path)) this.dropSession(path, events);
    }
    for (const path of [...this.tailers.keys()]) {
      if (!this.inventory.has(path)) {
        this.tailers.delete(path);
        this.tailerMalformed.delete(path);
        this.tailerOversize.delete(path);
      }
    }
    for (const entry of selected) {
      if (this.tailers.has(entry.path)) continue;
      const tailer = new IncrementalJsonlTailer(entry.path, this.guard, this.chunkBytes);
      try {
        await tailer.seed(false);
      } catch (error) {
        if (isMissingFile(error) || error instanceof PathDeniedError) continue;
        throw error;
      }
      this.tailers.set(entry.path, tailer);
    }
    return this.rootDenied;
  }

  private async collectDirectory(
    directory: string, partial: boolean, discovered: Map<string, SourceFile>, connection: ConnectionOptions,
  ): Promise<void> {
    const children = await this.listSourceDirectory(directory, connection);
    for (const child of children) {
      if (this.connection !== connection || connection.signal.aborted) return;
      const parsed = parseSourceName(basename(child), partial);
      if (parsed === null) continue;
      try {
        const info = await this.guard.statFile(child);
        // A hardlink can alias a file outside the event stream; do not follow it.
        if (info.nlink > 1) continue;
        discovered.set(child, {
          path: child,
          name: parsed.job,
          partial,
          mtimeMs: info.mtimeMs,
          birthtimeMs: info.birthtimeMs,
          startedAt: startedAtFor(parsed.epochSecs, info.mtimeMs, info.birthtimeMs, partial),
        });
      } catch (error) {
        if (!isMissingFile(error) && !(error instanceof PathDeniedError)) throw error;
      }
    }
  }

  private async listSourceDirectory(directory: string, connection: ConnectionOptions): Promise<readonly string[]> {
    if (this.connection !== connection || connection.signal.aborted) return [];
    try {
      return await this.guard.listDirectory(directory, MAX_LISTED_ENTRIES);
    } catch (error) {
      if (isMissingFile(error)) return [];
      if (error instanceof PathDeniedError) {
        this.rootDenied = true;
        return [];
      }
      throw error;
    }
  }

  private dropSession(path: string, events?: AdapterEvent[]): void {
    const dropping = this.sessions.get(path);
    if (events && dropping && !dropping.terminal) {
      this.finishSession(dropping, 'disconnected', new Date().toISOString(), events);
    }
    const state = this.sessions.get(path);
    if (state) {
      this.usageTotals.delete(state.runtimeSessionId);
      this.usageObserved.delete(state.runtimeSessionId);
      for (const prefix of ['agent', 'status', 'tool', 'usage', 'idle']) {
        this.seenEvents.deletePrefix(`${prefix}:${state.runtimeSessionId}`);
      }
      this.seenUsage.deletePrefix(`${state.fileHash}:`);
      this.seenToolCalls.deletePrefix(`${state.runtimeSessionId}:`);
    }
    this.sessions.delete(path);
  }

  private async pollFiles(events: AdapterEvent[], current: () => boolean): Promise<void> {
    const entries = [...this.tailers.entries()];
    let remaining = POLL_BYTE_BUDGET;
    for (const [path, tailer] of entries) {
      if (!current()) return;
      // Each read is bounded by chunkBytes, so this check bounds the shared budget.
      if (remaining < this.chunkBytes) return;
      const file = this.inventory.get(path);
      if (!file) continue;
      for (;;) {
        if (!current()) return;
        let result;
        try {
          result = await tailer.poll();
        } catch (error) {
          if (isMissingFile(error)) {
            this.tailers.delete(path);
            this.tailerMalformed.delete(path);
            this.tailerOversize.delete(path);
          } else {
            this.noteReadFailure(error, events);
          }
          break;
        }
        remaining = Math.max(0, remaining - result.bytesRead);
        const previousMalformed = this.tailerMalformed.get(path) ?? 0;
        if (result.malformedLines > previousMalformed) {
          this.invalidLines += result.malformedLines - previousMalformed;
          this.tailerMalformed.set(path, result.malformedLines);
        }
        const previousOversize = this.tailerOversize.get(path) ?? 0;
        if (result.oversizeLines > previousOversize) {
          this.invalidLines += result.oversizeLines - previousOversize;
          this.tailerOversize.set(path, result.oversizeLines);
        }
        if (!this.withinBoundary(file.mtimeMs)) {
          this.outOfBoundaryLines += result.records.length;
        } else {
          const timestamp = new Date(file.mtimeMs).toISOString();
          for (const record of result.records) {
            if (!current()) return;
            const line = parseCommandCodeLine(record.value);
            if (!line) {
              if (isCommandCodeEnvelope(record.value)) this.ignoredLines++;
              else this.invalidLines++;
              continue;
            }
            this.applyLine(file, line, timestamp, events);
          }
          // A partial is a failed run: only fail it once its whole file has been
          // drained in this poll, so its metadata is never lost.
          if (result.atEnd && file.partial) this.finishPartial(file, timestamp, events);
        }
        // Drain the file within the byte budget so a large run is read once,
        // then only appended bytes.
        if (result.bytesRead === 0 || result.atEnd || remaining <= 0) break;
      }
    }
  }

  private applyLine(file: SourceFile, line: CommandCodeLine, timestamp: Timestamp, events: AdapterEvent[]): void {
    if (line.kind === 'result') {
      const state = this.ensureSession(file, timestamp, events, 'active', 'run observed', null);
      if (state.terminal) return;
      if (line.usage) this.applyResultUsage(state, line.usage, timestamp, events);
      state.resultSeen = true;
      // A partial is always reported failed by finishPartial after the drain.
      if (!file.partial) this.finishSession(state, 'completed', timestamp, events);
      return;
    }
    const transition = transitionFor(line.type);
    if (transition === null) return;
    const state = this.ensureSession(file, timestamp, events, transition.status, transition.activity, line.model);
    if (state.terminal) return;
    if (line.model) this.updateModel(state, line.model, timestamp, events);
    if (line.type === 'turn_end') {
      state.turns += 1;
      if (line.usage) this.emitTurnUsage(state, line.usage, line.turnNumber, timestamp, events);
    }
    this.handleTool(state, line, timestamp, events);
    this.applyTransition(state, transition, line.type, timestamp, events);
  }

  private ensureSession(
    file: SourceFile, timestamp: Timestamp, events: AdapterEvent[], status: AgentStatus, activity: string,
    model: string | null,
  ): FileSession {
    const connection = this.connection;
    if (!connection) throw new Error('not connected');
    const fileHash = opaqueId(file.path);
    const runtimeSessionId = `${this.id}:${connection.connectionId}:${fileHash}`;
    let state = this.sessions.get(file.path);
    if (!state) {
      state = {
        path: file.path,
        name: file.name,
        fileHash,
        runtimeSessionId,
        agentId: runtimeSessionId,
        model,
        announcedModel: model,
        status,
        activity,
        startedAt: file.startedAt,
        lastObservedAt: timestamp,
        endedAt: null,
        terminal: false,
        idleEmitted: false,
        resultSeen: false,
        turns: 0,
        toolCalls: 0,
        pendingTools: new Map(),
      };
      this.sessions.set(file.path, state);
      this.push(events, 'agent.started', {
        status,
        statusProvenance: REPORTED_PROVENANCE,
        name: file.name,
        provider: 'deepseek',
        activity,
        ...(model ? { model } : {}),
      }, {
        eventId: `agent:${runtimeSessionId}:started`,
        sourceTimestamp: timestamp,
        runtimeSessionId,
        agentId: runtimeSessionId,
      }, this.eventContext(fileHash));
      return state;
    }

    if (state.lastObservedAt === null || Date.parse(timestamp) > Date.parse(state.lastObservedAt)) {
      state.lastObservedAt = timestamp;
    }
    if (state.terminal) return state;
    state.idleEmitted = false;
    return state;
  }

  private updateModel(state: FileSession, model: string, timestamp: Timestamp, events: AdapterEvent[]): void {
    if (model === state.model) return;
    state.model = model;
    if (state.announcedModel === model) return;
    state.announcedModel = model;
    this.push(events, 'agent.status', {
      status: state.status,
      statusProvenance: REPORTED_PROVENANCE,
      name: state.name,
      provider: 'deepseek',
      activity: state.activity,
      model,
    }, {
      eventId: `status:${state.runtimeSessionId}:model:${opaqueId(model)}`,
      sourceTimestamp: timestamp,
      runtimeSessionId: state.runtimeSessionId,
      agentId: state.agentId,
    }, this.eventContext(state.fileHash));
  }

  private applyTransition(
    state: FileSession, transition: Transition, type: string, timestamp: Timestamp, events: AdapterEvent[],
  ): void {
    if (state.terminal) return;
    if (state.status === transition.status && state.activity === transition.activity) return;
    state.status = transition.status;
    state.activity = transition.activity;
    this.push(events, 'agent.status', {
      status: transition.status,
      statusProvenance: REPORTED_PROVENANCE,
      name: state.name,
      provider: 'deepseek',
      activity: transition.activity,
      ...(state.model ? { model: state.model } : {}),
    }, {
      eventId: `status:${state.runtimeSessionId}:${type}:${timestamp}`,
      sourceTimestamp: timestamp,
      runtimeSessionId: state.runtimeSessionId,
      agentId: state.agentId,
    }, this.eventContext(state.fileHash));
  }

  private handleTool(state: FileSession, line: CommandCodeLine, timestamp: Timestamp, events: AdapterEvent[]): void {
    if (line.kind !== 'event') return;
    const name = line.toolName;
    let invocationId = line.toolCallId ?? null;
    if (invocationId === null && name) {
      let suffix = 0;
      while (state.pendingTools.has(`${timestamp}:${name}:${suffix}`)) suffix++;
      invocationId = `${timestamp}:${name}:${suffix}`;
    }
    if (invocationId === null) return;
    if (line.type === 'tool_queued' || line.type === 'tool_running') {
      if (!name) return;
      if (state.pendingTools.size >= 256) state.pendingTools.delete(state.pendingTools.keys().next().value as string);
      state.pendingTools.set(invocationId, name);
      if (this.seenToolCalls.add(`${state.runtimeSessionId}:${invocationId}`)) state.toolCalls++;
      this.push(events, 'tool.started', { tool: name, invocationId }, {
        eventId: `tool:${state.runtimeSessionId}:${opaqueId(invocationId)}:started`,
        sourceTimestamp: timestamp,
        runtimeSessionId: state.runtimeSessionId,
        agentId: state.agentId,
        correlationId: `${this.id}:${state.fileHash}:${opaqueId(invocationId)}`,
      }, this.eventContext(state.fileHash));
      return;
    }
    if (line.type !== 'tool_completed') return;
    const resolved = name ?? state.pendingTools.get(invocationId);
    if (resolved === undefined) return;
    if (this.seenToolCalls.add(`${state.runtimeSessionId}:${invocationId}`)) state.toolCalls++;
    state.pendingTools.delete(invocationId);
    this.push(events, 'tool.completed', { tool: resolved, invocationId }, {
      eventId: `tool:${state.runtimeSessionId}:${opaqueId(invocationId)}:completed`,
      sourceTimestamp: timestamp,
      runtimeSessionId: state.runtimeSessionId,
      agentId: state.agentId,
      correlationId: `${this.id}:${state.fileHash}:${opaqueId(invocationId)}`,
    }, this.eventContext(state.fileHash));
  }

  private emitTurnUsage(
    state: FileSession, usage: CommandCodeUsage, turnNumber: number | null, timestamp: Timestamp, events: AdapterEvent[],
  ): void {
    // Key by turn identity, not the timestamp alone: distinct turns can share
    // a file mtime and must still each be counted.
    const usageKey = `${state.fileHash}:turn:${turnNumber ?? ''}:${timestamp}`;
    if (!this.seenUsage.add(usageKey)) return;
    const emitted = this.push(events, 'metric.usage', this.usagePayload(usage, state.model, usageKey), {
      eventId: `usage:${state.runtimeSessionId}:${opaqueId(usageKey)}`,
      sourceTimestamp: timestamp,
      runtimeSessionId: state.runtimeSessionId,
      agentId: state.agentId,
    }, this.eventContext(state.fileHash));
    if (!emitted) return;
    this.accumulate(state, usage);
  }

  /**
   * A result line's usage is the authoritative total for the run. When per-turn
   * usage was already emitted it is echoed, so its counters are adopted without
   * emitting them again; when it is the only usage source it is emitted once.
   */
  private applyResultUsage(
    state: FileSession, usage: CommandCodeUsage, timestamp: Timestamp, events: AdapterEvent[],
  ): void {
    const observed = this.usageObserved.get(state.runtimeSessionId) ?? emptyObservation();
    const hadUsage = observed.inputTokens || observed.outputTokens || observed.cacheReadTokens || observed.cacheWriteTokens;
    if (hadUsage) {
      const totals = this.usageTotals.get(state.runtimeSessionId) ?? emptyTotals();
      if (usage.inputTokens !== null) totals.inputTokens = usage.inputTokens;
      if (usage.outputTokens !== null) totals.outputTokens = usage.outputTokens;
      if (usage.cacheReadTokens !== null) totals.cacheReadTokens = usage.cacheReadTokens;
      if (usage.cacheWriteTokens !== null) totals.cacheWriteTokens = usage.cacheWriteTokens;
      this.usageTotals.set(state.runtimeSessionId, totals);
      this.markObserved(state.runtimeSessionId, usage);
      return;
    }
    const usageKey = `${state.fileHash}:result`;
    if (!this.seenUsage.add(usageKey)) return;
    const emitted = this.push(events, 'metric.usage', this.usagePayload(usage, state.model, usageKey), {
      eventId: `usage:${state.runtimeSessionId}:${opaqueId(usageKey)}`,
      sourceTimestamp: timestamp,
      runtimeSessionId: state.runtimeSessionId,
      agentId: state.agentId,
    }, this.eventContext(state.fileHash));
    if (!emitted) return;
    this.accumulate(state, usage);
  }

  private usagePayload(usage: CommandCodeUsage, model: string | null, usageKey: string): UsagePayload {
    return {
      usageMode: 'delta',
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
      reasoningTokens: null,
      usageKey,
      attribution: 'self',
      ...(model ? { model } : {}),
      provider: 'deepseek',
    };
  }

  private accumulate(state: FileSession, usage: CommandCodeUsage): void {
    const totals = this.usageTotals.get(state.runtimeSessionId) ?? emptyTotals();
    addUsage(totals, {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
      reasoningTokens: null,
    });
    this.usageTotals.set(state.runtimeSessionId, totals);
    this.markObserved(state.runtimeSessionId, usage);
  }

  private markObserved(runtimeSessionId: Id, usage: CommandCodeUsage): void {
    const observed = this.usageObserved.get(runtimeSessionId) ?? emptyObservation();
    if (usage.inputTokens !== null) observed.inputTokens = true;
    if (usage.outputTokens !== null) observed.outputTokens = true;
    if (usage.cacheReadTokens !== null) observed.cacheReadTokens = true;
    if (usage.cacheWriteTokens !== null) observed.cacheWriteTokens = true;
    this.usageObserved.set(runtimeSessionId, observed);
  }

  private finishSession(state: FileSession, status: AgentStatus, timestamp: Timestamp, events: AdapterEvent[]): void {
    if (state.terminal) return;
    state.status = status;
    state.activity = status === 'completed' ? 'run completed' : status === 'failed' ? 'run failed' : 'run ended';
    state.terminal = true;
    state.endedAt = timestamp;
    this.push(events, 'agent.stopped', {
      status,
      statusProvenance: REPORTED_PROVENANCE,
      name: state.name,
      provider: 'deepseek',
      ...(state.model ? { model: state.model } : {}),
    }, {
      eventId: `agent:${state.runtimeSessionId}:stopped:${timestamp}`,
      sourceTimestamp: timestamp,
      runtimeSessionId: state.runtimeSessionId,
      agentId: state.agentId,
    }, this.eventContext(state.fileHash));
  }

  /** Fails a drained partial with endedAt fixed to the file mtime. */
  private finishPartial(file: SourceFile, timestamp: Timestamp, events: AdapterEvent[]): void {
    const state = this.sessions.get(file.path);
    if (!state || state.terminal) return;
    this.finishSession(state, 'failed', timestamp, events);
  }

  private applyLifecycle(events: AdapterEvent[]): void {
    const now = Date.now();
    for (const state of this.sessions.values()) {
      if (state.terminal) continue;
      const file = this.inventory.get(state.path);
      if (!file) continue;
      const age = now - file.mtimeMs;
      if (age >= this.maxAgeMs) {
        this.finishSession(state, 'disconnected', new Date(file.mtimeMs).toISOString(), events);
        continue;
      }
      if (state.idleEmitted || age < this.idleAfterMs) continue;
      if (state.status !== 'active' && state.status !== 'awaiting_tool') continue;
      state.status = 'idle';
      state.activity = 'no events';
      state.idleEmitted = true;
      this.push(events, 'agent.idle', {
        status: 'idle',
        statusProvenance: DERIVED_PROVENANCE,
        name: state.name,
        provider: 'deepseek',
        activity: 'no events',
        ...(state.model ? { model: state.model } : {}),
      }, {
        eventId: `idle:${state.runtimeSessionId}:${state.lastObservedAt ?? file.mtimeMs}`,
        sourceTimestamp: new Date(now).toISOString(),
        quality: 'derived',
        runtimeSessionId: state.runtimeSessionId,
        agentId: state.agentId,
      }, this.eventContext(state.fileHash));
    }
  }

  private eventContext(sourceSessionId: string | null): EventContext {
    const connection = this.connection;
    return {
      integrationId: this.id,
      connectionId: connection?.connectionId ?? 'unknown',
      workSessionId: connection?.workSessionId ?? 'unknown',
      sourceVersion: null,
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

  private withinBoundary(mtimeMs: number): boolean {
    if (!Number.isFinite(this.boundaryMs)) return false;
    return Number.isFinite(mtimeMs) && mtimeMs >= this.boundaryMs;
  }

  private noteReadFailure(error: unknown, events?: AdapterEvent[]): void {
    this.readFailures++;
    const reason = error instanceof PathDeniedError
      ? 'A denied Command Code source path was skipped'
      : 'A Command Code run file could not be read';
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

  /** Reports a guard-rejected root once per read-failure count; the reason is fixed and path-free. */
  private reportRootDenied(events: AdapterEvent[]): void {
    this.health = { status: 'degraded', lastEventAt: this.health.lastEventAt, reason: ROOT_DENIED_REASON };
    this.pushHealth(events, 'degraded', ROOT_DENIED_REASON);
  }

  /** Diagnostics without paths or content. */
  getDiagnostics(): {
    files: number; fileLimit: number; tailers: number; sessions: number; discoveredFiles: number;
    toolCallsReported: number; turnsReported: number; oldFilesSkipped: number; cappedFilesSkipped: number;
    outOfBoundaryLines: number; invalidLines: number; ignoredLines: number; readFailures: number;
    sourceVersion: string | null;
  } {
    let toolCallsReported = 0;
    let turnsReported = 0;
    for (const state of this.sessions.values()) {
      toolCallsReported += state.toolCalls;
      turnsReported += state.turns;
    }
    return {
      files: this.inventory.size,
      fileLimit: this.maxFiles,
      tailers: this.tailers.size,
      sessions: this.sessions.size,
      discoveredFiles: this.inventory.size + this.oldFilesSkipped + this.cappedFilesSkipped,
      toolCallsReported,
      turnsReported,
      oldFilesSkipped: this.oldFilesSkipped,
      cappedFilesSkipped: this.cappedFilesSkipped,
      outOfBoundaryLines: this.outOfBoundaryLines,
      invalidLines: this.invalidLines,
      ignoredLines: this.ignoredLines,
      readFailures: this.readFailures,
      sourceVersion: null,
    };
  }
}

export function createCommandCodeAdapter(options: CommandCodeAdapterOptions = {}): CommandCodeAdapter {
  return new CommandCodeAdapter(options);
}
