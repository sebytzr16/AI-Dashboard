import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsService } from '../../src/settings/SettingsService.js';

const enumerate = vi.hoisted(() => vi.fn());
const addressFor = vi.hoisted(() => vi.fn());

vi.mock('../../src/settings/LanInterfaces.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/settings/LanInterfaces.js')>(),
  listLanInterfaces: enumerate,
  primaryLanAddress: vi.fn(async () => null),
  addressForInterface: addressFor,
}));

const entry = (name: string, address: string) => ({
  name, address, family: 'IPv4' as const, netmask: '255.255.255.0', cidr: null, mac: '02:01:02:03:04:05', virtual: false,
});

let dataDir: string;
let service: SettingsService;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'aidash-lan-last-'));
  service = new SettingsService({ dataDir });
  enumerate.mockReturnValue([entry('Ethernet', '10.0.0.10')]);
  addressFor.mockImplementation((name: string) => (name === 'Ethernet' ? '10.0.0.10' : null));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe('LAN last address retention', () => {
  it('clears the previous adapter last address when switching to an unavailable interface', async () => {
    await service.update({ lanInterface: 'Ethernet' });
    expect(service.read()).toMatchObject({ lanInterface: 'Ethernet', lanLastAddress: '10.0.0.10' });

    // LAN stays disabled, so an unavailable Wi-Fi choice is allowed but must not
    // inherit the Ethernet address it never owned.
    await service.update({ lanInterface: 'Wi-Fi' });
    expect(service.read()).toMatchObject({ lanInterface: 'Wi-Fi', lanLastAddress: null });
  });

  it('retains a prior observation only for the same interface choice', async () => {
    await service.update({ lanInterface: 'Ethernet' });
    addressFor.mockReturnValue(null);
    await service.update({ lanInterface: 'Ethernet' });
    expect(service.read()).toMatchObject({ lanInterface: 'Ethernet', lanLastAddress: '10.0.0.10' });
  });
});
