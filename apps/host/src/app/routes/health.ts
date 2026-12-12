import { SCHEMA_VERSION } from '@aidash/contracts';
import type { CapabilitiesResponse, HealthResponse } from '@aidash/contracts';
import type { FastifyInstance } from 'fastify';
import type { DiagnosticsService } from '../../diagnostics/DiagnosticsService.js';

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

export function registerHealthRoutes(
  app: FastifyInstance,
  diagnostics?: DiagnosticsService,
  options: Partial<HealthRouteOptions> = {},
): void {
  const resolved = { ...DEFAULT_OPTIONS, ...options };
  app.get('/api/v1/health', (): HealthResponse => {
    const health = diagnostics?.health() ?? { status: 'ok', version: '1.0.0', schemaVersion: SCHEMA_VERSION };
    const warnings = typeof resolved.configWarnings === 'function'
      ? resolved.configWarnings() : resolved.configWarnings ?? [];
    return warnings.length > 0 ? { ...health, configWarnings: warnings } : health;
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
