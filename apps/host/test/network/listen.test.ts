import { EventEmitter } from 'node:events';
import type { FastifyInstance } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { createHostListeners } from '../../src/app/listen.js';
import type { LanListener } from '../../src/network/LanListener.js';

type FakeServer = EventEmitter & { address: () => unknown };

function fakeHost(listen: () => Promise<string>): { app: FastifyInstance; server: FakeServer } {
  const server = new EventEmitter() as FakeServer;
  server.address = () => null;
  const app = { server, listen: vi.fn(listen) } as unknown as FastifyInstance;
  return { app, server };
}

const lan = {
  start: vi.fn(async () => undefined),
  stop: vi.fn(async () => undefined),
  status: () => [],
} as unknown as LanListener;

describe('host listeners', () => {
  it('reports the requested port for a failed loopback bind', async () => {
    const { app } = fakeHost(async () => {
      throw Object.assign(new Error('in use'), { code: 'EADDRINUSE' });
    });
    const listeners = createHostListeners(app, lan);

    await expect(listeners.listen(4317)).rejects.toThrow();
    expect(listeners.status()[0]).toMatchObject({
      kind: 'loopback', state: 'failed', error: 'EADDRINUSE', port: 4317, appliedAddress: null,
    });
  });

  it('reports the loopback listener off once its socket closes', async () => {
    const { app, server } = fakeHost(async () => 'http://127.0.0.1:4317');
    server.address = () => ({ port: 4317 });
    const listeners = createHostListeners(app, lan);

    await listeners.listen(4317);
    expect(listeners.status()[0]).toMatchObject({ kind: 'loopback', state: 'listening', port: 4317 });

    server.address = () => null;
    server.emit('close');
    expect(listeners.status()[0]).toMatchObject({
      kind: 'loopback', state: 'off', port: null, error: null, appliedAddress: null,
    });
  });
});
