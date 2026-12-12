import { readFileSync, renameSync } from 'node:fs';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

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

let tempCounter = 0;

/**
 * Write JSON atomically: a uniquely named temporary file in the same directory
 * is flushed, then renamed over the destination. Readers never observe a
 * partially written file and an interrupted write leaves the previous content.
 */
export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  tempCounter = (tempCounter + 1) % Number.MAX_SAFE_INTEGER;
  const temporary = `${path}.${process.pid}.${Date.now()}.${tempCounter}.tmp`;
  const data = `${JSON.stringify(value, null, 2)}\n`;
  const handle = await open(temporary, 'wx', 0o600);
  try {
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
  }
}
