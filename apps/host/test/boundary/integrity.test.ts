import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createClaudeCodeAdapter } from '../../src/adapters/claude-code/index.js';
import { createCodexAdapter } from '../../src/adapters/codex/index.js';
import { cleanupTempDirs, copyFixture, makeConnection, makeHome } from '../adapters/support.js';

afterAll(cleanupTempDirs);

const BOUNDARY = '2026-11-28T00:00:00.000Z';
const CLAUDE_TARGET = join('.claude', 'projects', 'project-alpha', 'session.jsonl');
const CLAUDE_FIXTURE = 'claude-code/project-alpha/session.jsonl';
const CODEX_TARGET = join(
  '.codex', 'sessions', '2026', '11', '28',
  'rollout-2026-11-28T09-00-00-22222222-2222-2222-2222-222222222222.jsonl',
);
const CODEX_FIXTURE = 'codex/sessions/2026/11/28/rollout-2026-11-28T09-00-00-22222222-2222-2222-2222-222222222222.jsonl';

/** Snapshot of every directory and file below the fixture root, with file digests. */
async function hashTree(root: string): Promise<Map<string, string>> {
  const entries = new Map<string, string>();
  async function walk(directory: string, relative: string): Promise<void> {
    const children = (await readdir(directory, { withFileTypes: true }))
      .sort((left, right) => left.name.localeCompare(right.name));
    for (const child of children) {
      const childRelative = relative === '' ? child.name : `${relative}/${child.name}`;
      const childAbsolute = join(directory, child.name);
      if (child.isDirectory()) {
        entries.set(`${childRelative}/`, 'directory');
        await walk(childAbsolute, childRelative);
      } else if (child.isFile()) {
        const digest = createHash('sha256').update(await readFile(childAbsolute)).digest('hex');
        entries.set(childRelative, digest);
      } else {
        entries.set(childRelative, 'other');
      }
    }
  }
  await walk(root, '');
  return entries;
}

describe('observed tool roots stay read-only', () => {
  it('does not create, delete or modify Claude Code and Codex session files', async () => {
    const home = await makeHome('boundary-integrity');
    const claude = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    const codex = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    const claudeConnection = makeConnection({ startedAt: BOUNDARY });
    const codexConnection = makeConnection({ startedAt: BOUNDARY });

    await claude.connect(claudeConnection.options);
    await codex.connect(codexConnection.options);
    try {
      await copyFixture(home, CLAUDE_TARGET, CLAUDE_FIXTURE);
      await copyFixture(home, CODEX_TARGET, CODEX_FIXTURE);

      const before = await hashTree(home);
      expect([...before.keys()].filter((path) => !path.endsWith('/')).sort()).toEqual([
        CLAUDE_TARGET.replaceAll('\\', '/'),
        CODEX_TARGET.replaceAll('\\', '/'),
      ].sort());

      const observed = { claude: new Set<string>(), codex: new Set<string>() };
      for (let poll = 0; poll < 3; poll += 1) {
        for (const event of await claude.collect()) observed.claude.add(event.type);
        for (const event of await codex.collect()) observed.codex.add(event.type);
      }
      expect([...observed.claude].some((type) => type !== 'adapter.health'),
        'the Claude Code adapter must read its fixture session').toBe(true);
      expect([...observed.codex].some((type) => type !== 'adapter.health'),
        'the Codex adapter must read its fixture rollout').toBe(true);

      const after = await hashTree(home);
      expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
      expect(after).toEqual(before);
    } finally {
      await claude.disconnect();
      await codex.disconnect();
    }
  });
});
