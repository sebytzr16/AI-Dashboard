import { mkdirSync, mkdtempSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DiscoveryService } from '../../src/discovery/DiscoveryService.js';
import { TOOL_CATALOG } from '../../src/discovery/catalog.js';

function fixtureHome(): string {
  return mkdtempSync(join(tmpdir(), 'aidash-discovery-'));
}

describe('DiscoveryService', () => {
  it('reports only known paths and never crawls the home directory', async () => {
    const home = fixtureHome();
    mkdirSync(join(home, '.claude', 'projects'), { recursive: true });
    mkdirSync(join(home, '.dsh', 'runs'), { recursive: true });
    mkdirSync(join(home, '.local', 'share', 'opencode'), { recursive: true });
    writeFileSync(join(home, '.local', 'share', 'opencode', 'opencode.db'), 'fixture');
    writeFileSync(join(home, 'unrelated.txt'), 'must not be probed');

    const probed: string[] = [];
    const service = new DiscoveryService({ home, appData: null, env: {} }, (path) => {
      probed.push(path);
      const known = new Set([
        join(home, '.claude', 'projects'),
        join(home, '.dsh'),
        join(home, '.local', 'share', 'opencode', 'opencode.db'),
      ]);
      return known.has(path)
        ? { exists: true, lastModifiedAt: new Date(1_700_000_000_000).toISOString() }
        : { exists: false, lastModifiedAt: null };
    });

    const controller = new AbortController();
    const result = await service.detect(controller.signal);
    expect(result.claude?.detected).toBe(true);
    expect(result.codex?.detected).toBe(false);
    expect(result.dsh?.detected).toBe(true);
    expect(result.opencode?.detected).toBe(true);
    expect(result.opencode?.reason).toBeUndefined();

    const detailed = await service.detectDetailed(controller.signal);
    const opencode = detailed.find((entry) => entry.integrationId === 'opencode');
    expect(opencode).toMatchObject({ found: true, kind: 'database' });
    expect(opencode?.lastSeen).not.toBeNull();

    expect(probed.length).toBeGreaterThan(0);
    for (const path of probed) {
      expect(path.startsWith(`${home}${sep}`)).toBe(true);
      expect(path).not.toBe(home);
      expect(path.includes('unrelated.txt')).toBe(false);
    }
  });

  it('publishes home-relative source roots without exposing absolute paths', () => {
    const home = fixtureHome();
    const service = new DiscoveryService(
      { home, appData: null, localAppData: null, platform: 'linux', env: {} },
      () => ({ exists: false, lastModifiedAt: null }),
    );
    const roots = service.sourceRoots();
    expect(roots.claude).toBe('~/.claude/projects');
    expect(roots.codex).toBe('~/.codex/sessions');
    expect(roots.copilot).toBe('~/.copilot/session-state');
    expect(roots.gemini).toBe('~/.gemini/tmp');
    for (const root of Object.values(roots)) {
      expect(root.startsWith('~')).toBe(true);
      expect(root).not.toContain(home);
    }
  });

  it('reports not found without throwing when nothing is installed', async () => {
    const home = fixtureHome();
    const probed: string[] = [];
    const service = new DiscoveryService({ home, appData: null, env: {} }, (path) => {
      probed.push(path);
      return { exists: false, lastModifiedAt: null };
    });
    const result = await service.detect(new AbortController().signal);
    expect(result).toMatchObject({
      claude: { detected: false },
      codex: { detected: false },
      opencode: { detected: false },
      dsh: { detected: false },
    });
    expect(probed.every((path) => path.startsWith(`${home}${sep}`))).toBe(true);
  });

  it.for(['directory', 'database'] as const)('ignores a linked %s at a catalog path', async (kind, { skip }) => {
    const home = fixtureHome();
    const database = kind === 'database';
    const integrationId = database ? 'opencode' : 'cursor';
    const target = join(home, 'target');
    const link = join(home, database ? 'linked.db' : '.cursor');
    if (database) writeFileSync(target, 'fixture');
    else mkdirSync(target);

    let linked = false;
    try {
      try {
        symlinkSync(target, link, database ? 'file' : process.platform === 'win32' ? 'junction' : 'dir');
        linked = true;
      } catch (error) {
        if (!['EACCES', 'EPERM', 'ENOSYS', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        skip();
        return;
      }
      const service = new DiscoveryService({
        home, appData: null, localAppData: null, platform: 'linux', env: database ? { OPENCODE_DB: link } : {},
      });
      const result = await service.detectDetailed(new AbortController().signal);
      expect(result.find((entry) => entry.integrationId === integrationId)).toMatchObject({
        found: false, lastSeen: null, kind,
      });
    } finally {
      if (linked) {
        if (database || process.platform !== 'win32') unlinkSync(link);
        else rmdirSync(link);
      }
      if (database) unlinkSync(target);
      else rmdirSync(target);
      rmdirSync(home);
    }
  });

  it('probes OPENCODE_DB instead of the default database when the host overrides the path', async () => {
    const home = fixtureHome();
    const database = join(home, 'custom.db');
    const probed: string[] = [];
    const service = new DiscoveryService({ home, appData: null, env: { OPENCODE_DB: database } }, (path) => {
      probed.push(path);
      return { exists: path === database, lastModifiedAt: null };
    });
    expect(await service.detect(new AbortController().signal)).toMatchObject({ opencode: { detected: true } });
    expect(probed).toContain(database);
    expect(probed).not.toContain(join(home, '.local', 'share', 'opencode', 'opencode.db'));
  });

  it('finds a detect-only tool and probes only catalog paths, stopping at the first hit', async () => {
    const home = fixtureHome();
    const appData = null;
    const localAppData = null;
    const env = {};
    const platform = 'linux' as const;
    const cursorDirectory = join(home, '.cursor');
    const probed: string[] = [];
    const service = new DiscoveryService({ home, appData, localAppData, env, platform }, (path) => {
      probed.push(path);
      return path === cursorDirectory
        ? { exists: true, lastModifiedAt: new Date(1_700_000_000_000).toISOString() }
        : { exists: false, lastModifiedAt: null };
    });

    const result = await service.detect(new AbortController().signal);
    expect(result.cursor?.detected).toBe(true);
    expect(result.cursor?.reason).toBeUndefined();

    const detailed = await service.detectDetailed(new AbortController().signal);
    expect(detailed.find((entry) => entry.integrationId === 'cursor')).toMatchObject({
      found: true, kind: 'directory', lastSeen: '2023-11-14T22:13:20.000Z',
    });

    const allowed = new Set(
      TOOL_CATALOG.flatMap((entry) => entry.locations({ home, appData, localAppData, env, platform })
        .map((location) => location.path)),
    );
    expect(probed.length).toBeGreaterThan(0);
    for (const path of probed) expect(allowed.has(path)).toBe(true);
    // The first cursor hit stops probing its remaining locations.
    expect(probed).toContain(cursorDirectory);
    expect(probed).not.toContain(join(home, '.config', 'Cursor'));
  });
});
