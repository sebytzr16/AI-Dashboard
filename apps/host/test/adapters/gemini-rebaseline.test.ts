import { unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createGeminiAdapter } from '../../src/adapters/gemini/index.js';
import { cleanupTempDirs, ensureFile, eventsOfType, makeConnection, makeHome } from './support.js';

afterAll(cleanupTempDirs);

const BOUNDARY = '2026-11-28T09:00:00.000Z';

function chatsPath(home: string, file: string): string {
  return join(home, '.gemini', 'tmp', 'hash-rebase', 'chats', file);
}

describe('Gemini adapter re-baseline', () => {
  it('keys a rediscovered reused-id snapshot exactly like the live pass', async () => {
    const home = await makeHome('gemini-rebaseline-keys');
    const file = chatsPath(home, 'session-rebaseline.json');
    await ensureFile(file);

    const document = {
      sessionId: 'rebaseline-session',
      startTime: '2026-11-28T09:00:00.000Z',
      messages: [
        { id: 'shared', timestamp: '2026-11-28T09:00:01.000Z', type: 'user', content: 'Synthetic first prompt.' },
        {
          id: 'shared',
          timestamp: '2026-11-28T09:00:02.000Z',
          type: 'gemini',
          content: 'Synthetic first answer.',
          tokens: { input: 1, output: 1, cached: 0, thoughts: 0, tool: 0, total: 2 },
        },
      ],
    };
    await writeFile(file, JSON.stringify(document), 'utf8');

    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createGeminiAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const first = await adapter.collect();
    expect(eventsOfType(first, 'prompt.created')).toHaveLength(1);
    const firstUsage = eventsOfType(first, 'metric.usage');
    expect(firstUsage).toHaveLength(1);
    const runtimeSessionId = firstUsage[0]?.runtimeSessionId;
    if (!runtimeSessionId) throw new Error('the first pass emitted no runtime session');

    // The file leaves tracking and is rediscovered: its usage is re-baselined so a
    // rewrite must dedupe against exactly the keys the live pass computed.
    await unlink(file);
    await adapter.collect();
    await writeFile(file, JSON.stringify(document), 'utf8');
    const rebaseline = await adapter.collect();
    expect(rebaseline.filter((event) => event.type !== 'adapter.health')).toHaveLength(0);

    // Touch the file so the whole document is read again through the live path.
    await writeFile(file, `${JSON.stringify(document)}\n`, 'utf8');
    const rewrite = await adapter.collect();
    expect(eventsOfType(rewrite, 'prompt.created')).toHaveLength(0);
    expect(eventsOfType(rewrite, 'metric.usage')).toHaveLength(0);
    expect(rewrite.filter((event) => event.type !== 'adapter.health')).toHaveLength(0);

    // The usage identity is unchanged across retirement and re-baseline.
    expect(await adapter.getUsage(runtimeSessionId)).toMatchObject({ inputTokens: 1, outputTokens: 1 });
  });
});
