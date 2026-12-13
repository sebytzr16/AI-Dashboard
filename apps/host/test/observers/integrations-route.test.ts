import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import type { Connection, DashboardSnapshot } from '@aidash/contracts';
import { buildApp as buildHostApp } from '../../src/app.js';
import { registerIntegrationRoutes } from '../../src/app/routes/integrations.js';

const FIXTURES = fileURLToPath(new URL('../adapters/fixtures/', import.meta.url));

function seedClaudeTranscript(home: string): void {
  const target = join(home, '.claude', 'projects', 'project-alpha', 'session.jsonl');
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(join(FIXTURES, 'claude-code', 'project-alpha', 'session.jsonl'), target);
}

function withHome<T>(home: string, run: () => Promise<T>): Promise<T> {
  const previousHome = process.env.HOME;
  const previousProfile = process.env.USERPROFILE;
  const previousClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
  const previousCodexHome = process.env.CODEX_HOME;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  // Adapters honor these over HOME; point them at the seeded fixture too.
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude');
  process.env.CODEX_HOME = join(home, '.codex');
  return run().finally(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousProfile;
    if (previousClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previousClaudeConfigDir;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
  });
}

function emptySnapshot(): DashboardSnapshot {
  return {
    schemaVersion: 1,
    mode: 'live',
    asOf: new Date().toISOString(),
    throughHostSequence: 0,
    workSession: null,
    integrations: [],
    connections: [],
    projects: [],
    runtimeSessions: [],
    agents: [],
    groups: [],
    panels: [],
    tasks: [],
    worktrees: [],
    alerts: [],
    notes: [],
    rollups: [],
    samples: [],
    recentEvents: [],
  };
}

type SetEnabledCall = [integrationId: string, enabled: boolean, label: string | undefined];

function buildApp(overrides: { detected?: boolean; enabledCalls?: SetEnabledCall[] } = {}) {
  const app = fastify({ logger: false });
  registerIntegrationRoutes(app, emptySnapshot, {
    detect: async () => [{
      integrationId: 'opencode',
      found: overrides.detected ?? true,
      lastSeen: '2026-11-28T00:00:00.000Z',
    }],
    setEnabled: (integrationId, enabled, label): Connection => {
      overrides.enabledCalls?.push([integrationId, enabled, label]);
      return {
        id: `integration:${integrationId}`,
        integrationId,
        label: label ?? integrationId,
        health: { status: enabled ? 'connecting' : 'degraded', lastEventAt: null },
      };
    },
  });
  return app;
}

describe('integration routes', () => {
  it('returns detected integrations, capability view and health', async () => {
    const app = buildApp();
    const response = await app.inject({ method: 'GET', url: '/api/v1/integrations' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      discovery: 'ok',
      detected: [{ integrationId: 'opencode', found: true }],
      health: { opencode: { status: 'disconnected' } },
    });
    await app.close();
  });

  it('exposes the version observed in tool logs and leaves it unknown when absent', async () => {
    const app = fastify({ logger: false });
    registerIntegrationRoutes(app, emptySnapshot, {
      detect: async () => [
        { integrationId: 'claude', found: true, lastSeen: null, observedVersion: '2.1.330' },
        { integrationId: 'codex', found: true, lastSeen: null, observedVersion: null },
      ],
    });
    const response = await app.inject({ method: 'GET', url: '/api/v1/integrations' });
    const detected = (response.json() as { detected: { integrationId: string; observedVersion?: string | null }[] }).detected;
    expect(detected.find((entry) => entry.integrationId === 'claude')).toMatchObject({ observedVersion: '2.1.330' });
    expect(detected.find((entry) => entry.integrationId === 'codex')).toMatchObject({ observedVersion: null });
    await app.close();
  });

  it('validates hostile connect requests before enabling anything', async () => {
    const app = buildApp();
    const unapproved = await app.inject({
      method: 'POST', url: '/api/v1/integrations/connect',
      payload: { integrationId: 'opencode' },
    });
    expect(unapproved.statusCode).toBe(400);

    const oversized = await app.inject({
      method: 'POST', url: '/api/v1/integrations/connect',
      payload: { integrationId: 'x'.repeat(300), approved: true },
    });
    expect(oversized.statusCode).toBe(400);

    const unknown = await app.inject({
      method: 'POST', url: '/api/v1/integrations/connect',
      payload: { integrationId: 'other-tool', approved: true },
    });
    expect(unknown.statusCode).toBe(404);

    const notDetected = buildApp({ detected: false });
    const missing = await notDetected.inject({
      method: 'POST', url: '/api/v1/integrations/connect',
      payload: { integrationId: 'opencode', approved: true },
    });
    expect(missing.statusCode).toBe(404);
    await notDetected.close();
    await app.close();
  });

  it('enables idempotently and disables a detected integration', async () => {
    const app = buildApp();
    const first = await app.inject({
      method: 'POST', url: '/api/v1/integrations/connect',
      payload: { integrationId: 'opencode', approved: true, label: 'OpenCode local' },
    });
    expect(first.statusCode).toBe(200);
    const connection = first.json().connection as Connection;
    expect(connection).toMatchObject({ id: 'integration:opencode', label: 'OpenCode local' });

    const second = await app.inject({
      method: 'POST', url: '/api/v1/integrations/connect',
      payload: { integrationId: 'opencode', approved: true },
    });
    expect(second.json().connection.id).toBe(connection.id);

    const listed = await app.inject({ method: 'GET', url: '/api/v1/integrations' });
    expect(listed.json().connections).toHaveLength(1);

    const disabled = await app.inject({
      method: 'POST', url: '/api/v1/integrations/connect',
      payload: { integrationId: 'opencode', approved: true, enabled: false },
    });
    expect(disabled.statusCode).toBe(200);
    expect(disabled.json().connection.health.status).toBe('disconnected');
    const afterDisable = await app.inject({ method: 'GET', url: '/api/v1/integrations' });
    expect(afterDisable.json().connections).toHaveLength(0);
    await app.close();
  });

  it('forwards enabled and label to setEnabled for connect, and never calls it to disconnect', async () => {
    const enabledCalls: SetEnabledCall[] = [];
    const app = buildApp({ enabledCalls });
    const connected = await app.inject({
      method: 'POST', url: '/api/v1/integrations/connect',
      payload: { integrationId: 'opencode', approved: true, label: 'OpenCode local' },
    });
    expect(connected.statusCode).toBe(200);
    expect(enabledCalls).toEqual([['opencode', true, 'OpenCode local']]);

    // Disconnect is recorded through enablement; the adapter setter is not called.
    const disabled = await app.inject({
      method: 'POST', url: '/api/v1/integrations/connect',
      payload: { integrationId: 'opencode', approved: true, enabled: false },
    });
    expect(disabled.statusCode).toBe(200);
    expect(enabledCalls).toEqual([['opencode', true, 'OpenCode local']]);
    await app.close();
  });

  it('falls back to local discovery and reports degraded wiring when no adapter is injected', async () => {
    const app = fastify({ logger: false });
    registerIntegrationRoutes(app, emptySnapshot, {
      detect: async () => [{
        integrationId: 'opencode',
        found: true,
        lastSeen: '2026-11-28T00:00:00.000Z',
      }],
    });
    const listed = await app.inject({ method: 'GET', url: '/api/v1/integrations' });
    expect(listed.json()).toMatchObject({ detected: [{ integrationId: 'opencode', found: true }], discovery: 'ok' });
    const connect = await app.inject({
      method: 'POST', url: '/api/v1/integrations/connect',
      payload: { integrationId: 'opencode', approved: true },
    });
    expect(connect.statusCode).toBe(200);
    expect(connect.json().connection.health).toMatchObject({
      status: 'degraded', reason: 'Adapter startup requires host wiring',
    });
    await app.close();
  });

  it('maps the host-detected version into the app integrations response', async () => {
    const home = mkdtempSync(join(tmpdir(), 'aidash-app-version-'));
    const dataDir = mkdtempSync(join(tmpdir(), 'aidash-app-data-'));
    seedClaudeTranscript(home);
    try {
      await withHome(home, async () => {
        const app = await buildHostApp({ mode: 'live', dataDir, allowedOrigins: [] });
        try {
          const response = await app.inject({ method: 'GET', url: '/api/v1/integrations' });
          expect(response.statusCode).toBe(200);
          const detected = (response.json() as {
            detected: { integrationId: string; found: boolean; observedVersion?: string | null }[];
          }).detected;
          expect(detected.find((entry) => entry.integrationId === 'claude'))
            .toMatchObject({ found: true, observedVersion: '2.1.330' });
        } finally {
          await app.close();
        }
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('keeps the observed version unknown for demo connections', async () => {
    const home = mkdtempSync(join(tmpdir(), 'aidash-app-version-'));
    const dataDir = mkdtempSync(join(tmpdir(), 'aidash-app-data-'));
    seedClaudeTranscript(home);
    try {
      await withHome(home, async () => {
        const app = await buildHostApp({ mode: 'demo', demoScenario: 'solo', dataDir, allowedOrigins: [] });
        try {
          const response = await app.inject({ method: 'GET', url: '/api/v1/integrations' });
          expect(response.statusCode).toBe(200);
          const detected = (response.json() as {
            detected: { integrationId: string; found: boolean; observedVersion?: string | null }[];
          }).detected;
          expect(detected.find((entry) => entry.integrationId === 'claude'))
            .toMatchObject({ found: true, observedVersion: null });
        } finally {
          await app.close();
        }
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 30_000);
});
