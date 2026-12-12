// @vitest-environment jsdom
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { act } from 'react-dom/test-utils';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type {
  AgentInstance, DashboardSnapshot, Measured, MetricRollup, MetricSample, Project,
} from '@aidash/contracts';
import { METRIC_NAMES, seriesKey } from '../../src/store/metrics';
import { Performance } from '../../src/screens/performance';

// uPlot reads matchMedia at import time; jsdom has none.
vi.hoisted(() => Object.defineProperty(window, 'matchMedia', { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }) }));

/**
 * `Performance` subscribes through `useDashboard`. Zustand answers server renders from
 * `getInitialState()`, so a store seeded with `applySnapshot` only ever reaches the
 * loading skeleton; this suite swaps the hook for the fixed store state the fixture
 * describes and still exercises the real selectors and panels.
 */
const holder = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));

vi.mock('../../src/store', () => ({
  useDashboard: (selector: (state: unknown) => unknown) => selector(holder.state),
}));

const WORK_SESSION = {
  id: 'ws1',
  startedAt: '2026-11-28T09:00:00.000Z',
  status: 'active' as const,
  captureContent: false,
  retainAnonymousAggregates: false,
};

const PROJECT: Project = { id: 'p1', name: 'Alpha', provenance: { quality: 'exact', method: 'reported' } };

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

function agent(id: string, overrides: Partial<AgentInstance> = {}): AgentInstance {
  return {
    id,
    workSessionId: 'ws1',
    connectionId: 'connection:1',
    name: `Agent ${id}`,
    runtimeSessionIds: [],
    parentAgentId: null,
    status: 'active',
    statusProvenance: { quality: 'exact', method: 'reported' },
    lastObservedAt: '2026-11-28T09:59:00.000Z',
    ...overrides,
  };
}

function measured(value: number | null): Measured<number> {
  return { value, quality: value === null ? 'unavailable' : 'exact' };
}

function rollup(scopeId: string, overrides: Partial<MetricRollup> = {}): MetricRollup {
  return {
    scope: { kind: 'agent', id: scopeId },
    inputTokens: measured(null),
    outputTokens: measured(null),
    totalTokens: measured(null),
    cacheReadTokens: measured(null),
    cacheWriteTokens: measured(null),
    reasoningTokens: measured(null),
    tokensPerSecond: measured(null),
    firstTokenLatencyMs: measured(null),
    responseDurationMs: measured(null),
    contextUsedTokens: measured(null),
    contextMaxTokens: measured(null),
    quotaUsedPercent: measured(null),
    cost: { value: null, quality: 'unavailable' },
    requests: measured(null),
    errors: measured(null),
    retries: measured(null),
    activeAgents: measured(null),
    ...overrides,
  };
}

function projectRollup(overrides: Partial<MetricRollup> = {}): MetricRollup {
  return { ...rollup('p1', overrides), scope: { kind: 'project', id: 'p1' } };
}

function costSample(amount: number): MetricSample {
  return {
    workSessionId: 'ws1',
    metric: METRIC_NAMES.cost,
    scope: { kind: 'workSession', id: 'ws1' },
    source: {
      integrationId: 'integration:1',
      sourceVersion: null,
      connectionId: 'connection:1',
      sourceSessionId: null,
      method: 'synthetic',
    },
    measurement: { value: amount, quality: 'estimated' },
    unit: 'currency',
    currency: 'USD',
    periodStart: '2026-11-28T10:00:00.000Z',
    periodEnd: '2026-11-28T10:00:00.000Z',
    mode: 'cumulative',
  };
}

/** Store state the screen actually reads: snapshot, samples, series and the scope. */
function storeState(projectId: string | null): Record<string, unknown> {
  return {
    snapshot: makeSnapshot({
      agents: [agent('a1', { projectId: 'p1' })],
      projects: [PROJECT],
      rollups: [
        rollup('a1', { totalTokens: measured(1000) }),
        projectRollup({ totalTokens: measured(1000) }),
      ],
    }),
    samples: [costSample(1.5)],
    series: {},
    events: [],
    projectId,
    privacyMode: false,
    connection: 'connected',
  };
}

describe('performance scoping render', () => {
  beforeAll(() => {
    // React 18 only enables act() when the test environment opts in.
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  it('suppresses the WorkSession cost estimate once the view is project scoped', () => {
    holder.state = storeState(null);
    const unscoped = renderToStaticMarkup(<Performance />);
    expect(unscoped).not.toContain('Loading performance');
    expect(unscoped).toContain('Token usage, throughput and context for the current WorkSession.');
    // One-row header: title, connection pill and subtitle share a single header block.
    expect(unscoped).toContain('page-header perf-header');
    expect(unscoped).toContain('perf-header-subtitle truncate');
    expect(unscoped).toContain('$1.50');
    // The filter card starts collapsed and keeps the one-line summary row visible.
    expect(unscoped).toContain('All providers · All models · All agents · All projects');
    expect(unscoped).toContain('aria-controls="perf-filter-detail"');
    // The detail is always mounted so the control resolves, but starts hidden.
    expect(unscoped).toContain('id="perf-filter-detail"');
    expect(unscoped).toMatch(/id="perf-filter-detail"[^>]*hidden=""/);
    expect((unscoped.match(/data-compact="true"/g) ?? [])).toHaveLength(8);

    holder.state = storeState('p1');
    const scoped = renderToStaticMarkup(<Performance />);
    expect(scoped).not.toContain('Loading performance');
    expect(scoped).toContain('Token usage, throughput and context for the current WorkSession.');
    expect(scoped).not.toContain('$1.50');
  });

  it('derives the Avg tokens/s tile from the last-minute mean of the WorkSession series', () => {
    holder.state = {
      ...storeState(null),
      series: {
        [seriesKey('workSession', 'ws1', METRIC_NAMES.tokensPerSecond)]: [
          { t: Date.now() - 2_000, v: 410 },
          { t: Date.now() - 1_000, v: 499 },
        ],
      },
    };

    const html = renderToStaticMarkup(<Performance />);
    // 909 tokens over the 1 s covered span, not the newest 499 bucket.
    expect(html).toContain('909');
    expect(html).not.toContain('>499<');
    expect(html).toContain('Last 1 min');
    expect(html).not.toContain('Per-completion average');
    expect(html).not.toContain('Absent');
  });

  it('does not present a partial series sum as the scoped rate', () => {
    holder.state = {
      ...storeState('p1'),
      snapshot: makeSnapshot({
        agents: [agent('a1', { projectId: 'p1' }), agent('a2', { projectId: 'p1' })],
        projects: [PROJECT],
        rollups: [projectRollup({ totalTokens: measured(777) })],
      }),
      series: {
        [seriesKey('agent', 'a1', METRIC_NAMES.tokensPerSecond)]: [{ t: Date.now() - 2_000, v: 333 }],
      },
    };

    const html = renderToStaticMarkup(<Performance />);
    expect(html).toContain('Absent');
    expect(html).not.toContain('Per-completion average');
  });

  it('shows the project display name with the raw id only in the chip title', async () => {
    holder.state = storeState(null);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    try {
      await act(async () => {
        root.render(<Performance />);
      });
      // The filter card starts collapsed, so the detail stays mounted but hidden.
      expect(container.querySelector<HTMLElement>('#perf-filter-detail')?.hasAttribute('hidden')).toBe(true);
      const toggle = container.querySelector<HTMLButtonElement>('.perf-summary-toggle');
      expect(toggle).not.toBeNull();
      await act(async () => {
        toggle?.click();
      });
      expect(container.querySelector<HTMLElement>('#perf-filter-detail')?.hasAttribute('hidden')).toBe(false);

      const projectGroup = container.querySelector('[aria-label="Filter by project"]');
      expect(projectGroup).not.toBeNull();
      const chip = Array.from(projectGroup?.querySelectorAll('.perf-chip') ?? [])
        .find((button) => button.textContent === PROJECT.name);
      expect(chip).not.toBeUndefined();
      expect(chip?.textContent).toBe(PROJECT.name);
      expect(chip?.getAttribute('title')).toBe(PROJECT.id);
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });
});
