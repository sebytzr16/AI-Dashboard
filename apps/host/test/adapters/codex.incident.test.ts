import { appendFile, mkdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import type { AdapterEvent } from '@aidash/contracts';
import { afterAll, expect, it, vi } from 'vitest';
import { createCodexAdapter } from '../../src/adapters/codex/index.js';
import { DiscoveryIndex } from '../../src/adapters/shared/DiscoveryIndex.js';
import { writeCodexRollout, writeCodexSessions } from '../fixtures/incident.js';
import { cleanupTempDirs, eventsOfType, makeConnection, makeHome } from './support.js';

afterAll(cleanupTempDirs);

const BOUNDARY = '2026-12-10T00:00:00.000Z';
const LIVE_MODEL = 'gpt-6-luna';

it('discovers exactly the live gpt-6-luna sessions in a full day of rollouts', async () => {
  const home = await makeHome('codex-incident-live');
  const codexRoot = join(home, '.codex');
  const fixture = await writeCodexSessions(codexRoot, { historical: 520, live: 15 });
  const { options } = makeConnection({ startedAt: BOUNDARY });
  const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0 });

  try {
    await adapter.connect(options);
    const expected = new Set(fixture.liveIds.map((sessionId) => `codex:conn-test:${sessionId}`));
    const discovered = new Set<string>();
    for (let pass = 0; pass < 3 && discovered.size < expected.size; pass++) {
      const events = await adapter.collect();
      for (const event of eventsOfType(events, 'agent.started')) {
        if (event.payload.model === LIVE_MODEL && event.agentId) discovered.add(event.agentId);
      }
    }

    expect(fixture.live).toHaveLength(15);
    expect(discovered).toEqual(expected);
    expect(adapter.hotPaths()).toEqual(expect.arrayContaining(fixture.live));
    await Promise.all(fixture.live.map((path, index) => appendFile(path, JSON.stringify({
      timestamp: '2026-12-10T23:59:59.000Z',
      type: 'event_msg',
      payload: { type: 'token_count', info: { last_token_usage: { input_tokens: index + 1 } } },
    }) + '\n')));
    const usage = eventsOfType(await adapter.collect(), 'metric.usage');
    expect(new Set(usage.map((event) => event.runtimeSessionId))).toEqual(expected);
    expect(usage.map((event) => event.payload.inputTokens).sort((a, b) => a! - b!))
      .toEqual(Array.from({ length: 15 }, (_, index) => index + 1));
  } finally {
    await adapter.disconnect();
  }
}, 45_000);

it('discovers a session created after the adapter starts within 2 seconds', async () => {
  const home = await makeHome('codex-incident-new');
  const codexRoot = join(home, '.codex');
  await writeCodexSessions(codexRoot, { historical: 520, live: 15 });
  const { options } = makeConnection({ startedAt: BOUNDARY });
  const adapter = createCodexAdapter({ homeDir: home });
  const events: AdapterEvent[] = [];

  try {
    await adapter.connect(options);
    await adapter.subscribe((event) => events.push(event));
    await vi.waitFor(() => expect(eventsOfType(events, 'agent.started')).toHaveLength(15), { timeout: 8_000 });
    const sessionId = '30000000-0000-4000-8000-000000000001';
    await writeCodexRollout(codexRoot, {
      sessionId,
      startMs: Date.UTC(2026, 11, 10, 23, 59, 59),
      model: LIVE_MODEL,
      live: true,
    });
    await vi.waitFor(() => expect(eventsOfType(events, 'agent.started')
      .some((event) => event.runtimeSessionId?.endsWith(sessionId))).toBe(true), { timeout: 1900 });
  } finally {
    await adapter.disconnect();
  }
}, 45_000);

it('discovers a file from the watcher without waiting for the idle reconcile', async () => {
  const home = await makeHome('codex-incident-watch');
  const codexRoot = join(home, '.codex');
  await mkdir(join(codexRoot, 'sessions'), { recursive: true });
  const { options } = makeConnection({ startedAt: BOUNDARY });
  const adapter = createCodexAdapter({ homeDir: home });

  const events: AdapterEvent[] = [];
  const sessionId = '31000000-0000-4000-8000-000000000001';
  let stop: (() => void) | null = null;
  try {
    await adapter.connect(options);
    const collect = vi.spyOn(adapter, 'collect');
    stop = await adapter.subscribe((event) => events.push(event));
    // An explicit queued pass finishes after the initial subscription pass.
    await adapter.collect();
    expect(collect).toHaveBeenCalledTimes(2);
    const startedAt = Date.now();
    await writeCodexRollout(codexRoot, {
      sessionId,
      startMs: Date.UTC(2026, 11, 10, 12, 0, 0),
      model: LIVE_MODEL,
      live: true,
    });

    const deadline = Date.now() + 2_000;
    let discovered = false;
    while (Date.now() < deadline) {
      discovered = events.some(
        (event) => event.type === 'agent.started' && event.runtimeSessionId?.endsWith(sessionId),
      );
      if (discovered) break;
      await delay(25);
    }

    expect(discovered).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  } finally {
    stop?.();
    await adapter.disconnect();
  }
}, 30_000);

it('reconciles on the default active cadence without watcher notifications', async () => {
  const home = await makeHome('codex-incident-reconcile');
  const root = join(home, '.codex');
  await writeCodexRollout(root, {
    sessionId: '32000000-0000-4000-8000-000000000001',
    startMs: Date.UTC(2026, 11, 10, 12), model: LIVE_MODEL, live: true,
  });
  const start = vi.spyOn(DiscoveryIndex.prototype, 'startWatching').mockReturnValue(false);
  const dirs = vi.spyOn(DiscoveryIndex.prototype, 'watchDirectories').mockImplementation(() => {});
  const adapter = createCodexAdapter({ homeDir: home });
  const events: AdapterEvent[] = [];
  try {
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);
    await adapter.subscribe((event) => events.push(event));
    await adapter.collect();
    const sessionId = '32000000-0000-4000-8000-000000000002';
    await writeCodexRollout(root, {
      sessionId, startMs: Date.UTC(2026, 11, 10, 13), model: LIVE_MODEL, live: true,
    });
    await vi.waitFor(() => expect(eventsOfType(events, 'agent.started')
      .some((event) => event.runtimeSessionId?.endsWith(sessionId))).toBe(true), { timeout: 1900 });
  } finally {
    await adapter.disconnect();
    start.mockRestore();
    dirs.mockRestore();
  }
}, 15_000);