import { mkdtempSync, rmSync } from 'node:fs';
import { EventEmitter, once } from 'node:events';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { DashboardSnapshot, PairBeginResponse, PairCompleteResponse, ServerMessage } from '@aidash/contracts';

interface NetworkAttempt {
  api: string;
  host: string;
}

const boundary = vi.hoisted(() => {
  const network: NetworkAttempt[] = [];
  const children: Array<{ command: string; args: string[] }> = [];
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

  function optionHost(options: Record<string, unknown>): string {
    const raw = typeof options.hostname === 'string'
      ? options.hostname
      : typeof options.host === 'string' ? options.host : 'localhost';
    return normalizeHost(raw);
  }

  function recordNetwork(api: string, host: unknown): void {
    network.push({ api, host: normalizeHost(host) });
  }

  function parseHttpTarget(args: unknown[]): string {
    const first = args[0];
    if (first instanceof URL) return normalizeHost(first.hostname);
    if (typeof first === 'string') {
      if (first.startsWith('http://') || first.startsWith('https://')) return normalizeHost(new URL(first).hostname);
      return optionHost((args[1] ?? {}) as Record<string, unknown>);
    }
    if (first !== null && typeof first === 'object') return optionHost(first as Record<string, unknown>);
    return 'localhost';
  }

  function parseNetTarget(args: unknown[]): string {
    const first = args[0];
    if (typeof first === 'number') return normalizeHost(typeof args[1] === 'string' ? args[1] : 'localhost');
    if (typeof first === 'string') return 'localhost';
    if (first !== null && typeof first === 'object') return optionHost(first as Record<string, unknown>);
    return 'localhost';
  }

  return { network, children, dgram, isLoopbackHost, recordNetwork, parseHttpTarget, parseNetTarget };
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
    throw blocked(command);
  }) as unknown as typeof actual.spawn;

  const exec = ((...args: unknown[]) => {
    const command = String(args[0] ?? '');
    boundary.children.push({ command, args: [] });
    throw blocked(command);
  }) as unknown as typeof actual.exec;

  const fork = ((...args: unknown[]) => {
    const command = String(args[0] ?? '');
    boundary.children.push({ command, args: Array.isArray(args[1]) ? (args[1] as unknown[]).map(String) : [] });
    throw blocked(command);
  }) as unknown as typeof actual.fork;

  return { ...actual, execFile, spawn, exec, fork };
});

vi.mock('node:net', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:net')>();
  const guard = (api: string, original: (...args: unknown[]) => unknown) => (...args: unknown[]) => {
    const host = boundary.parseNetTarget(args);
    boundary.recordNetwork(api, host);
    if (!boundary.isLoopbackHost(host)) throw new Error(`Blocked outbound ${api} to ${host}`);
    return original(...args);
  };
  return {
    ...actual,
    connect: guard('net.connect', actual.connect as unknown as (...args: unknown[]) => unknown) as unknown as typeof actual.connect,
    createConnection: guard(
      'net.createConnection', actual.createConnection as unknown as (...args: unknown[]) => unknown,
    ) as unknown as typeof actual.createConnection,
  };
});

vi.mock('node:tls', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:tls')>();
  const connect = ((...args: unknown[]) => {
    const host = boundary.parseNetTarget(args);
    boundary.recordNetwork('tls.connect', host);
    if (!boundary.isLoopbackHost(host)) throw new Error(`Blocked outbound tls.connect to ${host}`);
    return (actual.connect as (...callArgs: unknown[]) => unknown)(...args);
  }) as unknown as typeof actual.connect;
  return { ...actual, connect };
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
    const host = boundary.parseHttpTarget(args);
    boundary.recordNetwork(api, host);
    if (!boundary.isLoopbackHost(host)) throw new Error(`Blocked outbound ${api} to ${host}`);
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
    const host = boundary.parseHttpTarget(args);
    boundary.recordNetwork(api, host);
    if (!boundary.isLoopbackHost(host)) throw new Error(`Blocked outbound ${api} to ${host}`);
    return original(...args);
  };
  return {
    ...actual,
    request: guard('https.request', actual.request as unknown as (...args: unknown[]) => unknown) as unknown as typeof actual.request,
    get: guard('https.get', actual.get as unknown as (...args: unknown[]) => unknown) as unknown as typeof actual.get,
  };
});

vi.mock('../../src/settings/LanInterfaces.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/settings/LanInterfaces.js')>(),
  primaryLanAddress: async (): Promise<string | null> => LAN_ADDRESS,
  listLanInterfaces: () => [
    { name: 'Test LAN', address: LAN_ADDRESS, family: 'IPv4', netmask: '255.255.255.0', cidr: null, mac: '', virtual: false },
  ],
}));

import { buildApp } from '../../src/app.js';
import { SettingsService } from '../../src/settings/SettingsService.js';

const allowedOrigin = 'http://127.0.0.1:5173';
const LAN_ADDRESS = '192.168.1.10';
const LAN_CLIENT = '192.168.1.20';

interface FakeLanServer extends EventEmitter {
  listening: boolean;
  listen(options: { host: string; port: number }): FakeLanServer;
  close(callback?: () => void): FakeLanServer;
}

/** A LAN socket that reports listening without owning a real private address. */
function createFakeLanServer(): Server {
  const server = new EventEmitter() as FakeLanServer;
  server.listening = false;
  server.listen = () => {
    server.listening = true;
    server.emit('listening');
    return server;
  };
  server.close = (callback) => {
    server.listening = false;
    callback?.();
    return server;
  };
  return server as unknown as Server;
}

const sockets = new Set<WebSocket>();
let app: Awaited<ReturnType<typeof buildApp>>;
let base: string;
let dataDir: string;
let deviceToken: string;
let originalFetch: typeof fetch;
let settings: SettingsService;

beforeAll(async () => {
  originalFetch = globalThis.fetch;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === 'string'
      ? new URL(input)
      : input instanceof URL ? input : new URL(input.url);
    boundary.recordNetwork('fetch', url.hostname);
    if (!boundary.isLoopbackHost(url.hostname)) {
      return Promise.reject(new Error(`Blocked outbound fetch to ${url.host}`));
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  dataDir = mkdtempSync(join(tmpdir(), 'aidash-boundary-ws-'));
  settings = new SettingsService({ dataDir });
  await settings.update({ lanEnabled: true, lanInterface: LAN_ADDRESS });
  // Live mode with no integration enabled is inert, so the whole host state can be
  // compared before and after each payload without racing the demo source.
  app = await buildApp({
    allowedOrigins: [allowedOrigin], mode: 'live', settings, dataDir,
    port: 0, bindAddress: LAN_ADDRESS, createLanListener: createFakeLanServer,
  });
  // Start the LAN listener: pairing only advertises a confirmed listening socket.
  base = await app.listenHost();

  const invite = await app.inject({ method: 'POST', url: '/api/v1/pair/begin', payload: {} });
  expect(invite.statusCode).toBe(200);
  const invitation = invite.json<PairBeginResponse>();
  const pairingUrl = new URL(invitation.pairingUrl);
  const completion = await app.inject({
    method: 'POST', url: '/api/v1/pair/complete', remoteAddress: LAN_CLIENT,
    headers: { host: pairingUrl.host },
    payload: { code: pairingUrl.hash.slice(1), confirmationCode: invitation.code, deviceName: 'Tablet' },
  });
  expect(completion.statusCode).toBe(200);
  deviceToken = completion.json<PairCompleteResponse>().deviceToken;
});

afterEach(async () => {
  await Promise.all([...sockets].map(terminateSocket));
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await app?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

async function terminateSocket(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return;
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
  socket.once('error', () => {});
  socket.terminate();
  await closed;
}

function connect(authenticated: boolean): WebSocket {
  const protocols = authenticated ? ['aidash.v1', `token.${deviceToken}`] : ['aidash.v1'];
  const socket = new WebSocket(`${base.replace('http:', 'ws:')}/api/v1/stream`, protocols, { origin: base });
  sockets.add(socket);
  socket.once('close', () => sockets.delete(socket));
  return socket;
}

class Inbox {
  readonly messages: ServerMessage[] = [];
  private waiters: Array<() => void> = [];

  constructor(socket: WebSocket) {
    socket.on('message', (data) => {
      this.messages.push(JSON.parse(data.toString()) as ServerMessage);
      for (const wake of [...this.waiters]) wake();
    });
  }

  async next(predicate: (message: ServerMessage) => boolean, timeoutMs = 3000): Promise<ServerMessage> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.messages.find(predicate);
      if (found) return found;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('Timed out waiting for a stream message');
      await new Promise<void>((resolve, reject) => {
        let timer: NodeJS.Timeout;
        const wake = (): void => {
          clearTimeout(timer);
          this.waiters = this.waiters.filter((waiter) => waiter !== wake);
          resolve();
        };
        timer = setTimeout(() => {
          this.waiters = this.waiters.filter((waiter) => waiter !== wake);
          reject(new Error('Timed out waiting for a stream message'));
        }, remaining);
        this.waiters.push(wake);
      });
    }
  }
}

async function openWithHello(): Promise<{ socket: WebSocket; inbox: Inbox; snapshot: DashboardSnapshot }> {
  const socket = connect(true);
  await once(socket, 'open');
  expect(socket.protocol).toBe('aidash.v1');
  const inbox = new Inbox(socket);
  socket.send(JSON.stringify({ type: 'hello', workSessionId: null, lastHostSequence: null }));
  const hello = await inbox.next((message) => message.type === 'hello');
  expect(hello).toMatchObject({ type: 'hello', schemaVersion: 1 });
  const snapshotMessage = await inbox.next((message) => message.type === 'snapshot');
  if (snapshotMessage.type !== 'snapshot') throw new Error('expected a snapshot message');
  return { socket, inbox, snapshot: snapshotMessage.snapshot };
}

/** Deep copy of the complete host state, dropping only the snapshot wall-clock stamp. */
function stableState(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (key, nested) => (key === 'asOf' ? undefined : nested)));
}

async function hostState(): Promise<unknown> {
  const response = await app.inject('/api/v1/snapshot');
  expect(response.statusCode).toBe(200);
  return stableState(response.json<DashboardSnapshot>());
}

describe('realtime client message boundary', () => {
  it('accepts an authenticated hello and ack and keeps the stream open', async () => {
    const { socket, inbox, snapshot } = await openWithHello();
    const workSessionId = snapshot.workSession?.id ?? null;
    socket.send(JSON.stringify({ type: 'ack', workSessionId, hostSequence: 0 }));
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(socket.readyState).toBe(WebSocket.OPEN);
    expect(inbox.messages.some((message) => message.type === 'error')).toBe(false);
  });

  it('rejects an unauthenticated connection', async () => {
    // Toggle through the shared service: with the exemption off, an unauthenticated
    // PATCH could not restore it again.
    await settings.update({ allowLoopbackWithoutToken: false });
    try {
      const socket = connect(false);
      const status = await new Promise<number | undefined>((resolve, reject) => {
        socket.once('unexpected-response', (_request, response) => {
          response.socket.once('close', () => resolve(response.statusCode));
          response.resume();
        });
        socket.once('error', reject);
        socket.once('open', () => reject(new Error('Unexpected unauthenticated upgrade')));
      });
      expect(status).toBe(403);
      await terminateSocket(socket);
    } finally {
      await settings.update({ allowLoopbackWithoutToken: true });
    }
  });

  const commandTypes = [
    'send', 'reply', 'respond', 'approve', 'deny', 'cancel', 'kill',
    'resume', 'spawn', 'exec', 'dispatch', 'prompt', 'chat', 'inject',
  ];

  const payloads: Array<(workSessionId: string | null) => unknown> = [
    ...commandTypes.map((type) => (workSessionId: string | null) => ({
      type, workSessionId, agentId: 'demo:solo:agent:solo', text: 'run this command', approvalId: 'approval-1',
    })),
    (workSessionId: string | null) => ({ type: 'unknown-message', workSessionId }),
    () => ({ type: 'send', text: 'command without a work session' }),
  ];

  it('rejects every command-like payload without changing host state or emitting outbound effects', async () => {
    for (const [index, payload] of payloads.entries()) {
      const label = `command-like payload #${index}`;
      const { socket, inbox, snapshot } = await openWithHello();
      const before = await hostState();
      const closed = once(socket, 'close') as Promise<[number, Buffer]>;
      socket.send(JSON.stringify(payload(snapshot.workSession?.id ?? null)));
      const error = await inbox.next((message) => message.type === 'error');
      expect(error, label).toMatchObject({ type: 'error', code: 'invalid_message' });
      const [code] = await closed;
      expect(code, label).toBe(1008);
      const after = await hostState();
      expect(after, label).toEqual(before);
      await terminateSocket(socket);
    }

    // A loopback fetch proves the recorder is wired and its verdicts are not vacuous.
    expect((await fetch(`${base}/api/v1/health`)).status).toBe(200);
    expect(boundary.network).toContainEqual(expect.objectContaining({ api: 'fetch', host: '127.0.0.1' }));
    expect(boundary.network.filter((attempt) => !boundary.isLoopbackHost(attempt.host))).toEqual([]);
    expect(boundary.children).toEqual([]);
    expect(boundary.dgram).toEqual([]);
  });
});
