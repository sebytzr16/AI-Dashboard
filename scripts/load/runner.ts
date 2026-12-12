#!/usr/bin/env node
import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { STREAM_PATH } from '@aidash/contracts';
import type { NormalizedEvent } from '@aidash/contracts';
import WebSocket from 'ws';
import { shutdownChild } from './child.js';
import { recordBatch, snapshotClient } from './delivery.js';
import type { ClientStats } from './delivery.js';
import { LoadGenerator } from './generator.js';
import { parseHostMetrics } from './host-metrics.js';
import { summarize } from './summary.js';
import type { HostLoadMetrics, LoadSummary } from './summary.js';

/**
 * M4 load harness. Writes synthetic Codex/Claude Code sessions into a temp
 * directory, starts the host in a child process pointed at those roots
 * (CODEX_HOME / CLAUDE_CONFIG_DIR), attaches one WebSocket client and prints a
 * single JSON summary. Nothing outside the temp directory is read or written.
 *
 * Usage:
 *   npm run load -- --agents 50 --seconds 60 --rate 1
 *
 * `--rate` is JSONL records per second per agent. The runner imports the shared
 * stream path from @aidash/contracts, so build it first
 * (`npm run build -w @aidash/contracts`). `--no-host` runs only the generator
 * and leaves every host/delivery metric null.
 */

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const HOST_CHILD = fileURLToPath(new URL('./host-child.ts', import.meta.url));
const READY_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 30_000;
const SNAPSHOT_TIMEOUT_MS = 15_000;

interface RunnerOptions {
  agents: number;
  seconds: number;
  ratePerAgent: number;
  host: boolean;
  keep: boolean;
  help: boolean;
}

const USAGE = `AI Dashboard load harness
  node --import tsx scripts/load/runner.ts [options]

  --agents <n>     synthetic agents/files (default 20, max 500)
  --seconds <n>    measurement duration (default 60)
  --rate <n>       JSONL records per second per agent (default 1)
  --no-host        run the generator only; no host child, no delivery metrics
  --keep           keep the temp session roots for inspection
  --help           show this help

The host runs in a child process with CODEX_HOME/CLAUDE_CONFIG_DIR pointing at a
temp directory. Build the shared contracts first: npm run build -w @aidash/contracts`;

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stderr.write(`${USAGE}\n`);
    return;
  }

  const root = await mkdtemp(join(tmpdir(), 'aidash-load-'));
  const codexHome = join(root, 'codex');
  const claudeHome = join(root, 'claude');
  const dataDir = join(root, 'data');
  const generator = new LoadGenerator({
    codexHome,
    claudeHome,
    agents: options.agents,
    ratePerAgent: options.ratePerAgent,
  });
  await generator.init();
  log(`temp roots: ${root}`);

  let child: ChildProcess | null = null;
  let socket: WebSocket | null = null;
  const client: ClientStats = { events: 0, gaps: 0, delays: [], droppedSamples: 0 };

  try {
    if (!options.host) {
      const startedAt = Date.now();
      generator.start();
      await delay(options.seconds * 1_000);
      const stats = generator.stats();
      const measuredSeconds = Math.max(0.001, (Date.now() - startedAt) / 1_000);
      await generator.stop();
      emitSummary(summarize({
        agents: options.agents,
        seconds: options.seconds,
        ratePerAgent: options.ratePerAgent,
        generatedEvents: stats.eventsWritten,
        // No WebSocket client in --no-host mode: delivery is unmeasured, not 0.
        receivedEvents: null,
        deliveryDelaysMs: [],
        host: null,
        gapCount: null,
        generatorErrors: stats.errors,
        generatorDropped: stats.dropped,
        measuredSeconds,
      }));
      return;
    }

    await mkdir(dataDir, { recursive: true });
    await writeFile(
      join(dataDir, 'integrations.json'),
      `${JSON.stringify({ claude: { enabled: true }, codex: { enabled: true } }, null, 2)}\n`,
      'utf8',
    );

    child = fork(HOST_CHILD, [], {
      cwd: REPO_ROOT,
      execArgv: ['--import', 'tsx'],
      env: {
        ...process.env,
        AIDASH_MODE: 'live',
        CODEX_HOME: codexHome,
        CLAUDE_CONFIG_DIR: claudeHome,
        AIDASH_LOAD_DATA_DIR: dataDir,
      },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    const address = await waitForReady(child);
    socket = await connectClient(address, client);

    // Generate only once the host is up and this client is subscribed, so boot
    // time is not charged to delivery latency and the baseline is the same
    // instant the window opens.
    const generatedBaseline = generator.stats().eventsWritten;
    const startedAt = Date.now();
    generator.start();
    await delay(options.seconds * 1_000);
    const measuredSeconds = Math.max(0.001, (Date.now() - startedAt) / 1_000);

    // Freeze both counters at the deadline: shutdown can take seconds, and
    // dividing post-deadline deliveries by this window would inflate the rate.
    const stats = generator.stats();
    const delivered = snapshotClient(client);

    await generator.stop();
    const host = await stopChild(child);
    // Final metrics arrive before the child has closed Fastify; wait for the
    // exit so the temp roots are only removed once nothing is reading them.
    await shutdownChild(child, false);
    child = null;
    await closeSocket(socket);
    socket = null;

    emitSummary(summarize({
      agents: options.agents,
      seconds: options.seconds,
      ratePerAgent: options.ratePerAgent,
      generatedEvents: Math.max(0, stats.eventsWritten - generatedBaseline),
      receivedEvents: delivered.events,
      deliveryDelaysMs: delivered.delays,
      host,
      gapCount: delivered.gaps,
      generatorErrors: stats.errors,
      generatorDropped: stats.dropped,
      measuredSeconds,
    }));
  } finally {
    if (socket) await closeSocket(socket).catch(() => undefined);
    if (child) {
      await shutdownChild(child, true).catch(() => undefined);
      child = null;
    }
    await generator.stop().catch(() => undefined);
    if (options.keep) log(`kept temp roots: ${root}`);
    else await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}

function parseArgs(argv: readonly string[]): RunnerOptions {
  const options: RunnerOptions = { agents: 20, seconds: 60, ratePerAgent: 1, host: true, keep: false, help: false };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]!;
    const equals = argument.indexOf('=');
    const name = equals >= 0 ? argument.slice(0, equals) : argument;
    const inline = equals >= 0 ? argument.slice(equals + 1) : null;
    const readValue = (): string => {
      if (inline !== null) return inline;
      const next = argv[++index];
      if (next === undefined) throw new Error(`${name} needs a value`);
      return next;
    };
    switch (name) {
      case '--agents':
        options.agents = positiveInteger(readValue(), '--agents');
        break;
      case '--seconds':
        options.seconds = positiveInteger(readValue(), '--seconds');
        break;
      case '--rate':
        options.ratePerAgent = positiveNumber(readValue(), '--rate');
        break;
      case '--no-host':
        options.host = false;
        break;
      case '--keep':
        options.keep = true;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        throw new Error(`unknown option ${name}`);
    }
  }
  if (options.agents < 1 || options.agents > 500) throw new Error('--agents must be between 1 and 500');
  if (options.seconds < 1 || options.seconds > 3_600) throw new Error('--seconds must be between 1 and 3600');
  if (options.ratePerAgent <= 0 || options.ratePerAgent > 1_000) throw new Error('--rate must be between 0 and 1000');
  return options;
}

function positiveInteger(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`${name} must be a positive integer`);
  return parsed;
}

function positiveNumber(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${name} must be a positive number`);
  return parsed;
}

function waitForReady(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settle();
    };
    const timer = setTimeout(
      () => finish(() => reject(new Error('host child did not become ready'))),
      READY_TIMEOUT_MS,
    );
    child.on('message', (message: unknown) => {
      if (!isRecord(message)) return;
      if (message['type'] === 'ready' && typeof message['address'] === 'string') {
        finish(() => resolve(message['address'] as string));
      } else if (message['type'] === 'error') {
        finish(() => reject(new Error(typeof message['message'] === 'string' ? message['message'] : 'host child failed')));
      }
    });
    child.once('exit', (code) => {
      finish(() => reject(new Error(`host child exited during startup (code ${code ?? 'unknown'})`)));
    });
  });
}

function stopChild(child: ChildProcess): Promise<HostLoadMetrics> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settle();
    };
    const timer = setTimeout(() => finish(() => {
      child.kill();
      reject(new Error('host child did not stop'));
    }), STOP_TIMEOUT_MS);
    child.on('message', (message: unknown) => {
      if (!isRecord(message) || message['type'] !== 'final') return;
      finish(() => {
        try {
          resolve(parseHostMetrics(message['metrics']));
        } catch (error) {
          reject(error instanceof Error ? error : new Error('invalid host metrics'));
        }
      });
    });
    child.once('exit', (code) => {
      finish(() => reject(new Error(`host child exited before final metrics (code ${code ?? 'unknown'})`)));
    });
    child.send({ type: 'stop' });
  });
}

function connectClient(address: string, stats: ClientStats): Promise<WebSocket> {
  const url = `${address.replace(/^http/, 'ws')}${STREAM_PATH}`;
  const socket = new WebSocket(url, 'aidash.v1', { origin: address, handshakeTimeout: 10_000 });
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settle();
    };
    const timer = setTimeout(() => finish(() => {
      socket.terminate();
      reject(new Error('timed out waiting for the stream snapshot'));
    }), SNAPSHOT_TIMEOUT_MS);

    socket.on('message', (data) => {
      const message = parseStreamMessage(data.toString());
      if (!message) return;
      if (message['type'] === 'event.batch' && Array.isArray(message['events'])) {
        recordBatch(message['events'] as readonly NormalizedEvent[], stats);
      } else if (message['type'] === 'gap') stats.gaps += 1;
      else if (message['type'] === 'snapshot') finish(() => resolve(socket));
    });
    socket.once('error', (error) => finish(() => reject(error instanceof Error ? error : new Error('stream error'))));
    socket.once('close', (code) => finish(() => reject(new Error(`stream closed before the snapshot (code ${code})`))));
    socket.once('open', () => {
      socket.send(JSON.stringify({ type: 'hello', workSessionId: null, lastHostSequence: null }));
    });
  });
}

function parseStreamMessage(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function closeSocket(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise((resolve) => {
    socket.once('close', () => resolve());
    socket.terminate();
  });
}

function emitSummary(summary: LoadSummary): void {
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

function log(message: string): void {
  process.stderr.write(`[load] ${message}\n`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

main().catch((error: unknown) => {
  process.stderr.write(`[load] ${error instanceof Error ? error.message : 'load run failed'}\n`);
  process.exitCode = 1;
});
