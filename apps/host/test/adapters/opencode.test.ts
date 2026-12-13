import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import type { AdapterEvent, ConnectionOptions } from '@aidash/contracts';
import { createOpenCodeAdapter } from '../../src/adapters/opencode/index.js';
import type { OpenCodeAdapterOptions } from '../../src/adapters/opencode/index.js';
import { OpenCodeReader } from '../../src/adapters/opencode/reader.js';
import { projectIdFor } from '../../src/adapters/shared/eventSupport.js';
import { AlertEngine } from '../../src/alerts/AlertEngine.js';
import { EventBus } from '../../src/events/EventBus.js';
import { defaultSettings } from '../../src/settings/schema.js';
import { Projection } from '../../src/state/Projection.js';
import { normalizedEvent } from '../core/helpers.js';

const adapters: Array<ReturnType<typeof createOpenCodeAdapter>> = [];
const writers: DatabaseSync[] = [];

function fixtureDirectory(): string {
  return mkdtempSync(join(tmpdir(), 'aidash-opencode-'));
}

function createV2Database(directory: string): { db: DatabaseSync; path: string } {
  const path = join(directory, 'opencode.db');
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT, name TEXT);
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      parent_id TEXT,
      directory TEXT NOT NULL,
      title TEXT,
      version TEXT NOT NULL,
      agent TEXT,
      model TEXT,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      tokens_input INTEGER,
      tokens_output INTEGER,
      tokens_reasoning INTEGER,
      tokens_cache_read INTEGER,
      tokens_cache_write INTEGER,
      cost REAL,
      time_busy INTEGER,
      time_idle INTEGER,
      time_suspended INTEGER,
      idle_outcome TEXT
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      type TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE session_part (
      message_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      type TEXT NOT NULL,
      call_id TEXT,
      time_created INTEGER,
      time_updated INTEGER,
      data TEXT NOT NULL,
      PRIMARY KEY (message_id, session_id, ordinal)
    );
  `);
  writers.push(db);
  return { db, path };
}

function insertSession(
  db: DatabaseSync,
  values: { id: string; parentId?: string; title?: string; time: number; tokens?: number },
): void {
  db.prepare(`INSERT INTO session_v2
    (id, project_id, parent_id, directory, title, version, agent, model, time_created, time_updated,
     tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, cost)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      values.id, 'p1', values.parentId ?? null, 'C:/work/project', values.title ?? 'Session title',
      '2.3.2', null, JSON.stringify({ id: 'deepseek-v4.1-flash', providerID: 'opencode-go' }),
      values.time - 1000, values.time, values.tokens ?? 0, 0, 0, 0, 0, 0,
    );
}

function insertAssistantMessage(
  db: DatabaseSync,
  values: { id: string; sessionId: string; time: number; content?: unknown[]; tokens?: unknown },
): void {
  const data = {
    time: { created: values.time - 4000, completed: values.time },
    tokens: values.tokens ?? { input: 120, output: 45, reasoning: 7, cache: { read: 30, write: 11 } },
    cost: 0.0042,
    model: { id: 'deepseek-v4.1-flash', providerID: 'opencode-go' },
    finish: 'stop',
    content: values.content ?? [{ type: 'text', text: 'result' }],
  };
  db.prepare('INSERT INTO session_message (id, session_id, type, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)')
    .run(values.id, values.sessionId, 'assistant', values.time - 4000, values.time, JSON.stringify(data));
}

function insertPart(
  db: DatabaseSync,
  values: {
    messageId: string; sessionId: string; ordinal: number; type: string;
    callId?: string; time: number; data: Record<string, unknown>;
  },
): void {
  db.prepare(`INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(values.messageId, values.sessionId, values.ordinal, values.type, values.callId ?? null,
      values.time - 100, values.time, JSON.stringify(values.data));
}

function options(dbPath: string, overrides: OpenCodeAdapterOptions = {}): OpenCodeAdapterOptions {
  return { dbPath, activePollMs: 25, maxPollMs: 50, overlapMs: 120_000, ...overrides };
}

function connection(signal: AbortSignal, startedAt: number, captureContent = false): ConnectionOptions {
  return {
    connectionId: 'conn1',
    workSessionId: 'ws1',
    boundary: { startedAt: new Date(startedAt).toISOString(), sourceCursor: null },
    captureContent,
    signal,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting for adapter event');
    await delay(10);
  }
}

afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.disconnect();
  for (const writer of writers.splice(0)) writer.close();
});

describe('OpenCode readonly adapter', () => {
  it('uses the shared folder project id and name for events and runtime sessions', async () => {
    const directory = fixtureDirectory();
    const { db, path } = createV2Database(directory);
    db.prepare('INSERT INTO project (id, worktree, name) VALUES (?, ?, ?)').run('p1', directory, 'project');
    const now = Date.now();
    insertSession(db, { id: 'sess-project', time: now });

    const controller = new AbortController();
    const adapter = createOpenCodeAdapter(options(path));
    adapters.push(adapter);
    const events: AdapterEvent[] = [];
    await adapter.connect(connection(controller.signal, now - 60_000));
    await adapter.subscribe((event) => events.push(event));
    await waitFor(() => events.some((event) => event.type === 'agent.started'));

    // The session row's own directory is what every adapter shares, not OpenCode's project id.
    const expectedId = projectIdFor('C:/work/project');
    const started = events.find((event) => event.type === 'agent.started');
    expect(started?.projectId).toBe(expectedId);
    expect(started?.projectName).toBe('project');
    expect(events.find((event) => event.type === 'task.assigned')?.projectId).toBe(expectedId);

    const sessions = await adapter.listSessions();
    expect(sessions[0]?.projectId).toBe(expectedId);
    controller.abort();
  });

  it('captures a late-committing row exactly once through the overlap window', async () => {
    const directory = fixtureDirectory();
    const { db, path } = createV2Database(directory);
    db.prepare('INSERT INTO project (id, worktree, name) VALUES (?, ?, ?)').run('p1', directory, 'project');
    const now = Date.now();
    insertSession(db, { id: 'sess-parent', time: now });

    const controller = new AbortController();
    const adapter = createOpenCodeAdapter(options(path));
    adapters.push(adapter);
    expect(await adapter.detect(controller.signal)).toMatchObject({ detected: true, sourceVersion: '2.3.2' });

    await adapter.connect(connection(controller.signal, now - 3_600_000));
    expect(adapter.getHealth()).toMatchObject({ status: 'healthy' });
    expect(adapter.getCapabilities()).toMatchObject({ sessions: true, tokenTotals: true, toolCalls: true });

    const sessions = await adapter.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.worktreeId).toMatch(/^wt:/);

    const events: AdapterEvent[] = [];
    await adapter.subscribe((event) => events.push(event));
    await waitFor(() => events.some((event) => event.type === 'agent.started'));

    // Commits after the session watermark but inside the two-minute safety overlap (T5).
    insertAssistantMessage(db, {
      id: 'msg-late',
      sessionId: 'sess-parent',
      time: now - 30_000,
      content: [
        { type: 'text', text: 'result' },
        { type: 'tool', id: 'part-1', name: 'bash', state: { status: 'completed' } },
      ],
    });

    await waitFor(() => events.some((event) => event.type === 'response.completed'));
    await delay(180);

    const usage = events.filter((event) => event.type === 'metric.usage');
    expect(usage).toHaveLength(2);
    expect(usage[0]?.payload).toMatchObject({
      usageMode: 'cumulative', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
      cacheWriteTokens: 0, reasoningTokens: 0, model: 'deepseek-v4.1-flash', provider: 'opencode-go',
    });
    expect(usage[1]?.payload).toMatchObject({ inputTokens: 120 });
    expect(events.filter((event) => event.type === 'tool.completed')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'response.completed')).toHaveLength(1);
    expect(events.every((event) => event.containsSensitiveContent === false)).toBe(true);

    const usageEvent = usage[0];
    if (!usageEvent) throw new Error('missing usage');
    const getUsage = adapter.getUsage;
    if (!getUsage) throw new Error('adapter must expose getUsage');
    const usageResult = await getUsage.call(adapter, usageEvent.runtimeSessionId ?? '');
    expect(usageResult).toMatchObject({ usageMode: 'cumulative', inputTokens: 120 });
    controller.abort();
  });

  it('classifies failed tool outcomes from the error envelope without copying its text', async () => {
    const directory = fixtureDirectory();
    const { db, path } = createV2Database(directory);
    db.prepare('INSERT INTO project (id, worktree, name) VALUES (?, ?, ?)').run('p1', directory, 'project');
    const now = Date.now();
    insertSession(db, { id: 'sess-parent', time: now });
    insertAssistantMessage(db, {
      id: 'msg-tools',
      sessionId: 'sess-parent',
      time: now - 1_000,
      content: [
        { type: 'tool', id: 'part-error', name: 'bash', state: { status: 'error', error: { type: 'tool.execution', message: 'exit 1' } } },
        { type: 'tool', id: 'part-denied', name: 'bash', state: { status: 'error', error: { type: 'permission.rejected', message: 'denied by user' } } },
        { type: 'tool', id: 'part-aborted', name: 'bash', state: { status: 'error', error: { type: 'aborted', message: 'Tool execution interrupted: cancel requested' } } },
        { type: 'tool', id: 'part-cancelled', name: 'web_search', state: { status: 'error', error: { type: 'unknown', message: 'Web search cancelled' } } },
        { type: 'tool', id: 'part-structured', name: 'web_search', state: { status: 'failed', error: { type: 'cancelled' } } },
        { type: 'tool', id: 'part-failed', name: 'read', state: { status: 'failed', error: { type: 'tool.execution', message: 'context canceled' } } },
        { type: 'tool', id: 'part-done', name: 'read', state: { status: 'completed' } },
      ],
    });

    const controller = new AbortController();
    const adapter = createOpenCodeAdapter(options(path));
    adapters.push(adapter);
    await adapter.connect(connection(controller.signal, now - 300_000));
    const page = await adapter.backfill(null, 10);

    const failed = page.events.filter((event) => event.type === 'tool.failed');
    const outcomeOf = (partId: string): unknown => {
      const event = failed.find((candidate) => candidate.eventId.endsWith(`:${partId}`));
      if (!event || typeof event.payload !== 'object' || event.payload === null) return undefined;
      return 'outcome' in event.payload ? event.payload.outcome : undefined;
    };
    expect(outcomeOf('part-error')).toBe('error');
    expect(outcomeOf('part-denied')).toBe('denied');
    expect(outcomeOf('part-aborted')).toBe('interrupted');
    expect(outcomeOf('part-cancelled')).toBe('cancelled');
    expect(outcomeOf('part-structured')).toBe('cancelled');
    expect(outcomeOf('part-failed')).toBe('error');
    expect(page.events.filter((event) => event.type === 'tool.completed')).toHaveLength(1);
    expect(page.events.filter((event) => event.type === 'tool.failed')).toHaveLength(6);

    const serialized = JSON.stringify(failed.map((event) => event.payload));
    expect(serialized).not.toContain('Web search cancelled');
    expect(serialized).not.toContain('Tool execution interrupted');
    expect(serialized).not.toContain('denied by user');
    expect(page.events.every((event) => event.containsSensitiveContent === false)).toBe(true);
    controller.abort();
  });

  it('reads schema-v2 session_part rows for tools and conversation text', async () => {
    const directory = fixtureDirectory();
    const { db, path } = createV2Database(directory);
    db.prepare('INSERT INTO project (id, worktree, name) VALUES (?, ?, ?)').run('p1', directory, 'project');
    const now = Date.now();
    insertSession(db, { id: 'part-session', time: now });
    // Current schema versions keep message content empty and store parts separately.
    insertAssistantMessage(db, { id: 'msg-parts', sessionId: 'part-session', time: now, content: [] });
    insertPart(db, {
      messageId: 'msg-parts', sessionId: 'part-session', ordinal: 0, type: 'text', time: now,
      data: { type: 'text', text: 'Part-based answer' },
    });
    insertPart(db, {
      messageId: 'msg-parts', sessionId: 'part-session', ordinal: 1, type: 'tool', callId: 'call-ok', time: now,
      data: { type: 'tool', id: 'call-ok', name: 'bash', state: { status: 'completed' } },
    });
    insertPart(db, {
      messageId: 'msg-parts', sessionId: 'part-session', ordinal: 2, type: 'tool', callId: 'call-denied', time: now,
      data: {
        type: 'tool', id: 'call-denied', name: 'write',
        state: { status: 'error', error: { type: 'permission.rejected', message: 'User denied the write' } },
      },
    });

    const controller = new AbortController();
    const adapter = createOpenCodeAdapter(options(path));
    adapters.push(adapter);
    await adapter.connect(connection(controller.signal, now - 300_000, true));
    const page = await adapter.backfill(null, 10);

    const completed = page.events.filter((event) => event.type === 'tool.completed');
    expect(completed).toHaveLength(1);
    expect(completed[0]?.payload).toMatchObject({ tool: 'bash', invocationId: 'call-ok' });
    const failed = page.events.filter((event) => event.type === 'tool.failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]?.payload).toMatchObject({ tool: 'write', outcome: 'denied' });
    expect(JSON.stringify(page.events)).not.toContain('User denied the write');

    const getHistory = adapter.getMessageHistory;
    if (!getHistory) throw new Error('adapter must expose getMessageHistory');
    const history = await getHistory.call(adapter, 'opencode:conn1:runtime:part-session', null, 10);
    expect(history.messages).toMatchObject([
      { kind: 'response', text: 'Part-based answer', state: 'complete' },
    ]);
    controller.abort();
  });

  it('orders session_part rows numerically across pages and reads identity from columns', async () => {
    const directory = fixtureDirectory();
    const { db, path } = createV2Database(directory);
    db.prepare('INSERT INTO project (id, worktree, name) VALUES (?, ?, ?)').run('p1', directory, 'project');
    const now = Date.now();
    insertSession(db, { id: 'ordinal-session', time: now });
    insertAssistantMessage(db, { id: 'msg-ordinals', sessionId: 'ordinal-session', time: now, content: [] });
    for (let ordinal = 0; ordinal < 12; ordinal++) {
      insertPart(db, {
        messageId: 'msg-ordinals', sessionId: 'ordinal-session', ordinal, type: 'tool',
        callId: `call-${ordinal}`, time: now,
        data: { type: 'tool', state: { status: 'completed' } },
      });
    }

    const controller = new AbortController();
    const adapter = createOpenCodeAdapter(options(path, { scanLimit: 5 }));
    adapters.push(adapter);
    const events: AdapterEvent[] = [];
    await adapter.connect(connection(controller.signal, now - 300_000));
    await adapter.subscribe((event) => events.push(event));
    await waitFor(() => events.filter((event) => event.type === 'tool.completed').length === 12);

    const completed = events.filter((event) => event.type === 'tool.completed');
    expect(completed.map((event) => (event.payload as { invocationId?: string }).invocationId))
      .toEqual(Array.from({ length: 12 }, (_, ordinal) => `call-${ordinal}`));
    expect(completed.every((event) => (event.payload as { tool?: string }).tool === 'tool')).toBe(true);
    expect(new Set(completed.map((event) => event.eventId)).size).toBe(12);
    controller.abort();
  });

  it('backfills a same-timestamp part bucket larger than the page size', async () => {
    const directory = fixtureDirectory();
    const { db, path } = createV2Database(directory);
    db.prepare('INSERT INTO project (id, worktree, name) VALUES (?, ?, ?)').run('p1', directory, 'project');
    const now = Date.now();
    insertSession(db, { id: 'backfill-session', time: now });
    insertAssistantMessage(db, { id: 'msg-backfill', sessionId: 'backfill-session', time: now, content: [] });
    for (let ordinal = 0; ordinal < 12; ordinal++) {
      insertPart(db, {
        messageId: 'msg-backfill', sessionId: 'backfill-session', ordinal, type: 'tool',
        callId: `bf-${ordinal}`, time: now,
        data: { type: 'tool', state: { status: 'completed' } },
      });
    }

    const controller = new AbortController();
    const adapter = createOpenCodeAdapter(options(path, { scanLimit: 5 }));
    adapters.push(adapter);
    await adapter.connect(connection(controller.signal, now - 300_000));

    const events: AdapterEvent[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      const result = await adapter.backfill(cursor, 5);
      events.push(...result.events);
      cursor = result.nextCursor;
      if (!result.hasMore) break;
    }

    const completed = events.filter((event) => event.type === 'tool.completed');
    expect(completed.map((event) => (event.payload as { invocationId?: string }).invocationId))
      .toEqual(Array.from({ length: 12 }, (_, ordinal) => `bf-${ordinal}`));
    controller.abort();
  });

  it('emits parts without any timestamp instead of dropping them', async () => {
    const { db, path } = createV2Database(fixtureDirectory());
    const now = Date.now();
    insertSession(db, { id: 'unknown-time', time: now });
    insertAssistantMessage(db, { id: 'msg-unknown', sessionId: 'unknown-time', time: now, content: [] });
    db.prepare(`INSERT INTO session_part
      (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run('msg-unknown', 'unknown-time', 0, 'tool', 'call-unknown', null, null,
        JSON.stringify({ type: 'tool', name: 'bash', state: { status: 'completed' } }));

    const controller = new AbortController();
    const adapter = createOpenCodeAdapter(options(path));
    adapters.push(adapter);
    await adapter.connect(connection(controller.signal, now - 300_000));
    const page = await adapter.backfill(null, 10);

    const event = page.events.find((candidate) => candidate.eventId.endsWith(':msg-unknown:0'));
    expect(event).toMatchObject({
      type: 'tool.completed', quality: 'estimated', payload: { tool: 'bash', invocationId: 'call-unknown' },
    });
    expect(event?.sourceTimestamp).toBeUndefined();
    controller.abort();
  });

  it('uses the session_part type column when the row data omits it', async () => {
    const directory = fixtureDirectory();
    const { db, path } = createV2Database(directory);
    db.prepare('INSERT INTO project (id, worktree, name) VALUES (?, ?, ?)').run('p1', directory, 'project');
    const now = Date.now();
    insertSession(db, { id: 'type-session', time: now });
    insertAssistantMessage(db, { id: 'msg-type', sessionId: 'type-session', time: now, content: [] });
    insertPart(db, {
      messageId: 'msg-type', sessionId: 'type-session', ordinal: 0, type: 'tool', callId: 'call-type', time: now,
      data: { name: 'bash', state: { status: 'completed' } },
    });

    const controller = new AbortController();
    const adapter = createOpenCodeAdapter(options(path));
    adapters.push(adapter);
    await adapter.connect(connection(controller.signal, now - 300_000));
    const page = await adapter.backfill(null, 10);

    const completed = page.events.filter((event) => event.type === 'tool.completed');
    expect(completed).toHaveLength(1);
    expect(completed[0]?.payload).toMatchObject({ tool: 'bash', invocationId: 'call-type' });
    controller.abort();
  });

  it('pairs tool calls from the part payload id when call_id is NULL', async () => {
    const directory = fixtureDirectory();
    const { db, path } = createV2Database(directory);
    db.prepare('INSERT INTO project (id, worktree, name) VALUES (?, ?, ?)').run('p1', directory, 'project');
    const now = Date.now();
    insertSession(db, { id: 'inline-call', time: now });
    insertAssistantMessage(db, { id: 'msg-inline', sessionId: 'inline-call', time: now, content: [] });
    insertPart(db, {
      messageId: 'msg-inline', sessionId: 'inline-call', ordinal: 0, type: 'tool', time: now,
      data: { type: 'tool', id: 'call-inline', name: 'bash', state: { status: 'completed' } },
    });

    const controller = new AbortController();
    const adapter = createOpenCodeAdapter(options(path));
    adapters.push(adapter);
    await adapter.connect(connection(controller.signal, now - 300_000));
    const page = await adapter.backfill(null, 10);

    const completed = page.events.filter((event) => event.type === 'tool.completed');
    expect(completed).toHaveLength(1);
    expect(completed[0]?.payload).toMatchObject({ tool: 'bash', invocationId: 'call-inline' });
    controller.abort();
  });

  it('omits a missing call_id column instead of failing every poll', async () => {
    const directory = fixtureDirectory();
    const { db, path } = createV2Database(directory);
    db.prepare('INSERT INTO project (id, worktree, name) VALUES (?, ?, ?)').run('p1', directory, 'project');
    db.exec('ALTER TABLE session_part RENAME COLUMN call_id TO call_ref');
    const now = Date.now();
    insertSession(db, { id: 'renamed-call', time: now });
    insertAssistantMessage(db, { id: 'msg-renamed', sessionId: 'renamed-call', time: now, content: [] });
    db.prepare(`INSERT INTO session_part (message_id, session_id, ordinal, type, time_created, time_updated, data)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run('msg-renamed', 'renamed-call', 0, 'tool', now - 100, now,
        JSON.stringify({ type: 'tool', id: 'call-renamed', name: 'bash', state: { status: 'completed' } }));

    const controller = new AbortController();
    const adapter = createOpenCodeAdapter(options(path));
    adapters.push(adapter);
    await adapter.connect(connection(controller.signal, now - 300_000));
    const page = await adapter.backfill(null, 10);

    const completed = page.events.filter((event) => event.type === 'tool.completed');
    expect(completed).toHaveLength(1);
    expect(completed[0]?.payload).toMatchObject({ tool: 'bash', invocationId: 'call-renamed' });
    controller.abort();
  });

  it('treats a part table without the cursor columns as unavailable', () => {
    const { db, path } = createV2Database(fixtureDirectory());
    db.exec('ALTER TABLE session_part RENAME COLUMN ordinal TO position');
    const reader = OpenCodeReader.open(path);
    try {
      expect(reader.listParts(0, 50)).toEqual([]);
      expect(reader.partsForSession('any-session', 50)).toEqual([]);
    } finally {
      reader.close();
    }
  });

  it('falls back to creation time for parts and never guesses epoch zero', () => {
    const { db, path } = createV2Database(fixtureDirectory());
    const createdAt = Date.now() - 5_000;
    const insert = db.prepare(`INSERT INTO session_part
      (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    insert.run('msg-null-update', 'null-session', 0, 'tool', 'call-created-only', createdAt, null,
      JSON.stringify({ type: 'tool', state: { status: 'completed' } }));
    insert.run('msg-null-both', 'null-session', 0, 'tool', 'call-unknown-time', null, null,
      JSON.stringify({ type: 'tool', state: { status: 'completed' } }));

    const reader = OpenCodeReader.open(path);
    try {
      const listed = reader.listParts(0, 50);
      const createdOnly = listed.find((row) => row.callId === 'call-created-only');
      expect(createdOnly?.timeUpdated).toBe(createdAt);
      expect(createdOnly?.id).toBe('msg-null-update:0');
      const unknownTime = listed.find((row) => row.callId === 'call-unknown-time');
      expect(unknownTime?.timeUpdated).toBeNull();
      expect(unknownTime?.timeCreated).toBeNull();

      const all = reader.partsForSession('null-session', 50);
      const unknown = all.find((row) => row.callId === 'call-unknown-time');
      expect(unknown?.timeUpdated).toBeNull();
      expect(unknown?.timeCreated).toBeNull();
    } finally {
      reader.close();
    }
  });

  it('selects timed parts in cursor order so reserved untimed rows cannot skip one', () => {
    const { db, path } = createV2Database(fixtureDirectory());
    const insert = db.prepare(`INSERT INTO session_part
      (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    // Creation order is the reverse of the update (cursor) order.
    insert.run('m1', 's', 0, 'tool', 'c1', 5_000, 1_000, '{}');
    insert.run('m2', 's', 0, 'tool', 'c2', 4_000, 2_000, '{}');
    insert.run('m3', 's', 0, 'tool', 'c3', 3_000, 3_000, '{}');
    insert.run('u1', 's', 0, 'tool', 'c4', null, null, '{}');

    const reader = OpenCodeReader.open(path);
    try {
      const first = reader.listParts(0, 3, '');
      const firstIds = first.map((row) => row.id);
      // The reserved untimed slot leaves room for only two timed rows: they must be the
      // first two in cursor order, not whichever have the earliest creation time.
      expect(firstIds).toContain('m1:0');
      expect(firstIds).not.toContain('m3:0');

      const lastTimed = first
        .filter((row) => row.timeUpdated !== null)
        .reduce((best, row) => (!best || (row.timeUpdated ?? 0) > (best.timeUpdated ?? 0)
          || (row.timeUpdated === best.timeUpdated && row.id > best.id) ? row : best));
      const second = reader.listParts(lastTimed.timeUpdated ?? 0, 3, lastTimed.id);
      const allIds = [...firstIds, ...second.map((row) => row.id)];
      expect(allIds).toEqual(expect.arrayContaining(['m1:0', 'm2:0', 'm3:0']));
    } finally {
      reader.close();
    }
  });

  it('reads legacy deltas and ends the task on a legacy idle message', async () => {
    const directory = fixtureDirectory();
    const { db, path } = createV2Database(directory);
    db.exec(`
      ALTER TABLE session_v2 RENAME TO session;
      ALTER TABLE session_message RENAME TO message;
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT,
        time_created INTEGER, time_updated INTEGER, data TEXT);
    `);
    const now = Date.now();
    db.prepare(`INSERT INTO session (id, project_id, directory, title, version, time_created, time_updated)
      VALUES ('sess-parent', 'p1', 'project', 'Legacy session', '1.0.0', ?, ?)`).run(now, now);
    const insert = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)');
    insert.run('msg-empty', 'sess-parent', 'ignored', now, now,
      JSON.stringify({ role: 'assistant', time: { completed: now }, tokens: {} }));

    const controller = new AbortController();
    const adapter = createOpenCodeAdapter(options(path, { scanLimit: 4 }));
    adapters.push(adapter);
    await adapter.connect(connection(controller.signal, now - 3_600_000, true));
    const events: AdapterEvent[] = [];
    await adapter.subscribe((event) => events.push(event));

    await waitFor(() => events.some((event) => event.type === 'metric.usage'));
    const usage = events.find((event) => event.type === 'metric.usage');
    expect(usage?.quality).toBe('unavailable');
    expect(usage?.payload).toMatchObject({
      inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null,
    });
    insert.run('msg-idle', 'sess-parent', 'ignored', now + 1, now + 1, JSON.stringify({ type: 'idle' }));
    await waitFor(() => events.some((event) => event.type === 'task.completed'));
    expect(events.find((event) => event.type === 'agent.status')?.payload).toMatchObject({
      status: 'completed', statusProvenance: { quality: 'derived', method: 'inferred' },
    });
    expect(events.find((event) => event.type === 'task.completed')).toMatchObject({
      taskId: 'opencode:conn1:task:sess-parent', payload: { title: 'Legacy session' },
    });
    const insertPart = db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)');
    for (let index = 0; index < 18; index++) {
      insertPart.run(`part-${index}`, 'msg-empty', 'sess-parent', now, now + 2,
        JSON.stringify({ type: 'tool', tool: 'bash', state: { status: 'completed' } }));
    }
    await waitFor(() => events.filter((event) => event.type === 'tool.completed').length === 18);
    controller.abort();
  });

  it('maps parent and child sessions and uses bounded metadata titles or ID suffixes', async () => {
    const directory = fixtureDirectory();
    const { db, path } = createV2Database(directory);
    db.prepare('INSERT INTO project (id, worktree, name) VALUES (?, ?, ?)').run('p1', directory, 'project');
    const now = Date.now();
    insertSession(db, { id: 'sess-orchestrator', time: now - 10_000, title: 'Orchestrator title' });
    insertSession(db, { id: 'sess-child', parentId: 'sess-orchestrator', time: now, title: '  ' + 'A'.repeat(70) });
    insertSession(db, { id: 'ses_shared-prefix-abc987654321', time: now, title: ' ' });

    const controller = new AbortController();
    const adapter = createOpenCodeAdapter(options(path));
    adapters.push(adapter);
    const events: AdapterEvent[] = [];
    await adapter.connect(connection(controller.signal, now - 3_600_000, true));
    await adapter.subscribe((event) => events.push(event));

    await waitFor(() => events.filter((event) => event.type === 'agent.started').length === 3);
    const child = events.find((event) => event.agentId?.endsWith('sess-child'));
    expect(child).toMatchObject({
      type: 'agent.started',
      parentAgentId: 'opencode:conn1:agent:sess-orchestrator',
      quality: 'derived',
    });
    expect(child?.payload).toMatchObject({ status: 'active', name: `OpenCode · ${'A'.repeat(48)}…` });
    expect(events.find((event) => event.agentId?.endsWith('abc987654321'))?.payload)
      .toMatchObject({ name: 'OpenCode ses_shared-prefix-abc987654321' });
    controller.abort();
  });

  it('projects exact streaming session totals and completes the task without a stall alert', async () => {
    const { db, path } = createV2Database(fixtureDirectory());
    const now = Date.now();
    insertSession(db, { id: 'streaming-session', time: now, title: 'Ship the feature' });
    db.prepare('UPDATE session_v2 SET time_busy = ?, time_suspended = ?').run(now, now + 1);
    for (let index = 0; index < 89; index++) {
      insertAssistantMessage(db, {
        id: `msg-${index}`, sessionId: 'streaming-session', time: now,
        tokens: { input: 1, output: 0 },
      });
    }
    const controller = new AbortController();
    const adapter = createOpenCodeAdapter(options(path, { scanLimit: 20 }));
    adapters.push(adapter);
    const events: AdapterEvent[] = [];
    const projection = new Projection();
    projection.reset('ws1');
    const alerts = new AlertEngine();
    const settings = defaultSettings();
    const bus = new EventBus(() => true, (event) => {
      projection.apply(event);
      alerts.evaluate(event, settings);
    });
    const enqueueResults: string[] = [];
    await adapter.connect(connection(controller.signal, now - 60_000, true));
    await adapter.subscribe((event) => {
      events.push(event);
      enqueueResults.push(bus.enqueue(event));
    });
    await waitFor(() => events.some((event) => event.type === 'task.started'));
    expect(projection.agentList()[0]?.status).toBe('active');

    const updateMessage = db.prepare(`UPDATE session_message SET data = ?, time_updated = ? WHERE id = ?`);
    const updateTotals = db.prepare(`UPDATE session_v2 SET time_updated = ?, tokens_input = ?, tokens_output = ?,
      tokens_reasoning = ?, tokens_cache_read = ?, tokens_cache_write = ?`);
    for (const count of [30, 60, 89]) {
      const timestamp = now + count;
      const tokens = { input: 120, output: 45, reasoning: 7, cache: { read: 30, write: 11 } };
      const start = count === 89 ? 60 : count - 30;
      for (let index = start; index < count; index++) {
        updateMessage.run(JSON.stringify({ tokens, time: { completed: timestamp } }), timestamp, `msg-${index}`);
      }
      updateTotals.run(timestamp, count * 120, count * 45, count * 7, count * 30, count * 11);
      await waitFor(() => events.some((event) => event.type === 'metric.usage' && event.payload.inputTokens === count * 120));
      expect(projection.agentList()[0]?.status).toBe('active');
    }
    expect(events.some((event) => event.type === 'task.blocked')).toBe(false);
    db.prepare("UPDATE session_v2 SET time_idle = ?, idle_outcome = 'succeeded', time_updated = ?").run(now + 102, now + 102);
    db.prepare("INSERT INTO session_message VALUES ('msg-idle', 'streaming-session', 'idle', ?, ?, '{}')").run(now + 102, now + 102);
    await waitFor(() => events.some((event) => event.type === 'task.completed'));
    bus.flush();

    const snapshot = projection.snapshot(null, []);
    expect(enqueueResults).not.toContain('overloaded');
    expect(snapshot.agents).toMatchObject([{
      status: 'completed', name: 'OpenCode · Ship the feature', taskId: 'opencode:conn1:task:streaming-session',
    }]);
    expect(snapshot.tasks).toMatchObject([{
      title: 'Ship the feature', status: 'completed', ownerAgentId: snapshot.agents[0]?.id,
    }]);
    const usage = snapshot.rollups.find((rollup) => rollup.scope.kind === 'agent');
    expect(usage).toMatchObject({
      inputTokens: { value: 10680, quality: 'exact' }, outputTokens: { value: 4005 },
      reasoningTokens: { value: 623 }, cacheReadTokens: { value: 2670 }, cacheWriteTokens: { value: 979 },
    });
    expect(events.filter((event) => event.type === 'task.assigned')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'metric.usage').every((event) => event.payload.usageMode === 'cumulative')).toBe(true);
    expect(alerts.sweep(projection.agentList(), settings, Date.now() + 3_600_000)).toEqual([]);
    controller.abort();
  });

  it('keeps session text out of every event with capture off', async () => {
    const { db, path } = createV2Database(fixtureDirectory());
    const now = Date.now();
    for (const id of ['ses_first-111111111111', 'ses_other-111111111111']) {
      insertSession(db, { id, time: now, title: 'Private prompt-derived title' });
    }
    db.prepare("UPDATE session_v2 SET time_idle = ?, idle_outcome = 'succeeded'").run(now);
    const controller = new AbortController();
    const adapter = createOpenCodeAdapter(options(path));
    adapters.push(adapter);
    const events: AdapterEvent[] = [];
    await adapter.connect(connection(controller.signal, now - 60_000));
    await adapter.subscribe((event) => events.push(event));
    await waitFor(() => events.filter((event) => event.type === 'task.completed').length === 2);
    expect(events.filter((event) => event.type === 'agent.started').map((event) => event.payload.name))
      .toEqual(['OpenCode ses_first-111111111111', 'OpenCode ses_other-111111111111']);
    expect(JSON.stringify(events)).not.toContain('Private prompt-derived title');
  });

  it('uses changes in lifecycle durations to detect resume and keeps an idle pause open', async () => {
    const { db, path } = createV2Database(fixtureDirectory());
    const now = Date.now();
    insertSession(db, { id: 'duration-session', time: now });
    db.prepare('UPDATE session_v2 SET time_busy = ?').run(10_000);
    const controller = new AbortController();
    const adapter = createOpenCodeAdapter(options(path));
    adapters.push(adapter);
    const events: AdapterEvent[] = [];
    const projection = new Projection();
    projection.reset('ws1');
    const bus = new EventBus(() => true, (event) => projection.apply(event));
    await adapter.connect(connection(controller.signal, now - 60_000));
    await adapter.subscribe((event) => { events.push(event); bus.enqueue(event); });
    await waitFor(() => events.some((event) => event.type === 'task.started'));
    const transition = async (busy: number, suspended: number, idle: number, outcome: string | null, status: string) => {
      const prior = events.length;
      db.prepare('UPDATE session_v2 SET time_busy = ?, time_suspended = ?, time_idle = ?, idle_outcome = ?, time_updated = ?')
        .run(busy, suspended, idle, outcome, now + prior);
      await waitFor(() => events.slice(prior).some((event) => event.type === 'agent.status' && event.payload.status === status));
      bus.flush();
    };
    await transition(10_000, 300_000, 0, null, 'active');
    await transition(30_000, 300_000, 0, null, 'active');
    await transition(30_000, 300_000, 600_000, null, 'idle');
    expect(projection.snapshot(null, []).tasks[0]).toMatchObject({ status: 'active' });
    expect(events.filter((event) => event.type === 'task.completed')).toHaveLength(0);
    await transition(40_000, 300_000, 600_000, null, 'active');
    expect(events.filter((event) => event.type === 'task.started')).toHaveLength(1);
    await transition(40_000, 300_000, 610_000, 'succeeded', 'completed');
    const task = projection.snapshot(null, []).tasks[0];
    projection.apply(normalizedEvent('task.started', {}, {
      workSessionId: 'ws1', taskId: task?.id ?? '', observedTimestamp: new Date(Date.now() + 1).toISOString(),
      sourceTimestamp: new Date(now).toISOString(),
    }));
    expect(projection.snapshot(null, []).tasks[0]).toMatchObject({
      status: 'completed', completedAt: task?.completedAt,
    });
    await transition(50_000, 300_000, 610_000, 'succeeded', 'active');
    expect(projection.snapshot(null, []).tasks[0]?.completedAt).toBeUndefined();
  });

  it('treats a suspended-only session as idle until work starts', async () => {
    const { db, path } = createV2Database(fixtureDirectory());
    const now = Date.now();
    insertSession(db, { id: 'suspended-only', time: now });
    db.prepare('UPDATE session_v2 SET time_suspended = ?').run(now);
    const adapter = createOpenCodeAdapter(options(path));
    adapters.push(adapter);
    const controller = new AbortController();
    const events: AdapterEvent[] = [];
    await adapter.connect(connection(controller.signal, now - 60_000));
    await adapter.subscribe((event) => events.push(event));
    await waitFor(() => events.some((event) => event.type === 'task.updated'));
    expect(events.find((event) => event.type === 'agent.started')?.payload).toMatchObject({ status: 'idle' });
    expect(events.some((event) => event.type === 'task.started' || event.type === 'task.completed')).toBe(false);
    db.prepare('UPDATE session_v2 SET time_busy = ?, time_updated = ?').run(now + 1, now + 1);
    await waitFor(() => events.some((event) => event.type === 'task.started'));
    expect(events.find((event) => event.type === 'agent.status')?.payload).toMatchObject({ status: 'active' });
  });

  it('caps tools in one message before the host queue can overflow', async () => {
    const { db, path } = createV2Database(fixtureDirectory());
    const now = Date.now();
    insertSession(db, { id: 'tool-session', time: now, tokens: 10 });
    insertAssistantMessage(db, {
      id: 'msg-tools', sessionId: 'tool-session', time: now,
      content: Array.from({ length: 140 }, (_, index) => ({
        type: 'tool', id: `tool-${index}`, name: 'bash', state: { status: 'completed' },
      })),
    });
    const adapter = createOpenCodeAdapter(options(path));
    adapters.push(adapter);
    const controller = new AbortController();
    const bus = new EventBus(() => true, () => undefined);
    const events: AdapterEvent[] = [];
    await adapter.connect(connection(controller.signal, now - 60_000));
    await adapter.subscribe((event) => { events.push(event); bus.enqueue(event); });
    await waitFor(() => events.some((event) => event.type === 'tool.completed'));
    expect(events.filter((event) => event.type === 'tool.completed')).toHaveLength(64);
    expect(bus.statsSnapshot().overloaded).toBe(0);
  });

  it('replaces message fallback with exact totals and follows a counter reset down to zero', async () => {
    const { db, path } = createV2Database(fixtureDirectory());
    const now = Date.now();
    insertSession(db, { id: 'usage-session', time: now });
    db.prepare(`UPDATE session_v2 SET tokens_input = NULL, tokens_output = NULL, tokens_reasoning = NULL,
      tokens_cache_read = NULL, tokens_cache_write = NULL`).run();
    const controller = new AbortController();
    const adapter = createOpenCodeAdapter(options(path));
    adapters.push(adapter);
    const projection = new Projection();
    projection.reset('ws1');
    const bus = new EventBus(() => true, (event) => projection.apply(event));
    const events: AdapterEvent[] = [];
    await adapter.connect(connection(controller.signal, now - 60_000));
    await adapter.subscribe((event) => { events.push(event); bus.enqueue(event); });
    await waitFor(() => events.some((event) => event.type === 'metric.usage' && event.quality === 'unavailable'));
    insertAssistantMessage(db, { id: 'msg-usage', sessionId: 'usage-session', time: now + 1 });
    const rollup = () => projection.snapshot(null, []).rollups.find((row) => row.scope.kind === 'agent');
    await waitFor(() => rollup()?.inputTokens.value === 120);
    const totals = db.prepare('UPDATE session_v2 SET tokens_input = ?, tokens_output = ?, time_updated = ?');
    totals.run(200, 30, now + 2);
    await waitFor(() => rollup()?.inputTokens.value === 200);
    expect(rollup()?.inputTokens.quality).toBe('exact');
    totals.run(0, 0, now + 3);
    await waitFor(() => rollup()?.inputTokens.value === 0);
    totals.run(9, 2, now + 4);
    await waitFor(() => rollup()?.inputTokens.value === 9);
    const usage = events.filter((event) => event.type === 'metric.usage');
    expect(new Set(usage.map((event) => event.payload.usageKey)).size).toBe(1);
    expect(new Set(usage.map((event) => event.payload.counterEpoch)).size).toBe(4);
  });

  it('reports absent and corrupt databases as degraded without throwing', async () => {
    const directory = fixtureDirectory();
    const missing = createOpenCodeAdapter(options(join(directory, 'absent.db')));
    adapters.push(missing);
    const controller = new AbortController();
    expect(await missing.detect(controller.signal)).toMatchObject({ detected: false });
    await missing.connect(connection(controller.signal, Date.now() - 60_000));
    expect(missing.getHealth()).toMatchObject({ status: 'degraded', reason: 'OpenCode database not found' });
    expect(await missing.listSessions()).toEqual([]);
    expect(await missing.backfill(null, 10)).toMatchObject({ events: [] });

    const corruptPath = join(directory, 'corrupt.db');
    writeFileSync(corruptPath, 'this is not a sqlite database');
    const corrupt = createOpenCodeAdapter(options(corruptPath));
    adapters.push(corrupt);
    expect(await corrupt.detect(controller.signal)).toMatchObject({ detected: false, reason: 'OpenCode database unreadable' });
    await corrupt.connect(connection(controller.signal, Date.now() - 60_000));
    expect(corrupt.getHealth()).toMatchObject({ status: 'degraded', reason: 'OpenCode database unreadable' });
    expect(await corrupt.subscribe(() => undefined)).toBeTypeOf('function');
    controller.abort();
  });

  it('skips invalid, truncated and oversized message data without crashing', async () => {
    const { db, path } = createV2Database(fixtureDirectory());
    const now = Date.now();
    insertSession(db, { id: 'bad-data', time: now });
    const insert = db.prepare(
      'INSERT INTO session_message (id, session_id, type, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)',
    );
    insert.run('msg-invalid', 'bad-data', 'assistant', now - 4000, now - 3000, '{ this is not json');
    insert.run('msg-truncated', 'bad-data', 'assistant', now - 4000, now - 2000, '{"tokens":{"input":7');
    // The oversized cell mirrors a valid assistant message, so it would emit usage and
    // completion events if the reader parsed it; only the size cap can suppress it.
    insert.run('msg-huge', 'bad-data', 'assistant', now - 4000, now - 1000,
      JSON.stringify({
        time: { created: now - 4000, completed: now - 1000 },
        tokens: { input: 999, output: 999 },
        finish: 'stop',
        content: [{ type: 'text', text: 'x'.repeat(4_000_001) }],
      }));
    insertAssistantMessage(db, { id: 'msg-valid', sessionId: 'bad-data', time: now });

    const controller = new AbortController();
    const adapter = createOpenCodeAdapter(options(path));
    adapters.push(adapter);
    await adapter.connect(connection(controller.signal, now - 600_000));
    const events: AdapterEvent[] = [];
    await adapter.subscribe((event) => events.push(event));

    await waitFor(() => events.some((event) => event.type === 'metric.usage' && event.payload.inputTokens === 120));
    const completed = events.filter((event) => event.type === 'response.completed');
    expect(completed.map((event) => event.payload.messageId)).toContain('msg-valid');
    expect(completed.map((event) => event.payload.messageId)).not.toContain('msg-invalid');
    expect(completed.map((event) => event.payload.messageId)).not.toContain('msg-truncated');
    expect(completed.map((event) => event.payload.messageId)).not.toContain('msg-huge');
    // The oversized assistant row is dropped as unknown, while the valid twin is kept.
    const usage = events.filter((event) => event.type === 'metric.usage');
    expect(usage.some((event) => event.payload.inputTokens === 120)).toBe(true);
    expect(usage.some((event) => event.payload.inputTokens === 999)).toBe(false);
    controller.abort();
  });

  it('treats an empty database file as unreadable and re-detects a replaced file', async () => {
    const directory = fixtureDirectory();
    const path = join(directory, 'opencode.db');
    writeFileSync(path, '');
    const controller = new AbortController();
    const adapter = createOpenCodeAdapter(options(path));
    adapters.push(adapter);

    expect(await adapter.detect(controller.signal)).toMatchObject({ detected: false });
    await adapter.connect(connection(controller.signal, Date.now() - 60_000));
    expect(adapter.getHealth()).toMatchObject({ status: 'degraded', reason: 'OpenCode database unreadable' });
    expect(await adapter.listSessions()).toEqual([]);
    expect(await adapter.subscribe(() => undefined)).toBeTypeOf('function');

    // Replace the file in place with a readable database seeded with a session.
    const now = Date.now();
    const { db } = createV2Database(directory);
    insertSession(db, { id: 'replacement-session', time: now });
    expect(await adapter.detect(controller.signal)).toMatchObject({ detected: true });

    // Reconnecting must open the replacement file, not serve a cached empty reader.
    await adapter.disconnect();
    await adapter.connect(connection(controller.signal, now - 60_000));
    const sessions = await adapter.listSessions();
    expect(sessions.map((session) => session.sourceSessionId)).toContain('replacement-session');
    controller.abort();
  });

  it('truncates a unicode display name without splitting a surrogate pair', async () => {
    const { db, path } = createV2Database(fixtureDirectory());
    const now = Date.now();
    // The 60-code-unit name limit lands on the emoji's two surrogate halves.
    insertSession(db, { id: 'unicode-session', time: now, title: `${'a'.repeat(47)}🚀${'b'.repeat(20)}` });

    const controller = new AbortController();
    const adapter = createOpenCodeAdapter(options(path));
    adapters.push(adapter);
    const events: AdapterEvent[] = [];
    await adapter.connect(connection(controller.signal, now - 60_000, true));
    await adapter.subscribe((event) => events.push(event));
    await waitFor(() => events.some((event) => event.type === 'agent.started'));

    const name = events.find((event) => event.type === 'agent.started')?.payload.name;
    expect(typeof name).toBe('string');
    expect(name).toContain('🚀');
    expect(name?.endsWith('…')).toBe(true);
    // A lone high/low surrogate is not valid UTF-16 text.
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(name ?? '')).toBe(false);
    controller.abort();
  });

  it('backfills only after the WorkSession boundary and honours the limit', async () => {
    const directory = fixtureDirectory();
    const { db, path } = createV2Database(directory);
    db.prepare('INSERT INTO project (id, worktree, name) VALUES (?, ?, ?)').run('p1', directory, 'project');
    const now = Date.now();
    insertSession(db, { id: 'sess-parent', time: now });
    insertAssistantMessage(db, { id: 'msg-old', sessionId: 'sess-parent', time: now - 600_000 });
    insertAssistantMessage(db, { id: 'msg-new', sessionId: 'sess-parent', time: now - 1_000 });

    const controller = new AbortController();
    const adapter = createOpenCodeAdapter(options(path));
    adapters.push(adapter);
    await adapter.connect(connection(controller.signal, now - 300_000));
    const page = await adapter.backfill(null, 10);
    const eventIds = page.events.map((event) => event.eventId);
    expect(eventIds.some((id) => id.includes(':msg-new'))).toBe(true);
    expect(eventIds.some((id) => id.includes(':msg-old'))).toBe(false);
    expect(page.hasMore).toBe(false);
    controller.abort();
  });
});
