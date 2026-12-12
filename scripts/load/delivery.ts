/**
 * WebSocket delivery accounting for the load runner. Kept separate from
 * runner.ts so the counting and delay wiring can be tested without spawning a
 * host child.
 */

import type { NormalizedEvent } from '@aidash/contracts';

const MAX_DELAY_SAMPLES = 100_000;

export interface ClientStats {
  events: number;
  gaps: number;
  delays: number[];
  droppedSamples: number;
}

/**
 * Copies the counters at a point in time. The runner uses this at the deadline
 * so deliveries that arrive during host shutdown cannot change the window.
 */
export function snapshotClient(stats: ClientStats): ClientStats {
  return {
    events: stats.events,
    gaps: stats.gaps,
    delays: [...stats.delays],
    droppedSamples: stats.droppedSamples,
  };
}

export function recordBatch(events: readonly NormalizedEvent[], stats: ClientStats): void {
  const receivedAt = Date.now();
  for (const event of events) {
    stats.events += 1;
    // Read the contract's timestamp field by name so a rename fails typecheck.
    const sourceTimestamp = event.sourceTimestamp;
    if (typeof sourceTimestamp !== 'string') continue;
    const sourceTime = Date.parse(sourceTimestamp);
    if (!Number.isFinite(sourceTime)) continue;
    if (stats.delays.length >= MAX_DELAY_SAMPLES) {
      stats.droppedSamples += 1;
      continue;
    }
    stats.delays.push(Math.max(0, receivedAt - sourceTime));
  }
}
