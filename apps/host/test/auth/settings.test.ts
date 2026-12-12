import { existsSync, mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import type { DashboardSnapshot } from '@aidash/contracts';
import { AuthService } from '../../src/auth/AuthService.js';
import { SettingsService } from '../../src/settings/SettingsService.js';
import { registerSettingsRoutes } from '../../src/app/routes/settings.js';
import { resolveLanAddress } from '../../src/app/config.js';
import { listLanInterfaces, primaryLanAddress } from '../../src/settings/LanInterfaces.js';
import type { LanInterface } from '../../src/settings/LanInterfaces.js';

const FAKE_LAN = '192.168.1.10';
const WIFI: LanInterface = {
  name: 'Wi-Fi', address: FAKE_LAN, family: 'IPv4', netmask: '255.255.255.0', cidr: null,
  mac: '02:01:02:03:04:05', virtual: false,
};
const LOOPBACK_HOST = '127.0.0.1:4317';
const LAN_HOST = `${FAKE_LAN}:4317`;
const cleanup: Array<() => Promise<void> | void> = [];

vi.mock('../../src/settings/LanInterfaces.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/settings/LanInterfaces.js')>(),
  listLanInterfaces: vi.fn(),
  primaryLanAddress: vi.fn(),
}));

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

async function makeApp(): Promise<{
  app: FastifyInstance;
  settings: SettingsService;
  auth: AuthService;
  settingsFile: string;
}> {
  const dataDir = mkdtempSync(join(tmpdir(), 'aidash-settings-route-'));
  const settings = new SettingsService({ dataDir });
  const auth = new AuthService([], { dataDir, lanAddress: () => FAKE_LAN });
  const app = fastify({ logger: false });
  registerSettingsRoutes(
    app,
    () => ({ panels: [] } as unknown as DashboardSnapshot),
    { settings, auth },
  );
  await app.ready();
  cleanup.push(async () => {
    await app.close();
    await auth.flush();
    rmSync(auth.filePath, { force: true });
    rmSync(settings.filePath, { force: true });
    rmdirSync(dataDir);
  });
  vi.mocked(listLanInterfaces).mockReturnValue([WIFI]);
  vi.mocked(primaryLanAddress).mockResolvedValue(FAKE_LAN);
  return { app, settings, auth, settingsFile: join(dataDir, 'settings.json') };
}

async function pairToken(auth: AuthService): Promise<string> {
  const invitation = await auth.begin({}, '127.0.0.1');
  const secret = new URL(invitation.pairingUrl).hash.replace(/^#/, '');
  const { deviceToken } = await auth.complete({ code: secret, confirmationCode: invitation.code, deviceName: 'Tablet' }, FAKE_LAN);
  return deviceToken;
}

describe('settings routes', () => {
  it('serves settings to loopback without a token', async () => {
    const { app } = await makeApp();
    const response = await app.inject({
      method: 'GET', url: '/api/v1/settings', remoteAddress: '127.0.0.1',
      headers: { host: LOOPBACK_HOST },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toMatchObject({ port: 4317, allowLoopbackWithoutToken: true });
  });

  it('requires a token from a LAN client and accepts a paired device token', async () => {
    const { app, auth } = await makeApp();
    const denied = await app.inject({
      method: 'GET', url: '/api/v1/settings', remoteAddress: FAKE_LAN,
      headers: { host: LAN_HOST, origin: `http://${LAN_HOST}` },
    });
    expect(denied.statusCode).toBe(401);

    const token = await pairToken(auth);
    const allowed = await app.inject({
      method: 'GET', url: '/api/v1/settings', remoteAddress: FAKE_LAN,
      headers: { host: LAN_HOST, origin: `http://${LAN_HOST}`, authorization: `Bearer ${token}` },
    });
    expect(allowed.statusCode).toBe(200);
  });

  it('applies a valid patch and persists valid JSON', async () => {
    const { app, settingsFile } = await makeApp();
    const response = await app.inject({
      method: 'PATCH', url: '/api/v1/settings', remoteAddress: '127.0.0.1',
      headers: { host: LOOPBACK_HOST }, payload: { privacyMode: true, maxContentMB: 128 },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ privacyMode: true, maxContentMB: 128 });
    expect(existsSync(settingsFile)).toBe(true);
    expect(JSON.parse(readFileSync(settingsFile, 'utf8'))).toMatchObject({ privacyMode: true, maxContentMB: 128 });
  });

  it('saves per-integration agent roles through the settings route', async () => {
    const { app, settingsFile } = await makeApp();
    const agentRoles = { claude: 'orchestrator', codex: 'reviewer', 'custom-tool': 'none' };
    const response = await app.inject({
      method: 'PATCH', url: '/api/v1/settings', remoteAddress: '127.0.0.1',
      headers: { host: LOOPBACK_HOST }, payload: { agentRoles },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ agentRoles });
    expect(JSON.parse(readFileSync(settingsFile, 'utf8'))).toMatchObject({ agentRoles });
  });

  it('keeps the other tool roles when a patch changes only one role', async () => {
    const { app, settings, settingsFile } = await makeApp();
    const response = await app.inject({
      method: 'PATCH', url: '/api/v1/settings', remoteAddress: '127.0.0.1',
      headers: { host: LOOPBACK_HOST }, payload: { agentRoles: { codex: 'reviewer' } },
    });
    expect(response.statusCode).toBe(200);
    const expected = { claude: 'orchestrator', codex: 'reviewer', opencode: 'worker' };
    expect(response.json()).toMatchObject({ agentRoles: expected });
    expect(settings.read().agentRoles).toEqual(expected);
    expect(JSON.parse(readFileSync(settingsFile, 'utf8'))).toMatchObject({ agentRoles: expected });
  });

  it('restricts sensitive changes to the host while accepting device preferences', async () => {
    const { app, auth, settings } = await makeApp();
    const token = await pairToken(auth);
    const patch = (payload: Record<string, unknown>) => app.inject({
      method: 'PATCH', url: '/api/v1/settings', remoteAddress: FAKE_LAN,
      headers: { host: LAN_HOST, origin: `http://${LAN_HOST}`, authorization: `Bearer ${token}` }, payload,
    });
    for (const payload of [
      { lanEnabled: true }, { lanInterface: FAKE_LAN }, { captureContent: true }, { maxContentMB: 128 },
    ]) {
      const denied = await patch(payload);
      expect(denied.statusCode).toBe(403);
      expect(denied.json()).toMatchObject({ code: 'loopback_only' });
    }
    expect((await patch({ reducedMotion: 'reduce' })).statusCode).toBe(200);
    expect(settings.read()).toMatchObject({ lanEnabled: false, captureContent: false, maxContentMB: 64 });
  });

  it('requires the local role to change host alert policy', async () => {
    const { app, auth, settings, settingsFile } = await makeApp();
    const token = await pairToken(auth);
    const original = settings.read();
    const thresholds = { stallMinutes: 10, contextWarnPct: 90 };
    const suppressedAlertRules = ['adapter_health'];
    const notifications = { ...original.notifications, agentErrors: false };
    const alertSound = !original.alertSound;
    for (const payload of [{ suppressedAlertRules }, { thresholds, theme: 'dark' }, { notifications }, { alertSound }]) {
      for (const [remoteAddress, host] of [[FAKE_LAN, LAN_HOST], ['127.0.0.1', LOOPBACK_HOST]] as const) {
        const denied = await app.inject({
          method: 'PATCH', url: '/api/v1/settings', remoteAddress,
          headers: { host, authorization: `Bearer ${token}` }, payload,
        });
        expect(denied.statusCode).toBe(403);
      }
    }
    expect(settings.read()).toEqual(original);
    expect(existsSync(settingsFile)).toBe(false);
    const local = await app.inject({
      method: 'PATCH', url: '/api/v1/settings', headers: { host: LOOPBACK_HOST },
      payload: { suppressedAlertRules, thresholds, notifications, alertSound },
    });
    expect(local.statusCode).toBe(200);
    expect(JSON.parse(readFileSync(settingsFile, 'utf8'))).toMatchObject({
      suppressedAlertRules, thresholds, notifications: { ...notifications, sound: alertSound }, alertSound,
    });
  });

  it('lists LAN choices and resolves Automatic to the primary address', async () => {
    const { app, settings } = await makeApp();
    expect((await app.inject('/api/v1/settings')).json()).toMatchObject({
      lanResolvable: true,
      automaticLanAddress: FAKE_LAN,
      lanInterfaces: [{ name: 'Wi-Fi', address: FAKE_LAN, family: 'IPv4', virtual: false }],
    });
    const response = await app.inject({ method: 'PATCH', url: '/api/v1/settings', payload: { lanEnabled: true } });
    expect(response.statusCode).toBe(200);
    expect(await resolveLanAddress(settings.read())).toBe(FAKE_LAN);
  });

  it('shares reads, refreshes once for a LAN PATCH, and caches its result for 30 seconds', async () => {
    const { app } = await makeApp();
    const lookup = vi.mocked(primaryLanAddress).mockClear();
    const list = vi.mocked(listLanInterfaces).mockClear();
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const responses = await Promise.all(Array.from({ length: 5 }, () => app.inject('/api/v1/settings')));
      expect(responses.every(({ statusCode }) => statusCode === 200)).toBe(true);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(list).toHaveBeenCalledTimes(1);

      now += 10_000;
      const patch = await app.inject({ method: 'PATCH', url: '/api/v1/settings', payload: { lanEnabled: true } });
      expect(patch.statusCode).toBe(200);
      expect(patch.json()).toMatchObject({ lanResolvable: true, automaticLanAddress: FAKE_LAN });
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(list).toHaveBeenCalledTimes(2);
      expect((await app.inject('/api/v1/settings')).json()).toMatchObject({ lanResolvable: true });
      expect(lookup).toHaveBeenCalledTimes(2);

      now += 29_999;
      await app.inject('/api/v1/settings');
      expect(lookup).toHaveBeenCalledTimes(2);
      now += 1;
      lookup.mockResolvedValueOnce(null);
      expect((await app.inject('/api/v1/settings')).json()).toMatchObject({ lanResolvable: false });
      expect(lookup).toHaveBeenCalledTimes(3);
      expect(list).toHaveBeenCalledTimes(3);
    } finally {
      clock.mockRestore();
    }
  });

  it.each([null, FAKE_LAN])('validates LAN selection %s against newly disconnected and connected adapters', async (lanInterface) => {
    const { app, settings, settingsFile } = await makeApp();
    const manualAddress = '192.168.1.20';
    const manual = { ...WIFI, name: 'Ethernet', address: manualAddress };
    const list = vi.mocked(listLanInterfaces);
    const lookup = vi.mocked(primaryLanAddress);
    expect((await app.inject('/api/v1/settings')).json()).toMatchObject({ automaticLanAddress: FAKE_LAN });

    list.mockReturnValue([]);
    lookup.mockResolvedValue(null);
    const patch = (choice: string | null) => app.inject({
      method: 'PATCH', url: '/api/v1/settings', payload: { lanEnabled: true, lanInterface: choice },
    });
    expect((await patch(lanInterface)).statusCode).toBe(409);
    expect(settings.read().lanEnabled).toBe(false);
    expect(existsSync(settingsFile)).toBe(false);
    expect((await app.inject('/api/v1/settings')).json()).toMatchObject({ lanResolvable: false, automaticLanAddress: null });

    list.mockReturnValue([WIFI, manual]);
    lookup.mockResolvedValue(FAKE_LAN);
    const saved = await patch(manualAddress);
    expect(saved.statusCode).toBe(200);
    const expected = { lanInterface: 'Ethernet', lanResolvable: true, automaticLanAddress: FAKE_LAN };
    expect(saved.json()).toMatchObject(expected);
    expect((await app.inject('/api/v1/settings')).json()).toMatchObject(expected);
  });

  it('rejects enabling LAN without an available interface', async () => {
    const { app, settings, settingsFile } = await makeApp();
    vi.mocked(listLanInterfaces).mockReturnValue([]);
    vi.mocked(primaryLanAddress).mockResolvedValue(null);
    expect(await resolveLanAddress({ ...settings.read(), lanEnabled: true, lanInterface: FAKE_LAN })).toBeNull();
    for (const lanInterface of [null, FAKE_LAN]) {
      const response = await app.inject({
        method: 'PATCH', url: '/api/v1/settings', payload: { lanEnabled: true, lanInterface },
      });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ code: 'lan_unavailable', message: expect.stringMatching(/LAN interface/) });
    }
    expect(settings.read().lanEnabled).toBe(false);
    expect(existsSync(settingsFile)).toBe(false);
  });

  it('allows a manual virtual IPv4 choice that Automatic cannot use', async () => {
    const entry = { name: 'WireGuard', address: FAKE_LAN, family: 'IPv4', virtual: true } as const;
    const { app, settings, settingsFile } = await makeApp();
    vi.mocked(listLanInterfaces).mockReturnValue([{ ...entry, netmask: '', cidr: null, mac: '' }]);
    vi.mocked(primaryLanAddress).mockResolvedValue(null);
    const patch = (payload: object) => app.inject({ method: 'PATCH', url: '/api/v1/settings', payload });

    const automatic = await patch({ lanEnabled: true });
    expect(automatic.statusCode).toBe(409);
    expect(automatic.json()).toMatchObject({ code: 'lan_unavailable' });
    expect(existsSync(settingsFile)).toBe(false);

    const manual = await patch({ lanEnabled: true, lanInterface: entry.address });
    expect(manual.statusCode).toBe(200);
    expect(manual.json()).toMatchObject({ lanResolvable: true, lanInterface: entry.name });
    expect(await resolveLanAddress(settings.read())).toBe(entry.address);
    expect((await patch({ lanInterface: null })).statusCode).toBe(409);
    expect(settings.read().lanInterface).toBe(entry.name);
  });

  it('rejects an IPv6-only interface because the LAN listener is IPv4 only', async () => {
    const { app, settingsFile } = await makeApp();
    vi.mocked(listLanInterfaces).mockReturnValue([{
      name: 'Wi-Fi', address: 'fd12::1', family: 'IPv6', netmask: '', cidr: null, mac: '', virtual: false,
    }]);
    vi.mocked(primaryLanAddress).mockResolvedValue(null);
    const response = await app.inject({
      method: 'PATCH', url: '/api/v1/settings', payload: { lanEnabled: true, lanInterface: 'Wi-Fi' },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'lan_unavailable' });
    expect(existsSync(settingsFile)).toBe(false);
  });

  it('ignores a stale IPv6 last address when the chosen interface has an IPv4', async () => {
    const { app } = await makeApp();
    const response = await app.inject({
      method: 'PATCH', url: '/api/v1/settings', payload: { lanEnabled: true, lanInterface: 'Wi-Fi' },
    });
    expect(response.statusCode).toBe(200);
    const settings = (await app.inject('/api/v1/settings')).json();
    expect(await resolveLanAddress({ ...settings, lanLastAddress: 'fd12::1' })).toBe(FAKE_LAN);
  });

  it('accepts an interface name containing a colon', async () => {
    const { app } = await makeApp();
    const response = await app.inject({
      method: 'PATCH', url: '/api/v1/settings', payload: { lanInterface: 'Wi-Fi: Office' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().lanInterface).toBe('Wi-Fi: Office');
  });

  it('serves empty LAN choices instead of failing when enumeration throws', async () => {
    const { app } = await makeApp();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(listLanInterfaces).mockImplementationOnce(() => {
      throw new Error('enumeration failed');
    });
    const response = await app.inject('/api/v1/settings');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ lanInterfaces: [], automaticLanAddress: null });
    expect(warn).toHaveBeenCalled();
  });

  it('rejects a client-written lanLastAddress', async () => {
    const { app, settingsFile } = await makeApp();
    const response = await app.inject({
      method: 'PATCH', url: '/api/v1/settings', payload: { lanLastAddress: '192.168.1.99' },
    });
    expect(response.statusCode).toBe(400);
    expect(existsSync(settingsFile)).toBe(false);
  });

  it('rejects a legacy address selection that has no owner instead of choosing Automatic', async () => {
    const { app, settings, settingsFile } = await makeApp();
    const response = await app.inject({
      method: 'PATCH', url: '/api/v1/settings', payload: { lanEnabled: true, lanInterface: '192.168.1.99' },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'lan_unavailable' });
    expect(settings.read().lanInterface).toBeNull();
    expect(existsSync(settingsFile)).toBe(false);
  });

  it.each([
    ['LAN toggle', { lanEnabled: true }],
    ['LAN interface', { lanInterface: 'Wi-Fi' }],
    ['port', { port: 44317 }],
  ] as const)('reports a pending restart for the %s until startup or a revert', async (_label, payload) => {
    const { app, settings, auth, settingsFile } = await makeApp();
    const original = settings.read();
    const patch = (changes: object) => app.inject({ method: 'PATCH', url: '/api/v1/settings', payload: changes });
    expect((await app.inject('/api/v1/settings')).json()).toMatchObject({ restartRequired: false });
    expect((await patch(payload)).json()).toMatchObject({ ...payload, restartRequired: true });
    expect((await patch({ reducedMotion: 'reduce' })).json()).toMatchObject({ restartRequired: true });
    expect((await app.inject('/api/v1/settings')).json()).toMatchObject({ restartRequired: true });
    expect(JSON.parse(readFileSync(settingsFile, 'utf8'))).not.toHaveProperty('restartRequired');

    const restarted = fastify();
    try {
      registerSettingsRoutes(restarted, () => ({} as DashboardSnapshot), { settings, auth });
      expect((await restarted.inject('/api/v1/settings')).json()).toMatchObject({ ...payload, restartRequired: false });
    } finally {
      await restarted.close();
    }
    const { lanEnabled, lanInterface, port } = original;
    expect((await patch({ lanEnabled, lanInterface, port })).json()).toMatchObject({ restartRequired: false });
  });

  it('rejects unknown keys, bad types and unnamed bodies without writing', async () => {
    const { app, settingsFile } = await makeApp();
    for (const payload of [
      { unknownKey: true },
      { port: 'four thousand' },
      { thresholds: { stallMinutes: 'five', contextWarnPct: 85 } },
      { panels: 'none' },
      { lanInterface: '0.0.0.0' },
      { lanInterface: '010.0.0.1' },
    ]) {
      const response = await app.inject({
        method: 'PATCH', url: '/api/v1/settings', remoteAddress: '127.0.0.1',
        headers: { host: LOOPBACK_HOST }, payload,
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ code: 'invalid_settings', message: 'Settings request is invalid' });
    }
    expect(existsSync(settingsFile)).toBe(false);
  });

  it('rejects cross-origin writes from loopback', async () => {
    const { app, settingsFile } = await makeApp();
    const response = await app.inject({
      method: 'PATCH', url: '/api/v1/settings', remoteAddress: '127.0.0.1',
      headers: { host: LOOPBACK_HOST, origin: 'https://evil.example' },
      payload: { privacyMode: true },
    });
    expect(response.statusCode).toBe(403);
    expect(existsSync(settingsFile)).toBe(false);
  });
});
