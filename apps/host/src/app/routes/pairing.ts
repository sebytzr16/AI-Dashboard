import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { DiscoveryPin, PairBeginRequest, PairCompleteRequest, PairDevicesResponse } from '@aidash/contracts';
import { admittedContext, requireAuth } from '../../auth/AuthService.js';
import type { AuthService } from '../../auth/AuthService.js';
import { defaultDeviceLabel } from '../../auth/deviceLabel.js';
import { AuthError } from '../../auth/errors.js';
import { normalizeRemoteAddress, readBearerToken, serializeOrigin } from '../../auth/request.js';
import { tabletCors, tabletPreflight } from './tabletCors.js';

export interface PairingRouteOptions {
  /** Shared with W1 so tokens issued here are accepted by the global gate. */
  auth: AuthService;
  discoveryPin?: () => DiscoveryPin | null;
}

export const HANDOFF_PATH = '/api/v1/pair/handoff';
export const REDEEM_HANDOFF_PATH = `${HANDOFF_PATH}/redeem`;
export const CONFIRM_HANDOFF_PATH = `${HANDOFF_PATH}/confirm`;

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

function handoffDocument(reply: FastifyReply, pending: { deviceId: string; deviceToken: string; discovery: DiscoveryPin; source: string }) {
  const nonce = randomBytes(16).toString('base64');
  const data = JSON.stringify(pending).replace(/</g, '\\u003c');
  return reply.type('text/html; charset=utf-8')
    .header('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'`)
    .header('Referrer-Policy', 'no-referrer')
    .send(`<!doctype html><meta charset="utf-8"><title>Tablet link</title>
<p>Continue from the previous dashboard address if this page stays open.</p>
<script nonce="${nonce}">
const pending = ${data};
localStorage.setItem('aidash.tabletHandoff', JSON.stringify(pending));
location.replace('/');
</script>`);
}

export function registerPairingRoutes(app: FastifyInstance, { auth, discoveryPin }: PairingRouteOptions): void {
  const localOnly = requireAuth(auth, true);
  const authenticate = requireAuth(auth);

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
        auth.recordPairingFailure(address);
      }
      return fail(reply, error);
    }
    try {
      const tablet = auth.tabletOrigin(request);
      const result = await auth.complete(completeRequest, address, request.headers['user-agent'],
        typeof request.headers['sec-ch-ua-model'] === 'string' ? request.headers['sec-ch-ua-model'] : undefined,
        tablet && request.headers.origin === serializeOrigin(tablet) ? serializeOrigin(tablet) : undefined);
      const discovery = tablet ? discoveryPin?.() : null;
      return reply.send(discovery ? { ...result, discovery } : result);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.options(HANDOFF_PATH, (request, reply) => tabletPreflight(request, reply, auth, 'POST'));
  app.post(HANDOFF_PATH, { bodyLimit: 512 }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const origins = tabletCors(request, reply, auth);
    if (!origins || origins.source === origins.destination) return reply.code(403).send();
    const address = normalizeRemoteAddress(request.socket.remoteAddress);
    try {
      rejectUnknownKeys(bodyObject(request.body), []);
      const credential = readBearerToken(request.headers.authorization);
      return reply.send(await auth.offerHandoff(
        credential.present ? credential.token : null, origins.destination, origins.source, address));
    } catch (error) {
      return fail(reply, error);
    }
  });

  void app.register(async (handoff) => {
    handoff.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' },
      (_request, body, done) => done(null, body));
    handoff.post(REDEEM_HANDOFF_PATH, { bodyLimit: 512 }, async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const origins = tabletCors(request, reply, auth);
      // The bootstrap is a document response, so cross-origin scripts cannot read it.
      reply.removeHeader('Access-Control-Allow-Origin');
      if (!origins || origins.source === origins.destination) return reply.code(403).send();
      const body = typeof request.body === 'string' ? /^code=([A-Za-z0-9_-]{43})$/.exec(request.body) : null;
      const discovery = discoveryPin?.();
      if (!body?.[1] || !discovery) return reply.code(400).send();
      try {
        const address = normalizeRemoteAddress(request.socket.remoteAddress);
        const { deviceId, deviceToken, source } = await auth.redeemHandoff(body[1], origins.destination, origins.source, address);
        return handoffDocument(reply, { deviceId, deviceToken, source, discovery });
      } catch (error) {
        return fail(reply, error);
      }
    });
  });

  app.post(CONFIRM_HANDOFF_PATH, { bodyLimit: 512 }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const target = auth.tabletOrigin(request);
    const destination = target && serializeOrigin(target);
    if (!destination || request.headers.origin !== destination) return reply.code(403).send();
    const address = normalizeRemoteAddress(request.socket.remoteAddress);
    try {
      const body = bodyObject(request.body);
      rejectUnknownKeys(body, ['deviceToken']);
      if (typeof body.deviceToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.deviceToken)) throw new BadRequest();
      await auth.confirmHandoff(body.deviceToken, destination, address);
      return reply.code(204).send();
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

  // A paired device may rotate only its own credential; the host may rotate any device.
  app.post('/api/v1/pair/devices/:id/rotate', { onRequest: authenticate, bodyLimit: 2_048 }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { id } = request.params as { id?: unknown };
    if (typeof id !== 'string' || id.length === 0 || id.length > 64) {
      return fail(reply, new BadRequest());
    }
    const context = admittedContext(request);
    if (context === undefined || (context.role !== 'local' && context.deviceId !== id)) {
      return reply.code(403).send({ code: 'forbidden', message: 'Request not authorized' });
    }
    try {
      return reply.send(await auth.rotate(id, context.role === 'device' ? context.tokenDigest : undefined));
    } catch (error) {
      return fail(reply, error);
    }
  });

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
