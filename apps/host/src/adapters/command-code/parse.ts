import { isRecord, stringOrNull, tokenOrNull } from '../shared/eventSupport.js';

/**
 * Parser for Command Code delegate event streams (`<dshRoot>/cc-runs/*.jsonl`).
 *
 * Lines are one of two envelopes:
 *   `{ "type": "event", "event": { type, ...metadata } }`
 *   `{ "type": "result", "usage": { ... } }`
 *
 * Only metadata is extracted. Prompt, response, thinking, delta, tool input and
 * tool output text never enter the returned record, even when present on the
 * line. A line without a recognised envelope or event type is dropped.
 */

const MAX_TEXT = 200;
const HANDLED_EVENT_TYPES: ReadonlySet<string> = new Set([
  'run_start', 'turn_start', 'model_request_start', 'model_request_end',
  'tool_queued', 'tool_running', 'tool_completed', 'turn_end',
]);

export interface CommandCodeUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
}

interface CommandCodeEventLine {
  kind: 'event';
  type: string;
  sessionId: string | null;
  turnNumber: number | null;
  model: string | null;
  stopReason: string | null;
  toolCallId: string | null;
  toolName: string | null;
  hadToolCalls: boolean | null;
  usage: CommandCodeUsage | null;
}

interface CommandCodeResultLine {
  kind: 'result';
  usage: CommandCodeUsage | null;
}

export type CommandCodeLine = CommandCodeEventLine | CommandCodeResultLine;

function boundedString(value: unknown): string | null {
  const text = stringOrNull(value);
  return text === null ? null : text.slice(0, MAX_TEXT);
}

function usageOf(value: unknown): CommandCodeUsage | null {
  if (!isRecord(value)) return null;
  const usage: CommandCodeUsage = {
    inputTokens: tokenOrNull(value['inputTokens']),
    outputTokens: tokenOrNull(value['outputTokens']),
    cacheReadTokens: tokenOrNull(value['cacheReadTokens']),
    cacheWriteTokens: tokenOrNull(value['cacheWriteTokens']),
  };
  if (
    usage.inputTokens === null && usage.outputTokens === null
    && usage.cacheReadTokens === null && usage.cacheWriteTokens === null
  ) return null;
  return usage;
}

/**
 * True for a well-formed Command Code envelope (`event` with a string `type`, or
 * `result`), whether or not the event type is handled. Lets the caller tell an
 * ignored-but-valid line from a genuinely malformed one.
 */
export function isCommandCodeEnvelope(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const outerType = stringOrNull(value['type']);
  if (outerType === 'result') return true;
  if (outerType !== 'event') return false;
  const event = value['event'];
  return isRecord(event) && stringOrNull(event['type']) !== null;
}

/** Returns null for lines that carry no usable Command Code metadata. */
export function parseCommandCodeLine(value: unknown): CommandCodeLine | null {
  if (!isRecord(value)) return null;
  const outerType = stringOrNull(value['type']);
  if (outerType === 'result') {
    return { kind: 'result', usage: usageOf(value['usage']) };
  }
  if (outerType !== 'event') return null;
  const event = value['event'];
  if (!isRecord(event)) return null;
  const type = stringOrNull(event['type']);
  if (!type || !HANDLED_EVENT_TYPES.has(type)) return null;
  return {
    kind: 'event',
    type,
    sessionId: boundedString(event['sessionId']),
    turnNumber: tokenOrNull(event['turnNumber']),
    model: boundedString(event['model']),
    stopReason: boundedString(event['stopReason']),
    toolCallId: boundedString(event['toolCallId']),
    toolName: boundedString(event['toolName']),
    hadToolCalls: typeof event['hadToolCalls'] === 'boolean' ? event['hadToolCalls'] : null,
    usage: usageOf(event['usage']),
  };
}
