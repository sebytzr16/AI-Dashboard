import { appendFile, mkdir, open, readFile, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createCodexAdapter } from '../../src/adapters/codex/index.js';
import { parseCodexLine } from '../../src/adapters/codex/parse.js';
import { PathGuard } from '../../src/adapters/shared/pathGuard.js';
import { cleanupTempDirs, ensureFile, eventsOfType, FIXTURES, jsonLine, makeConnection, makeHome } from './support.js';

afterAll(cleanupTempDirs);

const SESSION_ID = '22222222-2222-2222-2222-222222222222';
const RUNTIME_ID = `codex:conn-test:${SESSION_ID}`;
const BOUNDARY = '2026-11-28T08:00:00.000Z';
const DAY_DIR = join('.codex', 'sessions', '2026', '11', '28');
const ROLLOUT = 'rollout-2026-11-28T09-00-00-22222222-2222-2222-2222-222222222222.jsonl';
const FIXTURE = 'codex/sessions/2026/11/28/rollout-2026-11-28T09-00-00-22222222-2222-2222-2222-222222222222.jsonl';

function usage(inputTokens: number, outputTokens: number, reasoning: number): Record<string, number> {
  return {
    input_tokens: inputTokens,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: outputTokens,
    reasoning_output_tokens: reasoning,
    total_tokens: inputTokens + outputTokens,
  };
}

function tokenCountLine(ordinal: number, totalInput: number, lastInput: number, timestamp: string): Record<string, unknown> {
  return {
    timestamp,
    ordinal,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: usage(totalInput, Math.trunc(totalInput / 2), 10),
        last_token_usage: usage(lastInput, Math.trunc(lastInput / 2), 5),
        last_usage_includes_reasoning: true,
        model_context_window: 200000,
      },
      rate_limits: null,
    },
  };
}

function lastUsageOnlyLine(ordinal: number, lastInput: number, timestamp: string): Record<string, unknown> {
  return {
    timestamp,
    ordinal,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { last_token_usage: usage(lastInput, Math.trunc(lastInput / 2), 5) },
      rate_limits: null,
    },
  };
}

function totalUsageOnlyLine(ordinal: number, totalInput: number, timestamp: string): Record<string, unknown> {
  return {
    timestamp,
    ordinal,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: usage(totalInput, Math.trunc(totalInput / 2), 10) },
      rate_limits: null,
    },
  };
}

function sessionMetaLine(timestamp: string): Record<string, unknown> {
  return {
    timestamp,
    ordinal: 1,
    type: 'session_meta',
    payload: {
      session_id: SESSION_ID,
      id: SESSION_ID,
      timestamp,
      cwd: 'C:\\dev\\demo-project',
      originator: 'codex_cli',
      cli_version: '0.170.0',
      source: 'cli',
      model_provider: 'openai',
    },
  };
}

function turnContextLine(model: string, timestamp: string, ordinal = 2): Record<string, unknown> {
  return {
    timestamp,
    ordinal,
    type: 'turn_context',
    payload: { turn_id: `turn-${ordinal}`, model, cwd: 'C:\\dev\\demo-project', effort: 'medium' },
  };
}

function turnLine(
  type: 'task_started' | 'task_complete' | 'turn_aborted',
  turnId: string,
  timestamp: string,
  ordinal: number,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { timestamp, ordinal, type: 'event_msg', payload: { type, turn_id: turnId, ...extra } };
}

function messageLine(role: 'user' | 'assistant', text: string, ordinal: number, id: string, timestamp: string): Record<string, unknown> {
  return {
    timestamp,
    ordinal,
    type: 'response_item',
    payload: { type: 'message', id, role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] },
  };
}

function toolCallLine(callId: string, name: string, ordinal: number, timestamp: string): Record<string, unknown> {
  return {
    timestamp,
    ordinal,
    type: 'response_item',
    payload: { type: 'function_call', id: `fc-${callId}`, call_id: callId, name, arguments: '{}', status: 'completed' },
  };
}

function toolOutputLine(callId: string, ordinal: number, timestamp: string): Record<string, unknown> {
  return {
    timestamp,
    ordinal,
    type: 'response_item',
    payload: { type: 'function_call_output', id: `fc-${callId}`, call_id: callId, output: 'synthetic output' },
  };
}

function agentToolCallLine(
  callId: string,
  name: string,
  args: Record<string, unknown>,
  ordinal: number,
  timestamp: string,
): Record<string, unknown> {
  return {
    timestamp,
    ordinal,
    type: 'response_item',
    payload: { type: 'function_call', id: `fc-${callId}`, call_id: callId, name, arguments: JSON.stringify(args), status: 'completed' },
  };
}

function agentToolOutputLine(
  callId: string, output: Record<string, unknown>, ordinal: number, timestamp: string, failed = false,
): Record<string, unknown> {
  return {
    timestamp,
    ordinal,
    type: 'response_item',
    payload: {
      type: 'function_call_output', id: `fc-${callId}`, call_id: callId, output: JSON.stringify(output),
      ...(failed ? { status: 'failed' } : {}),
    },
  };
}

async function emptyRollout(home: string): Promise<string> {
  const file = join(home, DAY_DIR, ROLLOUT);
  await mkdir(join(home, DAY_DIR), { recursive: true });
  await ensureFile(file);
  return file;
}

describe('CodexAdapter', () => {
  it('treats token_count last usage as delta, never adds total and last, and ignores token_usage_record', async () => {
    const home = await makeHome('codex');
    const file = await emptyRollout(home);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    await writeFile(file, await readFile(join(FIXTURES, FIXTURE), 'utf8'), 'utf8');
    const events = await adapter.collect();

    const usageEvents = eventsOfType(events, 'metric.usage');
    expect(usageEvents).toHaveLength(2);
    expect(usageEvents[0]?.payload).toMatchObject({ usageMode: 'delta', inputTokens: 100, outputTokens: 50, reasoningTokens: 10 });
    expect(usageEvents[1]?.payload).toMatchObject({ usageMode: 'delta', inputTokens: 180, outputTokens: 50, reasoningTokens: 20 });
    for (const event of usageEvents) expect(event.payload.inputTokens).not.toBe(999);

    expect(await adapter.getUsage(RUNTIME_ID)).toMatchObject({
      usageMode: 'cumulative', inputTokens: 280, outputTokens: 100, provider: 'openai',
    });

    const toolsStarted = eventsOfType(events, 'tool.started');
    const toolsCompleted = eventsOfType(events, 'tool.completed');
    expect(toolsStarted).toHaveLength(1);
    expect(toolsStarted[0]?.payload).toMatchObject({ tool: 'exec', invocationId: 'call-synthetic-1' });
    expect(toolsCompleted).toHaveLength(1);
    expect(eventsOfType(events, 'prompt.created')).toHaveLength(1);
    expect(eventsOfType(events, 'response.completed')).toHaveLength(1);

    const quota = adapter.getQuotaSnapshot();
    expect(quota).toMatchObject({
      sourceReported: true, sourceSessionId: SESSION_ID, planType: 'plus', creditsBalance: '0',
      primary: { usedPercent: 13, windowMinutes: 300 },
      secondary: { usedPercent: 4, windowMinutes: 10080 },
    });

    expect(adapter.getCapabilities()).toMatchObject({
      sessions: true, tokenTotals: true, toolCalls: true, quota: true, messageContents: true,
      contextCapacity: false, costs: false, worktrees: false,
    });
    expect(adapter.getCapabilityNotes().join(' ')).toContain('source-reported');
    expect(adapter.getCapabilityNotes().join(' ')).not.toContain('.zst');
  });

  it('T13 ignores existing content at connect, old lines after connect, then accepts new lines', async () => {
    const home = await makeHome('codex-boundary');
    const file = join(home, DAY_DIR, ROLLOUT);
    await mkdir(join(home, DAY_DIR), { recursive: true });
    await writeFile(file, await readFile(join(FIXTURES, FIXTURE), 'utf8'), 'utf8');

    const { options } = makeConnection({ startedAt: '2026-11-28T12:00:00.000Z' });
    const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    expect(await adapter.collect()).toHaveLength(0);

    await appendFile(file, jsonLine(tokenCountLine(20, 100, 100, '2026-11-28T08:30:00.000Z')), 'utf8');
    expect(await adapter.collect()).toHaveLength(0);

    await appendFile(file, jsonLine(tokenCountLine(21, 500, 400, '2026-11-28T12:30:00.000Z')), 'utf8');
    const events = await adapter.collect();
    const usage = eventsOfType(events, 'metric.usage');
    expect(usage).toHaveLength(1);
    expect(usage[0]?.payload).toMatchObject({ usageMode: 'delta', inputTokens: 400, outputTokens: 200 });
    expect(adapter.getDiagnostics().outOfBoundaryLines).toBeGreaterThan(0);
  });

  it('T2 reseeds after truncation without double-counting cumulative usage', async () => {
    const home = await makeHome('codex-truncate');
    const file = await emptyRollout(home);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const first = tokenCountLine(1, 100, 100, '2026-11-28T09:10:00.000Z');
    const second = tokenCountLine(2, 300, 200, '2026-11-28T09:10:01.000Z');
    await appendFile(file, jsonLine(first) + jsonLine(second), 'utf8');
    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(2);

    await writeFile(file, jsonLine(first), 'utf8');
    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(0);
    expect(await adapter.getUsage(RUNTIME_ID)).toMatchObject({ inputTokens: 300, outputTokens: 150 });

    await appendFile(file, '{ broken json\n', 'utf8');
    await expect(adapter.collect()).resolves.toHaveLength(0);

    await appendFile(file, jsonLine(tokenCountLine(3, 600, 300, '2026-11-28T09:10:02.000Z')), 'utf8');
    const resumed = await adapter.collect();
    expect(eventsOfType(resumed, 'metric.usage')).toHaveLength(1);
    expect(await adapter.getUsage(RUNTIME_ID)).toMatchObject({ inputTokens: 600 });
  });

  it('recovers the model for a session seeded at EOF so later events carry it', async () => {
    const home = await makeHome('codex-seeded-model');
    const file = await emptyRollout(home);
    await writeFile(file, [
      sessionMetaLine('2026-11-28T09:00:00.000Z'),
      turnContextLine('m-1', '2026-11-28T09:00:01.000Z'),
      tokenCountLine(3, 1000, 1000, '2026-11-28T09:00:02.000Z'),
    ].map(jsonLine).join(''), 'utf8');

    const { options } = makeConnection({ startedAt: '2026-11-28T10:00:00.000Z' });
    const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    expect(await adapter.collect()).toHaveLength(0);

    await appendFile(file, jsonLine(tokenCountLine(10, 1500, 500, '2026-11-28T10:05:00.000Z')), 'utf8');
    const events = await adapter.collect();

    const started = eventsOfType(events, 'agent.started');
    expect(started).toHaveLength(1);
    expect(started[0]?.payload).toMatchObject({ model: 'm-1' });

    const usage = eventsOfType(events, 'metric.usage');
    expect(usage).toHaveLength(1);
    expect(usage[0]?.payload).toMatchObject({ model: 'm-1', usageMode: 'delta', inputTokens: 500 });
    expect(await adapter.getUsage(RUNTIME_ID)).toMatchObject({ model: 'm-1', inputTokens: 500 });
  });

  it('does not count a first pre-boundary token_count appended after the seed', async () => {
    const home = await makeHome('codex-seeded-old-line');
    const file = await emptyRollout(home);
    await writeFile(file, jsonLine(turnContextLine('m-2', '2026-11-28T09:00:01.000Z')), 'utf8');

    const { options } = makeConnection({ startedAt: '2026-11-28T10:00:00.000Z' });
    const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    await appendFile(file, jsonLine(tokenCountLine(4, 700, 700, '2026-11-28T09:30:00.000Z')), 'utf8');
    expect(await adapter.collect()).toHaveLength(0);

    await appendFile(file, jsonLine(tokenCountLine(5, 900, 200, '2026-11-28T10:10:00.000Z')), 'utf8');
    const events = await adapter.collect();
    const usage = eventsOfType(events, 'metric.usage');
    expect(usage).toHaveLength(1);
    expect(usage[0]?.payload).toMatchObject({ inputTokens: 200, model: 'm-2' });
    expect(await adapter.getUsage(RUNTIME_ID)).toMatchObject({ inputTokens: 200, outputTokens: 100 });
    expect(adapter.getDiagnostics().outOfBoundaryLines).toBeGreaterThan(0);
  });

  it('emits no content or tool events for pre-boundary lines read during model recovery', async () => {
    const home = await makeHome('codex-seeded-content');
    const file = await emptyRollout(home);
    await writeFile(file, [
      sessionMetaLine('2026-11-28T09:00:00.000Z'),
      turnContextLine('m-3', '2026-11-28T09:00:01.000Z'),
      messageLine('user', 'pre-boundary prompt', 3, 'msg-user-pre', '2026-11-28T09:00:02.000Z'),
      toolCallLine('call-pre', 'exec', 4, '2026-11-28T09:00:03.000Z'),
      toolOutputLine('call-pre', 5, '2026-11-28T09:00:04.000Z'),
      messageLine('assistant', 'pre-boundary answer', 6, 'msg-asst-pre', '2026-11-28T09:00:05.000Z'),
    ].map(jsonLine).join(''), 'utf8');

    const { options } = makeConnection({ startedAt: '2026-11-28T10:00:00.000Z', captureContent: true });
    const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    expect(await adapter.collect()).toHaveLength(0);

    await appendFile(file, jsonLine(tokenCountLine(10, 300, 300, '2026-11-28T10:05:00.000Z')), 'utf8');
    const events = await adapter.collect();
    expect(eventsOfType(events, 'prompt.created')).toHaveLength(0);
    expect(eventsOfType(events, 'response.completed')).toHaveLength(0);
    expect(eventsOfType(events, 'tool.started')).toHaveLength(0);
    expect(eventsOfType(events, 'tool.completed')).toHaveLength(0);
    expect(eventsOfType(events, 'agent.started')[0]?.payload).toMatchObject({ model: 'm-3' });
    expect((await adapter.getMessageHistory(RUNTIME_ID, null, 10)).messages).toHaveLength(0);
  });

  it('reports task_started as active and task_complete as idle: a finished turn is not a finished agent', async () => {
    const home = await makeHome('codex-turn-status');
    const file = await emptyRollout(home);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    await appendFile(file, [
      sessionMetaLine('2026-11-28T09:00:00.000Z'),
      turnContextLine('m-1', '2026-11-28T09:00:01.000Z', 2),
      turnLine('task_started', 'turn-a', '2026-11-28T09:00:02.000Z', 3),
    ].map(jsonLine).join(''), 'utf8');
    let events = await adapter.collect();
    const opened = eventsOfType(events, 'agent.status').at(-1);
    expect(opened?.payload).toMatchObject({ status: 'active', statusProvenance: { quality: 'exact', method: 'reported' } });
    expect(opened?.eventId).toBe(`agent:${RUNTIME_ID}:turn:turn-a:started`);
    expect(opened?.sourceTimestamp).toBe('2026-11-28T09:00:02.000Z');

    await appendFile(file, jsonLine(turnLine('task_complete', 'turn-a', '2026-11-28T09:00:09.000Z', 4, {
      completed_at: 1764316809, duration_ms: 7000,
    })), 'utf8');
    events = await adapter.collect();
    const finished = eventsOfType(events, 'agent.status');
    expect(finished).toHaveLength(1);
    expect(finished[0]?.payload).toMatchObject({ status: 'idle' });
    expect(finished[0]?.eventId).toBe(`agent:${RUNTIME_ID}:turn:turn-a:completed`);
    expect(eventsOfType(events, 'agent.stopped')).toHaveLength(0);

    await appendFile(file, jsonLine(turnLine('task_started', 'turn-b', '2026-11-28T09:05:00.000Z', 5)), 'utf8');
    events = await adapter.collect();
    expect(eventsOfType(events, 'agent.status').at(-1)?.payload).toMatchObject({ status: 'active' });

    await appendFile(file, jsonLine(turnLine('turn_aborted', 'turn-b', '2026-11-28T09:05:10.000Z', 6)), 'utf8');
    events = await adapter.collect();
    expect(eventsOfType(events, 'agent.status').at(-1)?.payload).toMatchObject({ status: 'idle' });
  });

  it('keeps the idle status on a model change and never carries last_agent_message text', async () => {
    const home = await makeHome('codex-turn-model-change');
    const file = await emptyRollout(home);
    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: true });
    const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const secret = 'Synthetic last agent message that must never leave the adapter.';
    await appendFile(file, [
      sessionMetaLine('2026-11-28T09:00:00.000Z'),
      turnContextLine('m-1', '2026-11-28T09:00:01.000Z', 2),
      turnLine('task_started', 'turn-c', '2026-11-28T09:00:02.000Z', 3),
      turnLine('task_complete', 'turn-c', '2026-11-28T09:00:30.000Z', 4, {
        completed_at: 1764316830, duration_ms: 28000, last_agent_message: secret,
      }),
      turnContextLine('m-2', '2026-11-28T09:01:00.000Z', 5),
    ].map(jsonLine).join(''), 'utf8');

    const events = await adapter.collect();
    const statuses = eventsOfType(events, 'agent.status').map((event) => event.payload);
    expect(statuses.map((payload) => payload.status)).toEqual(['active', 'active', 'idle', 'idle']);
    expect(statuses.at(-1)).toMatchObject({ status: 'idle', model: 'm-2' });
    expect(JSON.stringify(events)).not.toContain(secret);
    expect(JSON.stringify(events)).not.toContain('last_agent_message');
  });

  it('announces a model switched back to an earlier one with distinct event ids', async () => {
    const home = await makeHome('codex-model-switch-back');
    const file = await emptyRollout(home);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    await appendFile(file, [
      sessionMetaLine('2026-11-28T09:00:00.000Z'),
      turnContextLine('m-1', '2026-11-28T09:00:01.000Z', 2),
      turnContextLine('m-2', '2026-11-28T09:00:02.000Z', 3),
      turnContextLine('m-1', '2026-11-28T09:00:03.000Z', 4),
    ].map(jsonLine).join(''), 'utf8');

    const statuses = eventsOfType(await adapter.collect(), 'agent.status');
    expect(statuses.length).toBeGreaterThanOrEqual(2);
    expect(statuses.map((event) => event.payload.model).at(-1)).toBe('m-1');
    expect(new Set(statuses.map((event) => event.eventId)).size).toBe(statuses.length);
  });

  it('models spawn_agent as a child agent with a parent edge and closes it on close_agent', async () => {
    const home = await makeHome('codex-subagent-close');
    const file = await emptyRollout(home);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const childId = `${RUNTIME_ID}:sub:child-1`;
    await appendFile(file, [
      sessionMetaLine('2026-11-28T09:00:00.000Z'),
      turnContextLine('m-1', '2026-11-28T09:00:01.000Z', 2),
      agentToolCallLine('call-spawn-1', 'spawn_agent', { agent_id: 'child-1', agent_type: 'worker' }, 3, '2026-11-28T09:00:02.000Z'),
      agentToolCallLine('call-close-1', 'close_agent', { agent_id: 'child-1' }, 4, '2026-11-28T09:00:05.000Z'),
    ].map(jsonLine).join(''), 'utf8');

    const events = await adapter.collect();

    const child = eventsOfType(events, 'agent.started').find((event) => event.agentId === childId);
    expect(child).toBeDefined();
    expect(child?.parentAgentId).toBe(RUNTIME_ID);
    expect(child?.payload).toMatchObject({ name: 'Codex subagent', status: 'active' });

    const stopped = eventsOfType(events, 'agent.stopped');
    expect(stopped).toHaveLength(1);
    expect(stopped[0]?.agentId).toBe(childId);
    expect(stopped[0]?.parentAgentId).toBe(RUNTIME_ID);
    expect(stopped[0]?.payload).toMatchObject({ status: 'completed' });

    expect(adapter.getCapabilities().subagents).toBe(true);
  });

  it('keeps a waited subagent alive as idle, never completed on a finished turn', async () => {
    const home = await makeHome('codex-subagent-wait');
    const file = await emptyRollout(home);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const childId = `${RUNTIME_ID}:sub:child-2`;
    await appendFile(file, [
      sessionMetaLine('2026-11-28T09:00:00.000Z'),
      turnContextLine('m-1', '2026-11-28T09:00:01.000Z', 2),
      agentToolCallLine('call-spawn-2', 'spawn_agent', { agent_id: 'child-2' }, 3, '2026-11-28T09:00:02.000Z'),
      agentToolCallLine('call-wait-2', 'wait', { agent_ids: ['child-2'] }, 4, '2026-11-28T09:00:04.000Z'),
    ].map(jsonLine).join(''), 'utf8');

    const events = await adapter.collect();
    const childStatuses = eventsOfType(events, 'agent.status').filter((event) => event.agentId === childId);
    expect(childStatuses.at(-1)?.payload).toMatchObject({ status: 'idle' });
    expect(eventsOfType(events, 'agent.stopped')).toHaveLength(0);
  });

  it('links a spawned agent that only appears in the tool output, then closes it by that id', async () => {
    const home = await makeHome('codex-subagent-output');
    const file = await emptyRollout(home);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const childId = `${RUNTIME_ID}:sub:call-spawn-9`;
    await appendFile(file, [
      sessionMetaLine('2026-11-28T09:00:00.000Z'),
      turnContextLine('m-1', '2026-11-28T09:00:01.000Z', 2),
      agentToolCallLine('call-spawn-9', 'spawn_agent', { agent_type: 'worker' }, 3, '2026-11-28T09:00:02.000Z'),
      agentToolOutputLine('call-spawn-9', { agent_id: 'child-out' }, 4, '2026-11-28T09:00:03.000Z'),
      agentToolCallLine('call-close-9', 'close_agent', { agent_id: 'child-out' }, 5, '2026-11-28T09:00:06.000Z'),
    ].map(jsonLine).join(''), 'utf8');

    const events = await adapter.collect();
    expect(eventsOfType(events, 'agent.started').some((event) => event.agentId === childId)).toBe(true);
    const stopped = eventsOfType(events, 'agent.stopped');
    expect(stopped).toHaveLength(1);
    expect(stopped[0]?.agentId).toBe(childId);
  });

  it('never links a failed spawn output to the live child agent', async () => {
    const home = await makeHome('codex-subagent-failed-output');
    const file = await emptyRollout(home);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const childId = `${RUNTIME_ID}:sub:call-spawn-f`;
    await appendFile(file, [
      sessionMetaLine('2026-11-28T09:00:00.000Z'),
      turnContextLine('m-1', '2026-11-28T09:00:01.000Z', 2),
      agentToolCallLine('call-spawn-f', 'spawn_agent', { agent_type: 'worker' }, 3, '2026-11-28T09:00:02.000Z'),
      agentToolOutputLine('call-spawn-f', { agent_id: 'child-failed' }, 4, '2026-11-28T09:00:03.000Z', true),
    ].map(jsonLine).join(''), 'utf8');

    // The failed output alone must end the optimistic child, before any close arrives.
    const failed = await adapter.collect();
    const started = eventsOfType(failed, 'agent.started').find((event) => event.agentId === childId);
    expect(started).toBeDefined();
    const stopped = eventsOfType(failed, 'agent.stopped');
    expect(stopped.map((event) => event.agentId)).toEqual([childId]);
    expect(stopped[0]?.payload).toMatchObject({ status: 'failed' });
    expect(adapter.getDiagnostics().subagents).toBe(0);

    await appendFile(file, [
      agentToolCallLine('call-close-f', 'close_agent', { agent_id: 'child-failed' }, 5, '2026-11-28T09:00:06.000Z'),
    ].map(jsonLine).join(''), 'utf8');

    // The late close names an already-dropped child, so it stops nothing new.
    const closed = await adapter.collect();
    expect(eventsOfType(closed, 'agent.stopped')).toHaveLength(0);
    expect(adapter.getDiagnostics().subagents).toBe(0);
  });

  it('stops an evicted subagent and forgets its source ids at the child cap', async () => {
    const home = await makeHome('codex-subagent-eviction');
    const file = await emptyRollout(home);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const lines: Record<string, unknown>[] = [
      sessionMetaLine('2026-11-28T09:00:00.000Z'),
      turnContextLine('m-1', '2026-11-28T09:00:01.000Z', 2),
    ];
    for (let index = 0; index < 257; index++) {
      lines.push(agentToolCallLine(
        `call-cap-${index}`, 'spawn_agent', { agent_id: `cap-${index}` }, 3 + index, '2026-11-28T09:00:02.000Z',
      ));
    }
    await appendFile(file, lines.map(jsonLine).join(''), 'utf8');

    const events = await adapter.collect();
    const evictedId = `${RUNTIME_ID}:sub:cap-0`;
    expect(eventsOfType(events, 'agent.started').some((event) => event.agentId === evictedId)).toBe(true);
    expect(eventsOfType(events, 'agent.stopped').map((event) => event.agentId)).toEqual([evictedId]);
    expect(adapter.getDiagnostics().subagents).toBe(256);
  });

  it('attributes usage to each model segment when the model changes inside a session', async () => {
    const home = await makeHome('codex-model-segments');
    const file = await emptyRollout(home);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    await appendFile(file, [
      sessionMetaLine('2026-11-28T09:00:00.000Z'),
      turnContextLine('model-a', '2026-11-28T09:00:01.000Z', 2),
      totalUsageOnlyLine(3, 100, '2026-11-28T09:00:02.000Z'),
      turnContextLine('model-b', '2026-11-28T09:00:03.000Z', 4),
      totalUsageOnlyLine(5, 300, '2026-11-28T09:00:04.000Z'),
    ].map(jsonLine).join(''), 'utf8');

    const usage = eventsOfType(await adapter.collect(), 'metric.usage');
    expect(usage.map((event) => event.payload.model)).toEqual(['model-a', 'model-b']);
    expect(usage[0]?.payload).toMatchObject({ inputTokens: 100 });
    expect(usage[1]?.payload).toMatchObject({ inputTokens: 200 });
    const totals = await adapter.getUsage(RUNTIME_ID);
    expect(totals).toMatchObject({ inputTokens: 300, outputTokens: 150 });
    expect(totals?.model).toBeUndefined();
  });

  it('keeps a segment whose baseline was never reported unknown instead of attributing the whole total', async () => {
    const home = await makeHome('codex-segment-unknown-baseline');
    const file = await emptyRollout(home);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    await appendFile(file, [
      sessionMetaLine('2026-11-28T09:00:00.000Z'),
      turnContextLine('model-a', '2026-11-28T09:00:01.000Z', 2),
      lastUsageOnlyLine(3, 100, '2026-11-28T09:00:02.000Z'),
      turnContextLine('model-b', '2026-11-28T09:00:03.000Z', 4),
      totalUsageOnlyLine(5, 1000, '2026-11-28T09:00:04.000Z'),
    ].map(jsonLine).join(''), 'utf8');

    const usage = eventsOfType(await adapter.collect(), 'metric.usage');
    const switched = usage.find((event) => event.payload.model === 'model-b');
    expect(switched?.payload).toMatchObject({
      usageMode: 'cumulative', inputTokens: null, outputTokens: null, reasoningTokens: null,
    });
    expect(usage.find((event) => event.payload.model === 'model-a')?.payload).toMatchObject({ inputTokens: 100 });
    expect(await adapter.getUsage(RUNTIME_ID)).toMatchObject({ inputTokens: null, outputTokens: null });
  });

  it('treats a total that moves backwards inside one segment as a regression', async () => {
    const home = await makeHome('codex-segment-backwards');
    const file = await emptyRollout(home);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    await appendFile(file, [
      sessionMetaLine('2026-11-28T09:00:00.000Z'),
      turnContextLine('model-a', '2026-11-28T09:00:01.000Z', 2),
      totalUsageOnlyLine(3, 1000, '2026-11-28T09:00:02.000Z'),
      totalUsageOnlyLine(4, 700, '2026-11-28T09:00:03.000Z'),
    ].map(jsonLine).join(''), 'utf8');

    const usage = eventsOfType(await adapter.collect(), 'metric.usage');
    expect(usage).toHaveLength(2);
    expect(usage[0]?.payload).toMatchObject({ inputTokens: 1000, outputTokens: 500 });
    expect(usage[1]?.payload).toMatchObject({ inputTokens: null, outputTokens: null });
    expect(await adapter.getUsage(RUNTIME_ID)).toMatchObject({ inputTokens: null, outputTokens: null });
  });

  it('refreshes usage recency so other sessions cannot evict a live segment', async () => {
    const home = await makeHome('codex-usage-recency');
    const file = await emptyRollout(home);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const sessionId = (index: number): string => `33333333-3333-3333-3333-${String(index).padStart(12, '0')}`;
    const appendSession = async (index: number, lines: Record<string, unknown>[]): Promise<void> => {
      const path = join(home, DAY_DIR, `rollout-2026-11-28T09-00-00-${sessionId(index)}.jsonl`);
      await appendFile(path, lines.map(jsonLine).join(''), 'utf8');
    };
    const sessionMeta = (index: number): Record<string, unknown> => ({
      timestamp: '2026-11-28T09:00:00.000Z',
      ordinal: 1,
      type: 'session_meta',
      payload: { session_id: sessionId(index), cwd: 'C:\\dev\\demo-project' },
    });

    await appendFile(file, [
      sessionMetaLine('2026-11-28T09:00:00.000Z'),
      totalUsageOnlyLine(2, 100, '2026-11-28T09:00:01.000Z'),
    ].map(jsonLine).join(''), 'utf8');
    await adapter.collect();

    const other: Record<string, unknown>[] = [sessionMeta(1)];
    for (let index = 0; index < 63; index++) {
      other.push(turnContextLine(`model-${index}`, '2026-11-28T09:00:02.000Z', 10 + index * 2));
      other.push(totalUsageOnlyLine(11 + index * 2, 100, '2026-11-28T09:00:03.000Z'));
    }
    await appendSession(1, other);
    await adapter.collect();

    await appendFile(file, jsonLine(totalUsageOnlyLine(3, 200, '2026-11-28T09:00:04.000Z')), 'utf8');
    await adapter.collect();

    await appendSession(64, [sessionMeta(64), totalUsageOnlyLine(2, 100, '2026-11-28T09:00:01.000Z')]);
    await adapter.collect();

    expect(await adapter.getUsage(RUNTIME_ID)).toMatchObject({ inputTokens: 200, outputTokens: 100 });
  }, 20_000);

  it('does not clamp a backwards source total to zero and reseeds the epoch', async () => {
    const home = await makeHome('codex-segment-regression');
    const file = await emptyRollout(home);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    await appendFile(file, [
      sessionMetaLine('2026-11-28T09:00:00.000Z'),
      turnContextLine('model-a', '2026-11-28T09:00:01.000Z', 2),
      totalUsageOnlyLine(3, 1000, '2026-11-28T09:00:02.000Z'),
      turnContextLine('model-b', '2026-11-28T09:00:03.000Z', 4),
      totalUsageOnlyLine(5, 500, '2026-11-28T09:00:04.000Z'),
      totalUsageOnlyLine(6, 700, '2026-11-28T09:00:05.000Z'),
    ].map(jsonLine).join(''), 'utf8');

    const usage = eventsOfType(await adapter.collect(), 'metric.usage');
    expect(usage).toHaveLength(3);
    expect(usage[0]?.payload).toMatchObject({ inputTokens: 1000 });
    expect(usage[1]?.payload).toMatchObject({ inputTokens: null, outputTokens: null });
    expect(usage[2]?.payload).toMatchObject({ inputTokens: 200, outputTokens: 100 });
    expect(usage[1]?.payload.counterEpoch).toBe(usage[2]?.payload.counterEpoch);
  });

  it('ends a session discovered from a backfilled rollout at its last turn status', async () => {
    const home = await makeHome('codex-turn-backfill');
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const file = join(home, DAY_DIR, ROLLOUT);
    await mkdir(join(home, DAY_DIR), { recursive: true });
    await writeFile(file, [
      sessionMetaLine('2026-11-28T09:00:00.000Z'),
      turnContextLine('m-1', '2026-11-28T09:00:01.000Z', 2),
      turnLine('task_started', 'turn-d', '2026-11-28T09:00:02.000Z', 3),
      turnLine('task_complete', 'turn-d', '2026-11-28T09:00:20.000Z', 4),
    ].map(jsonLine).join(''), 'utf8');

    const events = await adapter.collect();
    expect(eventsOfType(events, 'agent.started')).toHaveLength(1);
    expect(eventsOfType(events, 'agent.status').at(-1)?.payload).toMatchObject({ status: 'idle' });
  });

  it('T3 never opens a credential file beside the session log and notes skipped .zst files', async () => {
    const home = await makeHome('codex-credentials');
    const file = await emptyRollout(home);
    const authFile = join(home, DAY_DIR, 'auth.json');
    const compressedFile = join(home, DAY_DIR, 'rollout-2026-11-28T09-30-00-33333333-3333-3333-3333-333333333333.jsonl.zst');
    await writeFile(authFile, '{"credential":"never-read"}\n', 'utf8');
    await writeFile(compressedFile, 'not-a-real-zst\n', 'utf8');

    const opened: string[] = [];
    const openFn = async (filePath: string, flags: 'r'): Promise<FileHandle> => {
      opened.push(filePath);
      return open(filePath, flags);
    };
    // Record every path that reaches the guard too, so a credential read that
    // skipped openFn (a stat, a list, a cursor) still shows up here.
    const touched: string[] = [];
    const originals = {
      openReadOnly: PathGuard.prototype.openReadOnly,
      statPath: PathGuard.prototype.statPath,
      statFile: PathGuard.prototype.statFile,
      listDirectory: PathGuard.prototype.listDirectory,
      listDirectoryPage: PathGuard.prototype.listDirectoryPage,
      openDirectoryCursor: PathGuard.prototype.openDirectoryCursor,
    };
    const spies = [
      vi.spyOn(PathGuard.prototype, 'openReadOnly').mockImplementation(
        function (this: PathGuard, filePath, checkAccess) {
          touched.push(filePath);
          return originals.openReadOnly.call(this, filePath, checkAccess);
        },
      ),
      vi.spyOn(PathGuard.prototype, 'statPath').mockImplementation(
        function (this: PathGuard, filePath, checkAccess) {
          touched.push(filePath);
          return originals.statPath.call(this, filePath, checkAccess);
        },
      ),
      vi.spyOn(PathGuard.prototype, 'statFile').mockImplementation(
        function (this: PathGuard, filePath, checkAccess) {
          touched.push(filePath);
          return originals.statFile.call(this, filePath, checkAccess);
        },
      ),
      vi.spyOn(PathGuard.prototype, 'listDirectory').mockImplementation(
        function (this: PathGuard, directoryPath, maxEntries, checkAccess) {
          touched.push(directoryPath);
          return originals.listDirectory.call(this, directoryPath, maxEntries, checkAccess);
        },
      ),
      vi.spyOn(PathGuard.prototype, 'listDirectoryPage').mockImplementation(
        function (this: PathGuard, directoryPath, maxEntries, checkAccess) {
          touched.push(directoryPath);
          return originals.listDirectoryPage.call(this, directoryPath, maxEntries, checkAccess);
        },
      ),
      vi.spyOn(PathGuard.prototype, 'openDirectoryCursor').mockImplementation(
        function (this: PathGuard, directoryPath, maxEntries, checkAccess) {
          touched.push(directoryPath);
          return originals.openDirectoryCursor.call(this, directoryPath, maxEntries, checkAccess);
        },
      ),
    ];

    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0, openFn });
    try {
      await adapter.connect(options);
      await writeFile(file, await readFile(join(FIXTURES, FIXTURE), 'utf8'), 'utf8');
      await adapter.collect();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }

    expect(opened.some((filePath) => filePath.endsWith(ROLLOUT))).toBe(true);
    expect(opened.every((filePath) => !filePath.endsWith('auth.json'))).toBe(true);
    expect(opened.every((filePath) => !filePath.endsWith('.zst'))).toBe(true);
    expect(touched.some((filePath) => filePath.endsWith(ROLLOUT))).toBe(true);
    expect(touched.every((filePath) => !filePath.endsWith('auth.json'))).toBe(true);
    expect(touched.every((filePath) => !filePath.endsWith('.zst'))).toBe(true);
    expect(adapter.getCapabilityNotes().join(' ')).toContain('.zst');
    expect(adapter.getDiagnostics().compressedSessions).toBeGreaterThan(0);
  });

  it('maps Codex update_plan snapshots to the shared plan contract', async () => {
    const home = await makeHome('codex-plan');
    const file = await emptyRollout(home);
    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: true });
    const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const planCall = (plan: Array<{ step: string; status: string }>, ordinal: number, timestamp: string) => ({
      timestamp,
      ordinal,
      type: 'response_item',
      payload: {
        type: 'function_call',
        id: `fc-plan-${ordinal}`,
        call_id: `call-plan-${ordinal}`,
        name: 'update_plan',
        arguments: JSON.stringify({ plan }),
        status: 'completed',
      },
    });

    await appendFile(file, [
      sessionMetaLine('2026-11-28T09:00:00.000Z'),
      planCall([
        { step: 'Inspect the source', status: 'completed' },
        { step: 'Apply the fix', status: 'in_progress' },
      ], 2, '2026-11-28T09:00:02.000Z'),
    ].map(jsonLine).join(''), 'utf8');
    const first = await adapter.collect();
    expect(eventsOfType(first, 'task.assigned')).toMatchObject([
      { payload: { title: 'Codex', ownerAgentId: RUNTIME_ID } },
    ]);
    expect(eventsOfType(first, 'task.started')).toMatchObject([
      {
        payload: {
          stage: 'Apply the fix',
          milestones: [
            { label: 'Inspect the source', completedAt: '2026-11-28T09:00:02.000Z' },
            { label: 'Apply the fix' },
          ],
        },
      },
    ]);

    await appendFile(file, jsonLine(planCall([
      { step: 'Inspect the source', status: 'completed' },
      { step: 'Apply the fix', status: 'completed' },
    ], 3, '2026-11-28T09:00:09.000Z')), 'utf8');
    const second = await adapter.collect();
    expect(eventsOfType(second, 'task.completed')).toMatchObject([
      {
        payload: {
          milestones: [
            { label: 'Inspect the source', completedAt: '2026-11-28T09:00:02.000Z' },
            { label: 'Apply the fix', completedAt: '2026-11-28T09:00:09.000Z' },
          ],
        },
      },
    ]);
    await adapter.disconnect();
  });

  it('re-applies a plan snapshot that returns to earlier content instead of dropping it', async () => {
    const home = await makeHome('codex-plan-aba');
    const file = await emptyRollout(home);
    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: true });
    const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const planCall = (plan: Array<{ step: string; status: string }>, ordinal: number, timestamp: string) => ({
      timestamp,
      ordinal,
      type: 'response_item',
      payload: {
        type: 'function_call',
        id: `fc-plan-${ordinal}`,
        call_id: `call-plan-${ordinal}`,
        name: 'update_plan',
        arguments: JSON.stringify({ plan }),
        status: 'completed',
      },
    });
    const planA = [
      { step: 'Inspect the source', status: 'completed' },
      { step: 'Apply the fix', status: 'in_progress' },
    ];
    const planB = [
      { step: 'Inspect the source', status: 'completed' },
      { step: 'Apply the fix', status: 'completed' },
    ];

    await appendFile(file, [
      sessionMetaLine('2026-11-28T09:00:00.000Z'),
      planCall(planA, 2, '2026-11-28T09:00:02.000Z'),
    ].map(jsonLine).join(''), 'utf8');
    await adapter.collect();
    await appendFile(file, jsonLine(planCall(planB, 3, '2026-11-28T09:00:09.000Z')), 'utf8');
    await adapter.collect();

    // A later snapshot identical to the first must update the resumed plan, not be dropped.
    await appendFile(file, jsonLine(planCall(planA, 4, '2026-11-28T09:00:20.000Z')), 'utf8');
    const resumed = await adapter.collect();
    expect(eventsOfType(resumed, 'task.started')).toMatchObject([
      {
        payload: {
          stage: 'Apply the fix',
          milestones: [
            { label: 'Inspect the source', completedAt: '2026-11-28T09:00:02.000Z' },
            { label: 'Apply the fix' },
          ],
        },
      },
    ]);
    await adapter.disconnect();
  });

  it('reports task.completed when a plan transitions to empty', async () => {
    const home = await makeHome('codex-plan-empty');
    const file = await emptyRollout(home);
    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: true });
    const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const planCall = (plan: Array<{ step: string; status: string }>, ordinal: number, timestamp: string) => ({
      timestamp,
      ordinal,
      type: 'response_item',
      payload: {
        type: 'function_call',
        id: `fc-plan-${ordinal}`,
        call_id: `call-plan-${ordinal}`,
        name: 'update_plan',
        arguments: JSON.stringify({ plan }),
        status: 'completed',
      },
    });

    await appendFile(file, [
      sessionMetaLine('2026-11-28T09:00:00.000Z'),
      planCall([
        { step: 'Inspect the source', status: 'completed' },
        { step: 'Apply the fix', status: 'in_progress' },
      ], 2, '2026-11-28T09:00:02.000Z'),
    ].map(jsonLine).join(''), 'utf8');
    await adapter.collect();

    await appendFile(file, jsonLine(planCall([], 3, '2026-11-28T09:00:09.000Z')), 'utf8');
    const cleared = await adapter.collect();
    const completed = eventsOfType(cleared, 'task.completed');
    expect(completed).toHaveLength(1);
    expect(completed[0]?.payload.milestones).toEqual([]);
    await adapter.disconnect();
  });
});

describe('parseCodexLine usage normalization', () => {
  it('reports fresh input by subtracting cached input_tokens (OpenAI semantics)', () => {
    const line = parseCodexLine({
      type: 'token_count',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: 88218,
            cached_input_tokens: 87168,
            output_tokens: 401,
            reasoning_output_tokens: 272,
            total_tokens: 88619,
          },
        },
      },
    });
    expect(line?.lastUsage).toMatchObject({
      inputTokens: 1050,
      cacheReadTokens: 87168,
      outputTokens: 401,
    });
  });
});
