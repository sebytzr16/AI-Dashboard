import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Measured, MetricRollup } from '@aidash/contracts';

interface RunResult {
  changes?: number | bigint;
}

interface Statement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
}

interface Database {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  close(): void;
}

export interface AggregateHistoryOptions {
  /** Off unless the user explicitly opted into retained anonymous totals. */
  enabled?: boolean;
  path?: string;
  /** Days of anonymous totals to keep. A getter follows live settings changes. */
  retentionDays?: number | (() => number);
  /** True while the host is busy; destructive maintenance waits for idle. */
  isActive?: () => boolean;
  /** Background sweep cadence. Defaults to one hour and never holds the process open. */
  maintenanceIntervalMs?: number;
}

/** Store size and row counts; unavailable values stay null instead of reading as zero. */
export interface AggregateStoreStats {
  enabled: boolean;
  rowCount: number | null;
  sizeBytes: number | null;
  pageCount: number | null;
  freePageCount: number | null;
  retentionDays: number;
}

const DEFAULT_RETENTION_DAYS = 14;
const MAX_RETENTION_DAYS = 3650;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
/** Small batches keep each write short; a sweep yields between batches until caught up. */
const PRUNE_BATCH_SIZE = 200;
/** VACUUM only reclaims a file that is at least this fragmented. */
const VACUUM_FREE_PAGE_RATIO = 0.2;

/** Rollup fields that are numeric and safe to retain as anonymous totals. */
const RETAINED_FIELDS: readonly { field: keyof MetricRollup; unit: string }[] = [
  { field: 'inputTokens', unit: 'tokens' },
  { field: 'outputTokens', unit: 'tokens' },
  { field: 'totalTokens', unit: 'tokens' },
  { field: 'cacheReadTokens', unit: 'tokens' },
  { field: 'cacheWriteTokens', unit: 'tokens' },
  { field: 'reasoningTokens', unit: 'tokens' },
  { field: 'tokensPerSecond', unit: 'tokens/s' },
  { field: 'firstTokenLatencyMs', unit: 'ms' },
  { field: 'responseDurationMs', unit: 'ms' },
  { field: 'contextUsedTokens', unit: 'tokens' },
  { field: 'contextMaxTokens', unit: 'tokens' },
  { field: 'quotaUsedPercent', unit: 'percent' },
  { field: 'requests', unit: 'count' },
  { field: 'errors', unit: 'count' },
  { field: 'retries', unit: 'count' },
  { field: 'activeAgents', unit: 'count' },
];

/** Open node:sqlite lazily after consent. Only anonymized aggregate rows may enter this module. */
export class AggregateHistory {
  private db: Database | null = null;
  private opening: Promise<Database | null> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private maintaining = false;
  private inFlight: Promise<void> | null = null;
  private closed = false;

  constructor(private readonly options: AggregateHistoryOptions = {}) {}

  get enabled(): boolean {
    return this.options.enabled === true;
  }

  async retain(workSessionId: string, rollups: readonly MetricRollup[]): Promise<void> {
    const db = await this.open();
    if (!db) return;
    const insert = db.prepare(
      'INSERT OR REPLACE INTO anonymous_totals ' +
      '(work_session_id, metric, value, quality, unit, period_end) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const now = new Date().toISOString();
    db.exec('BEGIN');
    try {
      // Only WorkSession totals are anonymous enough to persist; agent/project identities are not stored.
      for (const rollup of rollups.slice(0, 512)) {
        if (rollup.scope.kind !== 'workSession') continue;
        for (const { field, unit } of RETAINED_FIELDS) {
          const measured = rollup[field] as unknown as Measured<number>;
          if (typeof measured.value !== 'number') continue;
          insert.run(workSessionId, field, measured.value, measured.quality, unit, measured.asOf ?? now);
        }
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Open the store once at startup, then start the unref'd hourly sweep; VACUUM waits for idle. */
  async start(): Promise<void> {
    if (!this.enabled || this.closed || this.timer !== null) return;
    try {
      await this.open();
    } catch (error: unknown) {
      // A store that cannot be opened is reported later; the sweep retries on its next tick.
      console.warn('Aggregate history store could not be opened:',
        error instanceof Error ? error.message : 'unknown error');
    }
    if (!this.enabled || this.closed || this.timer !== null) return;
    this.timer = setInterval(() => { void this.runMaintenance(); },
      this.options.maintenanceIntervalMs ?? HOUR_MS);
    this.timer.unref();
  }

  /**
   * Delete expired rows in bounded batches regardless of activity, then compact
   * only when idle and the file has more than 20% free pages.
   */
  maintain(now: number = Date.now()): Promise<void> {
    if (!this.enabled || this.maintaining || this.closed) return Promise.resolve();
    const sweep = this.sweep(now);
    this.inFlight = sweep;
    return sweep;
  }

  private async sweep(now: number): Promise<void> {
    this.maintaining = true;
    try {
      const db = await this.open();
      if (!db) return;
      await this.deleteOlderThan(db, new Date(now - this.retentionDays() * DAY_MS).toISOString());
      // Re-check for activity immediately before VACUUM; deletion above always runs.
      if (this.closed || this.options.isActive?.() === true) return;
      // The WAL holds the freed pages of the deletes above; fold it into the main
      // file first so the free-page ratio reflects what is actually reclaimable.
      this.checkpoint(db);
      const { pageCount, freePageCount } = this.pageCounts(db);
      if (pageCount !== null && freePageCount !== null &&
        pageCount > 0 && freePageCount / pageCount > VACUUM_FREE_PAGE_RATIO) {
        db.exec('VACUUM');
        // VACUUM writes its rebuilt pages to the WAL; truncate it so disk use drops too.
        this.checkpoint(db);
      }
    } finally {
      this.maintaining = false;
    }
  }

  /**
   * Bounded, path-free view of the store for diagnostics. Read-only: it never
   * opens or creates the store, so polling cannot write or fail on sqlite errors.
   */
  stats(): AggregateStoreStats {
    const retentionDays = this.retentionDays();
    const db = this.db;
    if (!db) {
      return {
        enabled: this.enabled && !this.closed,
        rowCount: null,
        sizeBytes: null,
        pageCount: null,
        freePageCount: null,
        retentionDays,
      };
    }
    const { pageCount, freePageCount, pageSize } = this.pageCounts(db);
    const row = db.prepare('SELECT COUNT(*) AS count FROM anonymous_totals').get() as
      | { count?: number | bigint }
      | undefined;
    const rowCount = typeof row?.count === 'number' || typeof row?.count === 'bigint' ? Number(row.count) : null;
    return {
      enabled: true,
      rowCount,
      sizeBytes: pageCount !== null && pageSize !== null && pageCount > 0 && pageSize > 0
        ? pageCount * pageSize
        : null,
      pageCount,
      freePageCount,
      retentionDays,
    };
  }

  async purge(workSessionId: string): Promise<void> {
    const db = await this.open();
    if (!db) return;
    db.prepare('DELETE FROM anonymous_totals WHERE work_session_id = ?').run(workSessionId);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.stop();
    const inFlight = this.inFlight;
    this.inFlight = null;
    if (inFlight) {
      try {
        await inFlight;
      } catch (error: unknown) {
        console.warn('Aggregate history maintenance failed during close:',
          error instanceof Error ? error.message : 'unknown error');
      }
    }
    this.db?.close();
    this.db = null;
    this.opening = null;
  }

  private runMaintenance(): Promise<void> {
    return this.maintain().catch((error: unknown) => {
      console.warn('Aggregate history maintenance failed:',
        error instanceof Error ? error.message : 'unknown error');
    });
  }

  private stop(): void {
    if (this.timer === null) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  private retentionDays(): number {
    const configured = typeof this.options.retentionDays === 'function'
      ? this.options.retentionDays()
      : this.options.retentionDays;
    if (typeof configured !== 'number' || !Number.isFinite(configured) || configured < 1) {
      return DEFAULT_RETENTION_DAYS;
    }
    return Math.min(Math.floor(configured), MAX_RETENTION_DAYS);
  }

  private async deleteOlderThan(db: Database, cutoff: string): Promise<void> {
    const remove = db.prepare(
      'DELETE FROM anonymous_totals WHERE rowid IN (' +
      'SELECT rowid FROM anonymous_totals WHERE period_end < ? ORDER BY period_end LIMIT ?)',
    );
    // Keep each batch small, but keep going until caught up; yield so writes stay short.
    while (!this.closed) {
      const result = remove.run(cutoff, PRUNE_BATCH_SIZE) as RunResult | undefined;
      const changes = Number(result?.changes ?? 0);
      if (changes < PRUNE_BATCH_SIZE) break;
      await new Promise<void>((resolve) => { setImmediate(resolve); });
    }
  }

  private checkpoint(db: Database): void {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }

  private pageCounts(db: Database): { pageCount: number | null; freePageCount: number | null; pageSize: number | null } {
    return {
      pageCount: this.readPragma(db, 'page_count'),
      freePageCount: this.readPragma(db, 'freelist_count'),
      pageSize: this.readPragma(db, 'page_size'),
    };
  }

  /** Missing or non-numeric pragma output stays null so unknown never reads as zero. */
  private readPragma(db: Database, name: string): number | null {
    const row = db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined;
    const value = row?.[name];
    return typeof value === 'number' || typeof value === 'bigint' ? Number(value) : null;
  }

  private async open(): Promise<Database | null> {
    if (!this.enabled || this.closed) return null;
    if (this.db) return this.db;
    if (this.opening) return this.opening;
    this.opening = (async () => {
      const sqlite = await import('node:sqlite') as unknown as {
        DatabaseSync: new (path: string) => Database;
      };
      const path = this.options.path ?? join(homedir(), '.ai-dashboard', 'aggregate-history.sqlite');
      await mkdir(dirname(path), { recursive: true });
      // A close() may have landed while the import or mkdir was pending.
      if (this.closed) return null;
      const created = new sqlite.DatabaseSync(path);
      try {
        if (this.closed) {
          created.close();
          return null;
        }
        created.exec('PRAGMA journal_mode = WAL');
        created.exec(
          'CREATE TABLE IF NOT EXISTS anonymous_totals (' +
          'work_session_id TEXT NOT NULL, metric TEXT NOT NULL, value REAL NOT NULL, ' +
          'quality TEXT NOT NULL, unit TEXT NOT NULL, period_end TEXT NOT NULL, ' +
          'PRIMARY KEY (work_session_id, metric, period_end)) STRICT',
        );
      } catch (error) {
        // Never leak a half-initialized connection (it also keeps the file locked on Windows).
        created.close();
        throw error;
      }
      this.db = created;
      return created;
    })();
    try {
      return await this.opening;
    } finally {
      this.opening = null;
    }
  }
}
