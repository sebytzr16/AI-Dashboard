import { SCHEMA_VERSION } from '@aidash/contracts';
import type { CapabilitiesResponse, HealthResponse } from '@aidash/contracts';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { isLoopbackAddress, normalizeOrigin, parseHostHeader } from '../../auth/request.js';
import { isLanAddress } from '../../settings/LanInterfaces.js';
import type { DiagnosticsService } from '../../diagnostics/DiagnosticsService.js';
import type { AuthService } from '../../auth/AuthService.js';
import { serializeOrigin } from '../../auth/request.js';
import type { TabletTls } from '../../tls/TabletTls.js';
import { tabletCors, tabletPreflight } from './tabletCors.js';

export const HEALTH_PATH = '/api/v1/health';

/** Marks a liveness answer as this service so the offline probe cannot match another listener. */
export const HEALTH_SERVICE_HEADER = 'X-AIDash-Service';
export const HEALTH_SERVICE_ID = 'aidash';

export interface HealthRouteOptions {
  mode: 'demo' | 'live';
  lan: boolean | (() => boolean);
  secureChat: boolean;
  resourceSampling: boolean | (() => boolean);
  aggregateHistory: boolean;
  /** Startup configuration problems replaced with safe defaults. */
  configWarnings?: readonly string[] | (() => readonly string[]);
}

const DEFAULT_OPTIONS: HealthRouteOptions = {
  mode: 'demo', lan: false, secureChat: false, resourceSampling: false, aggregateHistory: false,
  configWarnings: [],
};

function isLinkLocalAddress(address: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (match) return Number(match[1]) === 169 && Number(match[2]) === 254;
  return /^fe[89ab][0-9a-f]:/i.test(address);
}

/**
 * The offline start page probes this endpoint from its previous LAN address, so that
 * one cross-origin read is allowed. Any other page must not be able to read host
 * details or sweep the network: reflect only a loopback, private or link-local
 * Origin whose port matches the listener this request reached.
 */
function isProbeOriginAllowed(origin: string, request: FastifyRequest): boolean {
  const normalized = normalizeOrigin(origin);
  if (normalized === null) return false;
  const url = new URL(normalized);
  const host = parseHostHeader(request.headers.host, request.protocol === 'https');
  if (host === null) return false;
  const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port);
  if (port !== host.port) return false;
  const hostname = url.hostname.startsWith('[') && url.hostname.endsWith(']')
    ? url.hostname.slice(1, -1)
    : url.hostname;
  return hostname === 'localhost' || isLoopbackAddress(hostname) ||
    isLanAddress(hostname) || isLinkLocalAddress(hostname);
}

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
    // Every liveness answer, including the discovery early returns, identifies the service.
    reply.header(HEALTH_SERVICE_HEADER, HEALTH_SERVICE_ID);
    const full = diagnostics?.health() ??
      { status: 'ok', version: '1.0.0', schemaVersion: SCHEMA_VERSION };
    // Public answers use an explicit allowlist: uptime and configuration warnings
    // are for the PC's own Doctor page, never for an unauthenticated LAN caller.
    const loopback = isLoopbackAddress(request.socket.remoteAddress ?? '');
    const publicHealth: HealthResponse = {
      status: full.status, version: full.version, schemaVersion: full.schemaVersion,
    };
    const health: HealthResponse = loopback ? full : publicHealth;
    const warnings = loopback
      ? (typeof resolved.configWarnings === 'function' ? resolved.configWarnings() : resolved.configWarnings ?? [])
      : [];
    const base: HealthResponse = warnings.length > 0 ? { ...health, configWarnings: warnings } : health;
    // A request from the tablet's own Origin takes the discovery path below.
    const cors = tablet ? tabletCors(request, reply, tablet.auth) : null;
    if (tablet && (cors || tablet.auth.checkRequestOrigin(request))) {
      if (cors) reply.header('Access-Control-Expose-Headers', HEALTH_SERVICE_HEADER);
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
    }
    // The TLS tablet listener rejects any non-tablet Origin; the plain-HTTP host still
    // answers the offline start page's cross-origin liveness probe below.
    if (tablet && request.protocol === 'https') return reply.code(403).send();
    // The offline start page probes this endpoint from another LAN origin to find a
    // host whose address changed. The answer carries no credential or telemetry, and
    // every other route keeps the exact-Origin rule.
    const originHeader = request.headers.origin;
    if (originHeader !== undefined) {
      reply.header('Vary', 'Origin');
      const origin = normalizeOrigin(originHeader);
      if (origin !== null && isProbeOriginAllowed(originHeader, request)) {
        reply.header('Access-Control-Allow-Origin', origin);
        reply.header('Access-Control-Expose-Headers', HEALTH_SERVICE_HEADER);
        // The cross-origin probe answer is the explicit public allowlist: no uptime and
        // no configuration warnings, even when the probe arrives over loopback.
        return reply.send(publicHealth);
      }
    }
    return reply.send(base);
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
