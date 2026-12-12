import type { Timestamp } from '@aidash/contracts';
import { isRecord, isoTimestampOrNull, stringOrNull, tokenOrNull } from '../shared/eventSupport.js';

/**
 * Parser for DSH run metadata (`~/.dsh/runs/<job>.jsonl`).
 *
 * Lines are metadata only: `{ v, ts, job, type, model, toolName, toolCallId,
 * turnNumber, hadToolCalls, stopReason, usage, exit, secs }`. Unknown fields
 * are ignored and no prompt, response or tool-output text exists in this
 * source. A line without a type or a usable timestamp is skipped, never
 * guessed.
 */

export const SUPPORTED_DSH_VERSIONS = ['1'] as const;

const MAX_TEXT = 200;

export interface DshUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
}

export interface DshLine {
  /** Envelope version reported by the harness; 1 for the supported schema. */
  version: number | null;
  timestamp: Timestamp;
  job: string | null;
  type: string;
  model: string | null;
  toolName: string | null;
  toolCallId: string | null;
  turnNumber: number | null;
  hadToolCalls: boolean | null;
  stopReason: string | null;
  usage: DshUsage | null;
  exit: number | null;
  secs: number | null;
}

function boundedString(value: unknown): string | null {
  const text = stringOrNull(value);
  return text === null ? null : text.slice(0, MAX_TEXT);
}

function integerOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) ? value : null;
}

/** Accepts ISO strings and numeric epochs (seconds or milliseconds). */
export function dshTimestampOrNull(value: unknown): Timestamp | null {
  if (typeof value === 'string') return isoTimestampOrNull(value);
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const date = new Date(value >= 1e12 ? value : value * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function usageOf(value: unknown): DshUsage | null {
  if (!isRecord(value)) return null;
  const usage: DshUsage = {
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

/** Returns null for lines that are not a usable DSH metadata record. */
export function parseDshLine(value: unknown): DshLine | null {
  if (!isRecord(value)) return null;
  const type = stringOrNull(value['type']);
  const timestamp = dshTimestampOrNull(value['ts']);
  if (!type || !timestamp) return null;
  return {
    version: integerOrNull(value['v']),
    timestamp,
    job: boundedString(value['job']),
    type,
    model: boundedString(value['model']),
    toolName: boundedString(value['toolName']),
    toolCallId: boundedString(value['toolCallId']),
    turnNumber: tokenOrNull(value['turnNumber']),
    hadToolCalls: typeof value['hadToolCalls'] === 'boolean' ? value['hadToolCalls'] : null,
    stopReason: boundedString(value['stopReason']),
    usage: usageOf(value['usage']),
    exit: integerOrNull(value['exit']),
    secs: typeof value['secs'] === 'number' && Number.isFinite(value['secs']) && value['secs'] >= 0
      ? value['secs']
      : null,
  };
}
