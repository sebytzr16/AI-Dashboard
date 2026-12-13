import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CAPABILITY_KEYS } from '@aidash/contracts';
import type {
  AdapterCapabilities, Alert, Connection, DashboardSnapshot, MetricSample, ServerMessage, ToolIntegration, WorkSession,
} from '@aidash/contracts';
import type { WebSocket } from 'ws';
import { EventBus } from '../../src/events/EventBus.js';
import { EventStore } from '../../src/events/EventStore.js';
import { MetricAggregator } from '../../src/metrics/MetricAggregator.js';
import { IntegrationEnablement } from '../../src/observers/IntegrationEnablement.js';
import { RealtimeHub } from '../../src/realtime/RealtimeHub.js';
import { Projection } from '../../src/state/Projection.js';
import { adapterEvent, normalizedEvent, statusProvenance, usagePayload } from '../core/helpers.js';

const WORK_SESSION: WorkSession = {
  id: 'ws-1',
  startedAt: '2026-11-28T09:00:00.000Z',
  status: 'active',
  captureContent: true,
  retainAnonymousAggregates: false,
};

function source(integrationId: string) {
  return {
    integrationId, sourceVersion: null, connectionId: `conn:${integrationId}`, sourceSessionId: null,
    method: 'synthetic' as const,
  };
}

function metricSample(integrationId: string, agentId: string, periodEnd: string): MetricSample {
  return {
    workSessionId: WORK_SESSION.id,
    agentId,
    metric: 'totalTokens',
    scope: { kind: 'agent', id: agentId },
    source: source(integrationId),
    measurement: { value: 1, quality: 'exact', asOf: periodEnd },
    unit: 'tokens',
    periodStart: periodEnd,
    periodEnd,
    mode: 'cumulative',
  };
}

function alertFor(agentId: string): Alert {
  return {
    id: `alert:possibly_stalled:${agentId}`,
    ruleId: 'possibly_stalled',
    title: 'Agent possibly stalled',
    summary: 'Known running state with no observable activity.',
    severity: 'warning',
    state: 'active',
    workSessionId: WORK_SESSION.id,
    agentId,
    raisedAt: '2026-11-28T09:30:00.000Z',
    acknowledged: false,
    suppressed: false,
  };
}

describe('enablement-filtered snapshot reads', () => {
  it('hides a disabled integration from agents, samples, rollups, notes, alerts and conversation lookups', async () => {
    const enablement = new IntegrationEnablement();
    await enablement.record('claude', true, null);
    await enablement.record('opencode', true, null);
    const projection = new Projection(120_000, (integrationId) => enablement.acceptsIntegration(integrationId));
    projection.reset(WORK_SESSION.id);

    for (const [integrationId, agentId, runtimeSessionId] of [
      ['claude-code', 'agent-claude', 'runtime-claude'],
      ['opencode', 'agent-open', 'runtime-open'],
    ] as const) {
      projection.apply(normalizedEvent('agent.started', {
        name: agentId, status: 'active', statusProvenance: statusProvenance(),
      }, { integrationId, agentId, runtimeSessionId, workSessionId: WORK_SESSION.id }));
      projection.apply(normalizedEvent('metric.usage', usagePayload('cumulative', { inputTokens: 100, outputTokens: 50 }), {
        integrationId, agentId, workSessionId: WORK_SESSION.id,
      }));
      projection.apply(normalizedEvent('metric.context', { usedTokens: 50, maxTokens: 100 }, {
        integrationId, agentId, workSessionId: WORK_SESSION.id,
      }));
    }
    projection.applyAlert(alertFor('agent-claude'));
    projection.applyAlert(alertFor('agent-open'));
    projection.addNote('claude note', { workSessionId: WORK_SESSION.id, agentId: 'agent-claude' });
    projection.addNote('opencode note', { workSessionId: WORK_SESSION.id, agentId: 'agent-open' });

    const before = projection.snapshot(WORK_SESSION, []);
    expect(before.agents.map((agent) => agent.id).sort()).toEqual(['agent-claude', 'agent-open']);
    expect(before.samples.some((sample) => sample.agentId === 'agent-claude')).toBe(true);
    expect(before.rollups.some((rollup) => rollup.scope.kind === 'agent' && rollup.scope.id === 'agent-claude')).toBe(true);
    expect(before.notes.map((note) => note.text)).toContain('claude note');
    expect(before.alerts).toHaveLength(2);

    enablement.record('claude', false, null);

    const after = projection.snapshot(WORK_SESSION, []);
    expect(after.agents.map((agent) => agent.id)).toEqual(['agent-open']);
    expect(after.samples.some((sample) => sample.agentId === 'agent-claude')).toBe(false);
    expect(after.samples.some((sample) => sample.agentId === 'agent-open')).toBe(true);
    expect(after.rollups.some((rollup) => rollup.scope.kind === 'agent' && rollup.scope.id === 'agent-claude')).toBe(false);
    expect(after.notes.map((note) => note.text)).toEqual(['opencode note']);
    expect(after.alerts.map((alert) => alert.agentId)).toEqual(['agent-open']);
    expect(projection.agentList().map((agent) => agent.id)).toEqual(['agent-open']);
    expect(projection.acceptsAgent('agent-claude')).toBe(false);
    expect(projection.acceptsAgent('unknown-agent')).toBe(true);
    expect(projection.acceptsRuntimeSession('runtime-claude')).toBe(false);
    expect(projection.acceptsRuntimeSession('runtime-open')).toBe(true);
  });
});

describe('mixed-visibility runtime buckets', () => {
  it('denies a runtime session shared by an enabled and a disabled agent', async () => {
    const enablement = new IntegrationEnablement();
    await enablement.record('claude', true, null);
    await enablement.record('opencode', true, null);
    const projection = new Projection(120_000, (integrationId) => enablement.acceptsIntegration(integrationId));
    projection.reset(WORK_SESSION.id);
    for (const [integrationId, agentId] of [
      ['claude-code', 'agent-claude'],
      ['opencode', 'agent-open'],
    ] as const) {
      projection.apply(normalizedEvent('agent.started', {
        name: agentId, status: 'active', statusProvenance: statusProvenance(),
      }, { integrationId, agentId, runtimeSessionId: 'runtime-shared', workSessionId: WORK_SESSION.id }));
    }

    expect(projection.acceptsRuntimeSession('runtime-shared')).toBe(true);
    await enablement.record('claude', false, null);
    // The content route reads the whole runtime bucket, so a mixed bucket is denied.
    expect(projection.acceptsRuntimeSession('runtime-shared')).toBe(false);
    expect(projection.acceptsRuntimeSession('runtime-unobserved')).toBe(true);
  });
});

describe('project provenance visibility', () => {
  it('hides a project observed only through a disabled integration', async () => {
    const enablement = new IntegrationEnablement();
    await enablement.record('claude', true, null);
    await enablement.record('opencode', true, null);
    const projection = new Projection(120_000, (integrationId) => enablement.acceptsIntegration(integrationId));
    projection.reset(WORK_SESSION.id);
    projection.apply(normalizedEvent('agent.started', {
      name: 'Claude agent', status: 'active', statusProvenance: statusProvenance(),
    }, {
      integrationId: 'claude-code', agentId: 'agent-claude',
      projectId: 'project:claudeonly', projectName: 'ClaudeOnly', workSessionId: WORK_SESSION.id,
    }));
    projection.apply(normalizedEvent('agent.started', {
      name: 'Open agent', status: 'active', statusProvenance: statusProvenance(),
    }, {
      integrationId: 'opencode', agentId: 'agent-open',
      projectId: 'project:openonly', projectName: 'OpenOnly', workSessionId: WORK_SESSION.id,
    }));

    expect(projection.snapshot(WORK_SESSION, []).projects.map((project) => project.name).sort())
      .toEqual(['ClaudeOnly', 'OpenOnly']);

    await enablement.record('claude', false, null);
    expect(projection.snapshot(WORK_SESSION, []).projects.map((project) => project.name))
      .toEqual(['OpenOnly']);
  });
});

describe('enablement-filtered metric reads and re-baselining', () => {
  const at = (offsetSeconds: number): string => new Date(Date.now() + offsetSeconds * 1000).toISOString();

  it('filters disabled series and does not turn the disabled interval into a delta on re-enable', async () => {
    const enablement = new IntegrationEnablement();
    await enablement.record('claude', true, null);
    await enablement.record('opencode', true, null);
    const aggregator = new MetricAggregator(undefined, undefined, (integrationId) => enablement.acceptsIntegration(integrationId));
    const usage = (integrationId: string, agentId: string, total: number, offsetSeconds: number) =>
      normalizedEvent('metric.usage', usagePayload('cumulative', { inputTokens: total }), {
        integrationId, agentId, workSessionId: WORK_SESSION.id, observedTimestamp: at(offsetSeconds),
      });

    aggregator.apply(usage('claude-code', 'agent-claude', 1_000, 0));
    aggregator.apply(usage('opencode', 'agent-open', 500, 0));
    expect(aggregator.read().samples.some((sample) => sample.agentId === 'agent-claude')).toBe(true);

    enablement.record('claude', false, null);
    aggregator.rebaseline((integrationId) => !enablement.acceptsIntegration(integrationId));
    expect(aggregator.read().samples.some((sample) => sample.source.integrationId === 'claude-code')).toBe(false);

    // The tool kept working while disabled; its next absolute counter includes that
    // interval, so it must only seed the opening baseline and contribute nothing.
    enablement.record('claude', true, null);
    aggregator.apply(usage('claude-code', 'agent-claude', 5_000, 20));
    aggregator.apply(usage('claude-code', 'agent-claude', 5_200, 30));

    const deltas = aggregator.read().samples
      .filter((sample) => sample.agentId === 'agent-claude' && sample.metric === 'tokensPerSecond')
      .filter((sample) => sample.periodStart >= at(10))
      .map((sample) => sample.measurement.value);
    expect(deltas).toEqual([200]);
  });
});

describe('enablement-aware usage dedupe', () => {
  it('forgets watermarks for a disabled integration so the next counter is accepted', async () => {
    const enablement = new IntegrationEnablement();
    await enablement.record('claude', true, null);
    const bus = new EventBus((_id, event) => enablement.acceptsEvent(event), () => undefined);
    const usage = (eventId: string, total: number) => adapterEvent('metric.usage', usagePayload('cumulative', {
      inputTokens: total,
    }), {
      integrationId: 'claude-code', connectionId: 'conn:1', agentId: 'agent-claude',
      workSessionId: WORK_SESSION.id, eventId, correlationId: 'turn-1',
    });

    expect(bus.enqueue(usage('evt:1', 100))).toBe('queued');
    bus.flush();
    expect(bus.enqueue(usage('evt:2', 100))).toBe('semantic_duplicate');

    enablement.record('claude', false, null);
    bus.forgetUsage((integrationId) => enablement.acceptsIntegration(integrationId));
    enablement.record('claude', true, null);

    expect(bus.enqueue(usage('evt:3', 100))).toBe('queued');
  });
});

class TestSocket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  readonly close = vi.fn();
  readonly terminate = vi.fn();
  readonly send = vi.fn<(data: string) => void>();
}

describe('enablement-filtered realtime hub', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('drops queued snapshots, metric batches and alerts for a disabled integration', async () => {
    vi.useFakeTimers();
    const enablement = new IntegrationEnablement();
    await enablement.record('claude', true, null);
    await enablement.record('opencode', true, null);
    const integrationOf = new Map([['agent-claude', 'claude-code'], ['agent-open', 'opencode']]);
    const acceptsAgent = (agentId: string): boolean => enablement.acceptsIntegration(integrationOf.get(agentId) ?? agentId);
    const acceptsSample = (sample: MetricSample): boolean => enablement.acceptsIntegration(sample.source.integrationId);
    const acceptsAlert = (alert: Alert): boolean => alert.agentId === undefined || acceptsAgent(alert.agentId);
    const asOf = new Date(Date.now() - 5_000).toISOString();
    const later = new Date(Date.now() + 1_000).toISOString();
    const claudeSample = metricSample('claude-code', 'agent-claude', later);
    const openSample = metricSample('opencode', 'agent-open', later);
    const snapshot: DashboardSnapshot = {
      schemaVersion: 1,
      mode: 'live',
      asOf,
      throughHostSequence: 0,
      workSession: WORK_SESSION,
      integrations: [],
      connections: [],
      projects: [],
      runtimeSessions: [],
      agents: [
        {
          id: 'agent-claude', workSessionId: WORK_SESSION.id, connectionId: 'conn:claude-code', name: 'Claude',
          runtimeSessionIds: [], parentAgentId: null, status: 'active',
          statusProvenance: statusProvenance(), lastObservedAt: asOf,
        },
        {
          id: 'agent-open', workSessionId: WORK_SESSION.id, connectionId: 'conn:opencode', name: 'OpenCode',
          runtimeSessionIds: [], parentAgentId: null, status: 'active',
          statusProvenance: statusProvenance(), lastObservedAt: asOf,
        },
      ],
      groups: [],
      panels: [],
      tasks: [],
      worktrees: [],
      alerts: [alertFor('agent-claude')],
      notes: [
        { id: 'note:1', createdAt: asOf, text: 'claude note', workSessionId: WORK_SESSION.id, agentId: 'agent-claude' },
        { id: 'note:2', createdAt: asOf, text: 'opencode note', workSessionId: WORK_SESSION.id, agentId: 'agent-open' },
      ],
      rollups: [],
      samples: [claudeSample, openSample],
      recentEvents: [],
    };
    const hub = new RealtimeHub(
      new EventStore(),
      () => snapshot,
      () => false,
      undefined,
      undefined,
      () => [claudeSample, openSample],
      acceptsAgent,
      acceptsSample,
      acceptsAlert,
    );
    try {
      const socket = new TestSocket();
      hub.attach(socket as unknown as WebSocket, { role: 'device', transport: 'lan-http', deviceId: 'tablet' });
      socket.bufferedAmount = 2 * 1024 * 1024;
      socket.emit('message', JSON.stringify({ type: 'hello', workSessionId: WORK_SESSION.id, lastHostSequence: null }), false);

      enablement.record('claude', false, null);
      hub.filterQueuedEvents(enablement.acceptsEvent.bind(enablement), acceptsAgent, acceptsSample, acceptsAlert);
      hub.publishAlert(alertFor('agent-claude'), 1);

      socket.bufferedAmount = 0;
      vi.advanceTimersByTime(300);

      const messages = socket.send.mock.calls.map(([data]) => JSON.parse(data) as ServerMessage);
      const sentSnapshot = messages.find((message) => message.type === 'snapshot');
      expect(sentSnapshot?.type).toBe('snapshot');
      if (sentSnapshot?.type === 'snapshot') {
        expect(sentSnapshot.snapshot.agents.map((agent) => agent.id)).toEqual(['agent-open']);
        expect(sentSnapshot.snapshot.samples.map((sample) => sample.agentId)).toEqual(['agent-open']);
        expect(sentSnapshot.snapshot.alerts).toEqual([]);
        expect(sentSnapshot.snapshot.notes.map((note) => note.text)).toEqual(['opencode note']);
      }
      const batch = messages.find((message) => message.type === 'metric.batch');
      expect(batch?.type).toBe('metric.batch');
      if (batch?.type === 'metric.batch') {
        expect(batch.samples.map((sample) => sample.agentId)).toEqual(['agent-open']);
      }
      expect(messages.some((message) => message.type === 'alert')).toBe(false);
    } finally {
      hub.close();
    }
  });

  it('filters queued snapshot connections and integrations for a disabled tool', async () => {
    vi.useFakeTimers();
    const enablement = new IntegrationEnablement();
    await enablement.record('claude', true, null);
    await enablement.record('opencode', true, null);
    const capabilities = Object.fromEntries(
      CAPABILITY_KEYS.map((key) => [key, false]),
    ) as AdapterCapabilities;
    const connection = (integrationId: string, label: string): Connection => ({
      id: `conn:${integrationId}`,
      integrationId,
      label,
      health: { status: 'healthy', lastEventAt: null },
    });
    const tool = (id: string, name: string): ToolIntegration => ({
      id, name, supportedVersions: [], detectedVersion: null, capabilities,
    });
    const snapshot: DashboardSnapshot = {
      schemaVersion: 1,
      mode: 'live',
      asOf: new Date().toISOString(),
      throughHostSequence: 0,
      workSession: WORK_SESSION,
      integrations: [tool('claude', 'Claude'), tool('opencode', 'OpenCode')],
      connections: [connection('claude', 'Claude'), connection('opencode', 'OpenCode')],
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
    const hub = new RealtimeHub(new EventStore(), () => snapshot, () => false);
    try {
      const socket = new TestSocket();
      hub.attach(socket as unknown as WebSocket, { role: 'device', transport: 'lan-http', deviceId: 'tablet' });
      socket.bufferedAmount = 2 * 1024 * 1024;
      socket.emit('message', JSON.stringify({ type: 'hello', workSessionId: WORK_SESSION.id, lastHostSequence: null }), false);

      await enablement.record('claude', false, null);
      hub.filterQueuedEvents(
        enablement.acceptsEvent.bind(enablement), undefined, undefined, undefined,
        (integrationId) => enablement.acceptsIntegration(integrationId),
      );
      socket.bufferedAmount = 0;
      vi.advanceTimersByTime(300);

      const messages = socket.send.mock.calls.map(([data]) => JSON.parse(data) as ServerMessage);
      const sent = messages.find((message) => message.type === 'snapshot');
      expect(sent?.type).toBe('snapshot');
      if (sent?.type === 'snapshot') {
        expect(sent.snapshot.connections.map((entry) => entry.integrationId)).toEqual(['opencode']);
        expect(sent.snapshot.integrations.map((entry) => entry.id)).toEqual(['opencode']);
      }
    } finally {
      hub.close();
    }
  });

  it('pushes a fresh filtered snapshot to an attached peer when a tool is turned off', async () => {
    const enablement = new IntegrationEnablement();
    await enablement.record('claude', true, null);
    await enablement.record('opencode', true, null);
    const connection = (integrationId: string, label: string): Connection => ({
      id: `conn:${integrationId}`,
      integrationId,
      label,
      health: { status: 'healthy', lastEventAt: null },
    });
    // The host's snapshot supplier already filters integrations through enablement.
    const snapshot = (): DashboardSnapshot => ({
      schemaVersion: 1,
      mode: 'live',
      asOf: new Date().toISOString(),
      throughHostSequence: 0,
      workSession: WORK_SESSION,
      integrations: [],
      connections: [connection('claude', 'Claude'), connection('opencode', 'OpenCode')]
        .filter((entry) => enablement.acceptsIntegration(entry.integrationId)),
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
    });
    const store = new EventStore();
    store.reset(WORK_SESSION.id);
    const hub = new RealtimeHub(store, snapshot, () => false);
    // Wire the enablement listener exactly as the host does: the snapshot is pushed
    // only after the change is committed, never before.
    const unsubscribe = enablement.onChange(() => hub.resnapshotAll());
    try {
      const socket = new TestSocket();
      hub.attach(socket as unknown as WebSocket, { role: 'device', transport: 'lan-http', deviceId: 'tablet' });
      socket.emit('message', JSON.stringify({ type: 'hello', workSessionId: WORK_SESSION.id, lastHostSequence: null }), false);

      const snapshotsOf = (): ServerMessage[] =>
        socket.send.mock.calls.map(([data]) => JSON.parse(data) as ServerMessage)
          .filter((message) => message.type === 'snapshot');
      expect(snapshotsOf()).toHaveLength(1);

      await enablement.record('claude', false, null);

      const messages = socket.send.mock.calls.map(([data]) => JSON.parse(data) as ServerMessage);
      expect(messages.some((message) => message.type === 'reset')).toBe(false);
      // Every snapshot pushed after the change reflects the committed state; a snapshot
      // taken before commit would still list the disabled tool.
      const afterChange = snapshotsOf().slice(1);
      expect(afterChange.length).toBeGreaterThan(0);
      for (const message of afterChange) {
        if (message.type !== 'snapshot') continue;
        expect(message.snapshot.connections.map((entry) => entry.integrationId)).toEqual(['opencode']);
      }
    } finally {
      unsubscribe();
      hub.close();
    }
  });
});
