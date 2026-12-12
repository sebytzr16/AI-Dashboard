import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const DAY_START_MS = Date.UTC(2026, 11, 10, 0, 0, 0);
const LIVE_START_SECONDS = 12 * 60 * 60;
const HISTORICAL_MTIME = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
const CODEX_CWD = 'C:\\dev\\synthetic-project';
const CODEX_CLI_VERSION = '0.170.0';
const CODEX_HISTORICAL_MODEL = 'gpt-5-synthetic';
const CODEX_LIVE_MODEL = 'gpt-6-luna';
const CLAUDE_CWD = 'C:\\dev\\synthetic-project';
const CLAUDE_SESSION_ID = '40000000-0000-4000-8000-000000000001';

function two(value: number): string {
  return String(value).padStart(2, '0');
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function uuid(prefix: number, index: number): string {
  return `${prefix.toString(16).padStart(8, '0')}-0000-4000-8000-${index.toString(16).padStart(12, '0')}`;
}

function jsonl(lines: readonly unknown[]): string {
  return lines.map((entry) => `${JSON.stringify(entry)}\n`).join('');
}

export interface CodexRolloutOptions {
  sessionId: string;
  /** Epoch ms of the session's first line; also determines the file name and day directory. */
  startMs: number;
  model?: string;
  live?: boolean;
}

/**
 * Writes one sanitized Codex rollout under `<root>/sessions/YYYY/MM/DD/`. Live
 * sessions start a turn that never completes; historical ones complete it.
 */
export async function writeCodexRollout(root: string, options: CodexRolloutOptions): Promise<string> {
  const live = options.live ?? false;
  const model = options.model ?? (live ? CODEX_LIVE_MODEL : CODEX_HISTORICAL_MODEL);
  const turnId = `${options.sessionId}-turn`;
  const start = options.startMs;
  const lines: Array<Record<string, unknown>> = [
    {
      timestamp: iso(start),
      ordinal: 1,
      type: 'session_meta',
      payload: {
        session_id: options.sessionId,
        id: options.sessionId,
        timestamp: iso(start),
        cwd: CODEX_CWD,
        originator: live ? 'codex_exec' : 'codex_cli',
        cli_version: CODEX_CLI_VERSION,
        source: live ? 'exec' : 'cli',
        ...(live ? { thread_source: 'user' } : {}),
        model_provider: 'openai',
      },
    },
    {
      timestamp: iso(start + 1000),
      ordinal: 2,
      type: 'turn_context',
      payload: { turn_id: turnId, model, cwd: CODEX_CWD, effort: 'medium' },
    },
    {
      timestamp: iso(start + 2000),
      ordinal: 3,
      type: 'event_msg',
      payload: { type: 'task_started', turn_id: turnId },
    },
  ];
  if (!live) {
    lines.push({
      timestamp: iso(start + 3000),
      ordinal: 4,
      type: 'event_msg',
      payload: {
        type: 'task_complete',
        turn_id: turnId,
        completed_at: Math.floor((start + 3000) / 1000),
        duration_ms: 3000,
      },
    });
  }

  const date = new Date(start);
  const year = date.getUTCFullYear();
  const month = two(date.getUTCMonth() + 1);
  const day = two(date.getUTCDate());
  const directory = join(root, 'sessions', String(year), month, day);
  await mkdir(directory, { recursive: true });
  const name = `rollout-${year}-${month}-${day}T${two(date.getUTCHours())}-${two(date.getUTCMinutes())}-${two(date.getUTCSeconds())}-${options.sessionId}.jsonl`;
  const filePath = join(directory, name);
  await writeFile(filePath, jsonl(lines), 'utf8');
  return filePath;
}

export interface CodexSessionsOptions {
  historical?: number;
  live?: number;
}

export interface CodexSessionsResult {
  directory: string;
  historical: string[];
  live: string[];
  historicalIds: string[];
  liveIds: string[];
}

/**
 * Writes a full day of Codex rollouts: earlier-named completed sessions with a
 * two-day-old mtime, then later-named still-running sessions with mtime now.
 */
export async function writeCodexSessions(
  root: string,
  options: CodexSessionsOptions = {},
): Promise<CodexSessionsResult> {
  const historicalCount = options.historical ?? 520;
  const liveCount = options.live ?? 15;
  const historical: string[] = [];
  const historicalIds: string[] = [];
  for (let offset = 0; offset < historicalCount; offset += 16) {
    const count = Math.min(16, historicalCount - offset);
    const batch = await Promise.all(Array.from({ length: count }, async (_, position) => {
      const index = offset + position;
      const sessionId = uuid(0x10000000, index);
      const filePath = await writeCodexRollout(root, {
        sessionId,
        startMs: DAY_START_MS + index * 4000,
        model: CODEX_HISTORICAL_MODEL,
        live: false,
      });
      await utimes(filePath, HISTORICAL_MTIME, HISTORICAL_MTIME);
      return { filePath, sessionId };
    }));
    for (const { filePath, sessionId } of batch) {
      historical.push(filePath);
      historicalIds.push(sessionId);
    }
  }

  const live: string[] = [];
  const liveIds: string[] = [];
  for (let index = 0; index < liveCount; index++) {
    const sessionId = uuid(0x20000000, index);
    live.push(await writeCodexRollout(root, {
      sessionId,
      startMs: DAY_START_MS + (LIVE_START_SECONDS + index * 4) * 1000,
      model: CODEX_LIVE_MODEL,
      live: true,
    }));
    liveIds.push(sessionId);
  }

  return { directory: join(root, 'sessions', '2026', '12', '10'), historical, live, historicalIds, liveIds };
}

/**
 * Writes one live Claude Code orchestrator transcript under
 * `<root>/projects/synthetic-orchestrator/`, with a user prompt and an
 * in-progress plan so the adapter has an orchestrator-shaped session.
 */
export async function writeClaudeSession(root: string): Promise<string> {
  const directory = join(root, 'projects', 'synthetic-orchestrator');
  await mkdir(directory, { recursive: true });
  const filePath = join(directory, `${CLAUDE_SESSION_ID}.jsonl`);
  const start = Date.UTC(2026, 11, 10, 12, 0, 0);
  const lines = [
    {
      type: 'user',
      sessionId: CLAUDE_SESSION_ID,
      cwd: CLAUDE_CWD,
      timestamp: iso(start),
      uuid: 'user-synthetic-orchestrator',
      parentUuid: null,
      isSidechain: false,
      version: '2.1.330',
      message: { role: 'user', content: [{ type: 'text', text: 'Synthetic orchestrator prompt.' }] },
    },
    {
      type: 'assistant',
      sessionId: CLAUDE_SESSION_ID,
      cwd: CLAUDE_CWD,
      timestamp: iso(start + 5000),
      uuid: 'asst-synthetic-orchestrator',
      parentUuid: 'user-synthetic-orchestrator',
      isSidechain: false,
      version: '2.1.330',
      message: {
        id: 'msg-synthetic-orchestrator',
        role: 'assistant',
        model: 'claude-sonnet-4',
        content: [
          { type: 'text', text: 'Synthetic orchestrator plan.' },
          {
            type: 'tool_use',
            id: 'toolu-synthetic-orchestrator',
            name: 'TodoWrite',
            input: { todos: [{ content: 'Synthetic step', status: 'in_progress' }] },
          },
        ],
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_creation_input_tokens: 2,
          cache_read_input_tokens: 3,
          output_tokens_details: { thinking_tokens: 1 },
        },
        stop_reason: 'tool_use',
      },
    },
  ];
  await writeFile(filePath, jsonl(lines), 'utf8');
  return filePath;
}
