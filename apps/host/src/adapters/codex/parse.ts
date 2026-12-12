import { epochSecondsToIso, isRecord, isoTimestampOrNull, stringOrNull, tokenOrNull } from '../shared/eventSupport.js';

/**
 * Parser for Codex CLI rollout transcripts (JSONL under ~/.codex/sessions).
 *
 * Field mapping was verified read-only on this machine on 2026-11-28 against
 * key names/types only; no transcript content was copied into the repository.
 * Observed shape: { timestamp, ordinal, type, payload } where type is
 * session_meta / turn_context / response_item / event_msg / token_usage_record.
 * token_count carries info.{total_token_usage,last_token_usage} plus source
 * reported rate_limits. Unknown shapes are skipped, never guessed.
 *
 * Compressed `.zst` rollouts are not decoded here; the adapter reports that as
 * an explicit capability note rather than silently missing sessions.
 */

export const SUPPORTED_CODEX_VERSIONS = ['0.170'] as const;
const MAX_TEXT = 16_384;
export const MAX_PLAN_ITEMS = 50;

export type CodexPlanStatus = 'pending' | 'in_progress' | 'completed';

export interface CodexPlanItem {
  label: string;
  status: CodexPlanStatus;
}

/** update_plan is a complete snapshot per call; no merge or step ids exist. */
export interface CodexPlanUpdate {
  items: readonly CodexPlanItem[];
  truncated: boolean;
}

export interface CodexUsageSummary {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
}

export interface CodexRateLimitWindow {
  usedPercent: number;
  windowMinutes: number | null;
  resetsAt: string | null;
}

export interface CodexRateLimits {
  planType: string | null;
  primary: CodexRateLimitWindow | null;
  secondary: CodexRateLimitWindow | null;
  creditsBalance: string | null;
}

export interface CodexToolCall {
  callId: string;
  name: string;
  id: string | null;
}

export interface CodexToolOutput {
  callId: string;
  failed: boolean;
  /** Agent id recovered from a tiny JSON output of a spawn tool; never the output text. */
  agentId: string | null;
}

export type CodexAgentToolKind = 'spawn' | 'wait' | 'close';

/** Multi-agent tool call reported through a normal response_item tool call. */
export interface CodexAgentTool {
  kind: CodexAgentToolKind;
  callId: string;
  name: string;
  /** Agent ids the source names in the tool arguments; empty when it names none. */
  targetAgentIds: readonly string[];
}

const AGENT_TOOL_KINDS: Readonly<Record<string, CodexAgentToolKind>> = {
  spawn_agent: 'spawn',
  wait: 'wait',
  wait_agent: 'wait',
  close_agent: 'close',
};

export function agentToolKind(name: string): CodexAgentToolKind | null {
  return AGENT_TOOL_KINDS[name] ?? null;
}

export type CodexTurnKind = 'started' | 'completed' | 'aborted';

/** Turn lifecycle from event_msg: identity and timestamp only, never text. */
export interface CodexTurnEvent {
  kind: CodexTurnKind;
  turnId: string | null;
}

export interface CodexLine {
  timestamp: string | null;
  ordinal: number | null;
  type: string;
  payloadType: string | null;
  sessionId: string | null;
  cwd: string | null;
  model: string | null;
  cliVersion: string | null;
  role: string | null;
  text: string | null;
  itemId: string | null;
  turnId: string | null;
  responseId: string | null;
  tool: CodexToolCall | null;
  toolOutput: CodexToolOutput | null;
  /** Native multi-agent lifecycle signaled by spawn_agent/wait/close_agent. */
  agentTool: CodexAgentTool | null;
  /** Turn lifecycle reported by event_msg task_started/task_complete/abort. */
  turn: CodexTurnEvent | null;
  /** Structured plan snapshot from the update_plan tool or a plan_update event. */
  plan: CodexPlanUpdate | null;
  /** Per-response usage reported by token_count.info.last_token_usage. */
  lastUsage: CodexUsageSummary | null;
  /** Session-cumulative usage reported by token_count.info.total_token_usage. */
  totalUsage: CodexUsageSummary | null;
  contextWindow: number | null;
  rateLimits: CodexRateLimits | null;
}

function usageSummary(value: unknown): CodexUsageSummary | null {
  if (!isRecord(value)) return null;
  const inputTokens = tokenOrNull(value['input_tokens']);
  const cacheReadTokens = tokenOrNull(value['cached_input_tokens']);
  const summary: CodexUsageSummary = {
    // OpenAI semantics: input_tokens INCLUDES cached_input_tokens, so report fresh input only.
    inputTokens: inputTokens !== null && cacheReadTokens !== null
      ? Math.max(0, inputTokens - cacheReadTokens) : inputTokens,
    outputTokens: tokenOrNull(value['output_tokens']),
    cacheReadTokens,
    cacheWriteTokens: tokenOrNull(value['cache_write_input_tokens']),
    reasoningTokens: tokenOrNull(value['reasoning_output_tokens']),
  };
  if (
    summary.inputTokens === null && summary.outputTokens === null && summary.cacheReadTokens === null
    && summary.cacheWriteTokens === null && summary.reasoningTokens === null
  ) return null;
  return summary;
}

function rateLimitWindow(value: unknown): CodexRateLimitWindow | null {
  if (!isRecord(value)) return null;
  const used = value['used_percent'];
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) return null;
  return {
    usedPercent: used,
    windowMinutes: tokenOrNull(value['window_minutes']),
    resetsAt: epochSecondsToIso(value['resets_at']),
  };
}

function rateLimits(value: unknown): CodexRateLimits | null {
  if (!isRecord(value)) return null;
  const credits = isRecord(value['credits']) ? value['credits'] : null;
  return {
    planType: stringOrNull(value['plan_type']),
    primary: rateLimitWindow(value['primary']),
    secondary: rateLimitWindow(value['secondary']),
    creditsBalance: credits ? stringOrNull(credits['balance']) : null,
  };
}

function textFromContent(value: unknown): string | null {
  if (typeof value === 'string') return value.slice(0, MAX_TEXT);
  if (!Array.isArray(value)) return null;
  const parts: string[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    if (typeof item['text'] === 'string') parts.push(item['text']);
  }
  const text = parts.join('\n');
  return text.length === 0 ? null : text.slice(0, MAX_TEXT);
}

function planText(value: unknown): string | null {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200).trimEnd()
      .replace(/[\uD800-\uDFFF]/gu, '�') || null : null;
}

function planStatus(value: unknown): CodexPlanStatus | null {
  if (value === 'completed') return 'completed';
  if (value === 'in_progress' || value === 'inProgress') return 'in_progress';
  if (value === 'pending') return 'pending';
  return null;
}

/** Parses the update_plan request ({ explanation?, plan: [{ step, status }] }) or a plan_update payload. */
function parsePlanUpdate(value: unknown): CodexPlanUpdate | null {
  let record: unknown = value;
  if (typeof value === 'string') {
    try {
      record = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!isRecord(record)) return null;
  const list = Array.isArray(record['plan']) ? record['plan'] : Array.isArray(record['items']) ? record['items'] : null;
  if (!list) return null;
  const items = list.slice(0, MAX_PLAN_ITEMS).map((entry): CodexPlanItem | null => {
    if (!isRecord(entry)) return null;
    const label = planText(entry['step']) ?? planText(entry['content']) ?? planText(entry['title']);
    const status = planStatus(entry['status']);
    if (!label || !status) return null;
    return { label, status };
  }).filter((item): item is CodexPlanItem => item !== null);
  return { items, truncated: list.length > MAX_PLAN_ITEMS };
}

const MAX_TOOL_ARGUMENT_TEXT = 4096;

/** Tool arguments are inspected only for agent ids; prompt text is never returned. */
function argumentRecord(value: unknown): Record<string, unknown> | null {
  if (isRecord(value)) return value;
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_TOOL_ARGUMENT_TEXT) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function agentIdsFromArguments(args: Record<string, unknown> | null): string[] {
  if (!args) return [];
  const ids = new Set<string>();
  for (const key of ['agent_id', 'agentId', 'id']) {
    const id = stringOrNull(args[key]);
    if (id) ids.add(id);
  }
  for (const key of ['agent_ids', 'agentIds', 'ids']) {
    const list = args[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const id = stringOrNull(item);
      if (id) ids.add(id);
    }
  }
  return [...ids];
}

/** Reads only an agent id from a small JSON tool output; the text is discarded. */
function agentIdFromOutput(value: unknown): string | null {
  let parsed: unknown = value;
  if (typeof value === 'string') {
    if (value.length === 0 || value.length > MAX_TOOL_ARGUMENT_TEXT) return null;
    try {
      parsed = JSON.parse(value) as unknown;
    } catch {
      return null;
    }
  }
  if (!isRecord(parsed)) return null;
  return stringOrNull(parsed['agent_id']) ?? stringOrNull(parsed['agentId']) ?? stringOrNull(parsed['id']);
}

/** Returns null for lines whose shape is not a Codex rollout entry. */
export function parseCodexLine(value: unknown): CodexLine | null {
  if (!isRecord(value)) return null;
  const type = stringOrNull(value['type']);
  if (!type) return null;
  const payload = isRecord(value['payload']) ? value['payload'] : null;
  const payloadType = payload ? stringOrNull(payload['type']) : null;

  const line: CodexLine = {
    timestamp: isoTimestampOrNull(value['timestamp']),
    ordinal: tokenOrNull(value['ordinal']),
    type,
    payloadType,
    sessionId: null,
    cwd: null,
    model: null,
    cliVersion: null,
    role: null,
    text: null,
    itemId: null,
    turnId: null,
    responseId: null,
    tool: null,
    toolOutput: null,
    agentTool: null,
    turn: null,
    plan: null,
    lastUsage: null,
    totalUsage: null,
    contextWindow: null,
    rateLimits: null,
  };
  if (!payload) return line;

  if (type === 'session_meta') {
    line.sessionId = stringOrNull(payload['session_id']) ?? stringOrNull(payload['id']);
    line.cwd = stringOrNull(payload['cwd']);
    line.cliVersion = stringOrNull(payload['cli_version']);
    line.model = stringOrNull(payload['model']);
    return line;
  }

  if (type === 'turn_context') {
    line.model = stringOrNull(payload['model']);
    line.cwd = stringOrNull(payload['cwd']);
    line.turnId = stringOrNull(payload['turn_id']);
    return line;
  }

  if (type === 'token_count' || payloadType === 'token_count') {
    const info = isRecord(payload['info']) ? payload['info'] : null;
    if (info) {
      line.lastUsage = usageSummary(info['last_token_usage']);
      line.totalUsage = usageSummary(info['total_token_usage']);
      line.contextWindow = tokenOrNull(info['model_context_window']);
    }
    line.rateLimits = rateLimits(payload['rate_limits']);
    return line;
  }

  if (type === 'event_msg' && payloadType) {
    // Turn lifecycle only: turn_id plus the record timestamp. Free-text fields
    // such as last_agent_message are deliberately never read or copied.
    if (payloadType === 'plan_update' || payloadType === 'plan_updated' || payloadType === 'turn/plan/updated') {
      line.plan = parsePlanUpdate(payload);
      return line;
    }
    const turnId = stringOrNull(payload['turn_id']);
    if (payloadType === 'task_started') line.turn = { kind: 'started', turnId };
    else if (payloadType === 'task_complete' || payloadType === 'task_completed') line.turn = { kind: 'completed', turnId };
    else if (/abort|interrupt/i.test(payloadType)) line.turn = { kind: 'aborted', turnId };
    return line;
  }

  if (type === 'token_usage_record') {
    // Deliberately not mapped to usage: token_count is the single usage source
    // so a file containing both shapes cannot double-count the same turn.
    line.turnId = stringOrNull(payload['turn_id']);
    line.responseId = stringOrNull(payload['response_id']);
    return line;
  }

  if (type === 'response_item') {
    if (payloadType === 'message') {
      line.role = stringOrNull(payload['role']);
      line.text = textFromContent(payload['content']);
      line.itemId = stringOrNull(payload['id']);
      return line;
    }
    if (payloadType === 'function_call' || payloadType === 'custom_tool_call') {
      const callId = stringOrNull(payload['call_id']);
      const name = stringOrNull(payload['name']);
      if (callId && name) {
        line.tool = { callId, name, id: stringOrNull(payload['id']) };
        const kind = agentToolKind(name);
        if (kind) {
          const args = argumentRecord(payload['arguments'] ?? payload['input']);
          line.agentTool = { kind, callId, name, targetAgentIds: agentIdsFromArguments(args) };
        }
      }
      if (name === 'update_plan' || name === 'functions.update_plan') {
        line.plan = parsePlanUpdate(payload['arguments'] ?? payload['input']);
      }
      return line;
    }
    if (payloadType === 'function_call_output' || payloadType === 'custom_tool_call_output') {
      const callId = stringOrNull(payload['call_id']);
      if (callId) {
        line.toolOutput = {
          callId,
          failed: payload['status'] === 'failed' || payload['is_error'] === true,
          agentId: agentIdFromOutput(payload['output']),
        };
      }
      return line;
    }
    return line;
  }

  return line;
}

export function sessionIdFromFilename(fileName: string): string {
  const uuid = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(fileName);
  const match = uuid?.[1];
  if (match) return match;
  return fileName.replace(/\.jsonl$/i, '');
}
