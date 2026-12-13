import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { AuthService } from '../../src/auth/AuthService.js';
import type { AuthServiceOptions } from '../../src/auth/AuthService.js';
import { SlidingWindowLimiter } from '../../src/auth/rateLimit.js';

const FAKE_LAN = '192.168.1.10';
const INVALID_INVITATION = { code: 'invalid_invitation', statusCode: 400, message: 'Pairing invitation is invalid' };
const dirs: string[] = [];
const services: AuthService[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aidash-auth-'));
  dirs.push(dir);
  return dir;
}

function makeAuth(overrides: Partial<AuthServiceOptions> = {}): AuthService {
  const auth = new AuthService(['http://localhost:5173'], {
    dataDir: tempDir(),
    port: 4317,
    lanAddress: () => FAKE_LAN,
    ...overrides,
  });
  services.push(auth);
  return auth;
}

function fakeRequest(options: {
  remoteAddress?: string;
  host?: string;
  origin?: string;
  authorization?: string;
  protocol?: 'http' | 'https';
  subprotocol?: string;
} = {}): FastifyRequest {
  const headers: Record<string, string> = {
    host: options.host ?? '127.0.0.1:4317',
  };
  if (options.origin !== undefined) headers.origin = options.origin;
  if (options.authorization !== undefined) headers.authorization = options.authorization;
  if (options.subprotocol !== undefined) headers['sec-websocket-protocol'] = options.subprotocol;
  return {
    socket: { remoteAddress: options.remoteAddress ?? '127.0.0.1' },
    headers,
    protocol: options.protocol ?? 'http',
    method: 'GET',
    url: '/api/v1/settings',
  } as unknown as FastifyRequest;
}

function secretFrom(pairingUrl: string): string {
  return new URL(pairingUrl).hash.replace(/^#/, '');
}

async function pair(auth: AuthService, deviceName = 'Galaxy Tab'): Promise<{ deviceId: string; deviceToken: string; secret: string }> {
  const invitation = await auth.begin({}, '127.0.0.1');
  const secret = secretFrom(invitation.pairingUrl);
  const { deviceId, deviceToken } = await auth.complete({ code: secret, confirmationCode: invitation.code, deviceName }, FAKE_LAN);
  return { deviceId, deviceToken, secret };
}

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.flush().catch(() => undefined)));
  for (const dir of dirs.splice(0)) {
    rmSync(join(dir, 'devices.json'), { force: true });
    rmdirSync(dir);
  }
});

describe('pairing invitations', () => {
  it('denies begin from a non-loopback address', async () => {
    const auth = makeAuth();
    await expect(auth.begin({}, '192.168.1.77')).rejects.toMatchObject({ code: 'loopback_only', statusCode: 403 });
    await expect(auth.begin({}, '::1')).resolves.toBeDefined();
  });

  it('applies the private address check to pairing and the LAN Host header', async () => {
    const publicAddress = '203.0.113.10';
    const publicAuth = makeAuth({ lanAddress: () => publicAddress });
    await expect(publicAuth.begin()).rejects.toMatchObject({ code: 'lan_unavailable', statusCode: 409 });
    expect(publicAuth.checkRequestOrigin(fakeRequest({ host: `${publicAddress}:4317` }))).toBe(false);

    const ulaAuth = makeAuth({ lanAddress: () => 'FD12:0:0:0:0:0:0:10' });
    const invitation = await ulaAuth.begin();
    const url = new URL(invitation.pairingUrl);
    expect(url.host).toBe('[fd12::10]:4317');
    expect(ulaAuth.checkRequestOrigin(fakeRequest({ host: url.host, origin: url.origin }))).toBe(true);
  });

  it('puts the secret in the URL fragment and returns a six-digit confirmation code', async () => {
    const auth = makeAuth({ port: 4999, lanAddress: () => '192.168.1.20' });
    const invitation = await auth.begin({ label: 'Tablet' }, '127.0.0.1');
    const url = new URL(invitation.pairingUrl);
    expect(url.protocol).toBe('http:');
    expect(url.hostname).toBe('192.168.1.20');
    expect(url.port).toBe('4999');
    expect(url.pathname).toBe('/pair');
    expect(url.search).toBe('');
    expect(url.hash.length).toBeGreaterThan(20);
    expect(invitation.code).toMatch(/^\d{6}$/);
    expect(new Date(invitation.expiresAt).getTime()).toBeGreaterThan(Date.now());
  });

  it.each([
    { limit: 'reservation TTL', ttlMs: 100, reservedAtMs: 50, expiresAtMs: 150 },
    { limit: 'QR expiration plus write grace', ttlMs: 120_000, reservedAtMs: 119_999, expiresAtMs: 130_000 },
  ])('frees the invitation slot at the $limit during a pending write', async ({ ttlMs, reservedAtMs, expiresAtMs }) => {
    let now = 0;
    const auth = makeAuth({ now: () => now, invitationTtlMs: ttlMs, maxInvitations: 1 });
    const invitation = await auth.begin();
    now = reservedAtMs;
    let failWrite!: (error: Error) => void;
    const write = new Promise<void>((_resolve, reject) => { failWrite = reject; });
    const deviceStore = auth as unknown as { writeDevices(): Promise<void> };
    const writeDevices = vi.spyOn(deviceStore, 'writeDevices').mockReturnValueOnce(write);
    const pending = auth.complete({
      code: secretFrom(invitation.pairingUrl), confirmationCode: invitation.code, deviceName: 'Tablet',
    }, FAKE_LAN);
    const rejected = expect(pending).rejects.toThrow('Write failed');
    try {
      now = expiresAtMs - 1;
      await expect(auth.begin()).rejects.toMatchObject({ code: 'invitation_limit' });
      expect(writeDevices).toHaveBeenCalledOnce();
      now = expiresAtMs;
      await expect(auth.begin()).resolves.toHaveProperty('pairingUrl');
    } finally {
      failWrite(new Error('Write failed'));
      await rejected;
    }
    expect(auth.listDevices()).toEqual([]);
  });

  it('rejects an expired invitation', async () => {
    const auth = makeAuth({ invitationTtlMs: 0 });
    const invitation = await auth.begin({}, '127.0.0.1');
    const secret = secretFrom(invitation.pairingUrl);
    await expect(auth.complete({ code: secret, confirmationCode: invitation.code, deviceName: 'Tab' }, FAKE_LAN))
      .rejects.toMatchObject(INVALID_INVITATION);
  });

  it('allows an invitation exactly once', async () => {
    const auth = makeAuth();
    const invitation = await auth.begin({}, '127.0.0.1');
    const secret = secretFrom(invitation.pairingUrl);
    const input = { code: secret, confirmationCode: invitation.code, deviceName: 'Tab' };
    await expect(auth.complete(input, FAKE_LAN)).resolves.toMatchObject({
      deviceId: expect.stringMatching(/^dev_/), deviceToken: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    });
    await expect(auth.complete(input, FAKE_LAN))
      .rejects.toMatchObject(INVALID_INVITATION);
  });

  it('rejects a wrong secret', async () => {
    const auth = makeAuth();
    await auth.begin({}, '127.0.0.1');
    await expect(auth.complete({ code: 'x'.repeat(22), confirmationCode: '123456', deviceName: 'Tab' }, FAKE_LAN))
      .rejects.toMatchObject(INVALID_INVITATION);
  });

  it('invalidates an invitation after three wrong codes from separate addresses', async () => {
    const auth = makeAuth();
    const invite = await auth.begin();
    const input = { code: secretFrom(invite.pairingUrl), confirmationCode: invite.code, deviceName: 'Tab' };
    const wrongCode = invite.code === '000000' ? '111111' : '000000';
    for (const address of ['198.51.100.1', '198.51.100.2', '198.51.100.3']) {
      await expect(auth.complete({ ...input, confirmationCode: wrongCode }, address))
        .rejects.toMatchObject(INVALID_INVITATION);
    }
    await expect(auth.complete(input, FAKE_LAN)).rejects.toMatchObject(INVALID_INVITATION);
    expect(auth.listDevices()).toHaveLength(0);
    await expect(pair(auth)).resolves.toMatchObject({ deviceToken: expect.any(String) });
  });

  it('limits total pairing attempts in a fixed window across source addresses', async () => {
    let now = 1000;
    const auth = makeAuth({ now: () => now });
    const input = { code: 'x'.repeat(22), confirmationCode: '123456', deviceName: 'Tab' };
    for (let attempt = 1; attempt <= 30; attempt += 1) {
      await expect(auth.complete(input, `198.51.100.${attempt}`)).rejects.toMatchObject(INVALID_INVITATION);
    }
    now += 59_999;
    await expect(auth.complete(input, FAKE_LAN)).rejects.toMatchObject({ code: 'rate_limited', statusCode: 429 });
    now += 1;
    await expect(pair(auth)).resolves.toMatchObject({ deviceToken: expect.any(String) });
  });

  it('rate limits pairing completes per address', async () => {
    const auth = makeAuth();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(auth.complete({ code: 'n'.repeat(22), confirmationCode: '123456', deviceName: 'Tab' }, '198.51.100.9'))
        .rejects.toMatchObject({ code: 'invalid_invitation' });
    }
    await expect(auth.complete({ code: 'n'.repeat(22), confirmationCode: '123456', deviceName: 'Tab' }, '198.51.100.9'))
      .rejects.toMatchObject({ code: 'rate_limited', statusCode: 429 });
  });

  it('reserves an invitation during the write and releases it after a failed write', async () => {
    const auth = makeAuth({ maxInvitations: 1 });
    const invitation = await auth.begin();
    const input = { code: secretFrom(invitation.pairingUrl), confirmationCode: invitation.code, deviceName: 'Tab' };
    mkdirSync(auth.filePath);
    try {
      const completion = auth.complete(input, FAKE_LAN);
      const failed = expect(completion).rejects.toThrow();
      await expect(auth.complete(input, FAKE_LAN)).rejects.toMatchObject(INVALID_INVITATION);
      await expect(auth.begin()).rejects.toMatchObject({ code: 'invitation_limit' });
      await failed;
      expect(auth.listDevices()).toEqual([]);
    } finally {
      rmdirSync(auth.filePath);
    }
    await expect(auth.complete(input, FAKE_LAN)).resolves.toMatchObject({ deviceToken: expect.any(String) });
  });
});

describe('USB handoff confirmation', () => {
  /** Begin a USB invitation and redeem it from the tablet, leaving it unconfirmed by the host. */
  async function pendingUsb(auth: AuthService): Promise<{ deviceToken: string; usbOrigin: string }> {
    const invitation = auth.beginUsb();
    const usbOrigin = `http://${FAKE_LAN}:4317`;
    const pending = await auth.complete({
      code: invitation.secret, confirmationCode: invitation.code, deviceName: 'Tablet',
    }, '198.51.100.40', undefined, undefined, usbOrigin);
    expect(pending).toMatchObject({ confirmationRequired: true });
    return { deviceToken: pending.deviceToken, usbOrigin };
  }

  it('reserves the USB invitation while the confirmation write is pending', async () => {
    const auth = makeAuth({ maxInvitations: 1 });
    const invitation = auth.beginUsb();
    const usbOrigin = `http://${FAKE_LAN}:4317`;
    const pending = await auth.complete({
      code: invitation.secret, confirmationCode: invitation.code, deviceName: 'Tablet',
    }, '198.51.100.40', undefined, undefined, usbOrigin);
    expect(pending).toMatchObject({ confirmationRequired: true });

    let resolveWrite!: () => void;
    let signalWrite!: () => void;
    const writeStarted = new Promise<void>((resolve) => { signalWrite = resolve; });
    const pendingWrite = new Promise<void>((resolve) => { resolveWrite = resolve; });
    const deviceStore = auth as unknown as { writeDevices(): Promise<void> };
    vi.spyOn(deviceStore, 'writeDevices').mockImplementationOnce(() => {
      signalWrite();
      return pendingWrite;
    });
    const confirming = auth.confirmHandoff(pending.deviceToken, usbOrigin, '198.51.100.41');
    await writeStarted;
    // The in-flight confirmation owns the slot, so it cannot be evicted mid-write.
    await expect(auth.begin()).rejects.toMatchObject({ code: 'invitation_limit' });
    resolveWrite();
    await confirming;
    expect(auth.listDevices()).toHaveLength(1);
  });

  it('does not authenticate the pending device token before the host confirms', async () => {
    const auth = makeAuth();
    const { deviceToken } = await pendingUsb(auth);
    // The token only exists in the invitation's pending slot, never in the device store.
    expect(auth.verifyToken(deviceToken)).toBeNull();
    expect(auth.listDevices()).toEqual([]);
  });

  it('rejects a confirmation from a different origin and still honours the real one', async () => {
    const auth = makeAuth();
    const { deviceToken, usbOrigin } = await pendingUsb(auth);
    await expect(auth.confirmHandoff(deviceToken, 'http://192.168.1.99:4317', '198.51.100.41'))
      .rejects.toMatchObject({ code: 'unauthorized', statusCode: 401 });
    expect(auth.verifyToken(deviceToken)).toBeNull();
    expect(auth.listDevices()).toEqual([]);

    await expect(auth.confirmHandoff(deviceToken, usbOrigin, '198.51.100.41')).resolves.toBeUndefined();
    expect(auth.verifyToken(deviceToken)).toMatchObject({ role: 'device' });
    expect(auth.listDevices()).toHaveLength(1);
  });

  it('rejects a confirmation without an origin', async () => {
    const auth = makeAuth();
    const { deviceToken } = await pendingUsb(auth);
    await expect(auth.confirmHandoff(deviceToken, '', '198.51.100.41'))
      .rejects.toMatchObject({ code: 'unauthorized', statusCode: 401 });
    expect(auth.verifyToken(deviceToken)).toBeNull();
    expect(auth.listDevices()).toEqual([]);
  });

  it('rejects a confirmation after the USB invitation has expired', async () => {
    let now = 0;
    const auth = makeAuth({ now: () => now });
    const { deviceToken, usbOrigin } = await pendingUsb(auth);
    now = 120_000;
    await expect(auth.confirmHandoff(deviceToken, usbOrigin, '198.51.100.41'))
      .rejects.toMatchObject({ code: 'unauthorized', statusCode: 401 });
    expect(auth.verifyToken(deviceToken)).toBeNull();
    expect(auth.listDevices()).toEqual([]);
  });

  it('treats a replayed confirmation as an idempotent success', async () => {
    const auth = makeAuth();
    const { deviceToken, usbOrigin } = await pendingUsb(auth);
    await auth.confirmHandoff(deviceToken, usbOrigin, '198.51.100.41');
    const [device] = auth.listDevices();
    expect(auth.verifyToken(deviceToken)).toMatchObject({ deviceId: device?.deviceId });

    // Once the token resolves to a stored device, a retried confirmation is a no-op:
    // it commits before replying, so a lost response must not be reported as a failure.
    await expect(auth.confirmHandoff(deviceToken, usbOrigin, '198.51.100.41')).resolves.toBeUndefined();
    expect(auth.listDevices().map(({ deviceId }) => deviceId)).toEqual([device?.deviceId]);
  });
});

describe('device tokens', () => {
  it('stores only the SHA-256 digest of the token and device metadata', async () => {
    const auth = makeAuth();
    const { deviceToken, deviceId } = await pair(auth);
    const raw = readFileSync(auth.filePath, 'utf8');
    if (process.platform !== 'win32') expect(statSync(auth.filePath).mode & 0o777).toBe(0o600);
    expect(raw).not.toContain(deviceToken);
    expect(raw).not.toContain('confirmationCode');
    const file = JSON.parse(raw) as { devices: Array<Record<string, unknown>> };
    expect(file.devices).toHaveLength(1);
    expect(file.devices[0]).toMatchObject({
      deviceId,
      name: 'Galaxy Tab',
      tokenDigest: createHash('sha256').update(deviceToken).digest('hex'),
      createdAt: expect.any(String),
      lastSeen: expect.any(String),
    });
    expect(file.devices[0]?.tokenDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(auth.listDevices())).not.toContain('tokenDigest');
  });

  it('accepts a valid token and rejects it after revocation', async () => {
    const auth = makeAuth();
    const { deviceId, deviceToken } = await pair(auth);
    expect(auth.verifyToken(deviceToken)).toMatchObject({ role: 'device', deviceId });
    await auth.revoke(deviceId);
    expect(auth.verifyToken(deviceToken)).toBeNull();
    await expect(auth.rotate(deviceId)).rejects.toMatchObject({ code: 'unknown_device', statusCode: 404 });
  });

  it('revokes all devices and rotates a token', async () => {
    const auth = makeAuth();
    const { deviceId, deviceToken } = await pair(auth);
    const rotated = await auth.rotate(deviceId);
    expect(auth.verifyToken(deviceToken)).toBeNull();
    expect(auth.verifyToken(rotated.deviceToken)).toMatchObject({ deviceId });
    await auth.revokeAll();
    expect(auth.verifyToken(rotated.deviceToken)).toBeNull();
    expect(auth.listDevices()).toHaveLength(0);
  });

  it('records the token issuance time so rotation age can be judged', async () => {
    const auth = makeAuth();
    const { deviceId } = await pair(auth);
    const rotated = await auth.rotate(deviceId);
    const [summary] = auth.listDevices();
    expect(summary).toMatchObject({ deviceId, tokenIssuedAt: expect.any(String) });
    expect(Date.parse(summary?.tokenIssuedAt ?? '')).not.toBeNaN();
    expect(auth.verifyToken(rotated.deviceToken)).toMatchObject({ deviceId });
  });

  it('serializes two concurrent rotations so only the last token stays valid', async () => {
    const auth = makeAuth();
    const { deviceId, deviceToken } = await pair(auth);
    const [first, second] = await Promise.all([auth.rotate(deviceId), auth.rotate(deviceId)]);
    expect(auth.verifyToken(deviceToken)).toBeNull();
    expect(auth.verifyToken(first.deviceToken)).toBeNull();
    expect(auth.verifyToken(second.deviceToken)).toMatchObject({ deviceId });
  });

  it('reloads devices from disk with the same token', async () => {
    const dataDir = tempDir();
    const auth = new AuthService([], { dataDir, lanAddress: () => FAKE_LAN });
    services.push(auth);
    const { deviceToken } = await pair(auth);
    const reloaded = new AuthService([], { dataDir });
    services.push(reloaded);
    expect(reloaded.verifyToken(deviceToken)).not.toBeNull();
  });

  it('durably persists the last of two concurrent rotations before returning it', async () => {
    const dataDir = tempDir();
    const auth = new AuthService([], { dataDir, lanAddress: () => FAKE_LAN });
    services.push(auth);
    const { deviceId, deviceToken } = await pair(auth);
    const [first, second] = await Promise.all([auth.rotate(deviceId), auth.rotate(deviceId)]);

    // The file holds the final digest as soon as the last rotation returns.
    const file = JSON.parse(readFileSync(auth.filePath, 'utf8')) as {
      devices: Array<{ deviceId: string; tokenDigest: string; tokenIssuedAt: string }>;
    };
    expect(file.devices).toHaveLength(1);
    expect(file.devices[0]?.tokenDigest).toBe(createHash('sha256').update(second.deviceToken).digest('hex'));
    expect(file.devices[0]?.tokenDigest).not.toBe(createHash('sha256').update(first.deviceToken).digest('hex'));
    expect(file.devices[0]?.tokenIssuedAt).toBe(auth.listDevices()[0]?.tokenIssuedAt);

    // A restart sees only the last token; both earlier credentials are rejected.
    const reloaded = new AuthService([], { dataDir });
    services.push(reloaded);
    expect(reloaded.verifyToken(deviceToken)).toBeNull();
    expect(reloaded.verifyToken(first.deviceToken)).toBeNull();
    expect(reloaded.verifyToken(second.deviceToken)).toMatchObject({ deviceId });
  });

  it('returns the committed token even when closing invalidated streams fails', async () => {
    const auth = makeAuth({
      onDeviceInvalidated: () => {
        throw new Error('stream close failed');
      },
    });
    const { deviceId, deviceToken } = await pair(auth);
    const rotated = await auth.rotate(deviceId);
    expect(rotated).toMatchObject({ deviceId, deviceToken: expect.any(String) });
    expect(auth.verifyToken(deviceToken)).toBeNull();
    expect(auth.verifyToken(rotated.deviceToken)).toMatchObject({ deviceId });
  });

  it('keeps activity recorded during a rename write', async () => {
    let now = 1_000;
    const auth = makeAuth({ now: () => now });
    const { deviceId, deviceToken } = await pair(auth);
    let resolveWrite!: () => void;
    let signalWrite!: () => void;
    const writeStarted = new Promise<void>((resolve) => { signalWrite = resolve; });
    const pendingWrite = new Promise<void>((resolve) => { resolveWrite = resolve; });
    const deviceStore = auth as unknown as { writeDevices(): Promise<void> };
    vi.spyOn(deviceStore, 'writeDevices').mockImplementationOnce(() => {
      signalWrite();
      return pendingWrite;
    });
    const renaming = auth.rename(deviceId, 'Renamed');
    await writeStarted;
    now = 2_000;
    expect(auth.verifyToken(deviceToken, '192.168.1.99')).toMatchObject({ deviceId });
    resolveWrite();
    const response = await renaming;
    const seen = new Date(2_000).toISOString();
    expect(response.device).toMatchObject({ deviceId, name: 'Renamed', lastSeen: seen });
    expect(auth.listDevices()[0]).toMatchObject({ name: 'Renamed', lastSeen: seen, lastAddress: '192.168.1.99' });
  });
});

describe('device loading', () => {
  it('keeps a device whose legacy name was only bidi controls', () => {
    const dataDir = tempDir();
    const token = 'a'.repeat(43);
    writeFileSync(join(dataDir, 'devices.json'), JSON.stringify({
      version: 1,
      devices: [{
        deviceId: 'dev_legacy',
        name: ' \u200e\u200f ',
        tokenDigest: createHash('sha256').update(token).digest('hex'),
        createdAt: new Date(0).toISOString(),
        tokenIssuedAt: new Date(0).toISOString(),
        lastSeen: null,
        model: null,
        lastAddress: null,
      }],
    }));
    const auth = new AuthService([], { dataDir, lanAddress: () => FAKE_LAN });
    services.push(auth);
    expect(auth.listDevices()).toEqual([expect.objectContaining({ deviceId: 'dev_legacy', name: 'Paired device' })]);
    expect(auth.verifyToken(token)?.deviceId).toBe('dev_legacy');
  });
});

describe('HTTP admission', () => {
  it('admits loopback without a token and rejects a LAN client without one', () => {
    const auth = makeAuth();
    expect(auth.authorize(fakeRequest())).toMatchObject({ role: 'local', transport: 'loopback' });
    expect(auth.admit(fakeRequest({ remoteAddress: FAKE_LAN, host: `${FAKE_LAN}:4317` })))
      .toEqual({ ok: false, status: 401 });
  });

  it('honours allowLoopbackWithoutToken', () => {
    const auth = makeAuth({ allowLoopbackWithoutToken: () => false });
    expect(auth.admit(fakeRequest())).toEqual({ ok: false, status: 401 });
  });

  it('rejects an Origin that does not match the Host', async () => {
    const auth = makeAuth();
    const { deviceToken } = await pair(auth);
    expect(auth.admit(fakeRequest({
      remoteAddress: FAKE_LAN, host: `${FAKE_LAN}:4317`,
      authorization: `Bearer ${deviceToken}`, origin: 'https://evil.example',
    }))).toEqual({ ok: false, status: 403 });
    expect(auth.admit(fakeRequest({
      remoteAddress: FAKE_LAN, host: `${FAKE_LAN}:4317`,
      authorization: `Bearer ${deviceToken}`, origin: `http://${FAKE_LAN}:4317`,
    }))).toMatchObject({ ok: true, context: { role: 'device', transport: 'lan-http' } });
  });

  it('accepts the configured dev origin only from loopback', () => {
    const auth = makeAuth();
    expect(auth.authorize(fakeRequest({ origin: 'http://localhost:5173' }))).not.toBeNull();
    expect(auth.authorize(fakeRequest({
      remoteAddress: FAKE_LAN, host: `${FAKE_LAN}:4317`, origin: 'http://localhost:5173',
    }))).toBeNull();
  });

  it('rejects a loopback Host header from a LAN address (DNS rebinding)', () => {
    const auth = makeAuth();
    expect(auth.admit(fakeRequest({ remoteAddress: FAKE_LAN, host: '127.0.0.1:4317' })))
      .toEqual({ ok: false, status: 403 });
    for (const host of ['127.rebind.example:4317', '192.168.1.11:4317']) {
      expect(auth.admit(fakeRequest({ host }))).toEqual({ ok: false, status: 403 });
    }
    expect(auth.authorize(fakeRequest({ host: '[0:0:0:0:0:0:0:1]:4317' }))).not.toBeNull();
  });

  it('requires the stream protocol and a matching scheme and port for tokenless upgrades', () => {
    const auth = makeAuth();
    const subprotocol = 'aidash.v1';
    const origin = 'http://127.0.0.1:4317';
    expect(auth.authorizeUpgrade(fakeRequest({ subprotocol, origin }))).toMatchObject({ role: 'local' });
    for (const options of [
      { subprotocol: 'other', origin },
      { subprotocol: 'aidash.v1, token.invalid.token', origin },
      { subprotocol },
      { subprotocol, origin: 'https://127.0.0.1:4317' },
      { subprotocol, origin: 'http://127.0.0.1:4318' },
      { subprotocol, origin: 'http://localhost:5173' },
    ]) {
      expect(auth.authorizeUpgrade(fakeRequest(options))).toBeNull();
    }
  });

  it('authenticates WebSocket upgrades from the subprotocol header only', async () => {
    const auth = makeAuth();
    const { deviceToken } = await pair(auth);
    const upgrade = fakeRequest({
      remoteAddress: FAKE_LAN, host: `${FAKE_LAN}:4317`,
      subprotocol: `aidash.v1, token.${deviceToken}`,
    });
    expect(auth.authorizeUpgrade(upgrade)).toMatchObject({ role: 'device', transport: 'lan-http' });
    expect(auth.authorizeUpgrade(fakeRequest({
      remoteAddress: FAKE_LAN, host: `${FAKE_LAN}:4317`, subprotocol: 'aidash.v1',
    }))).toBeNull();
    expect(auth.authorizeUpgrade(fakeRequest({
      remoteAddress: FAKE_LAN, host: `${FAKE_LAN}:4317`, subprotocol: 'aidash.v1, token.not-a-real-token',
    }))).toBeNull();
  });

  it('rate limits repeated failed bearer attempts', async () => {
    const auth = makeAuth();
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect(auth.admit(fakeRequest({ authorization: 'Bearer invalid-token' }))).toEqual({ ok: false, status: 401 });
    }
    expect(auth.admit(fakeRequest({ authorization: 'Bearer invalid-token' }))).toEqual({ ok: false, status: 429 });
    expect(auth.admit(fakeRequest())).toEqual({ ok: false, status: 429 });
  });
});

describe('rate-limit buckets', () => {
  it('evicts the oldest live bucket at capacity and expires lockouts', () => {
    let now = 0;
    const limiter = new SlidingWindowLimiter(1, 1_000, 2, () => now);
    expect(limiter.consume('first')).toBe(true);
    expect(limiter.consume('first')).toBe(false);
    expect(limiter.consume('second')).toBe(true);
    expect(limiter.consume('third')).toBe(true);
    expect(limiter.isBlocked('first')).toBe(false);
    expect(limiter.isBlocked('second')).toBe(true);
    expect(limiter.isBlocked('third')).toBe(true);
    now = 1_000;
    expect(limiter.consume('second')).toBe(true);
  });
});
