import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { CAPABILITY_KEYS, SCHEMA_VERSION } from '@aidash/contracts';
import type {
  Adapter, AdapterBackfill, AdapterCapabilities, AdapterDetection, AdapterEvent, AdapterHealthPayload, AgentStatus,
  ConnectionOptions, ConversationMessage, ConversationPage, EventAdmission, EventPayloads, EventType, Id, Quality,
  RuntimeSession, Severity, UsagePayload,
} from '@aidash/contracts';
import { worktreeIdFor } from '../../git/worktreeId.js';
import { projectIdFor, projectNameFor } from '../shared/eventSupport.js';
import { resolveOpenCodeDatabase } from './paths.js';
import { OpenCodeReader } from './reader.js';
import type { OpenCodeMessageRow, OpenCodePartRow, OpenCodeSessionRow } from './reader.js';

export interface OpenCodeAdapterOptions {
  /** Host-configured database path. Never taken from a client request. */
  dbPath?: string;
  activePollMs?: number;
  maxPollMs?: number;
  /** Re-scan safety window for rows that commit after their time_updated value (T5). */
  overlapMs?: number;
  scanLimit?: number;
}

const INTEGRATION_ID = 'opencode';
const DEFAULT_ACTIVE_POLL_MS = 1_000;
const DEFAULT_MAX_POLL_MS = 15_000;
const DEFAULT_OVERLAP_MS = 120_000;
const DEFAULT_SCAN_LIMIT = 300;
const MAX_TRACKED_IDS = 20_000;
const PROJECT_REFRESH_MS = 60_000;
const MAX_TOOL_NAME = 64;
const MAX_EMBEDDED_TOOLS = 64;
const EARLIEST_EPOCH_MS = Date.UTC(2000, 0, 1);

interface ModelIdentity { model?: string; provider?: string }

interface CursorState { v: 1; t: number; id: string; pt?: number; pid?: string }
type LifecycleFields = Pick<OpenCodeSessionRow, 'timeBusy' | 'timeIdle' | 'timeSuspended' | 'idleOutcome'>;
type UsageSource = 'unavailable' | 'provisional' | 'messages' | 'session';
interface SessionUsageState { source: UsageSource; payload: UsagePayload; epoch: number }
const TOKEN_FIELDS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const;

function iso(ms: number | null): string | undefined {
  if (ms === null || !Number.isFinite(ms) || ms <= 0 || ms > 8.64e15) return undefined;
  return new Date(ms).toISOString();
}

function parseTimestamp(value: string): number | null {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function numberField(source: Record<string, unknown> | null, key: string): number | null {
  const value = source?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function integerField(source: Record<string, unknown> | null, key: string): number | null {
  const value = numberField(source, key);
  return value === null ? null : Math.trunc(value);
}

function stringField(source: Record<string, unknown> | null, key: string): string | null {
  const value = source?.[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function remember<K, V>(map: Map<K, V>, key: K, value: V, cap = MAX_TRACKED_IDS): void {
  if (!map.has(key) && map.size >= cap) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
  // Re-insert existing keys so eviction follows access order (LRU), not insertion order.
  map.delete(key);
  map.set(key, value);
}

/** Truncates by code point so a UTF-16 surrogate pair is never split. */
function truncateText(value: string, max: number): string {
  if (value.length <= max) return value;
  const chars = Array.from(value);
  return chars.length <= max ? value : chars.slice(0, max).join('');
}

function boundedText(value: string | null, max: number): string | undefined {
  if (!value) return undefined;
  const trimmed = value.replace(/\s+/g, ' ').trim();
  if (!trimmed) return undefined;
  return truncateText(trimmed, max);
}

function parseModel(raw: string | null): ModelIdentity {
  if (!raw || raw.length > 2_048) return {};
  try {
    const parsed = record(JSON.parse(raw));
    const model = stringField(parsed, 'id') ?? stringField(parsed, 'modelID');
    const provider = stringField(parsed, 'providerID') ?? stringField(parsed, 'provider');
    return {
      ...(model ? { model } : {}),
      ...(provider ? { provider } : {}),
    };
  } catch {
    return {};
  }
}

function agentIdFor(connectionId: string, sessionId: string): string {
  return `${INTEGRATION_ID}:${connectionId}:agent:${sessionId}`;
}

function runtimeIdFor(connectionId: string, sessionId: string): string {
  return `${INTEGRATION_ID}:${connectionId}:runtime:${sessionId}`;
}

function sessionUsage(row: OpenCodeSessionRow, connectionId: string): UsagePayload {
  return {
    usageMode: 'cumulative',
    usageKey: runtimeIdFor(connectionId, row.id),
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheWriteTokens: row.cacheWriteTokens,
    reasoningTokens: row.reasoningTokens,
    attribution: 'self',
    ...parseModel(row.model),
  };
}

function sessionStatus(row: LifecycleFields, previous?: LifecycleFields): AgentStatus | undefined {
  const busy = row.timeBusy ?? 0;
  const idle = row.timeIdle ?? 0;
  if (busy <= 0 && idle <= 0 && (row.timeSuspended ?? 0) > 0) return 'idle';
  // Epoch timestamps locate transitions directly. Durations are comparable only
  // to the previous observation of the same field.
  const timestamps = Math.max(busy, idle) >= EARLIEST_EPOCH_MS;
  const resumed = busy > 0 && (busy !== previous?.timeBusy || (idle === 0 && (previous?.timeIdle ?? 0) > 0));
  const idleAdvanced = idle > (previous?.timeIdle ?? 0) || (idle > 0 && row.idleOutcome !== previous?.idleOutcome);
  if (timestamps ? idle > busy
    : idleAdvanced && (!resumed || (row.idleOutcome !== null && row.idleOutcome !== previous?.idleOutcome))) {
    switch (row.idleOutcome) {
      case 'succeeded': return 'completed';
      case 'failed':
      case 'error':
      case 'errored': return 'failed';
      default: return 'idle';
    }
  }
  return (timestamps ? busy > 0 : resumed) ? 'active' : undefined;
}

function taskEventFor(status: AgentStatus): 'task.started' | 'task.updated' | 'task.completed' | 'task.failed' {
  switch (status) {
    case 'failed': return 'task.failed';
    case 'completed': return 'task.completed';
    case 'idle': return 'task.updated';
    default: return 'task.started';
  }
}

function toolStatusOf(value: unknown): 'started' | 'completed' | 'failed' {
  if (value === 'completed') return 'completed';
  if (value === 'error' || value === 'failed') return 'failed';
  return 'started';
}

type ToolOutcome = NonNullable<EventPayloads['tool.failed']['outcome']>;

/** Classify a failed tool call from OpenCode's error envelope; never copy the message. */
function toolOutcomeOf(status: 'started' | 'completed' | 'failed', error: unknown): ToolOutcome | null {
  if (status !== 'failed') return null;
  const detail = record(error);
  const kind = stringField(detail, 'type');
  if (kind === 'permission.rejected') return 'denied';
  if (kind === 'aborted') return 'interrupted';
  const message = stringField(detail, 'message');
  if (kind === 'cancelled' || kind === 'canceled' || kind === 'cancel' || message === 'Web search cancelled') {
    return 'cancelled';
  }
  return 'error';
}

/**
 * Passive OpenCode adapter over the installed SQLite store. Read-only, fixed SELECTs,
 * row-id/time_updated dedupe with a two-minute overlap, adaptive polling, no writes.
 */
export class OpenCodeAdapter implements Adapter {
  readonly id = INTEGRATION_ID;
  readonly name = 'OpenCode';
  readonly supportedVersions = ['2.x', 'legacy'];

  private readonly options: OpenCodeAdapterOptions;
  private connection: ConnectionOptions | null = null;
  private reader: OpenCodeReader | null = null;
  private sourceVersion: string | null = null;
  private health: AdapterHealthPayload = { status: 'disconnected', lastEventAt: null };
  private capabilities: AdapterCapabilities = Object.fromEntries(
    CAPABILITY_KEYS.map((key) => [key, false]),
  ) as AdapterCapabilities;

  private readonly listeners = new Set<(event: AdapterEvent, admission?: EventAdmission) => void>();
  private abort = new AbortController();
  private detachAbort: (() => void) | null = null;
  private loop: Promise<void> | null = null;

  private boundaryMs = 0;
  private startupRead = false;
  private watermarkMs = 0;
  private sessionCursor: CursorState = { v: 1, t: 0, id: '' };
  private messageCursor: CursorState = { v: 1, t: 0, id: '' };
  private partCursor: CursorState = { v: 1, t: 0, id: '' };
  private readonly projects = new Map<string, { worktree: string | null }>();
  private projectsLoadedAt = 0;
  private readonly seenSessions = new Map<string, { at: number; signature: string }>();
  private readonly sessionLifecycle = new Map<string, { status: AgentStatus; title: string; reported: boolean; taskStarted: boolean; revision?: string }>();
  private readonly lifecycleFields = new Map<string, LifecycleFields>();
  private readonly sessionUsages = new Map<string, SessionUsageState>();
  private readonly messageLifecycle = new Map<string, CursorState>();
  private readonly seenUsage = new Map<string, number>();
  private readonly seenMetadata = new Map<string, number>();
  private readonly seenTools = new Map<string, 'started' | 'completed' | 'failed'>();

  private readonly activePollMs: number;
  private readonly maxPollMs: number;
  private readonly overlapMs: number;
  private readonly scanLimit: number;

  constructor(options: OpenCodeAdapterOptions = {}) {
    this.options = options;
    this.activePollMs = Math.max(50, options.activePollMs ?? DEFAULT_ACTIVE_POLL_MS);
    this.maxPollMs = Math.max(this.activePollMs, options.maxPollMs ?? DEFAULT_MAX_POLL_MS);
    this.overlapMs = Math.max(0, options.overlapMs ?? DEFAULT_OVERLAP_MS);
    this.scanLimit = Math.max(1, Math.min(500, options.scanLimit ?? DEFAULT_SCAN_LIMIT));
  }

  async detect(signal: AbortSignal): Promise<AdapterDetection> {
    if (signal.aborted) return { detected: false, sourceVersion: null, permissionRequired: false, reason: 'Detection aborted' };
    const resolved = resolveOpenCodeDatabase({ ...(this.options.dbPath ? { dbPath: this.options.dbPath } : {}) });
    if (!resolved) {
      return { detected: false, sourceVersion: null, permissionRequired: false, reason: 'OpenCode database not found' };
    }
    try {
      const reader = OpenCodeReader.open(resolved.path);
      const version = reader.sourceVersion;
      reader.close();
      return { detected: true, sourceVersion: version, permissionRequired: false };
    } catch {
      return { detected: false, sourceVersion: null, permissionRequired: false, reason: 'OpenCode database unreadable' };
    }
  }

  async connect(options: ConnectionOptions): Promise<void> {
    this.connection = options;
    this.boundaryMs = parseTimestamp(options.boundary.startedAt) ?? Date.now();
    this.watermarkMs = this.boundaryMs;
    this.sessionCursor = { v: 1, t: this.boundaryMs, id: '' };
    this.messageCursor = this.sessionCursor;
    this.partCursor = this.sessionCursor;
    this.health = { status: 'connecting', lastEventAt: null };
    this.startupRead = true;
    this.capabilities = Object.fromEntries(CAPABILITY_KEYS.map((key) => [key, false])) as AdapterCapabilities;

    this.abort = new AbortController();
    if (options.signal.aborted) this.abort.abort();
    else {
      const onAbort = (): void => this.abort.abort();
      options.signal.addEventListener('abort', onAbort, { once: true });
      this.detachAbort = () => options.signal.removeEventListener('abort', onAbort);
    }

    const resolved = resolveOpenCodeDatabase({ ...(this.options.dbPath ? { dbPath: this.options.dbPath } : {}) });
    if (!resolved) {
      this.health = { status: 'degraded', lastEventAt: null, reason: 'OpenCode database not found' };
      return;
    }
    try {
      this.reader = OpenCodeReader.open(resolved.path);
      this.sourceVersion = this.reader.sourceVersion;
      this.capabilities = this.capabilitiesFor(this.reader.schema, options.captureContent);
      this.health = { status: 'healthy', lastEventAt: null };
    } catch {
      this.reader = null;
      this.health = { status: 'degraded', lastEventAt: null, reason: 'OpenCode database unreadable' };
    }
  }

  async disconnect(): Promise<void> {
    this.abort.abort();
    this.detachAbort?.();
    this.detachAbort = null;
    const loop = this.loop;
    this.loop = null;
    if (loop) await loop.catch(() => undefined);
    try { this.reader?.close(); } catch { /* handle already unusable */ }
    this.reader = null;
    this.listeners.clear();
    this.seenSessions.clear();
    this.sessionLifecycle.clear();
    this.lifecycleFields.clear();
    this.sessionUsages.clear();
    this.messageLifecycle.clear();
    this.seenUsage.clear();
    this.seenMetadata.clear();
    this.seenTools.clear();
    this.projects.clear();
    this.connection = null;
    this.sourceVersion = null;
    this.startupRead = false;
    this.health = { status: 'disconnected', lastEventAt: null };
  }

  async listSessions(): Promise<readonly RuntimeSession[]> {
    const reader = this.reader;
    const connection = this.connection;
    if (!reader || !connection) return [];
    this.refreshProjects(reader);
    const rows = reader.listSessions(this.boundaryMs, 500);
    return rows.map((row) => this.toRuntimeSession(row, connection));
  }

  async backfill(sinceCursor: string | null, limit: number): Promise<AdapterBackfill> {
    const reader = this.reader;
    const connection = this.connection;
    if (!reader || !connection) return { events: [], nextCursor: sinceCursor, hasMore: false };

    const bounded = Math.max(1, Math.min(200, Math.trunc(limit) || 100));
    const cursor = this.parseCursor(sinceCursor);
    const messageFloor = Math.max(this.boundaryMs, cursor?.t ?? this.boundaryMs);
    // Prefer part progress carried in the cursor so a stateless resume (new host
    // or a different caller) continues where the previous page stopped instead
    // of re-requesting the same part page from instance state.
    const partStart: CursorState = cursor?.pid !== undefined
      ? { v: 1, t: Math.max(this.boundaryMs, cursor.pt ?? messageFloor), id: cursor.pid }
      : this.partCursor;
    const partFloor = Math.max(this.boundaryMs, partStart.t);
    this.refreshProjects(reader);

    const messages = reader.listMessages(messageFloor, bounded, cursor?.t === messageFloor ? cursor.id : '');
    const parts = reader.listParts(partFloor, bounded, partStart.t === partFloor ? partStart.id : '')
      .filter((row) => row.timeUpdated === null || row.timeUpdated >= this.boundaryMs);
    const events: AdapterEvent[] = [];
    const collect = (event: AdapterEvent): void => { events.push(event); };

    for (const row of messages) this.processMessage(row, reader, connection, collect);
    this.processPartRows(parts, reader.schema === 'v2', connection, collect);
    const timedParts = parts.filter((row) => row.timeUpdated !== null);
    // Advance to the greatest (timeUpdated, id) tuple, not merely the last row
    // returned, so the cursor never regresses when rows arrive merged/sorted.
    const lastPart = timedParts.reduce<typeof timedParts[number] | undefined>((best, row) => (
      row.timeUpdated !== null && (!best || row.timeUpdated > (best.timeUpdated ?? -1)
        || (row.timeUpdated === best.timeUpdated && row.id > best.id)) ? row : best
    ), undefined);
    const nextPart: CursorState = lastPart && lastPart.timeUpdated !== null
      && (lastPart.timeUpdated > partStart.t
        || (lastPart.timeUpdated === partStart.t && lastPart.id > partStart.id))
      ? { v: 1, t: lastPart.timeUpdated, id: lastPart.id }
      : partStart;
    this.partCursor = nextPart;

    const last = messages.at(-1);
    const nextMessage: CursorState = last
      ? { v: 1, t: last.timeUpdated, id: last.id }
      : { v: 1, t: messageFloor, id: cursor?.t === messageFloor ? cursor.id : '' };
    const nextCursor = JSON.stringify({
      v: 1, t: nextMessage.t, id: nextMessage.id, pt: nextPart.t, pid: nextPart.id,
    } satisfies CursorState);
    return {
      events,
      nextCursor,
      hasMore: messages.length >= bounded || timedParts.length >= bounded || parts.length >= bounded,
    };
  }

  async subscribe(onEvent: (event: AdapterEvent, admission?: EventAdmission) => void): Promise<() => void> {
    const reader = this.reader;
    const connection = this.connection;
    if (!reader || !connection) return () => undefined;

    this.listeners.add(onEvent);
    if (!this.loop && !this.abort.signal.aborted) {
      const loop = this.runLoop(reader, connection);
      this.loop = loop;
      void loop.catch(() => undefined).finally(() => { if (this.loop === loop) this.loop = null; });
    }
    return () => { this.listeners.delete(onEvent); };
  }

  getCapabilities(): AdapterCapabilities {
    return this.capabilities;
  }

  getHealth(): AdapterHealthPayload {
    return this.health;
  }

  async getUsage(runtimeSessionId: Id): Promise<UsagePayload | null> {
    const reader = this.reader;
    const connection = this.connection;
    if (!reader || !connection) return null;
    const prefix = runtimeIdFor(connection.connectionId, '');
    if (!runtimeSessionId.startsWith(prefix)) return null;
    const sessionId = runtimeSessionId.slice(prefix.length);
    if (!sessionId) return null;
    const row = reader.sessionById(sessionId);
    if (!row) return null;
    const usage = sessionUsage(row, connection.connectionId);
    const previous = this.sessionUsages.get(sessionId);
    return previous?.source === 'messages' && TOKEN_FIELDS.every((field) => !usage[field])
      ? previous.payload : usage;
  }

  async getMessageHistory(runtimeSessionId: Id, cursor: string | null, limit: number): Promise<ConversationPage> {
    const reader = this.reader;
    const connection = this.connection;
    if (!reader || !connection) {
      return { messages: [], nextCursor: null, availability: 'unsupported' };
    }
    if (!connection.captureContent) {
      return { messages: [], nextCursor: null, availability: 'capture_disabled' };
    }
    const prefix = runtimeIdFor(connection.connectionId, '');
    if (!runtimeSessionId.startsWith(prefix)) {
      return { messages: [], nextCursor: null, availability: 'unsupported' };
    }
    const sessionId = runtimeSessionId.slice(prefix.length);
    if (!sessionId) return { messages: [], nextCursor: null, availability: 'unsupported' };

    const bounded = Math.max(1, Math.min(50, Math.trunc(limit) || 20));
    const cursorState = this.parseCursor(cursor);
    const rows = reader.messagesForSession(sessionId, 200)
      .filter((row) => this.isAfterCreated(row, cursorState) && row.timeUpdated >= this.boundaryMs);
    const parts = reader.partsForSession(sessionId, 500);
    const partsByMessage = new Map<string, OpenCodePartRow[]>();
    for (const part of parts) {
      const list = partsByMessage.get(part.messageId) ?? [];
      if (list.length < 100) list.push(part);
      partsByMessage.set(part.messageId, list);
    }

    const messages: ConversationMessage[] = [];
    for (const row of rows.slice(0, bounded)) {
      const text = this.conversationText(row, partsByMessage.get(row.id) ?? []);
      const kind = this.messageKind(row);
      if (kind !== 'prompt' && kind !== 'response') continue;
      messages.push({
        id: row.id,
        kind,
        observedAt: iso(row.timeUpdated) ?? new Date(0).toISOString(),
        text,
        state: text === null ? 'unavailable' : 'complete',
      });
    }
    const last = rows.slice(0, bounded).at(-1);
    return {
      messages,
      nextCursor: last ? JSON.stringify({ v: 1, t: last.timeCreated, id: last.id } satisfies CursorState) : cursor,
      availability: 'available',
    };
  }

  private capabilitiesFor(schema: 'v2' | 'legacy', captureContent: boolean): AdapterCapabilities {
    const supported = new Set<string>([
      'sessions', 'messageMetadata', 'tokenTotals', 'toolCalls', 'subagents', 'worktrees', 'fileChanges', 'status',
    ]);
    if (captureContent) supported.add('messageContents');
    // Legacy rows keep parts in a separate table; the same public capabilities still apply.
    void schema;
    return Object.fromEntries(CAPABILITY_KEYS.map((key) => [key, supported.has(key)])) as AdapterCapabilities;
  }

  private async runLoop(reader: OpenCodeReader, connection: ConnectionOptions): Promise<void> {
    let interval = this.activePollMs;
    // The first scan re-reads session files at startup; admit it as backfill so a
    // burst waits for queue space instead of tripping the live-overload guard.
    let admission: EventAdmission | undefined = this.startupRead ? { backfill: true } : undefined;
    while (!this.abort.signal.aborted) {
      let produced = 0;
      try {
        produced = await this.scanOnce(reader, connection, admission);
        if (produced > 0) {
          this.health = { status: 'healthy', lastEventAt: this.health.lastEventAt };
          interval = this.activePollMs;
        } else {
          interval = Math.min(this.maxPollMs, Math.max(this.activePollMs, interval * 2));
        }
      } catch {
        interval = this.maxPollMs;
        this.health = { status: 'degraded', lastEventAt: this.health.lastEventAt, reason: 'OpenCode polling failed' };
      }
      admission = undefined;
      try {
        await delay(interval, undefined, { signal: this.abort.signal });
      } catch {
        break;
      }
    }
  }

  private async scanOnce(
    reader: OpenCodeReader, connection: ConnectionOptions, admission?: EventAdmission,
  ): Promise<number> {
    this.refreshProjects(reader);
    const floor = Math.max(this.boundaryMs, this.watermarkMs - this.overlapMs);
    // Advance session rows independently of messages, even when the overlap is full.
    const cursor = this.sessionCursor;
    const sessions = reader.listSessionUpdates(cursor.t, cursor.id, this.scanLimit);
    const lastSession = sessions.at(-1);
    const recentSessions = reader.listRecentSessionUpdates(Math.max(this.boundaryMs, cursor.t - this.overlapMs), this.scanLimit);
    const messageCursor = this.messageCursor;
    const messages = reader.listMessages(messageCursor.t, this.scanLimit, messageCursor.id);
    const lastMessage = messages.at(-1);
    const overlappingMessages = reader.listMessages(floor, this.scanLimit);
    const partCursor = this.partCursor;
    const parts = reader.listParts(partCursor.t, this.scanLimit, partCursor.id);
    const lastPart = parts.filter((row) => row.timeUpdated !== null).reduce<typeof parts[number] | undefined>((best, row) => (
      !best || (row.timeUpdated ?? -1) > (best.timeUpdated ?? -1)
        || (row.timeUpdated === best.timeUpdated && row.id > best.id) ? row : best
    ), undefined);
    const overlappingParts = reader.listParts(floor, this.scanLimit);

    let produced = 0;
    const emit = (event: AdapterEvent): void => { produced += this.deliver(event, admission); };
    for (const row of [...sessions, ...recentSessions]) {
      if (this.abort.signal.aborted) return produced;
      this.processSession(row, reader.schema === 'v2', connection, emit);
      // Let the host drain its bounded event queue during large scans.
      await Promise.resolve();
    }
    if (lastSession) this.sessionCursor = { v: 1, t: lastSession.timeUpdated, id: lastSession.id };
    for (const row of [...messages, ...overlappingMessages]) {
      if (this.abort.signal.aborted) return produced;
      this.processMessage(row, reader, connection, emit);
      await Promise.resolve();
    }
    if (lastMessage) this.messageCursor = { v: 1, t: lastMessage.timeUpdated, id: lastMessage.id };
    for (const part of [...parts, ...overlappingParts]) {
      if (this.abort.signal.aborted) return produced;
      this.processPartRows([part], reader.schema === 'v2', connection, emit);
      await Promise.resolve();
    }
    if (lastPart && lastPart.timeUpdated !== null
      && (lastPart.timeUpdated > partCursor.t
        || (lastPart.timeUpdated === partCursor.t && lastPart.id > partCursor.id))) {
      this.partCursor = { v: 1, t: lastPart.timeUpdated, id: lastPart.id };
    }

    for (const row of sessions) this.advanceWatermark(row.timeUpdated);
    for (const row of messages) this.advanceWatermark(row.timeUpdated);
    for (const row of overlappingMessages) this.advanceWatermark(row.timeUpdated);
    for (const row of parts) if (row.timeUpdated !== null) this.advanceWatermark(row.timeUpdated);
    for (const row of overlappingParts) if (row.timeUpdated !== null) this.advanceWatermark(row.timeUpdated);
    return produced;
  }

  private advanceWatermark(value: number): void {
    if (value > this.watermarkMs) this.watermarkMs = value;
  }

  private processSession(row: OpenCodeSessionRow, usesSessionUsage: boolean, connection: ConnectionOptions, emit: (event: AdapterEvent) => void): void {
    const { timeBusy, timeIdle, timeSuspended, idleOutcome } = row;
    const fields = { timeBusy, timeIdle, timeSuspended, idleOutcome };
    const signature = createHash('sha256').update(JSON.stringify(row)).digest('hex');
    const seen = this.seenSessions.get(row.id);
    if (seen && (seen.at > row.timeUpdated || seen.signature === signature)) return;
    remember(this.seenSessions, row.id, { at: row.timeUpdated, signature });
    const next = sessionStatus(fields, this.lifecycleFields.get(row.id));
    remember(this.lifecycleFields, row.id, fields);
    const previous = this.sessionLifecycle.get(row.id);
    const status = next ?? previous?.status ?? 'active';
    const reported = next === undefined ? previous?.reported ?? false
      : Math.max(timeBusy ?? 0, timeIdle ?? 0) >= EARLIEST_EPOCH_MS;
    this.emitSessionLifecycle(row, status, reported, row.timeUpdated, connection, emit);

    if (usesSessionUsage) this.observeSessionUsage(row, connection, emit);
  }

  private observeSessionUsage(row: OpenCodeSessionRow, connection: ConnectionOptions, emit: (event: AdapterEvent) => void): void {
    const usage = sessionUsage(row, connection.connectionId);
    const previous = this.sessionUsages.get(row.id);
    const measured = TOKEN_FIELDS.some((field) => usage[field] !== null);
    const positive = TOKEN_FIELDS.some((field) => (usage[field] ?? 0) > 0);
    if (previous?.source === 'messages' && !positive) return;
    const source = !measured ? 'unavailable' : positive || previous?.source === 'session' ? 'session' : 'provisional';
    this.emitSessionUsage(row.id, usage, source, row.timeUpdated, connection, emit);
  }

  private emitSessionUsage(
    sessionId: string, usage: UsagePayload, source: UsageSource, at: number, connection: ConnectionOptions,
    emit: (event: AdapterEvent) => void,
  ): void {
    const previous = this.sessionUsages.get(sessionId);
    const counters = TOKEN_FIELDS.map((field) => usage[field]);
    if (previous?.source === source && TOKEN_FIELDS.every((field) => usage[field] === previous.payload[field])) return;
    const previousTotal = TOKEN_FIELDS.reduce((total, field) => total + (previous?.payload[field] ?? 0), 0);
    const total = counters.reduce<number>((sum, value) => sum + (value ?? 0), 0);
    const reset = previous && (previous.source !== source || total <= previousTotal
      || TOKEN_FIELDS.some((field) => (usage[field] ?? -1) < (previous.payload[field] ?? -1)));
    const epoch = (previous?.epoch ?? 0) + (reset ? 1 : 0);
    const payload: UsagePayload = {
      ...usage, usageMode: 'cumulative', usageKey: runtimeIdFor(connection.connectionId, sessionId), counterEpoch: String(epoch),
    };
    remember(this.sessionUsages, sessionId, { payload, source, epoch });
    emit(this.buildEvent('metric.usage', sessionId, payload, connection, {
      eventId: `${payload.usageKey}:metric.usage:${epoch}:${counters.join(':')}`,
      sourceTimestamp: at,
      quality: source === 'unavailable' ? 'unavailable' : source === 'messages' ? 'derived' : 'exact',
      severity: 'info',
    }));
  }

  private emitSessionLifecycle(
    row: OpenCodeSessionRow, status: AgentStatus, reported: boolean, at: number, connection: ConnectionOptions,
    emit: (event: AdapterEvent) => void,
  ): void {
    const previous = this.sessionLifecycle.get(row.id);
    const started = previous === undefined;
    const identity = parseModel(row.model);
    const project = row.projectId ? this.projects.get(row.projectId) : null;
    const directory = row.directory ?? project?.worktree ?? null;
    const projectId = projectIdFor(directory);
    const projectName = projectNameFor(directory);
    const sessionTitle = boundedText(connection.captureContent ? row.title : null, 200);
    const displayName = sessionTitle ? `OpenCode · ${sessionTitle}` : `OpenCode ${row.id}`;
    const name = displayName.length > 60 ? `${truncateText(displayName, 59)}…` : displayName;
    const title = sessionTitle ?? name;
    const role = boundedText(row.agent, 64);

    const payload: EventPayloads['agent.started'] = {
      status,
      statusProvenance: reported
        ? { quality: 'exact', method: 'reported' }
        : { quality: 'derived', method: 'inferred', note: 'OpenCode session activity' },
      name,
      ...(role ? { role } : {}),
      ...identity,
    };
    const ownerAgentId = agentIdFor(connection.connectionId, row.id);
    const taskId = `${INTEGRATION_ID}:${connection.connectionId}:task:${row.id}`;
    const scope = {
      sourceTimestamp: at,
      quality: reported ? 'exact' as const : 'derived' as const,
      severity: 'info' as const,
      ...(row.parentId ? { parentAgentId: agentIdFor(connection.connectionId, row.parentId) } : {}),
      ...(projectId ? { projectId } : {}),
      ...(projectName ? { projectName } : {}),
      ...(directory ? { worktreeId: worktreeIdFor(directory) } : {}),
    };
    const agentEvent = started ? 'agent.started' : 'agent.status';
    const revision = createHash('sha256').update(JSON.stringify([status, title, role, identity])).digest('hex').slice(0, 16);
    // Token-only row updates change `at` but not the revision; re-emitting
    // agent.status for them floods the bus, so only emit on a real change.
    if (started || previous?.revision !== revision) {
      emit(this.buildEvent(agentEvent, row.id, payload, connection, {
        ...scope, eventId: `${ownerAgentId}:${agentEvent}:${revision}`,
      }));
    }
    const taskPayload = { title, ownerAgentId };
    if (started) {
      emit(this.buildEvent('task.assigned', row.id, taskPayload, connection, {
        ...scope, taskId, eventId: `${taskId}:assigned`,
      }));
    }
    const stateChanged = previous?.status !== status;
    const resumeExisting = previous?.status === 'idle' && previous.taskStarted && status === 'active';
    const taskEvent = stateChanged && !resumeExisting ? taskEventFor(status) : 'task.updated';
    if (stateChanged || title !== previous?.title) {
      emit(this.buildEvent(taskEvent, row.id, taskPayload, connection, {
        ...scope, taskId, eventId: `${taskId}:${taskEvent}:${at}:${revision}`,
      }));
    }
    const taskStarted = taskEvent === 'task.started' || (taskEvent === 'task.updated' && (previous?.taskStarted ?? false));
    remember(this.sessionLifecycle, row.id, { status, title, reported, taskStarted, revision });
  }

  private processMessage(row: OpenCodeMessageRow, reader: OpenCodeReader, connection: ConnectionOptions, emit: (event: AdapterEvent) => void): void {
    const kind = this.messageKind(row);
    const data = row.data;
    const idle = row.type === 'idle' || data?.type === 'idle' || data?.role === 'idle';
    if ((idle || kind === 'prompt') && this.isAfterCursor(row, this.messageLifecycle.get(row.sessionId) ?? null)) {
      remember(this.messageLifecycle, row.sessionId, { v: 1, t: row.timeUpdated, id: row.id });
      const status = !idle ? 'active' : reader.schema === 'legacy' ? 'completed' : 'idle';
      if (status !== this.sessionLifecycle.get(row.sessionId)?.status) {
        const session = reader.sessionById(row.sessionId);
        if (session && !session.timeBusy && !session.timeIdle && !session.timeSuspended) {
          this.emitSessionLifecycle(session, status, false, row.timeUpdated, connection, emit);
        }
      }
    }
    if (!data) return;

    if (kind === 'response') {
      const time = record(data.time);
      const tokens = record(data.tokens);
      const completedAt = integerField(time, 'completed')
        ?? (typeof data.finish === 'string' ? row.timeUpdated : null);
      if (tokens && completedAt !== null && !this.seenUsage.has(row.id)) {
        const cache = record(tokens.cache);
        const model = stringField(data, 'modelID') ?? stringField(record(data.model), 'id');
        const provider = stringField(data, 'providerID') ?? stringField(record(data.model), 'providerID');
        const inputTokens = integerField(tokens, 'input');
        const outputTokens = integerField(tokens, 'output');
        const cacheReadTokens = integerField(cache, 'read');
        const cacheWriteTokens = integerField(cache, 'write');
        const reasoningTokens = integerField(tokens, 'reasoning');
        // A tokens object without any counter key reports no measurement at all; claiming
        // `exact` would let an all-null observation stand in as a known zero.
        const counted = inputTokens !== null || outputTokens !== null || cacheReadTokens !== null ||
          cacheWriteTokens !== null || reasoningTokens !== null;
        const usage: EventPayloads['metric.usage'] = {
          usageMode: 'delta',
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          reasoningTokens,
          attribution: 'self',
          ...(model ? { model } : {}),
          ...(provider ? { provider } : {}),
        };
        if (reader.schema === 'v2') {
          let previous = this.sessionUsages.get(row.sessionId);
          if (!previous) {
            const session = reader.sessionById(row.sessionId);
            if (session) this.observeSessionUsage(session, connection, emit);
            previous = this.sessionUsages.get(row.sessionId);
          }
          if (previous?.source !== 'session' && TOKEN_FIELDS.some((field) => (usage[field] ?? 0) > 0)) {
            remember(this.seenUsage, row.id, row.timeUpdated);
            const total = { ...usage };
            if (previous?.source === 'messages') {
              for (const field of TOKEN_FIELDS) {
                const prior = previous.payload[field];
                const delta = usage[field];
                total[field] = prior === null && delta === null ? null : (prior ?? 0) + (delta ?? 0);
              }
            }
            this.emitSessionUsage(row.sessionId, total, 'messages', row.timeUpdated, connection, emit);
          }
        } else {
          remember(this.seenUsage, row.id, row.timeUpdated);
          emit(this.buildEvent('metric.usage', row.sessionId, usage, connection, {
            eventId: `${agentIdFor(connection.connectionId, row.sessionId)}:metric.usage:${row.id}`,
            correlationId: row.id,
            sourceTimestamp: completedAt,
            quality: counted ? 'exact' : 'unavailable',
            severity: 'info',
          }));
        }
      }
      if (completedAt !== null && !this.seenMetadata.has(row.id)) {
        remember(this.seenMetadata, row.id, row.timeUpdated);
        const model = stringField(data, 'modelID') ?? stringField(record(data.model), 'id');
        const duration = integerField(time, 'completed') !== null && integerField(time, 'created') !== null
          ? (integerField(time, 'completed') ?? 0) - (integerField(time, 'created') ?? 0)
          : null;
        const metadata: EventPayloads['response.completed'] = {
          messageId: row.id,
          ...(model ? { model } : {}),
          ...(duration !== null && duration >= 0 ? { durationMs: duration } : {}),
          redacted: true,
        };
        emit(this.buildEvent('response.completed', row.sessionId, metadata, connection, {
          eventId: `${agentIdFor(connection.connectionId, row.sessionId)}:response.completed:${row.id}`,
          sourceTimestamp: row.timeUpdated,
          quality: 'exact',
          severity: 'info',
        }));
      }
    } else if (kind === 'prompt' && !this.seenMetadata.has(row.id)) {
      remember(this.seenMetadata, row.id, row.timeUpdated);
      const metadata: EventPayloads['prompt.created'] = { messageId: row.id, redacted: true };
      emit(this.buildEvent('prompt.created', row.sessionId, metadata, connection, {
        eventId: `${agentIdFor(connection.connectionId, row.sessionId)}:prompt.created:${row.id}`,
        sourceTimestamp: row.timeUpdated,
        quality: 'exact',
        severity: 'info',
      }));
    }

    for (const part of this.embeddedToolParts(row)) this.processToolPart(part, row.sessionId, row.timeUpdated, connection, emit);
  }

  private processPartRows(
    parts: readonly OpenCodePartRow[],
    usesColumnType: boolean,
    connection: ConnectionOptions,
    emit: (event: AdapterEvent) => void,
  ): void {
    for (const part of parts) {
      const data = part.data;
      if (!data) continue;
      // The `type` column is authoritative when present; legacy rows keep the kind in `data`.
      const kind = part.type ?? (typeof data.type === 'string' ? data.type : null);
      if (kind !== 'tool') continue;
      const state = record(data.state);
      const status = toolStatusOf(state?.status);
      this.processToolPart({
        id: part.id,
        name: stringField(data, 'tool') ?? stringField(data, 'name') ?? 'tool',
        callId: part.callId ?? stringField(data, 'callID')
          ?? (usesColumnType ? stringField(data, 'id') : null),
        status,
        outcome: toolOutcomeOf(status, state?.error),
      }, part.sessionId, part.timeUpdated, connection, emit);
    }
  }

  private embeddedToolParts(row: OpenCodeMessageRow): ToolPartView[] {
    const content = row.data?.content;
    if (!Array.isArray(content)) return [];
    const parts: ToolPartView[] = [];
    for (const [index, value] of content.entries()) {
      const part = record(value);
      if (!part || part.type !== 'tool') continue;
      const state = record(part.state);
      const status = toolStatusOf(state?.status);
      parts.push({
        id: stringField(part, 'id') ?? `${row.id}:part:${index}`,
        name: stringField(part, 'name') ?? stringField(part, 'tool') ?? 'tool',
        callId: stringField(part, 'callID'),
        status,
        outcome: toolOutcomeOf(status, state?.error),
      });
      if (parts.length >= MAX_EMBEDDED_TOOLS) break;
    }
    return parts;
  }

  private processToolPart(
    part: ToolPartView,
    sessionId: string,
    sourceTimestamp: number | null,
    connection: ConnectionOptions,
    emit: (event: AdapterEvent) => void,
  ): void {
    const previous = this.seenTools.get(part.id);
    if (previous === part.status) return;
    if (previous === 'completed' || previous === 'failed') return;
    remember(this.seenTools, part.id, part.status);

    const type: EventType = part.status === 'started' ? 'tool.started' : part.status === 'completed' ? 'tool.completed' : 'tool.failed';
    const payload: EventPayloads['tool.started'] = {
      tool: boundedText(part.name, MAX_TOOL_NAME) ?? 'tool',
      ...(part.callId ? { invocationId: part.callId.slice(0, 128) } : { invocationId: part.id.slice(0, 128) }),
      ...(type === 'tool.failed' && part.outcome !== null ? { outcome: part.outcome } : {}),
    };
    emit(this.buildEvent(type, sessionId, payload, connection, {
      eventId: `${agentIdFor(connection.connectionId, sessionId)}:${type}:${part.id}`,
      sourceTimestamp,
      quality: sourceTimestamp === null ? 'estimated' : 'exact',
      severity: type === 'tool.failed' ? 'warning' : 'info',
    }));
  }

  private buildEvent<K extends EventType>(
    type: K,
    sessionId: string,
    payload: EventPayloads[K],
    connection: ConnectionOptions,
    details: {
      eventId: string;
      sourceTimestamp?: number | null;
      quality: Quality;
      severity: Severity;
      parentAgentId?: string;
      projectId?: string;
      projectName?: string;
      worktreeId?: string;
      taskId?: string;
      correlationId?: string;
    },
  ): AdapterEvent {
    const timestamp = details.sourceTimestamp === undefined ? undefined : iso(details.sourceTimestamp);
    return {
      eventId: details.eventId,
      schemaVersion: SCHEMA_VERSION,
      source: {
        integrationId: INTEGRATION_ID,
        sourceVersion: this.sourceVersion,
        connectionId: connection.connectionId,
        sourceSessionId: sessionId,
        method: 'read_only_sqlite',
      },
      workSessionId: connection.workSessionId,
      runtimeSessionId: runtimeIdFor(connection.connectionId, sessionId),
      agentId: agentIdFor(connection.connectionId, sessionId),
      ...(details.parentAgentId ? { parentAgentId: details.parentAgentId } : {}),
      ...(details.projectId ? { projectId: details.projectId } : {}),
      ...(details.projectName ? { projectName: details.projectName } : {}),
      ...(details.worktreeId ? { worktreeId: details.worktreeId } : {}),
      ...(details.taskId ? { taskId: details.taskId } : {}),
      ...(details.correlationId ? { correlationId: details.correlationId } : {}),
      type,
      payload,
      ...(timestamp ? { sourceTimestamp: timestamp } : {}),
      severity: details.severity,
      quality: details.quality,
      containsSensitiveContent: false,
    } as AdapterEvent;
  }

  private deliver(event: AdapterEvent, admission?: EventAdmission): number {
    const observedAt = event.sourceTimestamp ?? new Date().toISOString();
    if (this.health.status !== 'degraded') this.health = { status: 'healthy', lastEventAt: observedAt };
    else this.health = { status: 'degraded', lastEventAt: observedAt, ...(this.health.reason ? { reason: this.health.reason } : {}) };
    for (const listener of [...this.listeners]) {
      try {
        listener(event, admission);
      } catch {
        this.health = { status: 'degraded', lastEventAt: observedAt, reason: 'OpenCode event delivery failed' };
      }
    }
    return 1;
  }

  private messageKind(row: OpenCodeMessageRow): 'prompt' | 'response' | null {
    const type = row.type ?? stringField(row.data, 'role');
    if (type === 'user') return 'prompt';
    if (type === 'assistant') return 'response';
    return null;
  }

  private conversationText(row: OpenCodeMessageRow, parts: readonly OpenCodePartRow[]): string | null {
    const texts: string[] = [];
    const content = row.data?.content;
    if (Array.isArray(content)) {
      for (const value of content) {
        const part = record(value);
        if (part?.type === 'text') {
          const text = stringField(part, 'text');
          if (text) texts.push(text);
        }
      }
    }
    for (const part of parts) {
      if (part.data?.type !== 'text') continue;
      const text = stringField(part.data, 'text');
      if (text) texts.push(text);
    }
    if (texts.length === 0) return null;
    const joined = texts.join('\n');
    return joined.length > 8_000 ? joined.slice(0, 8_000) : joined;
  }

  private toRuntimeSession(row: OpenCodeSessionRow, connection: ConnectionOptions): RuntimeSession {
    const project = row.projectId ? this.projects.get(row.projectId) : null;
    const directory = row.directory ?? project?.worktree ?? null;
    const projectId = projectIdFor(directory);
    return {
      id: runtimeIdFor(connection.connectionId, row.id),
      workSessionId: connection.workSessionId,
      connectionId: connection.connectionId,
      sourceSessionId: row.id,
      agentIds: [agentIdFor(connection.connectionId, row.id)],
      ...(projectId ? { projectId } : {}),
      ...(directory ? { worktreeId: worktreeIdFor(directory) } : {}),
      ...(iso(row.timeCreated) ? { startedAt: iso(row.timeCreated) as string } : {}),
      lastObservedAt: iso(row.timeUpdated) ?? null,
    };
  }

  private refreshProjects(reader: OpenCodeReader): void {
    const now = Date.now();
    if (this.projectsLoadedAt !== 0 && now - this.projectsLoadedAt < PROJECT_REFRESH_MS) return;
    const projects = new Map<string, { worktree: string | null }>();
    for (const project of reader.listProjects()) {
      if (project.id) projects.set(project.id, { worktree: project.worktree });
    }
    this.projects.clear();
    for (const [key, value] of projects) this.projects.set(key, value);
    this.projectsLoadedAt = now;
  }

  private parseCursor(cursor: string | null): CursorState | null {
    if (!cursor || cursor.length > 2048) return null;
    try {
      const parsed = record(JSON.parse(cursor));
      const t = numberField(parsed, 't');
      const rawId = parsed?.id;
      const id = typeof rawId === 'string' ? rawId : null;
      if (parsed?.v !== 1 || t === null || id === null) return null;
      const pt = numberField(parsed, 'pt');
      const pid = stringField(parsed, 'pid');
      return {
        v: 1, t: Math.trunc(t), id,
        ...(pt !== null ? { pt: Math.trunc(pt) } : {}),
        ...(pid !== null ? { pid } : {}),
      };
    } catch {
      return null;
    }
  }

  private isAfterCursor(row: { id: string; timeUpdated: number }, cursor: CursorState | null): boolean {
    if (!cursor) return true;
    return row.timeUpdated > cursor.t || (row.timeUpdated === cursor.t && row.id > cursor.id);
  }

  private isAfterCreated(row: { id: string; timeCreated: number }, cursor: CursorState | null): boolean {
    if (!cursor) return true;
    return row.timeCreated > cursor.t || (row.timeCreated === cursor.t && row.id > cursor.id);
  }
}

interface ToolPartView {
  id: string;
  name: string;
  callId: string | null;
  status: 'started' | 'completed' | 'failed';
  outcome: ToolOutcome | null;
}

export function createOpenCodeAdapter(options: OpenCodeAdapterOptions = {}): Adapter {
  return new OpenCodeAdapter(options);
}
