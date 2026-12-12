import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { NetworkInterfaceInfo } from 'node:os';
import { networkInterfaces, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import fastify from 'fastify';
import type { DashboardSnapshot } from '@aidash/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from '../../src/auth/AuthService.js';
import { registerSettingsRoutes } from '../../src/app/routes/settings.js';
import { SettingsService } from '../../src/settings/SettingsService.js';

vi.mock('node:os', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:os')>(),
  networkInterfaces: vi.fn(),
  platform: vi.fn(),
}));

const ipv4 = (address: string): NetworkInterfaceInfo => ({
  family: 'IPv4', address, netmask: '255.255.255.0', internal: false, cidr: null, mac: '02:01:02:03:04:05',
});

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'aidash-migration-'));
  vi.mocked(platform).mockReturnValue('win32');
  vi.mocked(networkInterfaces).mockReturnValue({ 'Wi-Fi': [ipv4('192.168.1.10')] });
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
  vi.mocked(networkInterfaces).mockReset();
  vi.restoreAllMocks();
});

function writeSettings(value: Record<string, unknown>): void {
  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify(value), 'utf8');
}

function readSettings(): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8')) as Record<string, unknown>;
}

describe('LAN interface name migration', () => {
  it('maps a legacy saved address to the interface that currently owns it and persists the name', async () => {
    writeSettings({ lanEnabled: true, lanInterface: '192.168.1.10' });
    const service = new SettingsService({ dataDir });
    await service.initialize();
    expect(service.read()).toMatchObject({ lanInterface: 'Wi-Fi', lanLastAddress: '192.168.1.10' });
    expect(readSettings()).toMatchObject({ lanInterface: 'Wi-Fi', lanLastAddress: '192.168.1.10' });
  });

  it('clears the choice and warns when no interface has the legacy address', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    writeSettings({ lanEnabled: true, lanInterface: '192.168.1.99' });
    const service = new SettingsService({ dataDir });
    await service.initialize();
    expect(service.read()).toMatchObject({ lanInterface: null, lanLastAddress: '192.168.1.99' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no longer exists'));
    expect(readSettings()).toMatchObject({ lanInterface: null, lanLastAddress: '192.168.1.99' });
  });

  it('keeps the migrated interface name after a restart once DHCP changed the address', async () => {
    writeSettings({ lanEnabled: true, lanInterface: '192.168.1.10' });
    const first = new SettingsService({ dataDir });
    await first.initialize();
    expect(first.read().lanInterface).toBe('Wi-Fi');

    // DHCP assigns a new address before the next start; the name must survive.
    vi.mocked(networkInterfaces).mockReturnValue({ 'Wi-Fi': [ipv4('192.168.1.20')] });
    const second = new SettingsService({ dataDir });
    await second.initialize();
    expect(second.read()).toMatchObject({ lanInterface: 'Wi-Fi', lanLastAddress: '192.168.1.10' });
    expect(readSettings().lanInterface).toBe('Wi-Fi');
  });

  it('stores a patched legacy address as the interface name', async () => {
    const service = new SettingsService({ dataDir });
    await service.update({ lanEnabled: true, lanInterface: '192.168.1.10' });
    expect(service.read()).toMatchObject({ lanInterface: 'Wi-Fi', lanLastAddress: '192.168.1.10' });
  });

  it('tracks the current address when the same name is patched again', async () => {
    vi.mocked(networkInterfaces).mockReturnValue({ 'Wi-Fi': [ipv4('192.168.1.20')] });
    const service = new SettingsService({ dataDir });
    await service.update({ lanEnabled: true, lanInterface: 'Wi-Fi' });
    expect(service.read()).toMatchObject({ lanInterface: 'Wi-Fi', lanLastAddress: '192.168.1.20' });
  });

  it('rejects an explicit address with no owner instead of silently choosing Automatic', async () => {
    const service = new SettingsService({ dataDir });
    await expect(service.update({ lanEnabled: true, lanInterface: '192.168.1.99' }))
      .rejects.toThrow(/No available LAN interface/);
    expect(service.read()).toMatchObject({ lanEnabled: false, lanInterface: null });
  });

  it('keeps settings usable when interface enumeration fails', async () => {
    writeSettings({ lanEnabled: true, lanInterface: '192.168.1.10' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(networkInterfaces).mockImplementation(() => {
      throw new Error('enumeration failed');
    });
    const service = new SettingsService({ dataDir });
    await expect(service.initialize()).resolves.toBeUndefined();
    expect(service.read().lanInterface).toBe('192.168.1.10');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('discovery failed'), expect.any(String));
  });

  it('answers with the migrated interface when a settings request completes a deferred migration', async () => {
    writeSettings({ lanEnabled: true, lanInterface: '192.168.1.10' });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(networkInterfaces).mockImplementation(() => {
      throw new Error('enumeration failed');
    });
    const service = new SettingsService({ dataDir });
    await service.initialize();
    expect(service.read().lanInterface).toBe('192.168.1.10');

    // The next request enumerates successfully and completes the migration.
    vi.mocked(networkInterfaces).mockReturnValue({ 'Wi-Fi': [ipv4('192.168.1.10')] });
    const auth = new AuthService([], { dataDir });
    const app = fastify({ logger: false });
    registerSettingsRoutes(app, () => ({}) as DashboardSnapshot, { settings: service, auth });
    await app.ready();
    try {
      const response = await app.inject('/api/v1/settings');
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ lanInterface: 'Wi-Fi', lanLastAddress: '192.168.1.10' });
      expect(service.read().lanInterface).toBe('Wi-Fi');
    } finally {
      await app.close();
      await auth.flush();
    }
  });

  it('records only server-observed addresses and ignores stale interface names', async () => {
    const service = new SettingsService({ dataDir });
    await service.update({ lanEnabled: true, lanInterface: 'Wi-Fi' });
    await service.recordLanAddress('Wi-Fi', '192.168.1.20');
    expect(service.read().lanLastAddress).toBe('192.168.1.20');
    expect(readSettings().lanLastAddress).toBe('192.168.1.20');

    // A late observation for an interface the user no longer chose is dropped.
    await service.recordLanAddress('Ethernet', '10.0.0.5');
    expect(service.read().lanLastAddress).toBe('192.168.1.20');
  });
});
