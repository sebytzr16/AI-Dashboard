import fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { CAPABILITY_KEYS } from '@aidash/contracts';
import { mkdtempSync, readdirSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  Adapter, AdapterBackfill, AdapterCapabilities, AdapterDetection, AdapterEvent, AdapterHealthPayload,
  Connection, ConnectionOptions, DashboardSnapshot, RuntimeSession, WorkSession,
} from '@aidash/contracts';
import { registerIntegrationRoutes } from '../../src/app/routes/integrations.js';
import { buildApp as buildHost } from '../../src/app.js';
import { AggregateHistory } from '../../src/db/AggregateHistory.js';
import { AdapterRegistry } from '../../src/adapters/registry.js';
import { DiscoveryService } from '../../src/discovery/DiscoveryService.js';
import { EventBus } from '../../src/events/EventBus.js';
import { EventStore } from '../../src/events/EventStore.js';
import { IntegrationEnablement } from '../../src/observers/IntegrationEnablement.js';
import { IntegrationSupervisor } from '../../src/observers/IntegrationSupervisor.js';
import { WorkSessionManager } from '../../src/privacy/WorkSessionManager.js';
import { SettingsService } from '../../src/settings/SettingsService.js';
import { atomicTempPath } from '../../src/settings/storage.js';
import { Projection } from '../../src/state/Projection.js';
import { adapterEvent, statusProvenance } from '../core/helpers.js';

function snapshotWith(connections: readonly Connection[]): DashboardSnapshot {
  return {
    schemaVersion: 1,
    mode: 'live',
    asOf: new Date().toISOString(),
    throughHostSequence: 0,
    workSession: null,
    integrations: [],
    connections,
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

const opencodeConnection: Connection = {
  id: 'integration:opencode',
  integrationId: 'opencode',
  label: 'OpenCode local',
  health: { status: 'healthy', lastEventAt: '2026-11-28T09:00:00.000Z' },
};

const codexConnection: Connection = {
  id: 'integration:codex',
  integrationId: 'codex',
  label: 'Codex local',
  health: { status: 'healthy', lastEventAt: '2026-11-28T09:05:00.000Z' },
};

function buildApp(connections: readonly Connection[]) {
  const app = fastify({ logger: false });
  registerIntegrationRoutes(app, () => snapshotWith(connections), {
    detect: async () => [
      { integrationId: 'opencode', found: true, lastSeen: '2026-11-28T00:00:00.000Z' },
      { integrationId: 'codex', found: true, lastSeen: '2026-11-28T00:00:00.000Z' },
    ],
    setEnabled: (integrationId, _enabled, label): Connection => ({
      id: `integration:${integrationId}`,
      integrationId,
      label: label ?? integrationId,
      health: { status: 'healthy', lastEventAt: null },
    }),
  });
  return app;
}

describe('authoritative integration enablement', () => {
  it('drops pending events immediately even if the integration is re-enabled before flush', () => {
    const enablement = new IntegrationEnablement();
    const delivered = vi.fn();
    const keep = enablement.acceptsEvent.bind(enablement);
    const bus = new EventBus((_id, event) => keep(event), delivered);
    const event = (integrationId: string) => adapterEvent('agent.started', {
      name: integrationId, status: 'active', statusProvenance: statusProvenance(),
    }, { integrationId });

    expect(bus.enqueue(event('claude-code'))).toBe('inactive');
    expect(bus.enqueue(event('demo-claude-code'))).toBe('inactive');
    enablement.record('claude', true, null);
    enablement.record('codex', true, null);
    expect(bus.enqueue(event('claude-code'))).toBe('queued');
    expect(bus.enqueue(event('codex'))).toBe('queued');
    enablement.record('claude', false, null);
    bus.discardPending(keep);
    expect(bus.enqueue(event('claude-code'))).toBe('inactive');
    enablement.record('claude', true, null);
    bus.flush();
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(delivered).toHaveBeenCalledWith(expect.objectContaining({
      source: expect.objectContaining({ integrationId: 'codex' }),
    }));
  });

  it('lists and disables an automatically supervised tool when discovery is unavailable', async () => {
    const app = fastify({ logger: false });
    const enablement = new IntegrationEnablement();
    const detect = vi.fn(async () => { throw new Error('Discovery failed'); });
    registerIntegrationRoutes(app, () => snapshotWith([]), {
      detect, enablement,
      automaticConnection: (id) => id === 'opencode' ? opencodeConnection : null,
    });
    try {
      const before = await app.inject({ method: 'GET', url: '/api/v1/integrations' });
      expect(before.json()).toMatchObject({
        integrations: expect.arrayContaining([expect.objectContaining({ id: 'opencode', name: 'OpenCode' })]),
        connections: [opencodeConnection],
        discovery: 'degraded',
      });
      detect.mockClear();
      const disable = (integrationId: string) => app.inject({
        method: 'POST', url: '/api/v1/integrations/connect',
        payload: { integrationId, enabled: false, approved: true },
      });
      expect((await disable('opencode')).statusCode).toBe(200);
      expect((await disable('unknown')).statusCode).toBe(404);
      expect(detect).not.toHaveBeenCalled();
      expect(enablement.isDisabled('opencode')).toBe(true);
      const after = await app.inject({ method: 'GET', url: '/api/v1/integrations' });
      expect(after.json()).toMatchObject({ connections: [], health: { opencode: { status: 'disconnected' } } });
    } finally {
      await app.close();
    }
  });

  it('filters disabled demo tools from retained events and from a new WorkSession', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aidash-demo-toggle-'));
    const app = await buildHost({ mode: 'demo', demoScenario: 'founder', dataDir });
    try {
      const snapshot = async () => (await app.inject('/api/v1/snapshot')).json<DashboardSnapshot>();
      const first = await snapshot();
      expect(first.recentEvents.some((event) => event.source.integrationId === 'demo-claude-code')).toBe(true);
      const response = await app.inject({
        method: 'POST', url: '/api/v1/integrations/connect',
        payload: { integrationId: 'claude', enabled: false, approved: true },
      });
      expect(response.statusCode).toBe(200);
      const hidden = await snapshot();
      const claudeAgentId = first.agents.find((agent) => agent.name === 'Claude Code orchestrator')?.id;
      expect(claudeAgentId).toBeDefined();
      expect(hidden.agents.some((agent) => agent.id === claudeAgentId)).toBe(false);
      expect(hidden.samples.some((sample) => sample.agentId === claudeAgentId)).toBe(false);
      expect(hidden.rollups.some((rollup) => rollup.scope.kind === 'agent' && rollup.scope.id === claudeAgentId)).toBe(false);
      expect((await snapshot()).recentEvents.every((event) => event.source.integrationId !== 'demo-claude-code')).toBe(true);
      const replay = (await app.inject('/api/v1/events')).json<{ events: DashboardSnapshot['recentEvents'] }>();
      expect(replay.events.some((event) => event.source.integrationId === 'demo-opencode')).toBe(true);
      expect(replay.events.every((event) => event.source.integrationId !== 'demo-claude-code')).toBe(true);

      const ended = await app.inject({
        method: 'POST', url: '/api/v1/work-sessions/end',
        payload: { workSessionId: first.workSession?.id, confirm: 'DELETE' },
      });
      expect(ended.statusCode).toBe(200);
      const restarted = await app.inject({ method: 'POST', url: '/api/v1/work-sessions/start', payload: {} });
      expect(restarted.statusCode).toBe(201);
      const second = await snapshot();
      expect(second.workSession?.id).not.toBe(first.workSession?.id);
      expect(second.recentEvents.some((event) => event.source.integrationId === 'demo-opencode')).toBe(true);
      expect(second.recentEvents.every((event) => event.source.integrationId !== 'demo-claude-code')).toBe(true);
      expect(second.agents.some((agent) => agent.name === 'Claude Code orchestrator')).toBe(false);
    } finally {
      await app.close();
      for (const file of ['devices.json', 'settings.json', 'integrations.json']) rmSync(join(dataDir, file), { force: true });
      rmdirSync(dataDir);
    }
  });

  it('does not report automatic connections before the user enables a tool', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aidash-fresh-install-'));
    const app = await buildHost({ mode: 'demo', demoScenario: 'solo', dataDir });
    try {
      const listed = (await app.inject('/api/v1/integrations')).json<{
        connections: Connection[];
        detected: { integrationId: string }[];
      }>();
      // Auto-supervised adapters must not count as user-enabled integrations, or
      // the first-run setup wizard never opens on a fresh install.
      expect(listed.connections).toEqual([]);
      expect(listed.detected.length).toBeGreaterThan(0);
    } finally {
      await app.close();
      for (const file of ['devices.json', 'settings.json', 'integrations.json']) rmSync(join(dataDir, file), { force: true });
      rmdirSync(dataDir);
    }
  });

  it('hides a disabled snapshot connection so the switch does not flip back after refresh', async () => {
    const app = buildApp([opencodeConnection]);
    const disabled = await app.inject({
      method: 'POST',
      url: '/api/v1/integrations/connect',
      payload: { integrationId: 'opencode', approved: true, enabled: false },
    });
    expect(disabled.statusCode).toBe(200);
    expect(disabled.json().connection).toMatchObject({
      id: 'integration:opencode',
      integrationId: 'opencode',
      label: 'OpenCode local',
      health: { status: 'disconnected' },
    });

    const listed = await app.inject({ method: 'GET', url: '/api/v1/integrations' });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().connections).toHaveLength(0);
    expect(listed.json().health.opencode).toMatchObject({
      status: 'disconnected',
      reason: 'Integration disabled locally',
    });
    await app.close();
  });

  it('hides a demo mock connection until its tool is enabled', async () => {
    const app = fastify({ logger: false });
    const enablement = new IntegrationEnablement('demo');
    const mockConnection: Connection = {
      id: 'mock:demo:claude',
      integrationId: 'claude',
      label: 'Claude Code (demo)',
      health: { status: 'healthy', lastEventAt: '2026-11-28T09:00:00.000Z' },
    };
    registerIntegrationRoutes(app, () => snapshotWith([mockConnection]), {
      enablement,
      detect: async () => [{ integrationId: 'claude', found: true, lastSeen: null }],
      setEnabled: (integrationId, _enabled, label): Connection => ({
        id: 'mock:demo:claude',
        integrationId,
        label: label ?? 'Claude Code (demo)',
        health: { status: 'healthy', lastEventAt: null },
      }),
    });
    try {
      const before = await app.inject({ method: 'GET', url: '/api/v1/integrations' });
      expect(before.json().connections).toEqual([]);

      const enabled = await app.inject({
        method: 'POST',
        url: '/api/v1/integrations/connect',
        payload: { integrationId: 'claude', approved: true, enabled: true },
      });
      expect(enabled.statusCode).toBe(200);

      const after = await app.inject({ method: 'GET', url: '/api/v1/integrations' });
      expect(after.json().connections).toEqual([
        expect.objectContaining({ id: 'mock:demo:claude', integrationId: 'claude' }),
      ]);
    } finally {
      await app.close();
    }
  });

  it('keeps other snapshot connections and can re-enable the disabled integration', async () => {
    const app = buildApp([opencodeConnection, codexConnection]);
    await app.inject({
      method: 'POST',
      url: '/api/v1/integrations/connect',
      payload: { integrationId: 'opencode', approved: true, enabled: false },
    });

    const afterDisable = await app.inject({ method: 'GET', url: '/api/v1/integrations' });
    expect(afterDisable.json().connections).toHaveLength(1);
    expect(afterDisable.json().connections[0].integrationId).toBe('codex');
    expect(afterDisable.json().health.codex.status).toBe('healthy');

    const reEnabled = await app.inject({
      method: 'POST',
      url: '/api/v1/integrations/connect',
      payload: { integrationId: 'opencode', approved: true, enabled: true },
    });
    expect(reEnabled.statusCode).toBe(200);
    expect(reEnabled.json().connection).toMatchObject({ integrationId: 'opencode', health: { status: 'healthy' } });

    const afterEnable = await app.inject({ method: 'GET', url: '/api/v1/integrations' });
    const ids = (afterEnable.json().connections as Connection[]).map((connection) => connection.integrationId).sort();
    expect(ids).toEqual(['codex', 'opencode']);
    await app.close();
  });

  it('does not call the adapter for a disable request', async () => {
    const app = fastify({ logger: false });
    const setEnabled = vi.fn((integrationId: string, _enabled: boolean, label?: string): Connection => ({
      id: `integration:${integrationId}`,
      integrationId,
      label: label ?? integrationId,
      health: { status: 'healthy', lastEventAt: null },
    }));
    registerIntegrationRoutes(app, () => snapshotWith([opencodeConnection]), {
      detect: async () => [{ integrationId: 'opencode', found: true, lastSeen: null }],
      setEnabled,
    });

    await app.inject({
      method: 'POST',
      url: '/api/v1/integrations/connect',
      payload: { integrationId: 'opencode', approved: true, enabled: false },
    });
    expect(setEnabled).not.toHaveBeenCalled();
    await app.close();
  });

  it('records disable and re-enable in the shared enablement so the host can stop collection', async () => {
    const enablement = new IntegrationEnablement();
    const changes: Array<[string, boolean]> = [];
    enablement.onChange((integrationId, enabled) => changes.push([integrationId, enabled]));
    const app = fastify({ logger: false });
    registerIntegrationRoutes(app, () => snapshotWith([opencodeConnection]), {
      detect: async () => [{ integrationId: 'opencode', found: true, lastSeen: null }],
      setEnabled: (integrationId, _enabled, label): Connection => ({
        id: `integration:${integrationId}`,
        integrationId,
        label: label ?? integrationId,
        health: { status: 'healthy', lastEventAt: null },
      }),
      enablement,
    });

    await app.inject({
      method: 'POST', url: '/api/v1/integrations/connect',
      payload: { integrationId: 'opencode', approved: true, enabled: false },
    });
    expect(enablement.isDisabled('opencode')).toBe(true);
    expect(enablement.isDisabledForAdapter('opencode')).toBe(true);

    await app.inject({
      method: 'POST', url: '/api/v1/integrations/connect',
      payload: { integrationId: 'opencode', approved: true, enabled: true },
    });
    expect(enablement.isDisabled('opencode')).toBe(false);
    expect(changes).toEqual([['opencode', false], ['opencode', true]]);
    await app.close();
  });

  it('resolves adapter and event ids through the explicit catalog labels only', async () => {
    const enablement = new IntegrationEnablement();
    await enablement.record('claude', true, null);
    await enablement.record('copilot', true, null);
    // The passive Claude adapter registers as claude-code and serves the claude label.
    expect(enablement.isEnabledForAdapter('claude-code')).toBe(true);
    expect(enablement.acceptsIntegration('claude-code')).toBe(true);
    // Look-alike catalog ids are separate tools, never prefix matches of an enabled one.
    expect(enablement.acceptsIntegration('claude-desktop')).toBe(false);
    expect(enablement.acceptsIntegration('copilot-chat')).toBe(false);
    expect(enablement.acceptsIntegration('claude')).toBe(true);
    await enablement.record('claude', false, null);
    expect(enablement.isDisabledForAdapter('claude-code')).toBe(true);
    expect(enablement.acceptsIntegration('claude-code')).toBe(false);
    expect(enablement.isEnabledForAdapter('codex')).toBe(false);
  });
});

describe('persisted integration enablement bounds', () => {
  function load(value: string): { dir: string; file: string; enablement: IntegrationEnablement } {
    const dir = mkdtempSync(join(tmpdir(), 'aidash-enablement-file-'));
    const file = join(dir, 'integrations.json');
    writeFileSync(file, value);
    return { dir, file, enablement: new IntegrationEnablement('live', file) };
  }

  function cleanup(dir: string, file: string): void {
    rmSync(file, { force: true });
    rmdirSync(dir);
  }

  it.each([
    ['an entry with unexpected keys', JSON.stringify({ claude: { enabled: true, extra: 'x' } })],
    ['an entry that is not an object', JSON.stringify({ claude: true })],
    ['an array document', JSON.stringify([{ id: 'claude', enabled: true }])],
  ])('starts with every integration disabled for %s', (_case, value) => {
    const { dir, file, enablement } = load(value);
    try {
      expect(enablement.entries()).toEqual([]);
      expect(enablement.acceptsIntegration('claude')).toBe(false);
      expect(enablement.isEnabledForAdapter('claude-code')).toBe(false);
    } finally {
      cleanup(dir, file);
    }
  });

  it('starts with every integration disabled when the file has more than 128 entries', () => {
    const document: Record<string, unknown> = { claude: { enabled: true } };
    for (let index = 0; index < 128; index += 1) document[`unknown-${index}`] = { enabled: true };
    const { dir, file, enablement } = load(JSON.stringify(document));
    try {
      expect(enablement.entries()).toEqual([]);
      expect(enablement.acceptsIntegration('claude')).toBe(false);
    } finally {
      cleanup(dir, file);
    }
  });

  it('starts with every integration disabled when the file is larger than 64 KiB', () => {
    const { dir, file, enablement } = load(`{"claude":{"enabled":true}}${' '.repeat(65 * 1024)}`);
    try {
      expect(enablement.entries()).toEqual([]);
      expect(enablement.acceptsIntegration('claude')).toBe(false);
    } finally {
      cleanup(dir, file);
    }
  });

  it('ignores persisted ids that are not known integrations', () => {
    const { dir, file, enablement } = load(JSON.stringify({
      claude: { enabled: true },
      'not-a-tool': { enabled: true },
    }));
    try {
      expect(enablement.get('not-a-tool')).toBeNull();
      expect(enablement.get('claude')?.enabled).toBe(true);
      expect(enablement.isEnabledForAdapter('claude-code')).toBe(true);
    } finally {
      cleanup(dir, file);
    }
  });

  it('commits the choice and writes it when a listener throws', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aidash-enablement-listener-'));
    const file = join(dir, 'integrations.json');
    const enablement = new IntegrationEnablement('live', file);
    const recorded = vi.fn();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    enablement.onChange(() => { throw new Error('listener failed'); });
    enablement.onChange(recorded);
    try {
      await expect(enablement.record('claude', true, null)).resolves.toBeUndefined();
      expect(enablement.isEnabledForAdapter('claude-code')).toBe(true);
      expect(recorded).toHaveBeenCalledWith('claude', true);
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ claude: { enabled: true } });
      expect(errors).toHaveBeenCalled();
    } finally {
      errors.mockRestore();
      cleanup(dir, file);
    }
  });

  it('recovers a completed write from a leftover temp file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aidash-enablement-recover-'));
    const file = join(dir, 'integrations.json');
    writeFileSync(atomicTempPath(file), JSON.stringify({ claude: { enabled: true } }));
    try {
      const enablement = new IntegrationEnablement('live', file);
      expect(enablement.get('claude')?.enabled).toBe(true);
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ claude: { enabled: true } });
      expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    } finally {
      cleanup(dir, file);
    }
  });
});

describe('restarting an enabled tool', () => {
  it('notifies listeners and reports current health when the adapter is not running', async () => {
    const enablement = new IntegrationEnablement();
    const notified: Array<[string, boolean]> = [];
    enablement.onChange((integrationId, enabled) => notified.push([integrationId, enabled]));
    await enablement.record('opencode', true, opencodeConnection);
    notified.length = 0;
    const setEnabled = vi.fn();
    const app = fastify({ logger: false });
    registerIntegrationRoutes(app, () => snapshotWith([opencodeConnection]), {
      detect: async () => [{ integrationId: 'opencode', found: true, lastSeen: null }],
      enablement,
      setEnabled,
    });
    try {
      const response = await app.inject({
        method: 'POST', url: '/api/v1/integrations/connect',
        payload: { integrationId: 'opencode', approved: true, enabled: true },
      });
      expect(response.statusCode).toBe(200);
      expect(notified).toEqual([['opencode', true]]);
      expect(setEnabled).not.toHaveBeenCalled();
      expect(response.json().connection).toMatchObject({
        integrationId: 'opencode',
        label: 'OpenCode local',
        health: { status: 'healthy' },
      });
    } finally {
      await app.close();
    }
  });
});

class FakeAdapter implements Adapter {
  readonly name = 'Fake adapter';
  readonly supportedVersions = ['1'];
  listener: ((event: AdapterEvent) => void) | null = null;
  subscribes = 0;
  disconnects = 0;
  connection: ConnectionOptions | null = null;
  requestReconciliation = vi.fn<NonNullable<Adapter['requestReconciliation']>>();

  constructor(readonly id: string) {}

  async detect(): Promise<AdapterDetection> {
    return { detected: true, sourceVersion: '1', permissionRequired: false };
  }
  async connect(options: ConnectionOptions): Promise<void> {
    this.connection = options;
  }
  async disconnect(): Promise<void> {
    this.disconnects++;
  }
  async listSessions(): Promise<readonly RuntimeSession[]> {
    return [];
  }
  async backfill(): Promise<AdapterBackfill> {
    return { events: [], nextCursor: null, hasMore: false };
  }
  async subscribe(onEvent: (event: AdapterEvent) => void): Promise<() => void> {
    this.listener = onEvent;
    this.subscribes++;
    return () => {
      if (this.listener === onEvent) this.listener = null;
    };
  }
  getCapabilities(): AdapterCapabilities {
    return Object.fromEntries(CAPABILITY_KEYS.map((key) => [key, false])) as AdapterCapabilities;
  }
  getHealth(): AdapterHealthPayload {
    return { status: 'healthy', lastEventAt: null };
  }
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('condition was not met');
}

/** Let any macro-task adapter startup scheduled by startSession settle before asserting. */
async function drainStartup(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

async function withLiveHost(
  test: (fixture: {
    dataDir: string;
    connected: FakeAdapter[];
    start: (aggregateHistory?: boolean) => Promise<Awaited<ReturnType<typeof buildHost>>>;
  }) => Promise<void>,
): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), 'aidash-live-opt-in-'));
  const connected: FakeAdapter[] = [];
  const hosts: Awaited<ReturnType<typeof buildHost>>[] = [];
  const factories = vi.spyOn(AdapterRegistry.prototype, 'create').mockImplementation((id) => {
    const adapter = new FakeAdapter(id);
    const connect = adapter.connect.bind(adapter);
    vi.spyOn(adapter, 'connect').mockImplementation(async (options) => {
      connected.push(adapter);
      await connect(options);
    });
    return adapter;
  });
  const detection = vi.spyOn(DiscoveryService.prototype, 'detectDetailed').mockResolvedValue(
    ['claude', 'claude-code', 'qwen'].map((integrationId) => ({
      integrationId, found: true, lastSeen: null, kind: 'directory' as const, observedVersion: null,
    })),
  );
  const start = async (aggregateHistory = false) => {
    const host = await buildHost({ mode: 'live', dataDir, aggregateHistory, dbPath: join(dataDir, 'aggregates.sqlite') });
    hosts.push(host);
    return host;
  };
  try {
    await test({ dataDir, connected, start });
  } finally {
    for (const host of hosts) await host.close();
    factories.mockRestore();
    detection.mockRestore();
    for (const file of ['devices.json', 'settings.json', 'integrations.json', 'aggregates.sqlite', 'aggregates.sqlite-wal', 'aggregates.sqlite-shm']) {
      rmSync(join(dataDir, file), { force: true });
    }
    rmdirSync(dataDir);
  }
}

function toggle(host: Awaited<ReturnType<typeof buildHost>>, integrationId: string, enabled: boolean, label?: string) {
  return host.inject({
    method: 'POST', url: '/api/v1/integrations/connect',
    payload: { integrationId, enabled, approved: true, label },
  });
}

describe('live host integration opt-in', () => {
  it('reports one source gap and requests a passive reconciliation from the last committed cursor', () =>
    withLiveHost(async ({ dataDir, connected, start }) => {
      writeFileSync(join(dataDir, 'integrations.json'), JSON.stringify({ claude: { enabled: true } }));
      const host = await start();
      await waitFor(() => connected[0]?.listener != null);
      const adapter = connected[0]!;
      const { connectionId, workSessionId } = adapter.connection!;
      for (let index = 0; index < 400; index++) {
        const event = adapterEvent('agent.status', { status: 'active', statusProvenance: statusProvenance() }, {
          integrationId: 'claude-code', connectionId, workSessionId, agentId: 'burst-agent',
        });
        adapter.listener!({ ...event, sourceCursor: `row:${index}` });
      }

      await waitFor(() => adapter.requestReconciliation.mock.calls.length > 0);
      expect(adapter.requestReconciliation).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ integrationId: 'claude-code', connectionId }), 'row:383',
      );
      const diagnostics = await host.inject('/api/v1/diagnostics');
      expect(diagnostics.json()).toMatchObject({ ingestion: { accepted: 385, gap: 1, retried: 256, overloaded: 272 } });
      const timeline = await host.inject('/api/v1/events?limit=256');
      expect(timeline.json().events.at(-1)).toMatchObject({ type: 'ingestion.gap', payload: { reason: 'retry_capacity' } });
    }));

  it('boots approved adapters with saved capture and purges captured text when it is turned off', () =>
    withLiveHost(async ({ dataDir, connected, start }) => {
      writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ captureContent: true }));
      writeFileSync(join(dataDir, 'integrations.json'), JSON.stringify({ claude: { enabled: true } }));
      const host = await start();
      const snapshot = async () => (await host.inject('/api/v1/snapshot')).json<DashboardSnapshot>();
      await waitFor(() => connected[0]?.listener != null);
      const before = (await snapshot()).workSession!;
      const oldAdapter = connected[0]!;
      expect(before.captureContent).toBe(true);
      expect(oldAdapter.connection).toMatchObject({ workSessionId: before.id, captureContent: true });
      const lateListener = oldAdapter.listener!;
      const scope = {
        integrationId: 'claude-code', workSessionId: before.id,
        connectionId: oldAdapter.connection!.connectionId, agentId: 'local-agent', taskId: 'local-task',
      };
      lateListener(adapterEvent('agent.started', {
        name: 'Captured agent title', status: 'active', statusProvenance: statusProvenance(),
      }, scope));
      lateListener(adapterEvent('task.started', {
        title: 'Captured task title', stage: 'Captured stage', milestones: [{ label: 'Captured milestone' }],
      }, scope));
      expect(await snapshot()).toMatchObject({
        agents: [{ name: 'Captured agent title' }],
        tasks: [{ title: 'Captured task title', milestones: [{ label: 'Captured milestone' }] }],
      });

      const setCapture = (captureContent: boolean) =>
        host.inject({ method: 'PATCH', url: '/api/v1/settings', payload: { captureContent } });
      const updated = await setCapture(false);
      expect(updated.statusCode).toBe(200);
      expect(updated.json()).toMatchObject({ captureContent: false });
      expect(oldAdapter.connection?.signal.aborted).toBe(true);
      const after = await snapshot();
      expect(after.workSession).toMatchObject({ status: 'active', captureContent: false });
      expect(after.workSession?.id).not.toBe(before.id);
      expect(connected.at(-1)?.connection).toMatchObject({ workSessionId: after.workSession?.id, captureContent: false });
      expect(JSON.stringify(after)).not.toContain('Captured ');
      await waitFor(() => connected[1]?.listener != null);
      connected[1]!.listener!(adapterEvent('task.started', { title: 'Captured late event' }, scope));
      const diagnostics = await host.inject('/api/v1/diagnostics');
      expect(diagnostics.json()).toMatchObject({ ingestion: { lateDiscarded: 1, overloaded: 0, lastOverloadAt: null } });
      expect(JSON.stringify(await snapshot())).not.toContain('Captured ');
      expect((await host.inject(`/api/v1/events?workSessionId=${before.id}`)).json()).toMatchObject({
        kind: 'gap', reason: 'session_changed',
      });

      expect((await setCapture(true)).statusCode).toBe(200);
      const enabled = await snapshot();
      expect(enabled.workSession).toMatchObject({ captureContent: true });
      expect(connected.at(-1)?.connection).toMatchObject({ workSessionId: enabled.workSession?.id, captureContent: true });
      expect(JSON.stringify(enabled)).not.toContain('Captured ');
    }));

  it('uses the saved capture default for manual starts and honors an explicit override', () =>
    withLiveHost(async ({ dataDir, start }) => {
      writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ captureContent: true }));
      const host = await start();
      const current = async () => (await host.inject('/api/v1/work-sessions/current')).json<{ workSession: WorkSession }>().workSession;
      const end = async () => host.inject({
        method: 'POST', url: '/api/v1/work-sessions/end', payload: { workSessionId: (await current()).id, confirm: 'DELETE' },
      });
      const startSession = (payload: { captureContent?: boolean }) =>
        host.inject({ method: 'POST', url: '/api/v1/work-sessions/start', payload });
      expect((await end()).statusCode).toBe(200);
      const overridden = await startSession({ captureContent: false });
      expect(overridden.statusCode).toBe(201);
      expect(overridden.json()).toMatchObject({ workSession: { captureContent: false } });
      expect((await host.inject({ method: 'PATCH', url: '/api/v1/settings', payload: { privacyMode: true } })).statusCode).toBe(200);
      expect(await current()).toMatchObject({ captureContent: false });
      expect((await end()).statusCode).toBe(200);
      const inherited = await startSession({});
      expect(inherited.statusCode).toBe(201);
      expect(inherited.json()).toMatchObject({ workSession: { captureContent: true } });
    }));

  it.each([true, false])('serializes a second capture PATCH during rotation with an explicit end requested (%s)', (userEnds) =>
    withLiveHost(async ({ start }) => {
      let releaseCleanup = (): void => undefined;
      const cleanup = new Promise<void>((resolve) => { releaseCleanup = resolve; });
      const purge = vi.spyOn(AggregateHistory.prototype, 'purge').mockReturnValueOnce(cleanup).mockResolvedValue(undefined);
      const endCalls = vi.spyOn(WorkSessionManager.prototype, 'end');
      const updates = vi.spyOn(SettingsService.prototype, 'update');
      try {
        const host = await start(true);
        const current = async () => (await host.inject('/api/v1/work-sessions/current')).json<{ workSession: WorkSession | null }>().workSession;
        const original = (await current())!;
        const patch = (captureContent: boolean) => host.inject({
          method: 'PATCH', url: '/api/v1/settings', payload: { captureContent },
        });
        const first = patch(true).then((response) => response);
        await waitFor(() => purge.mock.calls.length === 1);
        expect(await current()).toMatchObject({ id: original.id, status: 'closing' });
        const blocked = await host.inject({ method: 'POST', url: '/api/v1/work-sessions/start', payload: {} });
        expect(blocked.statusCode).toBe(409);
        expect(blocked.json()).toMatchObject({ code: 'session_closing' });
        const second = patch(false).then((response) => response);
        await waitFor(() => updates.mock.calls.length === 2);
        const end = userEnds ? host.inject({
          method: 'POST', url: '/api/v1/work-sessions/end', payload: { workSessionId: original.id, confirm: 'DELETE' },
        }).then((response) => response) : null;
        if (end) await waitFor(() => endCalls.mock.calls.length === 2);
        expect(purge).toHaveBeenCalledTimes(1);
        releaseCleanup();
        expect((await first).statusCode).toBe(200);
        expect((await second).statusCode).toBe(200);
        if (end) {
          expect((await end).statusCode).toBe(200);
          expect(await current()).toBeNull();
          expect(purge).toHaveBeenCalledTimes(1);
        } else {
          expect(await current()).toMatchObject({ status: 'active', captureContent: false });
          expect(purge).toHaveBeenCalledTimes(2);
        }
      } finally {
        releaseCleanup();
        purge.mockRestore();
        endCalls.mockRestore();
        updates.mockRestore();
      }
    }));

  it('fails a capture PATCH and restores usable collection after a purge failure', () =>
    withLiveHost(async ({ dataDir, connected, start }) => {
      writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ captureContent: true }));
      writeFileSync(join(dataDir, 'integrations.json'), JSON.stringify({ claude: { enabled: true } }));
      const purge = vi.spyOn(AggregateHistory.prototype, 'purge')
        .mockRejectedValueOnce(new Error('injected aggregate purge failure')).mockResolvedValue(undefined);
      try {
        const host = await start(true);
        const original = connected[0]!.connection!;
        const toggleOff = () => host.inject({ method: 'PATCH', url: '/api/v1/settings', payload: { captureContent: false } });
        const rejected = await toggleOff();
        expect(rejected.statusCode).toBe(500);
        expect(rejected.json()).toMatchObject({ code: 'capture_change_failed', message: expect.stringContaining('cleanup failed') });
        expect((await host.inject('/api/v1/settings')).json()).toMatchObject({ captureContent: true });
        expect(JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8'))).toMatchObject({ captureContent: true });
        expect(original.signal.aborted).toBe(true);
        const restored = (await host.inject('/api/v1/snapshot')).json<DashboardSnapshot>();
        expect(restored.workSession).toMatchObject({ status: 'active', captureContent: true });
        expect(restored.workSession?.id).not.toBe(original.workSessionId);
        expect(connected.at(-1)?.connection).toMatchObject({ workSessionId: restored.workSession?.id, captureContent: true });
        expect((await toggleOff()).statusCode).toBe(200);
        expect(connected.at(-1)?.connection?.captureContent).toBe(false);
      } finally {
        purge.mockRestore();
      }
    }));

  it.each([true, false])('applies saved anonymous retention to a manual start with aggregate history enabled (%s)', (enabled) =>
    withLiveHost(async ({ dataDir, start }) => {
      writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ retainAnonymousAggregates: true }));
      const host = await start(enabled);
      const current = (await host.inject('/api/v1/snapshot')).json<DashboardSnapshot>().workSession!;
      expect((await host.inject({
        method: 'POST', url: '/api/v1/work-sessions/end', payload: { workSessionId: current.id, confirm: 'DELETE' },
      })).statusCode).toBe(200);
      const result = await host.inject({ method: 'POST', url: '/api/v1/work-sessions/start', payload: {} });
      expect(result.statusCode).toBe(enabled ? 201 : 501);
      if (enabled) expect(result.json()).toMatchObject({ workSession: { retainAnonymousAggregates: true } });
    }));

  it('starts no adapter until approval and drops telemetry from other integrations', () => withLiveHost(async ({ connected, start }) => {
    const host = await start();
    const snapshot = async () => (await host.inject('/api/v1/snapshot')).json<DashboardSnapshot>();
    expect(connected).toEqual([]);
    expect((await host.inject('/api/v1/integrations')).json().connections).toEqual([]);
    expect(connected).toEqual([]);
    expect((await toggle(host, 'claude', true)).statusCode).toBe(200);
    expect(connected.map(({ id }) => id)).toEqual(['claude-code']);
    const adapter = connected[0]!;
    expect(adapter.listener).not.toBeNull();
    const options = { connectionId: adapter.connection!.connectionId, workSessionId: adapter.connection!.workSessionId };
    adapter.listener?.(adapterEvent('agent.started', {
      name: 'Unapproved Qwen', status: 'active', statusProvenance: statusProvenance(),
    }, { ...options, integrationId: 'qwen', agentId: 'qwen-agent' }));
    adapter.listener?.(adapterEvent('metric.context', { usedTokens: 100, maxTokens: 100 }, {
      ...options, integrationId: 'qwen', agentId: 'qwen-agent',
    }));
    adapter.listener?.(adapterEvent('adapter.health', { status: 'degraded', lastEventAt: null, reason: 'Qwen warning' }, {
      ...options, integrationId: 'qwen',
    }));
    adapter.listener?.(adapterEvent('adapter.health', { status: 'degraded', lastEventAt: null, reason: 'Claude warning' }, {
      ...options, integrationId: 'claude-code',
    }));
    const before = await snapshot();
    expect(before.recentEvents.map((event) => event.source.integrationId)).toEqual(['claude-code']);
    expect(before.agents).toEqual([]);
    expect(before.samples).toEqual([]);
    expect(before.alerts).toMatchObject([{ ruleId: 'adapter_health', state: 'active', summary: 'Claude warning' }]);

    expect((await toggle(host, 'claude', false)).statusCode).toBe(200);
    await waitFor(() => adapter.disconnects === 1);
    expect((await snapshot()).alerts).toMatchObject([{ ruleId: 'adapter_health', state: 'resolved' }]);
  }));

  it('rejects connect requests without approval and starts no adapter', () => withLiveHost(async ({ connected, start }) => {
    const host = await start();
    expect(connected).toEqual([]);
    const unapproved = await host.inject({
      method: 'POST', url: '/api/v1/integrations/connect',
      payload: { integrationId: 'claude', enabled: true, approved: false },
    });
    expect(unapproved.statusCode).toBe(400);
    const omitted = await host.inject({
      method: 'POST', url: '/api/v1/integrations/connect',
      payload: { integrationId: 'claude', enabled: true },
    });
    expect(omitted.statusCode).toBe(400);
    expect(connected).toEqual([]);
    expect((await host.inject('/api/v1/integrations')).json().connections).toEqual([]);
  }));

  it('accepts only the catalog label of an adapter and drops a look-alike integration id', () => withLiveHost(async ({ connected, start }) => {
    const host = await start();
    expect((await toggle(host, 'claude', true)).statusCode).toBe(200);
    expect(connected.map(({ id }) => id)).toEqual(['claude-code']);
    const adapter = connected[0]!;
    const options = { connectionId: adapter.connection!.connectionId, workSessionId: adapter.connection!.workSessionId };
    adapter.listener?.(adapterEvent('adapter.health', { status: 'degraded', lastEventAt: null }, {
      ...options, integrationId: 'claude-desktop',
    }));
    expect((await host.inject('/api/v1/snapshot')).json().recentEvents).toEqual([]);
    adapter.listener?.(adapterEvent('adapter.health', { status: 'degraded', lastEventAt: null }, {
      ...options, integrationId: 'claude-code',
    }));
    const snapshot = (await host.inject('/api/v1/snapshot')).json<DashboardSnapshot>();
    expect(snapshot.recentEvents.map((event) => event.source.integrationId)).toEqual(['claude-code']);
    expect((await toggle(host, 'claude', false)).statusCode).toBe(200);
    await waitFor(() => adapter.disconnects === 1);
  }));

  it('restores enabled and disabled choices and their labels from disk', () => withLiveHost(async ({ dataDir, connected, start }) => {
    const host = await start();
    expect((await toggle(host, 'claude', true, 'Local Claude')).statusCode).toBe(200);
    expect((await toggle(host, 'qwen', false, 'Local Qwen')).statusCode).toBe(200);
    expect(JSON.parse(readFileSync(join(dataDir, 'integrations.json'), 'utf8'))).toEqual({
      claude: { enabled: true, label: 'Local Claude' },
      qwen: { enabled: false, label: 'Local Qwen' },
    });
    await host.close();

    const restarted = await start();
    expect(connected.map(({ id }) => id)).toEqual(['claude-code', 'claude-code']);
    expect((await restarted.inject('/api/v1/integrations')).json()).toMatchObject({
      connections: [{ integrationId: 'claude', label: 'Local Claude' }],
      health: { qwen: { status: 'disconnected', reason: 'Integration disabled locally' } },
    });
  }));

  it.each(['{ broken JSON', '{"claude":{"enabled":true},"qwen":{"enabled":"true"}}'])(
    'starts with no enabled integrations when the file is corrupt (%s)',
    (value) => withLiveHost(async ({ dataDir, connected, start }) => {
      writeFileSync(join(dataDir, 'integrations.json'), value);
      const host = await start();
      expect(connected).toEqual([]);
      expect((await host.inject('/api/v1/integrations')).json().connections).toEqual([]);
    }),
  );
});

describe('integration supervision', () => {
  it('starts a first-time opt-in adapter at enable time during an active WorkSession', async () => {
    const startedAt = '2026-11-28T09:00:00.000Z';
    const enabledAt = '2026-11-28T10:00:00.000Z';
    const dataDir = mkdtempSync(join(tmpdir(), 'aidash-first-enable-'));
    const adapter = new FakeAdapter('gemini');
    const register = AdapterRegistry.prototype.register;
    const registration = vi.spyOn(AdapterRegistry.prototype, 'register').mockImplementation(function (this: AdapterRegistry, id) {
      if (id === adapter.id) register.call(this, id, () => adapter);
    });
    const discovery = vi.spyOn(DiscoveryService.prototype, 'detectDetailed').mockResolvedValue([
      { integrationId: 'gemini', found: true, lastSeen: null, kind: 'directory', observedVersion: null },
    ]);
    let app: Awaited<ReturnType<typeof buildHost>> | undefined;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(startedAt));
      app = await buildHost({ mode: 'live', dataDir });
      const current = (await app.inject('/api/v1/work-sessions/current')).json<{ workSession: WorkSession }>();
      expect(current.workSession).toMatchObject({ status: 'active', startedAt });
      expect(adapter.connection).toBeNull();

      vi.setSystemTime(new Date(enabledAt));
      const response = await app.inject({
        method: 'POST', url: '/api/v1/integrations/connect',
        payload: { integrationId: 'gemini', approved: true, enabled: true },
      });
      expect(response.statusCode).toBe(200);
      await waitFor(() => adapter.connection !== null);
      expect(adapter.connection).toMatchObject({
        workSessionId: current.workSession.id,
        boundary: { startedAt: enabledAt, sourceCursor: null },
      });
    } finally {
      vi.useRealTimers();
      registration.mockRestore();
      discovery.mockRestore();
      await app?.close();
      for (const file of ['devices.json', 'settings.json', 'integrations.json']) rmSync(join(dataDir, file), { force: true });
      rmdirSync(dataDir);
    }
  });

  it('keeps the enable-time OpenCode boundary across a failed connection and retry', async () => {
    const enablement = new IntegrationEnablement();
    const registry = new AdapterRegistry(() => undefined);
    const boundaries: string[] = [];
    registry.register('opencode', () => {
      const adapter = new FakeAdapter('opencode');
      vi.spyOn(adapter, 'connect').mockImplementation(async (options) => {
        boundaries.push(options.boundary.startedAt);
        if (boundaries.length === 1) throw new Error('Open failed');
      });
      return adapter;
    });
    const supervisor = new IntegrationSupervisor(registry, enablement, () => undefined);
    const source = new AbortController();
    enablement.record('opencode', false, null);
    supervisor.startSession({ id: 'ws-1', startedAt: '2026-11-28T09:00:00.000Z', captureContent: false }, source.signal);
    const enabledAt = '2026-11-28T10:00:00.000Z';
    try {
      enablement.record('opencode', true, null);
      supervisor.start('opencode', enabledAt);
      await vi.waitFor(() => expect(boundaries).toEqual([enabledAt, enabledAt]), { timeout: 3000 });
    } finally {
      source.abort();
      supervisor.stopAll();
    }
  });

  it('stops delivering events after disable, resumes on enable, and survives a WorkSession', async () => {
    const enablement = new IntegrationEnablement();
    await enablement.record('opencode', true, null);
    const registry = new AdapterRegistry(() => undefined);
    const created: FakeAdapter[] = [];
    registry.register('opencode', () => {
      const adapter = new FakeAdapter('opencode');
      created.push(adapter);
      return adapter;
    });

    const store = new EventStore(64);
    const projection = new Projection();
    projection.setMode('live');
    let activeSession = 'ws-1';
    const bus = new EventBus((id) => id === activeSession, (event) => {
      store.append(event);
      projection.apply(event);
    });
    const supervisor = new IntegrationSupervisor(registry, enablement, (event) => bus.enqueue(event));
    const unsubscribe = enablement.onChange((integrationId, enabled) => {
      if (integrationId !== 'opencode') return;
      if (enabled) supervisor.start('opencode');
      else supervisor.stop('opencode');
    });
    const app = fastify({ logger: false });
    registerIntegrationRoutes(app, () => snapshotWith([opencodeConnection]), {
      detect: async () => [{ integrationId: 'opencode', found: true, lastSeen: null }],
      setEnabled: (integrationId, _enabled, label): Connection => ({
        id: `integration:${integrationId}`,
        integrationId,
        label: label ?? integrationId,
        health: { status: 'healthy', lastEventAt: null },
      }),
      enablement,
    });
    const connect = (enabled: boolean) => app.inject({
      method: 'POST', url: '/api/v1/integrations/connect',
      payload: { integrationId: 'opencode', approved: true, enabled },
    });

    const session: WorkSession = {
      id: 'ws-1', startedAt: '2026-11-28T09:00:00.000Z', status: 'active',
      captureContent: false, retainAnonymousAggregates: false,
    };
    let currentSession = session;
    const source = new AbortController();
    store.reset(session.id);
    projection.reset(session.id);
    supervisor.startSession(session, source.signal);
    let secondSource: AbortController | undefined;
    try {
      await waitFor(() => created[0]?.listener !== null && created[0]?.listener !== undefined);

      let events = 0;
      const emit = (workSessionId: string): void => {
        created.at(-1)?.listener?.(adapterEvent('agent.started', {
          name: 'OpenCode agent', status: 'active', statusProvenance: statusProvenance(),
        }, {
          integrationId: 'opencode', connectionId: 'adapter:opencode', workSessionId,
          agentId: 'agent:1', eventId: `evt:${++events}`,
        }));
        bus.flush();
      };
      const snapshot = () => projection.snapshot(currentSession, store.recent(64), []);

      emit(session.id);
      expect(snapshot().recentEvents).toHaveLength(1);
      expect(created[0]?.connection?.workSessionId).toBe('ws-1');

      const staleListener = created[0]?.listener;
      await connect(false);
      await waitFor(() => (created[0]?.disconnects ?? 0) >= 1);
      staleListener?.(adapterEvent('agent.started', {
        name: 'Late agent', status: 'active', statusProvenance: statusProvenance(),
      }, {
        integrationId: 'opencode', connectionId: 'adapter:opencode', workSessionId: 'ws-1',
        agentId: 'agent:late', eventId: `evt:${++events}`,
      }));
      bus.flush();
      expect(snapshot().recentEvents).toHaveLength(1);

      await connect(true);
      await waitFor(() => created.length === 2 && created[1]?.listener !== null && created[1]?.listener !== undefined);
      emit('ws-1');
      expect(snapshot().recentEvents).toHaveLength(2);

      const second: WorkSession = {
        id: 'ws-2', startedAt: '2026-11-28T10:00:00.000Z', status: 'active',
        captureContent: false, retainAnonymousAggregates: false,
      };
      activeSession = second.id;
      currentSession = second;
      store.reset(second.id);
      projection.reset(second.id);
      secondSource = new AbortController();
      await connect(false);
      await waitFor(() => (created[1]?.disconnects ?? 0) >= 1);
      supervisor.startSession(second, secondSource.signal);
      // A disabled adapter must not be reactivated by deferred startup work.
      await drainStartup();
      expect(created).toHaveLength(2);
      expect(snapshot().recentEvents).toHaveLength(0);

      await connect(true);
      await waitFor(() => created.length === 3 && created[2]?.listener !== null && created[2]?.listener !== undefined);
      expect(created[2]?.connection?.workSessionId).toBe('ws-2');
      emit('ws-2');
      expect(snapshot().recentEvents).toHaveLength(1);
    } finally {
      unsubscribe();
      enablement.record('opencode', false, null);
      secondSource?.abort();
      source.abort();
      supervisor.stopAll();
      await app.close();
    }
  });

  it('starts no adapter on a fresh live WorkSession until a tool is enabled', async () => {
    const enablement = new IntegrationEnablement();
    const registry = new AdapterRegistry(() => undefined);
    const created: string[] = [];
    const adapterIds = ['claude-code', 'codex', 'opencode', 'gemini', 'qwen', 'copilot', 'lmstudio', 'cline', 'roo', 'kilo'];
    for (const adapterId of adapterIds) {
      registry.register(adapterId, () => {
        created.push(adapterId);
        return new FakeAdapter(adapterId);
      });
    }
    const supervisor = new IntegrationSupervisor(registry, enablement, () => undefined);
    const source = new AbortController();
    try {
      supervisor.startSession({ id: 'ws-1', startedAt: '2026-11-28T09:00:00.000Z', captureContent: false }, source.signal);
      await drainStartup();
      expect(created).toEqual([]);
    } finally {
      source.abort();
      supervisor.stopAll();
    }
  });

  it('starts a copilot adapter only after it is enabled and stops it when disabled', async () => {
    const enablement = new IntegrationEnablement();
    const registry = new AdapterRegistry(() => undefined);
    const adapters = new Map<string, FakeAdapter>();
    for (const adapterId of ['claude-code', 'codex', 'opencode', 'copilot']) {
      registry.register(adapterId, () => {
        const adapter = new FakeAdapter(adapterId);
        adapters.set(adapterId, adapter);
        return adapter;
      });
    }
    const supervisor = new IntegrationSupervisor(registry, enablement, () => undefined);
    const unsubscribe = enablement.onChange((integrationId, enabled) => {
      if (integrationId !== 'copilot') return;
      if (enabled) supervisor.start('copilot');
      else supervisor.stop('copilot');
    });
    const source = new AbortController();
    try {
      supervisor.startSession({ id: 'ws-1', startedAt: '2026-11-28T09:00:00.000Z', captureContent: false }, source.signal);
      // Opting in below must not race a deferred start of an unapproved adapter.
      await drainStartup();
      expect(adapters.has('copilot')).toBe(false);
      expect(adapters.get('copilot')).toBeUndefined();
      expect(supervisor.currentAdapter('copilot')).toBeNull();

      enablement.record('copilot', true, null);
      await waitFor(() => supervisor.currentAdapter('copilot') !== null);
      expect(adapters.get('copilot')?.subscribes).toBe(1);

      const adapter = adapters.get('copilot');
      enablement.record('copilot', false, null);
      await waitFor(() => (adapter?.disconnects ?? 0) >= 1);
      expect(supervisor.currentAdapter('copilot')).toBeNull();
    } finally {
      unsubscribe();
      source.abort();
      supervisor.stopAll();
    }
  });
});
