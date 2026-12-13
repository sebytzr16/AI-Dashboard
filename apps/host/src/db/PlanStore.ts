import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Plan, PlanNode } from '@aidash/contracts';
import { resolveDataDir } from '../settings/storage.js';
import type { PlanDraft } from '../workflow/PlanImporter.js';

/** Revisions retained per plan id; older rows are pruned so repeated imports stay bounded. */
export const MAX_PLAN_REVISIONS = 50;

interface Statement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

interface Database {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  close(): void;
}

interface PlanRow {
  plan_id: string;
  revision: number;
  title: string;
  content_hash: string;
  format: Plan['format'];
  source_name: string | null;
  nodes: string;
  created_at: string;
}

export interface PlanStoreOptions {
  /** Defaults to `plans.sqlite` under the private host data directory. */
  path?: string;
}

export interface SavedPlan {
  plan: Plan;
  /** Revisions that already existed for this plan id before the save. */
  previousRevisions: number;
}

/**
 * A title-derived plan id already holds different content. Saving would merge
 * unrelated documents, so the caller must supply an explicit plan id.
 */
export class PlanIdConflictError extends Error {
  constructor(readonly planId: string) {
    super(`Plan id ${planId} already exists with different content`);
    this.name = 'PlanIdConflictError';
  }
}

function toPlan(row: PlanRow): Plan {
  return {
    id: row.plan_id,
    revision: Number(row.revision),
    title: row.title,
    contentHash: row.content_hash,
    format: row.format,
    sourceName: row.source_name,
    createdAt: row.created_at,
    nodes: JSON.parse(row.nodes) as readonly PlanNode[],
  };
}

/**
 * Local-only plan revisions. Imported plans are user data, so unlike anonymous
 * aggregate retention this store opens on the first explicit import. Rows are
 * append-only: re-importing a plan id writes the next revision and keeps history.
 */
export class PlanStore {
  private db: Database | null = null;
  private opening: Promise<Database> | null = null;

  constructor(private readonly options: PlanStoreOptions = {}) {}

  async inspect(planId: string): Promise<{ revision: number; previousRevisions: number }> {
    // A preview must not create the data directory or database; only a save does.
    if (!existsSync(this.resolvedPath())) return { revision: 1, previousRevisions: 0 };
    const db = await this.open();
    const row = db.prepare('SELECT COALESCE(MAX(revision), 0) AS revision FROM plans WHERE plan_id = ?')
      .get(planId) as { revision: number } | undefined;
    const previousRevisions = Number(row?.revision ?? 0);
    return { revision: previousRevisions + 1, previousRevisions };
  }

  async save(draft: PlanDraft): Promise<SavedPlan> {
    const db = await this.open();
    const createdAt = new Date().toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      if (draft.derivedId) {
        const latest = db.prepare(
          'SELECT content_hash FROM plans WHERE plan_id = ? ORDER BY revision DESC LIMIT 1',
        ).get(draft.id) as { content_hash: string } | undefined;
        if (latest !== undefined && latest.content_hash !== draft.contentHash) {
          throw new PlanIdConflictError(draft.id);
        }
      }
      const row = db.prepare('SELECT COALESCE(MAX(revision), 0) AS revision FROM plans WHERE plan_id = ?')
        .get(draft.id) as { revision: number } | undefined;
      const revision = Number(row?.revision ?? 0) + 1;
      if (revision > MAX_PLAN_REVISIONS) {
        db.prepare('DELETE FROM plans WHERE plan_id = ? AND revision <= ?')
          .run(draft.id, revision - MAX_PLAN_REVISIONS);
      }
      db.prepare(
        'INSERT INTO plans ' +
        '(plan_id, revision, title, content_hash, format, source_name, nodes, created_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        draft.id,
        revision,
        draft.title,
        draft.contentHash,
        draft.format,
        draft.sourceName,
        JSON.stringify(draft.nodes),
        createdAt,
      );
      db.exec('COMMIT');
      return {
        plan: {
          id: draft.id,
          revision,
          title: draft.title,
          contentHash: draft.contentHash,
          format: draft.format,
          sourceName: draft.sourceName,
          createdAt,
          nodes: draft.nodes,
        },
        previousRevisions: revision - 1,
      };
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Rollback is best-effort here; the original failure is what callers need.
      }
      throw error;
    }
  }

  async history(planId: string): Promise<readonly Plan[]> {
    const db = await this.open();
    const rows = db.prepare(
      'SELECT plan_id, revision, title, content_hash, format, source_name, nodes, created_at ' +
      'FROM plans WHERE plan_id = ? ORDER BY revision ASC',
    ).all(planId) as unknown as PlanRow[];
    return rows.map(toPlan);
  }

  /** Latest revision of every stored plan; newest imports first. */
  async list(): Promise<readonly Plan[]> {
    if (!existsSync(this.resolvedPath())) return [];
    const db = await this.open();
    const rows = db.prepare(
      'SELECT p.plan_id, p.revision, p.title, p.content_hash, p.format, p.source_name, p.nodes, p.created_at ' +
      'FROM plans p JOIN (SELECT plan_id, MAX(revision) AS revision FROM plans GROUP BY plan_id) latest ' +
      'ON latest.plan_id = p.plan_id AND latest.revision = p.revision ' +
      'ORDER BY p.created_at DESC, p.plan_id ASC LIMIT 500',
    ).all() as unknown as PlanRow[];
    return rows.map(toPlan);
  }

  /** Hash of the latest revision for a plan id, or null when it has none. */
  async latestHash(planId: string): Promise<string | null> {
    if (!existsSync(this.resolvedPath())) return null;
    const db = await this.open();
    const row = db.prepare(
      'SELECT content_hash FROM plans WHERE plan_id = ? ORDER BY revision DESC LIMIT 1',
    ).get(planId) as { content_hash: string } | undefined;
    return row?.content_hash ?? null;
  }

  async close(): Promise<void> {
    this.db?.close();
    this.db = null;
    this.opening = null;
  }

  private resolvedPath(): string {
    return this.options.path ?? join(resolveDataDir(), 'plans.sqlite');
  }

  private async open(): Promise<Database> {
    if (this.db) return this.db;
    if (this.opening) return this.opening;
    this.opening = (async () => {
      const sqlite = await import('node:sqlite') as unknown as {
        DatabaseSync: new (path: string) => Database;
      };
      const path = this.resolvedPath();
      await mkdir(dirname(path), { recursive: true });
      const created = new sqlite.DatabaseSync(path);
      try {
      created.exec('PRAGMA busy_timeout = 5000');
      created.exec('PRAGMA journal_mode = WAL');
      created.exec(
        'CREATE TABLE IF NOT EXISTS plans (' +
        'plan_id TEXT NOT NULL, revision INTEGER NOT NULL, title TEXT NOT NULL, ' +
        'content_hash TEXT NOT NULL, format TEXT NOT NULL, source_name TEXT, ' +
        'nodes TEXT NOT NULL, created_at TEXT NOT NULL, ' +
        'PRIMARY KEY (plan_id, revision)) STRICT',
      );
      } catch (error) {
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
