import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SCHEMA_VERSION } from '@aidash/contracts';
import type { NormalizedEvent } from '@aidash/contracts';
import { describe, expect, it, vi } from 'vitest';
import { shutdownChild } from '../../../../scripts/load/child.js';
import { recordBatch, snapshotClient } from '../../../../scripts/load/delivery.js';
import { LoadGenerator } from '../../../../scripts/load/generator.js';
import type { LoadWriteStream } from '../../../../scripts/load/generator.js';
import { parseHostMetrics } from '../../../../scripts/load/host-metrics.js';
import { percentile, round2, summarize } from '../../../../scripts/load/summary.js';
import { createClaudeCodeAdapter } from '../../src/adapters/claude-code/index.js';
import { createCodexAdapter } from '../../src/adapters/codex/index.js';

/**
 * Smoke coverage for scripts/load. The host-spawn part of the runner is not
 * exercised here: it runs the compiled host child through tsx, which requires a
 * contracts build (`npm run build -w @aidash/contracts`) and a listening socket.
 * The generator, the delivery window snapshot, backpressure bound, summary
 * shape and the child shutdown helper are covered without a build.
 */

async function makeRoot(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `aidash-${prefix}-`));
}

describe('load harness', () => {
  it('generates Codex and Claude Code sessions for 3 agents and reports a summary', async () => {
    const root = await makeRoot('load-smoke-');
    try {
      const generator = new LoadGenerator({
        codexHome: join(root, 'codex'),
        claudeHome: join(root, 'claude'),
        agents: 3,
        ratePerAgent: 4,
        flushIntervalMs: 50,
      });
      await generator.init();
      const startedAt = Date.now();
      generator.start();
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      await generator.stop();
      const wallSeconds = (Date.now() - startedAt) / 1_000;

      const stats = generator.stats();
      expect(stats.sessions).toBe(3);
      expect(stats.errors).toBe(0);
      expect(stats.dropped).toBe(0);
      // 3 agents * 4 records/s for ~2 s: the generator must keep up with its
      // rate, bounded by the time it actually ran (a loaded CI box can exceed
      // the nominal 2 s window slightly).
      const elapsedSeconds = stats.elapsedMs / 1_000;
      const maxRecords = 3 * Math.floor(elapsedSeconds * 4);
      expect(stats.eventsWritten).toBeGreaterThanOrEqual(3 * 4);
      expect(stats.eventsWritten).toBeLessThanOrEqual(maxRecords);
      expect(stats.elapsedMs).toBeGreaterThan(1_500);

      const summary = summarize({
        agents: 3,
        seconds: 2,
        ratePerAgent: 4,
        generatedEvents: stats.eventsWritten,
        receivedEvents: null,
        deliveryDelaysMs: [],
        host: null,
        gapCount: null,
        generatorErrors: stats.errors,
        generatorDropped: stats.dropped,
        measuredSeconds: wallSeconds,
      });
      // With no WebSocket client attached, delivery is unmeasured: it must stay
      // null, never a measured-looking zero.
      expect(summary).toMatchObject({
        schemaVersion: 1,
        agents: 3,
        seconds: 2,
        ratePerAgent: 4,
        generatedEvents: expect.any(Number),
        receivedEvents: null,
        eventsPerSecond: null,
        generatedEventsPerSecond: expect.any(Number),
        gapCount: null,
        generatorErrors: 0,
        generatorDropped: 0,
        deliveryDelayMs: { p50: null, p95: null, p99: null },
        host: null,
      });
      expect(summary.generatedEventsPerSecond).toBeGreaterThan(0);
      expect(summary.generatedEventsPerSecond).toBeLessThanOrEqual(3 * 4);

      const codexSession = generator.sessions.find((session) => session.tool === 'codex');
      const claudeSession = generator.sessions.find((session) => session.tool === 'claude');
      expect(codexSession).toBeDefined();
      expect(claudeSession).toBeDefined();
      expect(codexSession?.filePath.startsWith(join(root, 'codex'))).toBe(true);
      expect(claudeSession?.filePath.startsWith(join(root, 'claude'))).toBe(true);

      const codexLines = parseLines(await readFile(codexSession!.filePath, 'utf8'));
      expect(codexLines[0]).toMatchObject({ type: 'session_meta' });
      const claudeLines = parseLines(await readFile(claudeSession!.filePath, 'utf8'));
      expect(claudeLines[0]).toMatchObject({ type: 'user' });
      expect(claudeLines.some((line) => line['type'] === 'assistant')).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('writes while the queued bytes are below the cap and drops once they exceed it', async () => {
    vi.useFakeTimers();
    const root = await makeRoot('load-backpressure-');
    const streams: StallingStream[] = [];
    try {
      const generator = new LoadGenerator({
        codexHome: join(root, 'codex'),
        claudeHome: join(root, 'claude'),
        agents: 1,
        ratePerAgent: 5,
        flushIntervalMs: 20,
        maxQueuedBytesPerAgent: 100,
        createStream: () => {
          const stream = stallingStream();
          streams.push(stream);
          return stream;
        },
      });
      await generator.init();
      generator.start();
      await vi.advanceTimersByTimeAsync(1_000);
      const stats = generator.stats();
      await generator.stop();

      expect(streams).toHaveLength(1);
      const stream = streams[0]!;
      expect(stream.chunks.length).toBeGreaterThanOrEqual(1);
      expect(stream.writableLength).toBeGreaterThanOrEqual(100);
      expect(stats.eventsWritten).toBe(stream.chunks.length);
      expect(stats.dropped).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not feed or count records once a session stream is destroyed', async () => {
    vi.useFakeTimers();
    const root = await makeRoot('load-dead-stream-');
    let writeCalls = 0;
    try {
      const generator = new LoadGenerator({
        codexHome: join(root, 'codex'),
        claudeHome: join(root, 'claude'),
        agents: 1,
        ratePerAgent: 5,
        flushIntervalMs: 20,
        createStream: () => destroyedStream(() => { writeCalls += 1; }),
      });
      await generator.init();
      generator.start();
      await vi.advanceTimersByTimeAsync(1_000);
      const stats = generator.stats();
      await generator.stop();

      // A dead stream must never receive a chunk, and its records are dropped,
      // never reported as written.
      expect(writeCalls).toBe(0);
      expect(stats.eventsWritten).toBe(0);
      expect(stats.dropped).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not drop records while the queued bytes stay below a large cap', async () => {
    vi.useFakeTimers();
    const root = await makeRoot('load-backpressure-large-');
    const streams: StallingStream[] = [];
    try {
      const generator = new LoadGenerator({
        codexHome: join(root, 'codex'),
        claudeHome: join(root, 'claude'),
        agents: 2,
        ratePerAgent: 5,
        flushIntervalMs: 20,
        maxQueuedBytesPerAgent: 1_048_576,
        createStream: () => {
          const stream = stallingStream();
          streams.push(stream);
          return stream;
        },
      });
      await generator.init();
      generator.start();
      await vi.advanceTimersByTimeAsync(1_000);
      const stats = generator.stats();
      await generator.stop();

      expect(streams).toHaveLength(2);
      expect(stats.dropped).toBe(0);
      expect(stats.eventsWritten).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('counts received events and delivery delays from contract stream batches', () => {
    const client = { events: 0, gaps: 0, delays: [] as number[], droppedSamples: 0 };
    const withoutTimestamp = contractEvent(3);
    delete withoutTimestamp.sourceTimestamp;
    recordBatch([contractEvent(1), contractEvent(2), withoutTimestamp], client);

    expect(client.events).toBe(3);
    expect(client.delays).toHaveLength(2);

    const summary = summarize({
      agents: 3,
      seconds: 2,
      ratePerAgent: 4,
      generatedEvents: 6,
      receivedEvents: client.events,
      deliveryDelaysMs: client.delays,
      host: null,
      gapCount: client.gaps,
      generatorErrors: 0,
      generatorDropped: 0,
      measuredSeconds: 1,
    });
    expect(summary.receivedEvents).toBe(3);
    expect(summary.eventsPerSecond).toBe(3);
    expect(summary.deliveryDelayMs).toMatchObject({
      p50: expect.any(Number),
      p95: expect.any(Number),
      p99: expect.any(Number),
    });
  });

  it('freezes delivery counters at the deadline so shutdown deliveries cannot inflate the rate', () => {
    const client = { events: 1, gaps: 0, delays: [4], droppedSamples: 0 };
    const frozen = snapshotClient(client);

    recordBatch([contractEvent(2)], client);

    expect(client.events).toBe(2);
    expect(frozen.events).toBe(1);
    expect(frozen.delays).toEqual([4]);

    const summary = summarize({
      agents: 1,
      seconds: 1,
      ratePerAgent: 1,
      generatedEvents: frozen.events,
      receivedEvents: frozen.events,
      deliveryDelaysMs: frozen.delays,
      host: null,
      gapCount: frozen.gaps,
      generatorErrors: 0,
      generatorDropped: 0,
      measuredSeconds: 1,
    });
    expect(summary.receivedEvents).toBe(1);
    expect(summary.eventsPerSecond).toBe(1);
  });

  it('keeps unobserved metrics unknown (null) instead of coercing them to 0', () => {
    expect(round2(Number.NaN)).toBeNull();
    expect(round2(Number.POSITIVE_INFINITY)).toBeNull();
    expect(percentile([Number.NaN], 50)).toBeNull();

    const summary = summarize({
      agents: 1,
      seconds: 1,
      ratePerAgent: 1,
      generatedEvents: 0,
      receivedEvents: 0,
      deliveryDelaysMs: [Number.NaN],
      host: null,
      gapCount: 0,
      generatorErrors: 0,
      generatorDropped: 0,
      measuredSeconds: 0,
    });
    expect(summary.eventsPerSecond).toBeNull();
    expect(summary.generatedEventsPerSecond).toBeNull();
    expect(summary.deliveryDelayMs).toEqual({ p50: null, p95: null, p99: null });
  });

  it('settles stop() when a session stream fails after end() instead of hanging', async () => {
    const root = await makeRoot('load-stream-error-');
    try {
      const generator = new LoadGenerator({
        codexHome: join(root, 'codex'),
        claudeHome: join(root, 'claude'),
        agents: 1,
        createStream: () => erroringStream(),
      });
      await generator.init();
      generator.start();
      await new Promise((resolve) => setTimeout(resolve, 20));

      // Old closeStream only settled from the end() callback, which never fires
      // on this stream, so stop() hung forever.
      const outcome = await Promise.race([
        generator.stop().then(() => 'stopped' as const),
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 1_000)),
      ]);

      expect(outcome).toBe('stopped');
      expect(generator.stats().errors).toBeGreaterThan(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('accepts unknown event-loop lag as null in host metrics instead of rejecting the run', () => {
    const metrics = parseHostMetrics({
      cpuPercent: 12.5,
      cpuCores: 8,
      rssBytes: 1_000,
      peakRssBytes: 2_000,
      eventLoopLagMs: { p50: null, p95: null, p99: null, max: null },
    });
    expect(metrics.eventLoopLagMs).toEqual({ p50: null, p95: null, p99: null, max: null });

    expect(() =>
      parseHostMetrics({
        cpuPercent: 12.5,
        cpuCores: 8,
        rssBytes: 1_000,
        peakRssBytes: 2_000,
        eventLoopLagMs: { p50: 'oops', p95: null, p99: null, max: null },
      }),
    ).toThrow('host metric p50 is not a number');
  });

  it('waits for the host child to exit before returning from shutdown', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(7), 150)'], { stdio: 'ignore' });
    await shutdownChild(child, false);
    expect(child.exitCode).toBe(7);
  });

  it('resolves passive adapter roots from CODEX_HOME and CLAUDE_CONFIG_DIR', async () => {
    const root = await makeRoot('load-env-');
    const previousCodex = process.env.CODEX_HOME;
    const previousClaude = process.env.CLAUDE_CONFIG_DIR;
    try {
      const codexHome = join(root, 'codex');
      const claudeHome = join(root, 'claude');
      await mkdir(join(codexHome, 'sessions'), { recursive: true });
      await mkdir(join(claudeHome, 'projects'), { recursive: true });
      process.env.CODEX_HOME = codexHome;
      process.env.CLAUDE_CONFIG_DIR = claudeHome;

      const controller = new AbortController();
      const codex = createCodexAdapter({ discoveryIntervalMs: 0 });
      const claude = createClaudeCodeAdapter({ discoveryIntervalMs: 0 });
      await expect(codex.detect(controller.signal)).resolves.toMatchObject({ detected: true });
      await expect(claude.detect(controller.signal)).resolves.toMatchObject({ detected: true });
      controller.abort();
    } finally {
      restoreEnv('CODEX_HOME', previousCodex);
      restoreEnv('CLAUDE_CONFIG_DIR', previousClaude);
      await rm(root, { recursive: true, force: true });
    }
  });
});

function parseLines(text: string): Array<Record<string, unknown>> {
  return text.split('\n').filter((line) => line.length > 0).map((line) => JSON.parse(line) as Record<string, unknown>);
}

interface StallingStream extends LoadWriteStream {
  chunks: string[];
}

/** Never drains, so queued bytes accumulate and the generator's cap is real. */
function stallingStream(): StallingStream {
  const stream: StallingStream = {
    writableLength: 0,
    writableEnded: false,
    destroyed: false,
    chunks: [],
    on(): unknown {
      return undefined;
    },
    write(chunk: string): boolean {
      stream.chunks.push(chunk);
      stream.writableLength += Buffer.byteLength(chunk);
      return true;
    },
    end(callback?: () => void): void {
      stream.writableEnded = true;
      callback?.();
    },
  };
  return stream;
}

/** A real contract event, so a rename of its timestamp field fails typecheck. */
function contractEvent(sequence: number): NormalizedEvent {
  const now = new Date().toISOString();
  return {
    type: 'prompt.created',
    eventId: `evt-${sequence}`,
    schemaVersion: SCHEMA_VERSION,
    source: {
      integrationId: 'codex',
      sourceVersion: null,
      connectionId: 'conn-load',
      sourceSessionId: null,
      method: 'jsonl',
    },
    sourceTimestamp: now,
    observedTimestamp: now,
    severity: 'info',
    quality: 'exact',
    containsSensitiveContent: false,
    workSessionId: 'ws-load',
    payload: { messageId: `msg-${sequence}` },
    hostSequence: sequence,
  };
}

/** Already destroyed, like a stream whose underlying fd failed; counts write attempts. */
function destroyedStream(onWrite: () => void): LoadWriteStream {
  return {
    writableLength: 0,
    writableEnded: false,
    destroyed: true,
    on(): unknown {
      return undefined;
    },
    write(): boolean {
      onWrite();
      return false;
    },
    end(callback?: () => void): void {
      callback?.();
    },
  };
}

/** Emits 'error' after end() and never calls the end callback, like an fs failure. */
function erroringStream(): LoadWriteStream {
  const listeners: Array<(error: Error) => void> = [];
  const stream: LoadWriteStream = {
    writableLength: 0,
    writableEnded: false,
    destroyed: false,
    on(_event: 'error', listener: (error: Error) => void): unknown {
      listeners.push(listener);
      return stream;
    },
    write(): boolean {
      return true;
    },
    end(): void {
      setTimeout(() => {
        stream.destroyed = true;
        for (const listener of listeners) listener(new Error('ENOSPC'));
      }, 10);
    },
  };
  return stream;
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
