// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  AgentInstance, DashboardSnapshot, Measured, MetricRollup, Quality,
} from '@aidash/contracts';
import { METRIC_NAMES, seriesKey } from '../src/store/metrics';
import { StatRow } from '../src/screens/overview/StatRow';
import { Performance } from '../src/screens/performance';
import { Workflow } from '../src/screens/workflow';

// uPlot reads matchMedia at import time; jsdom has none.
vi.hoisted(() => Object.defineProperty(window, 'matchMedia', { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }) }));

/** All three screens subscribe through `useDashboard`; this fixed store feeds them. */
const holder = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));

vi.mock('../src/store', () => ({
  useDashboard: (selector: (state: unknown) => unknown) => selector(holder.state),
}));

const WORK_SESSION = {
  id: 'ws1',
  startedAt: '2026-11-28T09:00:00.000Z',
  status: 'active' as const,
  captureContent: false,
  retainAnonymousAggregates: false,
};

function measured(value: number | null, quality: Quality = 'exact'): Measured<number> {
  return { value, quality };
}

function agent(id: string): AgentInstance {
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
  };
}

function rollup(overrides: Partial<MetricRollup>): MetricRollup {
  const unavailable = measured(null, 'unavailable');
  return {
    scope: { kind: 'agent', id: 'a1' },
    inputTokens: unavailable,
    outputTokens: unavailable,
    totalTokens: unavailable,
    cacheReadTokens: unavailable,
    cacheWriteTokens: unavailable,
    reasoningTokens: unavailable,
    tokensPerSecond: unavailable,
    firstTokenLatencyMs: unavailable,
    responseDurationMs: unavailable,
    contextUsedTokens: unavailable,
    contextMaxTokens: unavailable,
    quotaUsedPercent: unavailable,
    cost: { value: null, quality: 'unavailable' },
    requests: unavailable,
    errors: unavailable,
    retries: unavailable,
    activeAgents: unavailable,
    ...overrides,
  };
}

function snapshot(overrides: Partial<DashboardSnapshot> = {}): DashboardSnapshot {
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
    agents: [agent('a1')],
    groups: [],
    panels: [],
    tasks: [],
    worktrees: [],
    alerts: [],
    notes: [],
    rollups: [
      // A rollup rate that disagrees with the series: the trailing-minute mean must win.
      rollup({ scope: { kind: 'workSession', id: 'ws1' }, tokensPerSecond: measured(9_999) }),
    ],
    samples: [],
    recentEvents: [],
    ...overrides,
  };
}

const T = Date.UTC(2026, 10, 28, 10, 0, 59);

/** Two one-second buckets summing to 3,000 tokens over a 1 s covered span: 3,000 t/s. */
const STATE: Record<string, unknown> = {
  snapshot: snapshot(),
  series: {
    [seriesKey('workSession', 'ws1', METRIC_NAMES.tokensPerSecond)]: [
      { t: T - 2_000, v: 1_200 },
      { t: T - 1_000, v: 1_800 },
    ],
  },
  events: [],
  samples: [],
  connection: 'connected',
  privacyMode: false,
  projectId: null,
  hasGap: false,
  gapGeneration: 0,
};

/** Text of the first `.stat-value` after a tile whose label renders as `>label<`. */
function tileValue(html: string, label: string): string {
  const marker = `>${label}<`;
  const start = html.indexOf(marker);
  if (start < 0) return '';
  const after = html.slice(start + marker.length);
  const match = after.match(/<div class="stat-value">([\s\S]*?)<\/div>/);
  if (!match || match[1] === undefined) return '';
  return match[1].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

describe('work session tokens per second', () => {
  it('renders the same last-minute mean on Overview, Performance and Workflow', () => {
    holder.state = STATE;

    const overview = tileValue(renderToStaticMarkup(<StatRow />), 'Tokens/s');
    const performance = tileValue(renderToStaticMarkup(<Performance />), 'Avg tokens/s');
    const workflow = tileValue(renderToStaticMarkup(<Workflow />), 'Avg tokens/s');

    expect(overview).toBe('3K t/s');
    expect(performance).toBe('3K t/s');
    expect(workflow).toBe('3K t/s');
  });

  it('falls back to the same WorkSession rollup only when the series is empty', () => {
    holder.state = { ...STATE, series: {} };

    expect(tileValue(renderToStaticMarkup(<StatRow />), 'Tokens/s')).toBe('10K t/s');
    expect(tileValue(renderToStaticMarkup(<Performance />), 'Avg tokens/s')).toBe('10K t/s');
    expect(tileValue(renderToStaticMarkup(<Workflow />), 'Avg tokens/s')).toBe('10K t/s');
  });
});
