import { LatencyRecorder } from '@aidash/contracts';
import type { LatencyStats, NormalizedEvent } from '@aidash/contracts';

/** Last 2000 samples per stage, as required by the latency budget. */
export const LATENCY_CAPACITY = 2000;

const recorder = new LatencyRecorder(LATENCY_CAPACITY);

/**
 * Bumped whenever a sample is written. `readLatencyStats` keys its cached object on
 * this, so repeated reads return the same reference until the data really changes
 * (a stable snapshot for React) and unrelated store updates never re-sort the rings.
 */
let revision = 0;
let cachedStats: LatencyStats | null = null;
let cachedRevision = -1;

/** Tablet clock minus host clock (epoch ms). Null until the hello round trip is measured. */
let serverOffsetMs: number | null = null;
/** Client clock when the current hello request left; paired with the host hello reply. */
let helloRequestedAt: number | null = null;

export function serverClockOffsetMs(): number | null {
  return serverOffsetMs;
}

/** Remembers the moment the current hello request left the tablet. */
export function noteHelloSent(sentAt: number): void {
  helloRequestedAt = sentAt;
}

/**
 * Estimates the host clock offset with the hello round trip. The round trip cancels
 * the one-way network delay, so only clock skew remains; host processing time is
 * assumed negligible, which is why transport latency stays marked estimated.
 */
export function noteHelloReceived(serverSentAt: number | undefined, receivedAt: number): void {
  if (helloRequestedAt === null) return;
  if (typeof serverSentAt !== 'number' || !Number.isFinite(serverSentAt)) return;
  serverOffsetMs = (helloRequestedAt + receivedAt) / 2 - serverSentAt;
  helloRequestedAt = null;
}

/** Records the first-paint half of the pipeline. */
export function notePaint(receivedAt: number, paintedAt: number): void {
  recorder.record('receiveToPaint', paintedAt - receivedAt);
  revision += 1;
}

function schedulePaint(receivedAt: number, onRecorded?: () => void): void {
  if (typeof requestAnimationFrame !== 'function') return;
  requestAnimationFrame(() => {
    notePaint(receivedAt, Date.now());
    onRecorded?.();
  });
}

/**
 * Records one live batch after the store applied it. The host owns source->ingest
 * and ingest->send (its diagnostics endpoint reports them from the host intake
 * clock), so the tablet only times the two stages it can see on one clock:
 * send/receive uses the estimated offset and receive/paint is scheduled for the
 * next animation frame.
 *
 * `observedTimestamp` is the adapter's observation time, not the host intake
 * clock, so it must never stand in for the host stages. The events argument is
 * accepted to keep the call shape, but contributes no sample.
 *
 * Only live batches are measured. Catch-up replay and legacy batches are sent
 * without `sentAt` on purpose, so recording them would fill the ring with stale
 * history and report the backlog instead of current latency.
 */
export function recordEventBatch(
  _events: readonly NormalizedEvent[],
  sentAt: number | undefined,
  receivedAt: number,
  onRecorded?: () => void,
): void {
  const hostSend = typeof sentAt === 'number' && Number.isFinite(sentAt) ? sentAt : null;
  if (hostSend === null) return;
  if (serverOffsetMs !== null) {
    recorder.record('sendToReceive', receivedAt - (hostSend + serverOffsetMs));
  }
  revision += 1;
  onRecorded?.();
  schedulePaint(receivedAt, onRecorded);
}

/**
 * Current percentiles; computed only when read and reused until a new sample lands,
 * so a selector can return a stable object between updates.
 */
export function readLatencyStats(): LatencyStats {
  if (cachedStats === null || cachedRevision !== revision) {
    cachedStats = recorder.stats();
    cachedRevision = revision;
  }
  return cachedStats;
}

/**
 * Clears the bounded ring. Pass `keepClock` for resets that leave the socket open
 * (gap, session reset): the host offset is a property of the live connection, so
 * dropping it would stop send->receive for the rest of the connection.
 */
export function resetLatency(keepClock = false): void {
  recorder.clear();
  if (!keepClock) {
    serverOffsetMs = null;
    helloRequestedAt = null;
  }
  revision += 1;
  cachedStats = null;
  cachedRevision = -1;
}
