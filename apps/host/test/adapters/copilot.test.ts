import { createHash } from 'node:crypto';
import { renameSync } from 'node:fs';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { AdapterEvent } from '@aidash/contracts';
import { createCopilotAdapter } from '../../src/adapters/copilot/index.js';
import { isLinkedDirectory } from '../../src/adapters/copilot/links.js';
import { copilotRoots } from '../../src/adapters/copilot/paths.js';
import {
  cleanupTempDirs, copyFixture, ensureFile, eventsOfType, FIXTURES, jsonLine, makeConnection, makeHome,
} from './support.js';

afterAll(cleanupTempDirs);

function opaque(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

const SESSION_ID = '33333333-3333-3333-3333-333333333333';
const SESSION_ID_2 = '44444444-4444-4444-4444-444444444444';
const SESSION_ID_3 = 'session-directory-name-5';
const SESSION_HASH = opaque(SESSION_ID);
const SESSION_HASH_2 = opaque(SESSION_ID_2);
const SESSION_HASH_3 = opaque(SESSION_ID_3);
const RUNTIME_ID = `copilot:conn-test:${SESSION_HASH}`;
const RUNTIME_ID_2 = `copilot:conn-test:${SESSION_HASH_2}`;
const BOUNDARY = '2026-11-28T09:00:00.000Z';
const MAIN_FIXTURE = 'copilot/session-main/events.jsonl';
const CUMULATIVE_FIXTURE = 'copilot/session-cumulative/events.jsonl';

async function fixtureText(relativePath: string): Promise<string> {
  return readFile(join(FIXTURES, relativePath), 'utf8');
}

async function emptySessionFile(home: string, sessionId: string): Promise<string> {
  const file = join(home, '.copilot', 'session-state', sessionId, 'events.jsonl');
  await mkdir(join(home, '.copilot', 'session-state', sessionId), { recursive: true });
  await ensureFile(file);
  return file;
}

function usageLine(id: string, inputTokens: number, outputTokens: number, timestamp: string): Record<string, unknown> {
  return {
    type: 'assistant.usage',
    data: { model: 'claude-sonnet-4.5', inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0 },
    id,
    timestamp,
    parentId: null,
  };
}

describe('copilotRoots', () => {
  it('returns only the session-state candidate on every platform', () => {
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      expect(copilotRoots({ home: join('/home', 'demo'), platform, env: {} }))
        .toEqual([join('/home', 'demo', '.copilot', 'session-state')]);
    }
    expect(copilotRoots({ home: join('/home', 'demo'), env: { COPILOT_HOME: join('/opt', 'copilot') } }))
      .toEqual([join('/opt', 'copilot', 'session-state')]);
    // Credentials and config live one level up and must never be a read root.
    expect(copilotRoots({ home: join('/home', 'demo'), env: {} })[0]).not.toBe(join('/home', 'demo', '.copilot'));
  });
});

describe('CopilotAdapter', () => {
  it('detects present and absent session-state directories', async () => {
    const home = await makeHome('copilot-detect');
    const adapter = createCopilotAdapter({ homeDir: home });
    const controller = new AbortController();

    expect(await adapter.detect(controller.signal)).toMatchObject({ detected: false, permissionRequired: false });

    await mkdir(join(home, '.copilot', 'session-state'), { recursive: true });
    expect(await adapter.detect(controller.signal)).toMatchObject({ detected: true, permissionRequired: false });
  });

  it('backfills usage, model, tools and session lifecycle from events.jsonl', async () => {
    const home = await makeHome('copilot-main');
    await emptySessionFile(home, SESSION_ID);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCopilotAdapter({ homeDir: home, discoveryIntervalMs: 0 });

    await adapter.connect(options);
    await copyFixture(home, join('.copilot', 'session-state', SESSION_ID, 'events.jsonl'), MAIN_FIXTURE);
    const events = await adapter.collect();

    const usage = eventsOfType(events, 'metric.usage');
    expect(usage).toHaveLength(2);
    expect(usage.every((event) => event.payload.usageMode === 'delta')).toBe(true);
    expect(usage[0]?.payload).toMatchObject({
      usageMode: 'delta',
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 3,
      cacheWriteTokens: 2,
      reasoningTokens: null,
      usageKey: 'evt-usage-1',
      model: 'claude-sonnet-4.5',
      provider: 'github',
    });
    expect(usage[1]?.payload).toMatchObject({ usageKey: 'evt-usage-2', inputTokens: 20, outputTokens: 6 });

    const started = eventsOfType(events, 'agent.started');
    expect(started).toHaveLength(1);
    expect(started[0]?.payload).toMatchObject({ status: 'active', name: 'GitHub Copilot CLI', model: 'claude-sonnet-4.5' });
    expect(eventsOfType(events, 'agent.stopped')).toHaveLength(1);
    expect(eventsOfType(events, 'agent.stopped')[0]?.payload.status).toBe('completed');

    const context = eventsOfType(events, 'metric.context');
    expect(context).toHaveLength(1);
    expect(context[0]).toMatchObject({ quality: 'derived', payload: { usedTokens: 4200, maxTokens: null } });

    const toolStarted = eventsOfType(events, 'tool.started');
    const toolCompleted = eventsOfType(events, 'tool.completed');
    expect(toolStarted).toHaveLength(1);
    expect(toolStarted[0]?.payload).toMatchObject({ tool: 'bash', invocationId: 'evt-tool-start-1' });
    expect(toolCompleted).toHaveLength(1);
    expect(toolCompleted[0]?.payload).toMatchObject({ invocationId: 'evt-tool-start-1' });
    expect(toolCompleted[0]?.payload.durationMs).toBe(3000);

    for (const event of events) expect(event.containsSensitiveContent).toBe(false);

    const sessions = await adapter.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      id: RUNTIME_ID,
      sourceSessionId: SESSION_HASH,
      startedAt: '2026-11-28T10:00:00.000Z',
      endedAt: '2026-11-28T10:00:12.000Z',
      lastObservedAt: '2026-11-28T10:00:12.000Z',
    });
    expect(sessions[0]?.projectId).toBeDefined();

    const totals = await adapter.getUsage(RUNTIME_ID);
    expect(totals).toMatchObject({
      usageMode: 'cumulative',
      inputTokens: 30,
      outputTokens: 11,
      cacheReadTokens: 4,
      cacheWriteTokens: 2,
      model: 'claude-sonnet-4.5',
      provider: 'github',
    });

    expect(adapter.getCapabilities()).toMatchObject({
      sessions: true,
      messageContents: true,
      tokenTotals: true,
      toolCalls: true,
      status: true,
      contextCapacity: false,
      costs: false,
      quota: false,
      messageMetadata: false,
    });
    expect(adapter.getDiagnostics().sourceVersion).toBe('0.0.353');

    expect(await adapter.collect()).toHaveLength(0);
  });

  it('uses shutdown modelMetrics only when the session reported no assistant.usage', async () => {
    const home = await makeHome('copilot-cumulative');
    await emptySessionFile(home, SESSION_ID_2);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCopilotAdapter({ homeDir: home, discoveryIntervalMs: 0 });

    await adapter.connect(options);
    await copyFixture(home, join('.copilot', 'session-state', SESSION_ID_2, 'events.jsonl'), CUMULATIVE_FIXTURE);
    const events = await adapter.collect();

    const usage = eventsOfType(events, 'metric.usage');
    expect(usage).toHaveLength(2);
    expect(usage.every((event) => event.payload.usageMode === 'cumulative')).toBe(true);
    expect(usage.map((event) => event.payload.usageKey))
      .toEqual([`${SESSION_HASH_2}:model-a`, `${SESSION_HASH_2}:model-b`]);
    expect(usage[0]?.payload).toMatchObject({
      inputTokens: 100, outputTokens: 40, cacheReadTokens: 5, cacheWriteTokens: 0, model: 'model-a',
    });
    expect(usage[1]?.payload).toMatchObject({
      inputTokens: 50, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 3, model: 'model-b',
    });
    expect(eventsOfType(events, 'agent.stopped')).toHaveLength(1);

    expect(await adapter.getUsage(RUNTIME_ID_2)).toMatchObject({
      usageMode: 'cumulative',
      inputTokens: 150,
      outputTokens: 50,
      cacheReadTokens: 5,
      cacheWriteTokens: 3,
      model: 'gpt-5',
    });

    expect(await adapter.collect()).toHaveLength(0);
  });

  it('T13 never ingests pre-boundary lines and seeds existing files at EOF', async () => {
    const home = await makeHome('copilot-boundary');
    const file = join(home, '.copilot', 'session-state', SESSION_ID, 'events.jsonl');
    await mkdir(join(home, '.copilot', 'session-state', SESSION_ID), { recursive: true });
    await writeFile(file, await fixtureText(MAIN_FIXTURE), 'utf8');

    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCopilotAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    expect(await adapter.collect()).toHaveLength(0);

    await appendFile(file, jsonLine(usageLine('evt-old', 1, 1, '2026-11-28T08:00:00.000Z')), 'utf8');
    expect(await adapter.collect()).toHaveLength(0);

    await appendFile(file, jsonLine(usageLine('evt-late', 7, 4, '2026-11-28T10:30:00.000Z')), 'utf8');
    const events = await adapter.collect();
    const usage = eventsOfType(events, 'metric.usage');
    expect(usage).toHaveLength(1);
    expect(usage[0]?.payload.usageKey).toBe('evt-late');
    expect(adapter.getDiagnostics().outOfBoundaryLines).toBeGreaterThan(0);
  });

  it('resumes after truncation without double-counting and survives malformed lines', async () => {
    const home = await makeHome('copilot-truncate');
    const file = await emptySessionFile(home, SESSION_ID);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCopilotAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    await copyFixture(home, join('.copilot', 'session-state', SESSION_ID, 'events.jsonl'), MAIN_FIXTURE);
    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(2);

    const text = await fixtureText(MAIN_FIXTURE);
    const firstLine = `${text.split('\n')[0] ?? ''}\n`;
    await writeFile(file, firstLine, 'utf8');
    const afterTruncation = await adapter.collect();
    expect(eventsOfType(afterTruncation, 'metric.usage')).toHaveLength(0);
    expect(eventsOfType(afterTruncation, 'agent.started')).toHaveLength(0);

    await appendFile(file, '{ this is not json\n', 'utf8');
    await expect(adapter.collect()).resolves.toHaveLength(0);

    await appendFile(file, jsonLine(usageLine('evt-truncate-1', 40, 9, '2026-11-28T10:00:20.000Z')), 'utf8');
    const resumed = eventsOfType(await adapter.collect(), 'metric.usage');
    expect(resumed).toHaveLength(1);
    expect(resumed[0]?.payload.usageKey).toBe('evt-truncate-1');

    expect(await adapter.getUsage(RUNTIME_ID)).toMatchObject({ inputTokens: 70, outputTokens: 20 });
  });

  it('keeps prompt, system and response text only in the opt-in bounded buffer', async () => {
    const home = await makeHome('copilot-content');
    await emptySessionFile(home, SESSION_ID);
    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: true });
    const adapter = createCopilotAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    await copyFixture(home, join('.copilot', 'session-state', SESSION_ID, 'events.jsonl'), MAIN_FIXTURE);
    const events: readonly AdapterEvent[] = await adapter.collect();
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('Synthetic prompt for copilot fixture.');
    expect(serialized).not.toContain('Synthetic system context line.');
    expect(serialized).not.toContain('Synthetic answer from copilot fixture.');
    for (const event of events) expect(event.containsSensitiveContent).toBe(false);

    const page = await adapter.getMessageHistory(RUNTIME_ID, null, 50);
    expect(page.availability).toBe('available');
    expect(page.messages.map((message) => message.kind)).toEqual(['prompt', 'prompt', 'response']);
    expect(page.messages[0]?.text).toBe('Synthetic prompt for copilot fixture.');
    expect(page.messages[1]?.text).toBe('Synthetic system context line.');
    expect(page.messages[2]?.text).toBe('Synthetic answer from copilot fixture.');

    const disabledHome = await makeHome('copilot-no-content');
    await emptySessionFile(disabledHome, SESSION_ID);
    const disabled = makeConnection({ startedAt: BOUNDARY });
    const capturedOff = createCopilotAdapter({ homeDir: disabledHome, discoveryIntervalMs: 0 });
    await capturedOff.connect(disabled.options);
    await copyFixture(disabledHome, join('.copilot', 'session-state', SESSION_ID, 'events.jsonl'), MAIN_FIXTURE);
    // Distinct names from the capture-on case above: this `it` body already binds
    // `events`/`serialized` to the capture-on collect.
    const disabledEvents: readonly AdapterEvent[] = await capturedOff.collect();

    const disabledSerialized = JSON.stringify(disabledEvents);
    expect(disabledSerialized).not.toContain('Synthetic prompt for copilot fixture.');
    expect(disabledSerialized).not.toContain('Synthetic system context line.');
    expect(disabledSerialized).not.toContain('Synthetic answer from copilot fixture.');
    expect(await capturedOff.getMessageHistory(RUNTIME_ID, null, 50))
      .toMatchObject({ messages: [], availability: 'capture_disabled' });
  });

  it('skips garbage and oversize lines without stalling the tail', async () => {
    const home = await makeHome('copilot-oversize');
    const file = await emptySessionFile(home, SESSION_ID);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCopilotAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    await appendFile(
      file,
      `{ this is not json\n42\n${jsonLine(usageLine('evt-garbage-1', 1, 1, '2026-11-28T10:00:00.000Z'))}`,
      'utf8',
    );
    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(1);
    expect(adapter.getDiagnostics().invalidLines).toBeGreaterThan(0);

    // Larger than the tailer's bounded partial-line buffer (1 MiB) so the line
    // is dropped instead of being buffered whole.
    const oversize = JSON.stringify({
      type: 'user.message',
      data: { content: 'x'.repeat(2_097_152) },
      id: 'evt-oversize',
      timestamp: '2026-11-28T10:00:01.000Z',
      parentId: null,
    });
    await appendFile(
      file,
      `${oversize}\n${jsonLine(usageLine('evt-after-oversize', 2, 2, '2026-11-28T10:00:02.000Z'))}`,
      'utf8',
    );

    let usage: Array<Extract<AdapterEvent, { type: 'metric.usage' }>> = [];
    for (let attempt = 0; attempt < 12; attempt++) {
      usage = eventsOfType(await adapter.collect(), 'metric.usage');
      if (usage.length > 0) break;
    }
    expect(usage).toHaveLength(1);
    expect(usage[0]?.payload.usageKey).toBe('evt-after-oversize');
  }, 30_000);

  it('skips a single line larger than the 1 MiB cap even when one read contains it', async () => {
    const home = await makeHome('copilot-huge-line');
    const file = await emptySessionFile(home, SESSION_ID);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCopilotAdapter({
      homeDir: home, discoveryIntervalMs: 0, chunkBytes: 2 * 1024 * 1024,
    });
    await adapter.connect(options);

    // One valid usage line whose serialized size exceeds the partial-line cap but
    // still fits inside a single configured read chunk.
    const huge = `${JSON.stringify({
      type: 'assistant.usage',
      data: { model: 'model-huge', inputTokens: 999, outputTokens: 1, padding: 'x'.repeat(1024 * 1024 + 16) },
      id: 'evt-huge',
      timestamp: '2026-11-28T10:00:00.000Z',
      parentId: null,
    })}\n`;
    expect(huge.length).toBeGreaterThan(1024 * 1024);
    await appendFile(file, `${huge}${jsonLine(usageLine('evt-small', 3, 2, '2026-11-28T10:00:01.000Z'))}`, 'utf8');

    const usage = eventsOfType(await adapter.collect(), 'metric.usage');
    expect(usage.map((event) => event.payload.usageKey)).toEqual(['evt-small']);
  });

  it('buffers a truncated last line, skips a malformed middle line, and survives an empty file', async () => {
    const home = await makeHome('copilot-truncated-edge');
    const file = await emptySessionFile(home, SESSION_ID);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCopilotAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    // Empty file: nothing to emit and no failure.
    await expect(adapter.collect()).resolves.toHaveLength(0);

    const first = jsonLine(usageLine('evt-first', 4, 2, '2026-11-28T10:00:00.000Z'));
    const last = jsonLine(usageLine('evt-last', 6, 3, '2026-11-28T10:00:02.000Z')).trimEnd();
    await appendFile(file, `${first}{ this is not json\n${last.slice(0, 10)}`, 'utf8');

    const beforeTail = eventsOfType(await adapter.collect(), 'metric.usage');
    expect(beforeTail.map((event) => event.payload.usageKey)).toEqual(['evt-first']);

    await appendFile(file, `${last.slice(10)}\n`, 'utf8');
    const afterTail = eventsOfType(await adapter.collect(), 'metric.usage');
    expect(afterTail.map((event) => event.payload.usageKey)).toEqual(['evt-last']);
  });

  it('resumes from zero when the events file is replaced', async () => {
    const home = await makeHome('copilot-replaced');
    const file = await emptySessionFile(home, SESSION_ID);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCopilotAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    await appendFile(file, jsonLine(usageLine('evt-original-session-line', 1, 1, '2026-11-28T10:00:00.000Z')), 'utf8');
    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(1);

    // A rewritten file with a smaller size is treated as a fresh generation.
    await writeFile(file, jsonLine(usageLine('evt-replaced', 2, 2, '2026-11-28T10:00:01.000Z')), 'utf8');
    const replaced = eventsOfType(await adapter.collect(), 'metric.usage');
    expect(replaced.map((event) => event.payload.usageKey)).toEqual(['evt-replaced']);
  });

  it('tails a larger replacement from byte zero when the events file is atomically rotated', async () => {
    const home = await makeHome('copilot-rotated');
    const file = await emptySessionFile(home, SESSION_ID);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCopilotAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    await appendFile(file, jsonLine(usageLine('evt-before-rotate', 1, 1, '2026-11-28T10:00:00.000Z')), 'utf8');
    expect(eventsOfType(await adapter.collect(), 'metric.usage').map((event) => event.payload.usageKey))
      .toEqual(['evt-before-rotate']);

    // Rotation replaces the inode with a larger file: the size heuristic cannot see it,
    // so only identity detection can restart the tail at offset 0.
    const staging = join(home, '.copilot', 'session-state', SESSION_ID, 'events.new.jsonl');
    await writeFile(
      staging,
      jsonLine(usageLine('evt-rotated-a', 2, 2, '2026-11-28T10:00:01.000Z'))
      + jsonLine(usageLine('evt-rotated-b', 3, 3, '2026-11-28T10:00:02.000Z')),
      'utf8',
    );
    renameSync(staging, file);

    const rotated = eventsOfType(await adapter.collect(), 'metric.usage');
    expect(rotated.map((event) => event.payload.usageKey)).toEqual(['evt-rotated-a', 'evt-rotated-b']);
  });

  it('keeps unicode model and session labels intact', async () => {
    const home = await makeHome('copilot-unicode');
    const file = await emptySessionFile(home, 'sessión-日本語-🚀');
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCopilotAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    await appendFile(file, jsonLine({
      type: 'assistant.usage',
      data: { model: 'modèle-日本語-🚀', inputTokens: 5, outputTokens: 2 },
      id: 'evt-unicode',
      timestamp: '2026-11-28T10:00:00.000Z',
      parentId: null,
    }), 'utf8');

    const usage = eventsOfType(await adapter.collect(), 'metric.usage');
    expect(usage[0]?.payload.model).toBe('modèle-日本語-🚀');
    expect(await adapter.getUsage(`copilot:conn-test:${opaque('sessión-日本語-🚀')}`)).toMatchObject({
      inputTokens: 5, model: 'modèle-日本語-🚀',
    });
  });

  it('maps session errors to fixed reason codes and never publishes error text', async () => {
    const home = await makeHome('copilot-errors');
    const file = await emptySessionFile(home, SESSION_ID);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCopilotAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const secret = 'quota exceeded for user@example.com';
    const cases: Array<{ statusCode: number | null; reason: string }> = [
      { statusCode: 429, reason: 'rate_limited' },
      { statusCode: 401, reason: 'auth' },
      { statusCode: 500, reason: 'server' },
      { statusCode: 418, reason: 'client' },
      { statusCode: null, reason: 'error' },
    ];
    const lines = cases.map((item, index) => jsonLine({
      type: 'session.error',
      data: { errorType: secret, ...(item.statusCode === null ? {} : { statusCode: item.statusCode }) },
      id: `evt-error-${index}`,
      timestamp: new Date(Date.parse('2026-11-28T10:00:00.000Z') + index * 1000).toISOString(),
      parentId: null,
    })).join('');
    await appendFile(file, lines, 'utf8');

    const events = await adapter.collect();
    expect(eventsOfType(events, 'adapter.health').map((event) => event.payload.reason))
      .toEqual(cases.map((item) => item.reason));
    expect(JSON.stringify(events)).not.toContain(secret);
  });

  it('keeps usage mode across session eviction and suppresses unknown shutdown fallback', async () => {
    const home = await makeHome('copilot-evict');
    const file = await emptySessionFile(home, SESSION_ID);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCopilotAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const starts: string[] = [];
    for (let index = 0; index < 260; index++) {
      starts.push(jsonLine({
        type: 'session.start',
        data: {
          sessionId: `session-${index}`,
          startTime: '2026-11-28T10:00:00.000Z',
          copilotVersion: '0.0.353',
        },
        id: `evt-start-${index}`,
        timestamp: '2026-11-28T10:00:00.000Z',
        parentId: null,
      }));
      if (index === 1) {
        starts.push(jsonLine({
          type: 'assistant.usage',
          data: { inputTokens: 4, outputTokens: 2 },
          id: 'evt-delta-1',
          timestamp: '2026-11-28T10:00:01.000Z',
          parentId: null,
        }));
      }
    }
    await appendFile(file, starts.join(''), 'utf8');
    await adapter.collect();

    // session-0 metadata was evicted; its usage mode is unknown, so a shutdown
    // must not fall back to lifetime modelMetrics.
    await appendFile(file, jsonLine({
      type: 'session.shutdown',
      data: {
        sessionId: 'session-0',
        sessionStartTime: '2026-11-28T10:00:00.000Z',
        modelMetrics: { 'model-a': { usage: { inputTokens: 999, outputTokens: 999 } } },
      },
      id: 'evt-shutdown-0',
      timestamp: '2026-11-28T10:00:05.000Z',
      parentId: null,
    }) + jsonLine({
      type: 'session.shutdown',
      data: {
        sessionId: 'session-1',
        sessionStartTime: '2026-11-28T10:00:00.000Z',
        modelMetrics: { 'model-a': { usage: { inputTokens: 999, outputTokens: 999 } } },
      },
      id: 'evt-shutdown-1',
      timestamp: '2026-11-28T10:00:06.000Z',
      parentId: null,
    }), 'utf8');

    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(0);
  });

  it('uses shutdown modelMetrics only for a full-file read of a session that began after the boundary', async () => {
    const home = await makeHome('copilot-shutdown-pre');
    const file = await emptySessionFile(home, SESSION_ID);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCopilotAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    await appendFile(file, jsonLine({
      type: 'session.shutdown',
      data: {
        sessionId: SESSION_ID,
        sessionStartTime: '2026-11-28T08:30:00.000Z',
        modelMetrics: { 'model-a': { usage: { inputTokens: 100, outputTokens: 40 } } },
      },
      id: 'evt-shutdown-pre',
      timestamp: '2026-11-28T10:00:00.000Z',
      parentId: null,
    }), 'utf8');
    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(0);

    // Without a session.start/sessionStartTime there is no proof the session
    // began after the boundary, so lifetime totals are not used.
    const unknownHome = await makeHome('copilot-shutdown-unknown-start');
    const unknownFile = await emptySessionFile(unknownHome, SESSION_ID_3);
    const unknown = createCopilotAdapter({ homeDir: unknownHome, discoveryIntervalMs: 0 });
    await unknown.connect(makeConnection({ startedAt: BOUNDARY }).options);
    await appendFile(unknownFile, jsonLine({
      type: 'session.shutdown',
      data: {
        sessionId: SESSION_ID_3,
        modelMetrics: { 'model-a': { usage: { inputTokens: 100, outputTokens: 40 } } },
      },
      id: 'evt-shutdown-unknown-start',
      timestamp: '2026-11-28T10:00:00.000Z',
      parentId: null,
    }), 'utf8');
    expect(eventsOfType(await unknown.collect(), 'metric.usage')).toHaveLength(0);

    // An EOF-seeded file hides earlier assistant.usage rows, so its shutdown
    // totals include pre-boundary usage and must be skipped.
    const seededHome = await makeHome('copilot-shutdown-eof');
    const seededFile = join(seededHome, '.copilot', 'session-state', SESSION_ID_2, 'events.jsonl');
    await mkdir(join(seededHome, '.copilot', 'session-state', SESSION_ID_2), { recursive: true });
    await writeFile(
      seededFile,
      jsonLine({
        type: 'session.start',
        data: { sessionId: SESSION_ID_2, startTime: '2026-11-28T10:00:00.000Z' },
        id: 'evt-seed-start',
        timestamp: '2026-11-28T10:00:00.000Z',
        parentId: null,
      }) + jsonLine(usageLine('evt-seed-usage', 5, 5, '2026-11-28T10:00:01.000Z')),
      'utf8',
    );
    const seeded = createCopilotAdapter({ homeDir: seededHome, discoveryIntervalMs: 0 });
    await seeded.connect(makeConnection({ startedAt: BOUNDARY }).options);
    await appendFile(seededFile, jsonLine({
      type: 'session.shutdown',
      data: {
        sessionId: SESSION_ID_2,
        sessionStartTime: '2026-11-28T10:00:00.000Z',
        modelMetrics: { 'model-a': { usage: { inputTokens: 100, outputTokens: 40 } } },
      },
      id: 'evt-shutdown-eof',
      timestamp: '2026-11-28T10:05:00.000Z',
      parentId: null,
    }), 'utf8');

    expect(eventsOfType(await seeded.collect(), 'metric.usage')).toHaveLength(0);
  });

  it('never treats a resume time as the session start for shutdown usage', async () => {
    const home = await makeHome('copilot-resume-boundary');
    const file = await emptySessionFile(home, SESSION_ID);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCopilotAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    // Original start before the boundary but resumed after it: the lifetime
    // totals still include pre-boundary usage, so they must not be admitted.
    await appendFile(file, jsonLine({
      type: 'session.resume',
      data: { sessionId: SESSION_ID, resumeTime: '2026-11-28T10:05:00.000Z' },
      id: 'evt-resume-1',
      timestamp: '2026-11-28T10:05:00.000Z',
      parentId: null,
    }) + jsonLine({
      type: 'session.shutdown',
      data: {
        sessionId: SESSION_ID,
        sessionStartTime: '2026-11-28T08:30:00.000Z',
        resumeTime: '2026-11-28T10:05:00.000Z',
        modelMetrics: { 'model-a': { usage: { inputTokens: 100, outputTokens: 40 } } },
      },
      id: 'evt-shutdown-resumed',
      timestamp: '2026-11-28T10:06:00.000Z',
      parentId: null,
    }), 'utf8');

    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(0);
    expect(await adapter.getUsage(RUNTIME_ID)).toBeNull();
    // The reported start stays the original one; the resume time is never it.
    expect((await adapter.listSessions())[0]?.startedAt).toBe('2026-11-28T08:30:00.000Z');

    // A session known only through a resume time has no original start at all.
    const resumeOnlyHome = await makeHome('copilot-resume-only');
    const resumeOnlyFile = await emptySessionFile(resumeOnlyHome, SESSION_ID_2);
    const resumeOnly = createCopilotAdapter({ homeDir: resumeOnlyHome, discoveryIntervalMs: 0 });
    await resumeOnly.connect(makeConnection({ startedAt: BOUNDARY }).options);
    await appendFile(resumeOnlyFile, jsonLine({
      type: 'session.shutdown',
      data: {
        sessionId: SESSION_ID_2,
        resumeTime: '2026-11-28T10:05:00.000Z',
        modelMetrics: { 'model-a': { usage: { inputTokens: 100, outputTokens: 40 } } },
      },
      id: 'evt-shutdown-resume-only',
      timestamp: '2026-11-28T10:06:00.000Z',
      parentId: null,
    }), 'utf8');
    expect(eventsOfType(await resumeOnly.collect(), 'metric.usage')).toHaveLength(0);
    expect(await resumeOnly.getUsage(RUNTIME_ID_2)).toBeNull();
  });

  it('skips a deny-guarded session-state root and reports a path-free root_denied reason', async () => {
    const parent = await makeHome('copilot-root-denied');
    // A denylisted segment makes the guard reject the root itself.
    const home = join(parent, 'secrets', 'home');
    await mkdir(join(home, '.copilot', 'session-state', SESSION_ID), { recursive: true });
    const file = join(home, '.copilot', 'session-state', SESSION_ID, 'events.jsonl');
    await writeFile(file, jsonLine(usageLine('evt-denied-1', 9, 4, '2026-11-28T10:00:00.000Z')), 'utf8');

    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCopilotAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    expect(adapter.getHealth()).toMatchObject({ status: 'degraded', reason: 'root_denied' });

    const events = await adapter.collect();
    expect(eventsOfType(events, 'metric.usage')).toHaveLength(0);
    expect(eventsOfType(events, 'adapter.health').map((event) => event.payload.reason)).toContain('root_denied');
    // The refused path never reaches an event or a diagnostic.
    const serialized = JSON.stringify(events) + JSON.stringify(adapter.getDiagnostics());
    expect(serialized).not.toContain('secrets');
    expect(serialized).not.toContain(home);
    expect(adapter.getHealth().reason).toBe('root_denied');
  });

  it('hashes session ids and directory names in every published id', async () => {
    const home = await makeHome('copilot-ids');
    const file = await emptySessionFile(home, SESSION_ID_3);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCopilotAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    await appendFile(file, jsonLine({
      type: 'session.start',
      data: { startTime: '2026-11-28T10:00:00.000Z', selectedModel: 'model-1' },
      id: 'evt-id-start',
      timestamp: '2026-11-28T10:00:00.000Z',
      parentId: null,
    }) + jsonLine({
      type: 'assistant.usage',
      data: { inputTokens: 3, outputTokens: 2 },
      id: 'evt-id-usage',
      timestamp: '2026-11-28T10:00:01.000Z',
      parentId: 'evt-id-start',
    }), 'utf8');

    const events = await adapter.collect();
    expect(JSON.stringify(events)).not.toContain(SESSION_ID_3);
    const sessions = await adapter.listSessions();
    expect(sessions[0]?.id).toBe(`copilot:conn-test:${SESSION_HASH_3}`);
    expect(sessions[0]?.sourceSessionId).toBe(SESSION_HASH_3);
  });

  it('caps each poll at the shared byte budget and resumes remaining files later', async () => {
    const home = await makeHome('copilot-budget');
    const ids = Array.from({ length: 200 }, (_, index) => `budget-session-${index}`);
    const files = new Map<string, string>();
    for (const id of ids) files.set(id, await emptySessionFile(home, id));
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCopilotAdapter({ homeDir: home, discoveryIntervalMs: 0, maxTailers: 500 });
    await adapter.connect(options);

    const padding = '\n'.repeat(100 * 1024);
    await Promise.all(ids.map((id, index) => appendFile(
      files.get(id) as string,
      jsonLine(usageLine(`budget-usage-${index}`, 1, 1, '2026-11-28T10:00:00.000Z')) + padding,
      'utf8',
    )));

    const first = eventsOfType(await adapter.collect(), 'metric.usage');
    expect(first.length).toBeGreaterThan(0);
    expect(first.length).toBeLessThan(ids.length);
    let total = first.length;
    for (let attempt = 0; attempt < 4 && total < ids.length; attempt++) {
      total += eventsOfType(await adapter.collect(), 'metric.usage').length;
    }
    expect(total).toBe(ids.length);
  }, 120_000);

  it('returns null for usage counters the source never reported', async () => {
    const home = await makeHome('copilot-partial-delta');
    const file = await emptySessionFile(home, SESSION_ID);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCopilotAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    await appendFile(file, jsonLine({
      type: 'assistant.usage',
      data: { model: 'model-1', outputTokens: 7 },
      id: 'evt-partial-delta',
      timestamp: '2026-11-28T10:00:00.000Z',
      parentId: null,
    }), 'utf8');
    await adapter.collect();
    expect(await adapter.getUsage(RUNTIME_ID)).toMatchObject({
      inputTokens: null,
      outputTokens: 7,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      reasoningTokens: null,
    });

    const cumulativeHome = await makeHome('copilot-partial-cumulative');
    const cumulativeFile = await emptySessionFile(cumulativeHome, SESSION_ID_2);
    const cumulative = createCopilotAdapter({ homeDir: cumulativeHome, discoveryIntervalMs: 0 });
    await cumulative.connect(makeConnection({ startedAt: BOUNDARY }).options);
    await appendFile(cumulativeFile, jsonLine({
      type: 'session.shutdown',
      data: {
        sessionId: SESSION_ID_2,
        sessionStartTime: '2026-11-28T10:00:00.000Z',
        modelMetrics: { 'model-1': { usage: { inputTokens: 12 } } },
      },
      id: 'evt-partial-cumulative',
      timestamp: '2026-11-28T10:00:05.000Z',
      parentId: null,
    }), 'utf8');
    expect(eventsOfType(await cumulative.collect(), 'metric.usage')).toHaveLength(1);
    expect(await cumulative.getUsage(RUNTIME_ID_2)).toMatchObject({
      inputTokens: 12,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      reasoningTokens: null,
    });
  });

  it('pages the session-state root so directories past one listing page are reached', async () => {
    const home = await makeHome('copilot-root-paging');
    const sessions = 502;
    for (let index = 0; index < sessions; index++) {
      await emptySessionFile(home, `paging-session-${String(index).padStart(4, '0')}`);
    }
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createCopilotAdapter({ homeDir: home, discoveryIntervalMs: 0, maxTailers: 600 });
    await adapter.connect(options);
    // One pass reaches only one page of the root, so later directories wait for the cursor.
    expect(adapter.getDiagnostics().tailers).toBeLessThan(sessions);

    for (let pass = 0; pass < 4 && adapter.getDiagnostics().tailers < sessions; pass++) await adapter.collect();
    expect(adapter.getDiagnostics().tailers).toBe(sessions);
  }, 120_000);
});

describe('isLinkedDirectory', () => {
  it('skips symlinks, Windows junctions and unreadable entries', () => {
    const path = 'C:\\demo\\session';
    expect(isLinkedDirectory(path, {
      lstat: () => ({ isSymbolicLink: () => true }),
      realpath: (value) => value,
    }, 'win32')).toBe(true);

    expect(isLinkedDirectory(path, {
      lstat: () => ({ isSymbolicLink: () => false }),
      realpath: () => 'C:\\elsewhere',
    }, 'win32')).toBe(true);

    expect(isLinkedDirectory(path, {
      lstat: () => ({ isSymbolicLink: () => false }),
      realpath: () => 'c:\\DEMO\\session',
    }, 'win32')).toBe(false);

    expect(isLinkedDirectory(path, {
      lstat: () => {
        throw new Error('unreadable');
      },
      realpath: (value) => value,
    }, 'linux')).toBe(true);
  });
});
