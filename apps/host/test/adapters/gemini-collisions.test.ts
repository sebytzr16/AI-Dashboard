import type { AdapterEvent } from '@aidash/contracts';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createGeminiAdapter } from '../../src/adapters/gemini/index.js';
import { cleanupTempDirs, ensureFile, eventsOfType, makeConnection, makeHome } from './support.js';

afterAll(cleanupTempDirs);

const BOUNDARY = '2026-11-28T09:00:00.000Z';

function chatsPath(home: string, project: string, file: string): string {
  return join(home, '.gemini', 'tmp', project, 'chats', file);
}

describe('Gemini adapter source-identity collisions', () => {
  it('keeps every message when the vendor reuses one message id with different timestamps', async () => {
    const home = await makeHome('gemini-repeated-message-id');
    const file = chatsPath(home, 'hash-repeat', 'session-repeat.jsonl');
    await ensureFile(file);

    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const messages = [
      { id: 'repeated-1', timestamp: '2026-11-28T09:00:01.000Z', type: 'user', content: 'Synthetic first prompt.' },
      {
        id: 'repeated-1',
        timestamp: '2026-11-28T09:00:02.000Z',
        type: 'gemini',
        content: 'Synthetic first answer.',
        tokens: { input: 1, output: 1, cached: 0, thoughts: 0, tool: 0, total: 2 },
      },
      { id: 'repeated-1', timestamp: '2026-11-28T09:00:03.000Z', type: 'user', content: 'Synthetic second prompt.' },
      {
        id: 'repeated-1',
        timestamp: '2026-11-28T09:00:04.000Z',
        type: 'gemini',
        content: 'Synthetic second answer.',
        tokens: { input: 2, output: 2, cached: 0, thoughts: 0, tool: 0, total: 4 },
      },
    ];
    const header = JSON.stringify({ sessionId: 'repeated-id-session', startTime: '2026-11-28T09:00:00.000Z' });
    const replace = JSON.stringify({ $set: { messages, lastUpdated: '2026-11-28T09:00:04.000Z' } });
    await writeFile(file, `${header}\n${replace}\n`, 'utf8');

    const first = await adapter.collect();
    expect(eventsOfType(first, 'prompt.created')).toHaveLength(2);
    expect(eventsOfType(first, 'response.completed')).toHaveLength(2);
    const usage = eventsOfType(first, 'metric.usage');
    expect(usage).toHaveLength(2);
    expect(new Set(usage.map((event) => event.payload.usageKey)).size).toBe(2);
    expect(new Set(eventsOfType(first, 'prompt.created').map((event) => event.eventId)).size).toBe(2);

    // Replaying the same $set must still deduplicate every message.
    await appendFile(file, `${replace}\n`, 'utf8');
    const replay = await adapter.collect();
    expect(replay.filter((event) => event.type !== 'adapter.health')).toHaveLength(0);
  });

  it('keeps distinct messages that reuse one id and one timestamp', async () => {
    const home = await makeHome('gemini-repeated-id-and-time');
    const file = chatsPath(home, 'hash-same-time', 'session-same-time.jsonl');
    await ensureFile(file);

    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    // A writer that stamps every turn with the same id and the same time: the
    // occurrence index must keep the two turns apart.
    const timestamp = '2026-11-28T09:00:01.000Z';
    const messages = [
      { id: 'shared', timestamp, type: 'user', content: 'Synthetic first prompt.' },
      {
        id: 'shared',
        timestamp,
        type: 'gemini',
        content: 'Synthetic first answer.',
        tokens: { input: 1, output: 1, cached: 0, thoughts: 0, tool: 0, total: 2 },
      },
      { id: 'shared', timestamp, type: 'user', content: 'Synthetic second prompt.' },
      {
        id: 'shared',
        timestamp,
        type: 'gemini',
        content: 'Synthetic second answer.',
        tokens: { input: 2, output: 2, cached: 0, thoughts: 0, tool: 0, total: 4 },
      },
    ];
    const header = JSON.stringify({ sessionId: 'same-time-session', startTime: '2026-11-28T09:00:00.000Z' });
    const replace = JSON.stringify({ $set: { messages, lastUpdated: timestamp } });
    await writeFile(file, `${header}\n${replace}\n`, 'utf8');

    const first = await adapter.collect();
    expect(eventsOfType(first, 'prompt.created')).toHaveLength(2);
    expect(eventsOfType(first, 'response.completed')).toHaveLength(2);
    expect(new Set(eventsOfType(first, 'prompt.created').map((event) => event.eventId)).size).toBe(2);
    expect(new Set(eventsOfType(first, 'response.completed').map((event) => event.eventId)).size).toBe(2);
    const usage = eventsOfType(first, 'metric.usage');
    expect(usage).toHaveLength(2);
    expect(new Set(usage.map((event) => event.payload.usageKey)).size).toBe(2);

    // Replaying the same ordered array must still deduplicate every message.
    await appendFile(file, `${replace}\n`, 'utf8');
    const replay = await adapter.collect();
    expect(replay.filter((event) => event.type !== 'adapter.health')).toHaveLength(0);
  });

  it('derives the same event ids and usage keys when a fresh adapter re-reads the file', async () => {
    const home = await makeHome('gemini-key-stability');
    const file = chatsPath(home, 'hash-stable', 'session-stable.json');
    await mkdir(join(home, '.gemini', 'tmp', 'hash-stable', 'chats'), { recursive: true });

    const timestamp = '2026-11-28T09:00:05.000Z';
    await writeFile(file, JSON.stringify({
      sessionId: 'stable-session',
      startTime: '2026-11-28T09:00:00.000Z',
      messages: [
        { id: 'shared', timestamp, type: 'user', content: 'Synthetic first prompt.' },
        {
          id: 'shared',
          timestamp,
          type: 'gemini',
          content: 'Synthetic first answer.',
          tokens: { input: 1, output: 1, cached: 0, thoughts: 0, tool: 0, total: 2 },
        },
      ],
    }), 'utf8');

    const { options } = makeConnection({ startedAt: BOUNDARY });
    const first = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await first.connect(options);
    const firstEvents = await first.collect();

    const second = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await second.connect(options);
    const secondEvents = await second.collect();

    const eventIds = (events: readonly { eventId: string }[]): string[] =>
      events.map((event) => event.eventId).sort();
    expect(eventIds(secondEvents)).toEqual(eventIds(firstEvents));

    const usageKeys = (events: readonly AdapterEvent[]): string[] =>
      eventsOfType(events, 'metric.usage')
        .flatMap((event) => (event.payload.usageKey ? [event.payload.usageKey] : []))
        .sort();
    expect(usageKeys(secondEvents)).toEqual(usageKeys(firstEvents));
  });

  it('keeps distinct messages that reuse one id across standalone JSONL lines', async () => {
    const home = await makeHome('gemini-standalone-id');
    const file = chatsPath(home, 'hash-standalone', 'session-standalone.jsonl');
    await ensureFile(file);

    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const header = JSON.stringify({ sessionId: 'standalone-session', startTime: '2026-11-28T09:00:00.000Z' });
    const timestamp = '2026-11-28T09:00:01.000Z';
    const lines = [
      { id: 'line-shared', timestamp, type: 'user', content: 'Synthetic first prompt.' },
      {
        id: 'line-shared',
        timestamp,
        type: 'gemini',
        content: 'Synthetic first answer.',
        tokens: { input: 1, output: 1, cached: 0, thoughts: 0, tool: 0, total: 2 },
      },
      { id: 'line-shared', timestamp, type: 'user', content: 'Synthetic second prompt.' },
    ];
    await writeFile(file, `${[header, ...lines.map((line) => JSON.stringify(line))].join('\n')}\n`, 'utf8');

    const events = await adapter.collect();
    expect(eventsOfType(events, 'prompt.created')).toHaveLength(2);
    expect(eventsOfType(events, 'response.completed')).toHaveLength(1);
    expect(new Set(eventsOfType(events, 'prompt.created').map((event) => event.eventId)).size).toBe(2);
    expect(eventsOfType(events, 'metric.usage')).toHaveLength(1);
  });

  it('keeps distinct sessions when different files report the same vendor session id', async () => {
    const home = await makeHome('gemini-repeated-session-id');
    const firstFile = chatsPath(home, 'hash-one', 'session-one.json');
    const secondFile = chatsPath(home, 'hash-two', 'session-two.json');
    await mkdir(join(home, '.gemini', 'tmp', 'hash-one', 'chats'), { recursive: true });
    await mkdir(join(home, '.gemini', 'tmp', 'hash-two', 'chats'), { recursive: true });
    await writeFile(firstFile, JSON.stringify({
      sessionId: 'reused-session',
      startTime: '2026-11-28T09:00:00.000Z',
      messages: [
        { id: 'reused-message', timestamp: '2026-11-28T09:00:05.000Z', type: 'user', content: 'Synthetic first prompt.' },
        {
          id: 'reused-message',
          timestamp: '2026-11-28T09:00:06.000Z',
          type: 'gemini',
          content: 'Synthetic first answer.',
          tokens: { input: 3, output: 4, cached: 0, thoughts: 0, tool: 0, total: 7 },
        },
      ],
    }), 'utf8');
    await writeFile(secondFile, JSON.stringify({
      sessionId: 'reused-session',
      startTime: '2026-11-28T09:00:10.000Z',
      messages: [
        { id: 'reused-message', timestamp: '2026-11-28T09:00:15.000Z', type: 'user', content: 'Synthetic second prompt.' },
        {
          id: 'reused-message',
          timestamp: '2026-11-28T09:00:16.000Z',
          type: 'gemini',
          content: 'Synthetic second answer.',
          tokens: { input: 5, output: 6, cached: 0, thoughts: 0, tool: 0, total: 11 },
        },
      ],
    }), 'utf8');

    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    const events = await adapter.collect();

    const sessions = await adapter.listSessions();
    expect(sessions).toHaveLength(2);
    expect(new Set(sessions.map((session) => session.id)).size).toBe(2);
    expect(new Set(sessions.map((session) => session.sourceSessionId)).size).toBe(2);

    const started = eventsOfType(events, 'agent.started');
    expect(started).toHaveLength(2);
    expect(new Set(started.map((event) => event.agentId)).size).toBe(2);
    expect(eventsOfType(events, 'prompt.created')).toHaveLength(2);
    expect(eventsOfType(events, 'metric.usage')).toHaveLength(2);
  });
});
