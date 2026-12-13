import { createHash } from 'node:crypto';
import { mkdir, open, readFile, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { AdapterEvent } from '@aidash/contracts';
import {
  ClineAdapter, createClineAdapter, createKiloAdapter, createRooAdapter,
  type ClineAdapterOptions, type ClineLabel,
} from '../../src/adapters/cline/index.js';
import { clineRoots, kiloRoots, rooRoots } from '../../src/adapters/cline/paths.js';
import { PathDeniedError, PathGuard } from '../../src/adapters/shared/pathGuard.js';
import { PollScheduler } from '../../src/adapters/shared/pollScheduler.js';
import {
  cleanupTempDirs, copyFixture, eventsOfType, FIXTURES, makeConnection, makeHome,
} from './support.js';

afterAll(cleanupTempDirs);

const TASK_ID = 'task-alpha';
const TASK_HASH = taskHash(TASK_ID);
const RUNTIME_ID = `cline:conn-test:${TASK_HASH}`;
const BOUNDARY = '2026-11-28T09:59:00.000Z';
const CLINE_TASKS = 'appdata/Code/User/globalStorage/saoudrizwan.claude-dev/tasks';
const ROO_TASKS = 'appdata/Code/User/globalStorage/rooveterinaryinc.roo-cline/tasks';
const KILO_TASKS = 'appdata/Code/User/globalStorage/kilocode.kilo-code/tasks';

/** Mirrors the adapter's opaque id derivation. */
function taskHash(taskId: string): string {
  return createHash('sha256').update(taskId).digest('hex').slice(0, 16);
}

const PROMPT_MARKER = 'Synthetic prompt text alpha';
const REQUEST_MARKER = 'SYNTHETIC REQUEST BODY alpha';
const TOOL_MARKER = 'SYNTHETIC TOOL OUTPUT gamma';
const ERROR_MARKER = 'SYNTHETIC ERROR DETAIL alpha';
const FAILURE_MARKER = 'SYNTHETIC FAILURE DETAIL beta';
const GARBAGE_MARKER = 'SYNTHETIC GARBAGE text';
const FILE_MARKER = '/synthetic/secret-file-alpha.ts';

function optionsFor(home: string): ClineAdapterOptions {
  return {
    homeDir: home,
    appData: join(home, 'appdata'),
    env: {},
    platform: 'win32',
    discoveryIntervalMs: 0,
  };
}

async function installTask(home: string, tasksRelative = CLINE_TASKS): Promise<string> {
  return installTaskNamed(home, tasksRelative, TASK_ID);
}

async function installTaskNamed(home: string, tasksRelative: string, taskId: string): Promise<string> {
  const relative = `${tasksRelative}/${taskId}`;
  await copyFixture(home, `${relative}/ui_messages.json`, 'cline/task-alpha/ui_messages.json');
  await copyFixture(home, `${relative}/task_metadata.json`, 'cline/task-alpha/task_metadata.json');
  return join(home, relative, 'ui_messages.json');
}

async function fixtureRows(): Promise<Record<string, unknown>[]> {
  return JSON.parse(await readFile(join(FIXTURES, 'cline/task-alpha/ui_messages.json'), 'utf8')) as Record<string, unknown>[];
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('ClineAdapter', () => {
  it('detects an installed task directory only when one root exists', async () => {
    const home = await makeHome('cline-detect');
    const adapter = createClineAdapter(optionsFor(home));
    const controller = new AbortController();

    await expect(adapter.detect(controller.signal)).resolves.toMatchObject({ detected: false });

    await installTask(home);
    await expect(adapter.detect(new AbortController().signal)).resolves.toMatchObject({ detected: true, permissionRequired: false });
  });

  it('reports distinct degraded reasons and repeats a condition only after recovery', async () => {
    const home = await makeHome('cline-health-episodes');
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createClineAdapter(optionsFor(home));
    await adapter.connect(options);
    const internal = adapter as unknown as {
      pushHealth(events: AdapterEvent[], status: 'degraded', reason: string): void;
      setHealth(next: { status: 'healthy'; lastEventAt: null }): void;
    };

    const events: AdapterEvent[] = [];
    internal.pushHealth(events, 'degraded', 'first read failure');
    internal.pushHealth(events, 'degraded', 'first read failure');
    internal.pushHealth(events, 'degraded', 'second read failure');
    expect(events.map((event) => (event.payload as { reason?: string }).reason))
      .toEqual(['first read failure', 'second read failure']);

    // The same condition after a recovery is a new episode and must be reported again.
    internal.setHealth({ status: 'healthy', lastEventAt: null });
    const afterRecovery: AdapterEvent[] = [];
    internal.pushHealth(afterRecovery, 'degraded', 'first read failure');
    expect(afterRecovery).toHaveLength(1);
  });

  it('backfills delta usage, the model id and the task session without prompt content', async () => {
    const home = await makeHome('cline-usage');
    await installTask(home);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createClineAdapter(optionsFor(home));

    await adapter.connect(options);
    const events = await adapter.collect();

    const usage = eventsOfType(events, 'metric.usage');
    expect(usage).toHaveLength(2);
    expect(usage[0]?.payload).toMatchObject({
      usageMode: 'delta',
      inputTokens: 120,
      outputTokens: 30,
      cacheReadTokens: 5,
      cacheWriteTokens: 10,
      reasoningTokens: null,
      usageKey: `${TASK_HASH}:1795860001000`,
      model: 'synthetic-model-1',
    });
    expect(usage[0]?.quality).toBe('estimated');
    expect(usage[1]?.payload).toMatchObject({ inputTokens: 50, outputTokens: 20, usageKey: `${TASK_HASH}:1795860002500` });

    const started = eventsOfType(events, 'agent.started');
    expect(started).toHaveLength(1);
    expect(started[0]?.payload).toMatchObject({ status: 'active', name: 'Cline', model: 'synthetic-model-1' });
    expect(eventsOfType(events, 'prompt.created')).toHaveLength(1);
    expect(eventsOfType(events, 'response.completed')).toHaveLength(2);
    const health = eventsOfType(events, 'adapter.health');
    expect(health).toHaveLength(2);
    expect(health.map((event) => event.payload.reason)).toEqual([
      'Cline reported a request error',
      'Cline reported a request error',
    ]);
    for (const event of events) expect(event.containsSensitiveContent).toBe(false);

    const sessions = await adapter.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      id: RUNTIME_ID,
      sourceSessionId: TASK_HASH,
      startedAt: '2026-11-28T10:00:00.000Z',
      lastObservedAt: '2026-11-28T10:00:06.000Z',
    });
    expect(sessions[0]?.projectId).toBeUndefined();

    await expect(adapter.getUsage(RUNTIME_ID)).resolves.toMatchObject({
      usageMode: 'cumulative',
      inputTokens: 170,
      outputTokens: 50,
      cacheReadTokens: 7,
      cacheWriteTokens: 11,
      // The task format never reports reasoning counters: unknown, not zero.
      reasoningTokens: null,
      usageKey: RUNTIME_ID,
      model: 'synthetic-model-1',
    });

    expect(adapter.getCapabilities()).toMatchObject({
      sessions: true, messageContents: true, messageMetadata: true, tokenTotals: true, status: true,
      toolCalls: false, subagents: false, contextCapacity: false, quota: false, costs: false,
    });
    expect(adapter.getDiagnostics()).toMatchObject({
      tasks: 1, invalidFiles: 0, oversizeFiles: 0, readFailures: 0, outOfBoundaryMessages: 0,
      costedRequests: 2, reportedCostUsd: 0.0052,
    });
  });

  it('never ingests rows older than the WorkSession boundary and discovers new tasks', async () => {
    const home = await makeHome('cline-boundary');
    await installTask(home);
    const { options } = makeConnection({ startedAt: '2026-11-28T10:00:08.000Z' });
    const adapter = createClineAdapter(optionsFor(home));
    await adapter.connect(options);

    await expect(adapter.collect()).resolves.toHaveLength(0);
    expect(adapter.getDiagnostics().outOfBoundaryMessages).toBeGreaterThan(0);
    await expect(adapter.getUsage(RUNTIME_ID)).resolves.toBeNull();
    expect(await adapter.listSessions()).toHaveLength(0);

    const taskDir = join(home, CLINE_TASKS, 'task-beta');
    await mkdir(taskDir, { recursive: true });
    await writeFile(
      join(taskDir, 'ui_messages.json'),
      JSON.stringify([{
        ts: 1795860300000,
        type: 'say',
        say: 'api_req_started',
        text: JSON.stringify({ tokensIn: 1, tokensOut: 1, cacheWrites: 0, cacheReads: 0 }),
      }]),
      'utf8',
    );

    const events = await adapter.collect();
    const usage = eventsOfType(events, 'metric.usage');
    expect(usage).toHaveLength(1);
    expect(usage[0]?.payload.usageKey).toBe(`${taskHash('task-beta')}:1795860300000`);
    // No tool-reported cost on this row: token counters stay exact.
    expect(usage[0]?.quality).toBe('exact');
    expect(eventsOfType(events, 'agent.started')).toHaveLength(1);
  });

  it('re-polling and a rewrite never double count usage', async () => {
    const home = await makeHome('cline-idempotent');
    const file = await installTask(home);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createClineAdapter(optionsFor(home));
    await adapter.connect(options);

    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(2);
    await expect(adapter.collect()).resolves.toHaveLength(0);

    const rows = await fixtureRows();
    await writeFile(file, JSON.stringify(rows.slice(0, 3)), 'utf8');
    await expect(adapter.collect()).resolves.toHaveLength(0);

    const added: Record<string, unknown> = {
      ts: 1795860009000,
      type: 'say',
      say: 'api_req_started',
      text: JSON.stringify({ tokensIn: 10, tokensOut: 5, cacheWrites: 0, cacheReads: 0 }),
    };
    await writeFile(file, JSON.stringify([...rows.slice(0, 3), added]), 'utf8');
    const resumed = await adapter.collect();
    const usage = eventsOfType(resumed, 'metric.usage');
    expect(usage).toHaveLength(1);
    expect(usage[0]?.payload.usageKey).toBe(`${TASK_HASH}:1795860009000`);

    await expect(adapter.getUsage(RUNTIME_ID)).resolves.toMatchObject({
      inputTokens: 180, outputTokens: 55, cacheReadTokens: 7, cacheWriteTokens: 11,
    });
  });

  it('reports only rows added after the boundary in a task that existed before connect', async () => {
    const home = await makeHome('cline-grown');
    const file = await installTask(home);
    const { options } = makeConnection({ startedAt: '2026-11-28T10:00:07.000Z' });
    const adapter = createClineAdapter(optionsFor(home));
    await adapter.connect(options);

    // Every fixture row predates the boundary, so the pre-existing task emits nothing.
    await expect(adapter.collect()).resolves.toHaveLength(0);
    expect(adapter.getDiagnostics().outOfBoundaryMessages).toBeGreaterThan(0);
    await expect(adapter.getUsage(RUNTIME_ID)).resolves.toBeNull();

    const rows = await fixtureRows();
    const appended: Record<string, unknown> = {
      ts: 1795860008000, type: 'say', say: 'task', text: 'Synthetic prompt text delta',
    };
    await writeFile(file, JSON.stringify([...rows, appended]), 'utf8');

    const events = await adapter.collect();
    expect(eventsOfType(events, 'prompt.created')).toHaveLength(1);
    expect(eventsOfType(events, 'response.completed')).toHaveLength(0);
    expect(eventsOfType(events, 'metric.usage')).toHaveLength(0);
    expect(eventsOfType(events, 'agent.started')).toHaveLength(1);
    expect(eventsOfType(events, 'prompt.created')[0]?.sourceTimestamp).toBe('2026-11-28T10:00:08.000Z');
    expect(await adapter.listSessions()).toMatchObject([{
      id: RUNTIME_ID,
      startedAt: '2026-11-28T10:00:08.000Z',
      lastObservedAt: '2026-11-28T10:00:08.000Z',
    }]);
  });

  it('derives opaque session, agent and usage ids instead of the task directory name', async () => {
    const home = await makeHome('cline-opaque');
    await installTask(home);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createClineAdapter(optionsFor(home));
    await adapter.connect(options);
    const events = await adapter.collect();

    const sessions = await adapter.listSessions();
    expect(sessions[0]?.id).toBe(RUNTIME_ID);
    expect(sessions[0]?.sourceSessionId).toBe(TASK_HASH);
    expect(sessions[0]?.agentIds).toEqual([RUNTIME_ID]);
    for (const event of eventsOfType(events, 'metric.usage')) {
      expect(event.payload.usageKey).toMatch(/^[0-9a-f]{16}:\d+$/);
    }
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(TASK_ID);
    expect(JSON.stringify(sessions)).not.toContain(TASK_ID);
  });

  it('leaves counters the source never reported unknown instead of zero', async () => {
    const home = await makeHome('cline-observed');
    const tasksRoot = join(home, CLINE_TASKS);
    await mkdir(join(tasksRoot, 'task-uncached'), { recursive: true });
    await writeFile(
      join(tasksRoot, 'task-uncached', 'ui_messages.json'),
      JSON.stringify([{
        ts: 1795860005000,
        type: 'say',
        say: 'api_req_started',
        text: JSON.stringify({ tokensIn: 7, tokensOut: 3 }),
      }]),
      'utf8',
    );

    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createClineAdapter(optionsFor(home));
    await adapter.connect(options);
    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(1);

    await expect(adapter.getUsage(`cline:conn-test:${taskHash('task-uncached')}`)).resolves.toMatchObject({
      inputTokens: 7,
      outputTokens: 3,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      reasoningTokens: null,
    });
  });

  it('never asks for more bytes than the remaining read allowance', async () => {
    const home = await makeHome('cline-read-cap');
    await installTask(home);
    const metadataPath = join(home, CLINE_TASKS, TASK_ID, 'task_metadata.json');
    // Exactly at the 1 MiB metadata ceiling: the old chunk read overshot it by a full chunk.
    await writeFile(metadataPath, 'x'.repeat(1024 * 1024), 'utf8');

    const requested: number[] = [];
    const openFn = async (filePath: string, flags: 'r'): Promise<FileHandle> => {
      const handle = await open(filePath, flags);
      if (!filePath.endsWith('task_metadata.json')) return handle;
      return {
        read: (buffer: Buffer, offset: number, length: number, position: number | null) => {
          requested.push(length);
          return handle.read(buffer, offset, length, position);
        },
        stat: (opts?: { bigint?: boolean }) => handle.stat(opts as { bigint: true }),
        close: () => handle.close(),
      } as unknown as FileHandle;
    };
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createClineAdapter({ ...optionsFor(home), chunkBytes: 256 * 1024, openFn });
    await adapter.connect(options);
    await adapter.collect();

    expect(requested.length).toBeGreaterThan(0);
    expect(requested.reduce((sum, size) => sum + size, 0)).toBeLessThanOrEqual(1024 * 1024 + 1);
    expect(adapter.getDiagnostics().readFailures).toBe(0);
  });

  it('reads one 16 MiB poll budget and continues with the remaining tasks next poll', async () => {
    const home = await makeHome('cline-poll-budget');
    const tasksRoot = join(home, CLINE_TASKS);
    const padding = 'x'.repeat(5 * 1024 * 1024 + 512 * 1024);
    for (const [index, taskId] of ['task-a', 'task-b', 'task-c'].entries()) {
      await mkdir(join(tasksRoot, taskId), { recursive: true });
      await writeFile(
        join(tasksRoot, taskId, 'ui_messages.json'),
        JSON.stringify([{ ts: 1795860010000 + index, type: 'say', say: 'task', text: padding }]),
        'utf8',
      );
    }

    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createClineAdapter(optionsFor(home));
    await adapter.connect(options);

    const first = await adapter.collect();
    expect(eventsOfType(first, 'prompt.created')).toHaveLength(2);
    expect(adapter.getDiagnostics().tasks).toBe(3);

    const second = await adapter.collect();
    expect(eventsOfType(second, 'prompt.created')).toHaveLength(1);
    expect(eventsOfType(second, 'agent.started')).toHaveLength(1);
  });

  it('caps discovery at 200 task directories while streaming the listing', async () => {
    const home = await makeHome('cline-listing');
    const tasksRoot = join(home, CLINE_TASKS);
    for (let index = 0; index < 205; index++) {
      await mkdir(join(tasksRoot, `task-${String(index).padStart(3, '0')}`), { recursive: true });
    }

    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createClineAdapter(optionsFor(home));
    await adapter.connect(options);
    // The cap must hold on the first poll, not only after a second collection.
    await adapter.collect();
    expect(adapter.getDiagnostics()).toMatchObject({ tasks: 200, readFailures: 0 });
    await adapter.collect();
    expect(adapter.getDiagnostics()).toMatchObject({ tasks: 200, readFailures: 0 });
  }, 60_000);

  it('skips a guard-denied root for cline, roo and kilo and reports the fixed reason root_denied', async () => {
    const variants: Array<{ label: string; tasks: string; create: (options: ClineAdapterOptions) => ReturnType<typeof createClineAdapter> }> = [
      { label: 'cline', tasks: CLINE_TASKS, create: createClineAdapter },
      { label: 'roo', tasks: ROO_TASKS, create: createRooAdapter },
      { label: 'kilo', tasks: KILO_TASKS, create: createKiloAdapter },
    ];
    for (const variant of variants) {
      const home = await makeHome(`cline-denied-${variant.label}`);
      await installTask(home, variant.tasks);
      const deniedRoot = resolve(join(home, variant.tasks));
      // A root the guard rejects as a link/junction is never enumerated.
      const originalStat = PathGuard.prototype.statPath;
      const spy = vi.spyOn(PathGuard.prototype, 'statPath').mockImplementation(
        async function (this: PathGuard, filePath, check) {
          if (resolve(filePath) === deniedRoot) throw new PathDeniedError(filePath, 'symbolic link or junction');
          return originalStat.call(this, filePath, check);
        },
      );
      try {
        const { options } = makeConnection({ startedAt: BOUNDARY });
        let enabled = true;
        const adapter = variant.create({ ...optionsFor(home), isLabelEnabled: () => enabled });
        await adapter.connect(options);

        expect(adapter.getHealth()).toMatchObject({ status: 'degraded', reason: 'root_denied' });

        const events = await adapter.collect();
        expect(eventsOfType(events, 'metric.usage')).toHaveLength(0);
        expect(eventsOfType(events, 'prompt.created')).toHaveLength(0);
        expect(eventsOfType(events, 'agent.started')).toHaveLength(0);
        expect(await adapter.listSessions()).toHaveLength(0);
        expect(adapter.getDiagnostics().tasks).toBe(0);
        expect(adapter.getHealth()).toMatchObject({ status: 'degraded', reason: 'root_denied', lastEventAt: null });

        const health = eventsOfType(events, 'adapter.health');
        expect(health.map((event) => event.payload.reason)).toEqual(['root_denied']);
        const serialized = JSON.stringify(events);
        // JSON escapes Windows separators, so compare the encoded form.
        expect(serialized).not.toContain(JSON.stringify(deniedRoot).slice(1, -1));
        expect(serialized).not.toContain(JSON.stringify(home).slice(1, -1));
        expect(serialized).not.toContain(TASK_ID);

        // A second pass over the same denied root reports nothing new.
        await expect(adapter.collect()).resolves.toHaveLength(0);
        enabled = false;
        spy.mockClear();
        await expect(adapter.collect()).resolves.toHaveLength(0);
        expect(adapter.getHealth()).toMatchObject({ status: 'disconnected', reason: 'no_enabled_roots' });
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    }
  });

  it('skips garbage and oversize JSON without emitting events', async () => {
    const home = await makeHome('cline-bad');
    const tasksRoot = join(home, CLINE_TASKS);
    await mkdir(join(tasksRoot, 'task-garbage'), { recursive: true });
    await writeFile(join(tasksRoot, 'task-garbage', 'ui_messages.json'), 'this is not json', 'utf8');
    await mkdir(join(tasksRoot, 'task-oversize'), { recursive: true });
    await writeFile(join(tasksRoot, 'task-oversize', 'ui_messages.json'), 'x'.repeat(8 * 1024 * 1024 + 1), 'utf8');

    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createClineAdapter(optionsFor(home));
    await adapter.connect(options);

    await expect(adapter.collect()).resolves.toHaveLength(0);
    expect(adapter.getDiagnostics()).toMatchObject({ invalidFiles: 1, oversizeFiles: 1 });
  });

  it('captureContent off keeps prompts, request blobs, tool text and secrets out of every event', async () => {
    const home = await makeHome('cline-privacy');
    await installTask(home);
    const taskDir = join(home, CLINE_TASKS, TASK_ID);
    await writeFile(join(taskDir, 'api_conversation_history.json'), 'SYNTHETIC HISTORY alpha', 'utf8');
    await writeFile(join(taskDir, 'settings.json'), '{"apiKey":"SYNTHETIC SETTING SECRET"}', 'utf8');

    const opened: string[] = [];
    const openFn = async (filePath: string, flags: 'r'): Promise<FileHandle> => {
      opened.push(filePath);
      return open(filePath, flags);
    };
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createClineAdapter({ ...optionsFor(home), openFn });
    await adapter.connect(options);
    const events: readonly AdapterEvent[] = await adapter.collect();

    expect(eventsOfType(events, 'metric.usage')).toHaveLength(2);
    const serialized = JSON.stringify(events);
    for (const marker of [
      PROMPT_MARKER, REQUEST_MARKER, TOOL_MARKER, ERROR_MARKER, FAILURE_MARKER, GARBAGE_MARKER,
      FILE_MARKER, 'SYNTHETIC HISTORY alpha', 'SYNTHETIC SETTING SECRET',
      'Synthetic answer part one', 'Synthetic answer part two',
    ]) {
      expect(serialized).not.toContain(marker);
    }
    expect(opened.every((path) => !path.endsWith('api_conversation_history.json') && !path.endsWith('settings.json'))).toBe(true);
    expect(opened.some((path) => path.endsWith('ui_messages.json'))).toBe(true);

    await expect(adapter.getMessageHistory(RUNTIME_ID, null, 50)).resolves.toMatchObject({
      messages: [], availability: 'capture_disabled',
    });
  });

  it('captureContent on serves only prompts and responses from the bounded buffer', async () => {
    const home = await makeHome('cline-content');
    await installTask(home);
    const taskDir = join(home, CLINE_TASKS, TASK_ID);
    await writeFile(join(taskDir, 'api_conversation_history.json'), 'SYNTHETIC HISTORY alpha', 'utf8');
    await writeFile(join(taskDir, 'settings.json'), '{"apiKey":"SYNTHETIC SETTING SECRET"}', 'utf8');

    const opened: string[] = [];
    const openFn = async (filePath: string, flags: 'r'): Promise<FileHandle> => {
      opened.push(filePath);
      return open(filePath, flags);
    };
    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: true });
    const adapter = createClineAdapter({ ...optionsFor(home), openFn });
    await adapter.connect(options);
    const events = await adapter.collect();

    const page = await adapter.getMessageHistory(RUNTIME_ID, null, 50);
    expect(page.availability).toBe('available');
    expect(page.messages.map((message) => message.kind)).toEqual(['prompt', 'response', 'response']);
    expect(page.messages[0]?.text).toContain(PROMPT_MARKER);
    expect(page.messages[1]?.text).toContain('Synthetic answer part one');
    expect(page.messages[2]?.text).toContain('Synthetic answer part two');

    const history = JSON.stringify(page);
    const serializedEvents = JSON.stringify(events);
    for (const serialized of [history, serializedEvents]) {
      for (const marker of [
        REQUEST_MARKER, TOOL_MARKER, ERROR_MARKER, FAILURE_MARKER, GARBAGE_MARKER,
        'SYNTHETIC HISTORY alpha', 'SYNTHETIC SETTING SECRET',
      ]) {
        expect(serialized).not.toContain(marker);
      }
    }
    for (const marker of [PROMPT_MARKER, 'Synthetic answer part one', 'Synthetic answer part two']) {
      expect(serializedEvents).not.toContain(marker);
    }
    expect(opened.every((path) => !path.endsWith('api_conversation_history.json') && !path.endsWith('settings.json'))).toBe(true);
    expect(opened.some((path) => path.endsWith('ui_messages.json'))).toBe(true);
  });

  it('serves Roo Code and Kilo Code from the same task format', async () => {
    const home = await makeHome('cline-siblings');
    await copyFixture(home, `${ROO_TASKS}/task-roo/ui_messages.json`, 'cline/task-alpha/ui_messages.json');
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const roo = createRooAdapter(optionsFor(home));
    expect(roo.id).toBe('roo');
    expect(roo.name).toBe('Roo Code');
    await roo.connect(options);
    const events = await roo.collect();
    expect(eventsOfType(events, 'metric.usage')).toHaveLength(2);
    expect(eventsOfType(events, 'agent.started')[0]?.payload).toMatchObject({ name: 'Roo Code' });
    expect((await roo.listSessions())[0]?.id).toBe(`roo:conn-test:${taskHash('task-roo')}`);

    const kilo = createKiloAdapter(optionsFor(home));
    expect(kilo.id).toBe('kilo');
    expect(kilo.name).toBe('Kilo Code');
    await expect(kilo.detect(new AbortController().signal)).resolves.toMatchObject({ detected: false });
  });

  it('resolves candidate roots for win32, darwin and linux and only Cline has a CLI root', async () => {
    const home = await makeHome('cline-roots');
    const win = { home, appData: join(home, 'appdata'), env: {}, platform: 'win32' as const };
    expect(clineRoots(win)).toContain(join(home, 'appdata', 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'tasks'));
    expect(clineRoots(win)).toContain(join(home, '.cline', 'data', 'tasks'));
    expect(rooRoots(win)).toContain(join(home, 'appdata', 'Cursor', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline', 'tasks'));
    expect(rooRoots(win)).not.toContain(join(home, '.cline', 'data', 'tasks'));
    expect(kiloRoots(win)).toContain(join(home, 'appdata', 'Code - Insiders', 'User', 'globalStorage', 'kilocode.kilo-code', 'tasks'));

    const linux = rooRoots({ home, env: { XDG_CONFIG_HOME: join(home, 'xdg') }, platform: 'linux' });
    expect(linux[0]).toBe(join(home, 'xdg', 'Code', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline', 'tasks'));
    const darwin = kiloRoots({ home, env: {}, platform: 'darwin' });
    expect(darwin[0]).toBe(join(home, 'Library', 'Application Support', 'Code', 'User', 'globalStorage', 'kilocode.kilo-code', 'tasks'));
  });

  it('never stats or reads a root whose label is not enabled, picks a label up later and drops it when disabled', async () => {
    const home = await makeHome('cline-label-privacy');
    await installTaskNamed(home, CLINE_TASKS, 'task-cline');
    await installTaskNamed(home, ROO_TASKS, 'task-roo');
    await installTaskNamed(home, KILO_TASKS, 'task-kilo');
    const clineRoot = join(home, CLINE_TASKS);
    const rooRoot = join(home, ROO_TASKS);
    const kiloRoot = join(home, KILO_TASKS);
    const enabled = new Set<ClineLabel>(['cline']);
    const touched: string[] = [];
    const note = <T>(pathValue: string, run: () => Promise<T>): Promise<T> => {
      touched.push(resolve(pathValue));
      return run();
    };
    const under = (root: string): string[] => {
      const base = resolve(root);
      return touched.filter((pathValue) => {
        const rel = relative(base, pathValue);
        return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
      });
    };
    const originalStat = PathGuard.prototype.statPath;
    const originalList = PathGuard.prototype.listDirectory;
    const originalOpen = PathGuard.prototype.openReadOnly;
    const statSpy = vi.spyOn(PathGuard.prototype, 'statPath').mockImplementation(
      function (this: PathGuard, pathValue, check) {
        return note(pathValue, () => originalStat.call(this, pathValue, check));
      },
    );
    const listSpy = vi.spyOn(PathGuard.prototype, 'listDirectory').mockImplementation(
      function (this: PathGuard, pathValue, maxEntries, check) {
        return note(pathValue, () => originalList.call(this, pathValue, maxEntries, check));
      },
    );
    const openSpy = vi.spyOn(PathGuard.prototype, 'openReadOnly').mockImplementation(
      function (this: PathGuard, pathValue, check) {
        return note(pathValue, () => originalOpen.call(this, pathValue, check));
      },
    );

    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: true });
    const adapter = new ClineAdapter({
      id: 'cline',
      name: 'Cline',
      roots: [
        { label: 'cline', path: clineRoot },
        { label: 'roo', path: rooRoot },
        { label: 'kilo', path: kiloRoot },
      ],
    }, { ...optionsFor(home), isLabelEnabled: (label) => enabled.has(label) });
    try {
      await adapter.connect(options);
      await adapter.collect();

      expect(adapter.getDiagnostics().tasks).toBe(1);
      expect(under(clineRoot).length).toBeGreaterThan(0);
      expect(under(rooRoot)).toHaveLength(0);
      expect(under(kiloRoot)).toHaveLength(0);
      const [clineSession] = await adapter.listSessions();
      expect(clineSession?.sourceSessionId).toBe(taskHash('task-cline'));
      expect(clineSession).toBeDefined();
      const clineSessionId = clineSession!.id;
      const captured = await adapter.getMessageHistory(clineSessionId, null, 100);
      expect(captured.messages.length).toBeGreaterThan(0);
      const usage = await adapter.getUsage(clineSessionId);
      expect(usage).not.toBeNull();

      touched.length = 0;
      enabled.add('roo');
      const rooPass = await adapter.collect();

      expect(adapter.getDiagnostics().tasks).toBe(2);
      expect(under(rooRoot).length).toBeGreaterThan(0);
      expect(under(kiloRoot)).toHaveLength(0);
      expect(eventsOfType(rooPass, 'agent.started')).toHaveLength(1);
      expect(new Set((await adapter.listSessions()).map((state) => state.sourceSessionId)))
        .toEqual(new Set([taskHash('task-cline'), taskHash('task-roo')]));

      touched.length = 0;
      enabled.delete('cline');
      const clineDisabledPass = await adapter.collect();

      expect(adapter.getDiagnostics().tasks).toBe(1);
      expect(under(clineRoot)).toHaveLength(0);
      expect(under(kiloRoot)).toHaveLength(0);
      expect((await adapter.listSessions()).map((state) => state.sourceSessionId)).toEqual([taskHash('task-roo')]);
      expect(clineDisabledPass.every((event) => event.source.sourceSessionId !== taskHash('task-cline'))).toBe(true);
      expect((await adapter.getMessageHistory(clineSessionId, null, 100)).messages).toEqual([]);
      expect(await adapter.getUsage(clineSessionId)).toBeNull();

      enabled.add('cline');
      const restoredPass = await adapter.collect();
      expect(eventsOfType(restoredPass, 'agent.started').map((event) => event.source.sourceSessionId))
        .toEqual([taskHash('task-cline')]);
      expect(eventsOfType(restoredPass, 'metric.usage')).toHaveLength(eventsOfType(rooPass, 'metric.usage').length);
      expect(adapter.getDiagnostics().costedRequests).toBe(4);
      expect(await adapter.getMessageHistory(clineSessionId, null, 100)).toEqual(captured);
      expect(await adapter.getUsage(clineSessionId)).toEqual(usage);
    } finally {
      statSpy.mockRestore();
      listSpy.mockRestore();
      openSpy.mockRestore();
    }
  });

  it('is idle and touches no root when every label is disabled, then picks a label enabled later', async () => {
    const home = await makeHome('cline-idle');
    await installTaskNamed(home, CLINE_TASKS, 'task-cline');
    const clineRoot = join(home, CLINE_TASKS);
    const enabled = new Set<ClineLabel>();
    const touched: string[] = [];
    const originalStat = PathGuard.prototype.statPath;
    const statSpy = vi.spyOn(PathGuard.prototype, 'statPath').mockImplementation(
      function (this: PathGuard, pathValue, check) {
        touched.push(resolve(pathValue));
        return originalStat.call(this, pathValue, check);
      },
    );

    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = new ClineAdapter({
      id: 'cline', name: 'Cline', roots: [{ label: 'cline', path: clineRoot }],
    }, { ...optionsFor(home), isLabelEnabled: (label) => enabled.has(label) });
    try {
      await adapter.connect(options);

      expect(adapter.getHealth()).toMatchObject({ status: 'disconnected', reason: 'no_enabled_roots' });
      await expect(adapter.collect()).resolves.toHaveLength(0);
      expect(touched).toHaveLength(0);
      expect(adapter.getDiagnostics().tasks).toBe(0);

      enabled.add('cline');
      const events = await adapter.collect();

      expect(adapter.getHealth().reason).not.toBe('root_denied');
      expect(adapter.getDiagnostics().tasks).toBe(1);
      expect(eventsOfType(events, 'agent.started')).toHaveLength(1);
    } finally {
      statSpy.mockRestore();
    }
  });

  it.each(['disable', 'disable and re-enable', 'abort'])('discards a paused detect result on %s', async (change) => {
    const home = await makeHome('cline-detect-paused');
    await installTask(home);
    const root = join(home, CLINE_TASKS);
    const entered = deferred();
    const resume = deferred();
    const originalStat = PathGuard.prototype.statPath;
    const stat = vi.spyOn(PathGuard.prototype, 'statPath').mockImplementation(async function (this: PathGuard, path, check) {
      const result = await originalStat.call(this, path, check);
      entered.resolve();
      await resume.promise;
      return result;
    });
    let enabled = true;
    let generation = 0;
    const controller = new AbortController();
    const adapter = new ClineAdapter({ id: 'cline', name: 'Cline', roots: [{ label: 'cline', path: root }] }, {
      isLabelEnabled: () => enabled,
      getLabelGeneration: () => generation,
    });
    try {
      const detecting = adapter.detect(controller.signal);
      await entered.promise;
      if (change === 'abort') controller.abort();
      else {
        enabled = change === 'disable and re-enable';
        generation += enabled ? 2 : 1;
      }
      resume.resolve();
      expect(await detecting).toMatchObject({ detected: false });
      expect(stat).toHaveBeenCalledTimes(1);
    } finally {
      resume.resolve();
      stat.mockRestore();
    }
  });

  it('drops stale discovery results and skips roots disabled while listing another root', async () => {
    const home = await makeHome('cline-discovery-paused');
    await installTaskNamed(home, CLINE_TASKS, 'task-cline');
    await installTaskNamed(home, ROO_TASKS, 'task-roo');
    await installTaskNamed(home, KILO_TASKS, 'task-kilo');
    const clineRoot = join(home, CLINE_TASKS);
    const rooRoot = join(home, ROO_TASKS);
    const kiloRoot = join(home, KILO_TASKS);
    const enabled = new Set<ClineLabel>(['cline', 'roo', 'kilo']);
    const adapter = new ClineAdapter({ id: 'cline', name: 'Cline', roots: [
      { label: 'cline', path: clineRoot }, { label: 'roo', path: rooRoot }, { label: 'kilo', path: kiloRoot },
    ] }, { isLabelEnabled: (label) => enabled.has(label) });
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const entered = deferred();
    const resume = deferred();
    const stat = vi.spyOn(PathGuard.prototype, 'statPath');
    const originalList = PathGuard.prototype.listDirectory;
    const list = vi.spyOn(PathGuard.prototype, 'listDirectory').mockImplementation(async function (this: PathGuard, path, limit, check) {
      const result = await originalList.call(this, path, limit, check);
      if (path === rooRoot) {
        entered.resolve();
        await resume.promise;
      }
      return result;
    });
    const statFile = vi.spyOn(PathGuard.prototype, 'statFile');
    try {
      const connecting = adapter.connect(options);
      await entered.promise;
      enabled.clear();
      stat.mockClear();
      list.mockClear();
      resume.resolve();
      await connecting;
      expect(stat).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
      expect(statFile).not.toHaveBeenCalled();
      expect(adapter.getDiagnostics().tasks).toBe(0);
      expect(await adapter.collect()).toEqual([]);
    } finally {
      resume.resolve();
      stat.mockRestore();
      list.mockRestore();
      statFile.mockRestore();
    }
  });

  it.each([
    ['open', 'task_metadata.json'], ['read', 'task_metadata.json'], ['read', 'ui_messages.json'],
  ])('stops after a pending %s of %s when its label is disabled', async (stage, filename) => {
    const home = await makeHome('cline-read-paused');
    await installTask(home);
    const entered = deferred();
    const resume = deferred();
    let enabled = true;
    const touchedAfterDisable: string[] = [];
    const statFile = vi.spyOn(PathGuard.prototype, 'statFile');
    const close = vi.fn();
    const openFn = async (path: string, flags: 'r'): Promise<FileHandle> => {
      if (!enabled) touchedAfterDisable.push(path);
      const handle = await open(path, flags);
      if (!path.endsWith(filename)) return handle;
      if (stage === 'open') {
        entered.resolve();
        await resume.promise;
      }
      return {
        read: async (buffer: Buffer, offset: number, length: number, position: number | null) => {
          if (!enabled) touchedAfterDisable.push(path);
          const result = await handle.read(buffer, offset, length, position);
          entered.resolve();
          await resume.promise;
          return result;
        },
        stat: (opts: { bigint: true }) => {
          if (!enabled) touchedAfterDisable.push(path);
          return handle.stat(opts);
        },
        close: () => { close(); return handle.close(); },
      } as unknown as FileHandle;
    };
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createClineAdapter({ ...optionsFor(home), chunkBytes: 8, openFn, isLabelEnabled: () => enabled });
    try {
      await adapter.connect(options);
      const collecting = adapter.collect();
      await entered.promise;
      enabled = false;
      statFile.mockClear();
      resume.resolve();
      expect(await collecting).toEqual([]);
      expect(statFile).not.toHaveBeenCalled();
      expect(touchedAfterDisable).toEqual([]);
      expect(close).toHaveBeenCalledTimes(1);
      expect(await adapter.listSessions()).toEqual([]);
    } finally {
      resume.resolve();
      statFile.mockRestore();
    }
  });

  it('reconnects with current roots even when the old connection has discovery in flight', async () => {
    const home = await makeHome('cline-reconnect-paused');
    await installTaskNamed(home, CLINE_TASKS, 'task-cline');
    await installTaskNamed(home, ROO_TASKS, 'task-roo');
    const clineRoot = join(home, CLINE_TASKS);
    const rooRoot = join(home, ROO_TASKS);
    let enabled: ClineLabel = 'cline';
    const adapter = new ClineAdapter({ id: 'cline', name: 'Cline', roots: [
      { label: 'cline', path: clineRoot }, { label: 'roo', path: rooRoot },
    ] }, { isLabelEnabled: (label) => label === enabled });
    const { options, controller } = makeConnection({ startedAt: BOUNDARY });
    const entered = deferred();
    const resume = deferred();
    const originalStat = PathGuard.prototype.statPath;
    const stat = vi.spyOn(PathGuard.prototype, 'statPath').mockImplementation(async function (this: PathGuard, path, check) {
      const result = await originalStat.call(this, path, check);
      if (path === clineRoot) {
        entered.resolve();
        await resume.promise;
      }
      return result;
    });
    const list = vi.spyOn(PathGuard.prototype, 'listDirectory');
    try {
      const first = adapter.connect(options);
      await entered.promise;
      controller.abort();
      enabled = 'roo';
      stat.mockClear();
      await adapter.connect(makeConnection({ startedAt: BOUNDARY, connectionId: 'reconnected' }).options);
      resume.resolve();
      await first;
      const events = await adapter.collect();
      expect(eventsOfType(events, 'agent.started').map((event) => event.source.sourceSessionId)).toEqual([taskHash('task-roo')]);
      expect(stat.mock.calls.every(([path]) => path === rooRoot || path === join(rooRoot, 'task-roo'))).toBe(true);
      expect(list.mock.calls.map(([path]) => path)).toEqual([rooRoot]);
    } finally {
      resume.resolve();
      stat.mockRestore();
      list.mockRestore();
    }
  });

  it('reports overlapping mixed-enablement roots without probing either path', async () => {
    const home = await makeHome('cline-overlap');
    const roots = [{ label: 'cline', path: home }, { label: 'roo', path: join(home, 'nested') }] as const;
    const stat = vi.spyOn(PathGuard.prototype, 'statPath');
    const list = vi.spyOn(PathGuard.prototype, 'listDirectory');
    let enabled: ClineLabel | null = 'cline';
    const adapter = new ClineAdapter({ id: 'cline', name: 'Cline', roots }, { isLabelEnabled: (label) => label === enabled });
    const { options } = makeConnection({ startedAt: BOUNDARY });
    try {
      await adapter.connect(options);
      for (const label of ['cline', 'roo'] as const) {
        enabled = label;
        expect(await adapter.detect(options.signal)).toMatchObject({ detected: false });
        expect(adapter.getHealth()).toMatchObject({ status: 'degraded', reason: 'root_denied' });
        expect(eventsOfType(await adapter.collect(), 'adapter.health').map((event) => event.payload.reason)).toEqual(['root_denied']);
      }
      enabled = null;
      expect(await adapter.collect()).toEqual([]);
      expect(adapter.getHealth()).toMatchObject({ status: 'disconnected', reason: 'no_enabled_roots' });
      expect(stat).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
    } finally {
      stat.mockRestore();
      list.mockRestore();
    }
  });

  it('survives an empty or truncated ui_messages.json and re-reads a replaced file', async () => {
    const home = await makeHome('cline-empty-truncated');
    const taskDir = join(home, CLINE_TASKS, TASK_ID);
    await mkdir(taskDir, { recursive: true });
    const file = join(taskDir, 'ui_messages.json');
    await writeFile(file, '', 'utf8');

    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createClineAdapter(optionsFor(home));
    await adapter.connect(options);

    await expect(adapter.collect()).resolves.toHaveLength(0);
    expect(adapter.getDiagnostics().invalidFiles).toBeGreaterThan(0);

    // A truncated JSON document (as if the last write was interrupted) is skipped.
    const complete = await readFile(join(FIXTURES, 'cline/task-alpha/ui_messages.json'), 'utf8');
    await writeFile(file, complete.slice(0, complete.length - 8), 'utf8');
    await expect(adapter.collect()).resolves.toHaveLength(0);

    // Replacing the file with a complete document is picked up on the next poll.
    await writeFile(file, complete, 'utf8');
    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(2);
  });

  it('re-reads a smaller replacement generation of ui_messages.json', async () => {
    const home = await makeHome('cline-shrink-replace');
    const tasksRoot = join(home, CLINE_TASKS);
    await mkdir(join(tasksRoot, TASK_ID), { recursive: true });
    const file = join(tasksRoot, TASK_ID, 'ui_messages.json');
    const original = await fixtureRows();
    await writeFile(file, JSON.stringify(original), 'utf8');

    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createClineAdapter(optionsFor(home));
    await adapter.connect(options);
    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(2);

    // A smaller generation must reset the size/mtime identity and re-read from scratch.
    const replacement = [
      { ts: 1795860100000, type: 'say', say: 'api_req_started', text: JSON.stringify({ tokensIn: 7, tokensOut: 3 }) },
    ];
    await writeFile(file, JSON.stringify(replacement), 'utf8');
    const events = await adapter.collect();
    expect(eventsOfType(events, 'metric.usage').map((event) => event.payload.usageKey))
      .toEqual([`${TASK_HASH}:1795860100000`]);
  });

  it('skips non-object rows in the middle of the message array', async () => {
    const home = await makeHome('cline-invalid-middle');
    const tasksRoot = join(home, CLINE_TASKS);
    await mkdir(join(tasksRoot, TASK_ID), { recursive: true });
    const rows = await fixtureRows();
    await writeFile(
      join(tasksRoot, TASK_ID, 'ui_messages.json'),
      JSON.stringify([rows[0], null, 42, 'garbage', { bad: true }, ...rows.slice(1)]),
      'utf8',
    );

    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createClineAdapter(optionsFor(home));
    await adapter.connect(options);
    const events = await adapter.collect();

    expect(eventsOfType(events, 'metric.usage')).toHaveLength(2);
    expect(adapter.getDiagnostics().invalidFiles).toBe(0);
  });

  it('keeps unicode task directories and model labels intact without publishing the directory name', async () => {
    const home = await makeHome('cline-unicode');
    const taskName = 'tâche-日本語-🚀';
    const file = await installTaskNamed(home, CLINE_TASKS, taskName);
    await writeFile(
      join(home, CLINE_TASKS, taskName, 'task_metadata.json'),
      JSON.stringify({ modelId: 'modèle-日本語-🚀' }),
      'utf8',
    );

    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createClineAdapter(optionsFor(home));
    await adapter.connect(options);
    const events = await adapter.collect();

    expect(eventsOfType(events, 'agent.started')[0]?.payload).toMatchObject({ model: 'modèle-日本語-🚀' });
    expect(eventsOfType(events, 'metric.usage')).toHaveLength(2);
    const serialized = JSON.stringify(events) + JSON.stringify(await adapter.listSessions());
    expect(serialized).not.toContain(taskName);
    expect(file).toContain(taskName);
  });

  it('reads a single-line ui_messages.json larger than 1 MiB without crashing and keeps prompt text out', async () => {
    const home = await makeHome('cline-huge-line');
    const tasksRoot = join(home, CLINE_TASKS);
    await mkdir(join(tasksRoot, TASK_ID), { recursive: true });
    const marker = 'SYNTHETIC HUGE PROMPT alpha';
    const rows = [
      { ts: 1795860000000, type: 'say', say: 'task', text: `${marker}${'x'.repeat(1024 * 1024 + 32)}` },
      { ts: 1795860001000, type: 'say', say: 'api_req_started', text: JSON.stringify({ tokensIn: 5, tokensOut: 2 }) },
    ];
    // JSON.stringify writes the whole array as one physical line.
    await writeFile(join(tasksRoot, TASK_ID, 'ui_messages.json'), JSON.stringify(rows), 'utf8');

    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createClineAdapter(optionsFor(home));
    await adapter.connect(options);
    const events = await adapter.collect();

    expect(eventsOfType(events, 'metric.usage')).toHaveLength(1);
    expect(eventsOfType(events, 'prompt.created')).toHaveLength(1);
    expect(adapter.getDiagnostics().invalidFiles).toBe(0);
    expect(JSON.stringify(events)).not.toContain(marker);
  });

  it('rechecks each queued event when the subscriber disables its label', async () => {
    const home = await makeHome('cline-disable-in-subscriber');
    await installTask(home);
    let enabled = true;
    const adapter = createClineAdapter({ ...optionsFor(home), isLabelEnabled: () => enabled });
    const { options } = makeConnection({ startedAt: BOUNDARY });
    let poll: Parameters<PollScheduler['start']>[0] | undefined;
    const start = vi.spyOn(PollScheduler.prototype, 'start').mockImplementation((task) => {
      poll = task;
      return () => {};
    });
    try {
      await adapter.connect(options);
      const onEvent = vi.fn(() => { enabled = false; });
      await adapter.subscribe(onEvent);
      expect(await poll?.()).toBe('changed');
      expect(onEvent).toHaveBeenCalledTimes(1);
      expect(await adapter.listSessions()).toEqual([]);
    } finally {
      start.mockRestore();
    }
  });
});
