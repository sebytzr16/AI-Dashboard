import { EventEmitter } from 'node:events';
import type { Server } from 'node:http';
import type { NetworkInterfaceInfo } from 'node:os';
import { networkInterfaces, platform } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LanListener } from '../../src/network/LanListener.js';

vi.mock('node:os', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:os')>(),
  networkInterfaces: vi.fn(),
  platform: vi.fn(),
}));

const ipv4 = (address: string): NetworkInterfaceInfo => ({
  family: 'IPv4', address, netmask: '255.255.255.0', internal: false, cidr: null, mac: '02:01:02:03:04:05',
});

interface FakeServer extends EventEmitter {
  listening: boolean;
  listen(options: { host: string; port: number }): FakeServer;
  close(callback?: () => void): FakeServer;
}

/** Deterministic stand-in for node:http so binding does not need a real private IP. */
function fakeServers(config: {
  failHosts?: ReadonlySet<string>;
  failOnce?: ReadonlySet<string>;
  log?: string[];
} = {}): { create: () => Server; log: string[] } {
  const log = config.log ?? [];
  const remaining = new Set(config.failOnce ?? []);
  return {
    log,
    create: () => {
      const server = new EventEmitter() as FakeServer;
      server.listening = false;
      let host = '';
      server.listen = (options) => {
        host = options.host;
        log.push(`listen:${options.host}:${options.port}`);
        const fail = config.failHosts?.has(options.host) === true || remaining.delete(options.host);
        if (fail) {
          server.emit('error', Object.assign(new Error('unavailable'), { code: 'EADDRNOTAVAIL' }));
          return server;
        }
        server.listening = true;
        server.emit('listening');
        return server;
      };
      server.close = (callback) => {
        log.push(`close:${host}`);
        server.listening = false;
        callback?.();
        return server;
      };
      return server as unknown as Server;
    },
  };
}

/** A bind that completes only when the test releases it, for shutdown races. */
function deferredServers(): { create: () => Server; release: () => void; servers: FakeServer[] } {
  const servers: FakeServer[] = [];
  const pending: Array<() => void> = [];
  return {
    servers,
    release: () => {
      for (const release of pending.splice(0)) release();
    },
    create: () => {
      const server = new EventEmitter() as FakeServer;
      server.listening = false;
      server.listen = () => {
        pending.push(() => {
          server.listening = true;
          server.emit('listening');
        });
        return server;
      };
      server.close = (callback) => {
        server.listening = false;
        callback?.();
        return server;
      };
      servers.push(server);
      return server as unknown as Server;
    },
  };
}

const noop = (): void => undefined;
const target = {
  enabled: true,
  savedInterface: 'Wi-Fi',
  watchInterface: 'Wi-Fi',
  address: '192.168.1.10',
};

beforeEach(() => {
  vi.mocked(platform).mockReturnValue('win32');
  vi.mocked(networkInterfaces).mockReturnValue({ 'Wi-Fi': [ipv4('192.168.1.10')] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('LanListener', () => {
  it('reports a failed bind with the socket error code instead of throwing', async () => {
    const listener = new LanListener({
      dispatchRequest: noop,
      dispatchUpgrade: noop,
      createListener: fakeServers({ failHosts: new Set(['192.168.1.10']) }).create,
      watchIntervalMs: 0,
    });
    try {
      await listener.start(4317, target);
      expect(listener.status()).toMatchObject({
        state: 'failed',
        error: 'EADDRNOTAVAIL',
        address: '192.168.1.10',
        appliedInterface: null,
        appliedAddress: null,
        savedInterface: 'Wi-Fi',
        port: 4317,
        protocol: 'http',
      });
    } finally {
      await listener.stop();
    }
  });

  it('rebinds the same interface on the production interval, closing the old socket first', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(new Date('2026-12-12T00:00:00.000Z'));
    let address = '192.168.1.10';
    vi.mocked(networkInterfaces).mockImplementation(() => ({ 'Wi-Fi': [ipv4(address)] }));
    const observed = vi.fn();
    const servers = fakeServers();
    const listener = new LanListener({
      dispatchRequest: noop,
      dispatchUpgrade: noop,
      createListener: servers.create,
      onAddressObserved: observed,
    });
    try {
      await listener.start(4317, target);
      expect(listener.status()).toMatchObject({ state: 'listening', address: '192.168.1.10' });

      address = '192.168.1.20';
      await vi.advanceTimersByTimeAsync(10_000);

      expect(listener.status()).toMatchObject({
        state: 'listening',
        address: '192.168.1.20',
        appliedInterface: 'Wi-Fi',
        appliedAddress: '192.168.1.20',
        lastAddressChange: '2026-12-12T00:00:10.000Z',
      });
      // The old socket is closed before the replacement binds the same port.
      expect(servers.log.indexOf('close:192.168.1.10'))
        .toBeGreaterThan(servers.log.indexOf('listen:192.168.1.10:4317'));
      expect(servers.log.indexOf('listen:192.168.1.20:4317'))
        .toBeGreaterThan(servers.log.indexOf('close:192.168.1.10'));
      expect(observed).toHaveBeenCalledWith('Wi-Fi', '192.168.1.20');
    } finally {
      await listener.stop();
    }
  });

  it('retries a failed bind on the next tick while the address stays eligible', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(new Date('2026-12-12T00:00:00.000Z'));
    const listener = new LanListener({
      dispatchRequest: noop,
      dispatchUpgrade: noop,
      createListener: fakeServers({ failOnce: new Set(['192.168.1.10']) }).create,
    });
    try {
      await listener.start(4317, target);
      expect(listener.status()).toMatchObject({ state: 'failed', error: 'EADDRNOTAVAIL' });

      await vi.advanceTimersByTimeAsync(10_000);
      expect(listener.status()).toMatchObject({
        state: 'listening',
        address: '192.168.1.10',
        appliedAddress: '192.168.1.10',
      });
    } finally {
      await listener.stop();
    }
  });

  it('clears the applied address and records the loss when the interface loses its IPv4', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(new Date('2026-12-12T00:00:00.000Z'));
    const listener = new LanListener({
      dispatchRequest: noop,
      dispatchUpgrade: noop,
      createListener: fakeServers().create,
    });
    try {
      await listener.start(4317, target);
      expect(listener.status()).toMatchObject({ state: 'listening', appliedAddress: '192.168.1.10' });

      vi.mocked(networkInterfaces).mockReturnValue({});
      await vi.advanceTimersByTimeAsync(10_000);

      expect(listener.status()).toMatchObject({
        state: 'failed',
        error: 'EADDRNOTAVAIL',
        appliedInterface: null,
        appliedAddress: null,
        lastAddressChange: '2026-12-12T00:00:10.000Z',
      });
    } finally {
      await listener.stop();
    }
  });

  it('adopts the first resolvable interface for Automatic and follows it afterwards', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(new Date('2026-12-12T00:00:00.000Z'));
    vi.mocked(networkInterfaces).mockReturnValue({});
    vi.mocked(platform).mockReturnValue('win32');
    const observed = vi.fn();
    const listener = new LanListener({
      dispatchRequest: noop,
      dispatchUpgrade: noop,
      createListener: fakeServers().create,
      onAddressObserved: observed,
    });
    try {
      await listener.start(4317, { enabled: true, savedInterface: null, watchInterface: null, address: null });
      expect(listener.status()).toMatchObject({ state: 'failed', savedInterface: null });

      vi.mocked(networkInterfaces).mockReturnValue({
        'Wi-Fi': [ipv4('192.168.1.10')],
        Ethernet: [ipv4('10.0.0.10')],
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(listener.status()).toMatchObject({
        state: 'listening',
        address: '192.168.1.10',
        appliedInterface: 'Wi-Fi',
      });
      expect(observed).toHaveBeenCalledWith('Wi-Fi', '192.168.1.10');

      // A second physical adapter appearing must not move Automatic off its interface.
      vi.mocked(networkInterfaces).mockReturnValue({
        Ethernet: [ipv4('10.0.0.11')],
        'Wi-Fi': [ipv4('192.168.1.11')],
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(listener.status()).toMatchObject({ state: 'listening', address: '192.168.1.11', appliedInterface: 'Wi-Fi' });
    } finally {
      await listener.stop();
    }
  });

  it('marks the LAN listener off when disabled and never binds', async () => {
    const createListener = vi.fn(fakeServers().create);
    const listener = new LanListener({
      dispatchRequest: noop, dispatchUpgrade: noop, createListener, watchIntervalMs: 0,
    });
    try {
      await listener.start(4317, { ...target, enabled: false });
      expect(listener.status()).toMatchObject({ state: 'off', appliedAddress: null, appliedInterface: null });
      expect(createListener).not.toHaveBeenCalled();
    } finally {
      await listener.stop();
    }
  });

  it('reports EADDRNOTAVAIL when the chosen interface has no current address', async () => {
    vi.mocked(networkInterfaces).mockReturnValue({});
    const listener = new LanListener({
      dispatchRequest: noop, dispatchUpgrade: noop, createListener: fakeServers().create, watchIntervalMs: 0,
    });
    try {
      await listener.start(4317, { ...target, address: null });
      expect(listener.status()).toMatchObject({ state: 'failed', error: 'EADDRNOTAVAIL', appliedAddress: null });
    } finally {
      await listener.stop();
    }
  });

  it('keeps an explicit address override fixed instead of following the saved interface', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(new Date('2026-12-12T00:00:00.000Z'));
    vi.mocked(networkInterfaces).mockReturnValue({
      'Wi-Fi': [ipv4('192.168.1.10')],
      Ethernet: [ipv4('10.0.0.50')],
    });
    const servers = fakeServers();
    const listener = new LanListener({
      dispatchRequest: noop, dispatchUpgrade: noop, createListener: servers.create,
    });
    try {
      await listener.start(4317, {
        enabled: true,
        savedInterface: 'Wi-Fi',
        watchInterface: 'Ethernet',
        address: '10.0.0.50',
        fixedAddress: true,
      });
      expect(listener.status()).toMatchObject({ state: 'listening', address: '10.0.0.50' });

      await vi.advanceTimersByTimeAsync(10_000);
      expect(servers.log.filter((entry) => entry.startsWith('listen:'))).toEqual(['listen:10.0.0.50:4317']);
      expect(listener.status()).toMatchObject({
        state: 'listening',
        address: '10.0.0.50',
        appliedInterface: 'Ethernet',
      });
    } finally {
      await listener.stop();
    }
  });

  it('resolves the watched interface from fresh enumeration when the startup address moved adapters', async () => {
    // The address captured before listen now belongs to another adapter.
    vi.mocked(networkInterfaces).mockReturnValue({
      'Wi-Fi': [ipv4('192.168.1.20')],
      Ethernet: [ipv4('192.168.1.10')],
    });
    const servers = fakeServers();
    const listener = new LanListener({
      dispatchRequest: noop, dispatchUpgrade: noop, createListener: servers.create, watchIntervalMs: 0,
    });
    try {
      await listener.start(4317, target);
      expect(listener.status()).toMatchObject({
        state: 'listening',
        address: '192.168.1.20',
        appliedInterface: 'Wi-Fi',
        appliedAddress: '192.168.1.20',
      });
      expect(servers.log).toContain('listen:192.168.1.20:4317');
      expect(servers.log).not.toContain('listen:192.168.1.10:4317');
    } finally {
      await listener.stop();
    }
  });

  it('retries a legacy address target until the interface that owns it appears', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(new Date('2026-12-12T00:00:00.000Z'));
    vi.mocked(networkInterfaces).mockReturnValue({});
    const observed = vi.fn();
    const listener = new LanListener({
      dispatchRequest: noop, dispatchUpgrade: noop, createListener: fakeServers().create,
      onAddressObserved: observed,
    });
    try {
      // A deferred migration left the legacy address in place as the saved value.
      await listener.start(4317, {
        enabled: true,
        savedInterface: '192.168.1.10',
        watchInterface: '192.168.1.10',
        address: null,
      });
      expect(listener.status()).toMatchObject({ state: 'failed', error: 'EADDRNOTAVAIL' });

      vi.mocked(networkInterfaces).mockReturnValue({ 'Wi-Fi': [ipv4('192.168.1.10')] });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(listener.status()).toMatchObject({
        state: 'listening',
        address: '192.168.1.10',
        appliedInterface: 'Wi-Fi',
      });
      expect(observed).toHaveBeenCalledWith('Wi-Fi', '192.168.1.10');
    } finally {
      await listener.stop();
    }
  });

  it('follows the migrated interface name after settings replace a legacy address', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(new Date('2026-12-12T00:00:00.000Z'));
    vi.mocked(networkInterfaces).mockReturnValue({ 'Wi-Fi': [ipv4('192.168.1.20')] });
    let saved = '192.168.1.10';
    const listener = new LanListener({
      dispatchRequest: noop, dispatchUpgrade: noop, createListener: fakeServers().create,
      savedInterface: () => saved,
    });
    try {
      await listener.start(4317, {
        enabled: true,
        savedInterface: '192.168.1.10',
        watchInterface: '192.168.1.10',
        address: null,
      });
      expect(listener.status()).toMatchObject({ state: 'failed' });

      // A settings request completes the deferred migration while the host runs.
      saved = 'Wi-Fi';
      await vi.advanceTimersByTimeAsync(10_000);
      expect(listener.status()).toMatchObject({
        state: 'listening',
        address: '192.168.1.20',
        appliedInterface: 'Wi-Fi',
      });
    } finally {
      await listener.stop();
    }
  });

  it('waits for an in-flight bind during shutdown and leaves no socket listening', async () => {
    const deferred = deferredServers();
    const listener = new LanListener({
      dispatchRequest: noop, dispatchUpgrade: noop, createListener: deferred.create, watchIntervalMs: 0,
    });
    const starting = listener.start(4317, target);
    const stopping = listener.stop();
    // Let the queued start reach its bind before releasing it.
    await new Promise((resolve) => setTimeout(resolve, 0));
    deferred.release();
    await Promise.all([starting, stopping]);
    expect(listener.status()).toMatchObject({ state: 'off' });
    expect(deferred.servers.every((server) => !server.listening)).toBe(true);
  });
});
