// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  AgentGroup, AgentInstance, DashboardPanel, DashboardSnapshot, Measured, MetricRollup, NormalizedEvent, Project,
  Quality,
} from '@aidash/contracts';
import { ProjectsOverview } from '../../src/screens/overview/ProjectsOverview';
import { TimelineStrip } from '../../src/screens/overview/TimelineStrip';
import { projectSummaries, scopeSnapshotToProject } from '../../src/screens/overview/projects';

/**
 * Like the other Overview suites, the screen subscribes through `useDashboard`;
 * the hook is swapped for a fixed state so the real summary logic still runs.
 */
const holder = vi.hoisted(() => ({
  state: {} as Record<string, unknown>,
  selectProject: vi.fn(),
  now: Date.parse('2026-11-28T10:07:30.000Z'),
}));

vi.mock('../../src/store', () => ({
  useDashboard: (selector: (state: unknown) => unknown) => selector(holder.state),
}));

// Freeze the age clock so the card value can be asserted exactly.
vi.mock('../../src/screens/settings/useNow', () => ({
  useNow: () => holder.now,
}));

let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  holder.selectProject.mockReset();
  holder.state = {
    snapshot: snapshot(),
    projectId: null,
    privacyMode: false,
    selectProject: holder.selectProject,
  };
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
});

function measured<T>(value: T | null, quality: Quality = 'exact'): Measured<T> {
  return { value, quality };
}

function project(id: string, name: string): Project {
  return { id, name, provenance: { quality: 'exact', method: 'reported' } };
}

function agent(
  id: string,
  status: AgentInstance['status'],
  overrides: Partial<AgentInstance> = {},
): AgentInstance {
  return {
    id,
    workSessionId: 'ws1',
    connectionId: 'mock:demo',
    name: `Agent ${id}`,
    runtimeSessionIds: [],
    parentAgentId: null,
    status,
    statusProvenance: { quality: 'exact', method: 'reported' },
    lastObservedAt: '2026-11-28T10:04:00.000Z',
    ...overrides,
  };
}

function projectRollup(id: string, tokens: number | null, quality: Quality): MetricRollup {
  const unavailable = measured<number>(null, 'unavailable');
  return {
    scope: { kind: 'project', id },
    inputTokens: unavailable,
    outputTokens: unavailable,
    totalTokens: measured(tokens, quality),
    cacheReadTokens: unavailable,
    cacheWriteTokens: unavailable,
    reasoningTokens: unavailable,
    tokensPerSecond: unavailable,
    firstTokenLatencyMs: unavailable,
    responseDurationMs: unavailable,
    contextUsedTokens: unavailable,
    contextMaxTokens: unavailable,
    quotaUsedPercent: unavailable,
    cost: measured<{ amount: number; currency: string }>(null, 'unavailable'),
    requests: unavailable,
    errors: unavailable,
    retries: unavailable,
    activeAgents: measured(1, 'derived'),
  };
}

function statusEvent(index: number, agentId: string, projectId: string): NormalizedEvent {
  return {
    eventId: `event:${index}`,
    schemaVersion: 1,
    type: 'agent.status',
    source: {
      integrationId: 'mock',
      sourceVersion: '1',
      connectionId: 'mock:demo',
      sourceSessionId: null,
      method: 'synthetic',
    },
    observedTimestamp: '2026-11-28T10:04:00.000Z',
    sourceTimestamp: '2026-11-28T10:04:00.000Z',
    severity: 'info',
    quality: 'exact',
    containsSensitiveContent: false,
    workSessionId: 'ws1',
    projectId,
    agentId,
    hostSequence: index,
    payload: {
      status: 'active',
      statusProvenance: { quality: 'exact', method: 'reported' },
    },
  } as unknown as NormalizedEvent;
}

function snapshot(overrides: Partial<DashboardSnapshot> = {}): DashboardSnapshot {
  return {
    schemaVersion: 1,
    mode: 'demo',
    asOf: '2026-11-28T10:05:00.000Z',
    throughHostSequence: 10,
    workSession: {
      id: 'ws1',
      startedAt: '2026-11-28T09:00:00.000Z',
      status: 'active',
      captureContent: false,
      retainAnonymousAggregates: false,
    },
    integrations: [],
    connections: [],
    projects: [project('p1', 'Alpha app'), project('p2', 'Beta service')],
    runtimeSessions: [],
    agents: [
      // Reported idle but effectively active: the effective status wins.
      agent('a1', 'idle', {
        projectId: 'p1', effectiveStatus: 'active', lastObservedAt: '2026-11-28T10:04:00.000Z',
      }),
      // Reported active but effectively completed: historical, not live.
      agent('a2', 'active', {
        projectId: 'p1', effectiveStatus: 'completed', lastObservedAt: '2026-11-28T10:03:00.000Z',
      }),
      agent('a3', 'blocked', { projectId: 'p2', lastObservedAt: null }),
    ],
    groups: [],
    panels: [],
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

describe('project summaries', () => {
  it('counts live agents by effective status and reports the newest observation age', () => {
    const summaries = projectSummaries(snapshot());
    expect(summaries.map((entry) => [entry.project.id, entry.liveAgents]))
      .toEqual([['p1', 1], ['p2', 1]]);
    expect(summaries[0]?.lastObservedAt).toBe('2026-11-28T10:04:00.000Z');
    expect(summaries[1]?.lastObservedAt).toBeNull();
  });

  it('shows tokens only when they are reported and never treats an estimate as present', () => {
    const summaries = projectSummaries(snapshot({
      rollups: [
        projectRollup('p1', 4200, 'exact'),
        projectRollup('p2', 9900, 'estimated'),
      ],
    }));
    expect(summaries[0]?.tokens).toEqual({ value: 4200, quality: 'exact' });
    expect(summaries[1]?.tokens).toBeNull();

    const missing = projectSummaries(snapshot({ rollups: [projectRollup('p1', null, 'unavailable')] }));
    expect(missing[0]?.tokens).toBeNull();
  });

  it('labels the age as the last observation, not invented activity', () => {
    // `lastObservedAt` is when the host observed its last event, not a source activity
    // time, so the card must not present it as "last activity".
    const html = renderToStaticMarkup(<ProjectsOverview />);
    expect(html).toContain('last observed');
    expect(html).not.toContain('last activity');
  });

  it('renders the age from the newest observation and an em dash when none was observed', () => {
    // Frozen clock: 10:07:30 against p1's newest 10:04 is 3m. Using the older
    // 10:03 observation (a2) or a constant would render a different value.
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() => {
      root?.render(<ProjectsOverview />);
    });
    const cards = [...(container?.querySelectorAll<HTMLButtonElement>('button.project-card') ?? [])];
    const card = (name: string): HTMLButtonElement | undefined =>
      cards.find((candidate) => candidate.textContent?.includes(name));
    const ageValue = (name: string): Element | null | undefined =>
      card(name)?.querySelectorAll('.project-card-stat')[1]?.querySelector('.project-card-value');

    expect(ageValue('Alpha app')?.textContent).toBe('3m ago');
    expect(ageValue('Alpha app')?.getAttribute('data-unknown')).toBeNull();
    expect(ageValue('Beta service')?.textContent).toBe('—');
    expect(ageValue('Beta service')?.getAttribute('data-unknown')).toBe('true');
  });

  it('labels the token rollup as session usage, never as today', () => {
    // The host project rollup resets with the WorkSession; a session spanning days
    // would make a "today" label a false claim.
    holder.state = {
      ...holder.state,
      snapshot: snapshot({ rollups: [projectRollup('p1', 4200, 'exact')] }),
    };
    const html = renderToStaticMarkup(<ProjectsOverview />);
    expect(html).toContain('session tokens');
    expect(html).not.toContain('tokens today');
  });

  it('renders a project card with live count, age, tokens and the derived quality marker', () => {
    holder.state = {
      ...holder.state,
      snapshot: snapshot({
        rollups: [projectRollup('p1', 4200, 'derived'), projectRollup('p2', 9900, 'estimated')],
      }),
    };
    const html = renderToStaticMarkup(<ProjectsOverview />);
    expect(html).toContain('Alpha app');
    expect(html).toContain('4.2K');
    expect(html).toContain('data-quality="derived"');
    expect(html).not.toContain('9.9K');
    expect(html).not.toContain('data-quality="estimated"');
  });
});

describe('project filtering', () => {
  it('tapping a project filters the agents view and tapping it again clears the filter', () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() => {
      root?.render(<ProjectsOverview />);
    });

    const cards = container.querySelectorAll<HTMLButtonElement>('button.project-card');
    expect(cards).toHaveLength(2);
    act(() => cards[0]?.click());
    expect(holder.selectProject).toHaveBeenLastCalledWith('p1');

    holder.state = { ...holder.state, projectId: 'p1' };
    act(() => {
      root?.render(<ProjectsOverview />);
    });
    act(() => container?.querySelector<HTMLButtonElement>('button.project-card')?.click());
    expect(holder.selectProject).toHaveBeenLastCalledWith(null);

    act(() => container?.querySelector<HTMLButtonElement>('button.project-filter-all')?.click());
    expect(holder.selectProject).toHaveBeenLastCalledWith(null);
  });

  it('scopes agents and groups to the selected project', () => {
    const groups: AgentGroup[] = [
      { id: 'group:a1', name: 'Alpha team', agentIds: ['a1', 'a3'], runtimeSessionIds: [] },
      { id: 'group:a3', name: 'Beta team', agentIds: ['a3'], runtimeSessionIds: [] },
    ];
    const scoped = scopeSnapshotToProject(snapshot({ groups }), 'p1');
    expect(scoped.agents.map((entry) => entry.id)).toEqual(['a1', 'a2']);
    expect(scoped.groups).toEqual([
      { id: 'group:a1', name: 'Alpha team', agentIds: ['a1'], runtimeSessionIds: [] },
    ]);
    expect(scopeSnapshotToProject(snapshot({ groups }), null).agents).toHaveLength(3);
  });

  it('drops panels pinned to agents and groups outside the selected project', () => {
    const panels: DashboardPanel[] = [
      { id: 'pin-1', slot: 1, target: { kind: 'agent', id: 'a1' } },
      { id: 'pin-2', slot: 2, target: { kind: 'agent', id: 'a3' } },
      { id: 'pin-3', slot: 3, target: { kind: 'group', id: 'group:a1' } },
    ];
    const groups: AgentGroup[] = [
      { id: 'group:a1', name: 'Alpha team', agentIds: ['a1'], runtimeSessionIds: [] },
    ];
    const scoped = scopeSnapshotToProject(snapshot({ groups, panels }), 'p2');
    expect(scoped.panels.map((panel) => panel.id)).toEqual(['pin-2']);
  });

  it('shows only the selected project in the timeline strip', () => {
    holder.state = {
      ...holder.state,
      projectId: 'p2',
      events: [statusEvent(1, 'a1', 'p1'), statusEvent(2, 'a3', 'p2')],
      connection: 'connected',
    };
    const html = renderToStaticMarkup(<TimelineStrip />);
    expect(html).toContain('Agent a3');
    expect(html).not.toContain('Agent a1');
  });

  it('shows the project strip above the agent panels and filters those panels', async () => {
    // uPlot touches matchMedia on import; jsdom does not provide it.
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    const { Overview } = await import('../../src/screens/overview');

    holder.state = {
      ...holder.state,
      configuredPanels: null,
      events: [],
      samples: [],
      series: {},
      connection: 'connected',
    };
    const all = renderToStaticMarkup(<Overview />);
    expect(all).toContain('aria-label="Projects"');
    expect(all.indexOf('aria-label="Projects"')).toBeLessThan(all.indexOf('aria-label="Monitoring panels"'));

    holder.state = { ...holder.state, projectId: 'p2' };
    const filtered = renderToStaticMarkup(<Overview />);
    expect(filtered).toContain('aria-label="Agent Agent a3"');
    expect(filtered).not.toContain('aria-label="Agent Agent a1"');
  });
});
