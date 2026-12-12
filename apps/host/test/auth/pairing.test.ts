import { mkdirSync, mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import type { PairBeginResponse } from '@aidash/contracts';
import { AuthService, requireAuth } from '../../src/auth/AuthService.js';
import { registerPairingRoutes } from '../../src/app/routes/pairing.js';

const FAKE_LAN = '192.168.1.10';
const LOOPBACK_HOST = '127.0.0.1:4317';
const LAN_HOST = `${FAKE_LAN}:4317`;
const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

async function makeApp(): Promise<{ app: FastifyInstance; auth: AuthService; dataDir: string }> {
  const dataDir = mkdtempSync(join(tmpdir(), 'aidash-pair-'));
  const auth = new AuthService([], {
    dataDir, port: 4317, lanAddress: () => FAKE_LAN,
  });
  const app = fastify({ logger: false });
  registerPairingRoutes(app, { auth });
  app.get('/probe', { preHandler: requireAuth(auth) }, async () => ({ ok: true }));
  await app.ready();
  cleanup.push(async () => {
    await app.close();
    await auth.flush();
    rmSync(auth.filePath, { force: true });
    rmdirSync(dataDir);
  });
  return { app, auth, dataDir };
}

function secretFrom(pairingUrl: string): string {
  return new URL(pairingUrl).hash.replace(/^#/, '');
}

describe('pairing routes', () => {
  it('denies begin from a non-loopback address', async () => {
    const { app } = await makeApp();
    const response = await app.inject({
      method: 'POST', url: '/api/v1/pair/begin', remoteAddress: FAKE_LAN,
      headers: { host: LAN_HOST, origin: `http://${LAN_HOST}` },
      payload: {},
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'loopback_only' });
  });

  it('begins from loopback and completes from the tablet, then rejects revoked tokens', async () => {
    const { app } = await makeApp();
    const begin = await app.inject({
      method: 'POST', url: '/api/v1/pair/begin', remoteAddress: '127.0.0.1',
      headers: { host: LOOPBACK_HOST }, payload: {},
    });
    expect(begin.statusCode).toBe(200);
    expect(begin.headers['cache-control']).toBe('no-store');
    const invitation = begin.json() as { code: string; pairingUrl: string; expiresAt: string };
    expect(invitation.code).toMatch(/^\d{6}$/);
    const secret = secretFrom(invitation.pairingUrl);

    const complete = await app.inject({
      method: 'POST', url: '/api/v1/pair/complete', remoteAddress: FAKE_LAN,
      headers: { host: LAN_HOST, origin: `http://${LAN_HOST}` },
      payload: { code: secret, confirmationCode: invitation.code, deviceName: 'Galaxy Tab S5e' },
    });
    expect(complete.statusCode).toBe(200);
    expect(complete.headers['set-cookie']).toBeUndefined();
    const paired = complete.json() as { deviceId: string; deviceToken: string };
    expect(paired.deviceToken).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const devices = await app.inject({
      method: 'GET', url: '/api/v1/pair/devices', remoteAddress: '127.0.0.1',
      headers: { host: LOOPBACK_HOST },
    });
    expect(devices.statusCode).toBe(200);
    expect(devices.json()).toMatchObject({
      devices: [{ deviceId: paired.deviceId, name: 'Galaxy Tab S5e' }],
    });
    expect(devices.body).not.toContain('tokenDigest');
    expect(devices.body).not.toContain(paired.deviceToken);

    const authorized = await app.inject({
      method: 'GET', url: '/probe', remoteAddress: FAKE_LAN,
      headers: { host: LAN_HOST, origin: `http://${LAN_HOST}`, authorization: `Bearer ${paired.deviceToken}` },
    });
    expect(authorized.statusCode).toBe(200);

    const revoked = await app.inject({
      method: 'POST', url: '/api/v1/pair/revoke', remoteAddress: '127.0.0.1',
      headers: { host: LOOPBACK_HOST }, payload: { deviceId: paired.deviceId },
    });
    expect(revoked.statusCode).toBe(200);

    const denied = await app.inject({
      method: 'GET', url: '/probe', remoteAddress: FAKE_LAN,
      headers: { host: LAN_HOST, origin: `http://${LAN_HOST}`, authorization: `Bearer ${paired.deviceToken}` },
    });
    expect(denied.statusCode).toBe(401);
  });

  it('rejects a wrong secret', async () => {
    const { app } = await makeApp();
    const begin = await app.inject({
      method: 'POST', url: '/api/v1/pair/begin', remoteAddress: '127.0.0.1',
      headers: { host: LOOPBACK_HOST }, payload: {},
    });
    const invite = begin.json<PairBeginResponse>();
    const secret = secretFrom(invite.pairingUrl);
    const wrong = await app.inject({
      method: 'POST', url: '/api/v1/pair/complete', remoteAddress: FAKE_LAN,
      headers: { host: LAN_HOST, origin: `http://${LAN_HOST}` },
      payload: { code: `${secret.slice(0, -1)}${secret.endsWith('A') ? 'B' : 'A'}`, confirmationCode: invite.code, deviceName: 'Tab' },
    });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json()).toMatchObject({ code: 'invalid_invitation' });
  });

  it('restricts device administration to the host', async () => {
    const { app, auth } = await makeApp();
    const begin = await app.inject({
      method: 'POST', url: '/api/v1/pair/begin', remoteAddress: '127.0.0.1',
      headers: { host: LOOPBACK_HOST }, payload: {},
    });
    const invite = begin.json<PairBeginResponse>();
    const secret = secretFrom(invite.pairingUrl);
    const complete = await app.inject({
      method: 'POST', url: '/api/v1/pair/complete', remoteAddress: FAKE_LAN,
      headers: { host: LAN_HOST, origin: `http://${LAN_HOST}` },
      payload: { secret, confirmationCode: invite.code, deviceName: 'Tab' },
    });
    const paired = complete.json() as { deviceId: string; deviceToken: string };
    expect(auth.listDevices()).toHaveLength(1);

    const other = await app.inject({
      method: 'POST', url: '/api/v1/pair/revoke', remoteAddress: FAKE_LAN,
      headers: { host: LAN_HOST, origin: `http://${LAN_HOST}`, authorization: `Bearer ${paired.deviceToken}` },
      payload: { deviceId: 'dev_someone_else' },
    });
    expect(other.statusCode).toBe(403);

    const self = await app.inject({
      method: 'POST', url: '/api/v1/pair/revoke', remoteAddress: FAKE_LAN,
      headers: { host: LAN_HOST, origin: `http://${LAN_HOST}`, authorization: `Bearer ${paired.deviceToken}` },
      payload: { deviceId: paired.deviceId },
    });
    expect(self.statusCode).toBe(403);
    expect(self.json()).toMatchObject({ code: 'loopback_only' });
    expect(auth.listDevices()).toHaveLength(1);
  });

  it('requires both credentials without an Origin and rejects mismatched Origins', async () => {
    const { app, auth } = await makeApp();
    const invitation = await auth.begin();
    const body = { code: secretFrom(invitation.pairingUrl), deviceName: 'Tab' };
    const complete = (payload: typeof body & { confirmationCode?: string }, origin?: string) => app.inject({
      method: 'POST', url: '/api/v1/pair/complete', remoteAddress: FAKE_LAN,
      headers: { host: LAN_HOST, ...(origin === undefined ? {} : { origin }) },
      payload,
    });
    expect((await complete(body)).statusCode).toBe(400);
    const wrongCode = invitation.code === '000000' ? '111111' : '000000';
    expect((await complete({ ...body, confirmationCode: wrongCode })).json()).toMatchObject({ code: 'invalid_invitation' });
    const valid = { ...body, confirmationCode: invitation.code };
    expect((await complete(valid, `https://${LAN_HOST}`)).statusCode).toBe(403);
    expect((await complete(valid, `http://${FAKE_LAN}:4318`)).statusCode).toBe(403);
    expect(auth.listDevices()).toHaveLength(0);
    expect((await complete(valid)).statusCode).toBe(200);
  });

  it('returns a generic error when the device file cannot be written', async () => {
    const { app, auth, dataDir } = await makeApp();
    const invitation = await auth.begin();
    mkdirSync(auth.filePath);
    try {
      const response = await app.inject({
        method: 'POST', url: '/api/v1/pair/complete', remoteAddress: FAKE_LAN, headers: { host: LAN_HOST },
        payload: { code: secretFrom(invitation.pairingUrl), confirmationCode: invitation.code, deviceName: 'Tab' },
      });
      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({ code: 'pairing_failed', message: 'Pairing operation failed' });
      expect(response.body).not.toContain(dataDir);
      expect(response.body).not.toContain('devices.json');
    } finally {
      rmdirSync(auth.filePath);
    }
  });

  it('returns 429 after five pairing attempts in a minute', async () => {
    const { app } = await makeApp();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await app.inject({
        method: 'POST', url: '/api/v1/pair/complete', remoteAddress: FAKE_LAN,
        headers: { host: LAN_HOST, origin: `http://${LAN_HOST}` },
        payload: { code: 'x'.repeat(22), confirmationCode: '123456', deviceName: 'Tab' },
      });
      expect(response.statusCode).toBe(400);
    }
    const limited = await app.inject({
      method: 'POST', url: '/api/v1/pair/complete', remoteAddress: FAKE_LAN,
      headers: { host: LAN_HOST, origin: `http://${LAN_HOST}` },
      payload: { code: 'x'.repeat(22), confirmationCode: '123456', deviceName: 'Tab' },
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ code: 'rate_limited' });
  });

  it('rejects unknown fields and non-loopback device listing', async () => {
    const { app } = await makeApp();
    const unknown = await app.inject({
      method: 'POST', url: '/api/v1/pair/begin', remoteAddress: '127.0.0.1',
      headers: { host: LOOPBACK_HOST }, payload: { unexpected: true },
    });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json()).toEqual({ code: 'invalid_request', message: 'Pairing request is invalid' });

    const devices = await app.inject({
      method: 'GET', url: '/api/v1/pair/devices', remoteAddress: FAKE_LAN,
      headers: { host: LAN_HOST, origin: `http://${LAN_HOST}` },
    });
    expect(devices.statusCode).toBe(403);
    expect(devices.json()).toMatchObject({ code: 'loopback_only' });
  });

  it('rotates a token only for the calling device or the host', async () => {
    const { app, auth } = await makeApp();
    const inviteA = await auth.begin();
    const deviceA = await auth.complete({
      code: secretFrom(inviteA.pairingUrl), confirmationCode: inviteA.code, deviceName: 'Tab A',
    }, FAKE_LAN);
    const inviteB = await auth.begin();
    const deviceB = await auth.complete({
      code: secretFrom(inviteB.pairingUrl), confirmationCode: inviteB.code, deviceName: 'Tab B',
    }, FAKE_LAN);
    const headersA = {
      host: LAN_HOST, origin: `http://${LAN_HOST}`, authorization: `Bearer ${deviceA.deviceToken}`,
    };

    const cross = await app.inject({
      method: 'POST', url: `/api/v1/pair/devices/${deviceB.deviceId}/rotate`, remoteAddress: FAKE_LAN, headers: headersA,
    });
    expect(cross.statusCode).toBe(403);
    expect(cross.json()).toMatchObject({ code: 'forbidden' });

    const self = await app.inject({
      method: 'POST', url: `/api/v1/pair/devices/${deviceA.deviceId}/rotate`, remoteAddress: FAKE_LAN, headers: headersA,
    });
    expect(self.statusCode).toBe(200);
    const rotated = self.json() as { deviceId: string; deviceToken: string };
    expect(rotated.deviceId).toBe(deviceA.deviceId);
    expect(rotated.deviceToken).not.toBe(deviceA.deviceToken);

    const stale = await app.inject({
      method: 'GET', url: '/probe', remoteAddress: FAKE_LAN, headers: headersA,
    });
    expect(stale.statusCode).toBe(401);
    const current = await app.inject({
      method: 'GET', url: '/probe', remoteAddress: FAKE_LAN,
      headers: { ...headersA, authorization: `Bearer ${rotated.deviceToken}` },
    });
    expect(current.statusCode).toBe(200);

    const host = await app.inject({
      method: 'POST', url: `/api/v1/pair/devices/${deviceB.deviceId}/rotate`, remoteAddress: '127.0.0.1',
      headers: { host: LOOPBACK_HOST },
    });
    expect(host.statusCode).toBe(200);
    expect(host.json()).toMatchObject({ deviceId: deviceB.deviceId, deviceToken: expect.any(String) });
  });
});
