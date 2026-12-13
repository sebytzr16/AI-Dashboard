import { isRecord, stringOrNull, tokenOrNull } from '../shared/eventSupport.js';

/**
 * Parser for the Cline task format shared by Cline, Roo Code and Kilo Code.
 *
 * Only `ui_messages.json` (an array of { ts, type, say|ask, text, partial })
 * and `task_metadata.json` (model ids only) are read. `api_req_started` rows
 * carry a JSON string in `text`; only the token counters and the reported cost
 * are kept, while the embedded `request` (prompt content) is ignored before it
 * can reach any event. Unknown shapes are skipped, never guessed.
 */

export const SUPPORTED_CLINE_VERSIONS = ['1'] as const;

export const UI_MESSAGES_FILE = 'ui_messages.json';
export const TASK_METADATA_FILE = 'task_metadata.json';

const MAX_MESSAGES = 20_000;
const MAX_MESSAGE_TEXT = 16_384;
const MAX_REQUEST_INFO_CHARS = 4_000_000;
const MAX_MODEL_ID = 200;
const MAX_VERSION = 64;
const MAX_MODEL_USAGE_ROWS = 64;
/** Largest millisecond epoch a JS Date can represent. */
const MAX_EPOCH_MS = 8_640_000_000_000_000;

export interface ClineUsageInfo {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  /** Cost in USD as computed by the extension itself; always an estimate. */
  cost: number | null;
}

export interface ClineTaskMessage {
  /** Millisecond epoch from the source row. */
  ts: number;
  type: 'say' | 'ask' | null;
  say: string | null;
  ask: string | null;
  partial: boolean;
  text: string | null;
  /** Present only on `say: api_req_started` rows with parsable counters. */
  usage: ClineUsageInfo | null;
}

export interface ClineTaskMetadata {
  /** Model id reported by the extension; never a provider secret or key. */
  model: string | null;
  /** Extension version when the file reports one; otherwise unknown. */
  version: string | null;
}

function epochMsOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= MAX_EPOCH_MS
    ? Math.trunc(value)
    : null;
}

function costOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** A version is bounded printable text; anything else stays unknown rather than truncated. */
function versionOrNull(value: unknown): string | null {
  const text = stringOrNull(value);
  if (text === null) return null;
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_VERSION) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

/**
 * Parses the JSON string stored on an `api_req_started` row. The `request`
 * field holds the full prompt and is deliberately never read.
 */
function parseRequestInfo(text: string | null): ClineUsageInfo | null {
  if (text === null || text.length === 0 || text.length > MAX_REQUEST_INFO_CHARS) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const usage: ClineUsageInfo = {
    inputTokens: tokenOrNull(parsed['tokensIn']),
    outputTokens: tokenOrNull(parsed['tokensOut']),
    cacheReadTokens: tokenOrNull(parsed['cacheReads']),
    cacheWriteTokens: tokenOrNull(parsed['cacheWrites']),
    cost: costOrNull(parsed['cost']),
  };
  if (
    usage.inputTokens === null && usage.outputTokens === null
    && usage.cacheReadTokens === null && usage.cacheWriteTokens === null && usage.cost === null
  ) return null;
  return usage;
}

/** Returns null when the file is not the expected message array. */
export function parseClineUiMessages(value: unknown): ClineTaskMessage[] | null {
  if (!Array.isArray(value)) return null;
  const messages: ClineTaskMessage[] = [];
  for (const item of value) {
    if (messages.length >= MAX_MESSAGES) break;
    if (!isRecord(item)) continue;
    const ts = epochMsOrNull(item['ts']);
    if (ts === null) continue;
    const type = stringOrNull(item['type']);
    if (type !== 'say' && type !== 'ask') continue;
    const say = type === 'say' ? stringOrNull(item['say']) : null;
    const ask = type === 'ask' ? stringOrNull(item['ask']) : null;
    const rawText = typeof item['text'] === 'string' ? item['text'] : null;
    const text = say === 'api_req_started' || rawText === null ? null : rawText.slice(0, MAX_MESSAGE_TEXT);
    const partial = item['partial'] === true;
    // Parse the counters from the untruncated row text; `request` is ignored there.
    const usage = say === 'api_req_started' && !partial ? parseRequestInfo(rawText) : null;
    messages.push({ ts, type, say, ask, partial, text, usage });
  }
  return messages;
}

/**
 * Reads only model ids from `task_metadata.json`. File lists, environment
 * history and provider secrets are ignored even when the file contains them.
 */
export function parseClineTaskMetadata(value: unknown): ClineTaskMetadata {
  if (!isRecord(value)) return { model: null, version: null };
  let model = stringOrNull(value['modelId']) ?? stringOrNull(value['model_id']) ?? stringOrNull(value['model']);
  const usage = Array.isArray(value['model_usage']) ? value['model_usage'] : [];
  let scanned = 0;
  for (let index = usage.length - 1; index >= 0 && scanned < MAX_MODEL_USAGE_ROWS; index--, scanned++) {
    const entry = usage[index];
    if (!isRecord(entry)) continue;
    const id = stringOrNull(entry['model_id']) ?? stringOrNull(entry['modelId']);
    if (id !== null) {
      model = id;
      break;
    }
  }
  return {
    model: model === null ? null : model.slice(0, MAX_MODEL_ID),
    version: versionOrNull(value['extensionVersion'])
      ?? versionOrNull(value['extension_version'])
      ?? versionOrNull(value['version']),
  };
}
