import { copyFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultObservedVersionReader } from '../../src/discovery/observedVersion.js';
import { DiscoveryService } from '../../src/discovery/DiscoveryService.js';

const statCounter = vi.hoisted(() => ({ calls: 0 }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    stat: ((...args: Parameters<typeof actual.stat>) => {
      statCounter.calls += 1;
      return actual.stat(...args);
    }) as typeof actual.stat,
  };
});

const FIXTURES = fileURLToPath(new URL('../adapters/fixtures/', import.meta.url));
const tempDirs: string[] = [];

function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'aidash-version-'));
  tempDirs.push(directory);
  return directory;
}

function copyInto(target: string, source: string): void {
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
}

function createOpenCodeDatabase(path: string, version: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT, name TEXT);
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, directory TEXT NOT NULL,
        title TEXT, version TEXT NOT NULL, agent TEXT, model TEXT,
        time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL
      );
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL,
        time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL
      );
    `);
    db.prepare(`INSERT INTO session_v2 (id, project_id, directory, version, time_created, time_updated)
      VALUES (?, ?, ?, ?, ?, ?)`).run('session-1', 'p1', 'C:/work/demo', version, 1, 1);
  } finally {
    db.close();
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const directory = tempDirs.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

describe('observed tool versions', () => {
  it('reads the Claude Code version from a transcript', async () => {
    await expect(defaultObservedVersionReader({
      integrationId: 'claude',
      path: join(FIXTURES, 'claude-code'),
      kind: 'directory',
    })).resolves.toBe('2.1.330');
  });

  it('reads the Codex CLI version from rollout session metadata', async () => {
    await expect(defaultObservedVersionReader({
      integrationId: 'codex',
      path: join(FIXTURES, 'codex', 'sessions'),
      kind: 'directory',
    })).resolves.toBe('0.170.0');
  });

  it('reads the Copilot CLI version from session events', async () => {
    await expect(defaultObservedVersionReader({
      integrationId: 'copilot',
      path: join(FIXTURES, 'copilot'),
      kind: 'directory',
    })).resolves.toBe('0.0.353');
  });

  it('reads the Cline version only when the task metadata reports one', async () => {
    const root = tempDir();
    mkdirSync(join(root, 'task-alpha'), { recursive: true });
    writeFileSync(join(root, 'task-alpha', 'task_metadata.json'), JSON.stringify({ extensionVersion: '3.4.5' }));
    await expect(defaultObservedVersionReader({ integrationId: 'cline', path: root, kind: 'directory' }))
      .resolves.toBe('3.4.5');
    await expect(defaultObservedVersionReader({
      integrationId: 'cline',
      path: join(FIXTURES, 'cline'),
      kind: 'directory',
    })).resolves.toBeNull();
  });

  it('reads the OpenCode schema version from the database', async () => {
    const root = tempDir();
    const database = join(root, 'opencode.db');
    createOpenCodeDatabase(database, '2.3.2');
    await expect(defaultObservedVersionReader({ integrationId: 'opencode', path: database, kind: 'database' }))
      .resolves.toBe('2.3.2');
  });

  it('returns unknown for missing, malformed or version-less sources', async () => {
    const root = tempDir();
    const day = join(root, '2026', '11', '28');
    mkdirSync(day, { recursive: true });
    writeFileSync(join(day, 'rollout-empty.jsonl'), 'not json\n');
    await expect(defaultObservedVersionReader({ integrationId: 'codex', path: root, kind: 'directory' }))
      .resolves.toBeNull();
    await expect(defaultObservedVersionReader({ integrationId: 'claude', path: join(root, 'missing'), kind: 'directory' }))
      .resolves.toBeNull();
    await expect(defaultObservedVersionReader({ integrationId: 'opencode', path: join(root, 'missing.db'), kind: 'database' }))
      .resolves.toBeNull();
  });

  it('skips a malformed JSONL line instead of giving up the version', async () => {
    const root = tempDir();
    const day = join(root, '2026', '11', '28');
    mkdirSync(day, { recursive: true });
    writeFileSync(join(day, 'rollout-bad.jsonl'), [
      'not json',
      JSON.stringify({ type: 'session_meta', payload: { cli_version: '9.9.9' } }),
    ].join('\n'));
    await expect(defaultObservedVersionReader({ integrationId: 'codex', path: root, kind: 'directory' }))
      .resolves.toBe('9.9.9');
  });

  it('samples the newest transcript before applying the file cap', async () => {
    const root = tempDir();
    const projectDir = join(root, 'project-alpha');
    mkdirSync(projectDir, { recursive: true });
    const old = new Date('2020-01-01T00:00:00Z');
    for (let index = 0; index < 64; index += 1) {
      const file = join(projectDir, `session-${String(index).padStart(2, '0')}.jsonl`);
      writeFileSync(file, `${JSON.stringify({ type: 'user', sessionId: `s${index}` })}\n`);
      utimesSync(file, old, old);
    }
    const newest = join(projectDir, 'zzz-session.jsonl');
    writeFileSync(newest, `${JSON.stringify({ type: 'user', sessionId: 'new', version: '9.9.9' })}\n`);
    utimesSync(newest, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
    await expect(defaultObservedVersionReader({ integrationId: 'claude', path: root, kind: 'directory' }))
      .resolves.toBe('9.9.9');
  });

  it('rejects an oversized or non-printable Cline version instead of returning it', async () => {
    const root = tempDir();
    mkdirSync(join(root, 'task-old'), { recursive: true });
    writeFileSync(join(root, 'task-old', 'task_metadata.json'), JSON.stringify({ extensionVersion: '4.5.6' }));
    utimesSync(join(root, 'task-old', 'task_metadata.json'),
      new Date('2020-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z'));
    mkdirSync(join(root, 'task-oversized'), { recursive: true });
    writeFileSync(join(root, 'task-oversized', 'task_metadata.json'), JSON.stringify({ extensionVersion: 'x'.repeat(5_000) }));
    utimesSync(join(root, 'task-oversized', 'task_metadata.json'),
      new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
    mkdirSync(join(root, 'task-control'), { recursive: true });
    writeFileSync(join(root, 'task-control', 'task_metadata.json'), JSON.stringify({ extensionVersion: '1.0.0\u0000bad' }));
    utimesSync(join(root, 'task-control', 'task_metadata.json'),
      new Date('2025-01-01T00:00:00Z'), new Date('2025-01-01T00:00:00Z'));
    await expect(defaultObservedVersionReader({ integrationId: 'cline', path: root, kind: 'directory' }))
      .resolves.toBe('4.5.6');
  });

  it('rejects an oversized or non-printable version from a JSONL log field', async () => {
    const root = tempDir();
    const projectDir = join(root, 'project-alpha');
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, 'session.jsonl'), [
      JSON.stringify({ type: 'user', version: 'x'.repeat(5_000) }),
      JSON.stringify({ type: 'user', version: '1.0.0\u0000bad' }),
    ].join('\n'));
    await expect(defaultObservedVersionReader({ integrationId: 'claude', path: root, kind: 'directory' }))
      .resolves.toBeNull();
  });

  it('bounds the number of directory entries it stats', async () => {
    const root = tempDir();
    const projectDir = join(root, 'project-large');
    mkdirSync(projectDir, { recursive: true });
    for (let index = 0; index < 400; index += 1) {
      writeFileSync(join(projectDir, `session-${String(index).padStart(3, '0')}.jsonl`), '{}\n');
    }
    statCounter.calls = 0;
    await defaultObservedVersionReader({ integrationId: 'claude', path: root, kind: 'directory' });
    expect(statCounter.calls).toBeLessThan(400);
  });

  it('stops scanning when the caller has already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(defaultObservedVersionReader({
      integrationId: 'claude',
      path: join(FIXTURES, 'claude-code'),
      kind: 'directory',
    }, controller.signal)).resolves.toBeNull();
  });

  it('does not invent a version for tools without a version field', async () => {
    const root = tempDir();
    await expect(defaultObservedVersionReader({ integrationId: 'dsh', path: root, kind: 'directory' }))
      .resolves.toBeNull();
    await expect(defaultObservedVersionReader({ integrationId: 'command-code', path: root, kind: 'directory' }))
      .resolves.toBeNull();
  });
});

describe('DiscoveryService observed versions', () => {
  it('reports the observed version for each detected adapter tool', async () => {
    const home = tempDir();
    copyInto(
      join(home, '.claude', 'projects', 'project-alpha', 'session.jsonl'),
      join(FIXTURES, 'claude-code', 'project-alpha', 'session.jsonl'),
    );
    copyInto(
      join(home, '.codex', 'sessions', '2026', '11', '28', 'rollout-fixture.jsonl'),
      join(FIXTURES, 'codex', 'sessions', '2026', '11', '28',
        'rollout-2026-11-28T09-00-00-22222222-2222-2222-2222-222222222222.jsonl'),
    );
    copyInto(
      join(home, '.copilot', 'session-state', 'session-main', 'events.jsonl'),
      join(FIXTURES, 'copilot', 'session-main', 'events.jsonl'),
    );
    copyInto(
      join(home, '.cline', 'data', 'tasks', 'task-alpha', 'task_metadata.json'),
      join(FIXTURES, 'cline', 'task-alpha', 'task_metadata.json'),
    );
    createOpenCodeDatabase(join(home, '.local', 'share', 'opencode', 'opencode.db'), '2.3.2');

    const service = new DiscoveryService({ home, appData: null, localAppData: null, platform: 'linux', env: {} });
    const entries = await service.detectDetailed(new AbortController().signal);
    const byId = new Map(entries.map((entry) => [entry.integrationId, entry]));

    expect(byId.get('claude')).toMatchObject({ found: true, observedVersion: '2.1.330' });
    expect(byId.get('codex')).toMatchObject({ found: true, observedVersion: '0.170.0' });
    expect(byId.get('copilot')).toMatchObject({ found: true, observedVersion: '0.0.353' });
    expect(byId.get('opencode')).toMatchObject({ found: true, observedVersion: '2.3.2' });
    expect(byId.get('cline')).toMatchObject({ found: true, observedVersion: null });

    const detected = await service.detect(new AbortController().signal);
    expect(detected.claude?.sourceVersion).toBe('2.1.330');
  });

  it('keeps a detected tool when the signal aborts during its version read', async () => {
    const controller = new AbortController();
    const reads: string[] = [];
    const service = new DiscoveryService(
      { home: tempDir(), appData: null, localAppData: null, platform: 'linux', env: {} },
      (path) => {
        const isClaude = /[\\/]\.claude[\\/]/.test(path);
        return { exists: isClaude, lastModifiedAt: isClaude ? '2026-01-01T00:00:00.000Z' : null };
      },
      async (source) => {
        reads.push(source.integrationId);
        if (reads.length === 1) controller.abort();
        return '9.9.9';
      },
    );

    const aborted = await service.detectDetailed(controller.signal);
    expect(aborted.find((entry) => entry.integrationId === 'claude')).toMatchObject({
      found: true, observedVersion: null,
    });

    const fresh = await service.detectDetailed(new AbortController().signal);
    expect(fresh.find((entry) => entry.integrationId === 'claude')).toMatchObject({
      found: true, observedVersion: '9.9.9',
    });
    expect(reads).toEqual(['claude', 'claude']);
  });

  it('keeps the version unknown when the source files do not carry one', async () => {
    const home = tempDir();
    mkdirSync(join(home, '.claude', 'projects'), { recursive: true });
    const service = new DiscoveryService({ home, appData: null, localAppData: null, platform: 'linux', env: {} });
    const entries = await service.detectDetailed(new AbortController().signal);
    expect(entries.find((entry) => entry.integrationId === 'claude')).toMatchObject({
      found: true, observedVersion: null,
    });
  });
});
