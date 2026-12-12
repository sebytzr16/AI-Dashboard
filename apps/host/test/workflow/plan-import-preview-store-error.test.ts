import fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { registerPlanRoutes } from '../../src/app/routes/plans.js';
import type { PlanStore } from '../../src/db/PlanStore.js';

describe('POST /api/v1/plans/import preview store failures', () => {
  it('reports a store error instead of fabricating a preview when history cannot be read', async () => {
    const store = {
      inspect: async () => { throw new Error('plans database is unavailable'); },
      latestHash: async () => null,
    } as unknown as PlanStore;
    const app = fastify();
    registerPlanRoutes(app, { store, localOnly: async () => undefined });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/plans/import',
        payload: { content: '# Release plan\n- [ ] Build it', format: 'markdown', preview: true },
      });
      expect(response.statusCode).toBe(500);
      expect(response.json()).toMatchObject({ code: 'plan_store_failed' });
    } finally {
      await app.close();
    }
  });
});
