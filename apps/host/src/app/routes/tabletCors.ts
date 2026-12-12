import { isIPv4 } from 'node:net';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuthService } from '../../auth/AuthService.js';
import { normalizeOrigin, parseHostHeader, serializeOrigin } from '../../auth/request.js';

export function tabletCors(request: FastifyRequest, reply: FastifyReply, auth: AuthService) {
  const target = auth.tabletOrigin(request);
  const header = request.headers.origin;
  if (!target || !header || normalizeOrigin(header) !== header || !header.startsWith('https://')) return null;
  const source = parseHostHeader(header.slice('https://'.length), true);
  if (!source || !isIPv4(source.hostname) || source.port !== target.port ||
      source.hostname.split('.').slice(0, 3).join('.') !== target.hostname.split('.').slice(0, 3).join('.')) {
    return null;
  }
  reply.header('Vary', 'Origin');
  reply.header('Access-Control-Allow-Origin', header);
  return { source: header, destination: serializeOrigin(target) };
}

export function tabletPreflight(request: FastifyRequest, reply: FastifyReply,
  auth: AuthService, method: 'GET' | 'POST') {
  if (request.headers['access-control-request-method'] !== method || !tabletCors(request, reply, auth)) {
    return reply.code(403).send();
  }
  reply.header('Vary', 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers, Access-Control-Request-Private-Network');
  reply.header('Access-Control-Allow-Methods', method);
  if (method === 'POST') reply.header('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  if (request.headers['access-control-request-private-network'] === 'true') {
    reply.header('Access-Control-Allow-Private-Network', 'true');
  }
  return reply.code(204).send();
}
