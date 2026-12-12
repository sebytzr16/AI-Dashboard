import { monitorEventLoopDelay } from 'node:perf_hooks';

/** Sampling interval for the event-loop delay histogram. */
export const EVENT_LOOP_RESOLUTION_MS = 20;
const NANOS_PER_MS = 1_000_000;

export interface RuntimeSnapshot {
  eventLoop: {
    p50Ms: number | null;
    p99Ms: number | null;
    maxMs: number | null;
    samples: number;
    resolutionMs: number;
    windowStartedAt: string | null;
    windowDurationMs: number;
  };
  memory: {
    heapUsedBytes: number;
    rssBytes: number;
  };
}

/**
 * monitorEventLoopDelay reports the whole interval between timer firings, so an
 * idle loop still records roughly the sampling resolution. Subtract that floor so
 * the value means delay beyond the timer schedule, and never report negative lag.
 */
export function eventLoopDelayMs(nanoseconds: number): number {
  const delayNanoseconds = Math.max(0, nanoseconds - EVENT_LOOP_RESOLUTION_MS * NANOS_PER_MS);
  return Math.round((delayNanoseconds / NANOS_PER_MS) * 1000) / 1000;
}

/**
 * Always-on, on-demand runtime measurement. The histogram samples at a fixed
 * resolution and is only read when a diagnostics request asks for it.
 */
export class RuntimeMonitor {
  private readonly histogram = monitorEventLoopDelay({ resolution: EVENT_LOOP_RESOLUTION_MS });
  private started = false;
  private windowStartedMs: number | null = null;

  start(): void {
    if (this.started) return;
    this.started = true;
    // A fresh window per monitoring run; reads never reset it.
    this.windowStartedMs = Date.now();
    this.histogram.reset();
    this.histogram.enable();
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.histogram.disable();
    this.windowStartedMs = null;
  }

  snapshot(): RuntimeSnapshot {
    const memory = process.memoryUsage();
    const samples = this.started ? this.histogram.count : 0;
    const windowStartedMs = this.windowStartedMs;
    // Reads are non-destructive: percentiles describe the whole sampling window,
    // which is labelled so consumers can compare values across reads.
    const eventLoop: RuntimeSnapshot['eventLoop'] = samples > 0 && windowStartedMs !== null
      ? {
          p50Ms: eventLoopDelayMs(this.histogram.percentile(50)),
          p99Ms: eventLoopDelayMs(this.histogram.percentile(99)),
          maxMs: eventLoopDelayMs(this.histogram.max),
          samples,
          resolutionMs: EVENT_LOOP_RESOLUTION_MS,
          windowStartedAt: new Date(windowStartedMs).toISOString(),
          windowDurationMs: Date.now() - windowStartedMs,
        }
      // Unknown before the first sample; never report a guessed zero delay.
      : {
          p50Ms: null,
          p99Ms: null,
          maxMs: null,
          samples,
          resolutionMs: EVENT_LOOP_RESOLUTION_MS,
          windowStartedAt: windowStartedMs === null ? null : new Date(windowStartedMs).toISOString(),
          windowDurationMs: windowStartedMs === null ? 0 : Date.now() - windowStartedMs,
        };
    return { eventLoop, memory: { heapUsedBytes: memory.heapUsed, rssBytes: memory.rss } };
  }
}
