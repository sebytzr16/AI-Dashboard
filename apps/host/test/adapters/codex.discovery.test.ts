import { appendFile, mkdir, unlink, utimes, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { DiscoveryIndex } from '../../src/adapters/shared/DiscoveryIndex.js';
import { PollScheduler } from '../../src/adapters/shared/pollScheduler.js';
import { IncrementalJsonlTailer } from '../../src/adapters/shared/incrementalJsonl.js';
import { createCodexAdapter } from '../../src/adapters/codex/index.js';
import { writeCodexRollout, writeCodexSessions } from '../fixtures/incident.js';
import { cleanupTempDirs, eventsOfType, jsonLine, makeConnection, makeHome } from './support.js';

afterAll(cleanupTempDirs);

const BOUNDARY = '2026-12-10T00:00:00.000Z';
const LIVE_MODEL = 'gpt-6-luna';

function two(value: number): string {
  return String(value).padStart(2, '0');
}

function sessionMeta(sessionId: string, timestamp: string): Record<string, unknown> {
  return {
    timestamp,
    ordinal: 1,
    type: 'session_meta',
    payload: {
      session_id: sessionId,
      id: sessionId,
      timestamp,
      cwd: 'C:\\dev\\synthetic-project',
      originator: 'codex_cli',
      cli_version: '0.170.0',
      source: 'cli',
      model_provider: 'openai',
    },
  };
}

function turnContext(model: string, timestamp: string): Record<string, unknown> {
  return { timestamp, ordinal: 2, type: 'turn_context', payload: { turn_id: 'turn', model, cwd: 'C:\\dev\\synthetic-project' } };
}

function taskStarted(turnId: string, timestamp: string): Record<string, unknown> {
  return { timestamp, ordinal: 3, type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } };
}

function taskComplete(turnId: string, timestamp: string): Record<string, unknown> {
  return { timestamp, ordinal: 4, type: 'event_msg', payload: { type: 'task_complete', turn_id: turnId } };
}

function tokenCount(inputTokens: number, timestamp: string): Record<string, unknown> {
  return {
    timestamp,
    ordinal: 5,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        last_token_usage: { input_tokens: inputTokens, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 },
        total_token_usage: { input_tokens: inputTokens, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 },
        model_context_window: 200000,
      },
      rate_limits: null,
    },
  };
}

function dayDirectory(codexHome: string): string {
  return join(codexHome, 'sessions', '2026', '12', '10');
}

function codexFileName(hour: number, minute: number, sessionId: string): string {
  return `rollout-2026-12-10T${two(hour)}-${two(minute)}-00-${sessionId}.jsonl`;
}

it('admits a brand-new live session over active incumbents at capacity', async () => {
  const home = await makeHome('codex-new-admission');
  const codexHome = join(home, '.codex');

  const liveAId = '40000000-0000-4000-8000-000000000001';
  const liveBId = '40000000-0000-4000-8000-000000000002';
  const liveCId = '40000000-0000-4000-8000-000000000003';

  const liveAPath = await writeCodexRollout(codexHome, {
    sessionId: liveAId,
    startMs: Date.UTC(2026, 11, 10, 12, 0, 0),
    model: LIVE_MODEL,
    live: true,
  });
  await utimes(liveAPath, new Date(Date.now() - 300_000), new Date(Date.now() - 300_000));
  const liveBPath = await writeCodexRollout(codexHome, {
    sessionId: liveBId,
    startMs: Date.UTC(2026, 11, 10, 12, 1, 0),
    model: LIVE_MODEL,
    live: true,
  });
  await utimes(liveBPath, new Date(Date.now() - 240_000), new Date(Date.now() - 240_000));

  const { options } = makeConnection({ startedAt: BOUNDARY });
  const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0, maxTailers: 2 });

  try {
    await adapter.connect(options);
    await adapter.collect();
    expect(new Set(adapter.hotPaths())).toEqual(new Set([liveAPath, liveBPath]));

    const liveCPath = await writeCodexRollout(codexHome, {
      sessionId: liveCId,
      startMs: Date.UTC(2026, 11, 10, 12, 2, 0),
      model: LIVE_MODEL,
      live: true,
    });

    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && !adapter.hotPaths().includes(liveCPath)) {
      await adapter.collect();
      if (!adapter.hotPaths().includes(liveCPath)) await delay(25);
    }

    const hot = new Set(adapter.hotPaths());
    expect(hot.has(liveCPath)).toBe(true);
    expect(hot.has(liveBPath)).toBe(true);
    expect(hot.has(liveAPath)).toBe(false);
  } finally {
    await adapter.disconnect();
  }
}, 30_000);

it('applies the scan cap after ranking candidates by mtime', async () => {
  const home = await makeHome('codex-scan-cap');
  const codexRoot = join(home, '.codex');
  const fixture = await writeCodexSessions(codexRoot, { historical: 40, live: 3 });
  const { options } = makeConnection({ startedAt: BOUNDARY });
  const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0, maxScanFiles: 10 });

  try {
    await adapter.connect(options);
    const started = new Set<string>();
    for (const event of eventsOfType(await adapter.collect(), 'agent.started')) {
      if (event.agentId) started.add(event.agentId);
    }
    for (const sessionId of fixture.liveIds) {
      expect(started.has(`codex:conn-test:${sessionId}`)).toBe(true);
    }
    expect(adapter.getDiagnostics().skippedReasons['inventory-cap']).toBeGreaterThan(0);
  } finally {
    await adapter.disconnect();
  }
}, 30_000);

it('records session start separately from the last observed record', async () => {
  const home = await makeHome('codex-start-time');
  const codexRoot = join(home, '.codex');
  const sessionId = '44000000-0000-4000-8000-000000000001';
  const startMs = Date.UTC(2026, 11, 10, 9, 0, 0);
  await writeCodexRollout(codexRoot, { sessionId, startMs, model: LIVE_MODEL, live: true });
  const { options } = makeConnection({ startedAt: BOUNDARY });
  const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0 });

  try {
    await adapter.connect(options);
    await adapter.collect();
    const session = (await adapter.listSessions()).find((entry) => entry.sourceSessionId === sessionId);
    expect(session?.startedAt).toBe(new Date(startMs).toISOString());
    expect(session?.lastObservedAt).toBe(new Date(startMs + 2_000).toISOString());
  } finally {
    await adapter.disconnect();
  }
}, 30_000);

it('keeps live sessions and evicts completed sessions first when the hot tier is full', async () => {
  const home = await makeHome('codex-evict');
  const codexHome = join(home, '.codex');
  const directory = dayDirectory(codexHome);
  await mkdir(directory, { recursive: true });

  const completedId = '41000000-0000-4000-8000-000000000001';
  const liveAId = '41000000-0000-4000-8000-000000000002';
  const liveCId = '41000000-0000-4000-8000-000000000003';

  const completedPath = await writeCodexRollout(codexHome, {
    sessionId: completedId,
    startMs: Date.UTC(2026, 11, 10, 12, 1, 0),
    model: LIVE_MODEL,
    live: false,
  });
  await utimes(completedPath, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));

  const liveAPath = await writeCodexRollout(codexHome, {
    sessionId: liveAId,
    startMs: Date.UTC(2026, 11, 10, 12, 0, 0),
    model: LIVE_MODEL,
    live: true,
  });
  await utimes(liveAPath, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));

  const { options } = makeConnection({ startedAt: BOUNDARY });
  const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0, maxTailers: 2 });

  try {
    await adapter.connect(options);
    const started = new Set<string>();
    for (const event of eventsOfType(await adapter.collect(), 'agent.started')) {
      if (event.agentId) started.add(event.agentId);
    }
    const liveARuntime = `codex:conn-test:${liveAId}`;
    expect(started.has(liveARuntime)).toBe(true);

    const liveC = await writeCodexRollout(codexHome, {
      sessionId: liveCId,
      startMs: Date.UTC(2026, 11, 10, 12, 2, 0),
      model: LIVE_MODEL,
      live: true,
    });
    expect(liveC.endsWith(codexFileName(12, 2, liveCId))).toBe(true);
    await utimes(liveC, new Date(), new Date());

    const liveCRuntime = `codex:conn-test:${liveCId}`;
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && !started.has(liveCRuntime)) {
      for (const event of eventsOfType(await adapter.collect(), 'agent.started')) {
        if (event.agentId) started.add(event.agentId);
      }
      if (!started.has(liveCRuntime)) await delay(25);
    }

    expect(started.has(liveARuntime)).toBe(true);
    expect(started.has(liveCRuntime)).toBe(true);
    expect(new Set(adapter.hotPaths())).toEqual(new Set([liveAPath, liveC]));
    const diagnostics = adapter.getDiagnostics();
    expect(diagnostics.hot).toBe(2);
    expect(diagnostics.cold).toBe(1);
    expect(diagnostics.evicted).toBe(1);
  } finally {
    await adapter.disconnect();
  }
}, 30_000);

it('resumes a cold file from its saved offset when it grows again', async () => {
  const home = await makeHome('codex-cold-growth');
  const codexHome = join(home, '.codex');
  const directory = dayDirectory(codexHome);
  await mkdir(directory, { recursive: true });

  const oldId = '42000000-0000-4000-8000-000000000001';
  const oldPath = join(directory, codexFileName(9, 0, oldId));
  await writeFile(oldPath, [
    sessionMeta(oldId, '2026-12-10T09:00:00.000Z'),
    turnContext('gpt-5-old', '2026-12-10T09:00:01.000Z'),
    taskStarted('turn-old', '2026-12-10T09:00:02.000Z'),
    tokenCount(100, '2026-12-10T09:00:03.000Z'),
    taskComplete('turn-old', '2026-12-10T09:00:04.000Z'),
  ].map(jsonLine).join(''), 'utf8');
  const oldMtime = new Date(Date.now() - 2 * 60 * 60 * 1000);
  await utimes(oldPath, oldMtime, oldMtime);

  const liveId = '42000000-0000-4000-8000-000000000002';
  await writeCodexRollout(codexHome, {
    sessionId: liveId,
    startMs: Date.UTC(2026, 11, 10, 10, 0, 0),
    model: LIVE_MODEL,
    live: true,
  });

  const { options } = makeConnection({ startedAt: BOUNDARY });
  const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0, maxTailers: 1 });

  try {
    await adapter.connect(options);
    await adapter.collect();
    expect(adapter.getDiagnostics().hot).toBe(1);
    expect(adapter.getDiagnostics().cold).toBeGreaterThanOrEqual(1);

    await appendFile(oldPath, jsonLine(tokenCount(40, '2026-12-10T10:05:00.000Z')), 'utf8');

    const usage: number[] = [];
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && usage.length === 0) {
      for (const event of eventsOfType(await adapter.collect(), 'metric.usage')) {
        if (typeof event.payload.inputTokens === 'number') usage.push(event.payload.inputTokens);
      }
      if (usage.length === 0) await delay(25);
    }

    expect(usage).toEqual([40]);
    const totals = await adapter.getUsage(`codex:conn-test:${oldId}`);
    expect(totals).toMatchObject({ inputTokens: 40, outputTokens: 0 });
  } finally {
    await adapter.disconnect();
  }
}, 30_000);

it('uses CODEX_HOME when no home directory override is supplied', async () => {
  const home = await makeHome('codex-env');
  const codexHome = join(home, 'custom-codex');
  const sessionId = '43000000-0000-4000-8000-000000000001';
  await writeCodexRollout(codexHome, {
    sessionId,
    startMs: Date.UTC(2026, 11, 10, 12, 0, 0),
    model: LIVE_MODEL,
    live: true,
  });

  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  const { options } = makeConnection({ startedAt: BOUNDARY });
  const adapter = createCodexAdapter({ discoveryIntervalMs: 0 });

  const explicit = createCodexAdapter({ homeDir: home });
  try {
    await adapter.connect(options);
    const events = await adapter.collect();
    const started = eventsOfType(events, 'agent.started');
    expect(started.some((event) => event.agentId === `codex:conn-test:${sessionId}`)).toBe(true);
    expect(adapter.getDiagnostics().filesSeen).toBeGreaterThanOrEqual(1);
    await explicit.connect(options);
    expect(explicit.getDiagnostics().filesSeen).toBe(0);
  } finally {
    await explicit.disconnect();
    await adapter.disconnect();
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
  }
}, 30_000);

it.each([true, false])('finishes a record split across startup (hot=%s) using the hydrated id', async (hot) => {
  const home = await makeHome('codex-startup-partial');
  const root = join(home, '.codex');
  const directory = dayDirectory(root);
  await mkdir(directory, { recursive: true });
  const reported = '61000000-0000-4000-8000-000000000001';
  const path = join(directory, codexFileName(9, 0, '61000000-0000-4000-8000-000000000002'));
  const usage = jsonLine(tokenCount(73, '2026-12-10T09:00:03.000Z'));
  await writeFile(path, jsonLine(sessionMeta(reported, '2026-12-10T09:00:00.000Z'))
    + jsonLine(tokenCount(100, '2026-12-10T09:00:01.000Z')) + usage.slice(0, 70));
  if (!hot) {
    const old = new Date(Date.now() - 3_600_000);
    await utimes(path, old, old);
    await writeCodexRollout(root, {
      sessionId: '61000000-0000-4000-8000-000000000003',
      startMs: Date.UTC(2026, 11, 10, 10), model: LIVE_MODEL, live: true,
    });
  }
  const adapter = createCodexAdapter({ homeDir: home, maxTailers: 1, discoveryIntervalMs: 0 });
  try {
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);
    expect(adapter.hotPaths().includes(path)).toBe(hot);
    await appendFile(path, usage.slice(70));
    await delay(300);
    const events = eventsOfType(await adapter.collect(), 'metric.usage');
    expect(events.map((event) => [event.runtimeSessionId, event.payload.inputTokens]))
      .toEqual([['codex:conn-test:' + reported, 73]]);
  } finally {
    await adapter.disconnect();
  }
});

it('serializes collects and discards the in-flight result after disconnect', async () => {
  const home = await makeHome('codex-collect-serialization');
  const sessionId = '62000000-0000-4000-8000-000000000001';
  await writeCodexRollout(join(home, '.codex'), {
    sessionId, startMs: Date.UTC(2026, 11, 10, 9), model: LIVE_MODEL, live: true,
  });
  const adapter = createCodexAdapter({ homeDir: home });
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const original = IncrementalJsonlTailer.prototype.poll;
  const poll = vi.spyOn(IncrementalJsonlTailer.prototype, 'poll').mockImplementation(async function (this: IncrementalJsonlTailer) {
    await blocked;
    return original.call(this);
  });
  try {
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);
    const first = adapter.collect();
    await vi.waitFor(() => expect(poll).toHaveBeenCalledTimes(1));
    const second = adapter.collect();
    await delay(50);
    expect(poll).toHaveBeenCalledTimes(1);
    await adapter.disconnect();
    release();
    expect(await first).toEqual([]);
    expect(await second).toEqual([]);
    expect(adapter.getHealth().status).toBe('disconnected');
  } finally {
    release();
    await adapter.disconnect();
    poll.mockRestore();
  }
});

it('hydrates an older live candidate beyond the inventory cap', async () => {
  const home = await makeHome('codex-older-live');
  const root = join(home, '.codex');
  const quiet = await writeCodexRollout(root, {
    sessionId: '63000000-0000-4000-8000-000000000001',
    startMs: Date.UTC(2026, 11, 10, 9), model: LIVE_MODEL, live: true,
  });
  const old = new Date(Date.now() - 7_200_000);
  await utimes(quiet, old, old);
  await writeCodexSessions(root, { historical: 20, live: 0 });
  const adapter = createCodexAdapter({ homeDir: home, maxScanFiles: 3, maxTailers: 1 });
  try {
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);
    expect(adapter.hotPaths()).toEqual([quiet]);
  } finally {
    await adapter.disconnect();
  }
});

it('hydrates quiet live sessions even while a watched transcript changes every pass', async () => {
  const home = await makeHome('codex-busy-hydration');
  const root = join(home, '.codex');
  await writeCodexSessions(root, { historical: 70, live: 0 });

  const quietId = '67000000-0000-4000-8000-000000000001';
  const quietPath = await writeCodexRollout(root, {
    sessionId: quietId, startMs: Date.UTC(2026, 11, 10, 9), model: LIVE_MODEL, live: true,
  });
  const older = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
  await utimes(quietPath, older, older);

  const hotId = '68000000-0000-4000-8000-000000000001';
  const hotPath = await writeCodexRollout(root, {
    sessionId: hotId, startMs: Date.UTC(2026, 11, 10, 11), model: LIVE_MODEL, live: true,
  });

  const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0, maxTailers: 2 });
  const dirty = vi.spyOn(DiscoveryIndex.prototype, 'takeDirty').mockReturnValue([hotPath]);
  const quietRuntime = `codex:conn-test:${quietId}`;
  try {
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);
    const started = new Set<string>();
    for (let pass = 0; pass < 8 && !started.has(quietRuntime); pass++) {
      for (const event of eventsOfType(await adapter.collect(), 'agent.started')) {
        if (event.agentId) started.add(event.agentId);
      }
    }
    expect(started.has(quietRuntime)).toBe(true);
    expect(adapter.hotPaths()).toContain(quietPath);
  } finally {
    dirty.mockRestore();
    await adapter.disconnect();
  }
}, 30_000);

it('resumes a previously tailed cold file from its last read offset after the cursor aged out', async () => {
  const home = await makeHome('codex-expired-cursor');
  const root = join(home, '.codex');
  const path = await writeCodexRollout(root, {
    sessionId: '64000000-0000-4000-8000-000000000001',
    startMs: Date.UTC(2026, 11, 10, 9), model: LIVE_MODEL, live: false,
  });
  const adapter = createCodexAdapter({ homeDir: home, maxCheckpoints: 1, maxTailers: 1, discoveryIntervalMs: 0 });
  try {
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);
    const usage = jsonLine(tokenCount(83, '2026-12-10T09:05:00.000Z'));
    await appendFile(path, usage);
    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(1);
    const other = await writeCodexRollout(root, {
      sessionId: '64000000-0000-4000-8000-000000000002',
      startMs: Date.UTC(2026, 11, 10, 10), model: LIVE_MODEL, live: true,
    });
    await delay(300);
    await adapter.collect();
    expect(adapter.hotPaths()).toEqual([other]);
    await appendFile(path, jsonLine(tokenCount(89, '2026-12-10T09:06:00.000Z')));
    await delay(300);
    expect(eventsOfType(await adapter.collect(), 'metric.usage').map((event) => event.payload.inputTokens))
      .toEqual([89]);
    await appendFile(path, jsonLine(tokenCount(97, '2026-12-10T09:07:00.000Z')));
    const resumed = eventsOfType(await adapter.collect(), 'metric.usage');
    expect(resumed.map((event) => event.payload.inputTokens)).toEqual([97]);
  } finally {
    await adapter.disconnect();
  }
}, 30_000);

it('stops the subscriber at disconnect even while its connection signal remains live', async () => {
  const home = await makeHome('codex-stops-subscription');
  const root = join(home, '.codex');
  await writeCodexRollout(root, {
    sessionId: '65000000-0000-4000-8000-000000000001',
    startMs: Date.UTC(2026, 11, 10, 9), model: LIVE_MODEL, live: true,
  });
  const subscriptionStop = vi.fn();
  const originalStart = PollScheduler.prototype.start;
  const start = vi.spyOn(PollScheduler.prototype, 'start').mockImplementation(function (this: PollScheduler, ...args) {
    const stop = originalStart.apply(this, args);
    return () => { stop(); subscriptionStop(); };
  });
  const first = makeConnection({ startedAt: BOUNDARY });
  const adapter = createCodexAdapter({ homeDir: home });
  try {
    await adapter.connect(first.options);
    await adapter.subscribe(() => {});
    await adapter.disconnect();
    expect(first.controller.signal.aborted).toBe(false);
    expect(subscriptionStop).toHaveBeenCalledOnce();
    await adapter.connect(makeConnection({ startedAt: BOUNDARY, connectionId: 'replacement' }).options);
    expect(eventsOfType(await adapter.collect(), 'agent.started')[0]?.runtimeSessionId)
      .toBe('codex:replacement:65000000-0000-4000-8000-000000000001');
  } finally {
    await adapter.disconnect();
    start.mockRestore();
  }
}, 15_000);

it('repairs and removes cold transcripts outside the newest days without watchers', async () => {
  const home = await makeHome('codex-cold-repair');
  const root = join(home, '.codex');
  const path = await writeCodexRollout(root, {
    sessionId: '66000000-0000-4000-8000-000000000001',
    startMs: Date.UTC(2026, 11, 7, 9), model: LIVE_MODEL, live: false,
  });
  const previous = new Date(Date.now() - 7_200_000);
  await utimes(path, previous, previous);
  for (const day of [8, 9]) {
    const history = await writeCodexRollout(root, {
      sessionId: '66000000-0000-4000-8000-00000000000' + day,
      startMs: Date.UTC(2026, 11, day, 9), model: LIVE_MODEL, live: false,
    });
    await utimes(history, previous, previous);
  }
  const start = vi.spyOn(DiscoveryIndex.prototype, 'startWatching').mockReturnValue(false);
  const directories = vi.spyOn(DiscoveryIndex.prototype, 'watchDirectories').mockImplementation(() => {});
  const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0 });
  try {
    await adapter.connect(makeConnection({ startedAt: '2026-12-07T00:00:00.000Z' }).options);
    expect(adapter.hotPaths()).toEqual([]);
    await appendFile(path, jsonLine(tokenCount(101, '2026-12-10T09:00:03.000Z')));
    await delay(300);
    const usage = eventsOfType(await adapter.collect(), 'metric.usage');
    expect(usage.map((event) => event.payload.inputTokens)).toEqual([101]);
    await unlink(path);
    await delay(300);
    await adapter.collect();
    expect(adapter.hotPaths()).toEqual([]);
    expect(adapter.getDiagnostics().cold).toBe(2);
  } finally {
    await adapter.disconnect();
    start.mockRestore();
    directories.mockRestore();
  }
}, 15_000);
