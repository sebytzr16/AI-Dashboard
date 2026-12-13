import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SCHEMA_VERSION } from '@aidash/contracts';
import type { AdapterEvent, GitPayload, Project, Timestamp } from '@aidash/contracts';
import { worktreeIdFor } from './worktreeId.js';

export interface GitWatcherOptions {
  /** Minimum gap between status observations for one worktree. */
  minIntervalMs?: number;
  tickMs?: number;
  maxConcurrent?: number;
  timeoutMs?: number;
  maxWorktreesPerRepo?: number;
}

export interface GitWatcherStats {
  statusRuns: number;
  worktreeListRuns: number;
  diffRuns: number;
  failures: number;
  perRepo: Readonly<Record<string, { observations: number; lastObservedAt: Timestamp | null }>>;
}

interface RepoTarget {
  directory: string;
  projectId: string;
  lastRunAt: number;
  lastFingerprint: string | null;
  running: boolean;
  worktreesListed: boolean;
  observations: number;
  lastObservedAt: Timestamp | null;
}

interface GitStatusSummary {
  branch: string | null;
  dirty: boolean;
  changedFiles: number;
  insertions: number;
  deletions: number;
}

const DEFAULT_MIN_INTERVAL_MS = 5_000;
const DEFAULT_TICK_MS = 1_000;
const DEFAULT_TIMEOUT_MS = 3_000;
const DEFAULT_MAX_CONCURRENT = 2;
const DEFAULT_MAX_WORKTREES = 16;
const MAX_BUFFER = 1_048_576;
/** Global Git options that keep a repository from running hooks, helpers or an external diff. */
const GIT_HARDENING = ['-c', 'core.fsmonitor=false', '-c', 'diff.external=', '-c', 'credential.helper='] as const;
/**
 * Empty config source: a cloned `.gitattributes` must not invoke a filter or helper that the
 * user configured globally. The repository's own local config is the only one still trusted.
 */
const ISOLATED_GIT_CONFIG = process.platform === 'win32' ? 'NUL' : '/dev/null';

function runGit(args: readonly string[], timeoutMs: number): Promise<string> {
  return new Promise((resolveOutput, reject) => {
    execFile(
      'git',
      [...args],
      {
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: MAX_BUFFER,
        windowsHide: true,
        shell: false,
        env: {
          ...process.env,
          GIT_OPTIONAL_LOCKS: '0',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: ISOLATED_GIT_CONFIG,
        },
      },
      (error, stdout) => {
        if (error) reject(error);
        else resolveOutput(stdout);
      },
    );
  });
}

function parseStatus(output: string): GitStatusSummary {
  let branch: string | null = null;
  let dirty = false;
  let changedFiles = 0;
  for (const line of output.split('\n')) {
    if (line.startsWith('# branch.head ')) {
      const head = line.slice('# branch.head '.length).trim();
      branch = head === '(detached)' || head === '' ? null : head;
      continue;
    }
    if (line.startsWith('# ') || line.length === 0 || line.startsWith('!')) continue;
    if (line.startsWith('1 ') || line.startsWith('2 ') || line.startsWith('u ') || line.startsWith('? ')) {
      dirty = true;
      changedFiles += 1;
    }
  }
  return { branch, dirty, changedFiles, insertions: 0, deletions: 0 };
}

function addNumstat(summary: GitStatusSummary, output: string): void {
  for (const line of output.split('\n')) {
    if (!line) continue;
    const [added, deleted] = line.split('\t');
    const insertions = Number.parseInt(added ?? '', 10);
    const deletions = Number.parseInt(deleted ?? '', 10);
    if (Number.isFinite(insertions) && insertions > 0) summary.insertions += insertions;
    if (Number.isFinite(deletions) && deletions > 0) summary.deletions += deletions;
  }
}

function fingerprint(summary: GitStatusSummary): string {
  return createHash('sha256')
    .update(JSON.stringify([summary.branch, summary.dirty, summary.changedFiles, summary.insertions, summary.deletions]))
    .digest('hex')
    .slice(0, 16);
}

/** Read-only Git observer. No shell, no writes, one observation per worktree per interval. */
export class GitWatcher {
  private readonly options: Required<GitWatcherOptions>;
  private readonly targets: RepoTarget[] = [];
  private counters = { statusRuns: 0, worktreeListRuns: 0, diffRuns: 0, failures: 0 };

  constructor(options: GitWatcherOptions = {}) {
    this.options = {
      minIntervalMs: Math.max(1, options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS),
      tickMs: Math.max(1, options.tickMs ?? DEFAULT_TICK_MS),
      maxConcurrent: Math.max(1, Math.min(4, options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT)),
      timeoutMs: Math.max(50, options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      maxWorktreesPerRepo: Math.max(1, Math.min(64, options.maxWorktreesPerRepo ?? DEFAULT_MAX_WORKTREES)),
    };
  }

  /** Inspect approved repositories with debounced, read-only observations and bounded command timeouts. */
  async start(
    workSessionId: string,
    projects: readonly Project[],
    emit: (event: AdapterEvent<'git.changed'>) => void,
    signal: AbortSignal,
  ): Promise<() => void> {
    this.targets.length = 0;
    const seen = new Set<string>();
    for (const project of projects) {
      const root = this.approvedDirectory(project.rootPath);
      if (!root || seen.has(root)) continue;
      seen.add(root);
      this.targets.push(this.createTarget(root, project.id));
    }
    if (this.targets.length === 0) return () => undefined;

    let closed = signal.aborted;
    const onAbort = (): void => { closed = true; };
    signal.addEventListener('abort', onAbort, { once: true });

    const workers = Array.from(
      { length: Math.min(this.options.maxConcurrent, this.targets.length) },
      () => this.worker(workSessionId, emit, signal, () => closed),
    );

    return () => {
      closed = true;
      signal.removeEventListener('abort', onAbort);
      void Promise.allSettled(workers);
    };
  }

  stats(): GitWatcherStats {
    const perRepo: Record<string, { observations: number; lastObservedAt: Timestamp | null }> = {};
    for (const target of this.targets) {
      perRepo[target.directory] = { observations: target.observations, lastObservedAt: target.lastObservedAt };
    }
    return { ...this.counters, perRepo };
  }

  private createTarget(directory: string, projectId: string): RepoTarget {
    return {
      directory,
      projectId,
      lastRunAt: 0,
      lastFingerprint: null,
      running: false,
      worktreesListed: false,
      observations: 0,
      lastObservedAt: null,
    };
  }

  private approvedDirectory(rootPath: string | undefined): string | null {
    if (!rootPath || !isAbsolute(rootPath)) return null;
    const resolved = resolve(rootPath);
    try {
      if (!existsSync(resolved) || !statSync(resolved).isDirectory()) return null;
    } catch {
      return null;
    }
    return resolved;
  }

  private async worker(
    workSessionId: string,
    emit: (event: AdapterEvent<'git.changed'>) => void,
    signal: AbortSignal,
    isClosed: () => boolean,
  ): Promise<void> {
    while (!isClosed() && !signal.aborted) {
      const target = this.targets.find((candidate) =>
        !candidate.running && Date.now() - candidate.lastRunAt >= this.options.minIntervalMs);
      if (!target) {
        try {
          await delay(this.options.tickMs, undefined, { signal });
        } catch {
          return;
        }
        continue;
      }
      target.running = true;
      target.lastRunAt = Date.now();
      try {
        await this.observe(target, workSessionId, emit);
      } catch {
        this.counters.failures += 1;
      } finally {
        target.running = false;
      }
    }
  }

  private async observe(
    target: RepoTarget,
    workSessionId: string,
    emit: (event: AdapterEvent<'git.changed'>) => void,
  ): Promise<void> {
    if (!target.worktreesListed) {
      target.worktreesListed = true;
      try {
        await this.discoverWorktrees(target);
      } catch {
        this.counters.failures += 1;
      }
    }
    const directory = target.directory;
    this.counters.statusRuns += 1;
    const status = parseStatus(await runGit(
      ['-C', directory, ...GIT_HARDENING, 'status', '--porcelain=v2', '--branch'], this.options.timeoutMs,
    ));

    this.counters.diffRuns += 1;
    addNumstat(status, await runGit(
      ['-C', directory, ...GIT_HARDENING, 'diff', '--numstat', '--no-ext-diff', '--no-textconv'],
      this.options.timeoutMs,
    ));
    this.counters.diffRuns += 1;
    addNumstat(status, await runGit(
      ['-C', directory, ...GIT_HARDENING, 'diff', '--numstat', '--cached', '--no-ext-diff', '--no-textconv'],
      this.options.timeoutMs,
    ));

    const digest = fingerprint(status);
    target.observations += 1;
    if (digest === target.lastFingerprint) return;

    const observedAt = new Date().toISOString();
    const payload: GitPayload = {
      branch: status.branch,
      dirty: status.dirty,
      changedFiles: status.changedFiles,
      insertions: status.insertions,
      deletions: status.deletions,
      attribution: {
        quality: 'unavailable',
        method: 'unknown',
        note: 'No agent-to-worktree mapping was observed',
      },
    };
    const event = {
      eventId: `git:${target.projectId}:${worktreeIdFor(directory)}:${digest}`,
      schemaVersion: SCHEMA_VERSION,
      source: {
        integrationId: 'git',
        sourceVersion: null,
        connectionId: 'git:local',
        sourceSessionId: target.projectId,
        method: 'derived',
      },
      workSessionId,
      projectId: target.projectId,
      worktreeId: worktreeIdFor(directory),
      type: 'git.changed',
      payload,
      sourceTimestamp: observedAt,
      severity: 'info',
      quality: 'derived',
      containsSensitiveContent: false,
    } as AdapterEvent<'git.changed'>;
    emit(event);
    target.lastFingerprint = digest;
    target.lastObservedAt = observedAt;
  }

  private async discoverWorktrees(target: RepoTarget): Promise<void> {
    this.counters.worktreeListRuns += 1;
    const output = await runGit(
      ['-C', target.directory, ...GIT_HARDENING, 'worktree', 'list', '--porcelain'], this.options.timeoutMs,
    );
    let added = 0;
    const known = new Set(this.targets.map((item) => item.directory));
    for (const line of output.split('\n')) {
      if (!line.startsWith('worktree ')) continue;
      if (added >= this.options.maxWorktreesPerRepo) break;
      const root = this.approvedDirectory(line.slice('worktree '.length).trim());
      if (!root || known.has(root)) continue;
      known.add(root);
      this.targets.push(this.createTarget(root, target.projectId));
      added += 1;
    }
  }
}
