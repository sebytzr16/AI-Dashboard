import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { createCodexAdapter } from '../../src/adapters/codex/index.js';
import { writeCodexRollout, writeCodexSessions } from '../fixtures/incident.js';
import { cleanupTempDirs, eventsOfType, makeConnection, makeHome } from './support.js';

afterAll(cleanupTempDirs);

const BOUNDARY = '2026-12-10T00:00:00.000Z';
const LIVE_MODEL = 'gpt-6-luna';

it.fails('discovers every live gpt-6-luna session in a full day of rollouts', async () => {
  // WP1 flips this to it(...)
  const home = await makeHome('codex-incident-live');
  const codexRoot = join(home, '.codex');
  const fixture = await writeCodexSessions(codexRoot, { historical: 520, live: 15 });
  const { options } = makeConnection({ startedAt: BOUNDARY });
  const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0 });

  await adapter.connect(options);
  const liveAgents = new Set<string>();
  for (let pass = 0; pass < 3 && liveAgents.size < 15; pass++) {
    const events = await adapter.collect();
    for (const event of [...eventsOfType(events, 'agent.started'), ...eventsOfType(events, 'agent.status')]) {
      if (event.payload.model === LIVE_MODEL && event.agentId) liveAgents.add(event.agentId);
    }
  }

  expect(fixture.live).toHaveLength(15);
  expect(liveAgents.size).toBe(15);
  await adapter.disconnect();
}, 30_000);

it.fails('discovers a session created after the adapter starts within 2 seconds', async () => {
  // WP1 flips this to it(...)
  const home = await makeHome('codex-incident-new');
  const codexRoot = join(home, '.codex');
  await writeCodexSessions(codexRoot, { historical: 520, live: 15 });
  const { options } = makeConnection({ startedAt: BOUNDARY });
  const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0 });

  await adapter.connect(options);
  const sessionId = '30000000-0000-4000-8000-000000000001';
  await writeCodexRollout(codexRoot, {
    sessionId,
    startMs: Date.UTC(2026, 11, 10, 23, 59, 59),
    model: LIVE_MODEL,
    live: true,
  });

  const deadline = Date.now() + 2_000;
  let discovered = false;
  while (Date.now() < deadline) {
    const events = await adapter.collect();
    discovered = events.some(
      (event) => event.type === 'agent.started' && event.runtimeSessionId?.endsWith(sessionId),
    );
    if (discovered) break;
    await delay(25);
  }

  expect(discovered).toBe(true);
  await adapter.disconnect();
}, 30_000);
