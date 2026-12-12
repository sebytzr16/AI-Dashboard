import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { SCHEMA_VERSION } from '@aidash/contracts';
import type {
  AdapterEvent, ConversationMessage, ConversationPage, EventPayloads, EventSource, EventType, Id, Provenance,
  Quality, Scope, Severity, Timestamp,
} from '@aidash/contracts';

/** Bounded insertion-ordered identity set used to make adapter output idempotent across reseeds. */
export class BoundedIdSet {
  private readonly ids = new Set<string>();

  constructor(private readonly capacity = 20_000) {
    if (capacity <= 0) throw new Error('BoundedIdSet capacity must be positive');
  }

  /** Returns true when the id was not present and is now recorded. */
  add(id: string): boolean {
    if (this.ids.has(id)) return false;
    this.ids.add(id);
    if (this.ids.size > this.capacity) {
      const oldest = this.ids.values().next().value;
      if (oldest !== undefined) this.ids.delete(oldest);
    }
    return true;
  }

  has(id: string): boolean {
    return this.ids.has(id);
  }

  deletePrefix(prefix: string): void {
    for (const id of this.ids) {
      if (id.startsWith(prefix)) this.ids.delete(id);
    }
  }

  clear(): void {
    this.ids.clear();
  }
}

export const REPORTED_PROVENANCE: Provenance = { quality: 'exact', method: 'reported' };
export const DERIVED_PROVENANCE: Provenance = { quality: 'derived', method: 'derived' };

export interface EventContext {
  integrationId: string;
  connectionId: string;
  workSessionId: string;
  sourceVersion: string | null;
  method: EventSource['method'];
  sourceSessionId: string | null;
}

export interface EventDetails {
  eventId: string;
  sourceTimestamp?: Timestamp | undefined;
  projectId?: Id | undefined;
  projectName?: string | undefined;
  runtimeSessionId?: Id | undefined;
  agentId?: Id | undefined;
  taskId?: Id | undefined;
  parentAgentId?: Id | undefined;
  severity?: Severity | undefined;
  quality?: Quality | undefined;
  correlationId?: Id | undefined;
}

/**
 * Builds a metadata-only adapter event envelope. Adapters never put prompt,
 * response or tool-output text into a payload, so every event is flagged
 * containsSensitiveContent=false and can enter the normalized stream.
 */
export function makeEvent<K extends EventType>(
  context: EventContext,
  type: K,
  payload: EventPayloads[K],
  details: EventDetails,
): AdapterEvent {
  const event: Record<string, unknown> = {
    eventId: details.eventId,
    schemaVersion: SCHEMA_VERSION,
    source: {
      integrationId: context.integrationId,
      sourceVersion: context.sourceVersion,
      connectionId: context.connectionId,
      sourceSessionId: context.sourceSessionId,
      method: context.method,
    },
    workSessionId: context.workSessionId,
    type,
    payload,
    severity: details.severity ?? 'info',
    quality: details.quality ?? 'exact',
    containsSensitiveContent: false,
  };
  if (details.sourceTimestamp !== undefined) event['sourceTimestamp'] = details.sourceTimestamp;
  const scope: Partial<Scope> = {};
  if (details.projectId !== undefined) scope.projectId = details.projectId;
  if (details.projectName !== undefined) event['projectName'] = details.projectName;
  if (details.runtimeSessionId !== undefined) scope.runtimeSessionId = details.runtimeSessionId;
  if (details.agentId !== undefined) scope.agentId = details.agentId;
  if (details.taskId !== undefined) scope.taskId = details.taskId;
  if (details.parentAgentId !== undefined) scope.parentAgentId = details.parentAgentId;
  Object.assign(event, scope);
  if (details.correlationId !== undefined) event['correlationId'] = details.correlationId;
  return event as unknown as AdapterEvent;
}

/**
 * Stable, non-reversible project identity derived from the source working directory
 * only, so every adapter observing the same folder shares one project.
 */
export function projectIdFor(cwd: string | null): Id | undefined {
  if (!cwd) return undefined;
  let normalized = resolve(cwd).replace(/\\/g, '/').replace(/\/+$/, '');
  if (process.platform === 'win32') normalized = normalized.toLowerCase();
  const digest = createHash('sha256').update(normalized).digest('hex').slice(0, 16);
  return `project:${digest}`;
}

/** Display-only project label: the working directory's final segment, never the full path. */
export function projectNameFor(cwd: string | null): string | undefined {
  if (!cwd) return undefined;
  const normalized = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  const name = normalized.slice(normalized.lastIndexOf('/') + 1);
  return name.length > 0 ? name : undefined;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Stable in-memory identity for a captured content fragment. Used only to keep
 * a reseed from appending the same text twice; the digest never leaves RAM.
 */
export function contentFingerprint(agentId: Id, kind: 'prompt' | 'response', messageId: Id, text: string): string {
  const digest = createHash('sha1').update(text).digest('hex').slice(0, 16);
  return `${agentId}:${kind}:${messageId}:${text.length}:${digest}`;
}

export function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Counts are non-negative integers or explicitly unavailable (null). */
export function tokenOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
}

export function isoTimestampOrNull(value: unknown): Timestamp | null {
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

export function epochSecondsToIso(value: unknown): Timestamp | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? new Date(value * 1000).toISOString()
    : null;
}

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
}

export function addUsage(
  totals: UsageTotals,
  usage: { inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null; cacheWriteTokens: number | null; reasoningTokens: number | null },
): void {
  totals.inputTokens += usage.inputTokens ?? 0;
  totals.outputTokens += usage.outputTokens ?? 0;
  totals.cacheReadTokens += usage.cacheReadTokens ?? 0;
  totals.cacheWriteTokens += usage.cacheWriteTokens ?? 0;
  totals.reasoningTokens += usage.reasoningTokens ?? 0;
}

/** Bounded, session-scoped conversation buffer served only through getMessageHistory. */
export class BoundedContentBuffer {
  private readonly messages: ConversationMessage[] = [];
  private byteCount = 0;

  constructor(
    readonly maxMessages = 200,
    readonly maxBytes = 1_048_576,
    readonly maxMessageBytes = 16_384,
  ) {}

  get size(): number {
    return this.messages.length;
  }

  append(message: ConversationMessage): void {
    const bounded = this.boundMessage(message);
    this.messages.push(bounded);
    this.byteCount += bounded.text === null ? 0 : Buffer.byteLength(bounded.text);
    this.trim();
  }

  private boundMessage(message: ConversationMessage): ConversationMessage {
    const text = message.text === null ? null : message.text.slice(0, this.maxMessageBytes);
    const truncated = text !== null && message.text !== null && text.length !== message.text.length;
    return truncated && message.state === 'complete'
      ? { ...message, text, state: 'partial' }
      : { ...message, text };
  }

  /** Updates a retained snapshot in place so its id and position stay valid for paging. */
  appendOrReplace(message: ConversationMessage, appendMissing: boolean): void {
    const index = this.messages.findIndex((candidate) => candidate.id === message.id && candidate.kind === message.kind);
    const existing = this.messages[index];
    if (!existing) {
      if (appendMissing) this.append(message);
      return;
    }
    const bounded = this.boundMessage({ ...message, observedAt: existing.observedAt });
    if (existing.text === bounded.text && existing.state === bounded.state && existing.model === bounded.model) return;
    this.messages[index] = bounded;
    this.byteCount += (bounded.text === null ? 0 : Buffer.byteLength(bounded.text))
      - (existing.text === null ? 0 : Buffer.byteLength(existing.text));
    this.trim();
  }

  /** Appends text to an existing message with the same id/kind (streamed fragments). */
  appendOrExtend(message: ConversationMessage): void {
    const existing = this.messages.find((candidate) => candidate.id === message.id && candidate.kind === message.kind);
    if (!existing || message.text === null) {
      this.append(message);
      return;
    }
    const combined = existing.text ? `${existing.text}\n${message.text}` : message.text;
    const text = combined.slice(0, this.maxMessageBytes);
    this.byteCount += Buffer.byteLength(text) - (existing.text === null ? 0 : Buffer.byteLength(existing.text));
    existing.text = text;
    existing.state = message.state;
    if (message.model !== undefined) existing.model = message.model;
    this.trim();
  }

  page(cursor: string | null, limit: number): ConversationPage {
    const boundedLimit = Math.min(Math.max(1, Math.trunc(limit)), 100);
    let start = 0;
    if (cursor) {
      const index = this.messages.findIndex((message) => message.id === cursor);
      start = index >= 0 ? index + 1 : 0;
    }
    const messages = this.messages.slice(start, start + boundedLimit);
    const last = messages.at(-1);
    return {
      messages,
      nextCursor: messages.length === boundedLimit && last ? last.id : null,
      availability: 'available',
    };
  }

  purge(): void {
    this.messages.length = 0;
    this.byteCount = 0;
  }

  private trim(): void {
    while (this.messages.length > this.maxMessages || this.byteCount > this.maxBytes) {
      const removed = this.messages.shift();
      if (!removed) break;
      this.byteCount -= removed.text === null ? 0 : Buffer.byteLength(removed.text);
    }
    if (this.byteCount < 0) this.byteCount = 0;
  }
}
