import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { execFile as execFileMock, spawn as spawnMock } from 'node:child_process';
import { connect as netConnect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import type { DashboardSnapshot, Project, ServerMessage } from '@aidash/contracts';
import { GitWatcher } from '../../src/git/GitWatcher.js';

interface NetworkAttempt {
  api: string;
  host: string;
  port: number | null;
}

interface ChildAttempt {
  command: string;
  args: string[];
}

const boundary = vi.hoisted(() => {
  const network: NetworkAttempt[] = [];
  const children: ChildAttempt[] = [];
  const dgram: string[] = [];

  function splitHostPort(raw: string): string {
    if (raw.startsWith('[')) {
      const end = raw.indexOf(']');
      return end > 0 ? raw.slice(1, end) : raw;
    }
    return raw.split(':').length === 2 ? raw.replace(/:\d+$/, '') : raw;
  }

  function normalizeHost(host: unknown): string {
    const value = typeof host === 'string' && host.length > 0 ? host : 'localhost';
    return splitHostPort(value).replace(/^\[|\]$/g, '').toLowerCase();
  }

  /** Only real loopback destinations: 127.0.0.0/8, ::1 and IPv4-mapped loopback. */
  function isLoopbackHost(host: string): boolean {
    const value = normalizeHost(host);
    if (value === 'localhost' || value === '::1') return true;
    if (value.startsWith('::ffff:127.')) return true;
    const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
    return match !== null && match.slice(1).every((octet) => Number(octet) <= 255);
  }

  function optionPort(options: Record<string, unknown>): number | null {
    const raw = options.port;
    if (typeof raw === 'number') return raw;
    return typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : null;
  }

  /** Node's net/tls sockets connect to `host`; `hostname` is never the destination. */
  function optionHost(options: Record<string, unknown>): string {
    const raw = typeof options.host === 'string'
      ? options.host
      : typeof options.hostname === 'string' ? options.hostname : 'localhost';
    return normalizeHost(raw);
  }

  function recordNetwork(api: string, host: unknown, port: unknown): void {
    const parsedPort = typeof port === 'number' ? port : typeof port === 'string' && /^\d+$/.test(port) ? Number(port) : null;
    network.push({ api, host: normalizeHost(host), port: parsedPort });
  }

  function parseHttpTarget(args: unknown[]): { host: string; port: number | null } {
    const first = args[0];
    if (first instanceof URL) return { host: normalizeHost(first.hostname), port: first.port ? Number(first.port) : null };
    if (typeof first === 'string') {
      if (first.startsWith('http://') || first.startsWith('https://')) {
        const url = new URL(first);
        return { host: normalizeHost(url.hostname), port: url.port ? Number(url.port) : null };
      }
      const options = (args[1] ?? {}) as Record<string, unknown>;
      return { host: optionHost(options), port: optionPort(options) };
    }
    if (first !== null && typeof first === 'object') {
      const options = first as Record<string, unknown>;
      return { host: optionHost(options), port: optionPort(options) };
    }
    return { host: 'localhost', port: null };
  }

  function parseNetTarget(args: unknown[]): { host: string; port: number | null } | null {
    const first = args[0];
    if (typeof first === 'number') {
      return { host: normalizeHost(typeof args[1] === 'string' ? args[1] : 'localhost'), port: first };
    }
    if (typeof first === 'string') {
      // Node accepts a numeric string port with a separate host as well as a local
      // socket path, so a bare string is not always a local target.
      if (/^\d+$/.test(first)) {
        const port = Number(first);
        if (!Number.isInteger(port) || port < 0 || port > 65_535) return null;
        return { host: normalizeHost(typeof args[1] === 'string' ? args[1] : 'localhost'), port };
      }
      return { host: 'localhost', port: null };
    }
    if (first !== null && typeof first === 'object') {
      const options = first as Record<string, unknown>;
      const port = optionPort(options);
      if (port !== null) return { host: optionHost(options), port };
      // A path or fd target is local; an options object with no resolvable target is not.
      if (typeof options.path === 'string' || typeof options.fd === 'number') {
        return { host: 'localhost', port: null };
      }
      const host = typeof options.hostname === 'string'
        ? options.hostname : typeof options.host === 'string' ? options.host : null;
      return host === null ? null : { host: normalizeHost(host), port: null };
    }
    return null;
  }

  /** tls.connect's positional options are merged with port/host; options.host wins. */
  function parseTlsTarget(args: unknown[]): { host: string; port: number | null } | null {
    const first = args[0];
    if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) {
      const port = typeof first === 'number' ? first : Number(first);
      if (!Number.isInteger(port) || port < 0 || port > 65_535) return null;
      const positionalHost = typeof args[1] === 'string' ? { host: args[1] } : {};
      // tls.connect(port, host, options) lets the options object override the positional host.
      const options = typeof args[1] === 'object' && args[1] !== null
        ? args[1] as Record<string, unknown>
        : typeof args[2] === 'object' && args[2] !== null ? args[2] as Record<string, unknown> : {};
      const merged: Record<string, unknown> = { ...positionalHost, ...options };
      return { host: optionHost(merged), port };
    }
    // A non-numeric string is a local path target.
    if (typeof first === 'string') return { host: 'localhost', port: null };
    if (first !== null && typeof first === 'object') {
      const options = first as Record<string, unknown>;
      const port = optionPort(options);
      if (port !== null) return { host: optionHost(options), port };
      if (typeof options.path === 'string' || typeof options.fd === 'number') {
        return { host: 'localhost', port: null };
      }
      const host = typeof options.host === 'string'
        ? options.host : typeof options.hostname === 'string' ? options.hostname : null;
      return host === null ? null : { host: normalizeHost(host), port: null };
    }
    return null;
  }

  function baseName(command: string): string {
    const parts = command.replaceAll('\\', '/').split('/');
    return (parts[parts.length - 1] ?? '').toLowerCase();
  }

  /** Enumerated read-only Git forms only; an unlisted subcommand or argument fails. */
  const GIT_SAFETY = ['-c', 'core.fsmonitor=false', '-c', 'diff.external=', '-c', 'credential.helper='];

  function sameArgs(actual: readonly string[], expected: readonly string[]): boolean {
    return actual.length === expected.length && expected.every((value, index) => actual[index] === value);
  }

  function isReadOnlyGit(args: readonly string[]): boolean {
    if (args[0] !== '-C' || typeof args[1] !== 'string' || args[1].length === 0) return false;
    const rest = args.slice(2);
    if (!sameArgs(rest.slice(0, GIT_SAFETY.length), GIT_SAFETY)) return false;
    const form = rest.slice(GIT_SAFETY.length);
    return sameArgs(form, ['status', '--porcelain=v2', '--branch']) ||
      sameArgs(form, ['diff', '--numstat', '--no-ext-diff', '--no-textconv']) ||
      sameArgs(form, ['diff', '--numstat', '--cached', '--no-ext-diff', '--no-textconv']) ||
      sameArgs(form, ['worktree', 'list', '--porcelain']);
  }

  /** Any child-process call whose options enable a shell must be rejected. */
  function shellEnabled(args: unknown[]): boolean {
    return args.some((value) => {
      if (value === null || typeof value !== 'object') return false;
      const shell = (value as Record<string, unknown>).shell;
      return shell === true || (typeof shell === 'string' && shell.length > 0);
    });
  }

  function isAllowedCommand(command: string, args: readonly string[]): boolean {
    const name = baseName(command);
    if (name === 'git') return isReadOnlyGit(args);
    if (name === 'route' || name === 'route.exe') {
      const joined = args.join(' ');
      return joined === 'print -4' || joined === '-n get default';
    }
    if (name === 'nvidia-smi') {
      return args.length === 2 &&
        args[0] === '--query-gpu=utilization.gpu,memory.used' &&
        args[1] === '--format=csv,noheader,nounits';
    }
    return false;
  }

  return {
    network, children, dgram, isLoopbackHost, recordNetwork, parseHttpTarget, parseNetTarget, parseTlsTarget,
    isAllowedCommand, shellEnabled,
  };
});

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();

  function blocked(command: string): NodeJS.ErrnoException {
    const error = new Error(`Blocked outbound child process: ${command}`) as NodeJS.ErrnoException;
    error.code = 'EACCES';
    return error;
  }

  const execFile = ((...args: unknown[]) => {
    const command = String(args[0] ?? '');
    const argv = Array.isArray(args[1]) ? (args[1] as unknown[]).map(String) : [];
    boundary.children.push({ command, args: argv });
    if (!boundary.shellEnabled(args) && boundary.isAllowedCommand(command, argv)) {
      return (actual.execFile as (...callArgs: unknown[]) => unknown)(...args);
    }
    const callback = typeof args[2] === 'function' ? args[2] : args[3];
    if (typeof callback === 'function') {
      queueMicrotask(() => (callback as (error: Error, stdout: string, stderr: string) => void)(blocked(command), '', ''));
    }
    return null;
  }) as unknown as typeof actual.execFile;

  const spawn = ((...args: unknown[]) => {
    const command = String(args[0] ?? '');
    const argv = Array.isArray(args[1]) ? (args[1] as unknown[]).map(String) : [];
    boundary.children.push({ command, args: argv });
    if (boundary.shellEnabled(args) || !boundary.isAllowedCommand(command, argv)) throw blocked(command);
    return (actual.spawn as (...callArgs: unknown[]) => unknown)(...args);
  }) as unknown as typeof actual.spawn;

  const exec = ((...args: unknown[]) => {
    const command = String(args[0] ?? '');
    boundary.children.push({ command, args: [] });
    if (boundary.shellEnabled(args) || !boundary.isAllowedCommand(command, [])) throw blocked(command);
    return (actual.exec as (...callArgs: unknown[]) => unknown)(...args);
  }) as unknown as typeof actual.exec;

  const fork = ((...args: unknown[]) => {
    const command = String(args[0] ?? '');
    boundary.children.push({
      command, args: Array.isArray(args[1]) ? (args[1] as unknown[]).map(String) : [],
    });
    throw blocked(command);
  }) as unknown as typeof actual.fork;

  const execSync = ((...args: unknown[]) => {
    const command = String(args[0] ?? '');
    const argv = Array.isArray(args[1]) ? (args[1] as unknown[]).map(String) : [];
    boundary.children.push({ command, args: argv });
    if (boundary.shellEnabled(args) || !boundary.isAllowedCommand(command, argv)) throw blocked(command);
    return (actual.execSync as (...callArgs: unknown[]) => unknown)(...args);
  }) as unknown as typeof actual.execSync;

  const execFileSync = ((...args: unknown[]) => {
    const command = String(args[0] ?? '');
    const argv = Array.isArray(args[1]) ? (args[1] as unknown[]).map(String) : [];
    boundary.children.push({ command, args: argv });
    if (boundary.shellEnabled(args) || !boundary.isAllowedCommand(command, argv)) throw blocked(command);
    return (actual.execFileSync as (...callArgs: unknown[]) => unknown)(...args);
  }) as unknown as typeof actual.execFileSync;

  const spawnSync = ((...args: unknown[]) => {
    const command = String(args[0] ?? '');
    const argv = Array.isArray(args[1]) ? (args[1] as unknown[]).map(String) : [];
    boundary.children.push({ command, args: argv });
    if (boundary.shellEnabled(args) || !boundary.isAllowedCommand(command, argv)) throw blocked(command);
    return (actual.spawnSync as (...callArgs: unknown[]) => unknown)(...args);
  }) as unknown as typeof actual.spawnSync;
  return { ...actual, execFile, spawn, exec, fork, execSync, execFileSync, spawnSync };
});

vi.mock('node:net', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:net')>();
  const guard = (api: string, original: (...args: unknown[]) => unknown) => (...args: unknown[]) => {
    const target = boundary.parseNetTarget(args);
    if (target === null) throw new Error(`Blocked outbound ${api} with an unresolved target`);
    boundary.recordNetwork(api, target.host, target.port);
    if (!boundary.isLoopbackHost(target.host)) throw new Error(`Blocked outbound ${api} to ${target.host}`);
    return original(...args);
  };
  const socketConnect = (function socketConnect(this: unknown, ...args: unknown[]) {
    const target = boundary.parseNetTarget(args);
    if (target === null) throw new Error('Blocked outbound net.Socket.connect with an unresolved target');
    boundary.recordNetwork('net.Socket.connect', target.host, target.port);
    if (!boundary.isLoopbackHost(target.host)) throw new Error('Blocked outbound net.Socket.connect to ' + target.host);
    return (actual.Socket.prototype.connect as (...callArgs: unknown[]) => unknown).apply(this, args);
  }) as unknown as typeof actual.Socket.prototype.connect;
  return {
    ...actual,
    Socket: class GuardedSocket extends actual.Socket {
      connect(...args: unknown[]): this {
        return (socketConnect as (...callArgs: unknown[]) => unknown).apply(this, args) as this;
      }
    },
    connect: guard('net.connect', actual.connect as unknown as (...args: unknown[]) => unknown) as unknown as typeof actual.connect,
    createConnection: guard(
      'net.createConnection', actual.createConnection as unknown as (...args: unknown[]) => unknown,
    ) as unknown as typeof actual.createConnection,
  };
});

vi.mock('node:tls', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:tls')>();
  const connect = ((...args: unknown[]) => {
    const target = boundary.parseTlsTarget(args);
    if (target === null) throw new Error('Blocked outbound tls.connect with an unresolved target');
    boundary.recordNetwork('tls.connect', target.host, target.port);
    if (!boundary.isLoopbackHost(target.host)) throw new Error(`Blocked outbound tls.connect to ${target.host}`);
    return (actual.connect as (...callArgs: unknown[]) => unknown)(...args);
  }) as unknown as typeof actual.connect;
  const socketConnect = (function socketConnect(this: unknown, ...args: unknown[]) {
    const target = boundary.parseNetTarget(args);
    if (target === null) throw new Error('Blocked outbound tls.TLSSocket.connect with an unresolved target');
    boundary.recordNetwork('tls.TLSSocket.connect', target.host, target.port);
    if (!boundary.isLoopbackHost(target.host)) throw new Error('Blocked outbound tls.TLSSocket.connect to ' + target.host);
    return (actual.TLSSocket.prototype.connect as (...callArgs: unknown[]) => unknown).apply(this, args);
  }) as unknown as typeof actual.TLSSocket.prototype.connect;
  return { ...actual, TLSSocket: class GuardedTLSSocket extends actual.TLSSocket {
    connect(...args: unknown[]): this {
      return (socketConnect as (...callArgs: unknown[]) => unknown).apply(this, args) as this;
    }
  }, connect };
});

vi.mock('node:dgram', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dgram')>();
  const createSocket = ((...args: unknown[]) => {
    boundary.dgram.push(String(args[0] ?? ''));
    return (actual.createSocket as (...callArgs: unknown[]) => unknown)(...args);
  }) as unknown as typeof actual.createSocket;
  return { ...actual, createSocket };
});

vi.mock('node:http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:http')>();
  const guard = (api: string, original: (...args: unknown[]) => unknown) => (...args: unknown[]) => {
    const target = boundary.parseHttpTarget(args);
    boundary.recordNetwork(api, target.host, target.port);
    if (!boundary.isLoopbackHost(target.host)) throw new Error(`Blocked outbound ${api} to ${target.host}`);
    return original(...args);
  };
  return {
    ...actual,
    request: guard('http.request', actual.request as unknown as (...args: unknown[]) => unknown) as unknown as typeof actual.request,
    get: guard('http.get', actual.get as unknown as (...args: unknown[]) => unknown) as unknown as typeof actual.get,
  };
});

vi.mock('node:https', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:https')>();
  const guard = (api: string, original: (...args: unknown[]) => unknown) => (...args: unknown[]) => {
    const target = boundary.parseHttpTarget(args);
    boundary.recordNetwork(api, target.host, target.port);
    if (!boundary.isLoopbackHost(target.host)) throw new Error(`Blocked outbound ${api} to ${target.host}`);
    return original(...args);
  };
  return {
    ...actual,
    request: guard('https.request', actual.request as unknown as (...args: unknown[]) => unknown) as unknown as typeof actual.request,
    get: guard('https.get', actual.get as unknown as (...args: unknown[]) => unknown) as unknown as typeof actual.get,
  };
});

import { buildApp } from '../../src/app.js';

const allowedOrigin = 'http://127.0.0.1:5173';
const DEMO_RUN_MS = 3_000;

interface GetRoute {
  path: string;
  status: number;
}

/**
 * Every allowlisted GET route and the status it must answer. The conversation
 * paths are parameterized below with real ids from the running demo snapshot.
 * `/api/v1/stream` is a WebSocket upgrade route exercised over a real socket.
 */
const GET_ROUTES: ReadonlyArray<GetRoute> = [
  { path: '/api/v1/health', status: 200 },
  { path: '/api/v1/capabilities', status: 200 },
  { path: '/api/v1/snapshot', status: 200 },
  { path: '/api/v1/projects', status: 200 },
  { path: '/api/v1/events', status: 200 },
  { path: '/api/v1/metrics', status: 200 },
  { path: '/api/v1/integrations', status: 200 },
  { path: '/api/v1/conversations/:runtimeSessionId', status: 200 },
  { path: '/api/v1/agents/:agentId/conversation', status: 200 },
  { path: '/api/v1/work-sessions/current', status: 200 },
  { path: '/api/v1/settings', status: 200 },
  { path: '/api/v1/pair/devices', status: 200 },
];

let app: Awaited<ReturnType<typeof buildApp>>;
let base: string;
let dataDir: string;
let originalFetch: typeof fetch;
let inference: ReturnType<typeof createServer> | undefined;
let inferenceRequests = 0;

beforeAll(async () => {
  originalFetch = globalThis.fetch;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === 'string'
      ? new URL(input)
      : input instanceof URL ? input : new URL(input.url);
    boundary.recordNetwork('fetch', url.hostname, url.port === '' ? null : Number(url.port));
    if (!boundary.isLoopbackHost(url.hostname)) {
      return Promise.reject(new Error(`Blocked outbound fetch to ${url.host}`));
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  inference = createServer((_request, response) => {
    inferenceRequests += 1;
    response.statusCode = 503;
    response.end('inference is not available from the observer');
  });
  await new Promise<void>((resolve) => inference?.listen(0, '127.0.0.1', resolve));

  dataDir = mkdtempSync(join(tmpdir(), 'aidash-boundary-outbound-'));
  app = await buildApp({ allowedOrigins: [allowedOrigin], mode: 'demo', demoScenario: 'swarm20', dataDir });
  base = await app.listen({ host: '127.0.0.1', port: 0 });
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await app?.close();
  if (inference) {
    await new Promise<void>((resolve, reject) => inference?.close((error) => error ? reject(error) : resolve()));
  }
  rmSync(dataDir, { recursive: true, force: true });
});

async function exerciseStreamRoute(): Promise<void> {
  const socket = new WebSocket(
    `${base.replace('http:', 'ws:')}/api/v1/stream`, ['aidash.v1'], { origin: base },
  );
  try {
    await once(socket, 'open');
    expect(socket.protocol).toBe('aidash.v1');
    socket.send(JSON.stringify({ type: 'hello', workSessionId: null, lastHostSequence: null }));
    const hello = await new Promise<ServerMessage>((resolve, reject) => {
      socket.once('message', (data) => resolve(JSON.parse(data.toString()) as ServerMessage));
      socket.once('error', reject);
    });
    expect(hello).toMatchObject({ type: 'hello', schemaVersion: 1 });
  } finally {
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    socket.once('error', () => {});
    socket.terminate();
    await closed;
  }
}

describe('observer-only outbound boundary', () => {
  it('runs the swarm20 demo with no network egress, inference calls or unknown child processes', async () => {
    // Keep observing for the whole window: an agent can appear before later demo
    // ticks, so an early snapshot is not evidence that no traffic follows it.
    const deadline = Date.now() + DEMO_RUN_MS;
    let snapshot: DashboardSnapshot | null = null;
    let agent: DashboardSnapshot['agents'][number] | undefined;
    do {
      snapshot = (await app.inject('/api/v1/snapshot')).json<DashboardSnapshot>();
      agent = snapshot.agents[0];
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(100, remaining)));
    } while (true);
    if (!snapshot || !agent) throw new Error('demo scenario produced no agents to exercise the conversation routes');
    const health = await fetch(`${base}/api/v1/health`);
    expect(health.status).toBe(200);
    await health.json();

    const runtimeSessionId = agent.runtimeSessionIds[0];
    if (!runtimeSessionId) throw new Error('demo agent produced no runtime session to exercise the conversation route');

    for (const { path, status } of GET_ROUTES) {
      const url = path
        .replace(':agentId', encodeURIComponent(agent.id))
        .replace(':runtimeSessionId', encodeURIComponent(runtimeSessionId));
      const response = await app.inject({ method: 'GET', url });
      expect(response.statusCode, `${url} should answer ${status}`).toBe(status);
    }

    // /api/v1/stream only answers a WebSocket upgrade; exercise the allowlisted route for real.
    await exerciseStreamRoute();

    expect(inferenceRequests).toBe(0);
    // Prove the recorder is actually wired to the request path rather than passing vacuously.
    expect(boundary.network).toContainEqual(expect.objectContaining({ api: 'fetch', host: '127.0.0.1' }));
    if (process.platform === 'win32') {
      expect(boundary.children.some((attempt) => attempt.command.toLowerCase().endsWith('route.exe'))).toBe(true);
    }
    expect(boundary.network.filter((attempt) => !boundary.isLoopbackHost(attempt.host))).toEqual([]);
    expect(boundary.children.filter((attempt) => !boundary.isAllowedCommand(attempt.command, attempt.args))).toEqual([]);
    expect(boundary.dgram).toEqual([]);
  });

  it('lets the real Git watcher run only its hardened read-only forms', async () => {
    // The child-process mock cannot create the fixture repository, so use the real module.
    const realChildProcess = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    const directory = mkdtempSync(join(tmpdir(), 'aidash-boundary-git-'));
    // Isolate the fixture from the machine's Git configuration and disable hooks and
    // signing, so committing the fixture cannot execute anything outside the guard.
    const emptyGlobal = join(directory, 'empty.gitconfig');
    const hooksDir = join(directory, 'empty-hooks');
    writeFileSync(emptyGlobal, '');
    mkdirSync(hooksDir, { recursive: true });
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: emptyGlobal,
      GIT_TERMINAL_PROMPT: '0',
    };
    const git = (...args: string[]): void => {
      realChildProcess.execFileSync(
        'git',
        ['-c', `core.hooksPath=${hooksDir}`, '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args],
        { cwd: directory, stdio: 'pipe', env: gitEnv },
      );
    };
    let previousGlobal: string | undefined;
    try {
      git('init');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Test');
      writeFileSync(join(directory, 'file.txt'), 'first\n');
      // A cloned repository can only carry attributes; the driver lives in a user config.
      writeFileSync(join(directory, '.gitattributes'), '* filter=evil\n');
      git('add', '-A');
      git('commit', '-m', 'initial');
      git('branch', '-M', 'main');

      // Define a filter in a global config that the watcher must ignore, then leave a
      // worktree change behind so `git diff` would invoke it if global config were trusted.
      const marker = join(directory, 'filter-ran.txt');
      const evilGlobal = join(directory, 'evil-global.gitconfig');
      const filterCommand = `node -e "require('fs').appendFileSync('${marker.replaceAll('\\', '/')}','ran')"`;
      realChildProcess.execFileSync(
        'git', ['config', '--file', evilGlobal, 'filter.evil.clean', filterCommand], { env: gitEnv },
      );
      writeFileSync(join(directory, 'file.txt'), 'first\nsecond\n');
      previousGlobal = process.env.GIT_CONFIG_GLOBAL;
      process.env.GIT_CONFIG_GLOBAL = evilGlobal;

      const project: Project = {
        id: 'project-boundary', name: 'Fixture', rootPath: directory,
        provenance: { quality: 'exact', method: 'reported' },
      };
      const watcher = new GitWatcher({ minIntervalMs: 20, tickMs: 10, timeoutMs: 5_000 });
      const controller = new AbortController();
      const events: unknown[] = [];
      const stop = await watcher.start('ws-boundary', [project], (event) => { events.push(event); }, controller.signal);
      try {
        const deadline = Date.now() + 4_000;
        while (events.length === 0 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        stop();
        controller.abort();
      }

      expect(events.length).toBeGreaterThan(0);
      const gitAttempts = boundary.children.filter(
        (attempt) => ['git', 'git.exe'].includes(attempt.command.replaceAll('\\', '/').split('/').pop()?.toLowerCase() ?? ''),
      );
      expect(gitAttempts.length).toBeGreaterThan(0);
      expect(gitAttempts.filter((attempt) => !boundary.isAllowedCommand(attempt.command, attempt.args))).toEqual([]);
      // The watcher isolated global config, so the repository's filter attribute could not
      // invoke the globally configured helper.
      expect(existsSync(join(directory, 'filter-ran.txt'))).toBe(false);
    } finally {
      if (previousGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = previousGlobal;
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('outbound destination and shell normalization', () => {
  it('rejects net and tls destinations whose effective host is remote', () => {
    // Node connects to `host`; a loopback `hostname` must not mask a remote host.
    expect(() => netConnect(
      { host: 'remote.example', hostname: '127.0.0.1', port: 80 } as unknown as Parameters<typeof netConnect>[0],
    )).toThrow(/Blocked outbound/);
    // tls.connect(port, options) and tls.connect(port, host, options) merge their options.
    expect(() => tlsConnect(443, { host: 'remote.example' })).toThrow(/Blocked outbound/);
    expect(() => tlsConnect(443, '127.0.0.1', { host: 'remote.example' })).toThrow(/Blocked outbound/);
    boundary.network.length = 0;
  });

  it('rejects a shell-enabled async child process before calling the real API', async () => {
    const gitArgs = [
      '-C', process.cwd(), '-c', 'core.fsmonitor=false', '-c', 'diff.external=', '-c', 'credential.helper=',
      'status', '--porcelain=v2', '--branch',
    ];
    await new Promise<void>((resolve) => {
      execFileMock('git', gitArgs, { shell: true }, (error) => {
        expect(error).toBeTruthy();
        resolve();
      });
    });
    expect(() => spawnMock('git', gitArgs, { shell: true })).toThrow(/Blocked outbound/);
    boundary.children.length = 0;
  });
});
