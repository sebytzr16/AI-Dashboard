import { SCHEMA_VERSION } from '@aidash/contracts';
import type { CapabilitiesResponse } from '@aidash/contracts';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { isLoopbackAddress, normalizeOrigin, parseHostHeader } from '../../auth/request.js';
import { isLanAddress } from '../../settings/LanInterfaces.js';
import type { DiagnosticsService } from '../../diagnostics/DiagnosticsService.js';

/** Marks a liveness answer as this service so the offline probe cannot match another listener. */
export const HEALTH_SERVICE_HEADER = 'X-AIDash-Service';
export const HEALTH_SERVICE_ID = 'aidash';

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
): void {
  const resolved = { ...DEFAULT_OPTIONS, ...options };
  app.get('/api/v1/health', (request, reply) => {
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
      }
    }
    reply.header(HEALTH_SERVICE_HEADER, HEALTH_SERVICE_ID);
    return diagnostics?.health() ?? { status: 'ok', version: '1.0.0', schemaVersion: SCHEMA_VERSION };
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
