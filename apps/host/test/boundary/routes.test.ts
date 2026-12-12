import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const recorder = vi.hoisted(() => ({ routes: [] as Array<{ method: string; url: string }> }));

// Register an onRoute hook on every Fastify instance before the host registers
// its routes, so the test records the real registration instead of a guess.
vi.mock('fastify', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fastify')>();
  const factory = ((options?: Parameters<typeof actual.default>[0]) => {
    const app = actual.default(options);
    app.addHook('onRoute', (route) => {
      const methods = Array.isArray(route.method) ? route.method : [route.method];
      for (const method of methods) recorder.routes.push({ method, url: route.url });
    });
    return app;
  }) as unknown as typeof actual.default;
  return { ...actual, default: factory };
});

import { buildApp } from '../../src/app.js';

const allowedOrigin = 'http://127.0.0.1:5173';

const GET_ROUTES = [
  '/api/v1/health',
  '/api/v1/capabilities',
  '/api/v1/diagnostics',
  '/api/v1/snapshot',
  '/api/v1/projects',
  '/api/v1/events',
  '/api/v1/metrics',
  '/api/v1/integrations',
  '/api/v1/conversations/:id',
  '/api/v1/agents/:id/conversation',
  '/api/v1/work-sessions/current',
  '/api/v1/settings',
  '/api/v1/pair/devices',
  '/api/v1/plans',
  '/api/v1/plans/:id',
  '/api/v1/stream',
] as const;

const ALLOWED_ROUTES = [
  ...GET_ROUTES.flatMap((url) => [`GET ${url}`, `HEAD ${url}`]),
  'POST /api/v1/integrations/connect',
  'POST /api/v1/work-sessions/start',
  'POST /api/v1/work-sessions/end',
  'PATCH /api/v1/settings',
  'POST /api/v1/pair/begin',
  'POST /api/v1/pair/complete',
  'POST /api/v1/pair/revoke',
  'POST /api/v1/pair/rotate',
  'OPTIONS /api/v1/health',
  'OPTIONS /api/v1/pair/handoff',
  'POST /api/v1/pair/handoff',
  'POST /api/v1/pair/handoff/redeem',
  'POST /api/v1/pair/handoff/confirm',
  'POST /api/v1/tablet/tls',
  'POST /api/v1/tablet/invitation',
  'POST /api/v1/tablet/status',
  'PATCH /api/v1/pair/devices/:id',
  'POST /api/v1/plans/import',
  'POST /api/v1/pair/devices/:id/rotate',
].sort();

const FORBIDDEN_ROUTE_PATH =
  /(send|reply|respond|approve|deny|cancel|kill|resume|spawn|exec|dispatch|prompt|chat|inject)/i;

const FORBIDDEN_MESSAGE = 'new route: review against the observer-only contract';

let dataDir: string;
let app: Awaited<ReturnType<typeof buildApp>>;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'aidash-boundary-routes-'));
  app = await buildApp({ allowedOrigins: [allowedOrigin], mode: 'demo', demoScenario: 'solo', dataDir });
});

afterAll(async () => {
  await app?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('observer-only route surface', () => {
  it('registers exactly the allowlisted method and path pairs', () => {
    const recorded = recorder.routes.map(({ method, url }) => `${method} ${url}`).sort();
    const allowed = new Set(ALLOWED_ROUTES);
    expect(recorded.filter((route) => !allowed.has(route)), FORBIDDEN_MESSAGE).toEqual([]);
    expect(ALLOWED_ROUTES.filter((route) => !recorded.includes(route)), FORBIDDEN_MESSAGE).toEqual([]);
  });

  it('exposes no command or prompt-shaped route path', () => {
    const offenders = recorder.routes
      .filter(({ url }) => FORBIDDEN_ROUTE_PATH.test(url))
      .map(({ method, url }) => `${method} ${url}`);
    expect(offenders, FORBIDDEN_MESSAGE).toEqual([]);
  });
});
