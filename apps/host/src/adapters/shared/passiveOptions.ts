import { PathGuard } from './pathGuard.js';
import type { OpenReadOnlyFile } from './pathGuard.js';

/** Shared construction options for passive filesystem adapters (tests override homeDir/spies). */
export interface PassiveAdapterOptions {
  homeDir?: string;
  discoveryIntervalMs?: number;
  chunkBytes?: number;
  maxTailers?: number;
  /** Files modified within this window are hot candidates (default 30 min). */
  hotWindowMs?: number;
  /** Bounded cold metadata checkpoint map size (default 5000 entries). */
  maxCheckpoints?: number;
  /** Bounded candidate inventory per scan (default 5000 files). */
  maxScanFiles?: number;
  /** Cold candidates hydrated per collect pass (default 32). */
  hydrationBatch?: number;
  openFn?: OpenReadOnlyFile;
}

export function createRootGuard(root: string, options: PassiveAdapterOptions): PathGuard {
  return new PathGuard({
    roots: [root],
    ...(options.openFn ? { openFn: options.openFn } : {}),
  });
}
