import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

  it('keeps every other route on the exact-Origin rule', async () => {
    const response = await app.inject({
      url: '/api/v1/snapshot',
      headers: { host: '127.0.0.1:4317', origin: FOREIGN_ORIGIN },
    });
    expect(response.statusCode).toBe(403);
  });
});
