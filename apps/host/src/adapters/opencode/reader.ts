import { DatabaseSync } from 'node:sqlite';

export type OpenCodeSchema = 'v2' | 'legacy';

export interface OpenCodeSessionRow {
  id: string;
  projectId: string | null;
  parentId: string | null;
  directory: string | null;
  title: string | null;
  version: string | null;
  agent: string | null;
  /** Raw JSON string when the installed schema keeps the selected model on the session. */
  model: string | null;
  timeCreated: number;
  timeUpdated: number;
  timeBusy: number | null;
  timeIdle: number | null;
  timeSuspended: number | null;
  idleOutcome: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  cost: number | null;
}

export interface OpenCodeMessageRow {
  id: string;
  sessionId: string;
  /** `session_message.type` in schema v2; the legacy table stores the role in `data`. */
  type: string | null;
  timeCreated: number;
  timeUpdated: number;
  data: Record<string, unknown> | null;
}

export interface OpenCodePartRow {
  /** Stable row identity: `part.id` in legacy schemas, `message_id:ordinal` in schema v2. */
  id: string;
  messageId: string;
  sessionId: string;
  /** `session_part.type` when the table keeps the kind in a column; legacy rows keep it in `data`. */
  type: string | null;
  /** Tool call identity from `session_part.call_id`; legacy rows keep it inside `data`. */
  callId: string | null;
  /** Null when the source row carries no usable timestamp; never coerced to 0. */
  timeCreated: number | null;
  timeUpdated: number | null;
  data: Record<string, unknown> | null;
}

export interface OpenCodeProjectRow {
  id: string;
  worktree: string | null;
  name: string | null;
}

const MAX_JSON_CHARS = 1_000_000;
/** Total JSON characters parsed synchronously in one list call; rows past this budget keep null data. */
const MAX_JSON_CHARS_PER_CALL = 8_000_000;
const MAX_PROJECTS = 500;

interface JsonBudget { remaining: number }

function newJsonBudget(): JsonBudget {
  return { remaining: MAX_JSON_CHARS_PER_CALL };
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function integer(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'bigint') return Number(value);
  return null;
}

function parseData(value: unknown, budget?: JsonBudget): Record<string, unknown> | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_JSON_CHARS) return null;
  if (budget) {
    if (value.length > budget.remaining) return null;
    budget.remaining -= value.length;
  }
  try {
    return record(JSON.parse(value));
  } catch {
    return null;
  }
}

function toSessionRow(row: Record<string, unknown>): OpenCodeSessionRow {
  return {
    id: text(row.id) ?? '',
    projectId: text(row.projectId),
    parentId: text(row.parentId),
    directory: text(row.directory),
    title: text(row.title),
    version: text(row.version),
    agent: text(row.agent),
    model: text(row.model),
    timeCreated: integer(row.timeCreated) ?? 0,
    timeUpdated: integer(row.timeUpdated) ?? 0,
    timeBusy: integer(row.timeBusy),
    timeIdle: integer(row.timeIdle),
    timeSuspended: integer(row.timeSuspended),
    idleOutcome: text(row.idleOutcome),
    inputTokens: integer(row.inputTokens),
    outputTokens: integer(row.outputTokens),
    reasoningTokens: integer(row.reasoningTokens),
    cacheReadTokens: integer(row.cacheReadTokens),
    cacheWriteTokens: integer(row.cacheWriteTokens),
    cost: typeof row.cost === 'number' && Number.isFinite(row.cost) ? row.cost : null,
  };
}

function toMessageRow(row: Record<string, unknown>, budget?: JsonBudget): OpenCodeMessageRow {
  return {
    id: text(row.id) ?? '',
    sessionId: text(row.sessionId) ?? '',
    type: text(row.type),
    timeCreated: integer(row.timeCreated) ?? 0,
    timeUpdated: integer(row.timeUpdated) ?? 0,
    data: parseData(row.data, budget),
  };
}

function toPartRow(row: Record<string, unknown>, budget?: JsonBudget): OpenCodePartRow {
  return {
    id: text(row.id) ?? '',
    messageId: text(row.messageId) ?? '',
    sessionId: text(row.sessionId) ?? '',
    type: text(row.type),
    callId: text(row.callId),
    timeCreated: integer(row.timeCreated),
    timeUpdated: integer(row.timeUpdated),
    data: parseData(row.data, budget),
  };
}

/** Chronological key for merging timed and untimed part rows before slicing. */
function partSortKey(row: Record<string, unknown>): number {
  return integer(row.timeCreated) ?? integer(row.timeUpdated) ?? Number.POSITIVE_INFINITY;
}

function comparePartRows(left: Record<string, unknown>, right: Record<string, unknown>): number {
  const leftKey = partSortKey(left);
  const rightKey = partSortKey(right);
  if (leftKey !== rightKey) return leftKey - rightKey;
  return (text(left.id) ?? '').localeCompare(text(right.id) ?? '');
}

/** Splits the composite `message_id:ordinal` display id back into a numeric cursor tuple. */
function splitPartCursor(afterId: string): { messageId: string; ordinal: number } {
  const separator = afterId.lastIndexOf(':');
  if (separator < 0) return { messageId: '', ordinal: -1 };
  const ordinal = Number(afterId.slice(separator + 1));
  return Number.isSafeInteger(ordinal) && ordinal >= 0
    ? { messageId: afterId.slice(0, separator), ordinal }
    : { messageId: '', ordinal: -1 };
}

const SESSION_COLUMNS: Readonly<Record<string, string>> = {
  agent: 'agent',
  model: 'model',
  inputTokens: 'tokens_input',
  outputTokens: 'tokens_output',
  reasoningTokens: 'tokens_reasoning',
  cacheReadTokens: 'tokens_cache_read',
  cacheWriteTokens: 'tokens_cache_write',
  cost: 'cost',
  timeBusy: 'time_busy',
  timeIdle: 'time_idle',
  timeSuspended: 'time_suspended',
  idleOutcome: 'idle_outcome',
};

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  const columns = new Set<string>();
  for (const row of db.prepare(`PRAGMA table_info(${table})`).all() as Record<string, unknown>[]) {
    if (typeof row.name === 'string') columns.add(row.name);
  }
  return columns;
}

const V2_PART_REQUIRED = ['message_id', 'ordinal', 'session_id', 'data', 'time_created', 'time_updated'] as const;
const LEGACY_PART_REQUIRED = ['id', 'message_id', 'session_id', 'data', 'time_created', 'time_updated'] as const;

/**
 * Builds the part projection from the columns the installed schema actually has. Returns null
 * when the table cannot be read safely (missing cursor/identity columns) so callers expose no
 * part data instead of throwing `no such column` from the poll loop.
 */
function partSelect(schema: OpenCodeSchema, columns: Set<string> | null): string | null {
  if (!columns) return null;
  const required = schema === 'v2' ? V2_PART_REQUIRED : LEGACY_PART_REQUIRED;
  if (!required.every((column) => columns.has(column))) return null;
  const expressions = schema === 'v2'
    ? ["message_id || ':' || ordinal AS id", 'message_id AS messageId', 'session_id AS sessionId']
    : ['id', 'message_id AS messageId', 'session_id AS sessionId'];
  expressions.push(
    columns.has('type') ? 'type AS type' : 'NULL AS type',
    columns.has('call_id') ? 'call_id AS callId' : 'NULL AS callId',
    'time_created AS timeCreated',
    'COALESCE(time_updated, time_created) AS timeUpdated',
    'data',
  );
  return expressions.join(', ');
}

function sessionSelect(columns: Set<string>): string {
  const expressions = [
    'id', 'project_id AS projectId', 'parent_id AS parentId', 'directory', 'title', 'version',
    'time_created AS timeCreated', 'time_updated AS timeUpdated',
  ];
  for (const [alias, column] of Object.entries(SESSION_COLUMNS)) {
    expressions.push(columns.has(column) ? `${column} AS ${alias}` : `NULL AS ${alias}`);
  }
  return expressions.join(', ');
}

/**
 * Strictly read-only OpenCode SQLite reader. Only fixed SELECT statements defined here are
 * executed; callers can pass bound values but never SQL. The handle never leaves this module.
 */
export class OpenCodeReader {
  private closed = false;

  private constructor(
    private readonly db: DatabaseSync,
    readonly schema: OpenCodeSchema,
    readonly sourceVersion: string | null,
    private readonly sessionColumns: string,
    private readonly partSelectSql: string | null,
  ) {}

  static open(path: string): OpenCodeReader {
    // readOnly prevents accidental writes; WAL databases opened this way never create journals.
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const tables = new Set<string>();
      for (const row of db.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('session_v2', 'session_message', 'session_part', 'session', 'message', 'part')",
      ).all() as Record<string, unknown>[]) {
        const name = text(row.name);
        if (name) tables.add(name);
      }
      const schema: OpenCodeSchema | null =
        tables.has('session_v2') && tables.has('session_message') ? 'v2'
          : tables.has('session') && tables.has('message') ? 'legacy'
            : null;
      if (!schema) {
        db.close();
        throw new Error('OpenCode schema is not recognized');
      }
      const versionRow = (schema === 'v2'
        ? db.prepare('SELECT MAX(version) AS version FROM session_v2').get()
        : db.prepare('SELECT MAX(version) AS version FROM session').get()) as Record<string, unknown> | undefined;
      const columns = tableColumns(db, schema === 'v2' ? 'session_v2' : 'session');
      const partTable = schema === 'v2' ? 'session_part' : 'part';
      const partColumns = tables.has(partTable) ? tableColumns(db, partTable) : null;
      return new OpenCodeReader(
        db, schema, text(versionRow?.version), sessionSelect(columns), partSelect(schema, partColumns),
      );
    } catch (error) {
      try { db.close(); } catch { /* already closed or unopenable */ }
      throw error instanceof Error ? error : new Error('OpenCode database could not be read');
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  listSessions(updatedSinceMs: number, limit: number): OpenCodeSessionRow[] {
    this.assertOpen();
    const bounded = boundLimit(limit);
    const sql = this.schema === 'v2'
      ? `SELECT ${this.sessionColumns} FROM session_v2 WHERE time_updated >= ? ORDER BY time_updated ASC, id ASC LIMIT ?`
      : `SELECT ${this.sessionColumns} FROM session WHERE time_updated >= ? ORDER BY time_updated ASC, id ASC LIMIT ?`;
    return (this.db.prepare(sql).all(updatedSinceMs, bounded) as Record<string, unknown>[]).map(toSessionRow);
  }

  sessionById(id: string): OpenCodeSessionRow | null {
    this.assertOpen();
    const sql = this.schema === 'v2'
      ? `SELECT ${this.sessionColumns} FROM session_v2 WHERE id = ? LIMIT 1`
      : `SELECT ${this.sessionColumns} FROM session WHERE id = ? LIMIT 1`;
    const row = this.db.prepare(sql).get(id) as Record<string, unknown> | undefined;
    return row ? toSessionRow(row) : null;
  }

  listSessionUpdates(since: number, afterId: string, limit: number): OpenCodeSessionRow[] {
    this.assertOpen();
    const table = this.schema === 'v2' ? 'session_v2' : 'session';
    const sql = `SELECT ${this.sessionColumns} FROM ${table}
      WHERE (time_updated, id) > (?, ?) ORDER BY time_updated ASC, id ASC LIMIT ?`;
    return (this.db.prepare(sql).all(since, afterId, boundLimit(limit)) as Record<string, unknown>[]).map(toSessionRow);
  }

  listRecentSessionUpdates(since: number, limit: number): OpenCodeSessionRow[] {
    this.assertOpen();
    const table = this.schema === 'v2' ? 'session_v2' : 'session';
    const sql = `SELECT ${this.sessionColumns} FROM ${table}
      WHERE time_updated >= ? ORDER BY time_updated DESC, id DESC LIMIT ?`;
    return (this.db.prepare(sql).all(since, boundLimit(limit)) as Record<string, unknown>[]).map(toSessionRow);
  }

  listMessages(updatedSinceMs: number, limit: number, afterId = ''): OpenCodeMessageRow[] {
    this.assertOpen();
    const bounded = boundLimit(limit);
    const sql = this.schema === 'v2'
      ? `SELECT id, session_id AS sessionId, type, time_created AS timeCreated, time_updated AS timeUpdated, data
         FROM session_message WHERE (time_updated, id) > (?, ?) ORDER BY time_updated ASC, id ASC LIMIT ?`
      : `SELECT id, session_id AS sessionId, time_created AS timeCreated, time_updated AS timeUpdated, data
         FROM message WHERE (time_updated, id) > (?, ?) ORDER BY time_updated ASC, id ASC LIMIT ?`;
    const budget = newJsonBudget();
    return (this.db.prepare(sql).all(updatedSinceMs, afterId, bounded) as Record<string, unknown>[])
      .map((row) => toMessageRow(row, budget));
  }

  /** Legacy schemas keep parts in `part`; schema v2 keeps them in `session_part`. */
  listParts(updatedSinceMs: number, limit: number, afterId = ''): OpenCodePartRow[] {
    this.assertOpen();
    const select = this.partSelectSql;
    if (!select) return [];
    const bounded = boundLimit(limit);
    const table = this.schema === 'v2' ? 'session_part' : 'part';
    // Page on the indexed `time_updated` column (cursor + floor); coalesce only in the
    // projection. Rows without any timestamp are read separately so they still surface.
    const untimed = `SELECT ${select} FROM ${table}
      WHERE time_updated IS NULL AND (time_created IS NULL OR time_created >= ?)
      ORDER BY ${this.schema === 'v2' ? 'message_id, ordinal' : 'id'} ASC LIMIT ?`;
    let timed: Record<string, unknown>[];
    if (this.schema === 'v2') {
      const cursor = splitPartCursor(afterId);
      timed = this.db.prepare(`SELECT ${select} FROM ${table}
        WHERE (time_updated, message_id, ordinal) > (?, ?, ?)
        ORDER BY time_updated ASC, message_id ASC, ordinal ASC LIMIT ?`)
        .all(updatedSinceMs, cursor.messageId, cursor.ordinal, bounded) as Record<string, unknown>[];
    } else {
      timed = this.db.prepare(`SELECT ${select} FROM ${table}
        WHERE (time_updated, id) > (?, ?)
        ORDER BY time_updated ASC, id ASC LIMIT ?`)
        .all(updatedSinceMs, afterId, bounded) as Record<string, unknown>[];
    }
    const unknown = this.db.prepare(untimed).all(updatedSinceMs, bounded) as Record<string, unknown>[];
    // Take the timed rows as a contiguous prefix of the cursor (time_updated) order so
    // advancing past the returned rows never skips an unreturned one; the untimed rows
    // keep a reserved share. Sort the chosen page by time only for display.
    const unknownSorted = [...unknown].sort(comparePartRows);
    const reserve = bounded > 1 && unknownSorted.length > 0
      ? Math.min(unknownSorted.length, Math.max(1, Math.floor(bounded / 4)))
      : 0;
    const timedTaken = timed.slice(0, Math.max(0, bounded - reserve));
    const untimedSlots = reserve + Math.max(0, bounded - reserve - timedTaken.length);
    const selected = [...timedTaken, ...unknownSorted.slice(0, untimedSlots)]
      .sort(comparePartRows)
      .slice(0, bounded);
    const budget = newJsonBudget();
    return selected.map((row) => toPartRow(row, budget));
  }

  /** Bounded conversation read for one session; the caller enforces capture consent. */
  messagesForSession(sessionId: string, limit: number): OpenCodeMessageRow[] {
    this.assertOpen();
    const sql = this.schema === 'v2'
      ? `SELECT id, session_id AS sessionId, type, time_created AS timeCreated, time_updated AS timeUpdated, data
         FROM session_message WHERE session_id = ? ORDER BY time_created ASC, id ASC LIMIT ?`
      : `SELECT id, session_id AS sessionId, time_created AS timeCreated, time_updated AS timeUpdated, data
         FROM message WHERE session_id = ? ORDER BY time_created ASC, id ASC LIMIT ?`;
    const budget = newJsonBudget();
    return (this.db.prepare(sql).all(sessionId, boundLimit(limit)) as Record<string, unknown>[])
      .map((row) => toMessageRow(row, budget));
  }

  partsForSession(sessionId: string, limit: number): OpenCodePartRow[] {
    this.assertOpen();
    const select = this.partSelectSql;
    if (!select) return [];
    const table = this.schema === 'v2' ? 'session_part' : 'part';
    const order = this.schema === 'v2' ? 'time_created ASC, message_id ASC, ordinal ASC' : 'time_created ASC, id ASC';
    const sql = `SELECT ${select} FROM ${table} WHERE session_id = ? ORDER BY ${order} LIMIT ?`;
    const budget = newJsonBudget();
    return (this.db.prepare(sql).all(sessionId, boundLimit(limit)) as Record<string, unknown>[])
      .map((row) => toPartRow(row, budget));
  }

  listProjects(): OpenCodeProjectRow[] {
    this.assertOpen();
    try {
      const rows = this.db.prepare('SELECT id, worktree, name FROM project LIMIT ?').all(MAX_PROJECTS) as Record<string, unknown>[];
      return rows.map((row) => ({
        id: text(row.id) ?? '',
        worktree: text(row.worktree),
        name: text(row.name),
      }));
    } catch {
      // Some schema variants omit project metadata; session rows still stream without it.
      return [];
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('OpenCode database reader is closed');
  }
}

function boundLimit(limit: number): number {
  if (!Number.isFinite(limit)) return 100;
  return Math.min(500, Math.max(1, Math.trunc(limit)));
}
