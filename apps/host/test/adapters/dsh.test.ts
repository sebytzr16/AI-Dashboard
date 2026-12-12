import { open, appendFile, link, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createDshAdapter } from '../../src/adapters/dsh/index.js';
import { dshRoots } from '../../src/adapters/dsh/paths.js';
import { cleanupTempDirs, eventsOfType, jsonLine, makeConnection, makeHome } from './support.js';

afterAll(cleanupTempDirs);

const BOUNDARY = '2026-11-28T09:00:00.000Z';

interface DshFixture {
  home: string;
  root: string;
}

async function makeRoot(prefix: string): Promise<DshFixture> {
  const home = await makeHome(prefix);
  const root = join(home, '.dsh');
  await mkdir(join(root, 'runs'), { recursive: true });
  await mkdir(join(root, 'jobs'), { recursive: true });
  return { home, root };
}

async function writeStart(root: string, job: string, startedAt: string): Promise<string> {
  const file = join(root, 'jobs', `${job}.start`);
  await writeFile(file, `${Date.parse(startedAt) / 1000}\n`, 'utf8');
  return file;
}

async function writeJobFile(root: string, job: string, extension: string, text: string): Promise<string> {
  const file = join(root, 'jobs', `${job}.${extension}`);
  await writeFile(file, text, 'utf8');
  return file;
}

async function appendRun(root: string, job: string, value: unknown): Promise<void> {
  await appendFile(join(root, 'runs', `${job}.jsonl`), jsonLine(value), 'utf8');
}

function line(job: string, type: string, timestamp: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { v: 1, ts: timestamp, job, type, ...extra };
}

describe('dshRoots', () => {
  it('uses DSH_HOME when set and otherwise the home directory', () => {
    expect(dshRoots({ home: join('/home', 'demo'), env: {} })).toEqual([join('/home', 'demo', '.dsh')]);
    expect(dshRoots({ env: { DSH_HOME: join('/opt', 'dsh') } })).toEqual([join('/opt', 'dsh')]);
  });
});

describe('DshAdapter', () => {
  it('detects a present and absent DSH home', async () => {
    const { home, root } = await makeRoot('dsh-detect');
    const adapter = createDshAdapter({ homeDir: home });
    const controller = new AbortController();
    expect(await adapter.detect(controller.signal)).toMatchObject({ detected: true, permissionRequired: false });

    const missing = createDshAdapter({ homeDir: join(home, 'elsewhere') });
    expect(await missing.detect(controller.signal)).toMatchObject({ detected: false, permissionRequired: false });

    await mkdir(join(home, 'empty', '.dsh'), { recursive: true });
    const emptyRoot = createDshAdapter({ homeDir: join(home, 'empty') });
    expect(await emptyRoot.detect(controller.signal)).toMatchObject({ detected: true });
    expect(root.endsWith('.dsh')).toBe(true);
  });

  it('reports one agent per job through its observed lifecycle', async () => {
    const { home, root } = await makeRoot('dsh-lifecycle');
    const adapter = createDshAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    const { options } = makeConnection({ startedAt: BOUNDARY });
    await adapter.connect(options);

    await writeStart(root, 'alpha', '2026-11-28T09:59:00.000Z');
    const initial = await adapter.collect();
    const started = eventsOfType(initial, 'agent.started');
    expect(started).toHaveLength(1);
    expect(started[0]?.payload).toMatchObject({
      status: 'unknown', name: 'alpha', provider: 'deepseek', activity: 'start file only',
    });

    await appendRun(root, 'alpha', line('alpha', 'job_start', '2026-11-28T10:00:00.000Z'));
    await appendRun(root, 'alpha', line('alpha', 'model_request_start', '2026-11-28T10:00:01.000Z', { model: 'deepseek-chat' }));
    await appendRun(root, 'alpha', line('alpha', 'turn_start', '2026-11-28T10:00:02.000Z', { turnNumber: 1 }));
    await appendRun(root, 'alpha', line('alpha', 'tool_queued', '2026-11-28T10:00:03.000Z', {
      toolName: 'Bash', toolCallId: 'call-1', turnNumber: 1,
    }));
    await appendRun(root, 'alpha', line('alpha', 'tool_completed', '2026-11-28T10:00:04.000Z', {
      toolName: 'Bash', toolCallId: 'call-1', turnNumber: 1, hadToolCalls: true,
    }));
    await appendRun(root, 'alpha', line('alpha', 'model_request_end', '2026-11-28T10:00:05.000Z', {
      model: 'deepseek-chat',
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1 },
    }));
    await appendRun(root, 'alpha', line('alpha', 'turn_end', '2026-11-28T10:00:06.000Z', { stopReason: 'end_turn' }));
    await appendRun(root, 'alpha', line('alpha', 'result', '2026-11-28T10:00:07.000Z'));
    await appendRun(root, 'alpha', line('alpha', 'job_end', '2026-11-28T10:00:08.000Z', { exit: 0 }));

    const events = await adapter.collect();
    const statuses = eventsOfType(events, 'agent.status').map((event) => event.payload.status);
    expect(statuses).toContain('active');
    expect(statuses).toContain('awaiting_tool');
    expect(statuses).toContain('idle');

    expect(eventsOfType(events, 'tool.started')).toHaveLength(1);
    expect(eventsOfType(events, 'tool.started')[0]?.payload).toMatchObject({ tool: 'Bash', invocationId: 'call-1' });
    expect(eventsOfType(events, 'tool.completed')).toHaveLength(1);

    const usage = eventsOfType(events, 'metric.usage');
    expect(usage).toHaveLength(1);
    expect(usage[0]?.payload).toMatchObject({
      usageMode: 'delta',
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 2,
      cacheWriteTokens: 1,
      reasoningTokens: null,
      model: 'deepseek-chat',
      provider: 'deepseek',
    });

    const stopped = eventsOfType(events, 'agent.stopped');
    expect(stopped).toHaveLength(1);
    expect(stopped[0]?.payload).toMatchObject({ status: 'completed', name: 'alpha', model: 'deepseek-chat' });

    for (const event of events) expect(event.containsSensitiveContent).toBe(false);

    const runtimeSessionId = started[0]?.runtimeSessionId;
    expect(runtimeSessionId).toBeDefined();
    const sessions = await adapter.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      id: runtimeSessionId,
      startedAt: '2026-11-28T09:59:00.000Z',
      endedAt: '2026-11-28T10:00:08.000Z',
    });
    expect(await adapter.getUsage(runtimeSessionId as string)).toMatchObject({
      usageMode: 'cumulative', inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1,
      reasoningTokens: null, model: 'deepseek-chat', provider: 'deepseek',
    });

    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(0);
  });

  it('marks a nonzero exit as failed and a zero exit as completed', async () => {
    const { home, root } = await makeRoot('dsh-exit');
    const adapter = createDshAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);

    await writeStart(root, 'failed-job', '2026-11-28T10:00:00.000Z');
    await writeJobFile(root, 'failed-job', 'exit', '2 120\n');
    await writeStart(root, 'done-job', '2026-11-28T10:00:00.000Z');
    await writeJobFile(root, 'done-job', 'exit', '0 120\n');

    const events = await adapter.collect();
    const stopped = eventsOfType(events, 'agent.stopped');
    expect(stopped).toHaveLength(2);
    const byName = new Map(stopped.map((event) => [event.payload.name, event.payload.status]));
    expect(byName.get('failed-job')).toBe('failed');
    expect(byName.get('done-job')).toBe('completed');

    const sessions = await adapter.listSessions();
    expect(sessions.every((session) => session.endedAt !== undefined)).toBe(true);
  });

  it('waits for a complete line and ignores unknown fields without publishing them', async () => {
    const { home, root } = await makeRoot('dsh-partial');
    const adapter = createDshAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);

    const secret = 'do not publish this prompt';
    const record = JSON.stringify(line('partial-job', 'turn_start', '2026-11-28T10:00:00.000Z', {
      unknownField: secret, nested: { prompt: secret },
    }));
    const split = Math.floor(record.length / 2);
    const runFile = join(root, 'runs', 'partial-job.jsonl');
    await writeFile(runFile, record.slice(0, split), 'utf8');

    const before = await adapter.collect();
    expect(eventsOfType(before, 'agent.started')).toHaveLength(0);
    expect(eventsOfType(before, 'agent.status')).toHaveLength(0);

    await appendFile(runFile, `${record.slice(split)}\n{ this is not json\n`, 'utf8');
    const after = await adapter.collect();
    const started = eventsOfType(after, 'agent.started');
    expect(started).toHaveLength(1);
    expect(started[0]?.payload).toMatchObject({ status: 'active', activity: 'turn started', name: 'partial-job' });
    expect(JSON.stringify(after)).not.toContain(secret);
    expect(adapter.getDiagnostics().invalidLines).toBeGreaterThan(0);
  });

  it('never opens .cmd or .log job files', async () => {
    const { home, root } = await makeRoot('dsh-no-prompt-files');
    await writeStart(root, 'safe-job', '2026-11-28T10:00:00.000Z');
    await writeJobFile(root, 'safe-job', 'exit', '0 10\n');
    await writeJobFile(root, 'safe-job', 'progress', '3\n');
    await writeJobFile(root, 'safe-job', 'cmd', 'secret command line');
    await writeJobFile(root, 'safe-job', 'log', 'secret prompt output');
    await appendRun(root, 'safe-job', line('safe-job', 'turn_start', '2026-11-28T10:00:01.000Z'));

    const opened: string[] = [];
    const openFn = async (filePath: string, flags: 'r'): Promise<FileHandle> => {
      opened.push(filePath);
      return open(filePath, flags);
    };
    const adapter = createDshAdapter({ homeDir: home, discoveryIntervalMs: 0, openFn });
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);
    await adapter.collect();

    expect(opened.some((filePath) => filePath.endsWith('.jsonl'))).toBe(true);
    expect(opened.some((filePath) => filePath.endsWith('.start'))).toBe(true);
    expect(opened.some((filePath) => filePath.endsWith('.exit'))).toBe(true);
    expect(opened.some((filePath) => filePath.endsWith('.progress'))).toBe(true);
    for (const filePath of opened) {
      expect(filePath.endsWith('.cmd')).toBe(false);
      expect(filePath.endsWith('.log')).toBe(false);
    }
  });

  it('keeps only the newest jobs and ignores ones older than a day', async () => {
    const { home, root } = await makeRoot('dsh-bounded');
    const base = Date.now() - 60 * 60 * 1000;
    await Promise.all(Array.from({ length: 6 }, async (_, index) => {
      const name = `job-${String(index).padStart(2, '0')}`;
      const file = await writeStart(root, name, '2026-11-28T10:00:00.000Z');
      const stamp = new Date(base + index * 1000);
      await utimes(file, stamp, stamp);
    }));
    const oldFile = await writeStart(root, 'old-job', '2026-11-27T10:00:00.000Z');
    const oldStamp = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await utimes(oldFile, oldStamp, oldStamp);

    const adapter = createDshAdapter({ homeDir: home, discoveryIntervalMs: 0, maxJobs: 4 });
    await adapter.connect(makeConnection({ startedAt: '2026-11-27T00:00:00.000Z' }).options);
    const events = await adapter.collect();
    const names = eventsOfType(events, 'agent.started').map((event) => event.payload.name);

    expect(adapter.getDiagnostics().jobs).toBe(4);
    expect(adapter.getDiagnostics().jobLimit).toBe(4);
    expect(adapter.getDiagnostics().oldJobsSkipped).toBe(1);
    expect(adapter.getDiagnostics().cappedJobsSkipped).toBe(2);
    expect(await adapter.listSessions()).toHaveLength(4);
    expect(names).toContain('job-05');
    expect(names).not.toContain('job-00');
    expect(names).not.toContain('old-job');
    // The production default remains the newest 64 jobs.
    expect(createDshAdapter({ homeDir: home }).getDiagnostics().jobLimit).toBe(64);
  }, 30_000);

  it('derives idle after the configured silence window', async () => {
    const { home, root } = await makeRoot('dsh-idle');
    const adapter = createDshAdapter({ homeDir: home, discoveryIntervalMs: 0, idleAfterMs: 1000 });
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);

    const silentAt = new Date(Date.now() - 5000).toISOString();
    await appendRun(root, 'quiet-job', line('quiet-job', 'turn_start', silentAt));
    const events = await adapter.collect();

    const idle = eventsOfType(events, 'agent.idle');
    expect(idle).toHaveLength(1);
    expect(idle[0]?.payload).toMatchObject({ status: 'idle', activity: 'no events', name: 'quiet-job' });
    expect(idle[0]?.quality).toBe('derived');
  });

  it('records a failed progress read and stays degraded despite other events', async () => {
    const { home, root } = await makeRoot('dsh-progress-failure');
    await writeStart(root, 'watch-job', '2026-11-28T10:00:00.000Z');
    await writeJobFile(root, 'watch-job', 'progress', '4\n');

    const openFn = async (filePath: string, flags: 'r'): Promise<FileHandle> => {
      if (filePath.endsWith('.progress')) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return open(filePath, flags);
    };
    const adapter = createDshAdapter({ homeDir: home, discoveryIntervalMs: 0, openFn });
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);

    const events = await adapter.collect();
    expect(eventsOfType(events, 'agent.started')).toHaveLength(1);
    expect(adapter.getDiagnostics().readFailures).toBeGreaterThan(0);
    expect(adapter.getHealth().status).toBe('degraded');
    expect(eventsOfType(events, 'adapter.health').some((event) => event.payload.status === 'degraded')).toBe(true);
  }, 30_000);

  it('retries a sidecar read after a transient failure', async () => {
    const { home, root } = await makeRoot('dsh-retry');
    await writeStart(root, 'retry-job', '2026-11-28T10:00:00.000Z');
    await writeJobFile(root, 'retry-job', 'exit', '0 12\n');

    let failExit = true;
    const openFn = async (filePath: string, flags: 'r'): Promise<FileHandle> => {
      if (failExit && filePath.endsWith('.exit')) {
        failExit = false;
        throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
      }
      return open(filePath, flags);
    };
    const adapter = createDshAdapter({ homeDir: home, discoveryIntervalMs: 0, openFn });
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);

    expect(eventsOfType(await adapter.collect(), 'agent.stopped')).toHaveLength(0);
    const second = await adapter.collect();
    const stopped = eventsOfType(second, 'agent.stopped');
    expect(stopped).toHaveLength(1);
    expect(stopped[0]?.payload).toMatchObject({ status: 'completed', name: 'retry-job' });
  }, 30_000);

  it('prunes sidecar state for jobs that leave the inventory', async () => {
    const { home, root } = await makeRoot('dsh-prune');
    const progress = await writeJobFile(root, 'gone-job', 'progress', '7\n');
    const adapter = createDshAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);

    await adapter.collect();
    expect(adapter.getDiagnostics().toolCallsReported).toBe(7);

    await rm(progress, { force: true });
    await adapter.collect();
    expect(adapter.getDiagnostics().toolCallsReported).toBe(0);
  }, 30_000);

  it('re-emits lifecycle and usage when an evicted job is observed again', async () => {
    const { home, root } = await makeRoot('dsh-revive');
    const start = await writeStart(root, 'revive-job', '2026-11-28T10:00:00.000Z');
    const run = join(root, 'runs', 'revive-job.jsonl');
    const turn = line('revive-job', 'turn_start', '2026-11-28T10:00:01.000Z', {
      usage: { inputTokens: 3, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
    await appendRun(root, 'revive-job', turn);

    const adapter = createDshAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);
    const first = await adapter.collect();
    expect(eventsOfType(first, 'agent.started')).toHaveLength(1);
    expect(eventsOfType(first, 'metric.usage')).toHaveLength(1);

    await rm(start, { force: true });
    await rm(run, { force: true });
    await adapter.collect();

    await writeStart(root, 'revive-job', '2026-11-28T10:00:00.000Z');
    await appendRun(root, 'revive-job', turn);
    const again = await adapter.collect();
    expect(eventsOfType(again, 'agent.started')).toHaveLength(1);
    expect(eventsOfType(again, 'metric.usage')).toHaveLength(1);
  }, 30_000);

  it('skips a sidecar that is hardlinked to a .cmd file', async () => {
    const { home, root } = await makeRoot('dsh-hardlink');
    const cmd = await writeJobFile(root, 'leak-job', 'cmd', 'secret command line');
    await link(cmd, join(root, 'jobs', 'leak-job.start'));

    const opened: string[] = [];
    const openFn = async (filePath: string, flags: 'r'): Promise<FileHandle> => {
      opened.push(filePath);
      return open(filePath, flags);
    };
    const adapter = createDshAdapter({ homeDir: home, discoveryIntervalMs: 0, openFn });
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);
    const events = await adapter.collect();

    expect(opened.some((filePath) => filePath.endsWith('.start'))).toBe(false);
    expect(eventsOfType(events, 'agent.started')).toHaveLength(0);
  }, 30_000);

  it('defers a job_end without an exit code to the .exit sidecar', async () => {
    const { home, root } = await makeRoot('dsh-jobend-null');
    await writeStart(root, 'crash-job', '2026-11-28T10:00:00.000Z');
    await writeJobFile(root, 'crash-job', 'exit', '2 30\n');
    await appendRun(root, 'crash-job', line('crash-job', 'job_end', '2026-11-28T10:00:05.000Z'));

    const adapter = createDshAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);
    const events = await adapter.collect();

    const stopped = eventsOfType(events, 'agent.stopped');
    expect(stopped).toHaveLength(1);
    expect(stopped[0]?.payload).toMatchObject({ status: 'failed', name: 'crash-job' });
  }, 30_000);

  it('ignores a run line that names a different job than its file', async () => {
    const { home, root } = await makeRoot('dsh-job-mismatch');
    const adapter = createDshAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);

    const usage = { inputTokens: 9, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0 };
    await appendRun(root, 'alpha', line('beta', 'turn_start', '2026-11-28T10:00:00.000Z', { turnNumber: 1, usage }));
    const events = await adapter.collect();

    expect(eventsOfType(events, 'agent.started')).toHaveLength(0);
    expect(eventsOfType(events, 'metric.usage')).toHaveLength(0);
    expect(await adapter.listSessions()).toHaveLength(0);
    expect(adapter.getDiagnostics().invalidLines).toBe(1);
  }, 30_000);

  it('skips an oversized sidecar once instead of retrying it every poll', async () => {
    const { home, root } = await makeRoot('dsh-oversized');
    await writeJobFile(root, 'big-job', 'start', 'x'.repeat(70 * 1024));

    const adapter = createDshAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);

    await adapter.collect();
    const failuresAfterFirst = adapter.getDiagnostics().readFailures;
    const second = await adapter.collect();

    expect(eventsOfType(second, 'adapter.health')).toHaveLength(0);
    expect(adapter.getDiagnostics().readFailures).toBe(failuresAfterFirst);
    expect(adapter.getDiagnostics().invalidLines).toBe(1);
  }, 30_000);

  it('keeps a denied source degraded even when other sources yield events', async () => {
    const home = await makeHome('dsh-root-denied');
    const root = join(home, '.dsh');
    await mkdir(join(root, 'jobs'), { recursive: true });
    // `runs` is a regular file, so listing it is denied while `jobs` stays readable.
    await writeFile(join(root, 'runs'), '', 'utf8');
    await writeStart(root, 'visible-job', '2026-11-28T10:00:00.000Z');

    const adapter = createDshAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);
    const events = await adapter.collect();

    expect(eventsOfType(events, 'agent.started')).toHaveLength(1);
    expect(adapter.getHealth().status).toBe('degraded');
  }, 30_000);

  it('does not parse or advertise an unsupported DSH envelope version', async () => {
    const { home, root } = await makeRoot('dsh-version');
    const adapter = createDshAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);

    await appendRun(root, 'version-job', line('version-job', 'turn_start', '2026-11-28T10:00:00.000Z', { v: 2 }));
    const unsupported = await adapter.collect();
    expect(eventsOfType(unsupported, 'agent.started')).toHaveLength(0);
    expect(adapter.getDiagnostics().sourceVersion).toBeNull();

    await appendRun(root, 'version-job', line('version-job', 'turn_start', '2026-11-28T10:00:01.000Z'));
    const supported = await adapter.collect();
    expect(eventsOfType(supported, 'agent.started')).toHaveLength(1);
    expect(adapter.getDiagnostics().sourceVersion).toBe('1');
  }, 30_000);

  it('counts distinct usage records that share a timestamp', async () => {
    const { home, root } = await makeRoot('dsh-usage-identity');
    const timestamp = '2026-11-28T10:00:00.000Z';
    await appendRun(root, 'usage-job', line('usage-job', 'turn_start', timestamp, {
      turnNumber: 1, usage: { inputTokens: 3, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    }));
    await appendRun(root, 'usage-job', line('usage-job', 'model_request_end', timestamp, {
      turnNumber: 2, usage: { inputTokens: 4, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
    }));

    const adapter = createDshAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);
    const events = await adapter.collect();

    expect(eventsOfType(events, 'metric.usage')).toHaveLength(2);
  }, 30_000);

  it('does not double count aggregate usage repeated on result', async () => {
    const { home, root } = await makeRoot('dsh-usage-aggregate');
    const usage = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1 };
    await appendRun(root, 'agg-job', line('agg-job', 'model_request_end', '2026-11-28T10:00:00.000Z', { usage }));
    await appendRun(root, 'agg-job', line('agg-job', 'result', '2026-11-28T10:00:02.000Z', { usage }));

    const adapter = createDshAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);
    const events = await adapter.collect();

    expect(eventsOfType(events, 'metric.usage')).toHaveLength(1);
    const runtimeSessionId = eventsOfType(events, 'agent.started')[0]?.runtimeSessionId as string;
    expect(await adapter.getUsage(runtimeSessionId)).toMatchObject({ inputTokens: 10, outputTokens: 5 });
  }, 30_000);
});
