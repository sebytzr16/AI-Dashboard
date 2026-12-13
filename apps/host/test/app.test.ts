import { mkdirSync, mkdtempSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { EventEmitter, once } from 'node:events';
import type { Server } from 'node:http';
import { createConnection, createServer as createTcpServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { DashboardSnapshot, PairBeginResponse, PairCompleteResponse, ServerMessage } from '@aidash/contracts';
import { buildApp } from '../src/app.js';
import { formatUrlHost } from '../src/auth/request.js';
import { listLanInterfaces, primaryLanAddress } from '../src/settings/LanInterfaces.js';
import { SettingsService } from '../src/settings/SettingsService.js';

const allowedOrigin = 'http://127.0.0.1:5173';
const LAN_ADDRESS = '192.168.1.10';
const LAN_CLIENT = '192.168.1.20';
const LAN_ULA = 'fd12:3456:789a::10';
let app: Awaited<ReturnType<typeof buildApp>>;
let base: string;
let dataDir: string;
let settings: SettingsService;
const sockets = new Set<WebSocket>();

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

vi.mock('../src/settings/LanInterfaces.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/settings/LanInterfaces.js')>(),
  primaryLanAddress: vi.fn(async (): Promise<string | null> => LAN_ADDRESS),
  listLanInterfaces: vi.fn(() => [
    { name: 'Test LAN', address: LAN_ADDRESS, family: 'IPv4', netmask: '255.255.255.0', cidr: null, mac: '', virtual: false },
    { name: 'Test LAN', address: LAN_ULA, family: 'IPv6', netmask: 'ffff:ffff:ffff:ffff::', cidr: null, mac: '', virtual: false },
  ]),
}));

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'aidash-app-'));
  settings = new SettingsService({ dataDir });
  await settings.update({ lanEnabled: true, lanInterface: LAN_ADDRESS });
  app = await buildApp({
    allowedOrigins: [allowedOrigin], mode: 'demo', demoScenario: 'solo', settings, dataDir,
    port: 0, bindAddress: LAN_ADDRESS, createLanListener: createFakeLanServer,
  });
  // Start the LAN listener too: pairing only advertises a confirmed listening socket.
  base = await app.listenHost();
});

afterEach(async () => {
  await Promise.all([...sockets].map(terminateSocket));
});

afterAll(async () => {
  await app?.close();
  removeDataDir(dataDir);
});

function removeDataDir(directory: string): void {
  for (const name of ['settings.json', 'devices.json']) rmSync(join(directory, name), { force: true });
  rmdirSync(directory);
}

async function terminateSocket(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return;
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
  // Aborting a still-pending handshake emits an error before close.
  socket.once('error', () => {});
  socket.terminate();
  await closed;
}

function connect(protocols: string[], origin?: string): WebSocket {
  const socket = new WebSocket(
    `${base.replace('http:', 'ws:')}/api/v1/stream`, protocols, origin === undefined ? {} : { origin },
  );
  sockets.add(socket);
  socket.once('close', () => sockets.delete(socket));
  return socket;
}

async function beginPairing(): Promise<PairBeginResponse> {
  const response = await app.inject({ method: 'POST', url: '/api/v1/pair/begin', payload: {} });
  expect(response.statusCode).toBe(200);
  return response.json<PairBeginResponse>();
}

async function completePairing(invitation: PairBeginResponse): Promise<PairCompleteResponse> {
  const url = new URL(invitation.pairingUrl);
  const response = await app.inject({
    method: 'POST', url: '/api/v1/pair/complete', remoteAddress: LAN_CLIENT, headers: { host: url.host },
    payload: { code: url.hash.slice(1), confirmationCode: invitation.code, deviceName: 'Tablet' },
  });
  expect(response.statusCode).toBe(200);
  return response.json<PairCompleteResponse>();
}

describe('loopback demo', () => {
  it('serves health and the seeded snapshot', async () => {
    const health = await fetch(`${base}/api/v1/health`);
    expect(health.status).toBe(200);
    expect(health.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await health.json()).toMatchObject({ status: 'ok', schemaVersion: 1 });
    const snapshot = await fetch(`${base}/api/v1/snapshot`);
    expect(snapshot.headers.get('cache-control')).toBe('no-store');
    const body = await snapshot.json() as DashboardSnapshot;
    expect(body.mode).toBe('demo');
    expect(body.workSession?.id).toEqual(expect.any(String));
    expect(body.agents).toHaveLength(1);
    expect(body.agents[0]).toMatchObject({ name: 'Codex demo agent' });
    expect(body.recentEvents.some((event) => event.type === 'agent.started')).toBe(true);
  });

  it('serves hello and the same snapshot by WebSocket', async () => {
    const socket = connect(['aidash.v1'], base);
    const messages = new Promise<ServerMessage[]>((resolve, reject) => {
      const received: ServerMessage[] = [];
      socket.once('error', reject);
      socket.on('message', (data) => {
        received.push(JSON.parse(data.toString()) as ServerMessage);
        if (received.length === 2) resolve(received);
      });
    });
    await once(socket, 'open');
    expect(socket.protocol).toBe('aidash.v1');
    socket.send(JSON.stringify({ type: 'hello', workSessionId: null, lastHostSequence: null }));
    const received = await messages;
    expect(received[0]).toMatchObject({ type: 'hello', schemaVersion: 1, throughHostSequence: expect.any(Number) });
    const snapshotMessage = received[1];
    if (snapshotMessage?.type !== 'snapshot') throw new Error('expected a snapshot message');
    expect(snapshotMessage.snapshot.mode).toBe('demo');
    expect(snapshotMessage.snapshot.recentEvents.some((event) => event.type === 'agent.started')).toBe(true);
    const closed = once(socket, 'close');
    socket.close();
    await closed;
  });

  it('rejects a foreign Origin', async () => {
    const response = await fetch(`${base}/api/v1/snapshot`, { headers: { origin: 'https://foreign.example' } });
    expect(response.status).toBe(403);
    await response.json();
  });

  it('rejects DNS rebinding Host headers on authenticated and public routes', async () => {
    for (const url of ['/api/v1/snapshot', '/api/v1/health', '/api/v1/pair/complete']) {
      const response = await app.inject({
        method: url.endsWith('complete') ? 'POST' : 'GET', url,
        headers: { host: '127.rebind.example:4317' },
      });
      expect(response.statusCode).toBe(403);
    }
  });

  it('requires the subprotocol and exact Origin on real tokenless upgrades', async () => {
    const addresses = [
      { protocols: ['other'], origin: base },
      { protocols: ['aidash.v1'], origin: undefined },
      { protocols: ['aidash.v1'], origin: base.replace('http:', 'https:') },
      { protocols: ['aidash.v1'], origin: allowedOrigin },
    ];
    for (const { protocols, origin } of addresses) {
      const socket = connect(protocols, origin);
      const status = new Promise<number | undefined>((resolve, reject) => {
        socket.once('unexpected-response', (_request, response) => {
          response.socket.once('close', () => resolve(response.statusCode));
          response.resume();
        });
        socket.once('error', reject);
        socket.once('open', () => reject(new Error('Unexpected upgrade')));
      });
      expect(await status).toBe(403);
      await terminateSocket(socket);
    }
  });

  it('uses live loopback settings while pairing completion stays public', async () => {
    const invitation = await beginPairing();
    expect(new URL(invitation.pairingUrl).host).toBe(`${LAN_ADDRESS}:${new URL(base).port}`);
    const patch = await app.inject({
      method: 'PATCH', url: '/api/v1/settings', payload: { allowLoopbackWithoutToken: false },
    });
    expect(patch.statusCode).toBe(200);
    try {
      expect((await app.inject('/api/v1/snapshot')).statusCode).toBe(401);
      const privateRoute = await app.inject('/api/v1/conversations/runtime-1?limit=1');
      expect(privateRoute.statusCode).toBe(401);
      expect(privateRoute.headers['cache-control']).toBe('no-store');
      expect((await app.inject('/api/v1/health?probe=1')).statusCode).toBe(200);
      expect((await app.inject({ method: 'POST', url: '/api/v1/work-sessions/start', payload: {} })).statusCode).toBe(401);
      const paired = await completePairing(invitation);
      const response = await app.inject({
        url: '/api/v1/snapshot', remoteAddress: LAN_CLIENT,
        headers: { host: new URL(invitation.pairingUrl).host, authorization: `Bearer ${paired.deviceToken}` },
      });
      expect(response.statusCode).toBe(200);
    } finally {
      await settings.update({ allowLoopbackWithoutToken: true });
    }
  });

  it('serves capabilities from live settings with no caching', async () => {
    const initial = await app.inject('/api/v1/capabilities');
    expect(initial.headers['cache-control']).toBe('no-store');
    const original = settings.read().resourceSampling;
    try {
      const patch = await app.inject({
        method: 'PATCH', url: '/api/v1/settings', payload: { resourceSampling: !original },
      });
      expect(patch.statusCode).toBe(200);
      const updated = await app.inject('/api/v1/capabilities');
      expect(updated.headers['cache-control']).toBe('no-store');
      expect(updated.json()).toMatchObject({ resourceSampling: !original });
    } finally {
      await settings.update({ resourceSampling: original });
    }
  });

  it('reports a pending restart when turning LAN off while it is active', async () => {
    try {
      const patch = await app.inject({ method: 'PATCH', url: '/api/v1/settings', payload: { lanEnabled: false } });
      expect(patch.statusCode).toBe(200);
      expect(patch.json()).toMatchObject({ lanEnabled: false, restartRequired: true });
      expect((await app.inject('/api/v1/capabilities')).json()).toMatchObject({ lan: true });
    } finally {
      await settings.update({ lanEnabled: true });
    }
  });

  it('closes only the affected device sockets on token rotation and revocation', async () => {
    const device = await completePairing(await beginPairing());
    const local = connect(['aidash.v1'], base);
    const original = connect(['aidash.v1', `token.${device.deviceToken}`]);
    await Promise.all([once(local, 'open'), once(original, 'open')]);
    const originalClosed = once(original, 'close');
    const rotated = await app.inject({
      method: 'POST', url: '/api/v1/pair/rotate', payload: { deviceId: device.deviceId },
    });
    expect(rotated.statusCode).toBe(200);
    await originalClosed;
    expect(local.readyState).toBe(WebSocket.OPEN);
    const stale = await app.inject({
      url: '/api/v1/snapshot', headers: { authorization: `Bearer ${device.deviceToken}` },
    });
    expect(stale.statusCode).toBe(401);
    const current = connect(['aidash.v1', `token.${rotated.json<PairCompleteResponse>().deviceToken}`]);
    await once(current, 'open');
    const currentClosed = once(current, 'close');
    const revoked = await app.inject({
      method: 'POST', url: '/api/v1/pair/revoke', payload: { deviceId: device.deviceId },
    });
    expect(revoked.statusCode).toBe(200);
    await currentClosed;
    expect(local.readyState).toBe(WebSocket.OPEN);
    const localClosed = once(local, 'close');
    local.close();
    await localClosed;
  });

  it('denies sensitive operations to paired devices and lets them end a session', async () => {
    const invite = await beginPairing();
    const { deviceToken } = await completePairing(invite);
    const headers = { host: new URL(invite.pairingUrl).host, authorization: `Bearer ${deviceToken}` };
    for (const [url, payload] of [
      ['/api/v1/settings', { lanEnabled: false }],
      ['/api/v1/integrations/connect', { integrationId: 'codex', approved: true }],
      ['/api/v1/work-sessions/start', { captureContent: true }],
      ['/api/v1/pair/begin', {}],
    ] as const) {
      const denied = await app.inject({
        method: url.endsWith('/settings') ? 'PATCH' : 'POST', url, payload, headers, remoteAddress: LAN_CLIENT,
      });
      expect(denied.statusCode).toBe(403);
      expect(denied.json()).toMatchObject({ code: 'loopback_only' });
    }
    const current = await app.inject('/api/v1/work-sessions/current');
    const sessionId = (current.json() as { workSession: { id: string } }).workSession.id;
    const local = connect(['aidash.v1'], base);
    const device = connect(['aidash.v1', `token.${deviceToken}`]);
    await Promise.all([once(local, 'open'), once(device, 'open')]);
    const closed = Promise.all([once(local, 'close'), once(device, 'close')]);
    const sessionClosed = once(device, 'message');
    const ended = await app.inject({
      method: 'POST', url: '/api/v1/work-sessions/end', remoteAddress: LAN_CLIENT, headers,
      payload: { confirm: 'DELETE', workSessionId: sessionId },
    });
    expect(ended.statusCode).toBe(200);
    const [notice] = await sessionClosed;
    expect(JSON.parse(String(notice))).toMatchObject({ type: 'session.closed', workSessionId: sessionId });
    await closed;
    const snapshot = await app.inject({ url: '/api/v1/snapshot', remoteAddress: LAN_CLIENT, headers });
    expect(snapshot.json<DashboardSnapshot>()).toMatchObject({ workSession: null, recentEvents: [] });
  });

  it('reports integration source roots only to loopback callers', async () => {
    const loopback = await app.inject('/api/v1/integrations');
    expect(loopback.statusCode).toBe(200);
    expect(loopback.json()).toHaveProperty('sourceRoots');

    const invite = await beginPairing();
    const { deviceToken } = await completePairing(invite);
    const lan = await app.inject({
      url: '/api/v1/integrations',
      remoteAddress: LAN_CLIENT,
      headers: { host: new URL(invite.pairingUrl).host, authorization: `Bearer ${deviceToken}` },
    });
    expect(lan.statusCode).toBe(200);
    expect(lan.json()).not.toHaveProperty('sourceRoots');
  });

  it('returns a stable generic error for malformed JSON', async () => {
    const response = await app.inject({
      method: 'PATCH', url: '/api/v1/settings', headers: { 'content-type': 'application/json' },
      payload: '{"privateField": /private/path}',
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ code: 'invalid_request', message: 'Request is invalid' });
  });
});

it('blocks framing of the dashboard, SPA fallback and static assets', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'aidash-static-'));
  const staticRoot = join(directory, 'dashboard');
  mkdirSync(staticRoot);
  const index = join(staticRoot, 'index.html');
  const script = join(staticRoot, 'app.js');
  const outside = join(directory, 'outside-secret.txt');
  writeFileSync(index, '<!doctype html><title>Dashboard</title>');
  writeFileSync(script, 'void 0;');
  writeFileSync(outside, 'outside-static-secret');
  let host: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    host = await buildApp({ mode: 'demo', dataDir: directory, staticRoot });
    for (const url of ['/', '/settings', '/app.js']) {
      const response = await host.inject(url);
      expect(response.statusCode).toBe(200);
      expect(response.headers).toMatchObject({
        'x-frame-options': 'DENY',
        'content-security-policy': "frame-ancestors 'none'",
        'x-content-type-options': 'nosniff',
      });
    }
    const api = await host.inject('/api/v1/health');
    expect(api.statusCode).toBe(200);
    expect(api.headers['x-frame-options']).toBeUndefined();
    for (const url of [
      '/../outside-secret.txt',
      '/..%2foutside-secret.txt',
      '/%2e%2e%2foutside-secret.txt',
      '/..%5coutside-secret.txt',
    ]) {
      const traversal = await host.inject(url);
      expect(traversal.body).not.toContain('outside-static-secret');
      expect(traversal.statusCode).not.toBe(500);
      if (traversal.statusCode === 200) expect(traversal.body).toContain('<title>Dashboard</title>');
    }
  } finally {
    await host?.close();
    rmSync(index, { force: true });
    rmSync(script, { force: true });
    rmSync(outside, { force: true });
    rmdirSync(staticRoot);
    removeDataDir(directory);
  }
});

it('closes an active stream and a stalled HTTP connection during host shutdown', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'aidash-shutdown-'));
  const host = await buildApp({ mode: 'demo', dataDir: directory, port: 0, bindAddress: null });
  const address = await host.listenHost();
  const url = new URL(address);
  const stream = new WebSocket(address.replace('http:', 'ws:') + '/api/v1/stream', ['aidash.v1'], { origin: address });
  const stalled = createConnection({ host: url.hostname, port: Number(url.port) });
  let shutdown: Promise<void> | undefined;
  try {
    await Promise.all([once(stream, 'open'), once(stalled, 'connect')]);
    stalled.write('GET /api/v1/health HTTP/1.1\r\n');
    // Destroying a TCP connection with a partial request can reset it on Windows.
    stalled.on('error', () => {});
    const stalledClosed = new Promise<void>((resolve) => stalled.once('close', () => resolve()));
    const closed = Promise.all([once(stream, 'close'), stalledClosed]);
    shutdown = host.close();
    await Promise.all([shutdown, closed]);
  } finally {
    stalled.destroy();
    await terminateSocket(stream);
    await (shutdown ?? host.close());
    removeDataDir(directory);
  }
});

it('reports LAN unavailable when a saved Automatic selection cannot be resolved at startup', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'aidash-lan-unavailable-'));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  let host: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    await new SettingsService({ dataDir: directory }).update({ lanEnabled: true });
    vi.mocked(primaryLanAddress).mockResolvedValue(null);
    host = await buildApp({ mode: 'demo', dataDir: directory });

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no LAN listener address resolved at startup'));
    expect((await host.inject('/api/v1/health')).json()).not.toHaveProperty('lanAvailable');
    expect((await host.inject('/api/v1/capabilities')).json()).toMatchObject({ lan: false });
    expect((await host.inject('/api/v1/settings')).json()).toMatchObject({
      lanEnabled: true, lanResolvable: false, automaticLanAddress: null, restartRequired: false,
    });
    const pairing = await host.inject({ method: 'POST', url: '/api/v1/pair/begin', payload: {} });
    expect(pairing.statusCode).toBe(409);
    expect(pairing.json()).toMatchObject({
      code: 'lan_unavailable', message: expect.stringContaining('restart the host with an available LAN interface'),
    });
  } finally {
    warn.mockRestore();
    vi.mocked(primaryLanAddress).mockResolvedValue(LAN_ADDRESS);
    await host?.close();
    removeDataDir(directory);
  }
});

it('starts loopback when LAN interface enumeration throws', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'aidash-enum-failed-'));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.mocked(listLanInterfaces).mockImplementationOnce(() => {
    throw new Error('enumeration failed');
  });
  const host = await buildApp({ mode: 'demo', dataDir: directory, port: 0, bindAddress: null });
  try {
    const address = await host.listenHost();
    const health = await fetch(`${address}/api/v1/health`);
    expect(health.status).toBe(200);
    expect(warn).toHaveBeenCalled();
    expect((await host.inject('/api/v1/settings')).statusCode).toBe(200);
  } finally {
    warn.mockRestore();
    await host.close();
    removeDataDir(directory);
  }
});

it('reports a real LAN bind failure through settings while loopback stays reachable', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'aidash-lan-failed-'));
  const lanSettings = new SettingsService({ dataDir: directory });
  let host: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    // The mocked LAN address is not bound on this machine, so the real bind fails.
    await lanSettings.update({ lanEnabled: true, lanInterface: LAN_ADDRESS });
    host = await buildApp({ mode: 'demo', dataDir: directory, settings: lanSettings, port: 0 });
    const address = await host.listenHost();

    const health = await fetch(`${address}/api/v1/health`);
    expect(health.status).toBe(200);
    expect((await host.inject('/api/v1/capabilities')).json()).toMatchObject({ lan: false });

    const settingsBody = (await host.inject('/api/v1/settings')).json();
    expect(settingsBody.listeners).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'loopback', state: 'listening' }),
      expect.objectContaining({
        kind: 'lan', state: 'failed', error: 'EADDRNOTAVAIL', appliedInterface: null, appliedAddress: null,
        savedInterface: 'Test LAN',
      }),
    ]));
  } finally {
    await host?.close();
    removeDataDir(directory);
  }
});

it('reports a failed loopback bind with its socket error code', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'aidash-loopback-failed-'));
  const blocker = createTcpServer();
  await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const port = (blocker.address() as AddressInfo).port;
  const host = await buildApp({ mode: 'demo', dataDir: directory, port, bindAddress: null });
  try {
    await expect(host.listenHost()).rejects.toThrow();
    const listeners = (await host.inject('/api/v1/settings')).json().listeners;
    expect(listeners).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'loopback', state: 'failed', error: 'EADDRINUSE' }),
    ]));
  } finally {
    await host.close();
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
    removeDataDir(directory);
  }
});

it.each([false, true])('gates Vite origins on dev=%s and refuses pairing without LAN', async (dev) => {
  const directory = mkdtempSync(join(tmpdir(), 'aidash-dev-origins-'));
  const host = await buildApp({ mode: 'demo', dataDir: directory, dev, bindAddress: null });
  try {
    for (const origin of [allowedOrigin, 'http://localhost:5173', 'http://127.0.0.1:4317']) {
      const response = await host.inject({
        url: '/api/v1/settings', headers: { host: '127.0.0.1:4317', origin },
      });
      expect(response.statusCode).toBe(dev || origin.endsWith(':4317') ? 200 : 403);
      expect(response.headers['x-content-type-options']).toBe('nosniff');
    }
    const begin = await host.inject({ method: 'POST', url: '/api/v1/pair/begin', payload: {} });
    expect(begin.statusCode).toBe(409);
    expect(begin.json()).toMatchObject({ code: 'lan_unavailable' });
    expect(begin.json()).not.toHaveProperty('pairingUrl');
  } finally {
    await host.close();
    removeDataDir(directory);
  }
});

it('does not advertise a startup LAN candidate before the LAN socket binds', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'aidash-lan-prebind-'));
  const host = await buildApp({ mode: 'demo', dataDir: directory, bindAddress: LAN_ADDRESS });
  try {
    // The candidate is assigned to an interface but not yet listening.
    expect((await host.inject('/api/v1/capabilities')).json()).toMatchObject({ lan: false });
    const begin = await host.inject({ method: 'POST', url: '/api/v1/pair/begin', payload: {} });
    expect(begin.statusCode).toBe(409);
    expect(begin.json()).toMatchObject({ code: 'lan_unavailable' });
    expect(begin.json()).not.toHaveProperty('pairingUrl');
  } finally {
    await host.close();
    removeDataDir(directory);
  }
});

it('validates the configured LAN Host header', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'aidash-lan-host-'));
  const lanSettings = new SettingsService({ dataDir: directory });
  let host: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    await lanSettings.update({ lanEnabled: true, lanInterface: LAN_ADDRESS });
    host = await buildApp({
      mode: 'demo', dataDir: directory, settings: lanSettings,
      port: 0, bindAddress: LAN_ADDRESS, createLanListener: createFakeLanServer,
    });
    // Host validation follows the confirmed listening socket, so start it first.
    const base = await host.listenHost();
    const port = new URL(base).port;
    const request = { url: '/api/v1/health', remoteAddress: LAN_CLIENT };
    const allowed = await host.inject({ ...request, headers: { host: `${formatUrlHost(LAN_ADDRESS)}:${port}` } });
    expect(allowed.statusCode).toBe(200);
    expect(Object.keys(allowed.json()).sort()).toEqual(['schemaVersion', 'status', 'version']);
    for (const rejectedHost of [`127.0.0.1:${port}`, `${formatUrlHost(LAN_CLIENT)}:${port}`]) {
      const rejected = await host.inject({ ...request, headers: { host: rejectedHost } });
      expect(rejected.statusCode).toBe(403);
    }
  } finally {
    await host?.close();
    removeDataDir(directory);
  }
});

it('serves the pairing URL on the bound LAN interface', async (context) => {
  const { listLanInterfaces } = await vi.importActual<typeof import('../src/settings/LanInterfaces.js')>(
    '../src/settings/LanInterfaces.js',
  );
  const localLan = listLanInterfaces().find(({ family, virtual }) => family === 'IPv4' && !virtual)?.address;
  if (!localLan) {
    context.skip();
    return;
  }
  const directory = mkdtempSync(join(tmpdir(), 'aidash-listen-'));
  const host = await buildApp({ mode: 'demo', dataDir: directory, port: 0, bindAddress: localLan });
  let shutdown: Promise<void> | undefined;
  try {
    const address = await host.listenHost();
    const response = await fetch(`${address}/api/v1/pair/begin`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    expect(response.status).toBe(200);
    const { pairingUrl, code } = await response.json() as PairBeginResponse;
    const url = new URL(pairingUrl);
    expect(url.hostname).toBe(new URL(`http://${formatUrlHost(localLan)}`).hostname);
    expect(url.port).toBe(new URL(address).port);
    const paired = await fetch(new URL('/api/v1/pair/complete', url), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: url.hash.slice(1), confirmationCode: code, deviceName: 'LAN tablet' }),
    });
    expect(paired.status).toBe(200);
    const { deviceToken } = await paired.json() as PairCompleteResponse;
    const stream = new URL('/api/v1/stream', url);
    stream.protocol = 'ws:';
    const socket = new WebSocket(stream, ['aidash.v1', `token.${deviceToken}`], { origin: url.origin });
    try {
      await once(socket, 'open');
      expect(socket.protocol).toBe('aidash.v1');
      const closed = once(socket, 'close');
      shutdown = host.close();
      await Promise.all([shutdown, closed]);
      await expect(fetch(new URL('/api/v1/health', url))).rejects.toThrow();
    } finally {
      await terminateSocket(socket);
    }
  } finally {
    await (shutdown ?? host.close());
    removeDataDir(directory);
  }
});
