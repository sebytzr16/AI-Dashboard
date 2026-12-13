import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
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
import { dshTimestampOrNull, parseDshLine, SUPPORTED_DSH_VERSIONS, type DshLine } from './parse.js';
import { DSH_JOBS_DIR, DSH_RUNS_DIR, dshRoots } from './paths.js';

export { dshRoots, DSH_JOBS_DIR, DSH_RUNS_DIR } from './paths.js';
export type { DshPathOptions } from './paths.js';

const MAX_JOBS = 64;
const JOB_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_LISTED_ENTRIES = 2048;
const MAX_JOB_FILE_BYTES = 64 * 1024;
const MAX_READ_BYTES = 8 * 1024 * 1024;
const POLL_BYTE_BUDGET = 16 * 1024 * 1024;
const MAX_LISTED_SESSIONS = 128;
const IDLE_AFTER_MS = 60_000;
const NO_RUNS_REASON = 'No readable DSH run files found';
const ROOT_DENIED_REASON = 'root_denied';
const UNKNOWN_STATUS: Provenance = { quality: 'unavailable', method: 'unknown' };

type JobFileKind = 'run' | 'start' | 'exit' | 'progress';

interface JobFileInfo {
  path: string;
  mtimeMs: number;
  size: number;
}

interface JobInventory {
  job: string;
  files: Partial<Record<JobFileKind, JobFileInfo>>;
  mtimeMs: number;
}

interface TailerEntry {
  tailer: IncrementalJsonlTailer;
  job: string;
}

interface JobState {
  job: string;
  jobHash: string;
  runtimeSessionId: Id;
  agentId: Id;
  name: string;
  model: string | null;
  announcedModel: string | null;
  status: AgentStatus;
  activity: string;
  startedAt: Timestamp | null;
  lastObservedAt: Timestamp | null;
  endedAt: Timestamp | null;
  terminal: boolean;
  idleEmitted: boolean;
  pendingTool: { name: string; invocationId: string } | null;
}

interface JobFileState {
  startKey: string | null;
  exitKey: string | null;
  progressKey: string | null;
  progressCount: number | null;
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

class StaleSourceError extends Error {}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT';
}

/** Stable opaque identity for a raw job name; the name itself never becomes an id. */
function opaqueId(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function fileKey(file: JobFileInfo): string {
  return `${file.mtimeMs}:${file.size}`;
}

function emptyTotals(): UsageTotals {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
}

function emptyObservation(): UsageObservation {
  return { inputTokens: false, outputTokens: false, cacheReadTokens: false, cacheWriteTokens: false };
}

function transitionFor(type: string): Transition | null {
  switch (type) {
    case 'job_start':
      return { status: 'active', activity: 'job started' };
    case 'run_start':
      return { status: 'active', activity: 'run started' };
    case 'model_request_start':
      return { status: 'active', activity: 'model request' };
    case 'model_request_end':
      return { status: 'active', activity: 'model request complete' };
    case 'turn_start':
      return { status: 'active', activity: 'turn started' };
    case 'turn_end':
      return { status: 'idle', activity: 'turn ended' };
    case 'tool_queued':
      return { status: 'awaiting_tool', activity: 'tool queued' };
    case 'tool_completed':
      return { status: 'active', activity: 'tool completed' };
    case 'tool_errored':
      return { status: 'active', activity: 'tool errored' };
    case 'result':
      return { status: 'active', activity: 'result' };
    default:
      return null;
  }
}

function jobFileKind(path: string): { job: string; kind: Exclude<JobFileKind, 'run'> } | null {
  const name = basename(path);
  for (const kind of ['start', 'exit', 'progress'] as const) {
    const suffix = `.${kind}`;
    if (name.length > suffix.length && name.endsWith(suffix)) {
      return { job: name.slice(0, -suffix.length), kind };
    }
  }
  return null;
}

function runJobName(path: string): string | null {
  const name = basename(path);
  const suffix = '.jsonl';
  return name.length > suffix.length && name.endsWith(suffix) ? name.slice(0, -suffix.length) : null;
}

function parseEpoch(text: string): Timestamp | null {
  const value = Number(text.trim());
  return Number.isFinite(value) ? dshTimestampOrNull(value) : null;
}

function parseExitCode(text: string): number | null {
  const match = /^\s*(-?\d+)/.exec(text);
  if (!match || match[1] === undefined) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) ? value : null;
}

function parseCount(text: string): number | null {
  const match = /^\s*(\d+)/.exec(text);
  if (!match || match[1] === undefined) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) ? value : null;
}

export interface DshAdapterOptions extends PassiveAdapterOptions {
  /** Explicit DSH root; defaults to `$DSH_HOME` or `<home>/.dsh`. */
  rootDir?: string;
  /** Environment source for DSH_HOME; ignored when homeDir is an explicit test root. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Newest jobs retained by mtime. */
  maxJobs?: number;
  /** Jobs older than this are ignored. */
  maxAgeMs?: number;
  /** How long a job may stay silent before it is surfaced as idle. */
  idleAfterMs?: number;
}

/**
 * Passive read-only DSH (DeepSeek Harness) observer.
 *
 * Sources: `~/.dsh/runs/<job>.jsonl` (metadata-only JSON lines) and the
 * `~/.dsh/jobs/<job>.start` / `.exit` / `.progress` sidecars. The `.cmd` and
 * `.log` files next to them can contain prompt text and are never requested or
 * opened. `$DSH_HOME` relocates the root.
 *
 * One agent is reported per job. Status is reported from the observed events
 * (active while a model request or tool is in flight, awaiting_tool between
 * `tool_queued` and `tool_completed`, completed on `job_end`/exit 0, failed on
 * a nonzero exit), an `.start` file alone yields an explicitly unknown agent,
 * and a job silent for 60 s becomes idle (derived, not reported).
 *
 * Usage counters come only from `usage` objects on run lines; nothing is
 * inferred, priced or estimated. Run files are tailed by byte offset through
 * the shared incremental reader, and only the newest 64 jobs modified within
 * the last 24 hours are tracked.
 */
export class DshAdapter implements Adapter {
  readonly id: Id = 'dsh';
  readonly name = 'DeepSeek Harness';
  readonly supportedVersions: readonly string[] = SUPPORTED_DSH_VERSIONS;

  private readonly rootDir: string;
  private readonly discoveryIntervalMs: number;
  private readonly chunkBytes: number;
  private readonly maxJobs: number;
  private readonly maxAgeMs: number;
  private readonly idleAfterMs: number;
  private readonly guard: PathGuard;
  private readonly tailers = new Map<string, TailerEntry>();
  private readonly tailerMalformed = new Map<string, number>();
  private readonly inventory = new Map<string, JobInventory>();
  private readonly jobs = new Map<string, JobState>();
  private readonly jobFiles = new Map<string, JobFileState>();
  private readonly startByJob = new Map<string, Timestamp>();
  private readonly usageTotals = new Map<Id, UsageTotals>();
  private readonly usageObserved = new Map<Id, UsageObservation>();
  private readonly seenEvents = new BoundedIdSet(20_000);
  private readonly seenUsage = new BoundedIdSet(20_000);
  private connection: ConnectionOptions | null = null;
  private health: AdapterHealthPayload = { status: 'disconnected', lastEventAt: null };
  private sourceVersion: string | null = null;
  private boundaryMs = Number.NaN;
  private lastDiscoveryAt = 0;
  private pollContinuation: string | null = null;
  private rootDenied = false;
  private oldJobsSkipped = 0;
  private cappedJobsSkipped = 0;
  private outOfBoundaryLines = 0;
  private invalidLines = 0;
  private readFailures = 0;

  constructor(options: DshAdapterOptions = {}) {
    const roots = dshRoots(
      options.homeDir !== undefined
        // An explicit home must stay hermetic: do not let the environment redirect it.
        ? { home: options.homeDir, env: {} }
        : { env: options.env ?? process.env },
    );
    this.rootDir = options.rootDir ?? roots[0] ?? join(homedir(), '.dsh');
    this.discoveryIntervalMs = Math.max(0, options.discoveryIntervalMs ?? 5000);
    this.chunkBytes = Math.max(1, Math.min(options.chunkBytes ?? DEFAULT_READ_CHUNK_BYTES, MAX_READ_BYTES));
    this.maxJobs = Math.max(1, Math.trunc(options.maxJobs ?? MAX_JOBS));
    this.maxAgeMs = Math.max(0, options.maxAgeMs ?? JOB_MAX_AGE_MS);
    this.idleAfterMs = Math.max(0, options.idleAfterMs ?? IDLE_AFTER_MS);
    this.guard = createRootGuard(this.rootDir, options);
  }

  async detect(signal: AbortSignal): Promise<AdapterDetection> {
    if (signal.aborted) return { detected: false, sourceVersion: null, permissionRequired: false, reason: 'Aborted' };
    try {
      const info = await this.guard.statPath(this.rootDir);
      if (!info.isDirectory()) {
        return {
          detected: false, sourceVersion: this.sourceVersion, permissionRequired: false,
          reason: 'DSH home is not a directory',
        };
      }
      return { detected: true, sourceVersion: this.sourceVersion, permissionRequired: false };
    } catch {
      return {
        detected: false, sourceVersion: null, permissionRequired: false,
        reason: 'DSH home directory not found or not readable',
      };
    }
  }

  async connect(options: ConnectionOptions): Promise<void> {
    if (this.connection && !this.connection.signal.aborted) throw new Error('DSH adapter is already connected');
    await this.disconnect();
    this.connection = options;
    this.boundaryMs = Date.parse(options.boundary.startedAt);
    this.health = { status: 'connecting', lastEventAt: null };
    this.lastDiscoveryAt = Date.now();
    const rootDenied = await this.refresh(options);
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
    this.inventory.clear();
    this.jobs.clear();
    this.jobFiles.clear();
    this.startByJob.clear();
    this.usageTotals.clear();
    this.usageObserved.clear();
    this.seenEvents.clear();
    this.seenUsage.clear();
    this.sourceVersion = null;
    this.boundaryMs = Number.NaN;
    this.lastDiscoveryAt = 0;
    this.pollContinuation = null;
    this.rootDenied = false;
    this.oldJobsSkipped = 0;
    this.cappedJobsSkipped = 0;
    this.outOfBoundaryLines = 0;
    this.invalidLines = 0;
    this.readFailures = 0;
    this.health = { status: 'disconnected', lastEventAt: null };
  }

  async listSessions(): Promise<readonly RuntimeSession[]> {
    const connection = this.connection;
    if (!connection) return [];
    const result: RuntimeSession[] = [];
    for (const state of this.jobs.values()) {
      if (result.length >= MAX_LISTED_SESSIONS) break;
      result.push({
        id: state.runtimeSessionId,
        workSessionId: connection.workSessionId,
        connectionId: connection.connectionId,
        sourceSessionId: state.jobHash,
        agentIds: [state.agentId],
        ...(state.startedAt ? { startedAt: state.startedAt } : {}),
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
    if (!connection || connection.signal.aborted) throw new Error('DSH adapter is not connected');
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
    const state = [...this.jobs.values()].find((candidate) => candidate.runtimeSessionId === runtimeSessionId);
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
        rootDenied = await this.refresh(connection);
        if (!current()) return events;
      }
      await this.processStartFiles(events, current);
      if (!current()) return events;
      await this.pollRunFiles(events, current);
      if (!current()) return events;
      await this.processExitFiles(events, current);
      if (!current()) return events;
      await this.processProgressFiles(events, current);
      this.applyIdle(events);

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

  private async refresh(connection: ConnectionOptions): Promise<boolean> {
    this.rootDenied = false;
    let rootInfo;
    try {
      rootInfo = await this.guard.statPath(this.rootDir);
    } catch (error) {
      this.inventory.clear();
      if (error instanceof PathDeniedError) {
        this.rootDenied = true;
        return true;
      }
      if (isMissingFile(error)) return false;
      throw error;
    }
    if (!rootInfo.isDirectory()) {
      this.inventory.clear();
      return false;
    }

    const discovered = new Map<string, JobInventory>();
    await this.collectRunFiles(discovered, connection);
    await this.collectJobFiles(discovered, connection);
    if (this.connection !== connection || connection.signal.aborted) return this.rootDenied;

    const now = Date.now();
    const fresh = [...discovered.values()].filter((entry) => entry.mtimeMs >= now - this.maxAgeMs);
    fresh.sort((left, right) => right.mtimeMs - left.mtimeMs || left.job.localeCompare(right.job));
    const selected = fresh.slice(0, this.maxJobs);
    this.oldJobsSkipped = discovered.size - fresh.length;
    this.cappedJobsSkipped = Math.max(0, fresh.length - selected.length);

    const next = new Map<string, JobInventory>();
    for (const entry of selected) next.set(entry.job, entry);
    this.inventory.clear();
    for (const [job, entry] of next) this.inventory.set(job, entry);

    for (const job of [...this.jobs.keys()]) {
      if (!next.has(job)) this.dropJob(job);
    }
    for (const job of [...this.jobFiles.keys()]) {
      if (!next.has(job)) this.jobFiles.delete(job);
    }
    for (const job of [...this.startByJob.keys()]) {
      if (!next.has(job)) this.startByJob.delete(job);
    }

    const wantedRuns = new Set<string>();
    for (const entry of next.values()) {
      const run = entry.files.run;
      if (run) wantedRuns.add(run.path);
    }
    for (const path of [...this.tailers.keys()]) {
      if (!wantedRuns.has(path)) {
        this.tailers.delete(path);
        this.tailerMalformed.delete(path);
      }
    }
    for (const entry of next.values()) {
      const run = entry.files.run;
      if (!run || this.tailers.has(run.path)) continue;
      const tailer = new IncrementalJsonlTailer(run.path, this.guard, this.chunkBytes);
      try {
        await tailer.seed(false);
      } catch (error) {
        if (isMissingFile(error) || error instanceof PathDeniedError) continue;
        throw error;
      }
      this.tailers.set(run.path, { tailer, job: entry.job });
    }
    return false;
  }

  private async collectRunFiles(discovered: Map<string, JobInventory>, connection: ConnectionOptions): Promise<void> {
    const children = await this.listSourceDirectory(join(this.rootDir, DSH_RUNS_DIR), connection);
    for (const child of children) {
      const job = runJobName(child);
      if (job === null) continue;
      try {
        const info = await this.guard.statFile(child);
        // A hardlink can alias a .cmd/.log and would otherwise read prompt text.
        if (info.nlink > 1) continue;
        this.recordFile(discovered, job, 'run', child, info.mtimeMs, info.size);
      } catch (error) {
        if (!isMissingFile(error) && !(error instanceof PathDeniedError)) throw error;
      }
      if (this.connection !== connection || connection.signal.aborted) return;
    }
  }

  private async collectJobFiles(discovered: Map<string, JobInventory>, connection: ConnectionOptions): Promise<void> {
    const children = await this.listSourceDirectory(join(this.rootDir, DSH_JOBS_DIR), connection);
    for (const child of children) {
      const parsed = jobFileKind(child);
      if (parsed === null) continue;
      try {
        const info = await this.guard.statFile(child);
        // A .start/.exit/.progress hardlink can alias the job's .cmd/.log.
        if (info.nlink > 1) continue;
        this.recordFile(discovered, parsed.job, parsed.kind, child, info.mtimeMs, info.size);
      } catch (error) {
        if (!isMissingFile(error) && !(error instanceof PathDeniedError)) throw error;
      }
      if (this.connection !== connection || connection.signal.aborted) return;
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

  private recordFile(
    discovered: Map<string, JobInventory>, job: string, kind: JobFileKind, path: string, mtimeMs: number, size: number,
  ): void {
    let entry = discovered.get(job);
    if (!entry) {
      entry = { job, files: {}, mtimeMs: 0 };
      discovered.set(job, entry);
    }
    entry.files[kind] = { path, mtimeMs, size };
    if (mtimeMs > entry.mtimeMs) entry.mtimeMs = mtimeMs;
  }

  private dropJob(job: string): void {
    const state = this.jobs.get(job);
    if (state) {
      this.usageTotals.delete(state.runtimeSessionId);
      this.usageObserved.delete(state.runtimeSessionId);
      for (const prefix of ['agent', 'status', 'tool', 'usage', 'idle']) {
        this.seenEvents.deletePrefix(`${prefix}:${state.runtimeSessionId}`);
      }
      this.seenUsage.deletePrefix(`${state.jobHash}:`);
    }
    this.jobs.delete(job);
    this.jobFiles.delete(job);
    this.startByJob.delete(job);
  }

  private async processStartFiles(events: AdapterEvent[], current: () => boolean): Promise<void> {
    for (const entry of this.inventory.values()) {
      if (!current()) return;
      const file = entry.files.start;
      if (!file) continue;
      const fileState = this.jobFileState(entry.job);
      const key = fileKey(file);
      if (fileState.startKey === key) continue;
      // An oversized sidecar is skipped once; retrying it every poll would grow health events without bound.
      if (file.size > MAX_JOB_FILE_BYTES) {
        fileState.startKey = key;
        this.invalidLines++;
        continue;
      }
      const check = this.checker(current);
      let text: string;
      try {
        text = await this.readJobFile(file, check);
      } catch (error) {
        if (error instanceof StaleSourceError) return;
        // Mark this version handled so an unreadable sidecar reports once, not every poll.
        fileState.startKey = key;
        this.noteReadFailure(error, events);
        continue;
      }
      fileState.startKey = key;
      const started = parseEpoch(text);
      if (started !== null) this.startByJob.set(entry.job, started);
      const observed = new Date(file.mtimeMs).toISOString();
      if (!this.withinBoundary(observed)) continue;
      const state = this.ensureJob(entry.job, observed, events, 'unknown', null, 'start file only', UNKNOWN_STATUS);
      if (started !== null && (state.startedAt === null || Date.parse(started) < Date.parse(state.startedAt))) {
        state.startedAt = started;
      }
    }
  }

  private async processExitFiles(events: AdapterEvent[], current: () => boolean): Promise<void> {
    for (const entry of this.inventory.values()) {
      if (!current()) return;
      const file = entry.files.exit;
      if (!file) continue;
      const fileState = this.jobFileState(entry.job);
      const key = fileKey(file);
      if (fileState.exitKey === key) continue;
      if (file.size > MAX_JOB_FILE_BYTES) {
        fileState.exitKey = key;
        this.invalidLines++;
        continue;
      }
      const check = this.checker(current);
      let text: string;
      try {
        text = await this.readJobFile(file, check);
      } catch (error) {
        if (error instanceof StaleSourceError) return;
        // Mark this version handled so an unreadable sidecar reports once, not every poll.
        fileState.exitKey = key;
        this.noteReadFailure(error, events);
        continue;
      }
      fileState.exitKey = key;
      const code = parseExitCode(text);
      if (code === null) {
        this.invalidLines++;
        continue;
      }
      const observed = new Date(file.mtimeMs).toISOString();
      if (!this.withinBoundary(observed)) continue;
      const state = this.ensureJob(entry.job, observed, events, 'unknown', null, 'exit observed', UNKNOWN_STATUS);
      this.finishJob(state, code, observed, events);
    }
  }

  private async processProgressFiles(events: AdapterEvent[], current: () => boolean): Promise<void> {
    for (const entry of this.inventory.values()) {
      if (!current()) return;
      const file = entry.files.progress;
      if (!file) continue;
      const fileState = this.jobFileState(entry.job);
      const key = fileKey(file);
      if (fileState.progressKey === key) continue;
      if (file.size > MAX_JOB_FILE_BYTES) {
        fileState.progressKey = key;
        this.invalidLines++;
        continue;
      }
      const check = this.checker(current);
      let text: string;
      try {
        text = await this.readJobFile(file, check);
      } catch (error) {
        if (error instanceof StaleSourceError) return;
        // Mark this version handled so an unreadable sidecar reports once, not every poll.
        fileState.progressKey = key;
        this.noteReadFailure(error, events);
        continue;
      }
      fileState.progressKey = key;
      fileState.progressCount = parseCount(text);
    }
  }

  private async pollRunFiles(events: AdapterEvent[], current: () => boolean): Promise<void> {
    const entries = [...this.tailers.entries()];
    let start = 0;
    if (this.pollContinuation !== null) {
      const found = entries.findIndex(([path]) => path === this.pollContinuation);
      start = found >= 0 ? found : 0;
    }
    let remaining = POLL_BYTE_BUDGET;
    let continuation: string | null = null;
    for (let index = start; index < entries.length; index++) {
      if (!current()) {
        continuation = entries[index]?.[0] ?? null;
        break;
      }
      const entry = entries[index];
      if (!entry) break;
      const [path, tailerEntry] = entry;
      // The tailer reads at most chunkBytes, so this check bounds the shared budget.
      if (remaining < this.chunkBytes) {
        continuation = path;
        break;
      }
      let result;
      try {
        result = await tailerEntry.tailer.poll();
      } catch (error) {
        if (isMissingFile(error)) {
          this.tailers.delete(path);
          this.tailerMalformed.delete(path);
          continue;
        }
        this.noteReadFailure(error, events);
        continue;
      }
      remaining = Math.max(0, remaining - result.bytesRead);
      const previousMalformed = this.tailerMalformed.get(path) ?? 0;
      if (result.malformedLines > previousMalformed) {
        this.invalidLines += result.malformedLines - previousMalformed;
        this.tailerMalformed.set(path, result.malformedLines);
      }
      for (const record of result.records) {
        if (!current()) break;
        const line = parseDshLine(record.value);
        if (!line) {
          this.invalidLines++;
          continue;
        }
        this.applyLine(tailerEntry.job, line, events);
      }
    }
    this.pollContinuation = continuation;
  }

  private applyLine(job: string, line: DshLine, events: AdapterEvent[]): void {
    if (line.job !== null && line.job !== job) {
      // A record that names another job is not this tailer's data; never
      // attribute its usage or tools to the file's job.
      this.invalidLines++;
      return;
    }
    if (!this.withinBoundary(line.timestamp)) {
      this.outOfBoundaryLines++;
      return;
    }
    if (line.version !== null && line.version > 0) {
      // An unsupported envelope is not decoded with the v1 schema.
      if (!SUPPORTED_DSH_VERSIONS.some((version) => version === String(line.version))) {
        this.invalidLines++;
        return;
      }
      this.sourceVersion = String(line.version);
    }
    const transition = transitionFor(line.type);
    const state = this.ensureJob(
      job, line.timestamp, events, transition?.status ?? 'unknown', line.model,
      transition?.activity ?? 'observed', transition ? REPORTED_PROVENANCE : UNKNOWN_STATUS,
    );
    if (state.terminal) return;

    if (line.type === 'job_end') {
      if (line.usage) this.emitUsage(state, line, events);
      // A job_end without an exit code is not terminal: let the .exit sidecar decide.
      if (line.exit !== null) this.finishJob(state, line.exit, line.timestamp, events);
      return;
    }
    if (line.usage) this.emitUsage(state, line, events);
    this.handleToolEvent(state, line, events);
    if (transition) this.applyTransition(state, transition, line.type, line.timestamp, events);
  }

  private ensureJob(
    job: string, timestamp: Timestamp, events: AdapterEvent[], status: AgentStatus, model: string | null,
    activity: string, provenance: Provenance,
  ): JobState {
    const connection = this.connection;
    if (!connection) throw new Error('not connected');
    const jobHash = opaqueId(job);
    const runtimeSessionId = `${this.id}:${connection.connectionId}:${jobHash}`;
    let state = this.jobs.get(job);
    if (!state) {
      state = {
        job,
        jobHash,
        runtimeSessionId,
        agentId: runtimeSessionId,
        name: job,
        model,
        announcedModel: model,
        status,
        activity,
        startedAt: this.startByJob.get(job) ?? timestamp,
        lastObservedAt: timestamp,
        endedAt: null,
        terminal: status === 'completed' || status === 'failed' || status === 'cancelled',
        idleEmitted: false,
        pendingTool: null,
      };
      this.jobs.set(job, state);
      this.push(events, 'agent.started', {
        status,
        statusProvenance: provenance,
        name: job,
        provider: 'deepseek',
        activity,
        ...(model ? { model } : {}),
      }, {
        eventId: `agent:${runtimeSessionId}:started`,
        sourceTimestamp: timestamp,
        runtimeSessionId,
        agentId: runtimeSessionId,
      }, this.eventContext(jobHash));
      return state;
    }

    if (state.lastObservedAt === null || Date.parse(timestamp) > Date.parse(state.lastObservedAt)) {
      state.lastObservedAt = timestamp;
    }
    if (state.terminal) return state;
    state.idleEmitted = false;
    if (model && model !== state.model) {
      state.model = model;
      if (state.announcedModel !== model) {
        state.announcedModel = model;
        this.push(events, 'agent.status', {
          status: state.status,
          statusProvenance: REPORTED_PROVENANCE,
          name: state.name,
          provider: 'deepseek',
          activity: state.activity,
          model,
        }, {
          eventId: `status:${runtimeSessionId}:model:${opaqueId(model)}`,
          sourceTimestamp: timestamp,
          runtimeSessionId,
          agentId: state.agentId,
        }, this.eventContext(jobHash));
      }
    }
    return state;
  }

  private applyTransition(
    state: JobState, transition: Transition, type: string, timestamp: Timestamp, events: AdapterEvent[],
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
    }, this.eventContext(state.jobHash));
  }

  private handleToolEvent(state: JobState, line: DshLine, events: AdapterEvent[]): void {
    const name = line.toolName;
    if (line.type === 'tool_queued') {
      if (!name) return;
      const invocationId = line.toolCallId ?? `${line.timestamp}:${name}`;
      state.pendingTool = { name, invocationId };
      this.push(events, 'tool.started', { tool: name, invocationId }, {
        eventId: `tool:${state.runtimeSessionId}:${opaqueId(invocationId)}:started`,
        sourceTimestamp: line.timestamp,
        runtimeSessionId: state.runtimeSessionId,
        agentId: state.agentId,
        correlationId: `${this.id}:${state.jobHash}:${opaqueId(invocationId)}`,
      }, this.eventContext(state.jobHash));
      return;
    }
    if (line.type !== 'tool_completed' && line.type !== 'tool_errored') return;
    const resolved = name ?? state.pendingTool?.name ?? null;
    if (resolved === null) return;
    const invocationId = line.toolCallId ?? state.pendingTool?.invocationId ?? `${line.timestamp}:${resolved}`;
    const failed = line.type === 'tool_errored';
    state.pendingTool = null;
    this.push(events, failed ? 'tool.failed' : 'tool.completed', {
      tool: resolved,
      invocationId,
      ...(failed ? { outcome: 'error' as const } : {}),
    }, {
      eventId: `tool:${state.runtimeSessionId}:${opaqueId(invocationId)}:${failed ? 'failed' : 'completed'}`,
      sourceTimestamp: line.timestamp,
      runtimeSessionId: state.runtimeSessionId,
      agentId: state.agentId,
      correlationId: `${this.id}:${state.jobHash}:${opaqueId(invocationId)}`,
      severity: failed ? 'warning' : 'info',
    }, this.eventContext(state.jobHash));
  }

  private hasObservedUsage(runtimeSessionId: Id): boolean {
    const observed = this.usageObserved.get(runtimeSessionId);
    return observed !== undefined
      && (observed.inputTokens || observed.outputTokens || observed.cacheReadTokens || observed.cacheWriteTokens);
  }

  private emitUsage(state: JobState, line: DshLine, events: AdapterEvent[]): void {
    const usage = line.usage;
    if (!usage) return;
    // Terminal summaries echo aggregate usage; once per-request deltas are seen, a
    // repeated total must not be counted again.
    if ((line.type === 'result' || line.type === 'job_end') && this.hasObservedUsage(state.runtimeSessionId)) return;
    // Key by request/turn identity, not the timestamp alone: distinct records can
    // share a millisecond and must still each be counted.
    const usageKey = `${state.jobHash}:${line.type}:${line.turnNumber ?? ''}:${line.toolCallId ?? ''}:${line.timestamp}`;
    if (!this.seenUsage.add(usageKey)) return;
    const model = line.model ?? state.model;
    const emitted = this.push(events, 'metric.usage', {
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
    }, {
      eventId: `usage:${state.runtimeSessionId}:${opaqueId(usageKey)}`,
      sourceTimestamp: line.timestamp,
      runtimeSessionId: state.runtimeSessionId,
      agentId: state.agentId,
    }, this.eventContext(state.jobHash));
    if (!emitted) return;

    const totals = this.usageTotals.get(state.runtimeSessionId) ?? emptyTotals();
    addUsage(totals, {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
      reasoningTokens: null,
    });
    this.usageTotals.set(state.runtimeSessionId, totals);
    const observed = this.usageObserved.get(state.runtimeSessionId) ?? emptyObservation();
    if (usage.inputTokens !== null) observed.inputTokens = true;
    if (usage.outputTokens !== null) observed.outputTokens = true;
    if (usage.cacheReadTokens !== null) observed.cacheReadTokens = true;
    if (usage.cacheWriteTokens !== null) observed.cacheWriteTokens = true;
    this.usageObserved.set(state.runtimeSessionId, observed);
  }

  private finishJob(state: JobState, exit: number | null, timestamp: Timestamp, events: AdapterEvent[]): void {
    if (state.terminal) return;
    const pending = state.pendingTool;
    state.pendingTool = null;
    if (pending) {
      this.push(events, 'tool.failed', { tool: pending.name, invocationId: pending.invocationId, outcome: 'error' as const }, {
        eventId: `tool:${state.runtimeSessionId}:${opaqueId(pending.invocationId)}:failed`,
        sourceTimestamp: timestamp,
        runtimeSessionId: state.runtimeSessionId,
        agentId: state.agentId,
        correlationId: `${this.id}:${state.jobHash}:${opaqueId(pending.invocationId)}`,
        severity: 'warning',
      }, this.eventContext(state.jobHash));
    }
    const status: AgentStatus = exit !== null && exit !== 0 ? 'failed' : 'completed';
    state.status = status;
    state.activity = status === 'failed' ? 'job failed' : 'job completed';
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
    }, this.eventContext(state.jobHash));
  }

  private applyIdle(events: AdapterEvent[]): void {
    const now = Date.now();
    for (const state of this.jobs.values()) {
      if (state.terminal || state.idleEmitted) continue;
      if (state.status !== 'active' && state.status !== 'awaiting_tool') continue;
      if (state.lastObservedAt === null) continue;
      const lastSeen = Date.parse(state.lastObservedAt);
      if (!Number.isFinite(lastSeen) || now - lastSeen < this.idleAfterMs) continue;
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
        eventId: `idle:${state.runtimeSessionId}:${state.lastObservedAt}`,
        sourceTimestamp: new Date(now).toISOString(),
        quality: 'derived',
        runtimeSessionId: state.runtimeSessionId,
        agentId: state.agentId,
      }, this.eventContext(state.jobHash));
    }
  }

  private jobFileState(job: string): JobFileState {
    let state = this.jobFiles.get(job);
    if (!state) {
      state = { startKey: null, exitKey: null, progressKey: null, progressCount: null };
      this.jobFiles.set(job, state);
    }
    return state;
  }

  private async readJobFile(file: JobFileInfo, check: () => void): Promise<string> {
    if (file.size > MAX_JOB_FILE_BYTES) throw new Error('Job metadata file exceeds the bounded read cap');
    if (file.size === 0) return '';
    check();
    const handle = await this.guard.openReadOnly(file.path, check);
    try {
      check();
      const buffer = Buffer.allocUnsafe(file.size);
      const { bytesRead } = await handle.read(buffer, 0, file.size, 0);
      check();
      return buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await handle.close();
    }
  }

  private checker(current: () => boolean): () => void {
    return () => {
      if (!current()) throw new StaleSourceError();
    };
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
      ? 'A denied DSH source path was skipped'
      : 'A DSH run file could not be read';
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
    jobs: number; jobLimit: number; tailers: number; sessions: number; discoveredJobs: number;
    toolCallsReported: number; oldJobsSkipped: number; cappedJobsSkipped: number;
    outOfBoundaryLines: number; invalidLines: number; readFailures: number; sourceVersion: string | null;
  } {
    let toolCallsReported = 0;
    for (const state of this.jobFiles.values()) toolCallsReported += state.progressCount ?? 0;
    return {
      jobs: this.inventory.size,
      jobLimit: this.maxJobs,
      tailers: this.tailers.size,
      sessions: this.jobs.size,
      discoveredJobs: this.inventory.size + this.oldJobsSkipped + this.cappedJobsSkipped,
      toolCallsReported,
      oldJobsSkipped: this.oldJobsSkipped,
      cappedJobsSkipped: this.cappedJobsSkipped,
      outOfBoundaryLines: this.outOfBoundaryLines,
      invalidLines: this.invalidLines,
      readFailures: this.readFailures,
      sourceVersion: this.sourceVersion,
    };
  }
}

export function createDshAdapter(options: DshAdapterOptions = {}): DshAdapter {
  return new DshAdapter(options);
}
