import { isRecord, isoTimestampOrNull, stringOrNull, tokenOrNull } from '../shared/eventSupport.js';

/**
 * Parser for Claude Code project transcripts (JSONL under ~/.claude/projects).
 *
 * Field mapping was verified read-only on this machine on 2026-11-28 against
 * key names/types only; no transcript content was copied into the repository.
 * Observed shape: type, sessionId, cwd, timestamp, uuid, parentUuid,
 * isSidechain, version, message{id, role, model, content[], usage{...}}.
 * Supported versions remain narrow; unknown shapes are skipped, never guessed.
 */

export const SUPPORTED_CLAUDE_VERSIONS = ['2'] as const;

const MAX_BLOCKS = 64;
const MAX_BLOCK_TEXT = 16_384;
export const MAX_PLAN_ITEMS = 50;

export interface ClaudePlanItem {
  label: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface ClaudePlanUpdate {
  items: readonly ClaudePlanItem[] | null;
  truncated: boolean;
  advance: boolean;
  done: readonly number[];
  start: number | null;
}

/** Facts reported by a Task/Agent tool_use block in the parent transcript. */
export interface ClaudeSpawnInfo {
  /** True when the call reported a background spawn, whose tool_result is not completion. */
  background: boolean;
  /** Stable label reported by the spawn call (description, else subagent type). */
  label: string | null;
}

export interface ClaudeContentBlock {
  type: string;
  id: string | null;
  name: string | null;
  toolUseId: string | null;
  isError: boolean;
  text: string | null;
  plan?: ClaudePlanUpdate;
  spawn: ClaudeSpawnInfo | null;
}

export interface ClaudeUsageSummary {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
}

/** Optional sibling metadata in `subagents/`; the transcript alone still works. */
export interface ClaudeSubagentMeta {
  /** Parent Task/Agent tool_use id when the transcript reports one. */
  toolUseId: string | null;
  /** Human label assigned to the child, when present. */
  description: string | null;
  agentType: string | null;
  /** True only when the record explicitly reports completion. */
  finished: boolean;
}

export interface ClaudeLine {
  type: string;
  sessionId: string | null;
  cwd: string | null;
  timestamp: string | null;
  uuid: string | null;
  parentUuid: string | null;
  isSidechain: boolean;
  version: string | null;
  /** Present only in some versions; used for explicit subagent identity when available. */
  agentId: string | null;
  model: string | null;
  messageId: string | null;
  requestId: string | null;
  role: string | null;
  stopReason: string | null;
  usage: ClaudeUsageSummary | null;
  blocks: readonly ClaudeContentBlock[];
  customTitle: string | null;
}

function taskText(value: unknown): string | null {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200).trimEnd()
      .replace(/[\uD800-\uDFFF]/gu, '�') || null : null;
}

function planIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_PLAN_ITEMS;
}

function parsePlan(name: string | null, input: unknown): ClaudePlanUpdate | undefined {
  if (!isRecord(input) || (name !== 'TodoWrite' && name !== 'mcp__ccd_turn__update_plan')) return undefined;
  const list = name === 'TodoWrite' ? input.todos : input.items;
  const items = Array.isArray(list) ? list.slice(0, MAX_PLAN_ITEMS).map((item): ClaudePlanItem => {
    const label = isRecord(item) ? taskText(item.content) : null;
    const status = isRecord(item) ? item.status : null;
    return { label: label ?? '', status: status === 'completed' || status === 'in_progress' ? status : 'pending' };
  }) : null;
  const advance = name !== 'TodoWrite' && input.advance === true;
  const done = name !== 'TodoWrite' && Array.isArray(input.done)
    ? input.done.slice(0, MAX_PLAN_ITEMS).filter(planIndex) : [];
  const start = name !== 'TodoWrite' && planIndex(input.start) ? input.start : null;
  const truncated = Array.isArray(list) && list.length > MAX_PLAN_ITEMS;
  return items !== null || advance || done.length || start !== null ? { items, truncated, advance, done, start } : undefined;
}

function parseUsage(value: unknown): ClaudeUsageSummary | null {
  if (!isRecord(value)) return null;
  const details = isRecord(value['output_tokens_details']) ? value['output_tokens_details'] : null;
  const usage: ClaudeUsageSummary = {
    inputTokens: tokenOrNull(value['input_tokens']),
    outputTokens: tokenOrNull(value['output_tokens']),
    cacheReadTokens: tokenOrNull(value['cache_read_input_tokens']),
    cacheWriteTokens: tokenOrNull(value['cache_creation_input_tokens']),
    reasoningTokens: details ? tokenOrNull(details['thinking_tokens']) : null,
  };
  if (
    usage.inputTokens === null && usage.outputTokens === null && usage.cacheReadTokens === null
    && usage.cacheWriteTokens === null && usage.reasoningTokens === null
  ) return null;
  return usage;
}

function parseSpawn(name: string | null, input: unknown): ClaudeSpawnInfo | null {
  if (!isRecord(input) || (name !== 'Task' && name !== 'Agent')) return null;
  return {
    background: input['run_in_background'] === true,
    label: taskText(input['description']) ?? stringOrNull(input['subagent_type']),
  };
}

function parseBlocks(value: unknown, assistant: boolean): ClaudeContentBlock[] {
  if (typeof value === 'string') {
    return [{
      type: 'text', id: null, name: null, toolUseId: null, isError: false,
      text: value.slice(0, MAX_BLOCK_TEXT), spawn: null,
    }];
  }
  if (!Array.isArray(value)) return [];
  const blocks: ClaudeContentBlock[] = [];
  for (const item of value) {
    if (blocks.length >= MAX_BLOCKS) break;
    if (!isRecord(item)) continue;
    const type = stringOrNull(item['type']);
    if (!type) continue;
    const name = stringOrNull(item['name']);
    const plan = assistant && type === 'tool_use' ? parsePlan(name, item['input']) : undefined;
    const spawn = assistant && type === 'tool_use' ? parseSpawn(name, item['input']) : null;
    const text = typeof item['text'] === 'string' ? item['text'].slice(0, MAX_BLOCK_TEXT) : null;
    blocks.push({
      type,
      id: stringOrNull(item['id']),
      name,
      toolUseId: stringOrNull(item['tool_use_id']),
      isError: item['is_error'] === true,
      text,
      ...(plan ? { plan } : {}),
      spawn,
    });
  }
  return blocks;
}

/** Returns null for lines whose shape is not a Claude Code transcript entry. */
export function parseClaudeLine(value: unknown): ClaudeLine | null {
  if (!isRecord(value)) return null;
  const type = stringOrNull(value['type']);
  if (!type) return null;

  const message = isRecord(value['message']) ? value['message'] : null;
  const usage = message ? parseUsage(message['usage']) : null;
  const blocks = message ? parseBlocks(message['content'], type === 'assistant' || message.role === 'assistant') : [];

  return {
    type,
    sessionId: stringOrNull(value['sessionId']),
    cwd: stringOrNull(value['cwd']),
    timestamp: isoTimestampOrNull(value['timestamp']),
    uuid: stringOrNull(value['uuid']),
    parentUuid: stringOrNull(value['parentUuid']),
    isSidechain: value['isSidechain'] === true,
    version: stringOrNull(value['version']),
    agentId: stringOrNull(value['agentId']) ?? stringOrNull(value['subagentId']),
    model: message ? stringOrNull(message['model']) : null,
    messageId: message ? stringOrNull(message['id']) : null,
    requestId: stringOrNull(value['requestId']),
    role: message ? stringOrNull(message['role']) : null,
    stopReason: message ? stringOrNull(message['stop_reason']) : null,
    usage,
    blocks,
    customTitle: type === 'custom-title' ? taskText(value.customTitle) : null,
  };
}

/** Returns null when the object is not a subagent metadata record. */
export function parseClaudeSubagentMeta(value: unknown): ClaudeSubagentMeta | null {
  if (!isRecord(value)) return null;
  const status = stringOrNull(value['status']);
  const meta: ClaudeSubagentMeta = {
    toolUseId: stringOrNull(value['toolUseId']),
    description: taskText(value['description']),
    agentType: stringOrNull(value['agentType']),
    finished: value['finished'] === true
      || isoTimestampOrNull(value['finishedAt']) !== null
      || status === 'completed'
      || status === 'finished',
  };
  if (!meta.toolUseId && !meta.description && !meta.agentType && !meta.finished) return null;
  return meta;
}

export function textFromBlocks(blocks: readonly ClaudeContentBlock[], type: 'text'): string | null {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type !== type || block.text === null) continue;
    parts.push(block.text);
  }
  return parts.length === 0 ? null : parts.join('\n');
}

export function sessionIdFromPath(filePath: string): { sessionId: string; subagent: boolean; parentSessionId: string | null; agentKey: string } {
  const segments = filePath.split(/[\\/]+/).filter((segment) => segment.length > 0);
  const fileName = (segments.at(-1) ?? 'session.jsonl').replace(/\.jsonl$/i, '');
  const parent = segments.at(-2) ?? '';
  if (parent === 'subagents' && segments.length >= 3) {
    const sessionDir = segments.at(-3) ?? fileName;
    return { sessionId: sessionDir, subagent: true, parentSessionId: sessionDir, agentKey: fileName };
  }
  return { sessionId: fileName, subagent: false, parentSessionId: null, agentKey: fileName };
}
