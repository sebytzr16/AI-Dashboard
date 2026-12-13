import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { AdapterEvent } from '@aidash/contracts';
import {
  GeminiAdapter, QwenAdapter, createGeminiAdapter, createQwenAdapter,
} from '../../src/adapters/gemini/index.js';
import { geminiRoots, qwenRoots } from '../../src/adapters/gemini/paths.js';
import { PathDeniedError, PathGuard } from '../../src/adapters/shared/pathGuard.js';
import {
  cleanupTempDirs, copyFixture, ensureFile, eventsOfType, FIXTURES, makeConnection, makeHome,
} from './support.js';

afterAll(cleanupTempDirs);

const BOUNDARY = '2026-11-28T09:00:00.000Z';
const LEGACY_FIXTURE = 'gemini/project-alpha/chats/session-legacy-0001.json';
const JSONL_FIXTURE = 'gemini/project-beta/chats/session-jsonl-0002.jsonl';

/** Mirrors the adapter's opaque id rule (sha256 hex, first 16 chars). */
function opaque(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

const LEGACY_RUNTIME = `gemini:conn-test:${opaque('gemini-session-1')}`;
const JSONL_RUNTIME = `gemini:conn-test:${opaque('gemini-session-2')}`;

/** Mirrors the adapter's usage identity: integration + opaque session + opaque message. */
function usageKeyFor(integration: 'gemini' | 'qwen', sourceSessionId: string, messageId: string): string {
  return `${integration}:${opaque(sourceSessionId)}:${opaque(messageId)}`;
}

/** Every string the adapter still retains, so retention of message text is observable. */
function retainedStrings(value: unknown, depth = 0, seen = new Set<object>()): string[] {
  if (depth > 12 || value === null || value === undefined) return [];
  if (typeof value === 'string') return [value];
  if (typeof value !== 'object') return [];
  if (seen.has(value)) return [];
  seen.add(value);
  if (ArrayBuffer.isView(value)) return [];
  const parts: string[] = [];
  if (value instanceof Map) {
    for (const [key, entry] of value) {
      parts.push(String(key), ...retainedStrings(entry, depth + 1, seen));
    }
    return parts;
  }
  if (Array.isArray(value)) {
    for (const item of value) parts.push(...retainedStrings(item, depth + 1, seen));
    return parts;
  }
  for (const [key, entry] of Object.entries(value)) {
    parts.push(key, ...retainedStrings(entry, depth + 1, seen));
  }
  return parts;
}

async function removeLink(link: string): Promise<void> {
  try {
    if (process.platform === 'win32') await rmdir(link);
    else await unlink(link);
  } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') throw error;
  }
}

/** One padded JSONL session: metadata + message first, then a blank filler line up to `sizeBytes`. */
function budgetJsonl(sessionId: string, messageId: string, sizeBytes: number): string {
  const header = `${JSON.stringify({ sessionId, startTime: '2026-11-28T09:30:00.000Z' })}\n`;
  const message = `${JSON.stringify({
    id: messageId,
    timestamp: '2026-11-28T09:30:01.000Z',
    type: 'gemini',
    content: 'Synthetic budget answer.',
    tokens: { input: 1, output: 1, cached: 0, thoughts: 0, tool: 0, total: 2 },
  })}\n`;
  const padding = sizeBytes - header.length - message.length - 1;
  if (padding < 0) throw new Error('budget fixture size is too small');
  return `${header}${message}${' '.repeat(padding)}\n`;
}

/** One padded legacy JSON session: the JSON body followed by whitespace up to `sizeBytes`. */
function budgetJson(sessionId: string, messageId: string, sizeBytes: number): string {
  const body = JSON.stringify({
    sessionId,
    startTime: '2026-11-28T09:30:00.000Z',
    messages: [{
      id: messageId,
      timestamp: '2026-11-28T09:30:01.000Z',
      type: 'gemini',
      content: 'Synthetic budget answer.',
      tokens: { input: 1, output: 1, cached: 0, thoughts: 0, tool: 0, total: 2 },
    }],
  });
  const padding = sizeBytes - body.length - 1;
  if (padding < 0) throw new Error('budget JSON fixture size is too small');
  return `${body}${' '.repeat(padding)}\n`;
}

/** One valid JSONL message line padded through its content string to `sizeBytes`. */
function budgetJsonlLine(messageId: string, sizeBytes: number): string {
  const build = (content: string): string => JSON.stringify({
    id: messageId,
    timestamp: '2026-11-28T09:30:01.000Z',
    type: 'gemini',
    content,
    tokens: { input: 1, output: 1, cached: 0, thoughts: 0, tool: 0, total: 2 },
  });
  const contentBytes = sizeBytes - build('').length - 1;
  if (contentBytes <= 0) throw new Error('budget JSONL line is too small');
  return `${build('x'.repeat(contentBytes))}\n`;
}

/** One small valid legacy JSON session with a single usage-bearing answer. */
function smallSession(sessionId: string, messageId: string): string {
  return JSON.stringify({
    sessionId,
    startTime: '2026-11-28T09:30:00.000Z',
    messages: [{
      id: messageId,
      timestamp: '2026-11-28T09:30:01.000Z',
      type: 'gemini',
      content: 'Synthetic discovery answer.',
      tokens: { input: 1, output: 1, cached: 0, thoughts: 0, tool: 0, total: 2 },
    }],
  });
}

function chatsPath(home: string, configDirectory: '.gemini' | '.qwen', projectHash: string, file: string): string {
  return join(home, configDirectory, 'tmp', projectHash, 'chats', file);
}

function subagentText(): string {
  return JSON.stringify({
    sessionId: 'gemini-sub-1',
    projectHash: 'hash-sub',
    kind: 'subagent',
    parentSessionId: 'gemini-parent-1',
    startTime: '2026-11-28T10:00:00.000Z',
    lastUpdated: '2026-11-28T10:00:05.000Z',
    messages: [
      {
        id: 'gs-1',
        timestamp: '2026-11-28T10:00:05.000Z',
        type: 'gemini',
        content: 'Synthetic subagent answer.',
        model: 'gemini-synthetic',
        tokens: { input: 1, output: 1, cached: 0, thoughts: 0, tool: 0, total: 2 },
      },
    ],
  });
}

describe('Gemini/Qwen transcript adapter', () => {
  it('proposes platform roots and honors GEMINI_CLI_HOME', () => {
    expect(geminiRoots({ home: 'C:\\dev\\home', env: {}, platform: 'win32' }))
      .toEqual([join('C:\\dev\\home', '.gemini', 'tmp')]);
    expect(geminiRoots({ home: 'C:\\dev\\home', env: { GEMINI_CLI_HOME: 'D:\\cfg' }, platform: 'win32' }))
      .toEqual([join('D:\\cfg', '.gemini', 'tmp')]);
    expect(qwenRoots({ home: '/home/dev', env: {}, platform: 'linux' }))
      .toEqual([join('/home/dev', '.qwen', 'tmp')]);
  });

  it('detects present and absent transcript roots', async () => {
    const home = await makeHome('gemini-detect');
    const adapter: GeminiAdapter = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    const signal = new AbortController().signal;

    await expect(adapter.detect(signal)).resolves.toMatchObject({ detected: false });
    await mkdir(chatsPath(home, '.gemini', 'hash-alpha', ''), { recursive: true });
    await expect(adapter.detect(signal)).resolves.toMatchObject({ detected: true, permissionRequired: false });
  });

  it('backfills a legacy session with usage, model, tools, error and session bounds', async () => {
    const home = await makeHome('gemini-legacy');
    await copyFixture(home, join('.gemini', 'tmp', 'hash-alpha', 'chats', 'session-legacy-0001.json'), LEGACY_FIXTURE);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0 });

    await adapter.connect(options);
    const events = await adapter.collect();

    const usage = eventsOfType(events, 'metric.usage');
    expect(usage).toHaveLength(2);
    expect(usage[0]?.payload).toMatchObject({
      usageMode: 'delta', inputTokens: 10, outputTokens: 5, cacheReadTokens: 3, reasoningTokens: 2,
    });
    expect(usage[0]?.payload.usageKey).toBe(usageKeyFor('gemini', 'gemini-session-1', 'g-gemini-1'));
    expect(eventsOfType(events, 'metric.context')[0]?.payload).toMatchObject({ usedTokens: 21, maxTokens: null });

    expect(eventsOfType(events, 'agent.started')).toHaveLength(1);
    expect(eventsOfType(events, 'agent.started')[0]?.payload).toMatchObject({ name: 'Gemini CLI' });
    expect(eventsOfType(events, 'agent.status')[0]?.payload).toMatchObject({ model: 'gemini-synthetic' });
    expect(eventsOfType(events, 'prompt.created')).toHaveLength(1);
    expect(eventsOfType(events, 'response.completed')).toHaveLength(2);

    const tools = eventsOfType(events, 'tool.completed');
    expect(tools).toHaveLength(1);
    expect(tools[0]?.payload).toMatchObject({ tool: 'read_file', invocationId: opaque('tool-g-1') });
    expect(eventsOfType(events, 'tool.failed')).toHaveLength(0);

    const alerts = eventsOfType(events, 'alert.raised');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.payload).toMatchObject({ ruleId: 'gemini:session-error', title: 'Gemini CLI reported an error' });

    const sessions = await adapter.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      id: LEGACY_RUNTIME,
      sourceSessionId: 'gemini-session-1',
      startedAt: '2026-11-28T10:00:00.000Z',
      lastObservedAt: '2026-11-28T10:00:30.000Z',
    });
    expect(sessions[0]?.projectId).toBeUndefined();

    const totals = await adapter.getUsage(LEGACY_RUNTIME);
    expect(totals).toMatchObject({
      usageMode: 'cumulative', inputTokens: 14, outputTokens: 11, cacheReadTokens: 3, reasoningTokens: 2,
      model: 'gemini-synthetic',
    });
    // S3: the fixtures never report cache-write tokens, so the counter stays unknown rather than 0.
    expect(totals?.cacheWriteTokens).toBeNull();
    expect(adapter.getCapabilities()).toMatchObject({
      sessions: true, tokenTotals: true, toolCalls: true, messageContents: true, subagents: true,
      contextCapacity: false, quota: false, costs: false,
    });
  });

  it('tails JSONL replacements and never double-counts a repeated $set', async () => {
    const home = await makeHome('gemini-jsonl');
    const file = chatsPath(home, '.gemini', 'hash-beta', 'session-jsonl-0002.jsonl');
    await ensureFile(file);

    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    await writeFile(file, await readFile(join(FIXTURES, JSONL_FIXTURE), 'utf8'), 'utf8');

    const first = await adapter.collect();
    const usage = eventsOfType(first, 'metric.usage');
    expect(usage).toHaveLength(2);
    expect(usage[0]?.payload.usageKey).toBe(usageKeyFor('gemini', 'gemini-session-2', 'g2-gemini-1'));
    expect(eventsOfType(first, 'tool.failed')[0]?.payload).toMatchObject({
      tool: 'shell', invocationId: opaque('tool-q-1'),
    });

    const lines = (await readFile(join(FIXTURES, JSONL_FIXTURE), 'utf8')).split(/\r?\n/).filter((line) => line.length > 0);
    const setLine = lines[1];
    if (setLine === undefined) throw new Error('fixture is missing the replacement line');
    await appendFile(file, `${setLine}\n`, 'utf8');

    const repeated = await adapter.collect();
    expect(repeated.filter((event) => event.type !== 'adapter.health')).toHaveLength(0);

    const totals = await adapter.getUsage(JSONL_RUNTIME);
    expect(totals).toMatchObject({ inputTokens: 10, outputTokens: 7, cacheReadTokens: 2, reasoningTokens: 1 });
  });

  it('drops messages older than the WorkSession boundary but keeps later rows', async () => {
    const home = await makeHome('gemini-boundary');
    await copyFixture(home, join('.gemini', 'tmp', 'hash-alpha', 'chats', 'session-legacy-0001.json'), LEGACY_FIXTURE);
    const { options } = makeConnection({ startedAt: '2026-11-28T10:00:06.000Z' });
    const adapter = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0 });

    await adapter.connect(options);
    const events = await adapter.collect();

    expect(eventsOfType(events, 'metric.usage')).toHaveLength(1);
    expect(eventsOfType(events, 'metric.usage')[0]?.payload.usageKey)
      .toBe(usageKeyFor('gemini', 'gemini-session-1', 'g-gemini-2'));
    expect(eventsOfType(events, 'prompt.created')).toHaveLength(0);
    const started = eventsOfType(events, 'agent.started');
    expect(started).toHaveLength(1);
    expect(started[0]?.sourceTimestamp).toBe('2026-11-28T10:00:20.000Z');
    expect(adapter.getDiagnostics().outOfBoundaryMessages).toBeGreaterThanOrEqual(2);
  });

  it('re-reads a changed whole-file session without duplicating known usage', async () => {
    const home = await makeHome('gemini-rewrite');
    const target = join('.gemini', 'tmp', 'hash-alpha', 'chats', 'session-legacy-0001.json');
    const file = await copyFixture(home, target, LEGACY_FIXTURE);
    const text = await readFile(join(FIXTURES, LEGACY_FIXTURE), 'utf8');
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0 });

    await adapter.connect(options);
    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(2);

    await writeFile(file, `${text}\n`, 'utf8');
    const unchanged = await adapter.collect();
    expect(unchanged.filter((event) => event.type !== 'adapter.health')).toHaveLength(0);

    const parsed = JSON.parse(text) as { messages: Array<Record<string, unknown>> } & Record<string, unknown>;
    parsed.messages.push({
      id: 'g-gemini-3',
      timestamp: '2026-11-28T10:00:40.000Z',
      type: 'gemini',
      content: 'Synthetic appended answer.',
      model: 'gemini-synthetic',
      tokens: { input: 1, output: 2, cached: 0, thoughts: 0, tool: 0, total: 3 },
    });
    await writeFile(file, JSON.stringify(parsed), 'utf8');

    const appended = eventsOfType(await adapter.collect(), 'metric.usage');
    expect(appended).toHaveLength(1);
    expect(appended[0]?.payload.usageKey).toBe(usageKeyFor('gemini', 'gemini-session-1', 'g-gemini-3'));
    const totals = await adapter.getUsage(LEGACY_RUNTIME);
    expect(totals).toMatchObject({ inputTokens: 15, outputTokens: 13 });
    expect(totals?.cacheWriteTokens).toBeNull();
  });

  it('reseeds a truncated JSONL file without double-counting and resumes with new rows', async () => {
    const home = await makeHome('gemini-truncate');
    const file = chatsPath(home, '.gemini', 'hash-beta', 'session-jsonl-0002.jsonl');
    await ensureFile(file);
    const fixture = await readFile(join(FIXTURES, JSONL_FIXTURE), 'utf8');
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0 });

    await adapter.connect(options);
    await writeFile(file, fixture, 'utf8');
    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(2);

    await writeFile(file, '', 'utf8');
    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(0);

    await writeFile(file, fixture, 'utf8');
    const replayed = await adapter.collect();
    expect(replayed.filter((event) => event.type !== 'adapter.health')).toHaveLength(0);

    await appendFile(file, `${JSON.stringify({
      id: 'g2-gemini-3',
      timestamp: '2026-11-28T11:00:30.000Z',
      type: 'gemini',
      content: 'Synthetic resumed answer.',
      model: 'qwen-synthetic',
      tokens: { input: 1, output: 2, cached: 0, thoughts: 0, tool: 0, total: 3 },
    })}\n`, 'utf8');

    const resumed = eventsOfType(await adapter.collect(), 'metric.usage');
    expect(resumed).toHaveLength(1);
    expect(resumed[0]?.payload.usageKey).toBe(usageKeyFor('gemini', 'gemini-session-2', 'g2-gemini-3'));
    expect(await adapter.getUsage(JSONL_RUNTIME)).toMatchObject({ inputTokens: 11, outputTokens: 9 });
  });

  it('keeps content out of events when capture is off and serves it only when capture is on', async () => {
    const home = await makeHome('gemini-content-off');
    await copyFixture(home, join('.gemini', 'tmp', 'hash-alpha', 'chats', 'session-legacy-0001.json'), LEGACY_FIXTURE);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const off = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await off.connect(options);
    const events: readonly AdapterEvent[] = await off.collect();

    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('Synthetic Gemini prompt');
    expect(serialized).not.toContain('Synthetic Gemini answer');
    expect(serialized).not.toContain('Synthetic reasoning detail');
    expect(serialized).not.toContain('Sensitive synthetic error detail');
    for (const event of events) expect(event.containsSensitiveContent).toBe(false);
    await expect(off.getMessageHistory(LEGACY_RUNTIME, null, 50))
      .resolves.toMatchObject({ messages: [], availability: 'capture_disabled' });

    const captureHome = await makeHome('gemini-content-on');
    await copyFixture(captureHome, join('.gemini', 'tmp', 'hash-alpha', 'chats', 'session-legacy-0001.json'), LEGACY_FIXTURE);
    const capture = makeConnection({ startedAt: BOUNDARY, captureContent: true });
    const on = createGeminiAdapter({ homeDir: captureHome, discoveryIntervalMs: 0 });
    await on.connect(capture.options);
    await on.collect();

    const page = await on.getMessageHistory(LEGACY_RUNTIME, null, 50);
    expect(page.availability).toBe('available');
    expect(page.messages.map((message) => message.kind)).toEqual(['prompt', 'response', 'response']);
    expect(page.messages[0]?.text).toContain('Synthetic Gemini prompt');
    expect(page.messages[1]?.text).toContain('Synthetic Gemini answer part one');
    expect(page.messages[1]?.text).toContain('Synthetic reasoning detail');

    const firstPage = await on.getMessageHistory(LEGACY_RUNTIME, null, 2);
    expect(firstPage.messages.map((message) => message.kind)).toEqual(['prompt', 'response']);
    expect(firstPage.nextCursor).toBe(firstPage.messages[1]?.id);
    const secondPage = await on.getMessageHistory(LEGACY_RUNTIME, firstPage.nextCursor, 2);
    expect(secondPage.messages.map((message) => message.kind)).toEqual(['response']);
    expect(secondPage.nextCursor).toBeNull();
    const endPage = await on.getMessageHistory(LEGACY_RUNTIME, secondPage.messages[0]?.id ?? '', 2);
    expect(endPage.messages).toEqual([]);
    expect(endPage.nextCursor).toBeNull();
    const paged = [...firstPage.messages, ...secondPage.messages];
    expect(new Set(paged.map((message) => message.id)).size).toBe(paged.length);
    expect(paged.map((message) => message.id)).toEqual(page.messages.map((message) => message.id));
  });

  it('maps a subagent session to a parent agent when the metadata links one', async () => {
    const home = await makeHome('gemini-subagent');
    const file = chatsPath(home, '.gemini', 'hash-sub', 'session-sub-0003.json');
    await mkdir(join(home, '.gemini', 'tmp', 'hash-sub', 'chats'), { recursive: true });
    await writeFile(file, subagentText(), 'utf8');
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0 });

    await adapter.connect(options);
    const events = await adapter.collect();
    const started = eventsOfType(events, 'agent.started');
    expect(started).toHaveLength(1);
    expect(started[0]?.payload).toMatchObject({ name: 'Gemini CLI subagent' });
    expect(started[0]?.payload.statusProvenance.quality).toBe('derived');
    expect(started[0]?.parentAgentId).toBe(`gemini:conn-test:${opaque('gemini-parent-1')}`);
    expect(started[0]?.agentId).toBe(`gemini:conn-test:${opaque('gemini-sub-1')}`);
  });

  it('runs Qwen Code over the same parser and roots', async () => {
    const home = await makeHome('qwen-legacy');
    await copyFixture(home, join('.qwen', 'tmp', 'hash-alpha', 'chats', 'session-legacy-0001.json'), LEGACY_FIXTURE);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter: QwenAdapter = createQwenAdapter({ homeDir: home, discoveryIntervalMs: 0 });

    await adapter.connect(options);
    const events = await adapter.collect();
    expect(adapter.id).toBe('qwen');
    const usage = eventsOfType(events, 'metric.usage');
    expect(usage).toHaveLength(2);
    expect(usage[0]?.payload.usageKey).toBe(usageKeyFor('qwen', 'gemini-session-1', 'g-gemini-1'));
    expect(eventsOfType(events, 'agent.started')[0]?.payload).toMatchObject({ name: 'Qwen Code' });
    expect(eventsOfType(events, 'alert.raised')[0]?.payload.title).toBe('Qwen Code reported an error');
    await expect(adapter.detect(new AbortController().signal)).resolves.toMatchObject({ detected: true });
  });

  it('skips oversize files and garbage records without failing the poll', async () => {
    const home = await makeHome('gemini-skips');
    const chats = join(home, '.gemini', 'tmp', 'hash-gamma', 'chats');
    await mkdir(chats, { recursive: true });
    await writeFile(join(chats, 'session-big-0004.json'), Buffer.alloc(8 * 1024 * 1024 + 1, 0x7b));
    const jsonl = join(chats, 'session-garbage-0005.jsonl');
    await ensureFile(jsonl);

    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    await writeFile(
      jsonl,
      '{ not json\n{"unknown":true}\n'
      + `${JSON.stringify({
        id: 'g5-1',
        timestamp: '2026-11-28T12:00:00.000Z',
        type: 'gemini',
        content: 'Synthetic garbage test.',
        tokens: { input: 1, output: 1, cached: 0, thoughts: 0, tool: 0, total: 2 },
      })}\n`,
      'utf8',
    );

    const events = await adapter.collect();
    expect(eventsOfType(events, 'metric.usage')).toHaveLength(1);
    const diagnostics = adapter.getDiagnostics();
    expect(diagnostics.oversizeFiles).toBeGreaterThanOrEqual(1);
    expect(diagnostics.invalidRecords).toBeGreaterThanOrEqual(1);
  });

  it('retains only session metadata when content capture is off', async () => {
    const home = await makeHome('gemini-retention');
    await copyFixture(home, join('.gemini', 'tmp', 'hash-alpha', 'chats', 'session-legacy-0001.json'), LEGACY_FIXTURE);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0 });

    await adapter.connect(options);
    await adapter.collect();

    const retained = retainedStrings(adapter).join('\n');
    expect(retained).not.toContain('Synthetic Gemini prompt');
    expect(retained).not.toContain('Synthetic Gemini answer');
    expect(retained).not.toContain('Synthetic reasoning detail');

    const fileMeta = (adapter as unknown as { fileMeta: Map<string, { meta: Record<string, unknown> }> }).fileMeta;
    const entries = [...fileMeta.values()];
    expect(entries).toHaveLength(1);
    expect(entries[0]?.meta).toMatchObject({ sessionId: 'gemini-session-1', messageCount: 4 });
    expect(entries[0]?.meta).not.toHaveProperty('messages');
  });

  it('drops a tool call whose own timestamp precedes the boundary', async () => {
    const home = await makeHome('gemini-tool-boundary');
    const chats = join(home, '.gemini', 'tmp', 'hash-tools', 'chats');
    await mkdir(chats, { recursive: true });
    await writeFile(join(chats, 'session-tools-0006.json'), JSON.stringify({
      sessionId: 'gemini-tools-1',
      startTime: '2026-11-28T10:00:00.000Z',
      messages: [
        {
          id: 't-user-1',
          timestamp: '2026-11-28T10:00:01.000Z',
          type: 'user',
          content: 'Synthetic tool boundary prompt.',
        },
        {
          id: 't-gemini-1',
          timestamp: '2026-11-28T10:00:05.000Z',
          type: 'gemini',
          content: 'Synthetic tool boundary answer.',
          toolCalls: [
            { id: 'tool-old', name: 'shell', status: 'success', timestamp: '2026-11-27T23:59:00.000Z' },
            { id: 'tool-new', name: 'read_file', status: 'success' },
          ],
        },
      ],
    }), 'utf8');

    const { options } = makeConnection({ startedAt: '2026-11-28T10:00:00.000Z' });
    const adapter = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    const tools = eventsOfType(await adapter.collect(), 'tool.completed');

    expect(tools).toHaveLength(1);
    expect(tools[0]?.payload.invocationId).toBe(opaque('tool-new'));
    expect(tools[0]?.sourceTimestamp).toBe('2026-11-28T10:00:05.000Z');
  });

  it('derives runtime, agent and event ids from opaque hashes, never raw source values', async () => {
    const home = await makeHome('gemini-ids');
    await copyFixture(home, join('.gemini', 'tmp', 'hash-alpha', 'chats', 'session-legacy-0001.json'), LEGACY_FIXTURE);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0 });

    await adapter.connect(options);
    const events = await adapter.collect();
    const sessions = await adapter.listSessions();

    expect(sessions[0]?.id).toBe(LEGACY_RUNTIME);
    expect(sessions[0]?.id).toMatch(/^gemini:conn-test:[0-9a-f]{16}$/);

    const eventIds = events.flatMap((event) => {
      const payload = event.payload as unknown as Record<string, unknown>;
      const payloadIds = ['messageId', 'invocationId', 'usageKey', 'alertId']
        .flatMap((key) => (typeof payload[key] === 'string' ? [payload[key] as string] : []));
      return [
        event.eventId, event.runtimeSessionId ?? '', event.agentId ?? '', event.parentAgentId ?? '',
        event.correlationId ?? '', ...payloadIds,
      ];
    });
    const allIds = [...eventIds, ...sessions.flatMap((session) => [session.id, ...session.agentIds])].join('\n');
    expect(allIds).not.toContain('gemini-session-1');
    expect(allIds).not.toContain('session-legacy-0001');
    expect(allIds).not.toContain('project-alpha');

    // The raw vendor id is sanctioned in `sourceSessionId`, so scrub exactly that key before scanning.
    const scrubbed = (value: unknown): unknown => JSON.parse(
      JSON.stringify(value, (key, entry) => (key === 'sourceSessionId' ? undefined : entry)),
    ) as unknown;
    const serialized = JSON.stringify(scrubbed(events)) + JSON.stringify(scrubbed(sessions));
    expect(serialized).not.toContain('gemini-session-1');
    expect(serialized).not.toContain('session-legacy-0001');
    expect(serialized).not.toContain('hash-alpha');
    expect(serialized).not.toContain('g-gemini-1');
    expect(serialized).not.toContain(JSON.stringify(home).slice(1, -1));
  });

  it('does not descend into a linked project directory during discovery', async () => {
    const home = await makeHome('gemini-links');
    await copyFixture(home, join('.gemini', 'tmp', 'hash-real', 'chats', 'session-legacy-0001.json'), LEGACY_FIXTURE);
    const outside = await makeHome('gemini-links-target');
    const outsideChats = join(outside, 'chats');
    await mkdir(outsideChats, { recursive: true });
    await writeFile(join(outsideChats, 'session-linked-9999.json'), JSON.stringify({
      sessionId: 'gemini-linked-9999',
      startTime: '2026-11-28T09:10:00.000Z',
      messages: [{
        id: 'linked-1',
        timestamp: '2026-11-28T09:10:05.000Z',
        type: 'gemini',
        content: 'Synthetic linked session answer.',
        tokens: { input: 1, output: 1, cached: 0, thoughts: 0, tool: 0, total: 2 },
      }],
    }), 'utf8');
    const link = join(home, '.gemini', 'tmp', 'hash-linked');
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    try {
      await symlink(outside, link, 'junction');
      await adapter.connect(options);
      const events = await adapter.collect();
      const sessions = await adapter.listSessions();
      expect(sessions.map((session) => session.sourceSessionId)).toEqual(['gemini-session-1']);
      expect(eventsOfType(events, 'metric.usage')).toHaveLength(2);
    } finally {
      await removeLink(link);
    }
  });

  it('does not follow a symlinked transcript file inside chats', async ({ skip }) => {
    const home = await makeHome('gemini-linked-file');
    const chats = join(home, '.gemini', 'tmp', 'hash-linked-file', 'chats');
    await mkdir(chats, { recursive: true });
    const outside = await makeHome('gemini-linked-file-target');
    const outsideFile = join(outside, 'outside-session.json');
    await writeFile(outsideFile, JSON.stringify({
      sessionId: 'gemini-outside-file',
      startTime: '2026-11-28T09:10:00.000Z',
      messages: [{
        id: 'outside-1',
        timestamp: '2026-11-28T09:10:05.000Z',
        type: 'gemini',
        content: 'Synthetic outside file answer.',
        tokens: { input: 1, output: 1, cached: 0, thoughts: 0, tool: 0, total: 2 },
      }],
    }), 'utf8');
    const link = join(chats, 'session-linked-file.json');
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    try {
      await symlink(outsideFile, link, process.platform === 'win32' ? 'file' : 'file');
    } catch {
      skip();
      return;
    }
    try {
      await adapter.connect(options);
      const events = await adapter.collect();
      expect(eventsOfType(events, 'metric.usage')).toHaveLength(0);
      await expect(adapter.listSessions()).resolves.toHaveLength(0);
    } finally {
      await removeLink(link);
    }
  });

  it('keeps one poll inside the shared byte budget and finishes the rest on later polls', async () => {
    const home = await makeHome('gemini-budget');
    const chats = join(home, '.gemini', 'tmp', 'hash-budget', 'chats');
    await mkdir(chats, { recursive: true });
    const fileBytes = 6_000_000;
    const files = ['session-budget-0001.jsonl', 'session-budget-0002.jsonl', 'session-budget-0003.jsonl'];
    for (const name of files) await ensureFile(join(chats, name));

    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0, chunkBytes: fileBytes });
    await adapter.connect(options);
    for (const [index, name] of files.entries()) {
      await writeFile(join(chats, name), budgetJsonl(`gemini-budget-${index + 1}`, `gb-${index + 1}`, fileBytes), 'utf8');
    }

    // 16 MiB per poll fits only two 6 MB files; the third one waits for the next poll.
    const first = eventsOfType(await adapter.collect(), 'metric.usage');
    expect(first).toHaveLength(2);
    const second = eventsOfType(await adapter.collect(), 'metric.usage');
    expect(second).toHaveLength(1);
    const third = eventsOfType(await adapter.collect(), 'metric.usage');
    expect(third).toHaveLength(0);

    const keys = new Set([...first, ...second].map((event) => event.payload.usageKey));
    expect(keys.size).toBe(3);
  });

  it('rotates the poll cursor so busy early files cannot starve later JSONL and legacy JSON files', async () => {
    const home = await makeHome('gemini-rotation');
    const chats = join(home, '.gemini', 'tmp', 'hash-rotation', 'chats');
    await mkdir(chats, { recursive: true });
    const busyA = join(chats, 'session-aa-busy.jsonl');
    const busyB = join(chats, 'session-bb-busy.jsonl');
    const later = join(chats, 'session-cc-later.jsonl');
    const legacy = join(chats, 'session-dd-legacy.json');
    for (const file of [busyA, busyB, later, legacy]) await ensureFile(file);

    const chunkBytes = 8 * 1024 * 1024;
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0, chunkBytes });
    await adapter.connect(options);

    const busyBytes = 12 * 1024 * 1024;
    await writeFile(busyA, budgetJsonl('gemini-busy-a', 'gr-a', busyBytes), 'utf8');
    await writeFile(busyB, budgetJsonl('gemini-busy-b', 'gr-b', busyBytes), 'utf8');
    await writeFile(later, budgetJsonl('gemini-later', 'gr-later', 512), 'utf8');
    await writeFile(legacy, JSON.stringify({
      sessionId: 'gemini-legacy-rotation',
      startTime: '2026-11-28T09:10:00.000Z',
      messages: [{
        id: 'gr-legacy',
        timestamp: '2026-11-28T09:10:05.000Z',
        type: 'gemini',
        content: 'Synthetic legacy rotation answer.',
        tokens: { input: 1, output: 1, cached: 0, thoughts: 0, tool: 0, total: 2 },
      }],
    }), 'utf8');

    const laterKey = usageKeyFor('gemini', 'gemini-later', 'gr-later');
    const legacyKey = usageKeyFor('gemini', 'gemini-legacy-rotation', 'gr-legacy');

    // Both 8 MiB chunks exhaust the shared 16 MiB budget before the later files.
    const first = eventsOfType(await adapter.collect(), 'metric.usage');
    expect(first.some((event) => event.payload.usageKey === laterKey)).toBe(false);
    expect(first.some((event) => event.payload.usageKey === legacyKey)).toBe(false);

    // The early files keep growing past a whole budget, as a busy session does;
    // the cursor must still reach the later JSONL and the legacy JSON file.
    const growth = `${' '.repeat(busyBytes)}\n`;
    await appendFile(busyA, growth, 'utf8');
    await appendFile(busyB, growth, 'utf8');

    const second = eventsOfType(await adapter.collect(), 'metric.usage');
    const keys = new Set([...first, ...second].map((event) => event.payload.usageKey));
    expect(keys.has(laterKey)).toBe(true);
    expect(keys.has(legacyKey)).toBe(true);
  });

  it('restarts the poll at a legacy JSON file that did not fit instead of starving it', async () => {
    const home = await makeHome('gemini-cursor-defer');
    const chats = join(home, '.gemini', 'tmp', 'hash-cursor-defer', 'chats');
    await mkdir(chats, { recursive: true });
    const first = join(chats, 'session-aa-first.json');
    const middle = join(chats, 'session-ab-middle.jsonl');
    const last = join(chats, 'session-ac-last.json');
    for (const file of [first, middle, last]) await ensureFile(file);

    const megabyte = 1024 * 1024;
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0, chunkBytes: 8 * megabyte });
    await adapter.connect(options);

    // Walk order is 8 MiB JSON, 1 MiB JSONL, 8 MiB JSON: the first two use up 9 of the
    // 16 MiB, so the last 8 MiB JSON cannot fit until a poll starts at it.
    await writeFile(first, budgetJson('gemini-defer-first', 'gd-first', 8 * megabyte), 'utf8');
    await writeFile(middle, budgetJsonl('gemini-defer-middle', 'gd-middle', megabyte), 'utf8');
    await writeFile(last, budgetJson('gemini-defer-last', 'gd-last', 8 * megabyte), 'utf8');

    const keys = new Set<string | undefined>();
    for (let poll = 0; poll < 3; poll++) {
      for (const event of eventsOfType(await adapter.collect(), 'metric.usage')) keys.add(event.payload.usageKey);
      // The early files keep changing like a busy session, so every poll spends the
      // budget on them again unless the cursor resumes at the deferred file.
      await writeFile(first, budgetJson('gemini-defer-first', `gd-first-${poll}`, 8 * megabyte - 64 * (poll + 1)), 'utf8');
      await appendFile(middle, budgetJsonlLine(`gd-middle-${poll}`, megabyte), 'utf8');
    }

    expect(keys.has(usageKeyFor('gemini', 'gemini-defer-last', 'gd-last'))).toBe(true);
  });

  it('bounds each discovery pass and reaches projects beyond the first 200 raw rows', async () => {
    const home = await makeHome('gemini-discovery-budget');
    const projectsRoot = join(home, '.gemini', 'tmp');
    const PROJECTS = 205;
    for (let index = 0; index < PROJECTS; index++) {
      const chats = join(projectsRoot, `hash-${String(index).padStart(3, '0')}`, 'chats');
      await mkdir(chats, { recursive: true });
      await writeFile(join(chats, 'session-wide-0001.json'), smallSession(`gemini-wide-${index}`, `gw-${index}`), 'utf8');
    }

    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    const list = vi.spyOn(PathGuard.prototype, 'listDirectory');
    const openCursor = PathGuard.prototype.openDirectoryCursor;
    let rootAllowance = 0;
    const scan = vi.spyOn(PathGuard.prototype, 'openDirectoryCursor').mockImplementation(async function (
      this: PathGuard, directory: string, cap: number,
    ) {
      const cursor = await openCursor.call(this, directory, cap);
      if (directory !== projectsRoot) return cursor;
      return { ...cursor, read: (limit) => {
        rootAllowance += limit;
        return cursor.read(limit);
      } };
    });
    try {
      await adapter.connect(options);
      // One pass reaches only part of a wide projects directory (200 root entries + 500 each).
      expect(adapter.getDiagnostics().files).toBeLessThan(PROJECTS);

      const keys = new Set<string>();
      for (let pass = 0; pass < 8; pass++) {
        list.mockClear();
        rootAllowance = 0;
        for (const event of eventsOfType(await adapter.collect(), 'metric.usage')) {
          const { usageKey } = event.payload;
          if (usageKey) keys.add(usageKey);
        }
        const chatAllowance = list.mock.calls.reduce((sum, [, cap]) => sum + (cap ?? 0), 0);
        expect(rootAllowance).toBeLessThanOrEqual(200);
        expect(chatAllowance + rootAllowance).toBeLessThanOrEqual(16_384);
      }
      expect(adapter.getDiagnostics().files).toBe(PROJECTS);
      expect(keys.size).toBe(PROJECTS);
    } finally {
      list.mockRestore();
      scan.mockRestore();
      await adapter.disconnect();
    }
  }, 120_000);

  it('does not recount a rewritten legacy session after the shared usage cache turns over', async () => {
    const home = await makeHome('gemini-usage-eviction');
    const legacy = await copyFixture(
      home, join('.gemini', 'tmp', 'hash-alpha', 'chats', 'session-legacy-0001.json'), LEGACY_FIXTURE,
    );
    const chats = join(home, '.gemini', 'tmp', 'hash-evict', 'chats');
    const jsonl = join(chats, 'session-evict-0002.jsonl');
    await ensureFile(jsonl);

    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0, chunkBytes: 8 * 1024 * 1024 });
    await adapter.connect(options);
    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(2);

    // More usage ids than the shared id caches hold, so every earlier id is evicted.
    const lines: string[] = [];
    for (let index = 0; index < 20_001; index++) {
      lines.push(JSON.stringify({
        id: `evict-${index}`,
        timestamp: '2026-11-28T09:31:00.000Z',
        type: 'gemini',
        content: 'Synthetic flood answer.',
        tokens: { input: 1, output: 1, cached: 0, thoughts: 0, tool: 0, total: 2 },
      }));
    }
    await writeFile(jsonl, `${lines.join('\n')}\n`, 'utf8');
    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(20_001);
    const { countedUsage } = adapter as unknown as { countedUsage: ReadonlyMap<string, ReadonlySet<string>> };
    expect(countedUsage.size).toBe(1);
    expect(countedUsage.has(jsonl)).toBe(false);

    // Rewriting the legacy file must not recount the two messages counted first.
    await writeFile(legacy, `${await readFile(legacy, 'utf8')}\n`, 'utf8');
    const rewritten = await adapter.collect();
    expect(eventsOfType(rewritten, 'metric.usage')).toHaveLength(0);
    expect(await adapter.getUsage(LEGACY_RUNTIME)).toMatchObject({ inputTokens: 14, outputTokens: 11 });
  }, 60_000);

  it('re-baselines a retired JSON file even after more paths retire than can be active', async () => {
    const home = await makeHome('gemini-retired-ledger');
    const first = chatsPath(home, '.gemini', 'hash-reopen', 'session-first.json');
    const second = chatsPath(home, '.gemini', 'hash-reopen', 'session-second.json');
    const original = smallSession('gemini-reopen', 'original');
    await ensureFile(first);
    await writeFile(first, original);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0, maxTailers: 1 });
    await adapter.connect(options);
    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(1);

    await unlink(first);
    await adapter.collect();
    await writeFile(second, smallSession('gemini-other', 'other'));
    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(1);
    await unlink(second);
    await adapter.collect();
    (adapter as unknown as { seenEvents: { clear(): void } }).seenEvents.clear();

    await writeFile(first, original);
    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(0);
    const document = JSON.parse(original);
    document.messages.push({ ...document.messages[0], id: 'new' });
    await writeFile(first, JSON.stringify(document));
    const usage = eventsOfType(await adapter.collect(), 'metric.usage');
    expect(usage.map((event) => event.payload.usageKey)).toEqual([usageKeyFor('gemini', 'gemini-reopen', 'new')]);
  });

  it('bounds the usage ledger for repeatedly rewritten JSON sessions', async () => {
    const home = await makeHome('gemini-json-usage-cap');
    const file = chatsPath(home, '.gemini', 'hash-usage-cap', 'session-cap.json');
    await ensureFile(file);
    const document = JSON.parse(smallSession('gemini-capped', 'initial'));
    const template = document.messages[0];
    document.messages = Array.from({ length: 10_000 }, (_, index) => ({ ...template, id: `usage-${index}` }));
    await writeFile(file, JSON.stringify(document));
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(10_000);

    document.messages = [{ ...template, id: 'overflow' }, template];
    await writeFile(file, JSON.stringify(document));
    const capped = await adapter.collect();
    expect(eventsOfType(capped, 'metric.usage')).toHaveLength(0);
    expect(eventsOfType(capped, 'adapter.health').map((event) => event.payload.reason)).toContain('tracking_capped');
    const { countedUsage } = adapter as unknown as { countedUsage: ReadonlyMap<string, ReadonlySet<string>> };
    expect(countedUsage.get(file)?.size).toBe(10_000);

    await writeFile(file, JSON.stringify({ ...document, messages: [{ ...template, id: 'usage-0' }] }));
    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(0);
    expect(adapter.getHealth()).toMatchObject({ status: 'degraded', reason: 'tracking_capped' });
  }, 60_000);

  it.each([
    ['.gemini', createGeminiAdapter],
    ['.qwen', createQwenAdapter],
  ] as const)('emits root_denied once per denial for %s', async (directory, createAdapter) => {
    const home = await makeHome('transcript-root-recovery');
    const root = join(home, directory, 'tmp');
    await mkdir(root, { recursive: true });
    const adapter = createAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const statPath = PathGuard.prototype.statPath;
    let denied = true;
    const stat = vi.spyOn(PathGuard.prototype, 'statPath').mockImplementation(function (this: PathGuard, path) {
      if (path === root && denied) return Promise.reject(new PathDeniedError(path, 'denied in test'));
      return statPath.call(this, path);
    });
    const rootDenials = async () => eventsOfType(await adapter.collect(), 'adapter.health')
      .filter((event) => event.payload.reason === 'root_denied');

    try {
      await adapter.connect(options);
      expect(adapter.getHealth()).toMatchObject({ status: 'degraded', reason: 'root_denied' });
      const first = await rootDenials();
      expect(first).toHaveLength(1);
      expect(await rootDenials()).toHaveLength(0);
      expect(adapter.getDiagnostics().readFailures).toBe(1);

      denied = false;
      expect(await rootDenials()).toHaveLength(0);
      expect(adapter.getHealth().reason).not.toBe('root_denied');
      denied = true;
      const second = await rootDenials();
      expect(second).toHaveLength(1);
      expect(second[0]?.eventId).not.toBe(first[0]?.eventId);
      expect(await rootDenials()).toHaveLength(0);
      expect(adapter.getDiagnostics().readFailures).toBe(2);
    } finally {
      stat.mockRestore();
      await adapter.disconnect();
    }
  });

  it('skips a denied transcript root with a fixed root_denied reason and no path', async () => {
    const home = await makeHome('gemini-root-link');
    const outside = await makeHome('gemini-root-link-target');
    const outsideChats = join(outside, 'hash-denied', 'chats');
    await mkdir(outsideChats, { recursive: true });
    await writeFile(join(outsideChats, 'session-denied-0001.json'), JSON.stringify({
      sessionId: 'gemini-denied-1',
      startTime: '2026-11-28T09:10:00.000Z',
      messages: [{
        id: 'denied-1',
        timestamp: '2026-11-28T09:10:05.000Z',
        type: 'gemini',
        content: 'Synthetic denied root answer.',
        tokens: { input: 1, output: 1, cached: 0, thoughts: 0, tool: 0, total: 2 },
      }],
    }), 'utf8');
    const rootLink = join(home, '.gemini', 'tmp');
    await mkdir(join(home, '.gemini'), { recursive: true });

    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    try {
      await symlink(outside, rootLink, process.platform === 'win32' ? 'junction' : 'dir');
      await adapter.connect(options);
      const events = await adapter.collect();

      expect(eventsOfType(events, 'metric.usage')).toHaveLength(0);
      await expect(adapter.listSessions()).resolves.toHaveLength(0);
      const health = eventsOfType(events, 'adapter.health');
      expect(health.some((event) => event.payload.reason === 'root_denied')).toBe(true);
      for (const event of health) {
        expect(event.payload.reason === 'root_denied' || event.payload.reason?.startsWith('No readable ')).toBe(true);
        expect(JSON.stringify(event)).not.toContain('hash-denied');
      }
      expect(adapter.getHealth()).toMatchObject({ status: 'degraded', reason: 'root_denied' });
    } finally {
      await removeLink(rootLink);
    }
  });

  it('stays healthy when a recovered root still has tracked files', async () => {
    const home = await makeHome('gemini-root-recovery-files');
    const file = chatsPath(home, '.gemini', 'hash-root-recovery', 'session-recovered.json');
    await ensureFile(file);
    await writeFile(file, smallSession('gemini-recovered', 'recovered-1'), 'utf8');
    const root = join(home, '.gemini', 'tmp');
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    const statPath = PathGuard.prototype.statPath;
    let denied = false;
    const stat = vi.spyOn(PathGuard.prototype, 'statPath').mockImplementation(function (this: PathGuard, path) {
      if (path === root && denied) return Promise.reject(new PathDeniedError(path, 'denied in test'));
      return statPath.call(this, path);
    });
    try {
      await adapter.connect(options);
      expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(1);
      expect(adapter.getDiagnostics().files).toBe(1);

      denied = true;
      const deniedEvents = await adapter.collect();
      expect(eventsOfType(deniedEvents, 'adapter.health').some((event) => event.payload.reason === 'root_denied'))
        .toBe(true);
      expect(adapter.getHealth()).toMatchObject({ status: 'degraded', reason: 'root_denied' });

      // The root comes back while the tracked file is still there: recovery must not
      // claim that nothing was readable.
      denied = false;
      const recovered = await adapter.collect();
      expect(adapter.getHealth()).toMatchObject({ status: 'healthy' });
      expect(eventsOfType(recovered, 'adapter.health').map((event) => event.payload.reason))
        .not.toContain('root_denied');
    } finally {
      stat.mockRestore();
      await adapter.disconnect();
    }
  });

  it('prunes retired file identities after a full pass and lifts tracking_capped', async () => {
    const home = await makeHome('gemini-identity-prune');
    const file = chatsPath(home, '.gemini', 'hash-prune', 'session-prune.json');
    await ensureFile(file);
    await writeFile(file, smallSession('gemini-prune', 'prune-1'), 'utf8');
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    const internals = adapter as unknown as {
      trackedFileIds: Set<string>;
      trackingCapped: boolean;
      trackingCappedPending: boolean;
      noteTrackingCapped(): void;
    };
    for (let index = 0; index < 16_384; index++) internals.trackedFileIds.add(`retired-${index}`);
    internals.noteTrackingCapped();

    const events = await adapter.collect();
    // Only the live session file keeps an identity, so the cap no longer applies.
    expect(internals.trackedFileIds.size).toBe(1);
    expect(internals.trackingCapped).toBe(false);
    expect(eventsOfType(events, 'adapter.health').some((event) => event.payload.reason === 'tracking_capped'))
      .toBe(false);
  });

  it('emits tracking_capped once instead of on every poll', async () => {
    const home = await makeHome('gemini-tracking-once');
    const file = chatsPath(home, '.gemini', 'hash-tracking', 'session-tracking.json');
    await ensureFile(file);
    await writeFile(file, smallSession('gemini-tracking', 'tracking-1'), 'utf8');
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    const internals = adapter as unknown as {
      countedUsageSize: number;
      noteTrackingCapped(): void;
    };
    // A full usage ledger keeps the cap true, so the reason cannot lift this poll.
    internals.countedUsageSize = 65_536;
    internals.noteTrackingCapped();

    const first = await adapter.collect();
    expect(eventsOfType(first, 'adapter.health').filter((event) => event.payload.reason === 'tracking_capped'))
      .toHaveLength(1);
    const second = await adapter.collect();
    expect(eventsOfType(second, 'adapter.health').some((event) => event.payload.reason === 'tracking_capped'))
      .toBe(false);
    expect(adapter.getHealth()).toMatchObject({ status: 'degraded', reason: 'tracking_capped' });
  });

  it('keeps distinct health identities for different reasons at the same failure count', async () => {
    const home = await makeHome('gemini-health-identities');
    const file = chatsPath(home, '.gemini', 'hash-health', 'session-health-1.json');
    await ensureFile(file);
    await writeFile(file, smallSession('gemini-health', 'health-1'), 'utf8');
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(1);

    const read = vi.spyOn(PathGuard.prototype, 'openReadOnly').mockRejectedValueOnce(new Error('synthetic read failure'));
    try {
      const document = JSON.parse(await readFile(file, 'utf8')) as { messages: Array<Record<string, unknown>> };
      const firstMessage = document.messages[0] ?? {};
      document.messages.push({ ...firstMessage, id: 'health-2', timestamp: '2026-11-28T09:31:02.000Z' });
      await writeFile(file, JSON.stringify(document), 'utf8');
      const failed = await adapter.collect();
      expect(eventsOfType(failed, 'adapter.health').map((event) => event.payload.reason))
        .toContain('A Gemini CLI session log could not be read');
    } finally {
      read.mockRestore();
    }

    // No file left and the same failure count: the "nothing readable" reason is a
    // different reason, so it still gets its own event identity.
    await unlink(file);
    await adapter.collect();
    const empty = await adapter.collect();
    expect(eventsOfType(empty, 'adapter.health').map((event) => event.payload.reason))
      .toContain('No readable Gemini CLI session logs found');
  });
});
