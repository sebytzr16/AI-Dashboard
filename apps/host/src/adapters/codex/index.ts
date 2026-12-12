import { readdir } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { CAPABILITY_KEYS } from '@aidash/contracts';
import type {
  Adapter, AdapterBackfill, AdapterCapabilities, AdapterDetection, AdapterEvent, AdapterHealthPayload,
  AgentStatus, ConnectionOptions, ConversationPage, EventPayloads, EventType, Id, RuntimeSession, Timestamp,
  UsagePayload,
} from '@aidash/contracts';
import {
  BoundedContentBuffer, BoundedIdSet, REPORTED_PROVENANCE, addUsage, contentFingerprint, makeEvent, projectIdFor,
  type EventContext, type EventDetails, type UsageTotals,
} from '../shared/eventSupport.js';
import { IncrementalJsonlTailer, DEFAULT_READ_CHUNK_BYTES, type JsonlPollResult } from '../shared/incrementalJsonl.js';
import { PathDeniedError, PathGuard } from '../shared/pathGuard.js';
import { createRootGuard, type PassiveAdapterOptions } from '../shared/passiveOptions.js';
import { PollScheduler } from '../shared/pollScheduler.js';
import {
  SUPPORTED_CODEX_VERSIONS, agentToolKind, parseCodexLine, sessionIdFromFilename,
  type CodexAgentTool, type CodexLine, type CodexRateLimitWindow, type CodexToolOutput,
  type CodexTurnEvent, type CodexUsageSummary,
} from './parse.js';
import { recoverSeededModel, sourceSessionIdFor } from './seededModel.js';

const MAX_DAY_DIRS = 64;
const MAX_FILES = 500;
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
  private readonly guard: PathGuard;
  private readonly tailers = new Map<string, IncrementalJsonlTailer>();
  private readonly sessions = new Map<Id, SessionState>();
  private readonly toolState = new Map<string, ToolState>();
  private readonly usageTotals = new Map<Id, UsageTotals | null>();
  private readonly seededModels = new Map<string, string>();
  private readonly subagents = new Map<Id, SubagentState>();
  private readonly subagentSourceIds = new Map<string, Id>();
  private readonly contentByAgent = new Map<Id, BoundedContentBuffer>();
  private readonly seenEvents = new BoundedIdSet(20_000);
  private readonly seenContent = new BoundedIdSet(5000);
  private readonly compressedPaths = new Set<string>();
  private connection: ConnectionOptions | null = null;
  private health: AdapterHealthPayload = { status: 'disconnected', lastEventAt: null };
  private sourceVersion: string | null = null;
  private boundaryMs = Number.NaN;
  private lastDiscoveryAt = 0;
  private quota: CodexQuotaSnapshot | null = null;
  private outOfBoundaryLines = 0;
  private invalidLines = 0;
  private readFailures = 0;

  constructor(options: PassiveAdapterOptions = {}) {
    this.rootDir = join(options.homeDir ?? homedir(), '.codex', 'sessions');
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
        return { detected: false, sourceVersion: this.sourceVersion, permissionRequired: false, reason: 'Codex session path is not a directory' };
      }
      return { detected: true, sourceVersion: this.sourceVersion, permissionRequired: false };
    } catch {
      return { detected: false, sourceVersion: null, permissionRequired: false, reason: 'Codex session directory not found or not readable' };
    }
  }

  async connect(options: ConnectionOptions): Promise<void> {
    if (this.connection && !this.connection.signal.aborted) throw new Error('Codex adapter is already connected');
    await this.disconnect();
    this.connection = options;
    this.boundaryMs = Date.parse(options.boundary.startedAt);
    this.health = { status: 'connecting', lastEventAt: null };
    await this.discover(true);
    this.lastDiscoveryAt = Date.now();
    const found = this.tailers.size;
    this.health = found > 0 || this.compressedPaths.size > 0
      ? { status: 'healthy', lastEventAt: null }
      : { status: 'degraded', lastEventAt: null, reason: 'No readable Codex session logs found' };
  }

  async disconnect(): Promise<void> {
    this.connection = null;
    this.tailers.clear();
    this.sessions.clear();
    this.toolState.clear();
    this.usageTotals.clear();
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

  async subscribe(onEvent: (event: AdapterEvent) => void): Promise<() => void> {
    const connection = this.connection;
    if (!connection || connection.signal.aborted) throw new Error('Codex adapter is not connected');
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
  async collect(): Promise<readonly AdapterEvent[]> {
    const connection = this.connection;
    if (!connection || connection.signal.aborted) return [];
    const events: AdapterEvent[] = [];

    try {
      if (this.tailers.size === 0) {
        this.pushHealth(events, 'degraded', 'No readable Codex session logs found');
      }
      const now = Date.now();
      if (now - this.lastDiscoveryAt >= this.discoveryIntervalMs) {
        this.lastDiscoveryAt = now;
        await this.discover(false, events);
      }
      for (const [filePath, tailer] of [...this.tailers]) {
        if (connection.signal.aborted) break;
        let result: JsonlPollResult;
        try {
          result = await tailer.poll();
        } catch (error) {
          if (isMissingFile(error)) {
            this.tailers.delete(filePath);
            continue;
          }
          this.noteReadFailure(error, events);
          continue;
        }
        for (const record of result.records) {
          if (connection.signal.aborted) break;
          const line = parseCodexLine(record.value);
          if (!line) {
            this.invalidLines++;
            continue;
          }
          this.handleLine(filePath, line, events);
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
      } catch (error) {
        this.noteReadFailure(error, events);
        continue;
      }
      if (seedAtEnd) await this.captureSeededModel(filePath, tailer.position);
      this.tailers.set(filePath, tailer);
    }
  }

  /**
   * Recovers only the model (metadata) from content before a seeded EOF, so an
   * already-running session does not stay "Unknown". Emits nothing and keeps no
   * content: one bounded read per file, and only when no model is known yet.
   */
  private async captureSeededModel(filePath: string, endOffset: number): Promise<void> {
    try {
      if (this.hasKnownModel(sessionIdFromFilename(basename(filePath)))) return;
      const recovered = await recoverSeededModel(this.guard, filePath, endOffset);
      const model = recovered.model;
      if (!model) return;
      const sourceSessionId = sourceSessionIdFor(filePath, recovered);
      if (this.hasKnownModel(sourceSessionId)) return;
      if (this.seededModels.size >= MAX_SEEDED_MODELS) {
        const oldest = this.seededModels.keys().next().value;
        if (oldest !== undefined) this.seededModels.delete(oldest);
      }
      this.seededModels.set(sourceSessionId, model);
    } catch (error) {
      this.noteReadFailure(error);
    }
  }

  private hasKnownModel(sourceSessionId: string): boolean {
    if (this.seededModels.has(sourceSessionId)) return true;
    const connection = this.connection;
    if (!connection) return false;
    const state = this.sessions.get(`${this.id}:${connection.connectionId}:${sourceSessionId}`);
    return state?.model != null;
  }

  private async discoverFiles(): Promise<string[]> {
    const files: string[] = [];
    const add = (filePath: string): void => {
      if (files.length >= MAX_FILES) return;
      if (!this.guard.isAllowed(filePath)) return;
      if (!files.includes(filePath)) files.push(filePath);
    };

    const years = await this.readDirectories(this.rootDir);
    let dayDirs = 0;
    for (const year of years.sort((left, right) => right.localeCompare(left)).slice(0, 4)) {
      if (!/^\d{4}$/.test(year)) continue;
      const months = await this.readDirectories(join(this.rootDir, year));
      for (const month of months.sort((left, right) => right.localeCompare(left)).slice(0, 12)) {
        if (!/^\d{2}$/.test(month)) continue;
        const days = await this.readDirectories(join(this.rootDir, year, month));
        for (const day of days.sort((left, right) => right.localeCompare(left))) {
          if (dayDirs >= MAX_DAY_DIRS || files.length >= MAX_FILES) break;
          if (!/^\d{2}$/.test(day)) continue;
          dayDirs++;
          const dayDir = join(this.rootDir, year, month, day);
          let entries: Dirent[];
          try {
            entries = await readdir(dayDir, { withFileTypes: true });
          } catch {
            continue;
          }
          for (const entry of entries) {
            if (!entry.isFile() || entry.isSymbolicLink()) continue;
            const name = entry.name.toLowerCase();
            if (name.endsWith('.zst')) {
              if (this.compressedPaths.size < 1000) this.compressedPaths.add(join(dayDir, entry.name));
              continue;
            }
            if (name.startsWith('rollout-') && name.endsWith('.jsonl')) add(join(dayDir, entry.name));
          }
        }
      }
    }
    return files;
  }

  private async readDirectories(directory: string): Promise<string[]> {
    let entries: Dirent[];
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries.filter((entry) => entry.isDirectory() && !entry.isSymbolicLink()).map((entry) => entry.name);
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

    const sourceSessionId = line.sessionId ?? sessionIdFromFilename(basename(filePath));
    const state = this.ensureSession(sourceSessionId, line, timestamp, events);

    if (line.turn) this.handleTurn(state, sourceSessionId, line.turn, timestamp, events);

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
  }

  private ensureSession(sourceSessionId: string, line: CodexLine, timestamp: Timestamp, events: AdapterEvent[]): SessionState {
    const connection = this.connection;
    if (!connection) throw new Error('not connected');
    const runtimeSessionId = `${this.id}:${connection.connectionId}:${sourceSessionId}`;
    const context = this.eventContext(sourceSessionId);
    const seededModel = this.seededModels.get(sourceSessionId) ?? null;
    if (seededModel !== null) this.seededModels.delete(sourceSessionId);

    let state = this.sessions.get(runtimeSessionId);
    if (!state) {
      if (this.sessions.size >= 256) {
        const oldest = this.sessions.keys().next().value;
        if (oldest !== undefined) this.sessions.delete(oldest);
      }
      const projectId = projectIdFor(this.id, line.cwd);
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
      };
      this.sessions.set(runtimeSessionId, state);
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
    if (line.cwd && !state.projectId) {
      const projectId = projectIdFor(this.id, line.cwd);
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
  } {
    return {
      tailers: this.tailers.size,
      sessions: this.sessions.size,
      subagents: this.subagents.size,
      compressedSessions: this.compressedPaths.size,
      outOfBoundaryLines: this.outOfBoundaryLines,
      invalidLines: this.invalidLines,
      readFailures: this.readFailures,
      sourceVersion: this.sourceVersion,
    };
  }
}

export function createCodexAdapter(options: PassiveAdapterOptions = {}): CodexAdapter {
  return new CodexAdapter(options);
}
