import { SCHEMA_VERSION } from '@aidash/contracts';
import type { CapabilitiesResponse, HealthResponse } from '@aidash/contracts';
import type { FastifyInstance } from 'fastify';
import type { DiagnosticsService } from '../../diagnostics/DiagnosticsService.js';
import type { AuthService } from '../../auth/AuthService.js';
import { serializeOrigin } from '../../auth/request.js';
import type { TabletTls } from '../../tls/TabletTls.js';
import { tabletCors, tabletPreflight } from './tabletCors.js';

export const HEALTH_PATH = '/api/v1/health';

export interface HealthRouteOptions {
  mode: 'demo' | 'live';
  lan: boolean | (() => boolean);
  secureChat: boolean;
  resourceSampling: boolean | (() => boolean);
  aggregateHistory: boolean;
}

const DEFAULT_OPTIONS: HealthRouteOptions = {
  mode: 'demo', lan: false, secureChat: false, resourceSampling: false, aggregateHistory: false,
};

export function registerHealthRoutes(
  app: FastifyInstance,
  diagnostics?: DiagnosticsService,
  options: Partial<HealthRouteOptions> = {},
  tablet?: { auth: AuthService; tls: TabletTls },
): void {
  const resolved = { ...DEFAULT_OPTIONS, ...options };
  if (tablet) {
    app.options(HEALTH_PATH, (request, reply) => tabletPreflight(request, reply, tablet.auth, 'GET'));
  }
  app.get<{ Querystring: { nonce?: string } }>(HEALTH_PATH, (request, reply) => {
    const base: HealthResponse = diagnostics?.health() ??
      { status: 'ok', version: '1.0.0', schemaVersion: SCHEMA_VERSION };
    if (!tablet) return reply.send(base);
    if (!tablet.auth.checkRequestOrigin(request) && !tabletCors(request, reply, tablet.auth)) {
      return reply.code(403).send();
    }
    const target = tablet.auth.tabletOrigin(request);
    if (!target) return reply.send(base);
    const pin = tablet.tls.discoveryPin();
    if (!pin) return reply.send(base);
    const { nonce } = request.query;
    const discoverySignature = typeof nonce === 'string' && /^[A-Za-z0-9_-]{22}$/.test(nonce)
      ? tablet.tls.signDiscovery(nonce, serializeOrigin(target)) : null;
    return reply.send({
      ...base, installId: pin.installId,
      ...(discoverySignature ? { discoverySignature } : {}),
    });
  });
  app.get('/api/v1/capabilities', (): CapabilitiesResponse => ({
    mode: resolved.mode,
    lan: typeof resolved.lan === 'function' ? resolved.lan() : resolved.lan,
    secureChat: resolved.secureChat,
    resourceSampling: typeof resolved.resourceSampling === 'function'
      ? resolved.resourceSampling() : resolved.resourceSampling,
    aggregateHistory: resolved.aggregateHistory,
  }));
}
