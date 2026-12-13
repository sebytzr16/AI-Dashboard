import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Id } from '@aidash/contracts';
import { parseClaudeLine } from '../adapters/claude-code/parse.js';
import { parseClineTaskMetadata, TASK_METADATA_FILE } from '../adapters/cline/parse.js';
import { parseCodexLine } from '../adapters/codex/parse.js';
import { parseCopilotLine } from '../adapters/copilot/parse.js';
import { OpenCodeReader } from '../adapters/opencode/reader.js';

/**
 * Reads the installed tool version from files the passive adapters already read.
 * No process is started and no file outside the adapter roots is touched; a
 * source that does not report a version stays unknown (null), never guessed.
 */

/** Only a bounded head of a log is needed: session metadata is written first. */
const MAX_HEAD_BYTES = 64 * 1024;
const MAX_LINES = 200;
const MAX_DIRECTORIES = 64;
const MAX_FILES = 64;
/** Hard bound on directory entries stat'ed per listing, so a huge tool dir cannot cause unbounded I/O. */
const MAX_STATS_PER_LISTING = 256;
const MAX_VERSION = 64;

/** A version is bounded printable text; anything else stays unknown rather than truncated or copied. */
function versionOrNull(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_VERSION) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

export interface ObservedVersionSource {
  integrationId: Id;
  path: string;
  kind: 'directory' | 'database';
}

export type ObservedVersionReader = (
  source: ObservedVersionSource,
  signal?: AbortSignal,
) => Promise<string | null>;

interface RankedEntry {
  name: string;
  modifiedAt: number;
}

async function readHead(filePath: string): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filePath, 'r');
    const buffer = Buffer.alloc(MAX_HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, MAX_HEAD_BYTES, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    if (handle !== null) {
      try { await handle.close(); } catch { /* read-only handle already gone */ }
    }
  }
}

/** Newest first by modification time, so a cap never drops the newest session. */
async function listRanked(
  directory: string,
  kind: 'directory' | 'file',
  signal?: AbortSignal,
): Promise<RankedEntry[]> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  const ranked: RankedEntry[] = [];
  let inspected = 0;
  for (const entry of entries) {
    if (signal?.aborted || inspected >= MAX_STATS_PER_LISTING) break;
    inspected += 1;
    const matches = kind === 'directory' ? entry.isDirectory() : entry.isFile();
    if (!matches || entry.isSymbolicLink()) continue;
    try {
      const stats = await stat(join(directory, entry.name));
      ranked.push({ name: entry.name, modifiedAt: stats.mtimeMs });
    } catch {
      // A file that disappeared between listing and stat is simply not a candidate.
    }
  }
  ranked.sort((left, right) => right.modifiedAt - left.modifiedAt);
  return ranked;
}

/** Newest first by the candidate file's own modification time; missing files are dropped. */
async function rankNewestFirst(
  filePaths: readonly string[],
  signal?: AbortSignal,
): Promise<Array<{ path: string; modifiedAt: number }>> {
  const ranked: Array<{ path: string; modifiedAt: number }> = [];
  for (const filePath of filePaths) {
    if (signal?.aborted) break;
    try {
      const stats = await stat(filePath);
      ranked.push({ path: filePath, modifiedAt: stats.mtimeMs });
    } catch {
      // A file that disappeared between listing and stat is simply not a candidate.
    }
  }
  ranked.sort((left, right) => right.modifiedAt - left.modifiedAt);
  return ranked;
}

async function versionFromJsonl(
  filePath: string,
  extract: (value: unknown) => string | null,
  signal?: AbortSignal,
): Promise<string | null> {
  const head = await readHead(filePath);
  if (head === null) return null;
  const lines = head.split('\n');
  const limit = Math.min(lines.length, MAX_LINES);
  for (let index = 0; index < limit; index += 1) {
    if (signal?.aborted) return null;
    const line = (lines[index] ?? '').trim();
    if (line.length === 0) continue;
    let value: unknown;
    try {
      value = JSON.parse(line) as unknown;
    } catch {
      continue;
    }
    const version = versionOrNull(extract(value));
    if (version !== null) return version;
  }
  return null;
}

async function claudeVersion(root: string, signal?: AbortSignal): Promise<string | null> {
  const projects = (await listRanked(root, 'directory', signal)).slice(0, MAX_DIRECTORIES);
  const candidates: Array<{ path: string; modifiedAt: number }> = [];
  for (const project of projects) {
    if (signal?.aborted) return null;
    const projectDir = join(root, project.name);
    const files = await listRanked(projectDir, 'file', signal);
    for (const file of files) {
      if (!file.name.toLowerCase().endsWith('.jsonl')) continue;
      candidates.push({ path: join(projectDir, file.name), modifiedAt: file.modifiedAt });
      if (candidates.length >= MAX_FILES) break;
    }
    if (candidates.length >= MAX_FILES) break;
  }
  candidates.sort((left, right) => right.modifiedAt - left.modifiedAt);
  for (const candidate of candidates.slice(0, MAX_FILES)) {
    const version = await versionFromJsonl(
      candidate.path,
      (value) => parseClaudeLine(value)?.version ?? null,
      signal,
    );
    if (version !== null) return version;
  }
  return null;
}

async function codexVersion(root: string, signal?: AbortSignal): Promise<string | null> {
  let scanned = 0;
  const years = (await listRanked(root, 'directory', signal))
    .filter((entry) => /^\d{4}$/.test(entry.name))
    .slice(0, 4);
  for (const year of years) {
    if (signal?.aborted) return null;
    const months = (await listRanked(join(root, year.name), 'directory', signal))
      .filter((entry) => /^\d{2}$/.test(entry.name));
    for (const month of months) {
      if (signal?.aborted) return null;
      const days = (await listRanked(join(root, year.name, month.name), 'directory', signal))
        .filter((entry) => /^\d{2}$/.test(entry.name));
      for (const day of days) {
        if (scanned >= MAX_DIRECTORIES) return null;
        scanned += 1;
        const dayDir = join(root, year.name, month.name, day.name);
        const rollouts = (await listRanked(dayDir, 'file', signal))
          .filter((entry) => entry.name.toLowerCase().startsWith('rollout-')
            && entry.name.toLowerCase().endsWith('.jsonl'));
        for (const rollout of rollouts) {
          if (signal?.aborted) return null;
          const version = await versionFromJsonl(
            join(dayDir, rollout.name),
            (value) => parseCodexLine(value)?.cliVersion ?? null,
            signal,
          );
          if (version !== null) return version;
        }
      }
    }
  }
  return null;
}

async function copilotVersion(root: string, signal?: AbortSignal): Promise<string | null> {
  const sessions = (await listRanked(root, 'directory', signal)).slice(0, MAX_DIRECTORIES);
  const candidates = await rankNewestFirst(
    sessions.map((session) => join(root, session.name, 'events.jsonl')),
    signal,
  );
  for (const candidate of candidates) {
    if (signal?.aborted) return null;
    const version = await versionFromJsonl(
      candidate.path,
      (value) => parseCopilotLine(value)?.copilotVersion ?? null,
      signal,
    );
    if (version !== null) return version;
  }
  return null;
}

async function clineVersion(root: string, signal?: AbortSignal): Promise<string | null> {
  const tasks = (await listRanked(root, 'directory', signal)).slice(0, MAX_DIRECTORIES);
  const candidates = await rankNewestFirst(
    tasks.map((task) => join(root, task.name, TASK_METADATA_FILE)),
    signal,
  );
  for (const candidate of candidates) {
    if (signal?.aborted) return null;
    const head = await readHead(candidate.path);
    if (head === null) continue;
    let value: unknown;
    try {
      value = JSON.parse(head) as unknown;
    } catch {
      continue;
    }
    const version = versionOrNull(parseClineTaskMetadata(value).version);
    if (version !== null) return version;
  }
  return null;
}

/**
 * The OpenCode version only exists inside its SQLite database, and the reader is a
 * synchronous `node:sqlite` handle, so this one read cannot be awaited off the event
 * loop. Staying synchronous here is bounded rather than a stall. A scan runs at most
 * once per five seconds (DiscoveryService caches each version for five seconds and the
 * integrations route caches detection for the same window), and only while a settings
 * or doctor view is open. The read itself is one readOnly open of a WAL database plus
 * metadata queries: a read-only connection takes no write lock and never waits on one,
 * so a busy database fails fast into the `null` below instead of blocking. An async
 * open belongs in the adapter reader; a worker spawned from here would need a second
 * loadable copy of that module, and this module is run both from TypeScript sources
 * (tsx in dev) and from compiled JavaScript (production), which no string-eval worker
 * resolves reliably.
 */
function opencodeVersion(path: string, signal?: AbortSignal): string | null {
  if (signal?.aborted) return null;
  let reader: OpenCodeReader | null = null;
  try {
    reader = OpenCodeReader.open(path);
    return versionOrNull(reader.sourceVersion);
  } catch {
    return null;
  } finally {
    reader?.close();
  }
}

export const defaultObservedVersionReader: ObservedVersionReader = async (source, signal) => {
  try {
    switch (source.integrationId) {
      case 'opencode':
        return source.kind === 'database' ? opencodeVersion(source.path, signal) : null;
      case 'claude':
        return await claudeVersion(source.path, signal);
      case 'codex':
        return await codexVersion(source.path, signal);
      case 'copilot':
        return await copilotVersion(source.path, signal);
      case 'cline':
      case 'roo':
      case 'kilo':
        return await clineVersion(source.path, signal);
      default:
        return null;
    }
  } catch {
    return null;
  }
};
