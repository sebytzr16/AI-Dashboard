import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fastify from 'fastify';
import type { AuthService } from '../../src/auth/AuthService.js';
import { registerHealthRoutes } from '../../src/app/routes/health.js';
import type { TabletTls } from '../../src/tls/TabletTls.js';
import { buildApp } from '../../src/app.js';

const FOREIGN_ORIGIN = 'http://192.168.1.9:4317';
let app: Awaited<ReturnType<typeof buildApp>>;
let dataDir: string;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'aidash-health-cors-'));
  app = await buildApp({ mode: 'demo', dataDir });
});

afterAll(async () => {
  await app?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('health liveness probe from another LAN origin', () => {
  it('exposes the service marker to the offline start page', async () => {
    const response = await app.inject({
      url: '/api/v1/health',
      headers: { host: '127.0.0.1:4317', origin: FOREIGN_ORIGIN },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['access-control-allow-origin']).toBe(FOREIGN_ORIGIN);
    expect(response.headers['access-control-expose-headers']).toBe('X-AIDash-Service');
    expect(response.headers['x-aidash-service']).toBe('aidash');
    expect(response.headers.vary).toContain('Origin');
  });

  it('does not reflect a public Origin outside the local network', async () => {
    const response = await app.inject({
      url: '/api/v1/health',
      headers: { host: '127.0.0.1:4317', origin: 'https://dashboard.example' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
    expect(response.headers.vary).toContain('Origin');
  });

  it('does not reflect a local-network Origin on a different port', async () => {
    const response = await app.inject({
      url: '/api/v1/health',
      headers: { host: '127.0.0.1:4317', origin: 'http://192.168.1.9:5173' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('still rejects a rebinding Host even for the health probe', async () => {
    const response = await app.inject({
      url: '/api/v1/health',
      headers: { host: '127.rebind.example:4317', origin: FOREIGN_ORIGIN },
    });
    expect(response.statusCode).toBe(403);
  });

  it('returns only the public allowlist to a cross-origin probe even over loopback', async () => {
    // app.inject arrives over loopback, so the old probe path stripped only warnings and
    // still leaked the loopback uptime; the probe must always answer from the allowlist.
    const response = await app.inject({
      url: '/api/v1/health',
      headers: { host: '127.0.0.1:4317', origin: FOREIGN_ORIGIN },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['access-control-allow-origin']).toBe(FOREIGN_ORIGIN);
    const body = response.json() as Record<string, unknown>;
    expect(body).not.toHaveProperty('uptimeSeconds');
    expect(body).not.toHaveProperty('startedAt');
    expect(body).not.toHaveProperty('configWarnings');

    const plain = await app.inject({ url: '/api/v1/health', headers: { host: '127.0.0.1:4317' } });
    expect(plain.json()).toHaveProperty('uptimeSeconds');
  });

  it('keeps every other route on the exact-Origin rule', async () => {
    const response = await app.inject({
      url: '/api/v1/snapshot',
      headers: { host: '127.0.0.1:4317', origin: FOREIGN_ORIGIN },
    });
    expect(response.statusCode).toBe(403);
  });
});

describe('health discovery responses', () => {
  const target = { hostname: '192.168.1.10', protocol: 'https:' as const, port: 4317 };

  function tabletApp(discoveryPin: () => { installId: string; discoveryKey: string } | null) {
    const auth = {
      checkRequestOrigin: () => true,
      tabletOrigin: () => target,
    } as unknown as AuthService;
    const tls = {
      discoveryPin,
      signDiscovery: () => null,
    } as unknown as TabletTls;
    const app = fastify({ logger: false });
    registerHealthRoutes(app, undefined, {}, { auth, tls });
    return app;
  }

  it('marks the answer even when discovery returns early without a pin', async () => {
    const app = tabletApp(() => null);
    try {
      const response = await app.inject({
        url: '/api/v1/health', headers: { host: '192.168.1.10:4317' },
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['x-aidash-service']).toBe('aidash');
    } finally {
      await app.close();
    }
  });

  it('exposes the service marker to a permitted cross-origin tablet', async () => {
    const auth = {
      checkRequestOrigin: () => false,
      tabletOrigin: () => target,
    } as unknown as AuthService;
    const tls = {
      discoveryPin: () => ({ installId: 'a'.repeat(43), discoveryKey: 'b'.repeat(122) }),
      signDiscovery: () => null,
    } as unknown as TabletTls;
    const app = fastify({ logger: false });
    registerHealthRoutes(app, undefined, {}, { auth, tls });
    try {
      const response = await app.inject({
        url: '/api/v1/health', headers: { origin: 'https://192.168.1.11:4317' },
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['access-control-allow-origin']).toBe('https://192.168.1.11:4317');
      expect(response.headers['access-control-expose-headers']).toBe('X-AIDash-Service');
      expect(response.headers['x-aidash-service']).toBe('aidash');
    } finally {
      await app.close();
    }
  });
});
