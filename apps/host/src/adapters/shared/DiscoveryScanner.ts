import type { Dir, Dirent } from 'node:fs';
import { lstat, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import type { DiscoveryScanFile } from './DiscoveryIndex.js';
import { identityOf, isSameIdentity } from './incrementalJsonl.js';
import type { PathGuard } from './pathGuard.js';

export type DiscoveryFileKind = 'transcript' | 'compressed' | null;
const BATCH_SIZE = 32;
const STARTUP_BUDGET = 768;
const RECONCILE_BUDGET = 128;
const MAX_QUEUED_DIRECTORIES = 512;

export function isMissingPath(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

export async function statTranscript(path: string): Promise<DiscoveryScanFile | null> {
  const info = await lstat(path);
  return info.isFile() && !info.isSymbolicLink()
    ? { path, size: info.size, mtimeMs: info.mtimeMs, identity: identityOf(info) }
    : null;
}

/** A guarded directory enumeration that can resume across reconcile passes. */
export class DiscoveryDirectory {
  private handle: Dir | null = null;
  private stopped = false;
  private identity: ReturnType<typeof identityOf> | null = null;

  constructor(readonly path: string, private readonly guard: PathGuard) {}

  async read(limit: number, current: () => boolean): Promise<{ entries: Dirent[]; complete: boolean }> {
    const before = await this.guard.statPath(this.path);
    if (!current() || this.stopped || !before.isDirectory()) return { entries: [], complete: true };
    const identity = identityOf(before);
    if (this.identity && !isSameIdentity(this.identity, identity)) throw new Error('Directory changed during discovery');
    this.identity = identity;
    if (!this.handle) {
      const handle = await opendir(this.path, { bufferSize: BATCH_SIZE });
      if (!current() || this.stopped) {
        await handle.close();
        return { entries: [], complete: true };
      }
      this.handle = handle;
    }
    const handle = this.handle;
    const entries: Dirent[] = [];
    let complete = false;
    while (entries.length < limit && current() && !this.stopped) {
      const entry = await handle.read();
      if (!current() || this.stopped) break;
      if (!entry) {
        complete = true;
        break;
      }
      entries.push(entry);
    }
    if (!current() || this.stopped) return { entries: [], complete: true };
    const after = await this.guard.statPath(this.path);
    if (!current() || this.stopped || before.ino !== after.ino || before.dev !== after.dev
      || before.birthtimeMs !== after.birthtimeMs) throw new Error('Directory changed during discovery');
    return { entries, complete };
  }

  async close(): Promise<void> {
    this.stopped = true;
    const handle = this.handle;
    this.handle = null;
    await handle?.close().catch(() => undefined);
  }
}

export interface DiscoveryScan {
  files: DiscoveryScanFile[];
  compressed: string[];
  directories: string[];
  completed: Map<string, Set<string>>;
  pending: boolean;
}

interface ScanDirectory {
  cursor: DiscoveryDirectory;
  present: Set<string>;
}

/** Shares a fixed enumeration and stat budget across all selected directories. */
export class DiscoveryScanner {
  private queue: string[] = [];
  private nested: string[] = [];
  private nestedReady: string[] = [];
  private scanning: ScanDirectory | null = null;
  private pausedProject: ScanDirectory | null = null;

  constructor(private readonly guard: PathGuard) {}

  reset(): void {
    this.queue = [];
    this.nested = [];
    this.nestedReady = [];
    void this.scanning?.cursor.close();
    void this.pausedProject?.cursor.close();
    this.scanning = null;
    this.pausedProject = null;
  }

  async scan(
    directories: readonly string[],
    classify: (path: string) => DiscoveryFileKind,
    subdirectory: (path: string) => string | null,
    current: () => boolean,
    startup: boolean,
  ): Promise<DiscoveryScan> {
    const result: DiscoveryScan = { files: [], compressed: [], directories: [], completed: new Map(), pending: false };
    if (!current()) return result;
    if (!this.hasWork()) this.queue = directories.slice(0, MAX_QUEUED_DIRECTORIES);
    let budget = startup ? STARTUP_BUDGET : RECONCILE_BUDGET;
    while (budget > 0 && current()) {
      if (!this.scanning) {
        if (this.nestedReady.length === 0 && this.nested.length > 0) {
          const candidates = this.nested.splice(0, Math.min(budget, BATCH_SIZE));
          budget -= candidates.length;
          const stats = await Promise.allSettled(candidates.map((path) => lstat(path)));
          if (!current()) return result;
          for (const [index, stat] of stats.entries()) {
            if (stat.status === 'fulfilled' && stat.value.isDirectory() && !stat.value.isSymbolicLink()) {
              this.nestedReady.push(candidates[index]!);
            }
          }
          if (budget === 0) break;
        }
        const nested = this.nestedReady.shift();
        if (nested === undefined && this.nested.length > 0) continue;
        if (nested === undefined && this.pausedProject) {
          this.scanning = this.pausedProject;
          this.pausedProject = null;
        } else {
          const path = nested ?? this.queue.shift();
          if (path === undefined) break;
          this.scanning = { cursor: new DiscoveryDirectory(path, this.guard), present: new Set() };
          budget--;
          if (budget === 0) break;
        }
      }
      const scan = this.scanning;
      const dir = scan.cursor.path;
      let page;
      try {
        page = await scan.cursor.read(Math.min(budget, BATCH_SIZE * 4), current);
      } catch {
        await scan.cursor.close();
        if (!current()) return result;
        this.scanning = null;
        continue;
      }
      if (!current()) return result;
      if (!result.directories.includes(dir)) result.directories.push(dir);
      budget -= page.entries.length;
      for (let offset = 0; offset < page.entries.length; offset += BATCH_SIZE) {
        const paths: string[] = [];
        for (const entry of page.entries.slice(offset, offset + BATCH_SIZE)) {
          if (entry.isSymbolicLink()) continue;
          const path = join(dir, entry.name);
          if (entry.isDirectory()) {
            const nested = subdirectory(path);
            if (nested) this.nested.push(nested);
          }
          if (!entry.isFile() || !this.guard.isAllowed(path)) continue;
          const kind = classify(path);
          if (kind === 'compressed') result.compressed.push(path);
          if (kind !== 'transcript') continue;
          if (scan.present.size < 8192) scan.present.add(path);
          paths.push(path);
        }
        const stats = await Promise.allSettled(paths.map(statTranscript));
        if (!current()) return result;
        for (const stat of stats) {
          if (stat.status === 'fulfilled' && stat.value) result.files.push(stat.value);
        }
      }
      if (page.complete) {
        await scan.cursor.close();
        if (!current()) return result;
        this.scanning = null;
        if (scan.present.size < 8192) result.completed.set(dir, scan.present);
      } else if (this.nested.length > 0 && !this.pausedProject) {
        this.pausedProject = scan;
        this.scanning = null;
      }
    }
    result.pending = this.hasWork();
    return result;
  }

  private hasWork(): boolean {
    return this.queue.length > 0 || this.nested.length > 0 || this.nestedReady.length > 0
      || this.scanning !== null || this.pausedProject !== null;
  }
}
