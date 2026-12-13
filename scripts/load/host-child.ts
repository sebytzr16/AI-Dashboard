import { cpus } from 'node:os';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { buildApp } from '../../apps/host/src/app.js';

/**
 * Host process for the load harness. Started by runner.ts with CODEX_HOME and
 * CLAUDE_CONFIG_DIR pointing at temp roots. It owns the Fastify/WS listener and
 * reports its own CPU, RSS and event-loop lag over IPC; nothing is written to a
 * real tool directory and no outbound network call is made.
 */

const dataDir = process.env.AIDASH_LOAD_DATA_DIR;
if (!dataDir) throw new Error('AIDASH_LOAD_DATA_DIR is required for the load harness host');
if (!process.send) throw new Error('The load harness host must be started with an IPC channel');

const cores = Math.max(1, cpus().length);
let peakRssBytes = process.memoryUsage().rss;
const rssTimer = setInterval(() => {
  peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss);
}, 500);
rssTimer.unref();

const app = await buildApp({ mode: 'live', dataDir, port: 0 });
const address = await app.listenHost();

const histogram = monitorEventLoopDelay({ resolution: 10 });
histogram.enable();
histogram.reset();
const cpuStart = process.cpuUsage();
const measuredAt = Date.now();

process.send({ type: 'ready', address });

let stopping = false;

async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  clearInterval(rssTimer);
  histogram.disable();
  const elapsedMs = Math.max(1, Date.now() - measuredAt);
  const cpu = process.cpuUsage(cpuStart);
  const cpuPercent = round2(((cpu.user + cpu.system) / 1_000 / elapsedMs) * 100 / cores);
  // An empty histogram reports 511/0 rather than "no samples", so only read it
  // once at least one sample exists; otherwise the lag stays unknown.
  const lag = histogram.count === 0
    ? { p50: null, p95: null, p99: null, max: null }
    : {
      p50: lagMs(histogram.percentile(50)),
      p95: lagMs(histogram.percentile(95)),
      p99: lagMs(histogram.percentile(99)),
      max: lagMs(histogram.max),
    };
  const metrics = {
    cpuPercent,
    cpuCores: cores,
    rssBytes: process.memoryUsage().rss,
    peakRssBytes,
    elapsedMs,
    eventLoopLagMs: lag,
  };
  try {
    process.send!({ type: 'final', metrics }, () => {
      void close();
    });
  } catch {
    await close();
  }
}

async function close(): Promise<void> {
  try {
    await app.close();
  } catch {
    process.exitCode = 1;
  }
  process.exit(process.exitCode ?? 0);
}

process.on('message', (message: unknown) => {
  if (isRecord(message) && message['type'] === 'stop') void stop();
});
process.once('SIGINT', () => void stop());
process.once('SIGTERM', () => void stop());
process.on('disconnect', () => void stop());

function lagMs(nanoseconds: number): number | null {
  if (!Number.isFinite(nanoseconds)) return null;
  return round2(Math.max(0, nanoseconds) / 1e6);
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
