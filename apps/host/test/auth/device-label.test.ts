import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import type { PairBeginResponse, PairDeviceRenameResponse, PairDevicesResponse } from '@aidash/contracts';
import { AuthService } from '../../src/auth/AuthService.js';
import { defaultDeviceLabel, validDeviceLabel } from '../../src/auth/deviceLabel.js';
import { registerPairingRoutes } from '../../src/app/routes/pairing.js';

const FAKE_LAN = '192.168.1.10';
const LOOPBACK_HOST = '127.0.0.1:4317';
const LAN_HOST = `${FAKE_LAN}:4317`;
const GALAXY_TAB_UA =
  'Mozilla/5.0 (Linux; Android 11; SM-T725) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/96.0.4664.104 Safari/537.36';
const GALAXY_TAB_S_PEN_UA =
  'Mozilla/5.0 (Linux; Android 12; SM-P610) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/110.0.0.0 Safari/537.36';
const PIXEL_TABLET_UA =
  'Mozilla/5.0 (Linux; Android 13; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

async function makeApp(): Promise<{ app: FastifyInstance; auth: AuthService; dataDir: string }> {
  const dataDir = mkdtempSync(join(tmpdir(), 'aidash-device-label-'));
  const auth = new AuthService([], { dataDir, port: 4317, lanAddress: () => FAKE_LAN });
  const app = fastify({ logger: false });
  registerPairingRoutes(app, { auth });
  await app.ready();
  cleanup.push(async () => {
    await app.close();
    await auth.flush();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return { app, auth, dataDir };
}

function secretFrom(pairingUrl: string): string {
  return new URL(pairingUrl).hash.replace(/^#/, '');
}

async function pairDevice(
  app: FastifyInstance,
  auth: AuthService,
  payload: { deviceName?: string; userAgent?: string } = {},
): Promise<{ deviceId: string; deviceToken: string }> {
  const invitation = await auth.begin();
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/pair/complete',
    remoteAddress: FAKE_LAN,
    headers: {
      host: LAN_HOST,
      origin: `http://${LAN_HOST}`,
      ...(payload.userAgent === undefined ? {} : { 'user-agent': payload.userAgent }),
    },
    payload: {
      code: secretFrom(invitation.pairingUrl),
      confirmationCode: invitation.code,
      ...(payload.deviceName === undefined ? {} : { deviceName: payload.deviceName }),
    },
  });
  expect(response.statusCode).toBe(200);
  return response.json() as { deviceId: string; deviceToken: string };
}

function rename(
  app: FastifyInstance,
  deviceId: string,
  label: unknown,
  remoteAddress = '127.0.0.1',
) {
  return app.inject({
    method: 'PATCH',
    url: `/api/v1/pair/devices/${deviceId}`,
    remoteAddress,
    headers: { host: remoteAddress === '127.0.0.1' ? LOOPBACK_HOST : LAN_HOST },
    payload: { label },
  });
}

describe('paired device labels', () => {
  it('uses a readable User-Agent label when the client does not name the device', async () => {
    const { app, auth } = await makeApp();
    const paired = await pairDevice(app, auth, { userAgent: GALAXY_TAB_UA });

    const devices = await app.inject({
      method: 'GET', url: '/api/v1/pair/devices', remoteAddress: '127.0.0.1', headers: { host: LOOPBACK_HOST },
    });
    expect(devices.statusCode).toBe(200);
    expect((devices.json() as PairDevicesResponse).devices).toMatchObject([
      { deviceId: paired.deviceId, name: 'Galaxy Tab (Chrome)' },
    ]);
  });

  it('recognizes a Galaxy Tab model that uses the S Pen prefix', async () => {
    const { app, auth } = await makeApp();
    await pairDevice(app, auth, { userAgent: GALAXY_TAB_S_PEN_UA });

    expect(auth.listDevices()).toMatchObject([{ name: 'Galaxy Tab (Chrome)' }]);
  });

  it('keeps a readable model name when the User-Agent identifies the device', async () => {
    const { app, auth } = await makeApp();
    await pairDevice(app, auth, { userAgent: PIXEL_TABLET_UA });

    expect(auth.listDevices()).toMatchObject([{ name: 'Pixel Tablet (Chrome)' }]);
  });

  it('prefers an explicit device name over the User-Agent default', async () => {
    const { app, auth } = await makeApp();
    await pairDevice(app, auth, { userAgent: GALAXY_TAB_UA, deviceName: 'Kitchen tablet' });
    expect(auth.listDevices()).toMatchObject([{ name: 'Kitchen tablet' }]);
  });

  it('renames a paired device, trims the label and persists it', async () => {
    const { app, auth, dataDir } = await makeApp();
    const paired = await pairDevice(app, auth, { deviceName: 'Tablet' });

    const response = await rename(app, paired.deviceId, '  Living room  ');
    expect(response.statusCode).toBe(200);
    const body = response.json() as PairDeviceRenameResponse;
    expect(body.device).toMatchObject({ deviceId: paired.deviceId, name: 'Living room' });
    expect(body.device).not.toHaveProperty('tokenDigest');

    const reloaded = new AuthService([], { dataDir, port: 4317, lanAddress: () => FAKE_LAN });
    expect(reloaded.listDevices()).toMatchObject([{ deviceId: paired.deviceId, name: 'Living room' }]);
  });

  it('rejects empty, overlong and control-character labels', async () => {
    const { app, auth } = await makeApp();
    const paired = await pairDevice(app, auth);

    for (const label of ['   ', 'x'.repeat(41), 'line\nbreak', 42, null]) {
      const response = await rename(app, paired.deviceId, label);
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: 'invalid_request' });
    }
    expect(auth.listDevices()).toMatchObject([{ deviceId: paired.deviceId, name: 'Paired device' }]);

    expect((await rename(app, paired.deviceId, 'x'.repeat(40))).statusCode).toBe(200);
  });

  it('rejects Unicode bidi control characters when pairing and renaming', async () => {
    const { app, auth } = await makeApp();
    const bidiLabels = ['\u202eKitchen', 'Kitchen\u2066', '\u200eTablet', '\u061cTab'];
    for (const deviceName of bidiLabels) {
      const response = await app.inject({
        method: 'POST', url: '/api/v1/pair/complete', remoteAddress: FAKE_LAN,
        headers: { host: LAN_HOST, origin: `http://${LAN_HOST}` },
        payload: { code: 'x'.repeat(22), confirmationCode: '123456', deviceName },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: 'invalid_request' });
    }
    const paired = await pairDevice(app, auth, { deviceName: 'Tablet' });
    for (const label of bidiLabels) {
      expect((await rename(app, paired.deviceId, label)).statusCode).toBe(400);
    }
    expect(auth.listDevices()).toMatchObject([{ deviceId: paired.deviceId, name: 'Tablet' }]);
  });

  it('keeps the default device label valid', () => {
    expect(validDeviceLabel(defaultDeviceLabel(GALAXY_TAB_UA))).toBe(true);
    expect(defaultDeviceLabel(`\u202e${GALAXY_TAB_UA}`)).toBe('Galaxy Tab (Chrome)');
  });

  it('returns 404 for an unknown device and keeps administration loopback-only', async () => {
    const { app, auth } = await makeApp();
    const paired = await pairDevice(app, auth);

    const missing = await rename(app, 'dev_missing', 'Kitchen');
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ code: 'unknown_device' });

    const remote = await app.inject({
      method: 'PATCH',
      url: `/api/v1/pair/devices/${paired.deviceId}`,
      remoteAddress: FAKE_LAN,
      headers: {
        host: LAN_HOST,
        origin: `http://${LAN_HOST}`,
        authorization: `Bearer ${paired.deviceToken}`,
      },
      payload: { label: 'Kitchen' },
    });
    expect(remote.statusCode).toBe(403);
    expect(remote.json()).toMatchObject({ code: 'loopback_only' });
    expect(auth.listDevices()).toMatchObject([{ name: 'Paired device' }]);
  });

  it('rejects unknown fields and a non-string label', async () => {
    const { app, auth } = await makeApp();
    const paired = await pairDevice(app, auth);

    const unknown = await app.inject({
      method: 'PATCH',
      url: `/api/v1/pair/devices/${paired.deviceId}`,
      remoteAddress: '127.0.0.1',
      headers: { host: LOOPBACK_HOST },
      payload: { label: 'Kitchen', unexpected: true },
    });
    expect(unknown.statusCode).toBe(400);

    const missing = await app.inject({
      method: 'PATCH',
      url: `/api/v1/pair/devices/${paired.deviceId}`,
      remoteAddress: '127.0.0.1',
      headers: { host: LOOPBACK_HOST },
      payload: {},
    });
    expect(missing.statusCode).toBe(400);
  });
});
