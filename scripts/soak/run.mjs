#!/usr/bin/env node
/**
 * M4 daytime soak runner.
 *
 * Starts the real live host in this process against a disposable temp home that
 * contains only synthetic Codex/Claude JSONL sessions, appends records at a
 * steady rate, and samples host process metrics into a CSV. Progress goes to
 * stderr; the final JSON verdict is the only thing written to stdout.
 *
 * The host is imported from source, so run with the repository's tsx tooling:
 *   node --import tsx scripts/soak/run.mjs [--hours 2] [--sample-interval 30000] [--rate 1]
 * The host's own listener, timers and adapter pollers stay inside this process,
 * which is what makes RSS, CPU and event-loop lag directly samplable.
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, open, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { SyntheticSessions } from './generator.mjs';

const DEFAULTS = Object.freeze({ hours: 2, seconds: null, sampleIntervalMs: 30_000, rate: 1 });
const CSV_HEADER = 'timestamp,rss_bytes,cpu_percent,event_loop_lag_ms,open_handles,handle_types,events_appended';
const DELIVERY_SETTLE_MS = 20_000;
const DELIVERY_POLL_MS = 250;

function usage() {
  return [
    'Usage: node --import tsx scripts/soak/run.mjs [options]',
    '',
    '  --hours <n>             soak duration in hours (default 2)',
    '  --seconds <n>           override duration in seconds (smoke tests)',
    '  --sample-interval <ms>  metric sample interval (default 30000)',
    '  --rate <n>              appended records per second per session (default 1)',
    '  --help                  show this message',
  ].join('\n');
}

function parseNumber(flag, raw) {
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${flag} requires a numeric value`);
  return value;
}

function parseArgs(argv) {
  const options = { ...DEFAULTS, help: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const [flag, inline] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, null];
    const nextValue = () => {
      if (inline !== null) return inline;
      const value = argv[++index];
      if (value === undefined) throw new Error(`${flag} requires a value`);
      return value;
    };
    switch (flag) {
      case '--hours':
        options.hours = parseNumber(flag, nextValue());
        break;
      case '--seconds':
        options.seconds = parseNumber(flag, nextValue());
        break;
      case '--sample-interval':
        options.sampleIntervalMs = parseNumber(flag, nextValue());
        break;
      case '--rate':
        options.rate = parseNumber(flag, nextValue());
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (options.hours <= 0) throw new Error('--hours must be positive');
  if (options.seconds !== null && options.seconds <= 0) throw new Error('--seconds must be positive');
  if (options.sampleIntervalMs < 50) throw new Error('--sample-interval must be at least 50 ms');
  if (options.rate <= 0) throw new Error('--rate must be positive');
  return options;
}

function isolateEnvironment({ homeDir, appData, localAppData, xdgConfig }) {
  const roots = sourceRootEnvironment(homeDir);
  const keys = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', ...Object.keys(roots)];
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  process.env.APPDATA = appData;
  process.env.LOCALAPPDATA = localAppData;
  process.env.XDG_CONFIG_HOME = xdgConfig;
  for (const [key, value] of Object.entries(roots)) process.env[key] = value;
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function activeResourceCounts() {
  const resources = typeof process.getActiveResourcesInfo === 'function' ? process.getActiveResourcesInfo() : [];
  const counts = new Map();
  for (const name of resources) counts.set(name, (counts.get(name) ?? 0) + 1);
  const text = [...counts.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, count]) => `${name}=${count}`)
    .join(';');
  return { total: resources.length, text };
}

function describeError(error) {
  return error instanceof Error ? error.message : String(error);
}

/** True when target is root itself or lives beneath it. */
export function isUnder(root, target) {
  const rel = relative(resolve(root), resolve(target));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Env overrides that point coding-tool source roots at the temp home. */
export function sourceRootEnvironment(homeDir) {
  return {
    CODEX_HOME: join(homeDir, '.codex'),
    CLAUDE_CONFIG_DIR: join(homeDir, '.claude'),
  };
}

/**
 * The host's resolved home and every synthetic source must live inside the soak
 * work directory; anything else risks reading the developer's real transcripts.
 */
export function checkIsolatedSources({ workDir, homeDir, resolvedHome, paths }) {
  const problems = [];
  if (!isUnder(workDir, resolvedHome)) {
    problems.push(`host home ${resolvedHome} resolved outside the soak work directory ${workDir}`);
  }
  if (!isUnder(workDir, homeDir)) {
    problems.push(`isolated home ${homeDir} is outside the soak work directory ${workDir}`);
  }
  for (const [name, filePath] of Object.entries(paths)) {
    if (!isUnder(workDir, filePath)) {
      problems.push(`synthetic ${name} session ${filePath} is outside the soak work directory ${workDir}`);
    }
  }
  return problems;
}

/** True when appended records exist but the host has not ingested a single one. */
export function deliveryMissing({ eventsAppended, eventsDelivered }) {
  return eventsAppended > 0 && !(typeof eventsDelivered === 'number' && eventsDelivered > 0);
}

/** Keeps the best-known delivered count; a null or zero later read never regresses it. */
export function mergeDelivered(current, next) {
  if (typeof next !== 'number' || !Number.isFinite(next)) return current;
  if (typeof current !== 'number' || !Number.isFinite(current)) return next;
  return next > current ? next : current;
}

/** A run passes only when it is error-free, the host is healthy and delivery was proven. */
export function computeVerdictOk({ errors, eventsAppended, eventsDelivered, hostHealth }) {
  if (errors.length !== 0) return false;
  if (hostHealth !== null && hostHealth !== 'ok') return false;
  return !deliveryMissing({ eventsAppended, eventsDelivered });
}

/**
 * Derives the sample-based verdict fields. Growth and CPU stay null when there
 * is not enough data to know them; unknown values must never look like zero.
 */
export function summarizeSamples(samples) {
  const first = samples[0] ?? null;
  const last = samples.at(-1) ?? null;
  const elapsedHours = first !== null && last !== null ? (last.atMs - first.atMs) / 3_600_000 : 0;
  const cpuValues = samples.map((entry) => entry.cpuPercent);
  return {
    rssStartBytes: first?.rssBytes ?? null,
    rssEndBytes: last?.rssBytes ?? null,
    rssGrowthBytesPerHour: elapsedHours > 0
      ? Math.round((last.rssBytes - first.rssBytes) / elapsedHours)
      : null,
    avgCpuPercent: cpuValues.length === 0
      ? null
      : Number((cpuValues.reduce((sum, value) => sum + value, 0) / cpuValues.length).toFixed(2)),
    maxCpuPercent: cpuValues.length === 0 ? null : Number(Math.max(...cpuValues).toFixed(2)),
    openHandlesLast: last?.openHandles ?? null,
  };
}

export async function runSoak(options = {}) {
  const settings = { ...DEFAULTS, ...options };
  const durationMs = settings.seconds !== null
    ? settings.seconds * 1000
    : settings.hours * 3_600_000;
  const startedAtMs = Date.now();
  const workDir = await mkdtemp(join(tmpdir(), 'aidash-soak-'));
  const homeDir = join(workDir, 'home');
  const dataDir = join(workDir, 'data');
  const appData = join(workDir, 'appdata');
  const localAppData = join(workDir, 'localappdata');
  const xdgConfig = join(workDir, 'config');
  const csvPath = join(workDir, 'soak-samples.csv');
  const errors = [];
  const samples = [];
  const recordError = (scope, error) => {
    errors.push({ at: new Date().toISOString(), scope, message: describeError(error) });
    if (errors.length > 100) errors.shift();
  };

  const restoreEnvironment = isolateEnvironment({ homeDir, appData, localAppData, xdgConfig });
  const onUncaught = (error) => recordError('uncaughtException', error);
  const onUnhandledRejection = (reason) => recordError('unhandledRejection', reason);
  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onUnhandledRejection);

  const codexSessionId = randomUUID();
  const claudeSessionId = randomUUID();
  const generator = new SyntheticSessions({
    homeDir, codexSessionId, claudeSessionId, model: 'gpt-5-codex',
  });

  let app = null;
  let csvHandle = null;
  let histogram = null;
  let sampleTimer = null;
  let durationTimer = null;
  let sampleChain = Promise.resolve();
  let maxEventLoopLagMs = 0;
  let hostHealth = null;
  let eventsDelivered = null;
  let prevCpu = process.cpuUsage();
  let prevAt = performance.now();
  let requestStop = () => {};
  const stopRequested = new Promise((resolve) => { requestStop = resolve; });
  const onSignal = () => {
    console.error('[soak] stop requested; finishing the current sample');
    requestStop();
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    await generator.init(new Date(Date.now() - 60_000).toISOString());
    const isolationProblems = checkIsolatedSources({
      workDir, homeDir, resolvedHome: homedir(), paths: generator.paths,
    });
    if (isolationProblems.length > 0) {
      for (const problem of isolationProblems) recordError('isolation', new Error(problem));
      throw new Error(isolationProblems[0]);
    }
    await mkdir(dataDir, { recursive: true });
    await writeFile(
      join(dataDir, 'integrations.json'),
      `${JSON.stringify({ claude: { enabled: true }, codex: { enabled: true } }, null, 2)}\n`,
      'utf8',
    );
    csvHandle = await open(csvPath, 'w');
    await csvHandle.write(`${CSV_HEADER}\n`);

    const { buildApp } = await import('../../apps/host/src/app.js');
    app = await buildApp({ mode: 'live', dataDir, port: 0 });
    const address = await app.listenHost();
    console.error(`[soak] host listening at ${address}`);
    console.error(`[soak] synthetic sources: ${generator.paths.codexFile}`);
    console.error(`[soak]                     ${generator.paths.claudeFile}`);

    histogram = monitorEventLoopDelay({ resolution: 10 });
    histogram.enable();

    const sample = async () => {
      const rssBytes = process.memoryUsage().rss;
      const nowAt = performance.now();
      const elapsedMs = Math.max(1, nowAt - prevAt);
      const deltaCpu = process.cpuUsage(prevCpu);
      const cpuPercent = ((deltaCpu.user + deltaCpu.system) / 1000 / elapsedMs) * 100;
      prevCpu = process.cpuUsage();
      prevAt = nowAt;
      const lagMs = Number(histogram.max) / 1e6;
      histogram.reset();
      if (lagMs > maxEventLoopLagMs) maxEventLoopLagMs = lagMs;
      const resources = activeResourceCounts();
      const atMs = Date.now();
      samples.push({ atMs, rssBytes, cpuPercent, lagMs, openHandles: resources.total });
      await csvHandle.write([
        new Date(atMs).toISOString(),
        rssBytes,
        cpuPercent.toFixed(2),
        lagMs.toFixed(3),
        resources.total,
        resources.text,
        generator.appended,
      ].join(',') + '\n');
    };
    const queueSample = () => {
      sampleChain = sampleChain.then(sample).catch((error) => recordError('sample', error));
      return sampleChain;
    };

    const readDelivered = async () => {
      const response = await app.inject({ method: 'GET', url: '/api/v1/diagnostics' });
      return response.statusCode === 200 ? (response.json()?.ingestion?.delivered ?? null) : null;
    };
    // The first adapter poll can race the first append: when it seeds at EOF
    // after the append, the poll stays idle for 15 s. Keep appending and wait
    // for the host to prove ingestion before stopping the generator.
    const settleDelivery = async () => {
      if (generator.appended === 0) return;
      const deadline = Date.now() + DELIVERY_SETTLE_MS;
      let observed = null;
      while (Date.now() < deadline) {
        const delivered = await readDelivered();
        if (typeof delivered === 'number') observed = delivered;
        if (delivered !== null && delivered > 0) {
          eventsDelivered = delivered;
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, DELIVERY_POLL_MS));
      }
      eventsDelivered = mergeDelivered(eventsDelivered, observed);
      if (deliveryMissing({ eventsAppended: generator.appended, eventsDelivered })) {
        recordError('delivery', new Error(
          `host ingested no appended records within ${DELIVERY_SETTLE_MS} ms (appended=${generator.appended}, delivered=${observed ?? 'unknown'})`,
        ));
      }
    };

    generator.start({
      ratePerSecond: settings.rate,
      onError: (error) => recordError('generator', error),
    });
    await queueSample();
    console.error(`[soak] running for ${(durationMs / 1000).toFixed(1)} s, sampling every ${settings.sampleIntervalMs} ms`);

    sampleTimer = setInterval(queueSample, settings.sampleIntervalMs);
    sampleTimer.unref?.();
    await Promise.race([
      new Promise((resolve) => { durationTimer = setTimeout(resolve, durationMs); }),
      stopRequested,
    ]);
    if (durationTimer !== null) {
      clearTimeout(durationTimer);
      durationTimer = null;
    }
    await sampleChain;
    await settleDelivery();
    clearInterval(sampleTimer);
    sampleTimer = null;
    await generator.stop();
    await queueSample();

    // Read the host's own verdict while it is still open.
    const health = await app.inject({ method: 'GET', url: '/api/v1/health' });
    if (health.statusCode !== 200) recordError('health', new Error(`health endpoint returned ${health.statusCode}`));
    else hostHealth = health.json().status ?? null;
    // Keep the count proven by settleDelivery: a shape change or a stale zero
    // here must never erase a positive read.
    const diagnostics = await app.inject({ method: 'GET', url: '/api/v1/diagnostics' });
    if (diagnostics.statusCode === 200) {
      eventsDelivered = mergeDelivered(eventsDelivered, diagnostics.json()?.ingestion?.delivered ?? null);
    }
  } catch (error) {
    recordError('host', error);
  } finally {
    if (durationTimer !== null) clearTimeout(durationTimer);
    if (sampleTimer !== null) clearInterval(sampleTimer);
    await generator.stop().catch((error) => recordError('generator', error));
    if (histogram !== null) histogram.disable();
    process.off('uncaughtException', onUncaught);
    process.off('unhandledRejection', onUnhandledRejection);
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    if (app !== null) {
      try {
        await app.close();
      } catch (error) {
        recordError('close', error);
      }
    }
    if (csvHandle !== null) {
      try {
        await csvHandle.close();
      } catch (error) {
        recordError('csv', error);
      }
    }
    restoreEnvironment();
  }

  const verdict = {
    ok: computeVerdictOk({
      errors, eventsAppended: generator.appended, eventsDelivered, hostHealth,
    }),
    workDir,
    csvPath,
    startedAt: new Date(startedAtMs).toISOString(),
    finishedAt: new Date().toISOString(),
    durationSeconds: Number(((Date.now() - startedAtMs) / 1000).toFixed(1)),
    sampleIntervalMs: settings.sampleIntervalMs,
    samples: samples.length,
    eventsAppended: generator.appended,
    eventsDelivered,
    hostHealth,
    ...summarizeSamples(samples),
    maxEventLoopLagMs: Number(maxEventLoopLagMs.toFixed(3)),
    errors,
  };
  return verdict;
}

const isEntryPoint = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntryPoint) {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`[soak] ${describeError(error)}\n\n${usage()}`);
    process.exitCode = 2;
    options = null;
  }
  if (options?.help) {
    console.error(usage());
  } else if (options !== null) {
    const verdict = await runSoak(options);
    console.log(JSON.stringify(verdict));
    if (!verdict.ok) process.exitCode = 1;
  }
}
