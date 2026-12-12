// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { Profiler } from 'react';
import type {
  AgentGroup, AgentInstance, DashboardSnapshot, MetricRollup, NormalizedEvent, Project,
  ToolIntegration,
} from '@aidash/contracts';
import {
  AgentsSidebar, selectAgentListEntries, type AgentListCache,
} from '../../src/screens/agent/AgentsSidebar';
import { useDashboard } from '../../src/store';
import type { DashboardStore } from '../../src/store';

const builderCalls = vi.hoisted(() => ({ contextFor: 0 }));

vi.mock('../../src/screens/agent/helpers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/screens/agent/helpers')>();
  return {
    ...actual,
    contextFor: (...args: Parameters<typeof actual.contextFor>) => {
      builderCalls.contextFor += 1;
      return actual.contextFor(...args);
    },
  };
});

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
    throughHostSequence: 0,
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

function agent(id: string, status: AgentInstance['status'], parentAgentId: string | null = null): AgentInstance {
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
  };
}

const SOURCE = {
  integrationId: 'integration:1',
  sourceVersion: null,
  connectionId: 'connection:1',
  sourceSessionId: null,
  method: 'synthetic' as const,
};

function toolEvent(sequence: number): NormalizedEvent<'tool.started'> {
  return {
    eventId: `event:${sequence}`,
    schemaVersion: 1,
    type: 'tool.started',
    source: SOURCE,
    observedTimestamp: new Date(Date.UTC(2026, 10, 28, 10, 0, sequence)).toISOString(),
    severity: 'info',
    quality: 'exact',
    containsSensitiveContent: false,
    workSessionId: 'ws1',
    agentId: 'agent-1',
    payload: { tool: 'Read' },
    hostSequence: sequence,
  };
}

function statusEvent(sequence: number, status: AgentInstance['status']): NormalizedEvent<'agent.status'> {
  return {
    eventId: `event:${sequence}`,
    schemaVersion: 1,
    type: 'agent.status',
    source: SOURCE,
    observedTimestamp: new Date(Date.UTC(2026, 10, 28, 10, 0, sequence)).toISOString(),
    severity: 'info',
    quality: 'exact',
    containsSensitiveContent: false,
    workSessionId: 'ws1',
    agentId: 'agent-2',
    payload: {
      status,
      statusProvenance: { quality: 'exact', method: 'reported' },
    },
    hostSequence: sequence,
  };
}

const GROUP: AgentGroup = {
  id: 'group:agent-1',
  name: 'Agent 1 team',
  agentIds: ['agent-3'],
  runtimeSessionIds: [],
};

const UNAVAILABLE = { value: null, quality: 'unavailable' } as const;

function agentRollup(id: string, used: number, max: number): MetricRollup {
  return {
    scope: { kind: 'agent', id },
    inputTokens: UNAVAILABLE,
    outputTokens: UNAVAILABLE,
    totalTokens: UNAVAILABLE,
    cacheReadTokens: UNAVAILABLE,
    cacheWriteTokens: UNAVAILABLE,
    reasoningTokens: UNAVAILABLE,
    tokensPerSecond: UNAVAILABLE,
    firstTokenLatencyMs: UNAVAILABLE,
    responseDurationMs: UNAVAILABLE,
    contextUsedTokens: { value: used, quality: 'exact' },
    contextMaxTokens: { value: max, quality: 'exact' },
    quotaUsedPercent: UNAVAILABLE,
    cost: { value: null, quality: 'unavailable' },
    requests: UNAVAILABLE,
    errors: UNAVAILABLE,
    retries: UNAVAILABLE,
    activeAgents: UNAVAILABLE,
  };
}

function storeState(snapshot: DashboardSnapshot): DashboardStore {
  return { snapshot, privacyMode: false, agentRoles: null } as unknown as DashboardStore;
}

let container: HTMLDivElement;
let root: Root;

beforeAll(() => {
  // React 18 only enables act() when the test environment opts in.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  const store = useDashboard.getState();
  store.reset();
  store.applyAgentRoles(null);
  store.applySnapshot(makeSnapshot({
    agents: [agent('agent-1', 'active'), agent('agent-2', 'idle'), agent('agent-3', 'active', 'agent-1')],
    groups: [GROUP],
  }));
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  useDashboard.getState().reset();
});

function renderSidebar(): { commits: () => number } {
  let commits = 0;
  act(() => {
    root.render(
      <Profiler id="agent-list" onRender={() => { commits += 1; }}>
        <AgentsSidebar activeId="agent-1" />
      </Profiler>,
    );
  });
  return { commits: () => commits };
}

describe('agent list render cost', () => {
  it('does not repaint or rebuild rows for render-irrelevant stream batches', () => {
    builderCalls.contextFor = 0;
    const rendered = renderSidebar();
    const initial = rendered.commits();
    expect(initial).toBeGreaterThan(0);
    expect(container.textContent).toContain('Agents (4)');

    // Tool traffic appends events and replaces the snapshot wrapper. The first batch
    // also folds in the tool's connection, which changes a row input once; every later
    // batch must neither rebuild rows nor repaint.
    act(() => {
      useDashboard.getState().applyEventBatch(
        [toolEvent(1)],
        { workSessionId: 'ws1', lastHostSequence: 1 },
      );
    });
    expect(useDashboard.getState().snapshot?.throughHostSequence).toBe(1);

    builderCalls.contextFor = 0;
    let previous = useDashboard.getState().snapshot;
    for (let sequence = 2; sequence <= 50; sequence += 1) {
      act(() => {
        useDashboard.getState().applyEventBatch(
          [toolEvent(sequence)],
          { workSessionId: 'ws1', lastHostSequence: sequence },
        );
      });
      const next = useDashboard.getState().snapshot;
      // Prove the batch reached the store, otherwise the render guard is not exercised.
      expect(next).not.toBe(previous);
      expect(next?.throughHostSequence).toBe(sequence);
      previous = next;
    }

    expect(builderCalls.contextFor).toBe(0);
    expect(rendered.commits() - initial).toBeLessThanOrEqual(1);
  });

  it('repaints once when an agent row actually changes', () => {
    const rendered = renderSidebar();
    const initial = rendered.commits();

    act(() => {
      useDashboard.getState().applyEventBatch(
        [statusEvent(1, 'blocked')],
        { workSessionId: 'ws1', lastHostSequence: 1 },
      );
    });

    expect(rendered.commits() - initial).toBe(1);
    expect(container.textContent).toContain('Blocked');
  });

  it('keeps selector caches independent so two stores cannot share rows', () => {
    const stateA = {
      snapshot: makeSnapshot({ agents: [agent('agent-1', 'active')] }),
      privacyMode: false,
      agentRoles: null,
    } as unknown as DashboardStore;
    const stateB = {
      snapshot: makeSnapshot({ agents: [agent('agent-2', 'idle')] }),
      privacyMode: false,
      agentRoles: null,
    } as unknown as DashboardStore;

    let cacheA: AgentListCache | null = null;
    let cacheB: AgentListCache | null = null;
    const firstA = selectAgentListEntries(cacheA, stateA);
    cacheA = firstA.cache;
    const firstB = selectAgentListEntries(cacheB, stateB);
    cacheB = firstB.cache;
    // Interleaving a second store between two calls for the first store must not
    // invalidate the first store's cached rows.
    const secondA = selectAgentListEntries(cacheA, stateA);

    expect(secondA.entries).toBe(firstA.entries);
    expect(secondA.cache).toBe(cacheA);
  });

  it('rebuilds context cells when only the rollups slice changes', () => {
    const agents = [agent('agent-1', 'active')];
    const base = makeSnapshot({ agents, rollups: [agentRollup('agent-1', 40, 100)] });
    const first = selectAgentListEntries(null, storeState(base));
    expect(first.entries[0]?.contextPercent).toBe(40);

    // Row builders resolve context through snapshot.rollups, so a new rollup array
    // while agents/groups/connections keep identity must still refresh the cell.
    const next = { ...base, rollups: [agentRollup('agent-1', 80, 100)] };
    const second = selectAgentListEntries(first.cache, storeState(next));

    expect(second.entries).not.toBe(first.entries);
    expect(second.entries[0]?.contextPercent).toBe(80);
  });

  it('rebuilds rows when only the projects slice changes', () => {
    const project: Project = {
      id: 'project:1',
      name: 'Alpha',
      provenance: { quality: 'exact', method: 'reported' },
    };
    const agents = [{ ...agent('agent-1', 'active'), projectId: project.id }];
    const base = makeSnapshot({ agents, projects: [project] });
    const first = selectAgentListEntries(null, storeState(base));
    expect(first.entries[0]?.project).toBe('Alpha');

    // Row project labels come from snapshot.projects, so a rename with an unchanged
    // agents slice must still rebuild the rows.
    const next = { ...base, projects: [{ ...project, name: 'Beta' }] };
    const second = selectAgentListEntries(first.cache, storeState(next));

    expect(second.entries).not.toBe(first.entries);
    expect(second.entries[0]?.project).toBe('Beta');
  });

  it('reuses rows when only slices the rows never read change', () => {
    const agents = [agent('agent-1', 'active')];
    const base = makeSnapshot({ agents });
    const first = selectAgentListEntries(null, storeState(base));

    const integration: ToolIntegration = {
      id: 'integration:1',
      name: 'Tool',
      supportedVersions: [],
      detectedVersion: null,
      capabilities: {
        sessions: true,
        messageContents: false,
        messageMetadata: false,
        tokenTotals: true,
        streamDeltas: false,
        contextCapacity: false,
        quota: false,
        costs: false,
        toolCalls: false,
        subagents: false,
        taskRelationships: false,
        fileChanges: false,
        worktrees: false,
        reviewEvents: false,
        status: true,
        processMetrics: false,
      },
    };
    const next: DashboardSnapshot = {
      ...base,
      asOf: '2026-11-28T10:00:01.000Z',
      integrations: [integration],
      runtimeSessions: [{
        id: 'runtime:1',
        workSessionId: 'ws1',
        connectionId: 'connection:1',
        sourceSessionId: 'source:1',
        agentIds: ['agent-1'],
        lastObservedAt: null,
      }],
      samples: [],
    };
    const second = selectAgentListEntries(first.cache, storeState(next));

    expect(second.entries).toBe(first.entries);
    expect(second.cache.snapshot).toBe(next);
  });
});
