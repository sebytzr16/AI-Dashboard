import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/**
 * Synthetic Codex/Claude JSONL sessions for the M4 daytime soak.
 *
 * These builders emit only the source shapes the passive adapters already parse.
 * Nothing here reads or writes the real ~/.codex or ~/.claude trees; callers
 * point homeDir at a disposable temp directory.
 */

const CODEX_CLI_VERSION = '0.170';
const CLAUDE_VERSION = '2';

/** Codex session_meta record used to create and seed a rollout file. */
export function createCodexSeedLine({ sessionId, model, timestamp }) {
  return {
    timestamp,
    ordinal: 0,
    type: 'session_meta',
    payload: { session_id: sessionId, cli_version: CODEX_CLI_VERSION, model },
  };
}

/** One steady-state Codex rollout record. The cycle covers usage, turn, prompt and tool pairs. */
export function createCodexTickLine({ sessionId, model, timestamp, seq }) {
  const ordinal = seq + 1;
  switch (seq % 6) {
    case 0:
      return {
        timestamp,
        ordinal,
        type: 'token_count',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: {
              input_tokens: 120 + (seq % 97),
              output_tokens: 24 + (seq % 31),
              cached_input_tokens: 12,
              cache_write_input_tokens: 0,
              reasoning_output_tokens: 4,
              total_tokens: 160 + (seq % 97),
            },
            total_token_usage: {
              input_tokens: 1440 + seq * 120,
              output_tokens: 288 + seq * 24,
              cached_input_tokens: 144,
              cache_write_input_tokens: 0,
              reasoning_output_tokens: 48,
              total_tokens: 1920 + seq * 160,
            },
            model_context_window: 200_000,
          },
          rate_limits: {
            plan_type: 'synthetic',
            primary: { used_percent: (seq % 50) + 1, window_minutes: 300, resets_at: null },
            secondary: null,
            credits: { balance: '100' },
          },
        },
      };
    case 1:
      return {
        timestamp,
        ordinal,
        type: 'turn_context',
        payload: { model, cwd: null, turn_id: `soak-turn-${Math.floor(seq / 6)}` },
      };
    case 2:
      return {
        timestamp,
        ordinal,
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          id: `soak-codex-user-${sessionId}-${seq}`,
          content: [{ type: 'input_text', text: 'synthetic soak prompt' }],
        },
      };
    case 3:
      return {
        timestamp,
        ordinal,
        type: 'response_item',
        payload: { type: 'function_call', call_id: `soak-call-${seq}`, name: 'shell', id: `soak-item-${seq}` },
      };
    case 4:
      return {
        timestamp,
        ordinal,
        type: 'response_item',
        payload: { type: 'function_call_output', call_id: `soak-call-${seq - 1}`, status: 'completed' },
      };
    default:
      return {
        timestamp,
        ordinal,
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: `soak-turn-${Math.floor(seq / 6)}` },
      };
  }
}

/** Claude Code transcript record used to seed a session file. */
export function createClaudeSeedLine({ sessionId, model, timestamp }) {
  return {
    type: 'user',
    sessionId,
    version: CLAUDE_VERSION,
    timestamp,
    uuid: `soak-claude-seed-${sessionId}`,
    message: { role: 'user', content: [{ type: 'text', text: 'synthetic soak seed' }], model },
  };
}

/** One steady-state Claude transcript record: assistant turn, tool result and prompt. */
export function createClaudeTickLine({ sessionId, model, timestamp, seq }) {
  const messageId = `soak-claude-msg-${sessionId}-${seq}`;
  const uuid = `soak-claude-uuid-${sessionId}-${seq}`;
  const usage = {
    input_tokens: 120 + (seq % 97),
    output_tokens: 30 + (seq % 29),
    cache_read_input_tokens: 10,
    cache_creation_input_tokens: 5,
    output_tokens_details: { thinking_tokens: 3 },
  };
  switch (seq % 4) {
    case 0:
      return {
        type: 'assistant',
        sessionId,
        version: CLAUDE_VERSION,
        timestamp,
        uuid,
        message: {
          id: messageId,
          role: 'assistant',
          model,
          content: [
            { type: 'text', text: 'synthetic soak output' },
            { type: 'tool_use', id: `soak-tool-${seq}`, name: 'Bash', input: {} },
          ],
          usage,
          stop_reason: 'end_turn',
        },
      };
    case 1:
      return {
        type: 'user',
        sessionId,
        version: CLAUDE_VERSION,
        timestamp,
        uuid,
        message: {
          id: messageId,
          role: 'user',
          model,
          content: [{ type: 'tool_result', tool_use_id: `soak-tool-${seq - 1}`, is_error: false }],
        },
      };
    case 2:
      return {
        type: 'user',
        sessionId,
        version: CLAUDE_VERSION,
        timestamp,
        uuid,
        message: {
          id: messageId,
          role: 'user',
          model,
          content: [{ type: 'text', text: 'synthetic soak prompt' }],
        },
      };
    default:
      return {
        type: 'assistant',
        sessionId,
        version: CLAUDE_VERSION,
        timestamp,
        uuid,
        message: {
          id: messageId,
          role: 'assistant',
          model,
          content: [{ type: 'text', text: 'synthetic soak continuation' }],
          usage,
          stop_reason: 'end_turn',
        },
      };
  }
}

/** One appendable line, without the trailing newline. */
function line(value) {
  return `${JSON.stringify(value)}\n`;
}

function dayParts(date) {
  return [
    String(date.getUTCFullYear()),
    String(date.getUTCMonth() + 1).padStart(2, '0'),
    String(date.getUTCDate()).padStart(2, '0'),
  ];
}

/**
 * Owns the temp session files. `init()` writes seeded files before the host
 * connects (so adapters seed at EOF), then `start()` appends at a steady rate.
 */
export class SyntheticSessions {
  constructor({ homeDir, codexSessionId, claudeSessionId, model }) {
    if (!homeDir) throw new Error('SyntheticSessions requires homeDir');
    this.homeDir = homeDir;
    this.codexSessionId = codexSessionId;
    this.claudeSessionId = claudeSessionId;
    this.model = model;
    const [year, month, day] = dayParts(new Date());
    this.codexFile = join(homeDir, '.codex', 'sessions', year, month, day, `rollout-${codexSessionId}.jsonl`);
    this.claudeFile = join(homeDir, '.claude', 'projects', '-synthetic-soak', `${claudeSessionId}.jsonl`);
    this.codexSeq = 0;
    this.claudeSeq = 0;
    this.appendedLines = 0;
    this.timer = null;
    this.stopped = false;
    this.onError = () => {};
  }

  get appended() {
    return this.appendedLines;
  }

  get paths() {
    return { codexFile: this.codexFile, claudeFile: this.claudeFile };
  }

  /** Creates fresh seed files. Call once before the host starts. */
  async init(timestamp = new Date().toISOString()) {
    await mkdir(dirname(this.codexFile), { recursive: true });
    await mkdir(dirname(this.claudeFile), { recursive: true });
    await writeFile(this.codexFile, line(createCodexSeedLine({
      sessionId: this.codexSessionId, model: this.model, timestamp,
    })), 'utf8');
    await writeFile(this.claudeFile, line(createClaudeSeedLine({
      sessionId: this.claudeSessionId, model: this.model, timestamp,
    })), 'utf8');
  }

  /** Appends one record to each session; used by tests and the steady-state loop. */
  async appendOne(timestamp = new Date().toISOString()) {
    const codex = createCodexTickLine({
      sessionId: this.codexSessionId, model: this.model, timestamp, seq: this.codexSeq++,
    });
    const claude = createClaudeTickLine({
      sessionId: this.claudeSessionId, model: this.model, timestamp, seq: this.claudeSeq++,
    });
    await appendFile(this.codexFile, line(codex), 'utf8');
    this.appendedLines += 1;
    await appendFile(this.claudeFile, line(claude), 'utf8');
    this.appendedLines += 1;
  }

  /** Starts appending at a steady rate. The timer never keeps the process alive by itself. */
  start({ ratePerSecond = 1, onError } = {}) {
    if (this.timer !== null) return;
    if (typeof onError === 'function') this.onError = onError;
    const intervalMs = Math.max(10, Math.round(1000 / Math.max(0.1, ratePerSecond)));
    this.stopped = false;
    const tick = async () => {
      if (this.stopped) return;
      try {
        await this.appendOne();
      } catch (error) {
        this.onError(error);
      }
      if (this.stopped) return;
      this.timer = setTimeout(tick, intervalMs);
      this.timer.unref?.();
    };
    this.timer = setTimeout(tick, 0);
    this.timer.unref?.();
  }

  async stop() {
    this.stopped = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
