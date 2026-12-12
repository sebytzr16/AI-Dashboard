import type { Socket } from 'node:net';
import type { FastifyInstance } from 'fastify';
import type { LanListenerState, ListenerStatus } from '@aidash/contracts';
import { DEFAULT_BIND_ADDRESS } from './config.js';
import type { LanTarget } from './config.js';
import type { LanListener } from '../network/LanListener.js';

export function createHostListeners(app: FastifyInstance, lan: LanListener) {
  // Fastify owns the loopback listener. The optional LAN listener dispatches to
  // the same HTTP and upgrade handlers, preserving the direct socket address.
  const sockets = new Set<Socket>();
  let closing = false;
  let target: LanTarget = { enabled: false, savedInterface: null, watchInterface: null, address: null };
  let loopbackState: LanListenerState = 'off';
  let loopbackError: string | null = null;
  let requestedPort: number | null = null;
  function track(socket: Socket): void {
    if (closing) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  }
  app.server.on('connection', track);
  // The underlying socket state, not the last successful listen(), is the truth.
  app.server.on('close', () => {
    loopbackState = 'off';
    loopbackError = null;
  });

  function loopbackStatus(): ListenerStatus {
    const listening = app.server.address();
    const port = typeof listening === 'object' && listening !== null
      ? listening.port
      : loopbackState === 'failed' && requestedPort !== null && requestedPort > 0 ? requestedPort : null;
    return {
      kind: 'loopback',
      address: DEFAULT_BIND_ADDRESS,
      port,
      protocol: 'http',
      state: loopbackState,
      error: loopbackError,
      savedInterface: null,
      appliedInterface: loopbackState === 'listening' ? DEFAULT_BIND_ADDRESS : null,
      appliedAddress: loopbackState === 'listening' ? DEFAULT_BIND_ADDRESS : null,
      lastAddressChange: null,
    };
  }

  return {
    setTarget(next: LanTarget): void {
      target = next;
    },
    status(): ListenerStatus[] {
      return [loopbackStatus(), lan.status()];
    },
    async listen(port: number): Promise<string> {
      requestedPort = port > 0 ? port : null;
      let address: string;
      try {
        address = await app.listen({ host: DEFAULT_BIND_ADDRESS, port });
      } catch (error) {
        loopbackState = 'failed';
        loopbackError = (error as NodeJS.ErrnoException).code ?? 'EUNKNOWN';
        throw error;
      }
      loopbackState = 'listening';
      loopbackError = null;
      if (closing) throw new Error('The host is closing');
      // The URL form drops a default port, so read the bound port from the socket.
      const listening = app.server.address();
      const boundPort = typeof listening === 'object' && listening !== null ? listening.port : null;
      if (boundPort === null) throw new Error('The loopback listener has no bound port');
      await lan.start(boundPort, target);
      return address;
    },
    async close() {
      closing = true;
      // An HTTP upgrade can leave a raw TCP socket outside both the HTTP
      // connection pool and the WebSocket server's list of admitted clients.
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await lan.stop();
    },
  };
}
