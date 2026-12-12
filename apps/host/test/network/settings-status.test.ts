import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fastify from 'fastify';
import type { DashboardSnapshot, ListenerStatus, NetworkProfile } from '@aidash/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthService } from '../../src/auth/AuthService.js';
import { registerSettingsRoutes } from '../../src/app/routes/settings.js';
import { SettingsService } from '../../src/settings/SettingsService.js';

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

const loopback: ListenerStatus = {
  kind: 'loopback', address: '127.0.0.1', port: 4317, protocol: 'http', state: 'listening',
  error: null, savedInterface: null, appliedInterface: '127.0.0.1', appliedAddress: '127.0.0.1',
  lastAddressChange: null,
};
const lanFailed: ListenerStatus = {
  kind: 'lan', address: '192.168.1.10', port: 4317, protocol: 'http', state: 'failed',
  error: 'EADDRINUSE', savedInterface: 'Wi-Fi', appliedInterface: null, appliedAddress: null,
  lastAddressChange: '2026-12-12T00:00:00.000Z',
};
const profiles: NetworkProfile[] = [{ interfaceAlias: 'Wi-Fi', category: 'Public' }];

describe('settings listener truth', () => {
  it('returns live listener state, saved interface, applied address and network category', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aidash-status-'));
    const settings = new SettingsService({ dataDir });
    // The persisted choice is the source for savedInterface in every response.
    await settings.update({ lanInterface: 'Wi-Fi' });
    const auth = new AuthService([], { dataDir });
    const app = fastify({ logger: false });
    registerSettingsRoutes(app, () => ({}) as DashboardSnapshot, {
      settings,
      auth,
      listeners: () => [loopback, lanFailed],
      networkProfiles: async () => profiles,
    });
    await app.ready();
    cleanup.push(async () => {
      await app.close();
      await auth.flush();
      rmSync(dataDir, { recursive: true, force: true });
    });

    const response = await app.inject('/api/v1/settings');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      listeners: [loopback, lanFailed],
      networkProfiles: profiles,
      restartRequired: false,
    });
  });

  it('reports the newly saved interface while keeping the bound interface separate', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aidash-status-saved-'));
    const settings = new SettingsService({ dataDir });
    const running: ListenerStatus = {
      ...lanFailed,
      state: 'listening',
      error: null,
      savedInterface: 'Wi-Fi',
      appliedInterface: 'Wi-Fi',
      appliedAddress: '192.168.1.10',
    };
    const auth = new AuthService([], { dataDir });
    const app = fastify({ logger: false });
    registerSettingsRoutes(app, () => ({}) as DashboardSnapshot, {
      settings,
      auth,
      // The listener still follows the startup choice while a new one is pending.
      listeners: () => [loopback, running],
    });
    await app.ready();
    cleanup.push(async () => {
      await app.close();
      await auth.flush();
      rmSync(dataDir, { recursive: true, force: true });
    });

    await settings.update({ lanInterface: 'Ethernet' });
    const response = await app.inject('/api/v1/settings');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ restartRequired: true });
    expect(response.json().listeners[1]).toMatchObject({
      savedInterface: 'Ethernet',
      appliedInterface: 'Wi-Fi',
      appliedAddress: '192.168.1.10',
    });
    expect(settings.read().lanInterface).toBe('Ethernet');
  });
});
