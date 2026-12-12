import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { networkInterfaces, platform } from 'node:os';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ipv4AddressForInterface, isLanAddress, lanInterfaceSnapshot, listLanInterfaces, primaryLanAddress,
  sortLanInterfacesForPicker,
} from '../../src/settings/LanInterfaces.js';

const { routeCommand } = vi.hoisted(() => ({
  routeCommand: vi.fn<(file: string, args: string[], options: unknown) => Promise<string>>(),
}));
vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execFile: (file: string, args: string[], options: unknown, callback: (error: Error | null, stdout: string) => void) => {
    void routeCommand(file, args, options).then((stdout) => callback(null, stdout), (error: Error) => callback(error, ''));
  },
}));
vi.mock('node:fs', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:fs')>(), existsSync: vi.fn(),
}));
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:fs/promises')>(), readFile: vi.fn(),
}));
vi.mock('node:os', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:os')>(), networkInterfaces: vi.fn(), platform: vi.fn(),
}));

const ipv4 = (address: string) => ({
  family: 'IPv4' as const, address, netmask: '255.255.255.0', internal: false, cidr: null, mac: '02:01:02:03:04:05',
});
const ipv6 = (address: string) => ({
  family: 'IPv6' as const, address, netmask: 'ffff:ffff:ffff:ffff::', internal: false, cidr: null, mac: '', scopeid: 0,
});

beforeEach(() => {
  vi.resetAllMocks();
  routeCommand.mockResolvedValue('');
  vi.mocked(readFile).mockResolvedValue('');
  vi.mocked(existsSync).mockReturnValue(false);
  vi.mocked(networkInterfaces).mockReturnValue({
    eth0: [ipv4('192.168.1.10')],
    eth1: [ipv4('10.0.0.10')],
  });
});

describe('private LAN addresses', () => {
  it('accepts only private IPv4 and IPv6 ULA literals', () => {
    for (const address of ['10.0.0.1', '172.16.0.1', '172.31.255.254', '192.168.1.1', 'fc00::1', 'FDFF::1']) {
      expect(isLanAddress(address), address).toBe(true);
    }
    for (const address of [
      '0.0.0.0', '8.8.8.8', '100.64.0.1', '127.0.0.2', '169.254.1.1', '172.15.255.254', '172.32.0.1',
      '192.169.1.1', '::1', '2001:4860::1', 'fbff::1', 'fe80::1', '::ffff:192.168.1.1', 'fd12::invalid',
      '010.0.0.1', '10.00.0.1', '172.016.0.1', '192.168.01.1', '192.168.1.001',
    ]) {
      expect(isLanAddress(address), address).toBe(false);
    }
  });

  it('orders physical interfaces first, tags virtual adapters, and hides link-local/loopback', () => {
    vi.mocked(platform).mockReturnValue('win32');
    vi.mocked(networkInterfaces).mockReturnValue({
      NordLynx: [ipv4('10.8.0.2')],
      'Ethernet 3': [ipv4('10.10.0.2')],
      'Wi-Fi': [ipv4('192.168.1.42')],
      'Bluetooth Network Connection': [ipv4('169.254.1.1')],
      'Loopback Pseudo-Interface 1': [{ ...ipv4('127.0.0.1'), internal: true }],
    });

    const entries = listLanInterfaces();
    expect(entries.map(({ name }) => name)).not.toContain('Bluetooth Network Connection');
    expect(entries.map(({ name }) => name)).not.toContain('Loopback Pseudo-Interface 1');
    expect(entries.find(({ name }) => name === 'NordLynx')).toMatchObject({ virtual: true });
    expect(sortLanInterfacesForPicker(entries).map(({ name }) => name))
      .toEqual(['Wi-Fi', 'Ethernet 3', 'NordLynx']);
  });

  it('classifies embedded TAP/TUN and Bluetooth names as virtual and keeps them out of Automatic', async () => {
    vi.mocked(platform).mockReturnValue('win32');
    const embedded = {
      'Acme TAP Adapter': [ipv4('192.168.50.2')],
      'Acme TUN Adapter': [ipv4('192.168.51.2')],
      'Bluetooth Network Connection': [ipv4('192.168.52.2')],
      'Wi-Fi': [ipv4('192.168.1.42')],
    };
    vi.mocked(networkInterfaces).mockReturnValue(embedded);

    const entries = listLanInterfaces();
    for (const name of ['Acme TAP Adapter', 'Acme TUN Adapter', 'Bluetooth Network Connection']) {
      expect(entries.find((entry) => entry.name === name), name).toMatchObject({ virtual: true });
    }
    expect(entries.find(({ name }) => name === 'Wi-Fi')).toMatchObject({ virtual: false });
    expect(sortLanInterfacesForPicker(entries).map(({ name }) => name)).toEqual([
      'Wi-Fi', 'Acme TAP Adapter', 'Acme TUN Adapter', 'Bluetooth Network Connection',
    ]);
    expect(await primaryLanAddress()).toBe('192.168.1.42');
  });

  it('keeps ULAs and marked virtual adapters available for manual selection only', async () => {
    const virtualNames = [
      'vEthernet (Default Switch)', 'WSL', 'Hyper-V', 'Docker Desktop', 'docker0', 'br-817c', 'virbr0',
      'tailscale0', 'ZeroTier One [123]', 'ztabc123', 'utun4', 'VirtualBox Host-Only Network',
      'VMware Network Adapter VMnet8', 'Loopback Pseudo-Interface 1',
      'TAP-Windows Adapter V9', 'Corp WireGuard Tunnel', 'Wintun Userspace Tunnel',
      'OpenVPN Data Channel Offload', 'Local Area Connection* 12', 'Microsoft Wi-Fi Direct Virtual Adapter',
      'wg-office', 'tun0', 'tap0', 'ppp0', 'vboxnet0', 'vmnet1', 'lxdbr0', 'cni0', 'feth0',
      'NordLynx', 'SonicWall NetExtender', 'GlobalProtect',
    ];
    const virtual = Object.fromEntries(virtualNames.map((name, index) => [name, [ipv4(`172.16.0.${index + 1}`)]]));
    vi.mocked(networkInterfaces).mockReturnValue({
      ...virtual,
      wan: [ipv4('8.8.8.8'), ipv6('fe80::1')],
      eth0: [ipv6('fd12::1'), ipv6('FD7A:115C:A1E0::1')],
    });

    expect(listLanInterfaces().map(({ name, virtual }) => [name, virtual])).toEqual([
      ...virtualNames.map((name) => [name, true]), ['eth0', false], ['eth0', true],
    ]);
    expect(await primaryLanAddress()).toBeNull();
    expect(routeCommand).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
  });

  it.each([
    ['win32', 'Wi-Fi'], ['win32', 'Ethernet 2'], ['darwin', 'en0'],
    ['linux', 'wlan0'], ['linux', 'eth0'], ['win32', 'Ethernet'],
  ] as const)('keeps %s adapter %s eligible for Automatic and selects its default route', async (os, name) => {
    vi.mocked(platform).mockReturnValue(os);
    const decoy = name === 'Wi-Fi' ? 'WLAN' : 'Wi-Fi';
    vi.mocked(networkInterfaces).mockReturnValue({
      [decoy]: [ipv4('10.0.0.10')],
      [name]: [ipv4('192.168.1.10')],
    });
    routeCommand.mockResolvedValue(os === 'win32'
      ? '0.0.0.0 0.0.0.0 192.168.1.1 192.168.1.10 20'
      : `   interface: ${name}\n`);
    vi.mocked(readFile).mockResolvedValue(`${name} 00000000 0101A8C0 0003 0 0 20 00000000 0 0 0`);

    expect(listLanInterfaces()).toContainEqual(expect.objectContaining({ name, virtual: false }));
    expect(await primaryLanAddress()).toBe('192.168.1.10');
    expect(os === 'linux' ? readFile : routeCommand).toHaveBeenCalledTimes(1);
  });

  it('prefers the Windows IPv4 default route with the lowest metric', async () => {
    vi.mocked(platform).mockReturnValue('win32');
    routeCommand.mockResolvedValue([
      'Network Destination        Netmask          Gateway       Interface  Metric',
      '          0.0.0.0          0.0.0.0      192.168.1.1     192.168.1.10     80',
      '          0.0.0.0          0.0.0.0         10.0.0.1        10.0.0.10     20',
      '          0.0.0.0        128.0.0.0         On-link     192.168.1.10      5',
    ].join('\r\n'));

    expect(await primaryLanAddress()).toBe('10.0.0.10');
    expect(routeCommand).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/route\.exe$/), ['print', '-4'],
      expect.objectContaining({ timeout: 750 }));
  });

  it('prefers the lowest-metric usable Linux default route', async () => {
    vi.mocked(platform).mockReturnValue('linux');
    vi.mocked(readFile).mockResolvedValue([
      'Iface Destination Gateway Flags RefCnt Use Metric Mask MTU Window IRTT',
      'eth0 00000000 0101A8C0 0002 0 0 1 00000000 0 0 0',
      'eth0 00000000 00000000 0001 0 0 2 00000000 0 0 0',
      'eth0 00000000 0101A8C0 0203 0 0 3 00000000 0 0 0',
      'eth0 00000000 0101A8C0 0003 0 0 80 00000000 0 0 0',
      'eth1 00000000 0100000A 0003 0 0 20 00000000 0 0 0',
    ].join('\n'));

    expect(await primaryLanAddress()).toBe('10.0.0.10');
    expect(readFile).toHaveBeenCalledWith('/proc/net/route', 'utf8');
  });

  it('uses the next lowest-metric eligible Windows route when tunnels own the preferred routes', async () => {
    vi.mocked(platform).mockReturnValue('win32');
    vi.mocked(networkInterfaces).mockReturnValue({
      Ethernet: [ipv4('192.168.1.10')],
      'Wi-Fi': [ipv4('10.0.0.10')],
      'OpenVPN Data Channel Offload': [ipv4('10.8.0.2')],
      'Company network': [{ ...ipv4('10.9.0.2'), mac: '00:00:00:00:00:00' }],
      'Ethernet 3': [ipv4('10.10.0.2')],
    });
    routeCommand.mockResolvedValue([
      '0.0.0.0 0.0.0.0 On-link 10.8.0.2 5',
      '0.0.0.0 0.0.0.0 On-link 10.9.0.2 10',
      '0.0.0.0 0.0.0.0 On-link 10.10.0.2 1',
      '0.0.0.0 0.0.0.0 10.10.1.1 10.10.0.2 2',
      '0.0.0.0 0.0.0.0 192.168.1.1 192.168.1.10 80',
      '0.0.0.0 0.0.0.0 10.0.0.1 10.0.0.10 20',
    ].join('\r\n'));

    expect(listLanInterfaces()).toContainEqual(expect.objectContaining({ name: 'Company network', virtual: true }));
    expect(await primaryLanAddress()).toBe('10.0.0.10');
  });

  it('uses Linux sysfs to identify virtual devices and prefer physical candidates', async () => {
    vi.mocked(platform).mockReturnValue('linux');
    vi.mocked(networkInterfaces).mockReturnValue({
      office: [ipv4('10.8.0.2')],
      ...networkInterfaces(),
    });
    vi.mocked(existsSync).mockImplementation((path) => {
      const unixPath = String(path).replaceAll('\\', '/');
      return unixPath === '/sys/devices/virtual/net/office' || unixPath === '/sys/class/net/eth1/device';
    });
    vi.mocked(readFile).mockResolvedValue([
      'office 00000000 0100080A 0003 0 0 5 00000000 0 0 0',
      'eth0 00000000 0101A8C0 0003 0 0 20 00000000 0 0 0',
      'eth1 00000000 0100000A 0003 0 0 80 00000000 0 0 0',
    ].join('\n'));

    expect(listLanInterfaces()).toContainEqual(expect.objectContaining({ name: 'office', virtual: true }));
    expect(await primaryLanAddress()).toBe('10.0.0.10');
    vi.mocked(readFile).mockRejectedValue(new Error('route table unavailable'));
    expect(await primaryLanAddress()).toBe('10.0.0.10');
  });

  it('prefers the macOS default route interface', async () => {
    vi.mocked(platform).mockReturnValue('darwin');
    routeCommand.mockResolvedValue('   route to: default\n    gateway: 10.0.0.1\n  interface: eth1\n');

    expect(await primaryLanAddress()).toBe('10.0.0.10');
    expect(routeCommand).toHaveBeenCalledExactlyOnceWith('/sbin/route', ['-n', 'get', 'default'],
      expect.objectContaining({ timeout: 750 }));
  });

  it.each(['On-link', '0.0.0.0', '10.8.0.1'])('prefers Wi-Fi if the only Windows default uses gateway %s on a VPN', async (gateway) => {
    vi.mocked(platform).mockReturnValue('win32');
    vi.mocked(networkInterfaces).mockReturnValue({
      WireGuard: [ipv4('10.8.0.2')],
      Ethernet: [ipv4('10.0.0.10')],
      'Wi-Fi': [ipv4('192.168.1.42')],
    });
    routeCommand.mockResolvedValue(`0.0.0.0 0.0.0.0 ${gateway} 10.8.0.2 5`);

    expect(await primaryLanAddress()).toBe('192.168.1.42');
  });

  it.each(['Ethernet 2', 'eth0', 'enp3s0'])('prefers %s over an unrecognized name when no route matches', async (name) => {
    vi.mocked(platform).mockReturnValue('win32');
    vi.mocked(networkInterfaces).mockReturnValue({
      Office: [ipv4('10.0.0.10')],
      [name]: [ipv4('192.168.1.42')],
    });

    expect(await primaryLanAddress()).toBe('192.168.1.42');
  });

  it('uses the same preferred fallback when the default is virtual or lookup fails', async () => {
    vi.mocked(networkInterfaces).mockReturnValue({
      docker0: [ipv4('172.17.0.1')],
      en1: [ipv4('10.0.0.10')],
      en0: [ipv4('192.168.1.10')],
    });
    vi.mocked(platform).mockReturnValue('darwin');
    routeCommand
      .mockResolvedValueOnce('    interface: docker0\n')
      .mockRejectedValueOnce(new Error('route command timed out'));

    expect(await primaryLanAddress()).toBe('192.168.1.10');
    expect(await primaryLanAddress()).toBe('192.168.1.10');
  });

  it('treats only Local Area Connection* adapters as virtual', () => {
    vi.mocked(platform).mockReturnValue('win32');
    vi.mocked(networkInterfaces).mockReturnValue({
      'Local Area Connection': [ipv4('192.168.1.10')],
      'Local Area Connection 2': [ipv4('192.168.1.11')],
      'Local Area Connection* 12': [ipv4('192.168.2.1')],
    });

    const entries = listLanInterfaces();
    expect(entries.find(({ name }) => name === 'Local Area Connection')).toMatchObject({ virtual: false });
    expect(entries.find(({ name }) => name === 'Local Area Connection 2')).toMatchObject({ virtual: false });
    expect(entries.find(({ name }) => name === 'Local Area Connection* 12')).toMatchObject({ virtual: true });
  });

  it('keeps raw adapter presence when an interface only has a link-local address', () => {
    vi.mocked(platform).mockReturnValue('linux');
    vi.mocked(networkInterfaces).mockReturnValue({
      wlan0: [ipv4('169.254.10.20')],
      eth0: [ipv4('192.168.1.10')],
    });

    const snapshot = lanInterfaceSnapshot({ classifyVirtual: false });
    expect(snapshot.names.has('wlan0')).toBe(true);
    expect(snapshot.interfaces.map(({ name }) => name)).toEqual(['eth0']);
    // The watcher path must not perform the Linux sysfs probe per adapter.
    expect(existsSync).not.toHaveBeenCalled();
  });

  it('keeps the preferred IPv4 and chooses a stable replacement when it disappears', () => {
    const wifi = (addresses: readonly string[]) =>
      addresses.map((address) => ({ ...ipv4(address), name: 'Wi-Fi', virtual: false }));
    expect(ipv4AddressForInterface('Wi-Fi', wifi(['192.168.1.30', '192.168.1.20']), '192.168.1.20'))
      .toBe('192.168.1.20');
    // Order of the OS records must not pick the replacement.
    expect(ipv4AddressForInterface('Wi-Fi', wifi(['192.168.1.30', '192.168.1.20']), '192.168.1.99'))
      .toBe('192.168.1.20');
    expect(ipv4AddressForInterface('Wi-Fi', wifi(['192.168.1.20', '192.168.1.30']), '192.168.1.99'))
      .toBe('192.168.1.20');
  });
});
