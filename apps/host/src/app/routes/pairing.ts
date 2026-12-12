import type { FastifyInstance, FastifyReply } from 'fastify';
import type { PairBeginRequest, PairCompleteRequest, PairDevicesResponse } from '@aidash/contracts';
import { requireAuth } from '../../auth/AuthService.js';
import type { AuthService } from '../../auth/AuthService.js';
import { defaultDeviceLabel } from '../../auth/deviceLabel.js';
import { AuthError } from '../../auth/errors.js';
import { normalizeRemoteAddress } from '../../auth/request.js';

export interface PairingRouteOptions {
  /** Shared with W1 so tokens issued here are accepted by the global gate. */
  auth: AuthService;
}

const BEGIN_KEYS = ['label'] as const;
const COMPLETE_KEYS = ['code', 'secret', 'confirmationCode', 'deviceName'] as const;
const REVOKE_KEYS = ['deviceId'] as const;
const RENAME_KEYS = ['label'] as const;

class BadRequest extends AuthError {
  constructor() {
    super('invalid_request', 400, 'Pairing request is invalid');
  }
}

function bodyObject(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new BadRequest();
  }
  return value as Record<string, unknown>;
}

function rejectUnknownKeys(body: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {
      throw new BadRequest();
    }
  }
}

function fail(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof AuthError) {
    return reply.code(error.statusCode).send({ code: error.code, message: error.message });
  }
  return reply.code(500).send({ code: 'pairing_failed', message: 'Pairing operation failed' });
}

export function registerPairingRoutes(app: FastifyInstance, { auth }: PairingRouteOptions): void {
  const localOnly = requireAuth(auth, true);

  app.post('/api/v1/pair/begin', { onRequest: localOnly, bodyLimit: 2_048 }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      const body = bodyObject(request.body);
      rejectUnknownKeys(body, BEGIN_KEYS);
      if (body.label !== undefined && typeof body.label !== 'string') throw new BadRequest();
      const beginRequest: PairBeginRequest = body.label === undefined ? {} : { label: body.label };
      const result = await auth.begin(beginRequest, normalizeRemoteAddress(request.socket.remoteAddress));
      return reply.send(result);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/v1/pair/complete', { bodyLimit: 2_048 }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    // Not paired yet: validate Host/Origin only (CSRF and rebinding defense),
    // then apply the per-address and global limits inside the service.
    if (!auth.checkRequestOrigin(request)) {
      return reply.code(403).send({ code: 'forbidden', message: 'Request not authorized' });
    }
    const address = normalizeRemoteAddress(request.socket.remoteAddress);
    let completeRequest: PairCompleteRequest;
    try {
      const body = bodyObject(request.body);
      rejectUnknownKeys(body, COMPLETE_KEYS);
      const code = body.code ?? body.secret;
      if (body.code !== undefined && body.secret !== undefined && body.code !== body.secret) {
        throw new BadRequest();
      }
      if (typeof code !== 'string' || typeof body.confirmationCode !== 'string' ||
          (body.deviceName !== undefined && typeof body.deviceName !== 'string')) throw new BadRequest();
      // Without an explicit name the host labels the device from its User-Agent;
      // the owner can rename it later from Settings.
      const deviceName = typeof body.deviceName === 'string'
        ? body.deviceName
        : defaultDeviceLabel(request.headers['user-agent']);
      completeRequest = { code, confirmationCode: body.confirmationCode, deviceName };
    } catch (error) {
      // Invalid pairing payloads count toward both limits.
      if (error instanceof AuthError) {
        if (!auth.consumePairingAttempt(address)) {
          return reply.code(429).send({ code: 'rate_limited', message: 'Too many pairing attempts; try again later' });
        }
      }
      return fail(reply, error);
    }
    try {
      const result = await auth.complete(completeRequest, address);
      return reply.send(result);
    } catch (error) {
      return fail(reply, error);
    }
  });

  for (const action of ['revoke', 'rotate'] as const) {
    app.post(`/api/v1/pair/${action}`, { onRequest: localOnly, bodyLimit: 2_048 }, async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      try {
        const body = bodyObject(request.body);
        rejectUnknownKeys(body, REVOKE_KEYS);
        if (typeof body.deviceId !== 'string') throw new BadRequest();
        return reply.send(await auth[action](body.deviceId));
      } catch (error) {
        return fail(reply, error);
      }
    });
  }

  app.get('/api/v1/pair/devices', { onRequest: localOnly }, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const response: PairDevicesResponse = { devices: auth.listDevices() };
    return reply.send(response);
  });

  app.patch('/api/v1/pair/devices/:id', { onRequest: localOnly, bodyLimit: 2_048 }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      const body = bodyObject(request.body);
      rejectUnknownKeys(body, RENAME_KEYS);
      if (typeof body.label !== 'string') throw new BadRequest();
      const { id } = request.params as { id: string };
      return reply.send(await auth.rename(id, body.label));
    } catch (error) {
      return fail(reply, error);
    }
  });
}
