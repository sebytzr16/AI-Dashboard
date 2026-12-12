import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { EVENT_LOOP_RESOLUTION_MS, RuntimeMonitor, eventLoopDelayMs } from '../../src/diagnostics/RuntimeMonitor.js';

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait until the histogram has recorded a sample instead of assuming a fixed delay. */
async function waitForSamples(monitor: RuntimeMonitor, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let snapshot = monitor.snapshot();
  while (snapshot.eventLoop.samples === 0 && Date.now() < deadline) {
    await delay(20);
    snapshot = monitor.snapshot();
  }
  return snapshot;
}

describe('eventLoopDelayMs', () => {
  it('reports delay above the sampling floor, not the fixed timer interval', () => {
    const floorNs = EVENT_LOOP_RESOLUTION_MS * 1_000_000;
    // A timer that fires exactly on schedule carries no lag.
    expect(eventLoopDelayMs(floorNs)).toBe(0);
    expect(eventLoopDelayMs(floorNs + 5_000_000)).toBe(5);
    expect(eventLoopDelayMs(floorNs + 1_234_000)).toBe(1.234);
    // Values below the floor must clamp at zero instead of reporting negative lag.
    expect(eventLoopDelayMs(10_000_000)).toBe(0);
  });
});

describe('RuntimeMonitor', () => {
  it('reports unknown event-loop delay before it is started', () => {
    const monitor = new RuntimeMonitor();
    expect(monitor.snapshot()).toMatchObject({
      eventLoop: {
        p50Ms: null, p99Ms: null, maxMs: null, samples: 0,
        windowStartedAt: null, windowDurationMs: 0,
      },
    });
    monitor.stop();
  });

  it('reports p50/p99/max event-loop delay and process memory once enabled', async () => {
    const monitor = new RuntimeMonitor();
    monitor.start();
    const runtime = await waitForSamples(monitor);
    monitor.stop();

    expect(runtime.eventLoop.samples).toBeGreaterThan(0);
    expect(typeof runtime.eventLoop.p50Ms).toBe('number');
    expect(typeof runtime.eventLoop.p99Ms).toBe('number');
    expect(typeof runtime.eventLoop.maxMs).toBe('number');
    expect(runtime.eventLoop.p50Ms as number).toBeGreaterThanOrEqual(0);
    expect(runtime.eventLoop.p50Ms as number).toBeLessThanOrEqual(runtime.eventLoop.p99Ms as number);
    expect(runtime.eventLoop.p99Ms as number).toBeLessThanOrEqual(runtime.eventLoop.maxMs as number);
    expect(typeof runtime.eventLoop.windowStartedAt).toBe('string');
    expect(runtime.eventLoop.windowDurationMs).toBeGreaterThanOrEqual(0);
    expect(runtime.memory.heapUsedBytes).toBeGreaterThan(0);
    expect(runtime.memory.rssBytes).toBeGreaterThan(0);
  });

  it('keeps the sampling window across reads instead of resetting on every snapshot', async () => {
    const monitor = new RuntimeMonitor();
    monitor.start();
    const first = await waitForSamples(monitor);
    // Two reads in a row must observe the same window; reading is not a mutation.
    const second = monitor.snapshot();
    monitor.stop();

    expect(first.eventLoop.samples).toBeGreaterThan(0);
    expect(second.eventLoop.samples).toBe(first.eventLoop.samples);
    expect(second.eventLoop.windowStartedAt).toBe(first.eventLoop.windowStartedAt);
    expect(second.eventLoop.windowDurationMs).toBeGreaterThanOrEqual(first.eventLoop.windowDurationMs);
    expect(typeof second.eventLoop.p50Ms).toBe('number');
    expect(typeof second.eventLoop.p99Ms).toBe('number');
    expect(typeof second.eventLoop.maxMs).toBe('number');
  });

  it('starts a fresh window when monitoring starts again', async () => {
    const monitor = new RuntimeMonitor();
    monitor.start();
    const first = await waitForSamples(monitor);
    monitor.stop();
    monitor.start();
    const second = monitor.snapshot();
    monitor.stop();

    expect(second.eventLoop.samples).toBe(0);
    expect(second.eventLoop.windowStartedAt).not.toBe(first.eventLoop.windowStartedAt);
  });
});

describe('diagnostics runtime shape', () => {
  let dataDir: string;
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'aidash-runtime-'));
    app = await buildApp({ mode: 'demo', demoScenario: 'solo', dataDir });
    await delay(60);
  });

  afterAll(async () => {
    await app?.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('exposes runtime lag and memory on GET /api/v1/diagnostics', async () => {
    const response = await app.inject('/api/v1/diagnostics');
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body).toHaveProperty('ingestion');
    expect(body.runtime).toMatchObject({
      eventLoop: {
        p50Ms: expect.any(Number),
        p99Ms: expect.any(Number),
        maxMs: expect.any(Number),
        samples: expect.any(Number),
        resolutionMs: EVENT_LOOP_RESOLUTION_MS,
        windowStartedAt: expect.any(String),
        windowDurationMs: expect.any(Number),
      },
      memory: {
        heapUsedBytes: expect.any(Number),
        rssBytes: expect.any(Number),
      },
    });
    expect(body.runtime.eventLoop.samples).toBeGreaterThan(0);
  });
});
