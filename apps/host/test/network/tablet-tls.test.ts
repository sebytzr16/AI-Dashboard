import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { createServer as createHttpServer } from 'node:http';
import type { IncomingHttpHeaders, Server as HttpServer } from 'node:http';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import type { Server as HttpsServer } from 'node:https';
import type { AddressInfo, ListenOptions } from 'node:net';
import type { TLSSocket } from 'node:tls';
import { join } from 'node:path';
import { createHash, createPublicKey, verify, X509Certificate } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.js';
import { TabletTls } from '../../src/tls/TabletTls.js';

const directories: string[] = [];
vi.mock('node:os', async (original) => ({
  ...await original<typeof import('node:os')>(), networkInterfaces: vi.fn(),
}));
vi.mock('node:http', async (original) => {
  const http = await original<typeof import('node:http')>();
  return { ...http, createServer: vi.fn(http.createServer) };
});
vi.mock('node:https', async (original) => {
  const https = await original<typeof import('node:https')>();
  return { ...https, createServer: vi.fn(https.createServer) };
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of directories.splice(0)) {
    for (const file of ['tls/.initializing', 'tls/authority/ca.json', 'index.html', 'settings.json', 'devices.json']) {
      rmSync(join(dir, file), { force: true });
    }
    for (const folder of ['tls/authority', 'tls']) {
      const path = join(dir, folder);
      if (existsSync(path)) rmdirSync(path);
    }
    rmdirSync(dir);
  }
});

it('issues P-256 LAN certificates from a persistent CA and renews on address or expiry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidash-tls-'));
  directories.push(dir);
  let now = Date.now();
  const tls = new TabletTls(dir, () => now);
  expect(tls.materialFor('192.168.0.12')).toBeNull();
  const publicPem = await tls.enable();
  const ca = new X509Certificate(publicPem);
  const first = tls.materialFor('192.168.0.12')!;
  const leaf = new X509Certificate(first.cert);
  expect(ca.ca).toBe(true);
  expect(ca.publicKey.asymmetricKeyDetails?.namedCurve).toBe('prime256v1');
  expect(+ca.validToDate - +ca.validFromDate).toBeGreaterThanOrEqual(3650 * 86_400_000);
  expect(leaf.verify(ca.publicKey)).toBe(true);
  expect(+leaf.validToDate - +leaf.validFromDate).toBeLessThanOrEqual(397 * 86_400_000);
  expect(leaf.checkHost('localhost')).toBe('localhost');
  expect(leaf.checkIP('127.0.0.1')).toBe('127.0.0.1');
  expect(leaf.checkIP('192.168.0.12')).toBe('192.168.0.12');
  expect(tls.materialFor('192.168.0.12')).toBe(first);
  const other = new TabletTls(dir, () => now);
  expect(await other.enable()).toBe(publicPem);
  const next = other.materialFor('192.168.0.13')!;
  const changed = new X509Certificate(next.cert);
  expect(changed.checkIP('192.168.0.12')).toBeUndefined();
  expect(changed.checkIP('192.168.0.13')).toBe('192.168.0.13');
  expect(changed.verify(ca.publicKey)).toBe(true);
  now = +changed.validToDate - 86_400_000;
  expect(other.materialFor('192.168.0.13')).not.toBe(next);
  const origin = 'https://192.168.0.13:4317';
  const nonce = 'abcdefghijklmnopqrstuv';
  const pin = other.discoveryPin()!;
  const publicKey = createPublicKey({ key: Buffer.from(pin.discoveryKey, 'base64url'), type: 'spki', format: 'der' });
  expect(verify('sha256', Buffer.from(`aidash-discovery-v1\n${nonce}\n${origin}`),
    { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(other.signDiscovery(nonce, origin)!, 'base64url'))).toBe(true);
});

it('reissues a leaf whose start date is ahead of a backward-adjusted clock', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidash-tls-'));
  directories.push(dir);
  const issuedAt = Date.now();
  let now = issuedAt;
  const tls = new TabletTls(dir, () => now);
  await tls.enable();
  now = issuedAt + 3_600_000;
  const first = tls.materialFor('192.168.0.12')!;
  const firstLeaf = new X509Certificate(first.cert);
  // Move the clock back past the cached leaf's start but still after the CA's start.
  now = issuedAt + 600_000;
  expect(+firstLeaf.validFromDate).toBeGreaterThan(now);
  const second = tls.materialFor('192.168.0.12')!;
  expect(second).not.toBe(first);
  expect(+new X509Certificate(second.cert).validFromDate).toBeLessThanOrEqual(now);
});

it('recovers from a stale initialization marker and publishes one CA for concurrent initializers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidash-tls-'));
  directories.push(dir);
  mkdirSync(join(dir, 'tls'));
  writeFileSync(join(dir, 'tls', '.initializing'), '');
  const certificates = await Promise.all([new TabletTls(dir).enable(), new TabletTls(dir).enable()]);
  expect(certificates[0]).toBe(certificates[1]);
  expect(new X509Certificate(certificates[0]!).ca).toBe(true);
});


it('serves public TLS and pairing responses through the live host, rebinds and renews without exposing keys', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidash-tls-'));
  directories.push(dir);
  const realHttp = await vi.importActual<typeof import('node:http')>('node:http');
  const realHttps = await vi.importActual<typeof import('node:https')>('node:https');
  const firstIp = '192.168.1.10';
  const nextIp = '192.168.1.11';
  let ip = firstIp;
  vi.mocked(networkInterfaces).mockImplementation(() => ({ 'Test Wi-Fi': [{
    address: ip, family: 'IPv4', mac: '02:00:00:00:00:01', netmask: '255.255.255.0', cidr: null, internal: false,
  }] }));
  function routeThroughLoopback(server: HttpServer | HttpsServer) {
    const listen = server.listen.bind(server);
    server.listen = ((options: ListenOptions) => listen(options.host === ip
      ? { host: '127.0.0.1', port: 0 } : options)) as typeof server.listen;
  }
  const secureServers: HttpsServer[] = [];
  vi.mocked(createHttpServer).mockImplementation((options, listener) => {
    const server = realHttp.createServer(options, listener);
    routeThroughLoopback(server);
    return server;
  });
  vi.mocked(createHttpsServer).mockImplementation((options, listener) => {
    const server = realHttps.createServer(options, listener);
    routeThroughLoopback(server);
    secureServers.push(server);
    return server;
  });
  const realNow = Date.now;
  // Keep both certificates valid against OpenSSL's real wall clock.
  let skew = -90 * 86_400_000 + 3 * 3_600_000;
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);
  const setIntervalReal = globalThis.setInterval;
  let tick: (() => void) | undefined;
  vi.spyOn(globalThis, 'setInterval').mockImplementation(((callback: () => void, ms: number) => {
    if (ms === 10_000) tick = callback;
    return setIntervalReal(callback, ms);
  }) as typeof setInterval);
  // Even an accidentally broad static root must keep the private directory fenced.
  writeFileSync(join(dir, 'index.html'), '<title>Test dashboard</title>');
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ lanEnabled: true, lanInterface: 'Test Wi-Fi' }));
  const app = await buildApp({ mode: 'demo', port: 0, dataDir: dir, staticRoot: dir, networkProfiles: async () => [] });
  try {
    const local = await app.listenHost();
    const port = new URL(local).port;
    const localPost = (path: string, payload = {}) => fetch(`${local}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
    const exported = await localPost('/api/v1/tablet/tls');
    expect(exported.status).toBe(200);
    const publicBody = await exported.text();
    const { caCertificate, origin } = JSON.parse(publicBody);
    expect(Object.keys(JSON.parse(publicBody)).sort()).toEqual(['caCertificate', 'origin']);
    expect(origin).toBe(`https://${firstIp}:${port}`);
    const ca = new X509Certificate(caCertificate);
    expect(ca.ca).toBe(true);
    const privateFile = 'tls/authority/ca.json';
    const { caPrivateKey, discoveryPrivateKey } = JSON.parse(readFileSync(join(dir, privateFile), 'utf8'));
    function noKeys(body: string) {
      expect(/PRIVATE KEY|caPrivateKey|discoveryPrivateKey/.test(body)).toBe(false);
      for (const key of [caPrivateKey, discoveryPrivateKey]) {
        expect(body.includes(key.split('\n')[1])).toBe(false);
      }
    }
    noKeys(publicBody);
    const invitationResponse = await localPost('/api/v1/tablet/invitation');
    expect(invitationResponse.status).toBe(200);
    const invitationBody = await invitationResponse.text();
    noKeys(invitationBody);
    const invite = JSON.parse(invitationBody);
    expect(invite.pairingUrl).toBe(`${origin}/pair`);
    expect(invite.secret).toMatch(/^[A-Za-z0-9_-]{22}$/);
    function lan(path: string, method = 'GET', headers: Record<string, string> = {}, body?: string) {
      return new Promise<{ status: number | undefined; body: string;
        headers: IncomingHttpHeaders; certificate: X509Certificate }>((resolve, reject) => {
        const server = secureServers.at(-1)!;
        const request = httpsRequest({
          host: '127.0.0.1', port: (server.address() as AddressInfo).port, path, method,
          ca: caCertificate, agent: false, signal: AbortSignal.timeout(2_000),
          headers: { Host: `${ip}:${port}`, ...headers, ...(body ? { 'Content-Length': String(Buffer.byteLength(body)) } : {}) },
        }, (response) => {
          const certificate = (response.socket as TLSSocket).getPeerX509Certificate()!;
          let data = '';
          response.setEncoding('utf8').on('data', (chunk) => { data += chunk; });
          response.on('end', () => resolve({ status: response.statusCode, body: data, headers: response.headers, certificate }));
        });
        request.on('error', reject);
        request.end(body);
      });
    }
    const health = await lan('/api/v1/health?nonce=abcdefghijklmnopqrstuv', 'GET', { Origin: origin });
    expect(health.status).toBe(200);
    expect(health.certificate.checkIP(firstIp)).toBe(firstIp);
    expect(JSON.parse(health.body)).toMatchObject({ installId: expect.any(String), discoverySignature: expect.any(String) });
    noKeys(health.body);
    const json = { Origin: origin, 'Content-Type': 'application/json' };
    const complete = () => lan('/api/v1/pair/complete', 'POST', json,
      JSON.stringify({ deviceName: 'Tablet', code: invite.secret, confirmationCode: invite.code }));
    const paired = await complete();
    expect(paired.status).toBe(200);
    noKeys(paired.body);
    const initial = JSON.parse(paired.body);
    expect(initial).toMatchObject({ deviceId: expect.any(String), deviceToken: expect.any(String), confirmationRequired: true,
      discovery: { installId: JSON.parse(health.body).installId, discoveryKey: expect.any(String) } });
    expect(JSON.parse((await complete()).body)).toEqual(initial);
    const proof = { invitationDigest: createHash('sha256').update(invite.secret).digest('hex') };
    expect(await (await localPost('/api/v1/tablet/status', proof)).json()).toEqual({ deviceId: null });
    expect((await lan('/api/v1/projects', 'GET', { Authorization: `Bearer ${initial.deviceToken}` })).status).toBe(401);
    expect((await lan('/api/v1/pair/handoff/confirm', 'POST', json,
      JSON.stringify({ deviceToken: initial.deviceToken }))).status).toBe(204);
    expect(await (await localPost('/api/v1/tablet/status', proof)).json()).toEqual({ deviceId: initial.deviceId });

    ip = nextIp;
    tick!();
    await vi.waitFor(() => expect(secureServers.at(-1)?.listening && secureServers.length).toBe(2));
    const nextOrigin = `https://${nextIp}:${port}`;
    const changed = await lan('/api/v1/health', 'GET', { Origin: nextOrigin });
    expect(changed.status).toBe(200);
    expect(changed.certificate.checkIP(firstIp)).toBeUndefined();
    expect(changed.certificate.checkIP(nextIp)).toBe(nextIp);
    expect(changed.certificate.verify(ca.publicKey)).toBe(true);
    expect((await fetch(`${local}/api/v1/health`)).status).toBe(200);
    expect((await lan('/api/v1/health', 'GET', { Origin: 'http://192.168.1.11' })).status).toBe(403);

    skew = +changed.certificate.validToDate - realNow() - 86_400_000;
    tick!();
    const renewed = await lan('/api/v1/health');
    expect(secureServers).toHaveLength(2);
    expect(renewed.certificate.serialNumber).not.toBe(changed.certificate.serialNumber);
    expect(renewed.certificate.checkIP(nextIp)).toBe(nextIp);
    expect(renewed.certificate.verify(ca.publicKey)).toBe(true);

    const preflight = await lan('/api/v1/pair/handoff', 'OPTIONS', {
      Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization',
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe(origin);
    expect(preflight.headers['access-control-allow-headers']).toMatch(/Authorization/i);
    const offer = await lan('/api/v1/pair/handoff', 'POST', { Origin: origin, Authorization: `Bearer ${initial.deviceToken}` });
    expect(offer.status).toBe(200);
    expect(offer.headers['access-control-allow-origin']).toBe(origin);
    expect(JSON.parse(offer.body)).toEqual({ code: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
    noKeys(offer.body);
    const { code } = JSON.parse(offer.body);
    const redeem = () => lan('/api/v1/pair/handoff/redeem', 'POST', {
      Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded',
    }, `code=${code}`);
    const bootstrap = await redeem();
    expect(bootstrap.status).toBe(200);
    expect(bootstrap.headers['content-type']).toMatch(/text\/html/);
    expect(bootstrap.headers['cache-control']).toBe('no-store');
    expect(bootstrap.headers['access-control-allow-origin']).toBeUndefined();
    expect(bootstrap.body).not.toContain(code);
    noKeys(bootstrap.body);
    const pending = JSON.parse(/const pending = (.*);/.exec(bootstrap.body)![1]!);
    expect(pending).toEqual({ deviceId: initial.deviceId, deviceToken: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      source: origin, discovery: initial.discovery });
    const confirmation = await lan('/api/v1/pair/handoff/confirm', 'POST', { ...json, Origin: nextOrigin },
      JSON.stringify({ deviceToken: pending.deviceToken }));
    expect(confirmation.status).toBe(204);
    expect((await redeem()).status).toBe(401);
    for (const path of [`/${privateFile}`, '/tls/ca.json', '/tls/ca.key', `/assets/../${privateFile}`,
      `/tls/%61uthority/ca.json`, '/assets/..%5ctls%5cauthority%5cca.json',
      '/assets/%252e%252e%255ctls%255cauthority%255cca.json', '/']) {
      const response = await lan(path);
      const body = response.body;
      noKeys(body);
      expect(body).toBe('<title>Test dashboard</title>');
    }
    // A raw or percent-encoded `..` that escapes the static root is refused outright,
    // never resolved to a file and never rendered as the dashboard.
    for (const path of ['/..\\tls\\authority\\ca.json', '/%2e%2e/tls/authority/ca.json']) {
      const response = await lan(path);
      noKeys(response.body);
      expect(response.status).toBe(403);
    }
  } finally {
    await app.close();
  }
});
