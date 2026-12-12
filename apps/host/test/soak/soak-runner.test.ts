import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url));
const runnerPath = join(repoRoot, 'scripts', 'soak', 'run.mjs');

interface SoakVerdict {
  ok: boolean;
  workDir: string;
  csvPath: string;
  durationSeconds: number;
  samples: number;
  eventsAppended: number;
  eventsDelivered: number | null;
  rssGrowthBytesPerHour: number | null;
  maxEventLoopLagMs: number;
  openHandlesLast: number | null;
  errors: Array<{ scope: string; message: string }>;
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function runCli(args: readonly string[], timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', runnerPath, ...args], {
      cwd: repoRoot,
      env: { ...process.env, NODE_ENV: 'test' },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: `${stderr}${error.message}`, timedOut });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

describe('summarizeSamples', () => {
  it('reports unknown growth and CPU when no samples exist', async () => {
    const { summarizeSamples } = await import(runnerPath);
    const summary = summarizeSamples([]);
    expect(summary.rssStartBytes).toBeNull();
    expect(summary.rssEndBytes).toBeNull();
    expect(summary.rssGrowthBytesPerHour).toBeNull();
    expect(summary.avgCpuPercent).toBeNull();
    expect(summary.maxCpuPercent).toBeNull();
    expect(summary.openHandlesLast).toBeNull();
  });

  it('reports unknown growth from a single sample', async () => {
    const { summarizeSamples } = await import(runnerPath);
    const summary = summarizeSamples([
      { atMs: 1000, rssBytes: 100, cpuPercent: 5, lagMs: 0, openHandles: 3 },
    ]);
    expect(summary.rssGrowthBytesPerHour).toBeNull();
    expect(summary.avgCpuPercent).toBe(5);
    expect(summary.maxCpuPercent).toBe(5);
    expect(summary.openHandlesLast).toBe(3);
  });
});

describe('soak verdict', () => {
  it('fails when appended records were never delivered', async () => {
    const { computeVerdictOk } = await import(runnerPath);
    expect(computeVerdictOk({ errors: [], eventsAppended: 10, eventsDelivered: 0, hostHealth: 'ok' })).toBe(false);
    expect(computeVerdictOk({ errors: [], eventsAppended: 10, eventsDelivered: null, hostHealth: 'ok' })).toBe(false);
    expect(computeVerdictOk({ errors: [], eventsAppended: 10, eventsDelivered: 4, hostHealth: 'ok' })).toBe(true);
  });

  it('fails when the host reports degraded health or errors were recorded', async () => {
    const { computeVerdictOk } = await import(runnerPath);
    expect(computeVerdictOk({ errors: [], eventsAppended: 10, eventsDelivered: 4, hostHealth: 'degraded' })).toBe(false);
    expect(computeVerdictOk({ errors: [], eventsAppended: 0, eventsDelivered: null, hostHealth: 'ok' })).toBe(true);
    expect(computeVerdictOk({
      errors: [{ scope: 'delivery', message: 'no delivery' }], eventsAppended: 10, eventsDelivered: 4, hostHealth: 'ok',
    })).toBe(false);
  });

  it('keeps a proven delivery count when a later read regresses', async () => {
    const { mergeDelivered } = await import(runnerPath);
    expect(mergeDelivered(12, 0)).toBe(12);
    expect(mergeDelivered(12, null)).toBe(12);
    expect(mergeDelivered(12, 20)).toBe(20);
    expect(mergeDelivered(null, 0)).toBe(0);
    expect(mergeDelivered(null, null)).toBeNull();
  });

  it('flags missing delivery after the settle deadline', async () => {
    const { deliveryMissing } = await import(runnerPath);
    expect(deliveryMissing({ eventsAppended: 5, eventsDelivered: 0 })).toBe(true);
    expect(deliveryMissing({ eventsAppended: 5, eventsDelivered: null })).toBe(true);
    expect(deliveryMissing({ eventsAppended: 5, eventsDelivered: 1 })).toBe(false);
    expect(deliveryMissing({ eventsAppended: 0, eventsDelivered: null })).toBe(false);
  });

  it('redirects source-root environment overrides into the temp home', async () => {
    const { sourceRootEnvironment, isUnder } = await import(runnerPath);
    const home = 'C:/tmp/soak/home';
    const env = sourceRootEnvironment(home);
    expect(env.CODEX_HOME.endsWith('.codex')).toBe(true);
    expect(env.CLAUDE_CONFIG_DIR.endsWith('.claude')).toBe(true);
    expect(isUnder(home, env.CODEX_HOME)).toBe(true);
    expect(isUnder(home, env.CLAUDE_CONFIG_DIR)).toBe(true);
  });

  it('rejects a host home or synthetic path outside the soak work directory', async () => {
    const { checkIsolatedSources } = await import(runnerPath);
    const workDir = 'C:/tmp/soak';
    expect(checkIsolatedSources({
      workDir,
      homeDir: 'C:/tmp/soak/home',
      resolvedHome: 'C:/tmp/soak/home',
      paths: { codexFile: 'C:/tmp/soak/home/.codex/sessions/x.jsonl', claudeFile: 'C:/tmp/soak/home/.claude/projects/y.jsonl' },
    })).toEqual([]);
    expect(checkIsolatedSources({
      workDir,
      homeDir: 'C:/tmp/soak/home',
      resolvedHome: 'C:/Users/real',
      paths: { codexFile: 'C:/Users/real/.codex/sessions/x.jsonl', claudeFile: 'C:/tmp/soak/home/.claude/projects/y.jsonl' },
    }).length).toBeGreaterThan(0);
  });
});

describe('M4 soak runner', () => {
  it('runs a five-second soak and prints a CSV-backed JSON verdict', async () => {
    const result = await runCli(['--seconds', '5', '--sample-interval', '500'], 120_000);
    expect(result.timedOut, result.stderr).toBe(false);
    expect(result.code, result.stderr).toBe(0);

    const verdict = JSON.parse(result.stdout.trim()) as SoakVerdict;
    expect(verdict.ok, result.stderr).toBe(true);
    expect(verdict.samples).toBeGreaterThanOrEqual(Math.floor(5000 / 500) - 1);
    expect(verdict.durationSeconds).toBeGreaterThanOrEqual(4);
    expect(verdict.eventsAppended).toBeGreaterThan(0);
    expect(verdict.eventsDelivered).not.toBeNull();
    expect(verdict.eventsDelivered).toBeGreaterThan(0);
    expect(verdict.errors).toEqual([]);
    expect(Number.isFinite(verdict.rssGrowthBytesPerHour)).toBe(true);
    expect(verdict.maxEventLoopLagMs).toBeGreaterThanOrEqual(0);
    expect(verdict.openHandlesLast).toBeGreaterThan(0);

    expect(existsSync(verdict.csvPath)).toBe(true);
    const rows = readFileSync(verdict.csvPath, 'utf8').trim().split(/\r?\n/);
    expect(rows.length).toBeGreaterThanOrEqual(verdict.samples + 1);
    expect(rows[0]).toContain('rss_bytes');
    expect(rows[0]).toContain('cpu_percent');
    expect(rows[0]).toContain('event_loop_lag_ms');
    expect(rows[0]).toContain('open_handles');
    rmSync(verdict.workDir, { recursive: true, force: true });
  }, 150_000);
});
