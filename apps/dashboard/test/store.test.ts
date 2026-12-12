import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CAPABILITY_KEYS } from '@aidash/contracts';
import type {
  AgentGroup, AgentInstance, DashboardSnapshot, Measured, MetricRollup, MetricSample, NormalizedEvent, Quality,
  ToolIntegration,
} from '@aidash/contracts';
import { useDashboard } from '../src/store';
import { Projection } from '../../host/src/state/Projection';
import { diffProjectedState } from '../../host/src/realtime/projectedState';
import { maskAgentName, maskPath, maskProjectName, maskWorktreeLabel, PRIVACY_PLACEHOLDER } from '../src/store/privacy';
import { pointsFromSamples, appendPoints, CHART_WINDOW_MS } from '../src/store/metrics';
import {
  agentIntegrationId, agentRole, connectionPill, pinPanelTarget, resolvePanels, selectGroupAggregate, selectPanels,
  selectWorkSessionCost, selectWorkSessionCostSample,
} from '../src/store/selectors';

const WORK_SESSION = {
  id: 'ws1',
  startedAt: '2026-11-28T09:00:00.000Z',
  status: 'active' as const,
  captureContent: false,
  retainAnonymousAggregates: false,
};

function makeSnapshot(overrides: Partial<DashboardSnapshot> = {}): DashboardSnapshot {
  return {
    schemaVersion: 1,
    mode: 'demo',
    asOf: '2026-11-28T10:00:00.000Z',
    throughHostSequence: 10,
    workSession: WORK_SESSION,
    integrations: [],
    connections: [],
    projects: [],
    runtimeSessions: [],
    agents: [],
    groups: [],
    panels: [
      { id: 'panel:1', slot: 1, target: null },
      { id: 'panel:2', slot: 2, target: null },
      { id: 'panel:3', slot: 3, target: null },
      { id: 'panel:4', slot: 4, target: null },
    ],
    tasks: [],
    worktrees: [],
    alerts: [],
    notes: [],
    rollups: [],
    samples: [],
    recentEvents: [],
    ...overrides,
  };
}

function agent(
  id: string,
  status: AgentInstance['status'],
  parentAgentId: string | null = null,
  overrides: Partial<AgentInstance> = {},
): AgentInstance {
  return {
    id,
    workSessionId: 'ws1',
    connectionId: 'connection:1',
    name: `Agent ${id}`,
    runtimeSessionIds: [],
    parentAgentId,
    status,
    statusProvenance: { quality: 'exact', method: 'reported' },
    lastObservedAt: '2026-11-28T09:59:00.000Z',
    ...overrides,
  };
}

function agentEvent(sequence: number, name = 'Claude'): NormalizedEvent<'agent.status'> {
  return {
    eventId: `event:${sequence}`,
    schemaVersion: 1,
    type: 'agent.status',
    source: {
      integrationId: 'integration:1',
      sourceVersion: null,
      connectionId: 'connection:1',
      sourceSessionId: null,
      method: 'synthetic',
    },
    observedTimestamp: new Date(Date.UTC(2026, 10, 28, 10, 0, sequence)).toISOString(),
    severity: 'info',
    quality: 'exact',
    containsSensitiveContent: false,
    workSessionId: 'ws1',
    agentId: 'agent-1',
    payload: {
      status: 'active',
      statusProvenance: { quality: 'exact', method: 'reported' },
      name,
    },
    hostSequence: sequence,
  };
}

function toolIntegration(id: string, name: string): ToolIntegration {
  return {
    id,
    name,
    supportedVersions: [],
    detectedVersion: null,
    capabilities: Object.fromEntries(CAPABILITY_KEYS.map((key) => [key, false])) as ToolIntegration['capabilities'],
  };
}

function healthEvent(
  sequence: number,
  status: 'healthy' | 'degraded',
  connectionId = 'connection:1',
  integrationId = 'claude',
): NormalizedEvent<'adapter.health'> {
  const observedTimestamp = new Date(Date.UTC(2026, 10, 28, 10, 0, sequence)).toISOString();
  return {
    eventId: `event:${sequence}`,
    schemaVersion: 1,
    type: 'adapter.health',
    source: {
      integrationId,
      sourceVersion: '1',
      connectionId,
      sourceSessionId: null,
      method: 'hook',
    },
    observedTimestamp,
    severity: 'info',
    quality: 'exact',
    containsSensitiveContent: false,
    workSessionId: 'ws1',
    hostSequence: sequence,
    payload: {
      status,
      lastEventAt: observedTimestamp,
      ...(status === 'degraded' ? { reason: 'source stalled' } : {}),
    },
  };
}

function sample(metric: string, value: number | null, seconds: number): MetricSample {
  return {
    workSessionId: 'ws1',
    metric,
    scope: { kind: 'agent', id: 'agent-1' },
    source: {
      integrationId: 'integration:1',
      sourceVersion: null,
      connectionId: 'connection:1',
      sourceSessionId: null,
      method: 'synthetic',
    },
    measurement: { value, quality: 'exact' },
    unit: 'tokens/s',
    periodStart: new Date(Date.UTC(2026, 10, 28, 10, 0, seconds)).toISOString(),
    periodEnd: new Date(Date.UTC(2026, 10, 28, 10, 0, seconds)).toISOString(),
    mode: 'delta',
  };
}

function agentRateSample(agentId: string, value: number, seconds: number): MetricSample {
  return {
    ...sample('tokensPerSecond', value, seconds),
    scope: { kind: 'agent', id: agentId },
    agentId,
  };
}

function measured<T>(value: T | null, quality: Quality = 'exact'): Measured<T> {
  return { value, quality };
}

interface RollupTotals {
  tokens?: number | null;
  quality?: Quality;
  rate?: number | null;
  context?: { used: number; max: number; quality?: Quality };
}

function agentRollup(id: string, totals: RollupTotals): MetricRollup {
  const unavailable = measured<number>(null, 'unavailable');
  const contextQuality = totals.context?.quality ?? 'exact';
  return {
    scope: { kind: 'agent', id },
    inputTokens: unavailable,
    outputTokens: unavailable,
    totalTokens: measured(totals.tokens ?? null, totals.quality ?? 'exact'),
    cacheReadTokens: unavailable,
    cacheWriteTokens: unavailable,
    reasoningTokens: unavailable,
    tokensPerSecond: measured(totals.rate ?? null, totals.rate === null ? 'unavailable' : 'derived'),
    firstTokenLatencyMs: unavailable,
    responseDurationMs: unavailable,
    contextUsedTokens: measured(totals.context?.used ?? null, totals.context ? contextQuality : 'unavailable'),
    contextMaxTokens: measured(totals.context?.max ?? null, totals.context ? contextQuality : 'unavailable'),
    quotaUsedPercent: unavailable,
    cost: measured<{ amount: number; currency: string }>(null, 'unavailable'),
    requests: unavailable,
    errors: unavailable,
    retries: unavailable,
    activeAgents: measured(0, 'derived'),
  };
}

function groupRollup(id: string, totals: RollupTotals): MetricRollup {
  return { ...agentRollup(id, totals), scope: { kind: 'group', id } };
}

/** Rollup with an explicit asOf so the auto-panel freshness rule is testable. */
function rateRollup(id: string, rate: number, asOf: string): MetricRollup {
  const rollup = agentRollup(id, { rate });
  return { ...rollup, tokensPerSecond: { value: rate, quality: 'derived', asOf } };
}

function costSample(amount: number, seconds: number, scope: MetricSample['scope'] = { kind: 'workSession', id: 'ws1' }): MetricSample {
  return {
    workSessionId: 'ws1',
    metric: 'cost',
    scope,
    source: {
      integrationId: 'demo-opencode',
      sourceVersion: '1',
      connectionId: 'mock:demo',
      sourceSessionId: null,
      method: 'synthetic',
    },
    measurement: { value: amount, quality: 'estimated', note: 'Estimated from the synthetic demo price table' },
    unit: 'currency',
    currency: 'USD',
    periodStart: new Date(Date.UTC(2026, 10, 28, 10, 0, seconds)).toISOString(),
    periodEnd: new Date(Date.UTC(2026, 10, 28, 10, 0, seconds)).toISOString(),
    mode: 'cumulative',
    assumptions: 'Demo price table; not a billed amount.',
  };
}

describe('dashboard state', () => {
  beforeEach(() => useDashboard.getState().reset());

  it('retains the cursor across a transport interruption and clears it on a gap', () => {
    const store = useDashboard.getState();
    store.applyBatch([], { workSessionId: null, lastHostSequence: 15 });
    store.setConnection('reconnecting');
    expect(useDashboard.getState().cursor.lastHostSequence).toBe(15);
    store.reset(true);
    expect(useDashboard.getState()).toMatchObject({
      cursor: { workSessionId: null, lastHostSequence: null },
      snapshot: null, events: [], samples: [], hasGap: true,
    });
  });

  it('advances the gap generation only when the gap flips on again', () => {
    const store = useDashboard.getState();
    const start = store.gapGeneration;
    store.setGap(true);
    expect(useDashboard.getState().gapGeneration).toBe(start + 1);
    store.setGap(true);
    expect(useDashboard.getState().gapGeneration).toBe(start + 1);
    store.setGap(false);
    store.setGap(true);
    expect(useDashboard.getState().gapGeneration).toBe(start + 2);
  });

  it('counts a reconnect only when a live connection drops', () => {
    const store = useDashboard.getState();
    store.setConnection('connecting');
    const base = useDashboard.getState().reconnectCount;

    // The first-ever failed connect was never connected, so it is not a reconnect.
    store.setConnection('reconnecting');
    expect(useDashboard.getState().reconnectCount).toBe(base);
    store.setConnection('connecting');
    store.setConnection('reconnecting');
    expect(useDashboard.getState().reconnectCount).toBe(base);

    // A live connection dropping is one reconnect; retries that stay reconnecting do not add.
    store.setConnection('connected');
    store.setConnection('reconnecting');
    expect(useDashboard.getState().reconnectCount).toBe(base + 1);
    store.setConnection('reconnecting');
    expect(useDashboard.getState().reconnectCount).toBe(base + 1);

    // Recovering and dropping again is a second reconnect.
    store.setConnection('connected');
    store.setConnection('reconnecting');
    expect(useDashboard.getState().reconnectCount).toBe(base + 2);
  });

  it('advances a monotonic activity tick for newly received events, even without a cursor change', () => {
    const store = useDashboard.getState();
    store.applySnapshot(makeSnapshot());
    const baseline = useDashboard.getState().activityTick;

    // A reconnect replay can carry recent events while throughHostSequence stays put.
    store.applySnapshot(makeSnapshot({ recentEvents: [agentEvent(9)] }));
    expect(useDashboard.getState().cursor.lastHostSequence).toBe(10);
    expect(useDashboard.getState().activityTick).toBe(baseline + 1);

    const afterReplay = useDashboard.getState().activityTick;
    store.applyEventBatch([agentEvent(11)], { workSessionId: 'ws1', lastHostSequence: 11 });
    expect(useDashboard.getState().activityTick).toBe(afterReplay + 1);

    // A duplicate batch delivered again is not new activity.
    const afterFresh = useDashboard.getState().activityTick;
    store.applyEventBatch([agentEvent(11)], { workSessionId: 'ws1', lastHostSequence: 11 });
    expect(useDashboard.getState().activityTick).toBe(afterFresh);
  });

  it('does not treat a snapshot replay that adds no events as activity', () => {
    const store = useDashboard.getState();
    store.applySnapshot(makeSnapshot({ recentEvents: [agentEvent(9)] }));
    const baseline = useDashboard.getState().activityTick;

    // mergeEvents allocates a new array even when every event is already known; the
    // tick must follow the newly added events, not the array identity, or a steady
    // snapshot stream restarts the idle timer forever and dimming never fires.
    store.applySnapshot(makeSnapshot({ recentEvents: [agentEvent(9)] }));
    expect(useDashboard.getState().activityTick).toBe(baseline);
  });

  it('deduplicates event batches by host sequence and event id', () => {
    const store = useDashboard.getState();
    store.applySnapshot(makeSnapshot());
    const first = agentEvent(11);
    const second = agentEvent(12);
    store.applyEventBatch([first, second], { workSessionId: 'ws1', lastHostSequence: 12 });
    store.applyEventBatch([first, second], { workSessionId: 'ws1', lastHostSequence: 12 });
    expect(useDashboard.getState().events.map((event) => event.hostSequence)).toEqual([11, 12]);

    // An event at or behind the applied cursor is stale even in a fresh batch.
    store.applyEventBatch([agentEvent(10)], { workSessionId: 'ws1', lastHostSequence: 12 });
    expect(useDashboard.getState().events).toHaveLength(2);
    expect(useDashboard.getState().cursor.lastHostSequence).toBe(12);
  });

  it('projects agent events into the snapshot without touching other entities', () => {
    const store = useDashboard.getState();
    store.applySnapshot(makeSnapshot({ agents: [agent('agent-1', 'idle'), agent('agent-2', 'idle')] }));
    const untouched = useDashboard.getState().snapshot?.agents[1];
    store.applyEventBatch([agentEvent(11, 'Renamed')], { workSessionId: 'ws1', lastHostSequence: 11 });
    const snapshot = useDashboard.getState().snapshot;
    expect(snapshot?.agents[0]?.status).toBe('active');
    expect(snapshot?.agents[0]?.name).toBe('Renamed');
    expect(snapshot?.agents[1]).toBe(untouched);
  });

  it('adds a connection for tool traffic that arrives after the snapshot was taken', () => {
    const store = useDashboard.getState();
    store.applySnapshot(makeSnapshot({ integrations: [toolIntegration('claude', 'Claude Code')] }));

    const traffic = agentEvent(11, 'Renamed');
    store.applyEventBatch([{
      ...traffic,
      source: { ...traffic.source, integrationId: 'claude', connectionId: 'connection:1' },
    }], { workSessionId: 'ws1', lastHostSequence: 11 });

    let connections = useDashboard.getState().snapshot?.connections ?? [];
    expect(connections).toEqual([{
      id: 'connection:1',
      integrationId: 'claude',
      label: 'Claude Code',
      health: { status: 'healthy', lastEventAt: traffic.observedTimestamp },
    }]);

    // Later traffic clears a health report that arrived after the snapshot.
    store.applyEventBatch([healthEvent(12, 'degraded')], { workSessionId: 'ws1', lastHostSequence: 12 });
    connections = useDashboard.getState().snapshot?.connections ?? [];
    expect(connections[0]?.health).toMatchObject({ status: 'degraded', reason: 'source stalled' });

    const burst = Array.from({ length: 70 }, (_, index) =>
      healthEvent(13 + index, 'healthy', `conn:${index}`));
    store.applyEventBatch(burst, { workSessionId: 'ws1', lastHostSequence: 82 });
    connections = useDashboard.getState().snapshot?.connections ?? [];
    expect(connections).toHaveLength(64);
    expect(connections[0]?.id).toBe('conn:6');
    expect(connections.at(-1)?.id).toBe('conn:69');
  });

  it('reset clears snapshot, events, series and the project filter', () => {
    const store = useDashboard.getState();
    store.applySnapshot(makeSnapshot({ agents: [agent('agent-1', 'active')] }));
    store.applyMetrics([sample('tokensPerSecond', 12, 1)], 'ws1');
    store.applyEventBatch([agentEvent(11)], { workSessionId: 'ws1', lastHostSequence: 11 });
    store.selectProject('project:1');
    store.setPrivacyMode(true);

    expect(Object.keys(useDashboard.getState().series).length).toBeGreaterThan(0);
    store.reset();

    const state = useDashboard.getState();
    expect(state.snapshot).toBeNull();
    expect(state.events).toEqual([]);
    expect(state.samples).toEqual([]);
    expect(state.series).toEqual({});
    expect(state.projectId).toBeNull();
    expect(state.cursor).toEqual({ workSessionId: null, lastHostSequence: null });
    // The privacy preference is a device setting, not session data.
    expect(state.privacyMode).toBe(true);
  });

  it('drops points older than the 1 minute chart window when appending', () => {
    expect(CHART_WINDOW_MS).toBe(60 * 1000);
    const first = appendPoints(undefined, [
      sample('tokensPerSecond', 3, 0), // 10:00:00, outside the window of 10:01:15
      sample('tokensPerSecond', 5, 45),
      sample('tokensPerSecond', 8, 75),
    ], 240);
    expect(first.map((point) => point.v)).toEqual([5, 8]);

    // Points already in the store age out too, not just the incoming batch.
    const kept = appendPoints(first, [sample('tokensPerSecond', 9, 100)], 240);
    expect(kept.map((point) => point.v)).toEqual([5, 8, 9]);
    const aged = appendPoints(kept, [sample('tokensPerSecond', 10, 150)], 240);
    expect(aged.map((point) => point.v)).toEqual([9, 10]);
  });

  it('skips unavailable metric values so charts show a gap, not a zero', () => {
    const points = pointsFromSamples([
      sample('tokensPerSecond', 10, 1),
      sample('tokensPerSecond', null, 2),
      sample('tokensPerSecond', 14, 3),
    ], 600);
    expect(points).toHaveLength(2);
    expect(points.map((point) => point.v)).toEqual([10, 14]);

    const store = useDashboard.getState();
    store.applySnapshot(makeSnapshot());
    store.applyMetrics([sample('tokensPerSecond', null, 1)], 'ws1');
    expect(Object.values(useDashboard.getState().series)[0] ?? []).toEqual([]);
  });
});

describe('privacy masking', () => {
  it('masks names, projects and paths when privacy mode is on', () => {
    expect(maskAgentName('Claude', 0, false)).toBe('Claude');
    expect(maskAgentName('Claude', 0, true)).toBe('Agent 1');
    expect(maskProjectName('On-Device LLM', 2, true)).toBe('Project 3');
    expect(maskPath('/home/dev/secret', true)).toBe(PRIVACY_PLACEHOLDER);
    expect(maskPath('/home/dev/project', false)).toBe('/home/dev/project');
    expect(maskWorktreeLabel('feature/auth', 0, true)).toBe('worktree-1');
    expect(maskWorktreeLabel(null, 0, true)).toBeNull();
  });
});

describe('agent roles', () => {
  const settings = { agentRoles: { claude: 'orchestrator' as const, codex: 'worker' as const } };

  it('marks any agent with a parent as a subagent, whatever its integration says', () => {
    expect(agentRole(agent('child', 'active', 'parent'), 'claude', settings)).toBe('Subagent');
  });

  it('uses the configured role for the agent integration', () => {
    expect(agentRole(agent('a1', 'active'), 'claude', settings)).toBe('Orchestrator');
    expect(agentRole(agent('a1', 'active'), 'codex', settings)).toBe('Worker');
    expect(agentRole(agent('a1', 'active'), 'claude', {
      agentRoles: { claude: 'reviewer' },
    })).toBe('Reviewer');
  });

  it('returns no chip for none and for integrations without a role', () => {
    expect(agentRole(agent('a1', 'active'), 'claude', { agentRoles: { claude: 'none' } })).toBeNull();
    expect(agentRole(agent('a1', 'active'), 'custom-tool', settings)).toBeNull();
  });

  it('falls back to the catalog defaults when settings are missing', () => {
    expect(agentRole(agent('a1', 'active'), 'claude', null)).toBe('Orchestrator');
    expect(agentRole(agent('a1', 'active'), 'opencode', undefined)).toBe('Worker');
    expect(agentRole(agent('a1', 'active'), 'custom-tool', null)).toBeNull();
  });

  it('normalizes the claude adapter id to the catalog id before the lookup', () => {
    expect(agentIntegrationId(null, { connectionId: 'connection:1', id: 'claude-code:adapter:s1' })).toBe('claude');
    expect(agentRole(agent('a1', 'active'), 'claude-code', null)).toBe('Orchestrator');
  });

  it('derives the integration from the connection, then from the agent id prefix', () => {
    const connected = agent('agent-1', 'active');
    const snapshot = makeSnapshot({
      connections: [{
        id: 'connection:1',
        integrationId: 'codex',
        label: 'Codex',
        health: { status: 'healthy', lastEventAt: null },
      }],
    });
    expect(agentIntegrationId(snapshot, connected)).toBe('codex');
    expect(agentIntegrationId(null, { ...connected, id: 'opencode:conn:agent:session' })).toBe('opencode');
  });
});

describe('panel resolution', () => {
  const targetsOf = (panels: ReturnType<typeof resolvePanels>) =>
    panels.flatMap((panel) => (panel.target ? [panel.target] : []));

  // selectPanels and the role test below use the shared zustand singleton; clear it
  // so later describes never inherit this suite's snapshot or role map.
  beforeEach(() => {
    useDashboard.getState().reset();
    useDashboard.getState().applySettingsPanels(null);
    useDashboard.getState().applyAgentRoles(null);
  });

  it('keeps a running agent ahead of a finished one with a stale high rate', () => {
    const stale = agent('stale', 'completed', null, { lastObservedAt: '2026-11-28T09:45:00.000Z' });
    const running = agent('running', 'active', null, { lastObservedAt: '2026-11-28T09:59:30.000Z' });
    const snapshot = makeSnapshot({
      asOf: '2026-11-28T10:00:00.000Z',
      agents: [stale, running],
      // Above 1000: the old busy bonus (1e6) could not lift the runner over rate * 1000.
      rollups: [
        rateRollup('stale', 5000, '2026-11-28T09:45:00.000Z'),
        rateRollup('running', 1, '2026-11-28T09:59:30.000Z'),
      ],
    });
    expect(targetsOf(resolvePanels(snapshot, null))[0]).toEqual({ kind: 'agent', id: 'running' });
  });

  it('ignores a busy agent rollup rate whose asOf is more than two minutes old', () => {
    // Equal recency isolates the rate tie-break: only the fresh rate may lift a panel.
    const staleRate = agent('stale-rate', 'active', null, { lastObservedAt: '2026-11-28T09:59:30.000Z' });
    const liveRate = agent('live-rate', 'active', null, { lastObservedAt: '2026-11-28T09:59:30.000Z' });
    const snapshot = makeSnapshot({
      asOf: '2026-11-28T10:00:00.000Z',
      agents: [staleRate, liveRate],
      rollups: [
        rateRollup('stale-rate', 999, '2026-11-28T09:50:00.000Z'),
        rateRollup('live-rate', 5, '2026-11-28T09:59:30.000Z'),
      ],
    });
    expect(targetsOf(resolvePanels(snapshot, null))[0]).toEqual({ kind: 'agent', id: 'live-rate' });
  });

  it('keeps an orchestrator that parents a team as its own tile', () => {
    const orchestrator = agent('claude:conn:s1', 'idle', null, { lastObservedAt: '2026-11-28T09:55:00.000Z' });
    const w1 = agent('w1', 'active', 'claude:conn:s1');
    const w2 = agent('w2', 'active', 'claude:conn:s1');
    const groups: AgentGroup[] = [
      { id: 'group:claude', name: 'Claude Code team', agentIds: ['w1', 'w2'], runtimeSessionIds: [] },
    ];
    const targets = targetsOf(resolvePanels(makeSnapshot({ agents: [orchestrator, w1, w2], groups }), null));
    expect(targets[0]).toEqual({ kind: 'group', id: 'group:claude' });
    // The team panel does not swallow the orchestrator's own Orchestrator tile.
    expect(targets[1]).toEqual({ kind: 'agent', id: 'claude:conn:s1' });
  });

  it('does not rank an orchestrator whose last observation is in the future', () => {
    const skewed = agent('claude:conn:s1', 'idle', null, { lastObservedAt: '2026-11-28T10:05:00.000Z' });
    const worker = agent('codex:conn:s2', 'active', null, { lastObservedAt: '2026-11-28T09:59:30.000Z' });
    const snapshot = makeSnapshot({
      asOf: '2026-11-28T10:00:00.000Z',
      agents: [skewed, worker],
      rollups: [rateRollup('codex:conn:s2', 5, '2026-11-28T09:59:30.000Z')],
    });
    expect(targetsOf(resolvePanels(snapshot, null))[0]).toEqual({ kind: 'agent', id: 'codex:conn:s2' });
  });

  it('ignores a busy agent rate whose asOf is in the future', () => {
    const futureRate = agent('future-rate', 'active', null, { lastObservedAt: '2026-11-28T09:59:10.000Z' });
    const liveRate = agent('live-rate', 'active', null, { lastObservedAt: '2026-11-28T09:59:30.000Z' });
    const snapshot = makeSnapshot({
      asOf: '2026-11-28T10:00:00.000Z',
      agents: [liveRate, futureRate],
      rollups: [
        rateRollup('future-rate', 999, '2026-11-28T10:05:00.000Z'),
        rateRollup('live-rate', 5, '2026-11-28T09:59:30.000Z'),
      ],
    });
    expect(targetsOf(resolvePanels(snapshot, null))[0]).toEqual({ kind: 'agent', id: 'live-rate' });
  });

  it('gives an orchestrator a slot ahead of a busier worker', () => {
    const orchestrator = agent('claude-code:adapter:claude-code:s1', 'active', null, {
      lastObservedAt: '2026-11-28T09:55:00.000Z',
    });
    const worker = agent('codex:conn:agent:s2', 'active', null, { lastObservedAt: '2026-11-28T09:59:50.000Z' });
    const snapshot = makeSnapshot({
      asOf: '2026-11-28T10:00:00.000Z',
      agents: [worker, orchestrator],
      rollups: [rateRollup('codex:conn:agent:s2', 100, '2026-11-28T09:59:50.000Z')],
    });
    const roles = { claude: 'orchestrator' as const, codex: 'worker' as const };
    expect(targetsOf(resolvePanels(snapshot, null, roles))[0]).toEqual({
      kind: 'agent',
      id: 'claude-code:adapter:claude-code:s1',
    });
  });

  it('prioritizes the default orchestrator from its catalog integration id', () => {
    const orchestrator = agent('agent:claude:s1', 'active', null, {
      connectionId: 'conn:claude',
      lastObservedAt: '2026-11-28T09:55:00.000Z',
    });
    const worker = agent('codex:conn:agent:s2', 'active', null, { lastObservedAt: '2026-11-28T09:59:50.000Z' });
    const snapshot = makeSnapshot({
      asOf: '2026-11-28T10:00:00.000Z',
      agents: [worker, orchestrator],
      connections: [{
        id: 'conn:claude',
        integrationId: 'claude',
        label: 'Claude Code',
        health: { status: 'healthy', lastEventAt: '2026-11-28T09:55:00.000Z' },
      }],
      rollups: [rateRollup('codex:conn:agent:s2', 100, '2026-11-28T09:59:50.000Z')],
    });
    expect(targetsOf(resolvePanels(snapshot, null))[0]).toEqual({ kind: 'agent', id: 'agent:claude:s1' });
  });

  it('selectPanels applies the stored roles, matching the overview screen', () => {
    const orchestrator = agent('qwen:conn:agent:s1', 'active', null, { lastObservedAt: '2026-11-28T09:55:00.000Z' });
    const worker = agent('codex:conn:agent:s2', 'active', null, { lastObservedAt: '2026-11-28T09:59:50.000Z' });
    const store = useDashboard.getState();
    store.applySnapshot(makeSnapshot({
      asOf: '2026-11-28T10:00:00.000Z',
      agents: [worker, orchestrator],
      rollups: [rateRollup('codex:conn:agent:s2', 100, '2026-11-28T09:59:50.000Z')],
    }));
    store.applyAgentRoles({ qwen: 'orchestrator' });
    expect(selectPanels(useDashboard.getState())[0]?.target).toEqual({ kind: 'agent', id: 'qwen:conn:agent:s1' });
  });

  it('promotes a team only when it has two or more worker children', () => {
    const agents = [
      agent('orchestrator', 'active'),
      agent('wrapper', 'active', 'orchestrator'),
      agent('w1', 'active', 'wrapper'),
      agent('w2', 'idle', 'wrapper'),
      agent('reviewer', 'idle'),
    ];
    const groups: AgentGroup[] = [
      { id: 'group:orchestrator', name: 'Orchestrator team', agentIds: ['wrapper'], runtimeSessionIds: [] },
      { id: 'group:wrapper', name: 'Worker group', agentIds: ['w1', 'w2'], runtimeSessionIds: [] },
    ];
    const panels = resolvePanels(makeSnapshot({ agents, groups }), null);
    expect(panels.map((panel) => panel.target)).toEqual([
      { kind: 'group', id: 'group:wrapper' },
      { kind: 'agent', id: 'orchestrator' },
      { kind: 'agent', id: 'reviewer' },
      null,
    ]);
  });

  it('never shows the same agent in two panels', () => {
    const agents = [
      agent('lead', 'active'),
      agent('w1', 'active', 'lead'),
      agent('w2', 'active', 'lead'),
      agent('w3', 'active', 'lead'),
    ];
    const groups: AgentGroup[] = [
      { id: 'group:lead', name: 'Lead team', agentIds: ['w1', 'w2', 'w3'], runtimeSessionIds: [] },
    ];
    const targets = resolvePanels(makeSnapshot({ agents, groups }), null)
      .flatMap((panel) => (panel.target ? [panel.target] : []));
    const shown = targets.flatMap((target) => (target.kind === 'group' ? ['w1', 'w2', 'w3', target.id] : [target.id]));
    expect(new Set(shown).size).toBe(shown.length);
    expect(targets[0]).toEqual({ kind: 'group', id: 'group:lead' });
  });

  it('keeps single agents when no hierarchy is reported, live work before idle', () => {
    const agents = [agent('solo-a', 'active'), agent('solo-b', 'idle'), agent('solo-c', 'blocked')];
    const panels = resolvePanels(makeSnapshot({ agents }), null);
    expect(panels.map((panel) => panel.target)).toEqual([
      { kind: 'agent', id: 'solo-a' },
      // Blocked is still live work; idle is historical and only fills the rest.
      { kind: 'agent', id: 'solo-c' },
      { kind: 'agent', id: 'solo-b' },
      null,
    ]);
  });

  it('discards configured targets from a dead WorkSession and falls back to auto-assignment', () => {
    const snapshot = makeSnapshot({ agents: [agent('live', 'active')] });
    const panels = resolvePanels(snapshot, [
      { id: 'panel:1', slot: 1, target: { kind: 'agent', id: 'gone' } },
    ]);
    expect(panels[0]?.target).toEqual({ kind: 'agent', id: 'live' });
    expect(panels[0]?.panelId).toBe('auto-1');
  });

  it('keeps a configured target that still exists in the snapshot', () => {
    const snapshot = makeSnapshot({ agents: [agent('a1', 'active'), agent('a2', 'idle')] });
    const panels = resolvePanels(snapshot, [
      { id: 'panel:2', slot: 2, target: { kind: 'agent', id: 'a2' } },
    ]);
    expect(panels[1]).toEqual({ slot: 2, panelId: 'panel:2', target: { kind: 'agent', id: 'a2' }, pinned: true });
    // Unpinned slots still auto-fill around the pin, without repeating it.
    expect(panels[0]).toEqual({ slot: 1, panelId: 'auto-1', target: { kind: 'agent', id: 'a1' }, pinned: false });
    expect(panels[2]?.target).toBeNull();
  });

  it('auto-fills only the slots whose configured target was invalidated', () => {
    const snapshot = makeSnapshot({ agents: [agent('live', 'active'), agent('other', 'idle')] });
    const panels = resolvePanels(snapshot, [
      { id: 'panel:1', slot: 1, target: { kind: 'agent', id: 'live' } },
      { id: 'panel:2', slot: 2, target: { kind: 'agent', id: 'gone' } },
      { id: 'panel:3', slot: 3, target: null },
    ]);
    expect(panels[0]).toEqual({ slot: 1, panelId: 'panel:1', target: { kind: 'agent', id: 'live' }, pinned: true });
    // The stale slot is filled with an agent the kept slot does not already show.
    expect(panels[1]).toEqual({ slot: 2, panelId: 'auto-2', target: { kind: 'agent', id: 'other' }, pinned: false });
    // Nothing is left to show in the remaining slots.
    expect(panels[2]?.target).toBeNull();
    expect(panels[3]?.target).toBeNull();
  });
});

describe('panel pinning', () => {
  const a = { kind: 'agent', id: 'a' } as const;
  const b = { kind: 'agent', id: 'b' } as const;

  it('pins a target into a slot and keeps other pins', () => {
    const next = pinPanelTarget([{ id: 'pin-1', slot: 1, target: a }], 3, b);
    expect(next).toEqual([
      { id: 'pin-1', slot: 1, target: a },
      { id: 'pin-3', slot: 3, target: b },
    ]);
  });

  it('moves a target that is already pinned elsewhere', () => {
    const next = pinPanelTarget([{ id: 'pin-1', slot: 1, target: a }], 2, a);
    expect(next).toEqual([{ id: 'pin-2', slot: 2, target: a }]);
  });

  it('replaces the pin in the same slot and unpins with null', () => {
    const current = [{ id: 'pin-1', slot: 1 as const, target: a }];
    expect(pinPanelTarget(current, 1, b)).toEqual([{ id: 'pin-1', slot: 1, target: b }]);
    expect(pinPanelTarget(current, 1, null)).toEqual([]);
  });

  it('keeps ids unique and drops empty entries', () => {
    const next = pinPanelTarget([
      { id: 'pin-2', slot: 1, target: a },
      { id: 'blank', slot: 4, target: null },
    ], 2, b);
    expect(next.map((panel) => panel.id)).toEqual(['pin-2', 'pin-2-2']);
  });

  it('resolves a pin to its slot and auto-fills the rest', () => {
    const snapshot = makeSnapshot({ agents: [agent('a', 'active'), agent('b', 'idle')] });
    const panels = resolvePanels(snapshot, pinPanelTarget(null, 2, a));
    expect(panels.map((panel) => [panel.target?.id ?? null, panel.pinned])).toEqual([
      ['b', false], ['a', true], [null, false], [null, false],
    ]);
  });
});

describe('group aggregates', () => {
  function storeWithMembers() {
    const agents = [agent('w1', 'active', 'lead'), agent('w2', 'active', 'lead'), agent('w3', 'idle', 'lead')];
    const groups: AgentGroup[] = [
      { id: 'group:lead', name: 'Lead team', agentIds: ['w1', 'w2', 'w3'], runtimeSessionIds: [] },
    ];
    const rollups = [
      agentRollup('w1', { tokens: 1000, quality: 'exact', rate: 5, context: { used: 100_000, max: 200_000 } }),
      agentRollup('w2', { tokens: 2000, quality: 'derived', rate: 9, context: { used: 120_000, max: 200_000 } }),
      agentRollup('w3', { tokens: null, quality: 'unavailable', rate: null }),
    ];
    const store = useDashboard.getState();
    store.applySnapshot(makeSnapshot({ agents, groups, rollups }));
    store.applyMetrics([
      agentRateSample('w1', 5, 1),
      agentRateSample('w2', 9, 1),
      agentRateSample('w1', 7, 2),
      agentRateSample('w2', 11, 2),
    ], 'ws1');
    return useDashboard.getState();
  }

  it('reports unavailable when any member total or rate is unknown instead of treating it as zero', () => {
    const aggregate = selectGroupAggregate(storeWithMembers(), 'group:lead');
    // w3 is silent: the two known members must not be published as the whole group.
    expect(aggregate.totalTokens).toEqual({ value: null, quality: 'unavailable' });
    expect(aggregate.tokensPerSecond).toEqual({ value: null, quality: 'unavailable' });
  });

  it('sums member totals and rates and takes the worst member quality', () => {
    const agents = [agent('w1', 'active', 'lead'), agent('w2', 'active', 'lead')];
    const groups: AgentGroup[] = [
      { id: 'group:lead', name: 'Lead team', agentIds: ['w1', 'w2'], runtimeSessionIds: [] },
    ];
    useDashboard.getState().applySnapshot(makeSnapshot({
      agents,
      groups,
      rollups: [
        agentRollup('w1', { tokens: 1000, quality: 'exact', rate: 5 }),
        agentRollup('w2', { tokens: 2000, quality: 'estimated', rate: 9 }),
      ],
    }));
    const aggregate = selectGroupAggregate(useDashboard.getState(), 'group:lead');
    // exact + estimated is estimated (rank 2), not derived (rank 1).
    expect(aggregate.totalTokens).toEqual({ value: 3000, quality: 'estimated' });
    expect(aggregate.tokensPerSecond).toEqual({ value: 14, quality: 'derived' });
  });

  it('averages context only when every member reports used and capacity', () => {
    const agents = [agent('w1', 'active', 'lead'), agent('w2', 'active', 'lead')];
    const groups: AgentGroup[] = [
      { id: 'group:lead', name: 'Lead team', agentIds: ['w1', 'w2'], runtimeSessionIds: [] },
    ];
    useDashboard.getState().applySnapshot(makeSnapshot({
      agents,
      groups,
      rollups: [
        agentRollup('w1', { tokens: 10, rate: 1, context: { used: 100_000, max: 200_000 } }),
        agentRollup('w2', { tokens: 10, rate: 1, context: { used: 120_000, max: 200_000 } }),
      ],
    }));
    const aggregate = selectGroupAggregate(useDashboard.getState(), 'group:lead');
    expect(aggregate.context?.used).toBe(110_000);
    expect(aggregate.context?.max).toBe(200_000);
    expect(aggregate.context?.percent).toBeCloseTo(55, 5);
    expect(aggregate.context?.quality).toBe('exact');
  });

  it('keeps group context unavailable when a member has no measured capacity', () => {
    const aggregate = selectGroupAggregate(storeWithMembers(), 'group:lead');
    // Two of three members reporting must not be published as the whole group.
    expect(aggregate.context).toBeNull();
  });

  it('takes the worst member context quality instead of hard-coding derived', () => {
    const agents = [agent('w1', 'active', 'lead'), agent('w2', 'active', 'lead')];
    const groups: AgentGroup[] = [
      { id: 'group:lead', name: 'Lead team', agentIds: ['w1', 'w2'], runtimeSessionIds: [] },
    ];
    useDashboard.getState().applySnapshot(makeSnapshot({
      agents,
      groups,
      rollups: [
        agentRollup('w1', { tokens: 10, rate: 1, context: { used: 100_000, max: 200_000, quality: 'exact' } }),
        agentRollup('w2', { tokens: 10, rate: 1, context: { used: 120_000, max: 200_000, quality: 'estimated' } }),
      ],
    }));
    const aggregate = selectGroupAggregate(useDashboard.getState(), 'group:lead');
    expect(aggregate.context?.quality).toBe('estimated');
  });

  it('prefers the host group rollup so inclusive ancestors are not counted twice', () => {
    const agents = [agent('parent', 'active'), agent('child', 'active', 'parent')];
    const groups: AgentGroup[] = [
      { id: 'group:parent', name: 'Parent team', agentIds: ['parent', 'child'], runtimeSessionIds: [] },
    ];
    useDashboard.getState().applySnapshot(makeSnapshot({
      agents,
      groups,
      rollups: [
        agentRollup('parent', { tokens: 1000, quality: 'exact', rate: 5 }),
        agentRollup('child', { tokens: 400, quality: 'exact', rate: 2 }),
        groupRollup('group:parent', { tokens: 1000, quality: 'exact', rate: 7 }),
      ],
    }));
    const aggregate = selectGroupAggregate(useDashboard.getState(), 'group:parent');
    expect(aggregate.totalTokens).toEqual({ value: 1000, quality: 'exact' });
  });

  it('indexes rollups once instead of scanning the array for every member', () => {
    const agents = [agent('w1', 'active', 'lead'), agent('w2', 'active', 'lead')];
    const groups: AgentGroup[] = [
      { id: 'group:lead', name: 'Lead team', agentIds: ['w1', 'w2'], runtimeSessionIds: [] },
    ];
    const rollups = [
      agentRollup('w1', { tokens: 1000, quality: 'exact', rate: 5 }),
      agentRollup('w2', { tokens: 2000, quality: 'exact', rate: 9 }),
    ];
    Object.defineProperty(rollups, 'find', {
      value: () => { throw new Error('linear rollup scan'); },
    });
    useDashboard.getState().applySnapshot(makeSnapshot({ agents, groups, rollups }));
    const aggregate = selectGroupAggregate(useDashboard.getState(), 'group:lead');
    expect(aggregate.totalTokens.value).toBe(3000);
  });

  it('reports exact group tokens only when every member is exact', () => {
    const agents = [agent('w1', 'active', 'lead'), agent('w2', 'active', 'lead')];
    const groups: AgentGroup[] = [
      { id: 'group:lead', name: 'Lead team', agentIds: ['w1', 'w2'], runtimeSessionIds: [] },
    ];
    const store = useDashboard.getState();
    store.applySnapshot(makeSnapshot({
      agents,
      groups,
      rollups: [
        agentRollup('w1', { tokens: 10, quality: 'exact', rate: 1 }),
        agentRollup('w2', { tokens: 5, quality: 'exact', rate: 2 }),
      ],
    }));
    const aggregate = selectGroupAggregate(useDashboard.getState(), 'group:lead');
    expect(aggregate.totalTokens).toEqual({ value: 15, quality: 'exact' });
    expect(aggregate.tokensPerSecond.value).toBe(3);
  });

  it('counts group members missing from the snapshot as unreported for rate and context', () => {
    // The group still declares w3, but the snapshot no longer lists it: a present member
    // must not stand in for the missing one.
    const agents = [agent('w1', 'active', 'lead'), agent('w2', 'active', 'lead')];
    const groups: AgentGroup[] = [
      { id: 'group:lead', name: 'Lead team', agentIds: ['w1', 'w2', 'w3'], runtimeSessionIds: [] },
    ];
    useDashboard.getState().applySnapshot(makeSnapshot({
      agents,
      groups,
      rollups: [
        agentRollup('w1', { tokens: 10, rate: 1, context: { used: 100_000, max: 200_000 } }),
        agentRollup('w2', { tokens: 10, rate: 1, context: { used: 120_000, max: 200_000 } }),
      ],
    }));
    const aggregate = selectGroupAggregate(useDashboard.getState(), 'group:lead');
    expect(aggregate.tokensPerSecond).toEqual({ value: null, quality: 'unavailable' });
    expect(aggregate.context).toBeNull();
  });

  it('keeps unknown values null instead of zero', () => {
    const agents = [agent('w1', 'idle', 'lead'), agent('w2', 'idle', 'lead')];
    const groups: AgentGroup[] = [
      { id: 'group:lead', name: 'Lead team', agentIds: ['w1', 'w2'], runtimeSessionIds: [] },
    ];
    const store = useDashboard.getState();
    store.applySnapshot(makeSnapshot({
      agents,
      groups,
      rollups: [
        agentRollup('w1', { tokens: null, quality: 'unavailable', rate: null }),
        agentRollup('w2', { tokens: null, quality: 'unavailable', rate: null }),
      ],
    }));
    const aggregate = selectGroupAggregate(useDashboard.getState(), 'group:lead');
    expect(aggregate.totalTokens).toEqual({ value: null, quality: 'unavailable' });
    expect(aggregate.tokensPerSecond).toEqual({ value: null, quality: 'unavailable' });
    expect(aggregate.context).toBeNull();
  });
});

describe('connection pill', () => {
  it('shows Demo in demo snapshots and Live only for a live connection', () => {
    expect(connectionPill('connected', 'demo')).toEqual({ status: 'demo', label: 'Demo' });
    expect(connectionPill('connected', 'live')).toEqual({ status: 'connected', label: 'Live' });
    expect(connectionPill('connected', null)).toEqual({ status: 'connected', label: 'Live' });
  });

  it('keeps connecting, reconnecting and disconnected states unchanged', () => {
    expect(connectionPill('connecting', 'demo')).toEqual({ status: 'connecting', label: 'Connecting' });
    expect(connectionPill('reconnecting', 'demo')).toEqual({ status: 'reconnecting', label: 'Reconnecting' });
    expect(connectionPill('disconnected', 'demo')).toEqual({ status: 'disconnected', label: 'Offline' });
  });
});

describe('estimated cost', () => {
  it('picks the latest WorkSession cost sample with its estimated quality', () => {
    const store = useDashboard.getState();
    store.applySnapshot(makeSnapshot({
      samples: [costSample(1.25, 1), costSample(2.46, 5)],
    }));
    const cost = selectWorkSessionCost(useDashboard.getState());
    expect(cost?.amount).toBe(2.46);
    expect(cost?.currency).toBe('USD');
    expect(cost?.quality).toBe('estimated');
    expect(cost?.note).toContain('not a billed amount');
  });

  it('ignores unavailable cost samples and other scopes', () => {
    const store = useDashboard.getState();
    store.applySnapshot(makeSnapshot({
      samples: [
        { ...costSample(4, 9), measurement: { value: null, quality: 'unavailable' } },
        costSample(7, 9, { kind: 'agent', id: 'agent-1' }),
      ],
    }));
    expect(selectWorkSessionCost(useDashboard.getState())).toBeNull();
  });

  it('scans cost samples once per samples array identity', () => {
    const samples = [costSample(1.25, 1), costSample(2.46, 5)];
    const iterate = samples[Symbol.iterator].bind(samples);
    let scans = 0;
    Object.defineProperty(samples, Symbol.iterator, {
      value: () => {
        scans += 1;
        return iterate();
      },
    });
    const state = { ...useDashboard.getState(), snapshot: makeSnapshot(), samples };
    expect(selectWorkSessionCostSample(state)?.measurement.value).toBe(2.46);
    expect(selectWorkSessionCostSample(state)?.measurement.value).toBe(2.46);
    expect(scans).toBe(1);
  });
});
describe('authoritative state batches', () => {
  beforeEach(() => useDashboard.getState().reset());

  it('applies host group, rollup and freshness changes without replacing untouched agents', () => {
    const projection = new Projection();
    projection.reset(WORK_SESSION.id);
    const parent = { ...agentEvent(1), agentId: 'parent' };
    const child = { ...agentEvent(2), agentId: 'child', parentAgentId: 'parent' };
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(parent.observedTimestamp));
    let before: DashboardSnapshot;
    let after: DashboardSnapshot;
    try {
      projection.apply(parent);
      before = projection.snapshot(WORK_SESSION, [parent]);
      clock.mockReturnValue(Date.parse(child.observedTimestamp) + 1_000);
      projection.apply(child);
      after = projection.snapshot(WORK_SESSION, [parent, child]);
    } finally {
      clock.mockRestore();
    }
    useDashboard.getState().applySnapshot(before);
    const patch = JSON.parse(JSON.stringify(diffProjectedState(before, after)));
    expect(after.asOf).not.toBe(before.asOf);
    expect(after.revision).toBe(before.revision! + 1);
    const cursor = { workSessionId: WORK_SESSION.id, lastHostSequence: 2 };

    expect(useDashboard.getState().applyEventBatch([child], cursor, patch)).toBe(true);
    const applied = useDashboard.getState().snapshot;
    expect(applied?.groups).toEqual(after.groups);
    expect(applied?.groups[0]?.agentIds).toEqual(['child']);
    expect(applied?.rollups).toEqual(after.rollups);
    expect(applied?.asOf).toEqual(after.asOf);
    expect(applied?.agents[0]).toBe(before.agents[0]);
    expect(useDashboard.getState().applyEventBatch([], cursor, patch)).toBe(false);
    expect(useDashboard.getState().applyEventBatch([], { ...cursor, workSessionId: 'other' }, {
      ...patch, baseRevision: after.revision, revision: after.revision! + 1,
    })).toBe(false);
    expect(useDashboard.getState().snapshot).toBe(applied);
  });
});
