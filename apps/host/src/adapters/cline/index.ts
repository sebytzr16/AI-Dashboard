import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { CAPABILITY_KEYS } from '@aidash/contracts';
import type {
  Adapter, AdapterBackfill, AdapterCapabilities, AdapterDetection, AdapterEvent, AdapterHealthPayload,
  ConnectionOptions, ConversationPage, EventPayloads, EventType, Id, RuntimeSession, Timestamp, UsagePayload,
} from '@aidash/contracts';
import {
  BoundedContentBuffer, BoundedIdSet, REPORTED_PROVENANCE, addUsage, contentFingerprint, makeEvent,
  type EventContext, type EventDetails, type UsageTotals,
} from '../shared/eventSupport.js';
import { DEFAULT_READ_CHUNK_BYTES } from '../shared/incrementalJsonl.js';
import { PathDeniedError, PathGuard } from '../shared/pathGuard.js';
import type { PassiveAdapterOptions } from '../shared/passiveOptions.js';
import { PollScheduler } from '../shared/pollScheduler.js';
import {
  SUPPORTED_CLINE_VERSIONS, TASK_METADATA_FILE, UI_MESSAGES_FILE, parseClineTaskMetadata, parseClineUiMessages,
  type ClineTaskMessage,
} from './parse.js';
import { clineRoots, kiloRoots, rooRoots, type AdapterPathOptions } from './paths.js';

const MAX_TASK_DIRS = 200;
/** Raw directory entries one root may yield per discovery pass: files and links are skipped. */
const MAX_LISTED_ENTRIES = MAX_TASK_DIRS * 8;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_METADATA_BYTES = 1024 * 1024;
/** Total source bytes one poll may read, so many changed tasks cannot stall the host. */
const MAX_POLL_BYTES = 16 * 1024 * 1024;
const MAX_LISTED_SESSIONS = 128;
const MAX_SESSIONS = 256;
const MAX_CONTENT_TASKS = 32;
const MAX_MESSAGE_TEXT = 16_384;
/** Fixed health reason for a configured root the guard rejected; the path never appears. */
const ROOT_DENIED_REASON = 'root_denied';
/** Fixed health reason when every integration label is disabled: idle, not a failure. */
const NO_ENABLED_ROOTS_REASON = 'no_enabled_roots';

interface TaskState {
  runtimeSessionId: Id;
  sourceSessionId: string;
  taskDir: string;
  agentId: Id;
  name: string;
  model: string | null;
  announcedModel: string | null;
  startedAt: Timestamp | null;
  lastObservedAt: Timestamp | null;
}

interface TaskFileState {
  taskHash: string;
  uiMtimeMs: number;
  uiSize: number;
  uiOversize: boolean;
  metaMtimeMs: number;
  metaSize: number;
  metaLoaded: boolean;
  model: string | null;
  costedRequests: number;
  reportedCostUsd: number;
}

/** Byte allowance shared by every task read in one poll. */
interface PollBudget {
  remainingBytes: number;
}

/** Outcome of one root enumeration pass, so refusal can be reported without a path. */
interface DiscoveryResult {
  root: ClineRoot;
  current: () => boolean;
  dirs: string[] | null;
  denied: boolean;
}

interface QueuedEvent {
  event: AdapterEvent;
  current: () => boolean;
  onEmit?: () => void;
}

class StaleLabelError extends Error {}

/** Which token counters the source actually reported for a task. */
interface UsageObserved {
  inputTokens: boolean;
  outputTokens: boolean;
  cacheReadTokens: boolean;
  cacheWriteTokens: boolean;
}

/** Integration labels that share the Cline task format. */
export type ClineLabel = 'cline' | 'roo' | 'kilo';

/** A candidate task root tagged with the integration label that owns it. */
export interface ClineRoot {
  label: ClineLabel;
  path: string;
}

export interface ClineAdapterConfig {
  id: Id;
  name: string;
  roots: readonly ClineRoot[];
  otherRoots?: readonly ClineRoot[];
}

/** PassiveAdapterOptions plus the path overrides needed for hermetic tests. */
export interface ClineAdapterOptions extends PassiveAdapterOptions {
  appData?: string | null;
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
  /**
   * Host-owned enablement check. A root whose label is not enabled is never
   * stat'ed, listed or read, and its tracked task directories are dropped.
   */
  isLabelEnabled?: (label: ClineLabel) => boolean;
  /** Host revision detects a disable and re-enable between two I/O checks. */
  getLabelGeneration?: (label: ClineLabel) => number;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT';
}

/** Opaque, stable identity for a task directory name; the raw name never leaves here. */
function opaqueTaskId(taskId: string): string {
  return createHash('sha256').update(taskId).digest('hex').slice(0, 16);
}

function pathOptions(options: ClineAdapterOptions): AdapterPathOptions {
  return {
    ...(options.homeDir !== undefined ? { home: options.homeDir } : {}),
    ...(options.appData !== undefined ? { appData: options.appData } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
  };
}

/** Tags each candidate path with the integration label that owns it. */
function labeledRoots(label: ClineLabel, paths: readonly string[]): ClineRoot[] {
  return paths.map((path) => ({ label, path }));
}

function containsPath(parent: string, child: string): boolean {
  const suffix = relative(parent, child);
  return suffix === '' || (suffix !== '..' && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix));
}

function contentKind(message: ClineTaskMessage): 'prompt' | 'response' | null {
  if (message.type === 'say' && (message.say === 'task' || message.say === 'user_feedback')) return 'prompt';
  if (message.type === 'say' && (message.say === 'text' || message.say === 'completion_result')) return 'response';
  if (message.type === 'ask' && (message.ask === 'completion_result' || message.ask === 'followup')) return 'response';
  return null;
}

function isRequestError(message: ClineTaskMessage): boolean {
  return message.type === 'say' && (message.say === 'error' || message.say === 'api_req_failed');
}

/**
 * Passive read-only adapter for the Cline task format used by Cline, Roo Code
 * and Kilo Code (and the Cline CLI for the Cline variant).
 *
 * Per task it reads only `ui_messages.json` and, when present, the model ids in
 * `task_metadata.json`. `api_conversation_history.json`, settings, secrets and
 * checkpoints are never opened: the PathGuard allowlist is limited to task
 * directories and only these two file names are requested. Whole-file JSON is
 * re-read only when mtime or size changed and never above 8 MiB.
 *
 * Events are metadata only. Prompt/response text lives solely in a bounded
 * per-task RAM buffer served through getMessageHistory when captureContent is
 * enabled; the `request` blob inside api_req_started rows is never used.
 *
 * Usage rows are deltas keyed `${taskHash}:${ts}`, so a reseed after a rewrite
 * cannot double count. Task start is the first in-boundary timestamp and
 * activity is the last one. Session, agent, message and usage ids carry a
 * digest of the task directory name, never the name itself.
 */
export class ClineAdapter implements Adapter {
  readonly id: Id;
  readonly name: string;
  readonly supportedVersions: readonly string[] = SUPPORTED_CLINE_VERSIONS;

  private readonly roots: readonly ClineRoot[];
  private readonly overlaps = new Map<ClineRoot, readonly ClineLabel[]>();
  private readonly labels = new Map<ClineLabel, { enabled: boolean; generation: number; hostGeneration: number }>();
  private readonly isLabelEnabled: (label: ClineLabel) => boolean;
  private readonly getLabelGeneration: (label: ClineLabel) => number;
  private readonly discoveryIntervalMs: number;
  private readonly chunkBytes: number;
  private readonly guard: PathGuard;
  private readonly taskRoots = new Map<string, ClineRoot>();
  private readonly taskFiles = new Map<string, TaskFileState>();
  private readonly sessions = new Map<Id, TaskState>();
  private readonly usageTotals = new Map<Id, UsageTotals>();
  private readonly usageObserved = new Map<Id, UsageObserved>();
  private readonly contentByAgent = new Map<Id, BoundedContentBuffer>();
  private readonly seenEvents = new BoundedIdSet(20_000);
  private readonly seenUsage = new BoundedIdSet(20_000);
  private readonly seenContent = new BoundedIdSet(5000);
  private connection: ConnectionOptions | null = null;
  private health: AdapterHealthPayload = { status: 'disconnected', lastEventAt: null };
  /** Advances on each recovery so a condition seen again after it is reported again. */
  private healthEpisode = 0;
  private readonly deniedRoots = new Set<ClineRoot>();
  private readonly reportedDenials = new Set<ClineRoot>();
  /** Counts denial episodes so each one is reported once, without spamming repeats. */
  private rootDenials = 0;
  private sourceVersion: string | null = null;
  private boundaryMs = Number.NaN;
  private lastDiscoveryAt = 0;
  private outOfBoundaryMessages = 0;
  private invalidFiles = 0;
  private oversizeFiles = 0;
  private readFailures = 0;
  private costedRequests = 0;
  private reportedCostUsd = 0;

  constructor(config: ClineAdapterConfig, options: ClineAdapterOptions = {}) {
    this.id = config.id;
    this.name = config.name;
    this.roots = config.roots;
    this.isLabelEnabled = options.isLabelEnabled ?? (() => true);
    this.getLabelGeneration = options.getLabelGeneration ?? (() => 0);
    const allRoots = [...this.roots, ...(config.otherRoots ?? [])];
    for (const root of allRoots) {
      this.labels.set(root.label, {
        enabled: this.isLabelEnabled(root.label), generation: 0, hostGeneration: this.getLabelGeneration(root.label),
      });
    }
    for (const root of this.roots) {
      // The guard checks from the outermost allowed ancestor of the requested path.
      const ancestors = this.roots.filter((candidate) => containsPath(candidate.path, root.path));
      const overlaps = allRoots.filter((other) => other.label !== root.label && ancestors.some((ancestor) =>
        containsPath(ancestor.path, other.path) || containsPath(other.path, ancestor.path)));
      this.overlaps.set(root, [...new Set(overlaps.map((other) => other.label))]);
    }
    this.discoveryIntervalMs = Math.max(0, options.discoveryIntervalMs ?? 5000);
    this.chunkBytes = Math.max(1, options.chunkBytes ?? DEFAULT_READ_CHUNK_BYTES);
    this.guard = new PathGuard({
      roots: this.roots.map((root) => root.path),
      ...(options.openFn ? { openFn: options.openFn } : {}),
    });
  }

  private hasEnabledRoots(): boolean {
    return this.roots.some((root) => this.labels.get(root.label)?.enabled);
  }

  /** Records the current health, starting a new episode whenever the adapter recovers. */
  private setHealth(next: AdapterHealthPayload): void {
    if (next.status === 'healthy' && this.health.status !== 'healthy') this.healthEpisode += 1;
    this.health = next;
  }

  private isOverlappingDisabledRoot(root: ClineRoot): boolean {
    return this.overlaps.get(root)?.some((label) => !this.labels.get(label)?.enabled) ?? false;
  }

  private rootDenied(root: ClineRoot): boolean {
    return this.labels.get(root.label)?.enabled === true &&
      (this.deniedRoots.has(root) || this.isOverlappingDisabledRoot(root));
  }

  private syncEnablement(): void {
    const changed = new Set<ClineLabel>();
    for (const [label, state] of this.labels) {
      const enabled = this.isLabelEnabled(label);
      const hostGeneration = this.getLabelGeneration(label);
      if (enabled === state.enabled && hostGeneration === state.hostGeneration) continue;
      state.enabled = enabled;
      state.hostGeneration = hostGeneration;
      state.generation++;
      changed.add(label);
    }
    if (changed.size === 0) return;
    const rootChanged = (root: ClineRoot) => changed.has(root.label) ||
      (this.overlaps.get(root)?.some((label) => changed.has(label)) ?? false);
    for (const root of this.deniedRoots) {
      if (rootChanged(root)) this.deniedRoots.delete(root);
    }
    for (const [dir, root] of this.taskRoots) {
      if (rootChanged(root)) this.dropTask(dir);
    }
    this.lastDiscoveryAt = Number.NEGATIVE_INFINITY;
    for (const root of this.reportedDenials) {
      if (rootChanged(root) || !this.rootDenied(root)) this.reportedDenials.delete(root);
    }
    if (this.connection) this.setHealth({ ...this.discoveryHealth(), lastEventAt: null });
  }

  private rootScope(root: ClineRoot, connection?: ConnectionOptions, signal = connection?.signal): () => boolean {
    this.syncEnablement();
    const labels = [root.label, ...(this.overlaps.get(root) ?? [])];
    const generations = labels.map((label) => this.labels.get(label)?.generation);
    return () => {
      this.syncEnablement();
      return !signal?.aborted && (!connection || this.connection === connection) &&
        this.labels.get(root.label)?.enabled === true && !this.isOverlappingDisabledRoot(root) &&
        labels.every((label, index) => this.labels.get(label)?.generation === generations[index]);
    };
  }

  private discoveryHealth(): AdapterHealthPayload {
    if (!this.hasEnabledRoots()) return { status: 'disconnected', lastEventAt: null, reason: NO_ENABLED_ROOTS_REASON };
    return this.taskRoots.size > 0
      ? { status: 'healthy', lastEventAt: this.health.lastEventAt }
      : { status: 'degraded', lastEventAt: null, reason: `No readable ${this.name} task directories found` };
  }

  async detect(signal: AbortSignal): Promise<AdapterDetection> {
    for (const root of this.roots) {
      const current = this.rootScope(root, undefined, signal);
      if (!current()) continue;
      try {
        const info = await this.guard.statPath(root.path, () => this.checkCurrent(current));
        if (current() && info.isDirectory()) {
          return { detected: true, sourceVersion: this.sourceVersion, permissionRequired: false };
        }
      } catch {
        // A missing candidate root is not a failure; the next editor may exist.
      }
    }
    return {
      detected: false,
      sourceVersion: null,
      permissionRequired: false,
      reason: signal.aborted ? 'Aborted' : `${this.name} task directory not found or not readable`,
    };
  }

  async connect(options: ConnectionOptions): Promise<void> {
    if (this.connection && !this.connection.signal.aborted) throw new Error(`${this.name} adapter is already connected`);
    this.resetConnection();
    this.syncEnablement();
    this.connection = options;
    this.boundaryMs = Date.parse(options.boundary.startedAt);
    this.setHealth({ status: 'connecting', lastEventAt: null });
    this.lastDiscoveryAt = Date.now();
    await this.refreshTasks(options);
    if (this.connection !== options || options.signal.aborted) return;
    this.syncEnablement();
    this.setHealth(this.discoveryHealth());
  }

  async disconnect(): Promise<void> {
    this.resetConnection();
  }

  private resetConnection(): void {
    this.connection = null;
    for (const state of this.labels.values()) state.generation++;
    this.taskRoots.clear();
    this.taskFiles.clear();
    this.sessions.clear();
    this.usageTotals.clear();
    this.usageObserved.clear();
    this.purgeContent();
    this.seenEvents.clear();
    this.seenUsage.clear();
    this.seenContent.clear();
    this.sourceVersion = null;
    this.deniedRoots.clear();
    this.reportedDenials.clear();
    this.rootDenials = 0;
    this.healthEpisode = 0;
    this.boundaryMs = Number.NaN;
    this.outOfBoundaryMessages = 0;
    this.invalidFiles = 0;
    this.oversizeFiles = 0;
    this.readFailures = 0;
    this.costedRequests = 0;
    this.reportedCostUsd = 0;
    this.setHealth({ status: 'disconnected', lastEventAt: null });
  }

  async listSessions(): Promise<readonly RuntimeSession[]> {
    this.syncEnablement();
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
    // Passive whole-file observer: no historical backfill is claimed.
    return { events: [], nextCursor: null, hasMore: false };
  }

  async subscribe(onEvent: (event: AdapterEvent) => void): Promise<() => void> {
    const connection = this.connection;
    if (!connection || connection.signal.aborted) throw new Error(`${this.name} adapter is not connected`);
    const scheduler = new PollScheduler();
    return scheduler.start(async () => {
      const queued = await this.collectQueued(connection);
      let emitted = false;
      for (const { event, current, onEmit } of queued) {
        if (!current()) continue;
        onEmit?.();
        emitted = true;
        try {
          onEvent(event);
        } catch {
          // A consumer failure must never break observation of the coding tool.
        }
      }
      return emitted ? 'changed' : 'unchanged';
    }, connection.signal);
  }

  getCapabilities(): AdapterCapabilities {
    const supported = new Set<string>(['sessions', 'messageContents', 'messageMetadata', 'tokenTotals', 'status']);
    return Object.fromEntries(CAPABILITY_KEYS.map((key) => [key, supported.has(key)])) as AdapterCapabilities;
  }

  getHealth(): AdapterHealthPayload {
    this.syncEnablement();
    if (this.connection && this.roots.some((root) => this.rootDenied(root))) {
      return { status: 'degraded', lastEventAt: this.health.lastEventAt, reason: ROOT_DENIED_REASON };
    }
    return { ...this.health };
  }

  async getMessageHistory(runtimeSessionId: Id, cursor: string | null, limit: number): Promise<ConversationPage> {
    this.syncEnablement();
    if (!this.connection?.captureContent) return { messages: [], nextCursor: null, availability: 'capture_disabled' };
    const buffer = this.contentByAgent.get(runtimeSessionId);
    if (!buffer) return { messages: [], nextCursor: null, availability: 'available' };
    return buffer.page(cursor, limit);
  }

  async getUsage(runtimeSessionId: Id): Promise<UsagePayload | null> {
    this.syncEnablement();
    const totals = this.usageTotals.get(runtimeSessionId);
    if (!totals) return null;
    const observed = this.usageObserved.get(runtimeSessionId);
    const state = this.sessions.get(runtimeSessionId);
    return {
      usageMode: 'cumulative',
      // A counter the source never reported stays unknown, never a zero.
      inputTokens: observed?.inputTokens ? totals.inputTokens : null,
      outputTokens: observed?.outputTokens ? totals.outputTokens : null,
      cacheReadTokens: observed?.cacheReadTokens ? totals.cacheReadTokens : null,
      cacheWriteTokens: observed?.cacheWriteTokens ? totals.cacheWriteTokens : null,
      // The task format reports no reasoning counters.
      reasoningTokens: null,
      usageKey: runtimeSessionId,
      attribution: 'self',
      ...(state?.model ? { model: state.model } : {}),
    };
  }

  /** Runs one bounded poll. Public for deterministic tests and the supervisor's wiring. */
  async collect(): Promise<readonly AdapterEvent[]> {
    const connection = this.connection;
    if (!connection) return [];
    const queued = await this.collectQueued(connection);
    const events: AdapterEvent[] = [];
    for (const { event, current, onEmit } of queued) {
      if (!current()) continue;
      onEmit?.();
      events.push(event);
    }
    return events;
  }

  private async collectQueued(connection: ConnectionOptions): Promise<QueuedEvent[]> {
    const connected = () => this.connection === connection && !connection.signal.aborted;
    if (!connected()) return [];
    const queued: QueuedEvent[] = [];
    this.syncEnablement();
    const now = Date.now();
    if (now - this.lastDiscoveryAt >= this.discoveryIntervalMs) {
      this.lastDiscoveryAt = now;
      await this.refreshTasks(connection, queued);
    }
    if (!connected()) return [];
    this.syncEnablement();
    if (!this.hasEnabledRoots()) return [];

    const denials = this.roots.filter((root) => this.rootDenied(root));
    const newDenials = denials.filter((root) => !this.reportedDenials.has(root));
    if (newDenials.length > 0) {
      const generations = newDenials.map((root) => this.labels.get(root.label)?.generation);
      const currentDenials = () => newDenials.filter((root, index) => this.rootDenied(root) &&
        this.labels.get(root.label)?.generation === generations[index]);
      const current = () => {
        this.syncEnablement();
        return connected() && currentDenials().some((root) => !this.reportedDenials.has(root));
      };
      const events: AdapterEvent[] = [];
      this.rootDenials++;
      this.pushRootDenied(events);
      const onEmit = () => { for (const root of currentDenials()) this.reportedDenials.add(root); };
      queued.push(...events.map((event) => ({ event, current, onEmit })));
    } else if (denials.length === 0 && this.taskRoots.size === 0) {
      const scopes = this.roots.map((root) => this.rootScope(root, connection)).filter((current) => current());
      const events: AdapterEvent[] = [];
      this.pushHealth(events, 'degraded', `No readable ${this.name} task directories found`);
      queued.push(...events.map((event) => ({ event, current: () => scopes.some((current) => current()) })));
    }

    const taskDirs = [...this.taskRoots.keys()].sort((left, right) => left.localeCompare(right));
    const budget: PollBudget = { remainingBytes: MAX_POLL_BYTES };
    for (const taskDir of taskDirs) {
      if (!connected()) break;
      const root = this.taskRoots.get(taskDir);
      if (!root) continue;
      const rootCurrent = this.rootScope(root, connection);
      const current = () => rootCurrent() && this.taskRoots.get(taskDir) === root;
      if (!current()) continue;
      const events: AdapterEvent[] = [];
      try {
        await this.processTask(taskDir, events, budget, current);
      } catch (error) {
        if (current()) this.noteReadFailure(error, events);
      }
      if (current()) queued.push(...events.map((event) => ({ event, current })));
    }

    const valid = queued.filter(({ current }) => current());
    if (!this.roots.some((root) => this.rootDenied(root)) && valid.some(({ event }) => event.type !== 'adapter.health')) {
      this.setHealth({ status: 'healthy', lastEventAt: valid.at(-1)?.event.sourceTimestamp ?? new Date().toISOString() });
    }
    return valid;
  }

  private async refreshTasks(connection: ConnectionOptions, queued?: QueuedEvent[]): Promise<void> {
    const discovered: DiscoveryResult[] = [];
    let count = 0;
    for (const root of this.roots) {
      if (this.connection !== connection || connection.signal.aborted || count >= MAX_TASK_DIRS) break;
      const current = this.rootScope(root, connection);
      if (!current()) continue;
      try {
        const result = await this.discoverRoot(root, MAX_TASK_DIRS - count, current);
        if (!current()) continue;
        discovered.push(result);
        count += result.dirs?.length ?? 0;
      } catch (error) {
        if (!current()) continue;
        const events: AdapterEvent[] = [];
        this.noteReadFailure(error, queued ? events : undefined);
        queued?.push(...events.map((event) => ({ event, current })));
      }
    }

    if (this.connection !== connection || connection.signal.aborted) return;
    this.syncEnablement();
    const valid = discovered.filter(({ current }) => current());
    for (const { root, denied } of valid) {
      if (denied) this.deniedRoots.add(root);
      else this.deniedRoots.delete(root);
    }
    for (const root of this.reportedDenials) {
      if (!this.rootDenied(root)) this.reportedDenials.delete(root);
    }
    if (!valid.some(({ dirs, denied }) => dirs !== null || denied)) return;

    const inspected = new Set(valid.map(({ root }) => root));
    const next = new Map<string, ClineRoot>();
    for (const { root, dirs } of valid) {
      for (const dir of dirs ?? []) {
        if (!next.has(dir)) next.set(dir, root);
      }
    }
    for (const [dir, root] of this.taskRoots) {
      if (next.size >= MAX_TASK_DIRS) break;
      if (!inspected.has(root) && !next.has(dir)) next.set(dir, root);
    }
    const hadTasks = this.taskRoots.size > 0;
    for (const [dir, root] of this.taskRoots) {
      if (next.get(dir) !== root) this.dropTask(dir);
    }
    for (const [dir, root] of next) this.taskRoots.set(dir, root);
    if (hadTasks !== (this.taskRoots.size > 0)) this.setHealth(this.discoveryHealth());
  }

  private async discoverRoot(root: ClineRoot, limit: number, current: () => boolean): Promise<DiscoveryResult> {
    const check = () => this.checkCurrent(current);
    let children: readonly string[];
    try {
      check();
      const info = await this.guard.statPath(root.path, check);
      check();
      if (!info.isDirectory()) return { root, current, dirs: null, denied: false };
      children = await this.guard.listDirectory(root.path, MAX_LISTED_ENTRIES, check);
      check();
    } catch (error) {
      if (error instanceof PathDeniedError) return { root, current, dirs: null, denied: true };
      if (isMissingFile(error)) return { root, current, dirs: null, denied: false };
      throw error;
    }
    const dirs: string[] = [];
    for (const child of children) {
      if (dirs.length >= limit) break;
      try {
        check();
        const info = await this.guard.statPath(child, check);
        check();
        if (info.isDirectory()) dirs.push(child);
      } catch (error) {
        if (!(error instanceof PathDeniedError) && !isMissingFile(error)) throw error;
      }
    }
    return { root, current, dirs, denied: false };
  }

  private dropTask(taskDir: string): void {
    const root = this.taskRoots.get(taskDir);
    if (root) {
      const state = this.labels.get(root.label);
      if (state) state.generation++;
    }
    this.taskRoots.delete(taskDir);
    const file = this.taskFiles.get(taskDir);
    if (!file) return;
    this.taskFiles.delete(taskDir);
    const { taskHash } = file;
    this.costedRequests -= file.costedRequests;
    this.reportedCostUsd -= file.reportedCostUsd;
    const runtimeSessionId = `${this.id}:${this.connection?.connectionId}:${taskHash}`;
    this.forgetSession(runtimeSessionId);
    this.seenEvents.deletePrefix(`${taskHash}:`);
    this.seenUsage.deletePrefix(`${taskHash}:`);
    this.seenContent.deletePrefix(`${runtimeSessionId}:`);
  }

  private checkCurrent(current: () => boolean): void {
    if (!current()) throw new StaleLabelError();
  }

  private forgetSession(runtimeSessionId: Id): void {
    this.sessions.delete(runtimeSessionId);
    this.usageTotals.delete(runtimeSessionId);
    this.usageObserved.delete(runtimeSessionId);
    const buffer = this.contentByAgent.get(runtimeSessionId);
    if (buffer) {
      buffer.purge();
      this.contentByAgent.delete(runtimeSessionId);
    }
  }

  private async processTask(taskDir: string, events: AdapterEvent[], budget: PollBudget, current: () => boolean): Promise<void> {
    const check = () => this.checkCurrent(current);
    check();
    const fileState = this.taskFileStateFor(taskDir);
    const model = await this.readModel(taskDir, fileState, events, budget, check);
    check();

    const filePath = join(taskDir, UI_MESSAGES_FILE);
    let info: Stats;
    try {
      info = await this.guard.statFile(filePath, check);
    } catch (error) {
      check();
      if (!isMissingFile(error) && !(error instanceof PathDeniedError)) this.noteReadFailure(error, events);
      return;
    }
    check();
    if (info.size > MAX_FILE_BYTES) {
      if (!fileState.uiOversize) {
        fileState.uiOversize = true;
        this.oversizeFiles++;
      }
      fileState.uiMtimeMs = info.mtimeMs;
      fileState.uiSize = info.size;
      return;
    }
    fileState.uiOversize = false;
    if (fileState.uiMtimeMs === info.mtimeMs && fileState.uiSize === info.size) return;
    // Defer to the next poll without recording the identity; the change is retried.
    const allowance = Math.min(MAX_FILE_BYTES, budget.remainingBytes);
    if (info.size > allowance) return;

    let text: string;
    try {
      text = await this.readText(filePath, allowance, check);
    } catch (error) {
      check();
      this.noteReadFailure(error, events);
      return;
    }
    check();
    budget.remainingBytes = Math.max(0, budget.remainingBytes - info.size);
    // Record the source identity after a successful read so a garbage file is not re-read
    // every poll but an unreadable file is retried.
    fileState.uiMtimeMs = info.mtimeMs;
    fileState.uiSize = info.size;

    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      this.invalidFiles++;
      return;
    }
    const messages = parseClineUiMessages(parsed);
    if (messages === null) {
      this.invalidFiles++;
      return;
    }
    for (let index = 0; index < messages.length; index++) {
      const message = messages[index];
      if (message) this.handleMessage(fileState, taskDir, message, index, model, events);
    }
  }

  private taskFileStateFor(taskDir: string): TaskFileState {
    let state = this.taskFiles.get(taskDir);
    if (!state) {
      const baseHash = opaqueTaskId(basename(taskDir));
      // Two integrations can generate the same task directory name.
      const taskHash = [...this.taskFiles.values()].some((file) => file.taskHash === baseHash)
        ? opaqueTaskId(taskDir) : baseHash;
      state = {
        taskHash,
        uiMtimeMs: -1, uiSize: -1, uiOversize: false,
        metaMtimeMs: -1, metaSize: -1, metaLoaded: false, model: null,
        costedRequests: 0, reportedCostUsd: 0,
      };
      this.taskFiles.set(taskDir, state);
    }
    return state;
  }

  private async readModel(
    taskDir: string,
    fileState: TaskFileState,
    events: AdapterEvent[],
    budget: PollBudget,
    check: () => void,
  ): Promise<string | null> {
    const filePath = join(taskDir, TASK_METADATA_FILE);
    let info: Stats;
    try {
      check();
      info = await this.guard.statFile(filePath, check);
    } catch (error) {
      check();
      if (!isMissingFile(error) && !(error instanceof PathDeniedError)) this.noteReadFailure(error, events);
      fileState.metaLoaded = false;
      fileState.model = null;
      return null;
    }
    check();
    if (info.size > MAX_METADATA_BYTES) {
      fileState.metaLoaded = false;
      return null;
    }
    if (fileState.metaLoaded && fileState.metaMtimeMs === info.mtimeMs && fileState.metaSize === info.size) {
      return fileState.model;
    }
    const allowance = Math.min(MAX_METADATA_BYTES, budget.remainingBytes);
    if (info.size > allowance) return fileState.model;

    let text: string;
    try {
      text = await this.readText(filePath, allowance, check);
    } catch (error) {
      check();
      this.noteReadFailure(error, events);
      fileState.metaLoaded = false;
      return null;
    }
    check();
    budget.remainingBytes = Math.max(0, budget.remainingBytes - info.size);
    fileState.metaMtimeMs = info.mtimeMs;
    fileState.metaSize = info.size;

    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      // Cache the identity anyway so a malformed metadata file is not re-read every poll.
      this.invalidFiles++;
      fileState.model = null;
      fileState.metaLoaded = true;
      return null;
    }
    fileState.model = parseClineTaskMetadata(parsed).model;
    fileState.metaLoaded = true;
    return fileState.model;
  }

  /**
   * Reads at most `maxBytes` of a file. No single read asks for more than the
   * remaining allowance plus one overflow-probe byte, so the hard ceiling and
   * the poll budget are never exceeded by a whole chunk.
   */
  private async readText(filePath: string, maxBytes: number, check: () => void): Promise<string> {
    check();
    const handle = await this.guard.openReadOnly(filePath, check);
    try {
      check();
      const chunks: Buffer[] = [];
      let total = 0;
      for (;;) {
        const allowance = maxBytes + 1 - total;
        if (allowance <= 0) break;
        const size = Math.min(this.chunkBytes, allowance);
        const buffer = Buffer.allocUnsafe(size);
        check();
        const { bytesRead } = await handle.read(buffer, 0, size, null);
        check();
        if (bytesRead <= 0) break;
        total += bytesRead;
        if (total > maxBytes) throw new Error('Source file exceeds the bounded read cap');
        chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
      }
      return Buffer.concat(chunks, total).toString('utf8');
    } finally {
      await handle.close();
    }
  }

  private handleMessage(
    fileState: TaskFileState,
    taskDir: string,
    message: ClineTaskMessage,
    index: number,
    model: string | null,
    events: AdapterEvent[],
  ): void {
    const connection = this.connection;
    if (!connection) return;
    const { taskHash } = fileState;
    if (message.partial) return;
    const timestamp = new Date(message.ts).toISOString();
    if (!this.withinBoundary(timestamp)) {
      this.outOfBoundaryMessages++;
      return;
    }

    const state = this.ensureTask(taskHash, taskDir, timestamp, model, events);
    const context = this.eventContext(taskHash);
    const messageId = `${message.ts}:${index}`;

    if (isRequestError(message)) {
      // Error rows carry tool detail; only a fixed description is ever emitted.
      this.push(events, 'adapter.health', {
        status: 'degraded',
        lastEventAt: state.lastObservedAt,
        reason: `${this.name} reported a request error`,
      }, {
        eventId: `error:${state.runtimeSessionId}:${messageId}`,
        sourceTimestamp: timestamp,
        severity: 'warning',
        runtimeSessionId: state.runtimeSessionId,
        agentId: state.agentId,
      }, context);
    }

    const usage = message.usage;
    if (message.type === 'say' && message.say === 'api_req_started' && usage) {
      const counted = usage.inputTokens !== null || usage.outputTokens !== null
        || usage.cacheReadTokens !== null || usage.cacheWriteTokens !== null;
      const usageKey = `${taskHash}:${message.ts}`;
      if (counted && this.seenUsage.add(usageKey)) {
        const emitted = this.push(events, 'metric.usage', {
          usageMode: 'delta',
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadTokens: usage.cacheReadTokens,
          cacheWriteTokens: usage.cacheWriteTokens,
          reasoningTokens: null,
          usageKey,
          attribution: 'self',
          ...(state.model ? { model: state.model } : {}),
        }, {
          eventId: `usage:${state.runtimeSessionId}:${usageKey}`,
          sourceTimestamp: timestamp,
          runtimeSessionId: state.runtimeSessionId,
          agentId: state.agentId,
          // A tool-computed cost is an estimate, never an exact charge.
          ...(usage.cost !== null ? { quality: 'estimated' as const } : {}),
        }, context);
        if (emitted) {
          const totals = this.usageTotals.get(state.runtimeSessionId) ?? {
            inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
          };
          addUsage(totals, {
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cacheReadTokens: usage.cacheReadTokens,
            cacheWriteTokens: usage.cacheWriteTokens,
            reasoningTokens: null,
          });
          this.usageTotals.set(state.runtimeSessionId, totals);
          const observed = this.usageObserved.get(state.runtimeSessionId) ?? {
            inputTokens: false, outputTokens: false, cacheReadTokens: false, cacheWriteTokens: false,
          };
          observed.inputTokens = observed.inputTokens || usage.inputTokens !== null;
          observed.outputTokens = observed.outputTokens || usage.outputTokens !== null;
          observed.cacheReadTokens = observed.cacheReadTokens || usage.cacheReadTokens !== null;
          observed.cacheWriteTokens = observed.cacheWriteTokens || usage.cacheWriteTokens !== null;
          this.usageObserved.set(state.runtimeSessionId, observed);
          if (usage.cost !== null) {
            fileState.costedRequests++;
            fileState.reportedCostUsd += usage.cost;
            this.costedRequests++;
            this.reportedCostUsd += usage.cost;
          }
        }
      }
    }

    const kind = contentKind(message);
    if (kind === 'prompt') {
      this.push(events, 'prompt.created', { messageId }, {
        eventId: `prompt:${state.runtimeSessionId}:${messageId}`,
        sourceTimestamp: timestamp,
        runtimeSessionId: state.runtimeSessionId,
        agentId: state.agentId,
      }, context);
    } else if (kind === 'response') {
      this.push(events, 'response.completed', {
        messageId,
        ...(state.model ? { model: state.model } : {}),
      }, {
        eventId: `response:${state.runtimeSessionId}:${messageId}:completed`,
        sourceTimestamp: timestamp,
        runtimeSessionId: state.runtimeSessionId,
        agentId: state.agentId,
      }, context);
    }

    if (kind !== null && message.text && this.connection?.captureContent) {
      const fingerprint = contentFingerprint(state.runtimeSessionId, kind, messageId, message.text);
      if (this.seenContent.add(fingerprint)) {
        this.contentFor(state.runtimeSessionId).appendOrExtend({
          id: `${this.id}:${state.runtimeSessionId}:${kind}:${messageId}`,
          kind,
          observedAt: timestamp,
          text: message.text.slice(0, MAX_MESSAGE_TEXT),
          state: 'complete',
          ...(state.model ? { model: state.model } : {}),
        });
      }
    }
  }

  private ensureTask(
    taskHash: string,
    taskDir: string,
    timestamp: Timestamp,
    model: string | null,
    events: AdapterEvent[],
  ): TaskState {
    const connection = this.connection;
    if (!connection) throw new Error('not connected');
    const runtimeSessionId = `${this.id}:${connection.connectionId}:${taskHash}`;
    let state = this.sessions.get(runtimeSessionId);
    if (!state) {
      if (this.sessions.size >= MAX_SESSIONS) {
        const oldest = this.sessions.keys().next().value;
        if (oldest !== undefined) this.sessions.delete(oldest);
      }
      state = {
        runtimeSessionId,
        sourceSessionId: taskHash,
        taskDir,
        agentId: runtimeSessionId,
        name: this.name,
        model,
        announcedModel: model,
        startedAt: timestamp,
        lastObservedAt: timestamp,
      };
      this.sessions.set(runtimeSessionId, state);
      this.push(events, 'agent.started', {
        status: 'active',
        statusProvenance: REPORTED_PROVENANCE,
        name: this.name,
        ...(model ? { model } : {}),
      }, {
        eventId: `agent:${runtimeSessionId}:started`,
        sourceTimestamp: timestamp,
        runtimeSessionId,
        agentId: runtimeSessionId,
      }, this.eventContext(taskHash));
      return state;
    }

    state.lastObservedAt = timestamp;
    if (state.startedAt === null || Date.parse(timestamp) < Date.parse(state.startedAt)) state.startedAt = timestamp;
    if (model && model !== state.model) state.model = model;
    if (model && state.announcedModel !== model) {
      state.announcedModel = model;
      this.push(events, 'agent.status', {
        status: 'active',
        statusProvenance: REPORTED_PROVENANCE,
        name: state.name,
        model,
      }, {
        eventId: `agent:${runtimeSessionId}:model:${model}`,
        sourceTimestamp: timestamp,
        runtimeSessionId,
        agentId: state.agentId,
      }, this.eventContext(taskHash));
    }
    return state;
  }

  private contentFor(agentId: Id): BoundedContentBuffer {
    let buffer = this.contentByAgent.get(agentId);
    if (!buffer) {
      if (this.contentByAgent.size >= MAX_CONTENT_TASKS) {
        const oldest = this.contentByAgent.keys().next().value;
        if (oldest !== undefined) {
          this.contentByAgent.get(oldest)?.purge();
          this.contentByAgent.delete(oldest);
        }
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
    if (!this.seenEvents.add(`${context.sourceSessionId ?? ''}:${details.eventId}`)) return false;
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
      : `A ${this.name} task file could not be read`;
    this.setHealth({ status: 'degraded', lastEventAt: this.health.lastEventAt, reason });
    if (events) this.pushHealth(events, 'degraded', reason);
  }

  private pushHealth(events: AdapterEvent[], status: AdapterHealthPayload['status'], reason: string): void {
    const connection = this.connection;
    if (!connection) return;
    // The identity is the condition and its episode, so identical repeats collapse while a
    // distinct reason, or the same one after a recovery, is still reported.
    this.push(events, 'adapter.health', { status, lastEventAt: this.health.lastEventAt, reason }, {
      eventId: `health:${this.id}:${connection.connectionId}:${status}:${reason}:${this.healthEpisode}`,
      severity: status === 'failed' ? 'critical' : 'warning',
    }, this.eventContext(null));
  }

  /** Reports a guard-rejected root once per denial episode; the reason is fixed and path-free. */
  private pushRootDenied(events: AdapterEvent[]): void {
    const connection = this.connection;
    if (!connection) return;
    this.push(events, 'adapter.health', {
      status: 'degraded', lastEventAt: this.health.lastEventAt, reason: ROOT_DENIED_REASON,
    }, {
      eventId: `health:${this.id}:${connection.connectionId}:root_denied:${this.rootDenials}`,
      severity: 'warning',
    }, this.eventContext(null));
  }

  /** Diagnostics without paths or content. */
  getDiagnostics(): {
    tasks: number; files: number; sessions: number; outOfBoundaryMessages: number; invalidFiles: number;
    oversizeFiles: number; readFailures: number; costedRequests: number; reportedCostUsd: number;
    sourceVersion: string | null;
  } {
    this.syncEnablement();
    return {
      tasks: this.taskRoots.size,
      files: this.taskFiles.size,
      sessions: this.sessions.size,
      outOfBoundaryMessages: this.outOfBoundaryMessages,
      invalidFiles: this.invalidFiles,
      oversizeFiles: this.oversizeFiles,
      readFailures: this.readFailures,
      costedRequests: this.costedRequests,
      reportedCostUsd: Math.round(this.reportedCostUsd * 1e6) / 1e6,
      sourceVersion: this.sourceVersion,
    };
  }
}

function createVariant(id: ClineLabel, name: string, options: ClineAdapterOptions): ClineAdapter {
  const paths = pathOptions(options);
  const allRoots = [
    ...labeledRoots('cline', clineRoots(paths)),
    ...labeledRoots('roo', rooRoots(paths)),
    ...labeledRoots('kilo', kiloRoots(paths)),
  ];
  return new ClineAdapter({
    id, name, roots: allRoots.filter((root) => root.label === id),
    otherRoots: allRoots.filter((root) => root.label !== id),
  }, options);
}

export function createClineAdapter(options: ClineAdapterOptions = {}): ClineAdapter {
  return createVariant('cline', 'Cline', options);
}

export function createRooAdapter(options: ClineAdapterOptions = {}): ClineAdapter {
  return createVariant('roo', 'Roo Code', options);
}

export function createKiloAdapter(options: ClineAdapterOptions = {}): ClineAdapter {
  return createVariant('kilo', 'Kilo Code', options);
}
