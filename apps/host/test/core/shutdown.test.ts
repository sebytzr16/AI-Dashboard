import { mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import { once } from 'node:events';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

const renameGate = vi.hoisted(() => ({
  armed: false,
  reached: null as null | (() => void),
  release: null as null | (() => void),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rename: async (from: string, to: string): Promise<void> => {
      if (renameGate.armed) {
        renameGate.armed = false;
        const reached = renameGate.reached;
        renameGate.reached = null;
        if (reached !== null) reached();
        await new Promise<void>((resolve) => {
          renameGate.release = resolve;
        });
      }
      return actual.rename(from, to);
    },
  };
});

import { buildApp } from '../../src/app.js';
import { AuthService } from '../../src/auth/AuthService.js';
import { SettingsService } from '../../src/settings/SettingsService.js';

const directories: string[] = [];
const sockets = new Set<WebSocket>();

function dataDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'aidash-shutdown-'));
  directories.push(directory);
  return directory;
}

function cleanup(directory: string): void {
  for (const name of ['settings.json', 'devices.json', 'integrations.json']) {
    rmSync(join(directory, name), { force: true });
  }
  try {
    rmdirSync(directory);
  } catch {
    // A leftover directory is removed by afterEach; a failed assert must not mask it.
  }
}

function releaseRename(): void {
  const release = renameGate.release;
  renameGate.release = null;
  release?.();
}

async function terminateSocket(socket: WebSocket): Promise<void> {
  sockets.delete(socket);
  if (socket.readyState === WebSocket.CLOSED) return;
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
  socket.once('error', () => {});
  socket.terminate();
  await closed;
}

/** Send hello and wait for the host admission frame, so the hub has registered the peer. */
async function admit(socket: WebSocket): Promise<void> {
  const admitted = new Promise<void>((resolve, reject) => {
    const onMessage = (raw: WebSocket.RawData): void => {
      const message = JSON.parse(raw.toString()) as { type?: string };
      if (message.type !== 'hello') return;
      socket.off('message', onMessage);
      resolve();
    };
    socket.on('message', onMessage);
    socket.once('error', reject);
  });
  socket.send(JSON.stringify({ type: 'hello', workSessionId: null, lastHostSequence: null }));
  await admitted;
}

async function expectPortClosed(address: string): Promise<void> {
  const { hostname, port } = new URL(address);
  await expect(new Promise<void>((resolve, reject) => {
    const socket = connect({ host: hostname, port: Number(port) });
    socket.once('connect', () => {
      socket.destroy();
      resolve();
    });
    socket.once('error', reject);
  })).rejects.toMatchObject({ code: 'ECONNREFUSED' });
}

function openStream(address: string): WebSocket {
  const socket = new WebSocket(
    `${address.replace('http:', 'ws:')}/api/v1/stream`, ['aidash.v1'], { origin: address },
  );
  sockets.add(socket);
  return socket;
}

afterEach(async () => {
  releaseRename();
  renameGate.armed = false;
  renameGate.reached = null;
  await Promise.all([...sockets].map(terminateSocket));
  for (const directory of directories.splice(0)) {
    rmSync(join(directory, 'settings.json'), { force: true });
    rmSync(join(directory, 'devices.json'), { force: true });
    rmSync(join(directory, 'integrations.json'), { force: true });
    try {
      rmdirSync(directory);
    } catch {
      // Ignore: the test may have already cleaned it.
    }
  }
});

describe('host shutdown', () => {
  it('closes an attached stream with code 1001 (going away)', async () => {
    const directory = dataDir();
    const host = await buildApp({ mode: 'demo', dataDir: directory, port: 0, bindAddress: null });
    const address = await host.listenHost();
    const socket = openStream(address);
    try {
      await once(socket, 'open');
      await admit(socket);
      const code = new Promise<number>((resolve) => socket.once('close', (value) => resolve(value)));
      await host.close();
      // ws reports 1006 for an abrupt TCP termination; a graceful shutdown must send 1001.
      expect(await code).toBe(1001);
      await expectPortClosed(address);
    } finally {
      await terminateSocket(socket);
      await host.close();
      cleanup(directory);
    }
  });

  it('bounds a hung flush so the listener still closes', async () => {
    const directory = dataDir();
    const settings = new SettingsService({ dataDir: directory });
    vi.spyOn(settings, 'flush').mockImplementation(() => new Promise<void>(() => undefined));
    const host = await buildApp({ mode: 'demo', dataDir: directory, port: 0, bindAddress: null, settings });
    const address = await host.listenHost();
    try {
      await expect(host.close()).resolves.toBeUndefined();
      await expectPortClosed(address);
    } finally {
      vi.restoreAllMocks();
      void host.close().catch(() => undefined);
      cleanup(directory);
    }
  });

  it('awaits a write enqueued after the first flush resolved', async () => {
    const directory = dataDir();
    const settings = new SettingsService({ dataDir: directory });
    const realFlush = settings.flush.bind(settings);
    let firstFlushStarted!: () => void;
    let releaseFirstFlush!: () => void;
    const started = new Promise<void>((resolve) => {
      firstFlushStarted = resolve;
    });
    let flushes = 0;
    vi.spyOn(settings, 'flush').mockImplementation(async () => {
      flushes += 1;
      if (flushes === 1) {
        // Capture the chain the pre-close flush was asked to await.
        const pending = realFlush();
        firstFlushStarted();
        await new Promise<void>((resolve) => {
          releaseFirstFlush = resolve;
        });
        await pending;
        return;
      }
      await realFlush();
    });
    const host = await buildApp({ mode: 'demo', dataDir: directory, port: 0, bindAddress: null, settings });
    const address = await host.listenHost();
    try {
      renameGate.armed = true;
      const reached = new Promise<void>((resolve) => {
        renameGate.reached = resolve;
      });
      const closing = host.close();
      await started;
      const write = settings.update({ privacyMode: true });
      await reached;
      releaseFirstFlush();

      let closed = false;
      void closing.then(() => {
        closed = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(closed).toBe(false);

      releaseRename();
      await expect(write).resolves.toMatchObject({ privacyMode: true });
      await expect(closing).resolves.toBeUndefined();
      expect(JSON.parse(readFileSync(settings.filePath, 'utf8'))).toMatchObject({ privacyMode: true });
      await expectPortClosed(address);
    } finally {
      releaseRename();
      vi.restoreAllMocks();
      void host.close().catch(() => undefined);
      cleanup(directory);
    }
  });

  it('flushes a pending settings write before closing streams and listeners', async () => {
    const directory = dataDir();
    const settings = new SettingsService({ dataDir: directory });
    const host = await buildApp({ mode: 'demo', dataDir: directory, port: 0, bindAddress: null, settings });
    const address = await host.listenHost();
    const socket = openStream(address);
    try {
      await once(socket, 'open');
      await admit(socket);
      const code = new Promise<number>((resolve) => socket.once('close', (value) => resolve(value)));

      renameGate.armed = true;
      const reached = new Promise<void>((resolve) => {
        renameGate.reached = resolve;
      });
      const write = settings.update({ privacyMode: true });
      await reached;
      const closing = host.close();
      let closed = false;
      void closing.then(() => {
        closed = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(closed).toBe(false);

      releaseRename();
      await expect(write).resolves.toMatchObject({ privacyMode: true });
      await expect(closing).resolves.toBeUndefined();
      expect(JSON.parse(readFileSync(settings.filePath, 'utf8'))).toMatchObject({ privacyMode: true });
      expect(await code).toBe(1001);
      await expectPortClosed(address);
    } finally {
      releaseRename();
      await terminateSocket(socket);
      void host.close().catch(() => undefined);
      cleanup(directory);
    }
  });

  it('closes streams and listeners when a flush rejects', async () => {
    const directory = dataDir();
    const settings = new SettingsService({ dataDir: directory });
    vi.spyOn(settings, 'flush').mockRejectedValue(new Error('ENOSPC: no space left on device'));
    const host = await buildApp({ mode: 'demo', dataDir: directory, port: 0, bindAddress: null, settings });
    const address = await host.listenHost();
    const socket = openStream(address);
    try {
      await once(socket, 'open');
      await admit(socket);
      const code = new Promise<number>((resolve) => socket.once('close', (value) => resolve(value)));
      await expect(host.close()).resolves.toBeUndefined();
      expect(await code).toBe(1001);
      await expectPortClosed(address);
    } finally {
      await terminateSocket(socket);
      vi.restoreAllMocks();
      // A failed run can leave the host closing; the assertion above reports it.
      void host.close().catch(() => undefined);
      cleanup(directory);
    }
  });

  it('keeps closing the remaining resources when a cleanup step rejects', async () => {
    const directory = dataDir();
    const settings = new SettingsService({ dataDir: directory });
    const realFlush = settings.flush.bind(settings);
    let flushes = 0;
    vi.spyOn(settings, 'flush').mockImplementation(async () => {
      flushes += 1;
      await realFlush();
    });
    vi.spyOn(AuthService.prototype, 'flush').mockRejectedValue(new Error('device store write failed'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const host = await buildApp({ mode: 'demo', dataDir: directory, port: 0, bindAddress: null, settings });
    const flushesBeforeClose = flushes;
    try {
      await expect(host.close()).rejects.toThrow(AggregateError);
      // The pre-close and post-close flushes both ran after the rejected auth flush.
      expect(flushes - flushesBeforeClose).toBe(2);
      expect(warn).toHaveBeenCalledWith('A host resource could not be closed on shutdown:',
        'device store write failed');
    } finally {
      vi.restoreAllMocks();
      void host.close().catch(() => undefined);
      cleanup(directory);
    }
  });

  it('clears every host timer on close', async () => {
    vi.useFakeTimers();
    const directory = dataDir();
    let host: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      host = await buildApp({ mode: 'demo', dataDir: directory, bindAddress: null });
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      await host.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      await host?.close();
      cleanup(directory);
    }
  });
});
