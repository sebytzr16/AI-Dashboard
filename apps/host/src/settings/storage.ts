import { existsSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

/**
 * Resolve the private host data directory. Configuration is per-user only; the
 * caller may override the location for tests or portable installs.
 */
export function resolveDataDir(explicit?: string): string {
  if (explicit !== undefined && explicit.trim() !== '') return resolve(explicit);
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA;
    return appData !== undefined && appData !== ''
      ? join(appData, 'ai-dashboard')
      : join(homedir(), 'AppData', 'Roaming', 'ai-dashboard');
  }
  const xdg = process.env.XDG_CONFIG_HOME;
  return xdg !== undefined && xdg !== ''
    ? join(xdg, 'ai-dashboard')
    : join(homedir(), '.config', 'ai-dashboard');
}

/**
 * Move an unusable configuration document aside so a damaged file is preserved
 * for inspection instead of being overwritten on the next write. The timestamp
 * is filename-safe on every platform the host supports.
 */
export function backupUnreadableFile(path: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = `${path}.bad-${stamp}`;
  renameSync(path, backup);
  return backup;
}

/** Read and parse a JSON file. Returns undefined when the file does not exist. */
export function readJsonIfExists(path: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  return JSON.parse(text) as unknown;
}

/** Upper bound on a persisted host JSON document; recovery must not read more. */
export const MAX_PERSISTED_BYTES = 64 * 1024;

let tempCounter = 0;
/** Destinations with a write in flight in this process; recovery must not touch their temp. */
const activeWrites = new Set<string>();

function modificationTime(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function parses(path: string): boolean {
  try {
    if (statSync(path).size > MAX_PERSISTED_BYTES) return false;
    JSON.parse(readFileSync(path, 'utf8'));
    return true;
  } catch {
    return false;
  }
}

function removeQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Best effort cleanup only; startup must not fail on a stale temp file.
  }
}

/**
 * Recover from a write interrupted between the temp flush and the rename. A
 * complete temp that is newer than the committed document is the last write
 * that never landed, so it is promoted; older or partial temps are discarded so
 * a partial write can never replace a committed document.
 */
export function recoverAtomicWrite(path: string): void {
  // A write in this process still owns its temp until it renames it into place.
  if (activeWrites.has(path)) return;
  const directory = dirname(path);
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return;
  }
  // Only the exact temp pattern `writeJsonAtomic` generates belongs to this
  // destination; a bare prefix could capture a sibling document's temp.
  const escaped = basename(path).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const tempPattern = new RegExp(`^${escaped}\\.\\d+\\.\\d+\\.\\d+\\.tmp$`);
  const temps = names
    .filter((name) => tempPattern.test(name))
    .map((name) => join(directory, name))
    .sort((left, right) => modificationTime(right) - modificationTime(left));
  if (temps.length === 0) return;
  const committedAt = existsSync(path) ? modificationTime(path) : Number.NEGATIVE_INFINITY;
  const candidate = temps.find((temp) => modificationTime(temp) >= committedAt && parses(temp));
  if (candidate !== undefined) {
    try {
      renameSync(candidate, path);
    } catch {
      // The destination cannot be replaced right now; keep the temps for the next start.
      return;
    }
  }
  for (const temp of temps) if (temp !== candidate) removeQuietly(temp);
}

/**
 * Path of the temporary sibling that `writeJsonAtomic` flushes before renaming
 * over `path`. Exported so tests exercise the real writer/reader contract.
 */
export function atomicTempPath(path: string): string {
  tempCounter = (tempCounter + 1) % Number.MAX_SAFE_INTEGER;
  return `${path}.${process.pid}.${Date.now()}.${tempCounter}.tmp`;
}

/**
 * Write JSON atomically: a uniquely named temporary file in the same directory
 * is flushed, then renamed over the destination. Readers never observe a
 * partially written file and an interrupted write leaves the previous content.
 */
export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  activeWrites.add(path);
  const temporary = atomicTempPath(path);
  const data = `${JSON.stringify(value, null, 2)}\n`;
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
  } catch (error) {
    // Best effort cleanup only: the original error is rethrown unchanged.
    await unlink(temporary).catch(() => undefined);
    throw error;
  } finally {
    activeWrites.delete(path);
  }
}
