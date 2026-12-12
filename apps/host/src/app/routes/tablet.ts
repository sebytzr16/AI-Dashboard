import { isIPv4 } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { requireAuth } from '../../auth/AuthService.js';
import type { AuthService } from '../../auth/AuthService.js';
import { AuthError } from '../../auth/errors.js';
import type { LanListener } from '../../network/LanListener.js';
import type { TabletTls } from '../../tls/TabletTls.js';

export function registerTabletRoutes(app: FastifyInstance, auth: AuthService, lan: LanListener, tls: TabletTls): void {
  const localOnly = requireAuth(auth, true);
  app.post('/api/v1/tablet/invitation', { onRequest: localOnly, bodyLimit: 512 }, (request, reply) => {
    if (lan.status().protocol !== 'https') return reply.code(409).send({ message: 'Enable tablet TLS first.' });
    try {
      return reply.send(auth.beginUsb(request.socket.remoteAddress));
    } catch (error) {
      if (error instanceof AuthError) return reply.code(error.statusCode).send({ message: error.message });
      return reply.code(500).send({ message: 'Pairing operation failed' });
    }
  });
  app.post('/api/v1/tablet/tls', { onRequest: localOnly, bodyLimit: 512 }, async (_request, reply) => {
    const before = lan.status();
    if (before.state !== 'listening' || !isIPv4(before.address ?? '')) {
      return reply.code(409).send({ message: 'Enable LAN access and start the host on the selected IPv4 interface.' });
    }
    try {
      const caCertificate = await tls.enable();
      await lan.refresh();
      const after = lan.status();
      if (after.state !== 'listening' || after.protocol !== 'https' || !after.address || after.port === null) {
        return reply.code(503).send({ message: 'The host could not start its HTTPS LAN listener.' });
      }
      return reply.send({ caCertificate, origin: `https://${after.address}:${after.port}` });
    } catch {
      return reply.code(503).send({ message: 'The host could not enable tablet TLS.' });
    }
  });

  app.post<{ Body: { invitationDigest?: string } }>('/api/v1/tablet/status',
    { onRequest: localOnly, bodyLimit: 512 }, (request, reply) => {
      const digest = request.body?.invitationDigest;
      if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) return reply.code(400).send();
      return reply.send({ deviceId: auth.pairedInvitation(digest) });
    });
}
