import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/**
 * Synthetic Codex / Claude Code JSONL writer for the load harness.
 *
 * It only ever writes inside the caller-supplied temp roots. Records follow the
 * shapes the passive adapters already parse (`apps/host/src/adapters/*`): no new
 * source schema, no LLM calls, no writes to a real tool directory.
 */

export type LoadToolKind = 'codex' | 'claude';

/** Minimal write-stream surface the generator needs; lets tests stall writes. */
export interface LoadWriteStream {
  writableLength: number;
  writableEnded: boolean;
  destroyed: boolean;
  on(event: 'error', listener: (error: Error) => void): unknown;
  write(chunk: string): boolean;
  end(callback?: () => void): void;
}

export interface LoadSessionFile {
  agentIndex: number;
  tool: LoadToolKind;
  filePath: string;
  sessionId: string;
  cwd: string;
}

export interface LoadGeneratorOptions {
  /** Temp directory used as CODEX_HOME; sessions go under <codexHome>/sessions. */
  codexHome: string;
  /** Temp directory used as CLAUDE_CONFIG_DIR; transcripts go under <claudeHome>/projects. */
  claudeHome: string;
  /** Number of synthetic agents/files. One file per agent, alternating tools. */
  agents: number;
  /** JSONL records per second per agent. Default 1. */
  ratePerAgent?: number;
  /** Scheduler tick. Default 100 ms. */
  flushIntervalMs?: number;
  /**
   * Per-agent queued-write byte cap. While a stream has this many bytes buffered
   * the agent is skipped for the tick and the records are reported as dropped.
   * Default 1 MiB.
   */
  maxQueuedBytesPerAgent?: number;
  /** Injectable clock for tests. */
  now?: () => number;
  /** Injectable stream factory for tests. Defaults to an append file stream. */
  createStream?: (filePath: string) => LoadWriteStream;
}

export interface LoadGeneratorStats {
  sessions: number;
  eventsWritten: number;
  bytesWritten: number;
  errors: number;
  /** Records skipped because an agent fell more than one tick behind. */
  dropped: number;
  elapsedMs: number;
}

const CODEX_MODEL = 'gpt-5-codex';
const CODEX_CLI_VERSION = '0.170';
const CLAUDE_MODEL = 'claude-sonnet-4-5';
const CLAUDE_VERSION = '2';
const MAX_AGENTS = 500;
const MAX_RECORDS_PER_PUMP = 200;
const MAX_QUEUED_BYTES_PER_AGENT = 1_048_576;
const CLOSE_STREAM_TIMEOUT_MS = 5_000;

interface AgentState {
  index: number;
  tool: LoadToolKind;
  sessionId: string;
  cwd: string;
  stream: LoadWriteStream;
  step: number;
  /** Records already due for this agent, not necessarily written. */
  scheduled: number;
  turnId: string;
  callId: string;
  messageId: string;
}

export class LoadGenerator {
  private readonly agents: AgentState[] = [];
  private readonly sessionFiles: LoadSessionFile[] = [];
  private readonly codexHome: string;
  private readonly claudeHome: string;
  private readonly agentCount: number;
  private readonly options: Required<Pick<LoadGeneratorOptions, 'ratePerAgent' | 'flushIntervalMs' | 'maxQueuedBytesPerAgent' | 'now' | 'createStream'>>;
  private timer: ReturnType<typeof setInterval> | null = null;
  private startedAt = 0;
  private stoppedAt = 0;
  private eventCount = 0;
  private byteCount = 0;
  private errorCount = 0;
  private droppedCount = 0;
  private lastError: string | null = null;

  constructor(options: LoadGeneratorOptions) {
    if (!Number.isInteger(options.agents) || options.agents < 1 || options.agents > MAX_AGENTS) {
      throw new RangeError(`agents must be an integer between 1 and ${MAX_AGENTS}`);
    }
    const rate = options.ratePerAgent ?? 1;
    if (!Number.isFinite(rate) || rate <= 0) throw new RangeError('ratePerAgent must be a positive number');
    const interval = options.flushIntervalMs ?? 100;
    if (!Number.isFinite(interval) || interval < 10) throw new RangeError('flushIntervalMs must be at least 10 ms');
    const maxQueuedBytes = options.maxQueuedBytesPerAgent ?? MAX_QUEUED_BYTES_PER_AGENT;
    if (!Number.isFinite(maxQueuedBytes) || maxQueuedBytes < 0) {
      throw new RangeError('maxQueuedBytesPerAgent must be a non-negative number');
    }
    this.options = {
      ratePerAgent: rate,
      flushIntervalMs: interval,
      maxQueuedBytesPerAgent: maxQueuedBytes,
      now: options.now ?? Date.now,
      createStream: options.createStream ?? ((filePath: string) => createWriteStream(filePath, { flags: 'a' })),
    };
    this.codexHome = options.codexHome;
    this.claudeHome = options.claudeHome;
    this.agentCount = options.agents;
  }

  get sessions(): readonly LoadSessionFile[] {
    return this.sessionFiles;
  }

  /** Creates directories and seeds each file with a session header before the host starts. */
  async init(): Promise<void> {
    if (this.agents.length > 0) throw new Error('Load generator is already initialized');
    const now = this.options.now();
    const timestamp = new Date(now).toISOString();
    const parts = dateParts(now);

    for (let index = 0; index < this.agentCount; index++) {
      const tool: LoadToolKind = index % 2 === 0 ? 'codex' : 'claude';
      const sessionId = randomUUID();
      const cwd = `/load/project-${index}`;
      let filePath: string;
      let header: string[];

      if (tool === 'codex') {
        filePath = join(this.codexHome, 'sessions', parts.year, parts.month, parts.day, `rollout-${sessionId}.jsonl`);
        header = [
          jsonLine({
            timestamp,
            ordinal: 0,
            type: 'session_meta',
            payload: { session_id: sessionId, id: sessionId, cwd, cli_version: CODEX_CLI_VERSION, model: CODEX_MODEL },
          }),
          jsonLine({
            timestamp,
            ordinal: 1,
            type: 'turn_context',
            payload: { model: CODEX_MODEL, cwd, turn_id: `turn-${index}-init` },
          }),
        ];
      } else {
        const projectDir = `-load-project-${index}`;
        filePath = join(this.claudeHome, 'projects', projectDir, `${sessionId}.jsonl`);
        header = [claudeUserLine(sessionId, cwd, timestamp, `init-${index}`, 'Load harness session')];
      }

      await mkdir(dirname(filePath), { recursive: true });
      await writeFile(filePath, header.join(''), 'utf8');

      const stream = this.options.createStream(filePath);
      stream.on('error', (error: Error) => {
        this.errorCount += 1;
        if (this.lastError === null) {
          this.lastError = error.message;
          process.stderr.write(`[load] session write failed: ${error.message}\n`);
        }
      });

      this.agents.push({
        index,
        tool,
        sessionId,
        cwd,
        stream,
        step: 0,
        scheduled: 0,
        turnId: `turn-${index}-0`,
        callId: '',
        messageId: '',
      });
      this.sessionFiles.push({ agentIndex: index, tool, filePath, sessionId, cwd });
    }
  }

  /** Starts writing at the configured rate. Safe to call once. */
  start(): void {
    if (this.timer !== null) return;
    if (this.agents.length === 0) throw new Error('Load generator must be initialized before start');
    this.startedAt = this.options.now();
    this.stoppedAt = 0;
    this.timer = setInterval(() => this.pump(), this.options.flushIntervalMs);
  }

  /** Stops the scheduler and flushes every open file. */
  async stop(): Promise<void> {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.stoppedAt === 0) this.stoppedAt = this.options.now();
    await Promise.all(this.agents.map((agent) => closeStream(agent.stream)));
  }

  stats(): LoadGeneratorStats {
    const end = this.stoppedAt === 0 ? this.options.now() : this.stoppedAt;
    return {
      sessions: this.sessions.length,
      eventsWritten: this.eventCount,
      bytesWritten: this.byteCount,
      errors: this.errorCount,
      dropped: this.droppedCount,
      elapsedMs: this.startedAt === 0 ? 0 : Math.max(0, end - this.startedAt),
    };
  }

  private pump(): void {
    const now = this.options.now();
    const elapsedMs = Math.max(0, now - this.startedAt);
    const timestamp = new Date(now).toISOString();
    for (const agent of this.agents) {
      const due = Math.floor((elapsedMs / 1_000) * this.options.ratePerAgent);
      const pending = due - agent.scheduled;
      if (pending <= 0) continue;
      const writeCount = Math.min(pending, MAX_RECORDS_PER_PUMP);
      if (pending > writeCount) this.droppedCount += pending - writeCount;
      agent.scheduled = due;
      if (agent.stream.destroyed || agent.stream.writableEnded) {
        this.droppedCount += writeCount;
        continue;
      }
      if (agent.stream.writableLength >= this.options.maxQueuedBytesPerAgent) {
        this.droppedCount += writeCount;
        continue;
      }
      const lines: string[] = [];
      for (let index = 0; index < writeCount; index++) {
        agent.step += 1;
        lines.push(...this.nextRecords(agent, timestamp));
      }
      const chunk = lines.join('');
      // Only count records once the stream has accepted the chunk; a failed
      // stream is detected above and its records are reported as dropped.
      agent.stream.write(chunk);
      this.eventCount += lines.length;
      this.byteCount += Buffer.byteLength(chunk);
    }
  }

  private nextRecords(agent: AgentState, timestamp: string): string[] {
    return agent.tool === 'codex' ? codexRecords(agent, timestamp) : claudeRecords(agent, timestamp);
  }
}

function codexRecords(agent: AgentState, timestamp: string): string[] {
  const sequence = agent.step;
  const ordinal = sequence + 2;
  const step = sequence % 7;
  switch (step) {
    case 0:
      return [jsonLine({
        timestamp,
        ordinal,
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          id: `msg-${agent.index}-${sequence}`,
          content: [{ type: 'input_text', text: `Load prompt ${sequence} for agent ${agent.index}` }],
        },
      })];
    case 1:
      agent.callId = `call-${agent.index}-${sequence}`;
      return [jsonLine({
        timestamp,
        ordinal,
        type: 'response_item',
        payload: { type: 'function_call', call_id: agent.callId, name: 'shell', id: `fc-${agent.index}-${sequence}` },
      })];
    case 2:
      return [jsonLine({
        timestamp,
        ordinal,
        type: 'response_item',
        payload: { type: 'function_call_output', call_id: agent.callId, status: 'completed' },
      })];
    case 3:
      return [jsonLine({
        timestamp,
        ordinal,
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          id: `msg-${agent.index}-${sequence}`,
          content: [{ type: 'output_text', text: 'Synthetic assistant reply from the load harness.' }],
        },
      })];
    case 4:
      return [jsonLine({
        timestamp,
        ordinal,
        type: 'token_count',
        payload: {
          info: {
            total_token_usage: usageCounters(agent, 40),
            last_token_usage: usageCounters(agent, 4),
            model_context_window: 200_000,
          },
          rate_limits: {
            plan_type: 'fixture',
            primary: {
              used_percent: 10 + (sequence % 40),
              window_minutes: 300,
              resets_at: Math.floor(Date.now() / 1_000) + 3_600,
            },
            secondary: null,
            credits: null,
          },
        },
      })];
    case 5:
      return [jsonLine({ timestamp, ordinal, type: 'event_msg', payload: { type: 'task_complete', turn_id: agent.turnId } })];
    default:
      agent.turnId = `turn-${agent.index}-${sequence}`;
      return [jsonLine({ timestamp, ordinal, type: 'event_msg', payload: { type: 'task_started', turn_id: agent.turnId } })];
  }
}

function claudeRecords(agent: AgentState, timestamp: string): string[] {
  const sequence = agent.step;
  const step = sequence % 4;
  switch (step) {
    case 0:
      return [claudeUserLine(agent.sessionId, agent.cwd, timestamp, `prompt-${agent.index}-${sequence}`, `Load prompt ${sequence}`)];
    case 1: {
      agent.messageId = `msg-${agent.index}-${sequence}`;
      agent.callId = `toolu-${agent.index}-${sequence}`;
      return [jsonLine({
        type: 'assistant',
        sessionId: agent.sessionId,
        cwd: agent.cwd,
        timestamp,
        uuid: `uuid-${agent.index}-${sequence}-a`,
        parentUuid: null,
        isSidechain: false,
        version: CLAUDE_VERSION,
        message: {
          id: agent.messageId,
          role: 'assistant',
          model: CLAUDE_MODEL,
          content: [{ type: 'tool_use', id: agent.callId, name: 'Read', input: { file_path: 'src/load.ts' } }],
          usage: claudeUsage(agent, 4),
          stop_reason: null,
        },
      })];
    }
    case 2:
      return [jsonLine({
        type: 'user',
        sessionId: agent.sessionId,
        cwd: agent.cwd,
        timestamp,
        uuid: `uuid-${agent.index}-${sequence}-u`,
        parentUuid: null,
        isSidechain: false,
        version: CLAUDE_VERSION,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: agent.callId, is_error: false, content: 'ok' }],
        },
      })];
    default:
      return [jsonLine({
        type: 'assistant',
        sessionId: agent.sessionId,
        cwd: agent.cwd,
        timestamp,
        uuid: `uuid-${agent.index}-${sequence}-b`,
        parentUuid: null,
        isSidechain: false,
        version: CLAUDE_VERSION,
        message: {
          id: `msg-${agent.index}-${sequence}`,
          role: 'assistant',
          model: CLAUDE_MODEL,
          content: [{ type: 'text', text: 'Synthetic assistant reply from the load harness.' }],
          usage: claudeUsage(agent, 6),
          stop_reason: 'end_turn',
        },
      })];
  }
}

function claudeUserLine(sessionId: string, cwd: string, timestamp: string, uuid: string, text: string): string {
  return jsonLine({
    type: 'user',
    sessionId,
    cwd,
    timestamp,
    uuid,
    parentUuid: null,
    isSidechain: false,
    version: CLAUDE_VERSION,
    message: { role: 'user', content: [{ type: 'text', text }] },
  });
}

function usageCounters(agent: AgentState, scale: number): Record<string, number> {
  return {
    input_tokens: 1_000 + agent.step * scale,
    output_tokens: 200 + agent.step * scale,
    cached_input_tokens: 500 + agent.step,
    cache_write_input_tokens: 20,
    reasoning_output_tokens: agent.step % 5,
  };
}

function claudeUsage(agent: AgentState, scale: number): Record<string, number> {
  return {
    input_tokens: 800 + agent.step * scale,
    output_tokens: 120 + agent.step * scale,
    cache_read_input_tokens: 300 + agent.step,
    cache_creation_input_tokens: 10,
  };
}

function jsonLine(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function dateParts(ms: number): { year: string; month: string; day: string } {
  const date = new Date(ms);
  return {
    year: String(date.getFullYear()),
    month: String(date.getMonth() + 1).padStart(2, '0'),
    day: String(date.getDate()).padStart(2, '0'),
  };
}

function closeStream(stream: LoadWriteStream): Promise<void> {
  if (stream.writableEnded || stream.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    // A stream can fail after end() without its callback firing; settle on
    // 'error' and on a bounded timeout so stop() can never hang.
    const timer = setTimeout(finish, CLOSE_STREAM_TIMEOUT_MS);
    stream.on('error', finish);
    stream.end(finish);
  });
}
