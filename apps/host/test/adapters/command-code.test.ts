import { appendFile, mkdir, readdir, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createCommandCodeAdapter } from '../../src/adapters/command-code/index.js';
import { commandCodeRoots } from '../../src/adapters/command-code/paths.js';
import { cleanupTempDirs, eventsOfType, jsonLine, makeConnection, makeHome } from './support.js';

afterAll(cleanupTempDirs);

const BOUNDARY = '2026-11-28T09:00:00.000Z';
const EPOCH = Math.floor(Date.parse('2026-12-12T09:00:00.000Z') / 1000);
const STARTED_AT = new Date(EPOCH * 1000).toISOString();
const MODEL = 'deepseek/deepseek-v4.1-flash';

interface Fixture {
  home: string;
  root: string;
}

async function makeRoot(prefix: string): Promise<Fixture> {
  const home = await makeHome(prefix);
  const root = join(home, '.dsh');
  await mkdir(join(root, 'cc-runs'), { recursive: true });
  await mkdir(join(root, 'partials'), { recursive: true });
  return { home, root };
}

function eventRecord(type: string, extra: Record<string, unknown> = {}): string {
  return jsonLine({ type: 'event', event: { type, ...extra } });
}

function runName(job: string, pid = 4321): string {
  return `${job}-${EPOCH}-${pid}.jsonl`;
}

async function snapshot(directory: string): Promise<Array<{ name: string; size: number; mtimeMs: number }>> {
  const entries = await readdir(directory, { withFileTypes: true });
  const result: Array<{ name: string; size: number; mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isFile()) {
      result.push({ name: entry.name, size: -1, mtimeMs: -1 });
      continue;
    }
    const info = await stat(join(directory, entry.name));
    result.push({ name: entry.name, size: info.size, mtimeMs: info.mtimeMs });
  }
  result.sort((left, right) => left.name.localeCompare(right.name));
  return result;
}

describe('commandCodeRoots', () => {
  it('derives the two source directories from the DSH root', () => {
    expect(commandCodeRoots({ home: join('/home', 'demo'), env: {} })).toEqual([
      join('/home', 'demo', '.dsh', 'cc-runs'),
      join('/home', 'demo', '.dsh', 'partials'),
    ]);
    expect(commandCodeRoots({ env: { DSH_HOME: join('/opt', 'dsh') } })).toEqual([
      join('/opt', 'dsh', 'cc-runs'),
      join('/opt', 'dsh', 'partials'),
    ]);
  });
});

describe('CommandCodeAdapter', () => {
  it('reports a live run with model, tool calls, turns and usage', async () => {
    const { home, root } = await makeRoot('cc-live');
    const adapter = createCommandCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);

    const runFile = join(root, 'cc-runs', runName('deepseek-run'));
    await writeFile(runFile, [
      eventRecord('run_start', { sessionId: 'session-1' }),
      eventRecord('turn_start', { turnNumber: 1 }),
      eventRecord('model_request_start', { model: MODEL }),
      eventRecord('tool_queued', { toolCallId: 'call-1', toolName: 'shell', input: { command: 'SECRET-TOOL-INPUT-123' } }),
      eventRecord('tool_running', { toolCallId: 'call-1', toolName: 'shell', description: null }),
      eventRecord('tool_completed', {
        toolCallId: 'call-1', toolName: 'shell', result: ['SECRET-TOOL-RESULT-123'], deferred: false,
      }),
      eventRecord('model_request_end', {
        model: MODEL, usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1 },
        stopReason: 'tool_use',
      }),
      eventRecord('turn_end', {
        turnNumber: 1, hadToolCalls: true,
        usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1 },
      }),
      eventRecord('thinking_start', { text: 'SECRET-THINKING-123' }),
      eventRecord('text_delta', { delta: 'SECRET-DELTA-123' }),
    ].join(''), 'utf8');

    const events = await adapter.collect();

    const started = eventsOfType(events, 'agent.started');
    expect(started).toHaveLength(1);
    expect(started[0]?.payload).toMatchObject({ name: 'deepseek-run', provider: 'deepseek' });
    expect(eventsOfType(events, 'agent.status').some((event) => event.payload.model === MODEL)).toBe(true);

    const toolStarted = eventsOfType(events, 'tool.started');
    expect(toolStarted).toHaveLength(1);
    expect(toolStarted[0]?.payload).toMatchObject({ tool: 'shell', invocationId: 'call-1' });
    expect(eventsOfType(events, 'tool.completed')).toHaveLength(1);

    const usage = eventsOfType(events, 'metric.usage');
    expect(usage).toHaveLength(1);
    expect(usage[0]?.payload).toMatchObject({
      usageMode: 'delta', inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1,
      reasoningTokens: null, model: MODEL, provider: 'deepseek',
    });

    expect(adapter.getDiagnostics()).toMatchObject({ turnsReported: 1, toolCallsReported: 1, sessions: 1 });

    const runtimeSessionId = started[0]?.runtimeSessionId as string;
    const sessions = await adapter.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ id: runtimeSessionId, startedAt: STARTED_AT });
    expect(sessions[0]?.endedAt).toBeUndefined();
    expect(await adapter.getUsage(runtimeSessionId)).toMatchObject({
      usageMode: 'cumulative', inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1,
      model: MODEL, provider: 'deepseek',
    });

    for (const event of events) expect(event.containsSensitiveContent).toBe(false);
  });

  it('sums usage across multiple turns instead of overwriting it', async () => {
    const { home, root } = await makeRoot('cc-multi-turn');
    const adapter = createCommandCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);

    const runFile = join(root, 'cc-runs', runName('multi-turn'));
    await writeFile(runFile, [
      eventRecord('run_start', { sessionId: 'session-multi' }),
      eventRecord('turn_start', { turnNumber: 1 }),
      eventRecord('model_request_start', { model: MODEL }),
      eventRecord('turn_end', {
        turnNumber: 1, usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1 },
      }),
      eventRecord('turn_start', { turnNumber: 2 }),
      eventRecord('model_request_start', { model: MODEL }),
      eventRecord('turn_end', {
        turnNumber: 2, usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 1, cacheWriteTokens: 4 },
      }),
    ].join(''), 'utf8');

    const events = await adapter.collect();
    const usage = eventsOfType(events, 'metric.usage');
    expect(usage).toHaveLength(2);
    expect(usage[0]?.payload).toMatchObject({ inputTokens: 10, outputTokens: 5 });
    expect(usage[1]?.payload).toMatchObject({ inputTokens: 7, outputTokens: 3 });
    expect(adapter.getDiagnostics()).toMatchObject({ turnsReported: 2 });

    const runtimeSessionId = eventsOfType(events, 'agent.started')[0]?.runtimeSessionId as string;
    expect(await adapter.getUsage(runtimeSessionId)).toMatchObject({
      usageMode: 'cumulative', inputTokens: 17, outputTokens: 8, cacheReadTokens: 3, cacheWriteTokens: 5,
    });
  });

  it('picks up appended lines incrementally without re-emitting history', async () => {
    const { home, root } = await makeRoot('cc-incremental');
    const adapter = createCommandCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);

    const runFile = join(root, 'cc-runs', runName('incremental'));
    await writeFile(runFile, [
      eventRecord('run_start', { sessionId: 'session-2' }),
      eventRecord('turn_start', { turnNumber: 1 }),
    ].join(''), 'utf8');

    const first = await adapter.collect();
    expect(eventsOfType(first, 'agent.started')).toHaveLength(1);
    expect(eventsOfType(first, 'metric.usage')).toHaveLength(0);

    const toolLine = eventRecord('tool_queued', { toolCallId: 'call-half', toolName: 'read_file' });
    const splitAt = Math.floor(toolLine.length / 2);
    await appendFile(runFile, toolLine.slice(0, splitAt), 'utf8');
    const incomplete = await adapter.collect();
    expect(eventsOfType(incomplete, 'tool.started')).toHaveLength(0);

    await appendFile(runFile, toolLine.slice(splitAt), 'utf8');
    const completed = await adapter.collect();
    expect(eventsOfType(completed, 'tool.started')).toHaveLength(1);
    expect(eventsOfType(completed, 'tool.started')[0]?.payload).toMatchObject({ invocationId: 'call-half' });

    await appendFile(runFile, [
      eventRecord('model_request_start', { model: MODEL }),
      eventRecord('tool_queued', { toolCallId: 'call-9', toolName: 'read_file' }),
      eventRecord('tool_completed', { toolCallId: 'call-9', toolName: 'read_file' }),
      eventRecord('turn_end', {
        turnNumber: 1, hadToolCalls: true,
        usage: { inputTokens: 4, outputTokens: 2, cacheReadTokens: 1, cacheWriteTokens: 0 },
      }),
    ].join(''), 'utf8');

    const second = await adapter.collect();
    expect(eventsOfType(second, 'agent.started')).toHaveLength(0);
    expect(eventsOfType(second, 'tool.started')).toHaveLength(1);
    expect(eventsOfType(second, 'tool.completed')).toHaveLength(1);
    expect(eventsOfType(second, 'metric.usage')).toHaveLength(1);
    expect(adapter.getDiagnostics().turnsReported).toBe(1);
  });

  it('completes on a result line and does not double count its aggregate usage', async () => {
    const { home, root } = await makeRoot('cc-result');
    const adapter = createCommandCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);

    const runFile = join(root, 'cc-runs', runName('result-run'));
    await writeFile(runFile, [
      eventRecord('run_start', { sessionId: 'session-3' }),
      eventRecord('turn_start', { turnNumber: 1 }),
      eventRecord('turn_end', {
        turnNumber: 1, usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1 },
      }),
    ].join(''), 'utf8');

    const first = await adapter.collect();
    expect(eventsOfType(first, 'metric.usage')).toHaveLength(1);
    const runtimeSessionId = eventsOfType(first, 'agent.started')[0]?.runtimeSessionId as string;

    await appendFile(runFile, jsonLine({
      type: 'result',
      finalText: 'SECRET-FINAL-TEXT-123',
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2 },
    }), 'utf8');

    const second = await adapter.collect();
    const stopped = eventsOfType(second, 'agent.stopped');
    expect(stopped).toHaveLength(1);
    expect(stopped[0]?.payload).toMatchObject({ status: 'completed', name: 'result-run' });
    expect(eventsOfType(second, 'metric.usage')).toHaveLength(0);
    expect(await adapter.getUsage(runtimeSessionId)).toMatchObject({
      inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1,
    });
    const sessions = await adapter.listSessions();
    expect(sessions[0]?.endedAt).toBeDefined();
  });

  it('marks a partial file failed and ignores non-ccrun partials', async () => {
    const { home, root } = await makeRoot('cc-partials');
    const adapter = createCommandCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);

    const partial = join(root, 'partials', runName('ccrun'));
    await writeFile(partial, [
      eventRecord('run_start', { sessionId: 'session-4' }),
      eventRecord('turn_start', { turnNumber: 1 }),
    ].join(''), 'utf8');
    await writeFile(join(root, 'partials', 'notes.txt'), 'not a run\n', 'utf8');
    await writeFile(join(root, 'partials', runName('session')), eventRecord('turn_start', { turnNumber: 1 }), 'utf8');
    await writeFile(join(root, 'cc-runs', 'readme.txt'), 'ignore me\n', 'utf8');
    await writeFile(join(root, 'cc-runs', 'broken.jsonl'), 'ignore me\n', 'utf8');

    const events = await adapter.collect();
    const started = eventsOfType(events, 'agent.started');
    expect(started).toHaveLength(1);
    expect(started[0]?.payload).toMatchObject({ name: 'ccrun' });
    const stopped = eventsOfType(events, 'agent.stopped');
    expect(stopped).toHaveLength(1);
    expect(stopped[0]?.payload).toMatchObject({ status: 'failed', name: 'ccrun' });

    const sessions = await adapter.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.endedAt).toBeDefined();
  }, 30_000);

  it('keeps metadata from a partial run and only then marks it failed', async () => {
    const { home, root } = await makeRoot('cc-partial-metadata');
    const adapter = createCommandCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);

    const partial = join(root, 'partials', runName('ccrun'));
    await writeFile(partial, [
      eventRecord('run_start', { sessionId: 'session-partial' }),
      eventRecord('turn_start', { turnNumber: 1 }),
      eventRecord('model_request_start', { model: MODEL }),
      eventRecord('tool_running', { toolCallId: 'call-p1', toolName: 'shell' }),
      eventRecord('tool_completed', { toolCallId: 'call-p1', toolName: 'shell' }),
      eventRecord('turn_end', {
        turnNumber: 1, hadToolCalls: true,
        usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 1, cacheWriteTokens: 2 },
      }),
    ].join(''), 'utf8');

    const events = await adapter.collect();
    const started = eventsOfType(events, 'agent.started');
    expect(started).toHaveLength(1);
    expect(eventsOfType(events, 'agent.status').some((event) => event.payload.model === MODEL)).toBe(true);
    expect(eventsOfType(events, 'tool.started')).toHaveLength(1);
    expect(eventsOfType(events, 'tool.completed')).toHaveLength(1);

    const usage = eventsOfType(events, 'metric.usage');
    expect(usage).toHaveLength(1);
    expect(usage[0]?.payload).toMatchObject({
      inputTokens: 7, outputTokens: 3, cacheReadTokens: 1, cacheWriteTokens: 2, model: MODEL,
    });
    expect(adapter.getDiagnostics()).toMatchObject({ turnsReported: 1, toolCallsReported: 1 });

    const stopped = eventsOfType(events, 'agent.stopped');
    expect(stopped).toHaveLength(1);
    expect(stopped[0]?.payload).toMatchObject({ status: 'failed', name: 'ccrun' });

    const runtimeSessionId = started[0]?.runtimeSessionId as string;
    expect(await adapter.getUsage(runtimeSessionId)).toMatchObject({
      usageMode: 'cumulative', inputTokens: 7, outputTokens: 3, cacheReadTokens: 1, cacheWriteTokens: 2,
    });
  }, 30_000);

  it('does not count known-but-ignored event types as invalid', async () => {
    const { home, root } = await makeRoot('cc-ignored');
    const adapter = createCommandCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);

    const runFile = join(root, 'cc-runs', runName('ignored-run'));
    const lines = [eventRecord('run_start', { sessionId: 'session-ignored' })];
    for (let index = 0; index < 50; index++) {
      lines.push(eventRecord('thinking_delta', { text: `SECRET-THINKING-${index}` }));
    }
    await writeFile(runFile, lines.join(''), 'utf8');

    const events = await adapter.collect();
    expect(eventsOfType(events, 'agent.started')).toHaveLength(1);
    const diagnostics = adapter.getDiagnostics();
    expect(diagnostics.invalidLines).toBe(0);
    expect(diagnostics.ignoredLines).toBe(50);

    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('SECRET-THINKING-');
    for (const event of events) expect(event.containsSensitiveContent).toBe(false);
  }, 30_000);

  it('never starts a partial after it ended', async () => {
    const { home, root } = await makeRoot('cc-partial-time');
    const adapter = createCommandCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);

    // The name epoch is the move time; the last write (mtime) is earlier.
    const movedMs = Date.now();
    const moveEpoch = Math.floor(movedMs / 1000);
    const writtenMs = movedMs - 60_000;
    const partial = join(root, 'partials', `ccrun-${moveEpoch}-77.jsonl`);
    await writeFile(partial, eventRecord('run_start', { sessionId: 'session-time' }), 'utf8');
    await utimes(partial, new Date(writtenMs), new Date(writtenMs));

    const events = await adapter.collect();
    expect(eventsOfType(events, 'agent.stopped')[0]?.payload).toMatchObject({ status: 'failed' });
    const sessions = await adapter.listSessions();
    expect(sessions).toHaveLength(1);
    const session = sessions[0];
    expect(session?.endedAt).toBeDefined();
    expect(Date.parse(session?.startedAt ?? '')).toBeLessThanOrEqual(Date.parse(session?.endedAt ?? ''));
  }, 30_000);

  it('skips non-JSON, malformed and oversized lines', async () => {
    const { home, root } = await makeRoot('cc-garbage');
    const adapter = createCommandCodeAdapter({
      homeDir: home, discoveryIntervalMs: 0, chunkBytes: 2 * 1024 * 1024,
    });
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);

    const runFile = join(root, 'cc-runs', runName('garbage-run'));
    await writeFile(runFile, [
      'this is not json\n',
      '{"type":"event","event":[1,2,3]}\n',
      '{"type":"event"}\n',
      `${'x'.repeat(1_100_000)}\n`,
      eventRecord('run_start', { sessionId: 'session-5' }),
      eventRecord('turn_start', { turnNumber: 1 }),
    ].join(''), 'utf8');

    const events = await adapter.collect();
    expect(eventsOfType(events, 'agent.started')).toHaveLength(1);
    expect(adapter.getDiagnostics().invalidLines).toBeGreaterThan(0);
  }, 30_000);

  it('skips a valid JSON line over the line cap while processing the following record', async () => {
    const { home, root } = await makeRoot('cc-oversize-line');
    const adapter = createCommandCodeAdapter({
      homeDir: home, discoveryIntervalMs: 0, chunkBytes: 2 * 1024 * 1024,
    });
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);

    const runFile = join(root, 'cc-runs', runName('oversize-run'));
    const oversized = jsonLine({
      type: 'event',
      event: {
        type: 'turn_end', turnNumber: 1, padding: 'x'.repeat(1024 * 1024 + 1),
        usage: { inputTokens: 999, outputTokens: 999, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    });
    await writeFile(runFile, [
      oversized,
      eventRecord('run_start', { sessionId: 'session-oversize' }),
      eventRecord('turn_end', {
        turnNumber: 2, usage: { inputTokens: 4, outputTokens: 2, cacheReadTokens: 1, cacheWriteTokens: 0 },
      }),
    ].join(''), 'utf8');

    const events = await adapter.collect();
    expect(eventsOfType(events, 'agent.started')).toHaveLength(1);
    const usage = eventsOfType(events, 'metric.usage');
    expect(usage).toHaveLength(1);
    expect(usage[0]?.payload).toMatchObject({ inputTokens: 4, outputTokens: 2 });
    expect(adapter.getDiagnostics().invalidLines).toBeGreaterThan(0);
  }, 30_000);

  it('never copies prompt, thinking, delta, tool input or tool output text into events', async () => {
    const { home, root } = await makeRoot('cc-privacy');
    const adapter = createCommandCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);

    const secrets = [
      'SECRET-FINAL-TEXT-123', 'SECRET-TEXT-123', 'SECRET-CONTENT-123', 'SECRET-THINKING-123',
      'SECRET-TOOL-INPUT-123', 'SECRET-TOOL-RESULT-123', 'SECRET-PARTIAL-123', 'SECRET-DESCRIPTION-123',
      'SECRET-DELTA-123',
    ];
    const runFile = join(root, 'cc-runs', runName('privacy-run'));
    await writeFile(runFile, [
      eventRecord('run_start', { sessionId: 'session-6' }),
      eventRecord('thinking_start', { text: 'SECRET-THINKING-123' }),
      eventRecord('text_delta', { delta: 'SECRET-DELTA-123', text: 'SECRET-TEXT-123', content: 'SECRET-CONTENT-123' }),
      eventRecord('tool_queued', {
        toolCallId: 'call-p', toolName: 'shell',
        input: { command: 'SECRET-TOOL-INPUT-123' }, description: 'SECRET-DESCRIPTION-123',
      }),
      eventRecord('tool_completed', { toolCallId: 'call-p', toolName: 'shell', result: ['SECRET-TOOL-RESULT-123'] }),
      eventRecord('turn_end', {
        turnNumber: 1, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }),
      jsonLine({
        type: 'result',
        finalText: 'SECRET-FINAL-TEXT-123',
        partial: 'SECRET-PARTIAL-123',
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0 },
      }),
    ].join(''), 'utf8');

    const events = await adapter.collect();
    expect(events.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(events);
    for (const secret of secrets) expect(serialized).not.toContain(secret);
    for (const event of events) expect(event.containsSensitiveContent).toBe(false);
  });

  it('resolves when a source directory is missing', async () => {
    const home = await makeHome('cc-missing-dir');
    const root = join(home, '.dsh');
    // Only cc-runs exists; partials is absent.
    await mkdir(join(root, 'cc-runs'), { recursive: true });
    const adapter = createCommandCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);

    const events = await adapter.collect();
    expect(eventsOfType(events, 'agent.started')).toHaveLength(0);
    expect(eventsOfType(events, 'metric.usage')).toHaveLength(0);
    await expect(adapter.listSessions()).resolves.toHaveLength(0);
  });

  it('never writes to or renames anything in the source directories', async () => {
    const { home, root } = await makeRoot('cc-readonly');
    const runFile = join(root, 'cc-runs', runName('readonly-run'));
    await writeFile(runFile, [
      eventRecord('run_start', { sessionId: 'session-7' }),
      eventRecord('turn_start', { turnNumber: 1 }),
      eventRecord('turn_end', {
        turnNumber: 1, usage: { inputTokens: 2, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }),
    ].join(''), 'utf8');
    await writeFile(join(root, 'partials', runName('ccrun')), eventRecord('turn_start', {}), 'utf8');

    const runsBefore = await snapshot(join(root, 'cc-runs'));
    const partialsBefore = await snapshot(join(root, 'partials'));

    const adapter = createCommandCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);
    const events = await adapter.collect();
    // Both the pre-existing run file and the pre-existing partial are ingested at startup.
    expect(eventsOfType(events, 'agent.started').map((event) => event.payload.name))
      .toEqual(expect.arrayContaining(['readonly-run', 'ccrun']));
    expect(eventsOfType(events, 'agent.stopped').some((event) => event.payload.status === 'failed')).toBe(true);
    await adapter.collect();
    await adapter.disconnect();

    expect(await snapshot(join(root, 'cc-runs'))).toEqual(runsBefore);
    expect(await snapshot(join(root, 'partials'))).toEqual(partialsBefore);
  });
});
