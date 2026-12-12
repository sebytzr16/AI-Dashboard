import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { Measured, MetricRollup } from '@aidash/contracts';
import { AggregateHistory } from '../../src/db/AggregateHistory.js';
import { buildApp } from '../../src/app.js';

const DAY_MS = 86_400_000;
const NOW = Date.UTC(2026, 11, 12, 12, 0, 0);
const cleanup: Array<() => Promise<unknown> | unknown> = [];

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'aidash-aggregate-retention-'));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function store(path: string, options: { retentionDays?: number; isActive?: () => boolean } = {}): AggregateHistory {
  const instance = new AggregateHistory({
    enabled: true,
    path,
    retentionDays: options.retentionDays ?? 14,
    isActive: options.isActive ?? (() => false),
  });
  cleanup.push(() => instance.close());
  return instance;
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for condition');
}

function rollupAt(asOf: string): MetricRollup {
  const unavailable = (): Measured<number> => ({ value: null, quality: 'unavailable' });
  return {
    scope: { kind: 'workSession', id: 'work-session' },
    inputTokens: unavailable(),
    // Only one numeric field keeps one retained row per rollup.
    outputTokens: { value: 10, quality: 'exact', asOf },
    totalTokens: unavailable(),
    cacheReadTokens: unavailable(),
    cacheWriteTokens: unavailable(),
    reasoningTokens: unavailable(),
    tokensPerSecond: unavailable(),
    firstTokenLatencyMs: unavailable(),
    responseDurationMs: unavailable(),
    contextUsedTokens: unavailable(),
    contextMaxTokens: unavailable(),
    quotaUsedPercent: unavailable(),
    cost: { value: null, quality: 'unavailable' },
    requests: unavailable(),
    errors: unavailable(),
    retries: unavailable(),
    activeAgents: unavailable(),
  };
}

describe('aggregate history retention', () => {
  it('deletes rows older than the retention window in bounded batches and keeps newer rows', async () => {
    const history = store(join(tempDirectory(), 'aggregates.sqlite'));
    const old = Array.from({ length: 450 }, (_, index) =>
      rollupAt(new Date(NOW - 30 * DAY_MS + index).toISOString()));
    await history.retain('old-session', old);
    await history.retain('recent-session', [rollupAt(new Date(NOW - 13 * DAY_MS).toISOString())]);

    const before = await history.stats();
    expect(before).toMatchObject({ enabled: true, rowCount: 451, retentionDays: 14 });

    await history.maintain(NOW);

    expect((await history.stats()).rowCount).toBe(1);
  });

  it('prunes expired rows while the host is active but only compacts on idle', async () => {
    let active = true;
    const path = join(tempDirectory(), 'aggregates.sqlite');
    const history = store(path, { isActive: () => active });
    // Open once so the production schema exists before the fixture writes rows.
    await history.start();

    const seed = new DatabaseSync(path);
    seed.exec('BEGIN');
    const insert = seed.prepare(
      'INSERT INTO anonymous_totals (work_session_id, metric, value, quality, unit, period_end) ' +
      'VALUES (?, ?, ?, ?, ?, ?)',
    );
    const old = new Date(NOW - 60 * DAY_MS).toISOString();
    for (let index = 0; index < 2000; index += 1) {
      insert.run(`ws-${index}`, 'outputTokens', index, 'exact', 'x'.repeat(200), old);
    }
    seed.exec('COMMIT');
    seed.close();

    const before = await history.stats();
    expect(before.rowCount).toBe(2000);
    const beforePageCount = before.pageCount;
    expect(beforePageCount).not.toBeNull();

    // Active: expired rows are deleted, but no VACUUM so the file is not shrunk.
    await history.maintain(NOW);
    const duringActivity = await history.stats();
    expect(duringActivity.rowCount).toBe(0);
    expect(duringActivity.pageCount).toBe(beforePageCount);
    expect(duringActivity.freePageCount).not.toBeNull();
    expect(duringActivity.freePageCount!).toBeGreaterThan(0);

    // Idle: compaction reclaims the freed pages.
    active = false;
    await history.maintain(NOW);
    const after = await history.stats();
    expect(after.rowCount).toBe(0);
    expect(after.freePageCount).toBe(0);
    expect(after.pageCount!).toBeLessThan(beforePageCount!);
    // The idle sweep also truncates the WAL so the bytes freed on disk stay freed.
    const walPath = `${path}-wal`;
    expect(existsSync(walPath) ? statSync(walPath).size : 0).toBe(0);
  });

  it('reports the store without creating it as a read side effect', async () => {
    const path = join(tempDirectory(), 'aggregates.sqlite');
    const history = store(path);

    expect(history.stats()).toEqual({
      enabled: true,
      rowCount: null,
      sizeBytes: null,
      pageCount: null,
      freePageCount: null,
      retentionDays: 14,
    });
    expect(existsSync(path)).toBe(false);
  });

  it('compacts the store when a session is open but no events arrive', async () => {
    const directory = tempDirectory();
    const path = join(directory, 'aggregates.sqlite');
    const seed = new DatabaseSync(path);
    seed.exec(
      'CREATE TABLE IF NOT EXISTS anonymous_totals (' +
      'work_session_id TEXT NOT NULL, metric TEXT NOT NULL, value REAL NOT NULL, ' +
      'quality TEXT NOT NULL, unit TEXT NOT NULL, period_end TEXT NOT NULL, ' +
      'PRIMARY KEY (work_session_id, metric, period_end)) STRICT',
    );
    seed.exec('BEGIN');
    const insert = seed.prepare(
      'INSERT INTO anonymous_totals (work_session_id, metric, value, quality, unit, period_end) ' +
      'VALUES (?, ?, ?, ?, ?, ?)',
    );
    const old = new Date(Date.now() - 60 * DAY_MS).toISOString();
    for (let index = 0; index < 4000; index += 1) {
      insert.run(`ws-${index}`, 'outputTokens', index, 'exact', 'x'.repeat(200), old);
    }
    seed.exec('COMMIT');
    seed.close();

    const app = await buildApp({
      mode: 'live',
      dataDir: directory,
      aggregateHistory: true,
      dbPath: path,
      aggregateMaintenanceIntervalMs: 25,
    });
    cleanup.push(() => app.close());

    // No adapter is enabled, so the open WorkSession produces no events and the
    // freed pages must be reclaimed even though a session exists.
    await waitFor(async () => {
      const response = await app.inject('/api/v1/diagnostics');
      const body = response.json() as { store: { rowCount: number | null; freePageCount: number | null } | null };
      return body.store?.rowCount === 0 && body.store.freePageCount === 0;
    }, 5000);
  });

  it('keeps diagnostics healthy when the store file cannot be read', async () => {
    const directory = tempDirectory();
    const path = join(directory, 'aggregates.sqlite');
    writeFileSync(path, 'this is not a sqlite database');

    const app = await buildApp({
      mode: 'live',
      dataDir: directory,
      aggregateHistory: true,
      dbPath: path,
    });
    cleanup.push(() => app.close());

    const response = await app.inject('/api/v1/diagnostics');
    expect(response.statusCode).toBe(200);
    const body = response.json() as { store: { enabled: boolean; rowCount: number | null; sizeBytes: number | null } };
    expect(body.store).toMatchObject({ enabled: true, rowCount: null, sizeBytes: null });
  });

  it('deletes a backlog larger than one small batch in a single sweep', async () => {
    const path = join(tempDirectory(), 'aggregates.sqlite');
    const history = store(path);
    await history.start();

    const seed = new DatabaseSync(path);
    seed.exec('BEGIN');
    const insert = seed.prepare(
      'INSERT INTO anonymous_totals (work_session_id, metric, value, quality, unit, period_end) ' +
      'VALUES (?, ?, ?, ?, ?, ?)',
    );
    const old = new Date(NOW - 60 * DAY_MS).toISOString();
    for (let index = 0; index < 6000; index += 1) {
      insert.run(`ws-${index}`, 'outputTokens', index, 'exact', 'tokens', old);
    }
    seed.exec('COMMIT');
    seed.close();

    expect((await history.stats()).rowCount).toBe(6000);

    await history.maintain(NOW);

    expect((await history.stats()).rowCount).toBe(0);
  });

  it('prunes from the unref\'d maintenance timer', async () => {
    const path = join(tempDirectory(), 'aggregates.sqlite');
    const history = new AggregateHistory({
      enabled: true,
      path,
      retentionDays: 14,
      isActive: () => true,
      maintenanceIntervalMs: 20,
    });
    cleanup.push(() => history.close());

    await history.retain('old-session', [rollupAt(new Date(Date.now() - 30 * DAY_MS).toISOString())]);
    await history.retain('recent-session', [rollupAt(new Date(Date.now() - 1 * DAY_MS).toISOString())]);
    expect((await history.stats()).rowCount).toBe(2);

    history.start();

    await waitFor(async () => (await history.stats()).rowCount === 1, 2000);
    expect((await history.stats()).rowCount).toBe(1);
  });

  it('stops reopening the store once closed', async () => {
    const path = join(tempDirectory(), 'aggregates.sqlite');
    const history = store(path);
    await history.retain('session', [rollupAt(new Date(NOW - 1 * DAY_MS).toISOString())]);
    expect((await history.stats()).enabled).toBe(true);

    await history.close();

    const after = await history.stats();
    expect(after.enabled).toBe(false);
    expect(after.rowCount).toBeNull();
  });

  it('reports store size and row counts on diagnostics and keeps unknown values null when disabled', async () => {
    const directory = tempDirectory();
    const app = await buildApp({
      mode: 'demo',
      dataDir: directory,
      aggregateHistory: true,
      dbPath: join(directory, 'aggregates.sqlite'),
    });
    cleanup.push(() => app.close());

    const response = await app.inject('/api/v1/diagnostics');
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      store: { enabled: boolean; rowCount: number | null; sizeBytes: number | null; retentionDays: number };
    };
    expect(body.store).toMatchObject({ enabled: true, rowCount: 0, retentionDays: 14 });
    expect(body.store.sizeBytes).toBeGreaterThan(0);

    expect(await new AggregateHistory().stats()).toEqual({
      enabled: false,
      rowCount: null,
      sizeBytes: null,
      pageCount: null,
      freePageCount: null,
      retentionDays: 14,
    });
  });
});
