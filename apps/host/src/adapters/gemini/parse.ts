import type { Timestamp } from '@aidash/contracts';
import { isRecord, isoTimestampOrNull, stringOrNull, tokenOrNull } from '../shared/eventSupport.js';

/**
 * Parser for Gemini CLI / Qwen Code chat transcripts.
 *
 * Observed formats (key names/types only; this parser never copies content
 * anywhere except the returned value, which the adapter keeps in RAM):
 *  a) Legacy whole-file JSON: { sessionId, projectHash, startTime, lastUpdated,
 *     messages: [...] }.
 *  b) JSONL: a metadata line, `$set` replacement lines carrying `messages`, and
 *     plain message lines.
 *
 * Message shapes: { id, timestamp, type: user|gemini|info|error|warning,
 * content, model?, tokens?: { input, output, cached, thoughts, tool, total },
 * toolCalls?: [{ id, name, status, timestamp }], thoughts? }.
 * Unknown shapes are skipped, never guessed.
 */

export const SUPPORTED_GEMINI_VERSIONS = ['1'] as const;

const MAX_TEXT = 16_384;
/** Mirrors the adapter's per-session message cap so a huge array cannot allocate unbounded. */
const MAX_MESSAGES = 10_000;
const MAX_TOOL_CALLS = 64;
const MAX_TOOL_NAME = 128;
const MAX_THOUGHTS_ITEMS = 64;
const MESSAGE_TYPES = new Set(['user', 'gemini', 'info', 'error', 'warning']);

export interface GeminiUsageSummary {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  /** Source-reported per-message total; never derived by the adapter. */
  totalTokens: number | null;
}

export interface GeminiToolCall {
  id: string | null;
  name: string;
  status: string | null;
  timestamp: Timestamp | null;
}

export interface GeminiMessage {
  id: string | null;
  timestamp: Timestamp | null;
  type: string;
  content: string | null;
  model: string | null;
  tokens: GeminiUsageSummary | null;
  toolCalls: readonly GeminiToolCall[];
  thoughts: string | null;
}

export interface GeminiSessionMeta {
  sessionId: string | null;
  projectHash: string | null;
  startTime: Timestamp | null;
  lastUpdated: Timestamp | null;
  kind: string | null;
  parentSessionId: string | null;
  messages: readonly GeminiMessage[] | null;
}

export type GeminiJsonlRecord =
  | { kind: 'metadata'; meta: GeminiSessionMeta }
  | { kind: 'replace'; messages: readonly GeminiMessage[]; lastUpdated: Timestamp | null }
  | { kind: 'message'; message: GeminiMessage };

function textValue(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.length === 0) return null;
  return value.length > MAX_TEXT ? value.slice(0, MAX_TEXT) : value;
}

/** Content is normally a string; array-of-text snapshots are also accepted. */
function parseContent(value: unknown): string | null {
  if (typeof value === 'string') return textValue(value);
  if (!Array.isArray(value)) return null;
  const parts: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') {
      if (item.length > 0) parts.push(item);
      continue;
    }
    if (!isRecord(item)) continue;
    const itemType = stringOrNull(item['type']);
    if (itemType && itemType !== 'text') continue;
    const text = stringOrNull(item['text']) ?? stringOrNull(item['content']);
    if (text) parts.push(text);
  }
  const joined = parts.join('\n');
  return joined.length === 0 ? null : joined.slice(0, MAX_TEXT);
}

function parseThoughts(value: unknown): string | null {
  if (typeof value === 'string') return textValue(value);
  if (!Array.isArray(value)) return null;
  const parts: string[] = [];
  for (const item of value) {
    if (parts.length >= MAX_THOUGHTS_ITEMS) break;
    if (typeof item === 'string') {
      if (item.length > 0) parts.push(item);
      continue;
    }
    if (!isRecord(item)) continue;
    const subject = stringOrNull(item['subject']);
    const description = stringOrNull(item['description']) ?? stringOrNull(item['text']);
    if (subject && description) parts.push(`${subject}\n${description}`);
    else if (description) parts.push(description);
    else if (subject) parts.push(subject);
  }
  const joined = parts.join('\n');
  return joined.length === 0 ? null : joined.slice(0, MAX_TEXT);
}

function parseTokens(value: unknown): GeminiUsageSummary | null {
  if (!isRecord(value)) return null;
  const tokens: GeminiUsageSummary = {
    inputTokens: tokenOrNull(value['input']),
    outputTokens: tokenOrNull(value['output']),
    cacheReadTokens: tokenOrNull(value['cached']),
    cacheWriteTokens: tokenOrNull(value['cacheWrite']),
    reasoningTokens: tokenOrNull(value['thoughts']),
    totalTokens: tokenOrNull(value['total']),
  };
  if (
    tokens.inputTokens === null && tokens.outputTokens === null && tokens.cacheReadTokens === null
    && tokens.cacheWriteTokens === null && tokens.reasoningTokens === null && tokens.totalTokens === null
  ) return null;
  return tokens;
}

function parseToolCalls(value: unknown): GeminiToolCall[] {
  if (!Array.isArray(value)) return [];
  const calls: GeminiToolCall[] = [];
  for (const item of value) {
    if (calls.length >= MAX_TOOL_CALLS) break;
    if (!isRecord(item)) continue;
    const name = stringOrNull(item['name']);
    if (!name) continue;
    calls.push({
      id: stringOrNull(item['id']),
      name: name.length > MAX_TOOL_NAME ? name.slice(0, MAX_TOOL_NAME) : name,
      status: stringOrNull(item['status']),
      timestamp: isoTimestampOrNull(item['timestamp']),
    });
  }
  return calls;
}

export function parseGeminiMessage(value: unknown): GeminiMessage | null {
  if (!isRecord(value)) return null;
  const type = stringOrNull(value['type']);
  if (!type || !MESSAGE_TYPES.has(type)) return null;
  return {
    id: stringOrNull(value['id']),
    timestamp: isoTimestampOrNull(value['timestamp']),
    type,
    content: parseContent(value['content']),
    model: stringOrNull(value['model']),
    tokens: parseTokens(value['tokens']),
    toolCalls: parseToolCalls(value['toolCalls']),
    thoughts: parseThoughts(value['thoughts']),
  };
}

function parseMessages(value: unknown): GeminiMessage[] | null {
  if (!Array.isArray(value)) return null;
  const messages: GeminiMessage[] = [];
  for (const item of value) {
    if (messages.length >= MAX_MESSAGES) break;
    const message = parseGeminiMessage(item);
    if (message) messages.push(message);
  }
  return messages;
}

function parseSessionMeta(value: Record<string, unknown>, messages: readonly GeminiMessage[] | null): GeminiSessionMeta {
  return {
    sessionId: stringOrNull(value['sessionId']),
    projectHash: stringOrNull(value['projectHash']),
    startTime: isoTimestampOrNull(value['startTime']),
    lastUpdated: isoTimestampOrNull(value['lastUpdated']),
    kind: stringOrNull(value['kind']),
    parentSessionId: stringOrNull(value['parentSessionId']) ?? stringOrNull(value['parentId']),
    messages,
  };
}

/** Returns null when the value is not a Gemini/Qwen session object or line. */
export function parseGeminiSessionFile(value: unknown): GeminiSessionMeta | null {
  if (!isRecord(value)) return null;
  const messages = parseMessages(value['messages']);
  if (
    messages === null
    && stringOrNull(value['sessionId']) === null
    && stringOrNull(value['projectHash']) === null
    && isoTimestampOrNull(value['startTime']) === null
    && isoTimestampOrNull(value['lastUpdated']) === null
  ) return null;
  return parseSessionMeta(value, messages);
}

/** JSONL line: metadata, a `$set` replacement, or a single message. */
export function parseGeminiJsonlRecord(value: unknown): GeminiJsonlRecord | null {
  if (!isRecord(value)) return null;

  const set = isRecord(value['$set']) ? value['$set'] : null;
  if (set && Array.isArray(set['messages'])) {
    const raw = set['messages'];
    const messages = parseMessages(raw);
    if (messages === null) return null;
    // An all-invalid replacement would wipe previously parsed messages; skip it instead.
    if (raw.length > 0 && messages.length === 0) return null;
    return { kind: 'replace', messages, lastUpdated: isoTimestampOrNull(set['lastUpdated']) };
  }

  const type = stringOrNull(value['type']);
  if (type && MESSAGE_TYPES.has(type)) {
    const message = parseGeminiMessage(value);
    return message ? { kind: 'message', message } : null;
  }
  if (type) return null;

  const meta = parseGeminiSessionFile(value);
  return meta ? { kind: 'metadata', meta } : null;
}

/** `<projectHash>/chats/session-<id>.json[l]` -> `<id>`; falls back to the basename. */
export function sessionIdFromFilename(filePath: string): string {
  const segments = filePath.split(/[\\/]+/).filter((segment) => segment.length > 0);
  const base = (segments.at(-1) ?? 'session').replace(/\.jsonl?$/i, '');
  return base.startsWith('session-') ? base.slice('session-'.length) : base;
}
