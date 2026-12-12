import { afterEach, describe, expect, it } from 'vitest';
import { CAPABILITY_KEYS } from '@aidash/contracts';
import type {
  Adapter, AdapterBackfill, AdapterCapabilities, AdapterDetection, AdapterHealthPayload,
  ConnectionOptions, RuntimeSession,
} from '@aidash/contracts';
import { AdapterRegistry, registerBuiltInAdapters } from '../../src/adapters/registry.js';
import { PollScheduler } from '../../src/adapters/shared/pollScheduler.js';
import { adapterServesIntegration } from '../../src/observers/IntegrationEnablement.js';

class StubAdapter implements Adapter {
  readonly id = 'stub';
  readonly name = 'Stub';
  readonly supportedVersions = ['1'];
  disconnects = 0;

  async detect(): Promise<AdapterDetection> {
    return { detected: true, sourceVersion: '1', permissionRequired: false };
  }
  async connect(_options: ConnectionOptions): Promise<void> {}
  async disconnect(): Promise<void> {
    this.disconnects++;
  }
  async listSessions(): Promise<readonly RuntimeSession[]> {
    return [];
  }
  async backfill(): Promise<AdapterBackfill> {
    return { events: [], nextCursor: null, hasMore: false };
  }
  async subscribe(): Promise<() => void> {
    return () => {};
  }
  getCapabilities(): AdapterCapabilities {
    return Object.fromEntries(CAPABILITY_KEYS.map((key) => [key, false])) as AdapterCapabilities;
  }
  getHealth(): AdapterHealthPayload {
    return { status: 'disconnected', lastEventAt: null };
  }
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

describe('PollScheduler', () => {
  it('backs off from fast to idle and applies bounded exponential error cooldown', () => {
    const scheduler = new PollScheduler({
      fastDelayMs: 100, idleDelayMs: 1500, errorInitialDelayMs: 200, errorMaxDelayMs: 1000,
    });
    expect(scheduler.delayMs).toBe(1500);
    expect(scheduler.record('changed')).toBe(100);
    expect(scheduler.record('unchanged')).toBe(1500);
    expect(scheduler.record('error')).toBe(200);
    expect(scheduler.record('error')).toBe(400);
    expect(scheduler.record('error')).toBe(800);
    expect(scheduler.record('error')).toBe(1000);
    expect(scheduler.errorCount).toBe(4);
    expect(scheduler.record('changed')).toBe(100);
    expect(scheduler.errorCount).toBe(0);
  });
});

describe('AdapterRegistry', () => {
  it('rejects duplicate ids and isolates a failing factory', () => {
    const health: Array<[string, AdapterHealthPayload]> = [];
    const registry = new AdapterRegistry((adapterId, payload) => health.push([adapterId, payload]));
    registry.register('stub', () => new StubAdapter());
    expect(() => registry.register('stub', () => new StubAdapter())).toThrow();

    registry.register('broken', () => {
      throw new Error('factory failed');
    });
    expect(registry.create('broken')).toBeNull();
    expect(registry.create('missing')).toBeNull();
    expect(health).toContainEqual(['broken', { status: 'failed', lastEventAt: null, reason: 'Adapter initialization failed' }]);
    expect(registry.ids()).toEqual(['stub', 'broken']);
  });

  it('restarts a failing adapter with bounded exponential backoff until abort', async () => {
    const health: Array<[string, AdapterHealthPayload]> = [];
    const registry = new AdapterRegistry((adapterId, payload) => health.push([adapterId, payload]));
    const instance = new StubAdapter();
    registry.register('stub', () => instance);

    const controller = new AbortController();
    let opens = 0;
    let readyResolve: (() => void) | undefined;
    const ready = new Promise<void>((resolve) => {
      readyResolve = resolve;
    });

    const running = registry.supervise('stub', async () => {
      opens++;
      if (opens < 3) throw new Error('start failed');
      readyResolve?.();
      return () => {};
    }, { signal: controller.signal, initialDelayMs: 5, restartMaxDelayMs: 10 });

    await Promise.race([
      ready,
      new Promise((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('supervise did not recover')), 3000);
        cleanups.push(() => clearTimeout(timer));
      }),
    ]);

    expect(opens).toBe(3);
    expect(health.some(([, payload]) => payload.status === 'degraded')).toBe(true);
    expect(health.some(([, payload]) => payload.status === 'healthy')).toBe(true);

    controller.abort();
    await running;
    expect(instance.disconnects).toBeGreaterThanOrEqual(1);
    cleanups.push(() => controller.abort());
  });

  it('registers the built-in Claude Code and Codex factories without failing on a missing optional adapter', async () => {
    const registry = new AdapterRegistry(() => undefined);
    const results = await registerBuiltInAdapters(registry);
    expect(registry.has('claude-code')).toBe(true);
    expect(registry.has('codex')).toBe(true);
    expect(results.find((result) => result.adapterId === 'claude-code')?.registered).toBe(true);
    expect(results.find((result) => result.adapterId === 'codex')?.registered).toBe(true);
    expect(registry.create('claude-code')).not.toBeNull();
    expect(registry.create('codex')).not.toBeNull();
  });

  it('registers every catalog adapter id, so each enable request maps onto its adapter', async () => {
    const registry = new AdapterRegistry(() => undefined);
    const results = await registerBuiltInAdapters(registry);
    const expected = [
      'claude-code', 'codex', 'opencode', 'dsh', 'command-code', 'gemini', 'qwen', 'copilot', 'lmstudio', 'cline', 'roo', 'kilo',
    ];
    expect(registry.ids().slice().sort()).toEqual(expected.slice().sort());
    expect(results.every((result) => result.registered)).toBe(true);
    for (const adapterId of expected) {
      expect(registry.create(adapterId)).not.toBeNull();
      expect(adapterServesIntegration(adapterId, adapterId)).toBe(true);
    }
    // Discovery enables the catalog integration label; these adapter ids must
    // equal it so adapterServesIntegration() finds them without aliases.
    for (const integrationId of ['dsh', 'command-code', 'gemini', 'qwen', 'copilot', 'lmstudio', 'cline', 'roo', 'kilo']) {
      expect(registry.ids()).toContain(integrationId);
    }
  });
});
