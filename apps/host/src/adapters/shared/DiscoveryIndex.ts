import { lstatSync, realpathSync, watch, type FSWatcher } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { identityOf, isSameIdentity, type FileIdentity } from './incrementalJsonl.js';
import type { PathGuard } from './pathGuard.js';

/**
 * Shared discovery bookkeeping for passive filesystem adapters.
 *
 * The index keeps a bounded inventory keyed by path (size, mtime, last seen,
 * tier) so candidates can be ranked by modification time instead of file name.
 * Hot files are the ones recently written or reported as a live session; cold
 * files keep only a metadata checkpoint and no open handle. A watch debounce and
 * a bounded reconcile make new files visible without crawling the whole archive.
 */

export const DEFAULT_HOT_WINDOW_MS = 30 * 60 * 1000;
export const DEFAULT_MAX_HOT = 64;
export const DEFAULT_MAX_CHECKPOINTS = 5000;
export const DEFAULT_MAX_FILES = 5000;
export const DEFAULT_WATCH_DEBOUNCE_MS = 150;
export const DEFAULT_TAIL_BYTES = 128 * 1024;
export const DEFAULT_MAX_DIRTY = 4096;
export const DEFAULT_DIRTY_BATCH = 256;
export const MAX_WATCH_DIRS = 64;

export type DiscoveryTier = 'hot' | 'cold';

export type { FileIdentity } from './incrementalJsonl.js';

export interface DiscoveryCheckpoint {
  /** Byte offset within the file that has already been observed. */
  offset: number;
  size?: number;
  mtimeMs?: number;
  sessionId: string | null;
  model: string | null;
  status: string | null;
  cwd?: string | null;
  identity?: FileIdentity | null;
}

export interface DiscoveryEntry extends DiscoveryScanFile {
  lastSeenAt: number;
  tier: DiscoveryTier;
  reason: string;
}

export interface DiscoveryScanFile {
  path: string;
  size: number;
  mtimeMs: number;
  identity?: FileIdentity;
}

export interface DiscoveryObserved extends DiscoveryScanFile {
  isNew: boolean;
  changed: boolean;
}

export interface HotSelection {
  /** Paths that should be hot after the selection. */
  hot: string[];
  /** Hot paths that are not currently open. */
  admit: string[];
  /** Currently open paths that should be released. */
  evict: string[];
}

export interface HotSelectionContext {
  openPaths: Iterable<string>;
  /** True only when the source reported the session as still running. */
  isActive?: (path: string) => boolean;
  /** True only when the source reported a terminal lifecycle state. */
  isTerminal?: (path: string) => boolean;
  /** Paths that grew since the last scan and must be promoted even at capacity. */
  forceHot?: Iterable<string>;
  now?: number;
}

export interface DiscoveryDiagnostics {
  filesSeen: number;
  hot: number;
  cold: number;
  evicted: number;
  skipped: number;
  skippedReasons: Record<string, number>;
  newestIgnoredAgeMs: number | null;
}

export interface DiscoveryIndexOptions {
  hotWindowMs?: number;
  maxHot?: number;
  maxCheckpoints?: number;
  maxFiles?: number;
  maxDirty?: number;
  dirtyBatch?: number;
  debounceMs?: number;
  /** Highest ancestor the non-recursive fallback may watch (default: the root's parent). */
  watchBoundary?: string;
  now?: () => number;
  onDue?: () => void;
}

export class DiscoveryIndex {
  private readonly hotWindowMs: number;
  private readonly maxHot: number;
  private readonly maxCheckpoints: number;
  private readonly maxFiles: number;
  private readonly maxDirty: number;
  private readonly dirtyBatch: number;
  private readonly debounceMs: number;
  private readonly watchBoundary: string | undefined;
  private readonly now: () => number;
  private readonly onDue: (() => void) | undefined;
  private readonly entries = new Map<string, DiscoveryEntry>();
  private readonly activePaths = new Set<string>();
  private readonly checkpoints = new Map<string, DiscoveryCheckpoint>();
  // Last read cursor per path, retained even when the checkpoint map is full so a
  // later cold growth resumes where reading stopped instead of at the new EOF.
  private readonly lastReadOffsets = new Map<string, { offset: number; size?: number; identity?: FileIdentity | null }>();
  private readonly newcomers = new Set<string>();
  // Observation history survives inventory and checkpoint eviction for this connection.
  private readonly observedPaths = new Map<string, number | null>();
  private readonly absentPaths = new Map<string, DiscoveryScanFile>();
  private repairCursor: IterableIterator<string> | null = null;
  private watchRoot: string | null = null;
  private parentWatch: string | null = null;
  private readonly pendingPromotions = new Map<string, number>();
  private readonly dirty = new Set<string>();
  private readonly skippedReasons = new Map<string, number>();
  private readonly watchers = new Map<string, FSWatcher>();
  private evicted = 0;
  private skipped = 0;
  private hotCapacitySkipped = 0;
  private repairRequested = false;
  private recursive = false;
  private debounceTimer: NodeJS.Timeout | null = null;

  constructor(options: DiscoveryIndexOptions = {}) {
    this.hotWindowMs = Math.max(0, options.hotWindowMs ?? DEFAULT_HOT_WINDOW_MS);
    this.maxHot = Math.max(1, options.maxHot ?? DEFAULT_MAX_HOT);
    this.maxCheckpoints = Math.max(1, options.maxCheckpoints ?? DEFAULT_MAX_CHECKPOINTS);
    this.maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_MAX_FILES);
    this.maxDirty = Math.max(1, options.maxDirty ?? DEFAULT_MAX_DIRTY);
    this.dirtyBatch = Math.max(1, options.dirtyBatch ?? DEFAULT_DIRTY_BATCH);
    this.debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS);
    this.watchBoundary = options.watchBoundary;
    this.now = options.now ?? Date.now;
    this.onDue = options.onDue;
  }

  /** Watches a root recursively when possible, otherwise non-recursively. */
  startWatching(root: string): boolean {
    this.watchRoot = root;
    if (this.watchers.has(root)) return true;
    if (this.tryWatch(root, true) || this.tryWatch(root, false)) {
      if (this.parentWatch) this.dropWatcher(this.parentWatch);
      this.parentWatch = null;
      return true;
    }
    const boundary = this.watchBoundary ?? dirname(root);
    let ancestor = dirname(root);
    while (ancestor !== dirname(ancestor) && isWithin(boundary, ancestor)) {
      if (ancestor === this.parentWatch) break;
      if (this.tryWatch(ancestor, false, root)) {
        if (this.parentWatch) this.dropWatcher(this.parentWatch);
        this.parentWatch = ancestor;
        break;
      }
      ancestor = dirname(ancestor);
    }
    return false;
  }

  private tryWatch(directory: string, recursive: boolean, pendingRoot?: string): boolean {
    try {
      const info = lstatSync(directory);
      const actual = realpathSync(directory);
      if (!info.isDirectory() || info.isSymbolicLink()
        || (process.platform === 'win32' ? actual.toLowerCase() !== directory.toLowerCase() : actual !== directory)) return false;
      const watcher = watch(directory, { recursive }, (_event, filename) => {
        if (this.watchers.get(directory) !== watcher) return;
        const relative = filename === null || filename === undefined ? '' : String(filename);
        if (pendingRoot) {
          const target = pendingRoot.slice(directory.length + 1).split(/[\\/]/)[0];
          if (relative && relative.toLowerCase() !== target?.toLowerCase()) return;
          this.repairRequested = true;
          this.scheduleDue();
          return;
        }
        if (!relative) this.repairRequested = true;
        this.markDirty(relative.length === 0 ? directory : join(directory, relative));
      });
      watcher.on('error', () => {
        if (this.watchers.get(directory) === watcher) this.handleWatchFailure(directory);
      });
      watcher.unref();
      this.watchers.set(directory, watcher);
      if (directory === this.watchRoot) this.recursive = recursive;
      return true;
    } catch {
      this.watchers.delete(directory);
      return false;
    }
  }

  /** Rotates non-recursive watchers to the directories in the latest scan. */
  watchDirectories(directories: Iterable<string>): void {
    if (this.recursive) return;
    const desired = new Set<string>();
    if (this.watchRoot) desired.add(this.watchRoot);
    if (this.parentWatch) desired.add(this.parentWatch);
    for (const directory of directories) {
      if (desired.size >= MAX_WATCH_DIRS) break;
      desired.add(directory);
    }
    for (const directory of this.watchers.keys()) {
      if (!desired.has(directory)) this.dropWatcher(directory);
    }
    for (const directory of desired) {
      if (!this.watchers.has(directory) && directory !== this.watchRoot) this.tryWatch(directory, false);
    }
  }

  private dropWatcher(directory: string): void {
    const watcher = this.watchers.get(directory);
    this.watchers.delete(directory);
    watcher?.close();
  }

  private handleWatchFailure(directory: string): void {
    this.dropWatcher(directory);
    if (directory === this.watchRoot) this.recursive = false;
    if (directory === this.parentWatch) this.parentWatch = null;
    this.repairRequested = true;
    this.scheduleDue();
  }

  requestWake(): void {
    this.scheduleDue();
  }

  private scheduleDue(): void {
    if (this.debounceTimer !== null) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.onDue?.();
    }, this.debounceMs);
    this.debounceTimer.unref();
  }

  isWatching(): boolean {
    return this.watchers.size > (this.parentWatch ? 1 : 0);
  }

  stopWatching(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    for (const watcher of this.watchers.values()) {
      try {
        watcher.close();
      } catch {
        // Already closed.
      }
    }
    this.watchers.clear();
    this.recursive = false;
    this.watchRoot = null;
    this.parentWatch = null;
  }

  markDirty(path: string): void {
    if (this.dirty.size >= this.maxDirty) {
      this.repairRequested = true;
      this.scheduleDue();
      return;
    }
    this.dirty.add(path);
    this.scheduleDue();
  }

  /** Returns at most `limit` dirty paths, leaving the rest queued for later passes. */
  takeDirty(limit = this.dirtyBatch): string[] {
    const paths: string[] = [];
    for (const path of this.dirty) {
      if (paths.length >= limit) break;
      this.dirty.delete(path);
      paths.push(path);
    }
    if (this.dirty.size > 0) this.scheduleDue();
    return paths;
  }

  /** True when a watcher overflow or failure requires an immediate bounded scan. */
  consumeRepairRequest(): boolean {
    const requested = this.repairRequested;
    this.repairRequested = false;
    return requested;
  }

  noteSkipped(reason: string): void {
    this.skipped++;
    this.skippedReasons.set(reason, (this.skippedReasons.get(reason) ?? 0) + 1);
  }

  observe(files: readonly DiscoveryScanFile[], startup = false): DiscoveryObserved[] {
    const observed: DiscoveryObserved[] = [];
    const now = this.now();
    for (const file of files) {
      const before = this.entries.get(file.path);
      const previous = before ?? this.absentPaths.get(file.path) ?? this.checkpoints.get(file.path);
      const isNew = previous === undefined && !this.observedPaths.has(file.path)
        && !this.lastReadOffsets.has(file.path);
      this.absentPaths.delete(file.path);
      this.rememberObserved(file.path, null);
      if (isNew && !startup) this.newcomers.add(file.path);
      const replaced = !!(previous?.identity && file.identity && !isSameIdentity(previous.identity, file.identity));
      const shrank = previous?.size !== undefined && file.size < previous.size;
      const changed = previous !== undefined
        && (previous.size !== file.size || previous.mtimeMs !== file.mtimeMs || replaced);
      if (replaced || shrank) this.clearPromotion(file.path);
      this.entries.set(file.path, {
        ...file,
        lastSeenAt: now,
        tier: before?.tier ?? 'cold',
        reason: before?.reason ?? 'scanned',
      });
      observed.push({ ...file, isNew, changed });
    }
    return observed;
  }

  observeOne(file: DiscoveryScanFile): DiscoveryObserved {
    const [observed] = this.observe([file]);
    return observed ?? { ...file, isNew: false, changed: false };
  }

  isActive(path: string): boolean {
    return this.activePaths.has(path);
  }

  has(path: string): boolean {
    return this.entries.has(path);
  }

  entry(path: string): DiscoveryEntry | undefined {
    return this.entries.get(path);
  }

  forget(path: string): void {
    this.entries.delete(path);
    this.checkpoints.delete(path);
    this.absentPaths.delete(path);
    this.lastReadOffsets.delete(path);
    if (this.observedPaths.has(path)) this.observedPaths.set(path, null);
    this.activePaths.delete(path);
    this.newcomers.delete(path);
    this.pendingPromotions.delete(path);
  }

  invalidateCheckpoint(path: string): void {
    this.checkpoints.delete(path);
    this.lastReadOffsets.delete(path);
    this.activePaths.delete(path);
  }

  absentFrom(directory: string, present: ReadonlySet<string>): string[] {
    const missing: string[] = [];
    for (const path of this.entries.keys()) {
      if (dirname(path) === directory && !present.has(path)) {
        missing.push(path);
      }
    }
    return missing;
  }

  /** Finishes one round-robin slice of retained paths, including older cold files. */
  repairPaths(limit = 128): string[] {
    this.repairCursor ??= new Set([
      ...this.entries.keys(), ...this.checkpoints.keys(),
      ...this.absentPaths.keys(), ...this.lastReadOffsets.keys(),
    ]).values();
    const paths: string[] = [];
    while (paths.length < limit) {
      const next = this.repairCursor.next();
      if (next.done) {
        this.repairCursor = null;
        break;
      }
      if (this.entries.has(next.value) || this.checkpoints.has(next.value)
        || this.absentPaths.has(next.value) || this.lastReadOffsets.has(next.value)) paths.push(next.value);
    }
    return paths;
  }

  /** Entries ranked by modification time, newest first. Never by name. */
  rank(): DiscoveryEntry[] {
    return [...this.entries.values()].sort((left, right) => right.mtimeMs - left.mtimeMs);
  }

  /** Retains a promotion request until the saved offset catches up with the growth. */
  requestPromotion(path: string, size: number): void {
    if (!this.pendingPromotions.has(path) && this.pendingPromotions.size >= this.maxFiles) {
      const oldest = this.pendingPromotions.keys().next().value;
      if (oldest !== undefined) this.pendingPromotions.delete(oldest);
    }
    const previous = this.pendingPromotions.get(path);
    if (previous === undefined || size > previous) this.pendingPromotions.set(path, size);
  }

  settlePromotion(path: string, offset: number): void {
    const target = this.pendingPromotions.get(path);
    if (target !== undefined && offset >= target) this.pendingPromotions.delete(path);
  }

  clearPromotion(path: string): void {
    this.pendingPromotions.delete(path);
  }

  /** Ranks live, new and changed paths together by mtime, ahead of terminal sessions. */
  selectHot(context: HotSelectionContext): HotSelection {
    const now = context.now ?? this.now();
    const open = new Set(context.openPaths);
    const force = new Set<string>(context.forceHot ?? []);
    for (const path of this.pendingPromotions.keys()) force.add(path);
    const isActive = context.isActive ?? ((path: string) => this.activePaths.has(path));
    const isTerminal = context.isTerminal ?? (() => false);

    const eligible: DiscoveryEntry[] = [];
    for (const entry of this.entries.values()) {
      if (force.has(entry.path) || now - entry.mtimeMs <= this.hotWindowMs || isActive(entry.path)) {
        eligible.push(entry);
      }
    }

    const priority = (entry: DiscoveryEntry): number => {
      if (force.has(entry.path) || isActive(entry.path) || (!open.has(entry.path) && this.newcomers.has(entry.path))) return 1;
      if (!isTerminal(entry.path)) return 2;
      return 3;
    };

    eligible.sort((left, right) => {
      const leftPriority = priority(left);
      const rightPriority = priority(right);
      if (leftPriority !== rightPriority) return leftPriority - rightPriority;
      if (right.mtimeMs !== left.mtimeMs) return right.mtimeMs - left.mtimeMs;
      return Number(open.has(right.path)) - Number(open.has(left.path));
    });

    const hot = eligible.slice(0, this.maxHot).map((entry) => entry.path);
    const hotSet = new Set(hot);
    this.hotCapacitySkipped = Math.max(0, eligible.length - hot.length);
    return {
      hot,
      admit: hot.filter((path) => !open.has(path)),
      evict: [...open].filter((path) => !hotSet.has(path)),
    };
  }

  applyHot(hotPaths: Iterable<string>): void {
    const hot = new Set(hotPaths);
    for (const path of hot) this.newcomers.delete(path);
    for (const entry of this.entries.values()) {
      const shouldBeHot = hot.has(entry.path);
      if (shouldBeHot && entry.tier !== 'hot') {
        entry.tier = 'hot';
        entry.reason = 'hot';
      } else if (!shouldBeHot && entry.tier === 'hot') {
        entry.tier = 'cold';
        entry.reason = 'evicted';
        this.evicted++;
      }
    }
    this.trim();
  }

  saveCheckpoint(path: string, checkpoint: DiscoveryCheckpoint): void {
    if (checkpoint.status === 'active' || checkpoint.status === 'awaiting_tool' || checkpoint.status === 'awaiting_other_agent') {
      this.activePaths.add(path);
    } else {
      this.activePaths.delete(path);
    }
    this.checkpoints.delete(path);
    this.checkpoints.set(path, { ...checkpoint });
    while (this.checkpoints.size > this.maxCheckpoints) {
      const oldest = this.checkpoints.keys().next().value;
      if (oldest === undefined) break;
      const evicted = this.checkpoints.get(oldest);
      this.checkpoints.delete(oldest);
      if (evicted) this.rememberLastOffset(oldest, evicted);
    }
    this.lastReadOffsets.delete(path);
  }

  checkpoint(path: string): DiscoveryCheckpoint | undefined {
    const saved = this.checkpoints.get(path);
    if (saved) return saved;
    const resumed = this.lastReadOffsets.get(path);
    if (!resumed) return undefined;
    return {
      offset: resumed.offset,
      ...(resumed.size !== undefined ? { size: resumed.size } : {}),
      sessionId: null,
      model: null,
      status: null,
      identity: resumed.identity ?? null,
    };
  }

  /** Keeps the observation history bounded so a long connection over a large archive cannot grow it. */
  private rememberObserved(path: string, mtimeMs: number | null): void {
    this.observedPaths.delete(path);
    this.observedPaths.set(path, mtimeMs);
    while (this.observedPaths.size > this.maxCheckpoints) {
      const oldest = this.observedPaths.keys().next().value;
      if (oldest === undefined) break;
      this.observedPaths.delete(oldest);
    }
  }

  private rememberLastOffset(path: string, checkpoint: DiscoveryCheckpoint): void {
    this.lastReadOffsets.delete(path);
    this.lastReadOffsets.set(path, {
      offset: checkpoint.offset,
      ...(checkpoint.size !== undefined ? { size: checkpoint.size } : {}),
      identity: checkpoint.identity ?? null,
    });
    while (this.lastReadOffsets.size > this.maxCheckpoints) {
      const oldest = this.lastReadOffsets.keys().next().value;
      if (oldest === undefined) break;
      this.lastReadOffsets.delete(oldest);
    }
  }

  diagnostics(now = this.now()): DiscoveryDiagnostics {
    let hot = 0;
    let cold = 0;
    let inventorySkipped = 0;
    let newestColdMtime: number | null = null;
    for (const ignored of this.observedPaths.values()) {
      if (ignored === null) continue;
      inventorySkipped++;
      if (newestColdMtime === null || ignored > newestColdMtime) newestColdMtime = ignored;
    }
    for (const entry of this.entries.values()) {
      if (entry.tier === 'hot') {
        hot++;
      } else {
        cold++;
        if (newestColdMtime === null || entry.mtimeMs > newestColdMtime) newestColdMtime = entry.mtimeMs;
      }
    }
    const skippedReasons = Object.fromEntries(this.skippedReasons);
    if (inventorySkipped > 0) skippedReasons['inventory-cap'] = inventorySkipped;
    if (this.hotCapacitySkipped > 0) skippedReasons['hot-capacity'] = this.hotCapacitySkipped;
    return {
      filesSeen: this.observedPaths.size,
      hot,
      cold,
      evicted: this.evicted,
      skipped: this.skipped + this.hotCapacitySkipped + inventorySkipped,
      skippedReasons,
      newestIgnoredAgeMs: newestColdMtime === null ? null : Math.max(0, now - newestColdMtime),
    };
  }

  isEmpty(): boolean {
    return this.entries.size === 0;
  }

  close(): void {
    this.stopWatching();
  }

  clear(): void {
    this.stopWatching();
    this.entries.clear();
    this.checkpoints.clear();
    this.lastReadOffsets.clear();
    this.activePaths.clear();
    this.pendingPromotions.clear();
    this.observedPaths.clear();
    this.absentPaths.clear();
    this.repairCursor = null;
    this.newcomers.clear();
    this.dirty.clear();
    this.skippedReasons.clear();
    this.evicted = 0;
    this.skipped = 0;
    this.hotCapacitySkipped = 0;
    this.repairRequested = false;
  }

  private trim(): void {
    if (this.entries.size <= this.maxFiles) return;
    const oldest = [...this.entries.values()].filter((entry) => entry.tier !== 'hot'
      && !this.activePaths.has(entry.path)).sort((left, right) => left.mtimeMs - right.mtimeMs);
    const remove = Math.min(oldest.length, this.entries.size - this.maxFiles);
    for (let index = 0; index < remove; index++) {
      const entry = oldest[index];
      if (!entry) continue;
      this.rememberObserved(entry.path, entry.mtimeMs);
      // Retain a bounded known-path record so repairPaths keeps statting it and a
      // later growth can still be promoted, even without a checkpoint.
      if (!this.checkpoints.has(entry.path) && this.absentPaths.size < this.maxCheckpoints) {
        this.absentPaths.set(entry.path, entry);
      }
      this.entries.delete(entry.path);
      this.newcomers.delete(entry.path);
    }
  }
}

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function parseWindow(buffer: Buffer, skipFirst: boolean): unknown[] {
  const end = buffer.lastIndexOf(0x0a);
  if (end === -1) return [];
  const start = skipFirst ? buffer.indexOf(0x0a) + 1 : 0;
  const records: unknown[] = [];
  for (const line of buffer.subarray(start, end + 1).toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line) as unknown);
    } catch {
      // Ignore malformed source records during metadata recovery.
    }
  }
  return records;
}

export interface DiscoverySnapshot {
  offset: number;
  tail: unknown[];
  head: unknown[];
}

/** Reads metadata windows and locates their follow cursor on the same file handle. */
export async function readDiscoverySnapshot(
  guard: PathGuard,
  file: DiscoveryScanFile,
  isCurrent: () => boolean,
  { tailBytes = DEFAULT_TAIL_BYTES, headBytes = 0 } = {},
): Promise<DiscoverySnapshot | null> {
  const handle = await guard.openReadOnly(file.path);
  try {
    if (!isCurrent()) return null;
    const info = await handle.stat();
    if (!isCurrent() || info.size < file.size
      || (file.identity && !isSameIdentity(file.identity, identityOf(info)))) return null;

    const buffer = Buffer.allocUnsafe(Math.min(tailBytes, file.size));
    let end = file.size;
    let offset = 0;
    let tail: unknown[] = [];
    while (end > 0) {
      const start = Math.max(0, end - buffer.length);
      const { bytesRead } = await handle.read(buffer, 0, end - start, start);
      if (!isCurrent() || bytesRead !== end - start) return null;
      const window = buffer.subarray(0, bytesRead);
      const newline = window.lastIndexOf(0x0a);
      if (newline !== -1) {
        offset = start + newline + 1;
        tail = parseWindow(window, start > 0);
        break;
      }
      end = start;
    }

    let head: unknown[] = [];
    if (offset > 0 && file.size > tailBytes && headBytes > 0) {
      const buffer = Buffer.allocUnsafe(Math.min(offset, headBytes));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (!isCurrent() || bytesRead !== buffer.length) return null;
      head = parseWindow(buffer, false);
    }
    const after = await handle.stat();
    if (!isCurrent() || after.size < file.size) return null;
    return { offset, head, tail };
  } finally {
    await handle.close();
  }
}
