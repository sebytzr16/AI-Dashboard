import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';

const origin = 'http://127.0.0.1:5173';
let app: Awaited<ReturnType<typeof buildApp>>;
let base: string;
let dataDir: string;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'aidash-plan-route-'));
  app = await buildApp({ allowedOrigins: [origin], mode: 'demo', demoScenario: 'solo', dataDir });
  base = await app.listen({ host: '127.0.0.1', port: 0 });
});

afterAll(async () => {
  await app?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

function importPlan(body: unknown): Promise<Response> {
  return fetch(`${base}/api/v1/plans/import`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('POST /api/v1/plans/import', () => {
  it('requires a credential and stays loopback-only', async () => {
    const payload = { content: '# Release plan\n- [ ] Build it', format: 'markdown' };
    const invalidToken = await app.inject({
      method: 'POST',
      url: '/api/v1/plans/import',
      headers: { origin, 'content-type': 'application/json', authorization: 'Bearer invalid' },
      payload,
    });
    expect(invalidToken.statusCode).toBe(401);

    const remote = await app.inject({
      method: 'POST',
      url: '/api/v1/plans/import',
      remoteAddress: '198.51.100.7',
      headers: { origin, 'content-type': 'application/json' },
      payload,
    });
    expect(remote.statusCode).toBe(403);
  });

  // The loopback exemption is intentional, not an oversight: settings default to
  // allowLoopbackWithoutToken: true (settings/schema.ts), and AuthService.evaluate
  // admits a credential-less loopback request as { role: 'local' }, which the
  // requireAuth(auth, true) gate above accepts. So the host operator's own machine
  // can import plans without a token, while a remote caller still gets 403 (asserted
  // in the previous case). This documents the bypass the same-origin fetch helpers
  // in this file rely on, so a future tightening of the default shows up as a
  // deliberate, visible failure here rather than a silent behaviour change.
  it('admits a credential-less loopback import through the documented local bypass', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/plans/import',
      remoteAddress: '127.0.0.1',
      headers: { origin, 'content-type': 'application/json' },
      payload: { content: '# Loopback plan\n- [ ] A task', format: 'markdown', preview: true },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ stored: false, created: false, taskCount: 1 });
  });

  it('previews without storing and saves re-imports as new revisions', async () => {
    const content = '# Release plan\n\n## Phase 1\n- [ ] Build it\n';
    const preview = await importPlan({ content, format: 'markdown', preview: true });
    expect(preview.status).toBe(200);
    const previewed = await preview.json() as {
      stored: boolean; created: boolean; previousRevisions: number; taskCount: number;
      plan: { id: string; revision: number };
    };
    expect(previewed).toMatchObject({
      stored: false, created: false, previousRevisions: 0, taskCount: 1,
    });
    expect(previewed.plan).toMatchObject({ id: 'plan:release-plan', revision: 1 });

    const first = await importPlan({ content, format: 'markdown' });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({
      stored: true, created: true, previousRevisions: 0, plan: { revision: 1 },
    });

    const second = await importPlan({ content, format: 'markdown' });
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({
      stored: true, created: true, previousRevisions: 1, plan: { revision: 2 },
    });
  });

  it('stores plans in a dedicated database next to the configured host database path', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aidash-plan-dbpath-'));
    const dbPath = join(dir, 'host.sqlite');
    const custom = await buildApp({
      allowedOrigins: [origin], mode: 'demo', demoScenario: 'solo', dataDir: join(dir, 'data'), dbPath,
    });
    try {
      const customBase = await custom.listen({ host: '127.0.0.1', port: 0 });
      const response = await fetch(`${customBase}/api/v1/plans/import`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ content: '# Configured\n- [ ] A task', format: 'markdown' }),
      });
      expect(response.status).toBe(200);
      // Plans must not share the aggregate-history connection, which can hold the write lock.
      expect(existsSync(join(dir, 'plans.sqlite'))).toBe(true);
      expect(existsSync(dbPath)).toBe(false);
    } finally {
      await custom.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not merge a different document that only shares the title-derived plan id', async () => {
    const first = '# Release notes\n- [ ] Prepare changelog';
    const second = '# Release notes\n- [ ] Publish announcement';
    expect((await importPlan({ content: first, format: 'markdown' })).status).toBe(200);

    const preview = await importPlan({ content: second, format: 'markdown', preview: true });
    expect(preview.status).toBe(200);
    const previewed = await preview.json() as { warnings: Array<{ code: string }> };
    expect(previewed.warnings.map((warning) => warning.code)).toContain('plan_id_conflict');

    const conflict = await importPlan({ content: second, format: 'markdown' });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ code: 'plan_id_conflict' });

    const explicit = await importPlan({ content: second, format: 'markdown', planId: 'plan:release-notes' });
    expect(explicit.status).toBe(200);
    expect(await explicit.json()).toMatchObject({
      stored: true, plan: { id: 'plan:release-notes', revision: 2 },
    });
  });

  it('lists stored plans and returns per-id revision history', async () => {
    const content = '# Imported list plan\n- [ ] A task';
    expect((await importPlan({ content, format: 'markdown' })).status).toBe(200);
    expect((await importPlan({ content, format: 'markdown' })).status).toBe(200);

    const list = await app.inject({ method: 'GET', url: '/api/v1/plans', headers: { origin } });
    expect(list.statusCode).toBe(200);
    const listed = list.json() as { plans: Array<{ id: string; revision: number }> };
    expect(listed.plans.find((plan) => plan.id === 'plan:imported-list-plan')?.revision).toBe(2);

    const history = await app.inject({
      method: 'GET', url: '/api/v1/plans/plan:imported-list-plan', headers: { origin },
    });
    expect(history.statusCode).toBe(200);
    expect((history.json() as { history: Array<{ revision: number }> }).history.map((plan) => plan.revision))
      .toEqual([1, 2]);

    const missing = await app.inject({ method: 'GET', url: '/api/v1/plans/plan:missing', headers: { origin } });
    expect(missing.statusCode).toBe(404);
  });

  it('rejects oversized content, empty plans and malformed bodies', async () => {
    const oversized = await importPlan({
      content: `# Plan\n${'x'.repeat(256 * 1024)}`,
      format: 'markdown',
    });
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toMatchObject({ code: 'plan_too_large' });

    const empty = await importPlan({ content: '# Plan\n\nNo tasks here.', format: 'markdown' });
    expect(empty.status).toBe(422);
    expect(await empty.json()).toMatchObject({ code: 'empty_plan' });

    const invalid = await importPlan({ content: 42, format: 'markdown' });
    expect(invalid.status).toBe(400);
  });
});
