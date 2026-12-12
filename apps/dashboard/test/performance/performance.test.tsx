import { beforeEach, describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  AgentInstance, DashboardSnapshot, Measured, MetricRollup, MetricSample, NormalizedEvent, Project,
} from '@aidash/contracts';
import { METRIC_NAMES, seriesKey } from '../../src/store/metrics';
import type { MetricPoint } from '../../src/store/metrics';
import { ContextOccupancyPanel, LatencyPanel, PerformanceKpiRow, QuotaPanel, ResourcesPanel } from '../../src/screens/performance/parts';
import { BarBreakdown } from '../../src/components/charts/BarBreakdown';
import {
  EMPTY_FILTERS, OTHERS_SERIES_ID, RATE_LABEL, SPEED_WINDOW_MS, contextRows, costSampleForScope, filterAgents, historyRetentionOn,
  latestResources, performanceTotals, projectOptionLabel, projectScopedAgents, quotaRows, rateMeasurement,
  scopedSeriesRate, selectResourceEvents, speedSeries, timingValues, uniqueSorted,
} from '../../src/screens/performance/helpers';
import { CHART_WINDOW_MS } from '../../src/store/metrics';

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

function resourceEvent(
  pid: number | null,
  observedTimestamp: string,
  quality: NormalizedEvent['quality'] = 'exact',
): NormalizedEvent<'process.resource'> {
  return {
    eventId: `event:resource:${pid ?? 'unknown'}:${observedTimestamp}`,
    schemaVersion: 1,
    type: 'process.resource',
    source: {
      integrationId: 'integration:1',
      sourceVersion: null,
      connectionId: 'connection:1',
      sourceSessionId: null,
      method: 'sampler',
    },
    observedTimestamp,
    severity: 'info',
    quality,
    containsSensitiveContent: false,
    workSessionId: 'ws1',
    payload: {
      ...(pid === null ? {} : { pid }),
      cpuPercent: 10,
      ramBytes: 1_048_576,
      gpuPercent: null,
      vramBytes: null,
    },
    hostSequence: 1,
  };
}

function statusEvent(sequence: number): NormalizedEvent<'agent.status'> {
  return {
    eventId: `event:status:${sequence}`,
    schemaVersion: 1,
    type: 'agent.status',
    source: {
      integrationId: 'integration:1',
      sourceVersion: null,
      connectionId: 'connection:1',
      sourceSessionId: null,
      method: 'synthetic',
    },
    observedTimestamp: '2026-11-28T09:59:00.000Z',
    severity: 'info',
    quality: 'exact',
    containsSensitiveContent: false,
    workSessionId: 'ws1',
    agentId: 'a1',
    payload: {
      status: 'active',
      statusProvenance: { quality: 'exact', method: 'reported' },
    },
    hostSequence: sequence,
  };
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

const agents = [
  agent('a1', { provider: 'anthropic', model: 'opus' }),
  agent('a2', { provider: 'openai', model: 'gpt' }),
];

const seriesIndex: Record<string, MetricPoint[]> = {
  [seriesKey('agent', 'a1', METRIC_NAMES.tokensPerSecond)]: [{ t: 1_000, v: 10 }, { t: 2_000, v: 12 }],
  [seriesKey('agent', 'a2', METRIC_NAMES.tokensPerSecond)]: [{ t: 1_000, v: 4 }, { t: 2_000, v: 5 }],
};

describe('performance filters', () => {
  it('changes the plotted series set when a provider chip is applied', () => {
    const all = filterAgents(agents, null, EMPTY_FILTERS);
    expect(speedSeries(all, seriesIndex, (_agent, index) => `Agent ${index}`).series.map((entry) => entry.id))
      .toEqual(['a1', 'a2']);

    const openai = filterAgents(agents, null, { ...EMPTY_FILTERS, provider: 'openai' });
    expect(speedSeries(openai, seriesIndex, (_agent, index) => `Agent ${index}`).series.map((entry) => entry.id))
      .toEqual(['a2']);
  });

  it('applies the global project filter before local chips', () => {
    const projectAgents = [
      agent('a1', { projectId: 'p1', provider: 'anthropic' }),
      agent('a2', { projectId: 'p2', provider: 'anthropic' }),
    ];
    expect(filterAgents(projectAgents, 'p2', EMPTY_FILTERS).map((entry) => entry.id)).toEqual(['a2']);
    expect(filterAgents(projectAgents, 'p2', { ...EMPTY_FILTERS, provider: 'openai' })).toEqual([]);
  });

  it('lists filter options once and sorted', () => {
    expect(uniqueSorted(['openai', 'anthropic', 'openai', null, undefined])).toEqual(['anthropic', 'openai']);
  });

  it('derives chip options from the project-scoped agent list', () => {
    const list = [
      agent('a1', { projectId: 'p1', provider: 'anthropic', model: 'opus' }),
      agent('a2', { projectId: 'p2', provider: 'openai', model: 'gpt' }),
    ];
    const scoped = projectScopedAgents(list, 'p2');
    expect(scoped.map((entry) => entry.id)).toEqual(['a2']);
    expect(uniqueSorted(scoped.map((entry) => entry.provider))).toEqual(['openai']);
    expect(uniqueSorted(scoped.map((entry) => entry.model))).toEqual(['gpt']);
  });
});

describe('speed series', () => {
  it('plots the same 1 minute window as every other chart', () => {
    expect(SPEED_WINDOW_MS).toBe(CHART_WINDOW_MS);
    expect(SPEED_WINDOW_MS).toBe(60 * 1000);
  });

  it('caps the chart at six series and folds the rest into Others', () => {
    const many = Array.from({ length: 8 }, (_, index) => agent(`a${index}`, { provider: 'p' }));
    const manySeries: Record<string, MetricPoint[]> = {};
    many.forEach((entry, index) => {
      manySeries[seriesKey('agent', entry.id, METRIC_NAMES.tokensPerSecond)] = [{ t: 1_000, v: index + 1 }];
    });
    const result = speedSeries(many, manySeries, (entry) => entry.name);
    expect(result.series).toHaveLength(6);
    expect(result.foldedCount).toBe(3);
    expect(result.series[5]?.id).toBe(OTHERS_SERIES_ID);
    expect(result.series[5]?.label).toBe('Others (3)');
  });

  it('folds a partial last row so a four-column grid stays complete', () => {
    const five = Array.from({ length: 5 }, (_, index) => agent(`s${index}`, { provider: 'p' }));
    const fiveSeries: Record<string, MetricPoint[]> = {};
    five.forEach((entry, index) => {
      fiveSeries[seriesKey('agent', entry.id, METRIC_NAMES.tokensPerSecond)] = [{ t: 1_000, v: index + 1 }];
    });
    const result = speedSeries(five, fiveSeries, (entry) => entry.name, { maxSeries: 8, columns: 4 });
    expect(result.series).toHaveLength(4);
    expect(result.series[3]?.id).toBe(OTHERS_SERIES_ID);
    expect(result.series[3]?.label).toBe('Others (2)');
  });
});

describe('scoped series rate', () => {
  const rateKey = (id: string) => seriesKey('agent', id, METRIC_NAMES.tokensPerSecond);

  it('refuses a partial sum when an in-scope agent has no series', () => {
    const index = { [rateKey('a1')]: [{ t: 2_000, v: 12 }] };
    expect(scopedSeriesRate(agents, index)).toEqual({ value: null, quality: 'unavailable' });
  });

  it('refuses a sum when a series has no sample inside the recent window', () => {
    const index = {
      [rateKey('a1')]: [{ t: 2_000_000, v: 12 }],
      [rateKey('a2')]: [{ t: 1_000_000, v: 5 }],
    };
    expect(scopedSeriesRate(agents, index)).toEqual({ value: null, quality: 'unavailable' });
  });

  it('refuses a sum when the latest samples are not in the same bucket', () => {
    const index = {
      [rateKey('a1')]: [{ t: 2_000_000, v: 12 }],
      [rateKey('a2')]: [{ t: 1_999_500, v: 5 }],
    };
    expect(scopedSeriesRate(agents, index)).toEqual({ value: null, quality: 'unavailable' });
  });

  it('sums the latest bucket only when every in-scope agent reports there', () => {
    const index = {
      [rateKey('a1')]: [{ t: 1_999_000, v: 9 }, { t: 2_000_000, v: 12 }],
      [rateKey('a2')]: [{ t: 2_000_000, v: 5 }],
    };
    expect(scopedSeriesRate(agents, index)).toEqual({ value: 17, quality: 'derived' });
  });

  it('returns unavailable without any in-scope agents', () => {
    expect(scopedSeriesRate([], {})).toEqual({ value: null, quality: 'unavailable' });
  });
});

describe('performance totals', () => {
  it('never reports an unknown aggregate as zero', () => {
    const snapshot = makeSnapshot({
      agents: [agents[0] as AgentInstance],
      rollups: [rollup('a1', { totalTokens: measured(null) })],
    });
    const totals = performanceTotals(snapshot, [agents[0] as AgentInstance], { ...EMPTY_FILTERS, provider: 'anthropic' }, null);
    expect(totals.total.value).toBeNull();
    expect(totals.total.quality).toBe('unavailable');
    expect(totals.cost.value).toBeNull();

    const html = renderToStaticMarkup(
      <PerformanceKpiRow totals={totals} rate={rateMeasurement(totals.rate, false)} />,
    );
    expect(html).toContain('—');
    expect(html).toContain('Error counts are not reported');
    expect(html).toContain('requests not reported');
    expect(html).not.toContain('0 requests');
  });

  it('marks an estimated cost with the est. badge', () => {
    const snapshot = makeSnapshot({
      agents: [agents[0] as AgentInstance],
      rollups: [rollup('a1', {
        totalTokens: measured(1_000),
        cost: { value: { amount: 1.25, currency: 'USD' }, quality: 'estimated' },
      })],
    });
    const totals = performanceTotals(snapshot, [agents[0] as AgentInstance], { ...EMPTY_FILTERS, provider: 'anthropic' }, null);
    const html = renderToStaticMarkup(
      <PerformanceKpiRow totals={totals} rate={rateMeasurement(totals.rate, false)} />,
    );
    expect(html).toContain('est.');
    expect(html).toContain('$1.25');
  });

  it('sources the est. cost KPI from the host cost sample when the rollup is unavailable', () => {
    const snapshot = makeSnapshot({
      agents: [agents[0] as AgentInstance],
      rollups: [rollup('a1', { totalTokens: measured(1_000) })],
    });
    const totals = performanceTotals(snapshot, [agents[0] as AgentInstance], EMPTY_FILTERS, null);
    expect(totals.cost.value).toBeNull();
    const html = renderToStaticMarkup(
      <PerformanceKpiRow totals={totals} rate="absent" costSample={costSample(1.5)} />,
    );
    expect(html).toContain('$1.50');
    expect(html).toContain('est.');
  });

  it('labels streaming versus average versus absent versus series throughput honestly', () => {
    expect(rateMeasurement({ value: 10, quality: 'exact' }, true)).toBe('streaming');
    expect(rateMeasurement({ value: 10, quality: 'exact' }, false)).toBe('average');
    expect(rateMeasurement({ value: 10, quality: 'derived' }, false, true)).toBe('series');
    expect(rateMeasurement({ value: null, quality: 'unavailable' }, true)).toBe('absent');
    expect(RATE_LABEL.series).toBe('Last 1 min');
  });
});

describe('performance scoping', () => {
  const project: Project = { id: 'p1', name: 'Alpha', provenance: { quality: 'exact', method: 'reported' } };

  function projectRollup(overrides: Partial<MetricRollup> = {}): MetricRollup {
    return { ...rollup('p1', overrides), scope: { kind: 'project', id: 'p1' } };
  }

  it('reads the host project rollup instead of double counting inclusive parents', () => {
    const parent = agent('parent', { projectId: 'p1', provider: 'anthropic' });
    const child = agent('child', { projectId: 'p1', provider: 'anthropic', parentAgentId: 'parent' });
    const snapshot = makeSnapshot({
      agents: [parent, child],
      projects: [project],
      rollups: [
        rollup('parent', { totalTokens: measured(300) }),
        rollup('child', { totalTokens: measured(100) }),
        projectRollup({ totalTokens: measured(200), tokensPerSecond: measured(7) }),
      ],
    });
    const totals = performanceTotals(snapshot, [parent, child], EMPTY_FILTERS, 'p1');
    expect(totals.total.value).toBe(200);
    expect(totals.rate.value).toBe(7);
  });

  it('keeps project totals unknown when the host project rollup is missing', () => {
    const only = agent('a1', { projectId: 'p1' });
    const snapshot = makeSnapshot({
      agents: [only],
      projects: [project],
      rollups: [rollup('a1', { totalTokens: measured(50) })],
    });
    const totals = performanceTotals(snapshot, [only], EMPTY_FILTERS, 'p1');
    expect(totals.total.value).toBeNull();
    expect(totals.total.quality).toBe('unavailable');
  });

  it('labels a filtered subset unknown when an in-scope agent has no rollup', () => {
    const snapshot = makeSnapshot({
      agents: [agents[0] as AgentInstance, agents[1] as AgentInstance],
      rollups: [rollup('a1', { totalTokens: measured(10) })],
    });
    const totals = performanceTotals(
      snapshot,
      [agents[0] as AgentInstance, agents[1] as AgentInstance],
      EMPTY_FILTERS,
      null,
    );
    expect(totals.total.value).toBeNull();
    expect(totals.total.quality).toBe('unavailable');
  });

  // The full-screen assertion for this case lives in performance-render.test.tsx:
  // zustand serves server renders from getInitialState(), so seeding the real store
  // through applySnapshot cannot reach the screen.
  it('does not borrow another project pseudonym for a missing project entry', () => {
    expect(projectOptionLabel('p1', [project], true)).toBe('Project 1');
    expect(projectOptionLabel('ghost', [project], true)).toBe('Hidden');
    expect(projectOptionLabel('ghost', [project], false)).toBe('ghost');
    const demoId = 'demo:founder:project:on-device-llm';
    expect(projectOptionLabel(demoId, [{ ...project, id: demoId, name: demoId }], false))
      .toBe('On Device LLM');
    expect(costSampleForScope(true, costSample(2))).toBeNull();
    expect(costSampleForScope(false, costSample(2))?.measurement.value).toBe(2);
  });
});

describe('context and quota panels data', () => {
  it('sorts known context first and leaves unknown rows blank', () => {
    const rows = contextRows(
      [agents[0] as AgentInstance, agents[1] as AgentInstance],
      [
        rollup('a1', { contextUsedTokens: measured(110_000), contextMaxTokens: measured(160_000) }),
        rollup('a2', { contextUsedTokens: measured(null), contextMaxTokens: measured(200_000) }),
      ],
    );
    expect(rows[0]?.agent.id).toBe('a1');
    expect(rows[0]?.context?.percent).toBeCloseTo(68.75, 2);
    expect(rows[1]?.context).toBeNull();
  });

  it('keeps known context bars and groups every unreported agent on one line', () => {
    const rows = contextRows(
      [agent('a1'), agent('a2'), agent('a3'), agent('a4')],
      [rollup('a1', { contextUsedTokens: measured(110_000), contextMaxTokens: measured(160_000) })],
    );
    const html = renderToStaticMarkup(
      <ContextOccupancyPanel rows={rows} nameOf={(entry) => entry.name} />,
    );
    expect(html).toContain('Agent a1');
    // Unknown agents no longer each take a two-line "Not available" row.
    expect(html).not.toContain('Not available');
    expect((html.match(/Not reported:/g) ?? [])).toHaveLength(1);
    expect(html).toContain('Agent a2, Agent a3, Agent a4');
  });

  it('keeps source-reported quotas with their quality and timestamp', () => {
    const rows = quotaRows(
      [agents[0] as AgentInstance, agents[1] as AgentInstance],
      [
        rollup('a1', {
          quotaUsedPercent: {
            value: 42,
            quality: 'estimated',
            note: 'Resets 12:00',
            asOf: '2026-11-28T09:58:00.000Z',
          },
        }),
        rollup('a2', { quotaUsedPercent: measured(null) }),
      ],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.percent).toBe(42);
    expect(rows[0]?.note).toBe('Resets 12:00');
    expect(rows[0]?.quality).toBe('estimated');
    expect(rows[0]?.asOf).toBe('2026-11-28T09:58:00.000Z');

    const html = renderToStaticMarkup(
      <QuotaPanel rows={rows} nameOf={(entry) => entry.name} />,
    );
    expect(html).toContain('est.');
    expect(html).toContain('as of ');
    expect(html).not.toContain('2026-11-28T09:58:00.000Z');
  });

  it('reads retention only from the snapshot WorkSession', () => {
    expect(historyRetentionOn(makeSnapshot())).toBe(false);
    expect(historyRetentionOn(makeSnapshot({
      workSession: { ...WORK_SESSION, retainAnonymousAggregates: true },
    }))).toBe(true);
    expect(historyRetentionOn(null)).toBe(false);
  });

  it('splits response duration and first-token timing per metric from rollups', () => {
    const values = timingValues(
      [
        rollup('a1', { responseDurationMs: measured(900) }),
        rollup('a2', { responseDurationMs: { value: 400, quality: 'derived' } }),
        rollup('a3', { responseDurationMs: measured(null) }),
      ],
      new Set(['a1', 'a2']),
    );
    expect(values.firstTokenMs).toEqual([]);
    expect(values.responseDurationMs).toEqual([900, 400]);

    const html = renderToStaticMarkup(
      <LatencyPanel firstTokenMs={values.firstTokenMs} responseDurationMs={values.responseDurationMs} />,
    );
    expect(html).toContain('400–900');
    expect(html).toContain('One value per agent, not a sample distribution');
    expect(html).not.toContain('Request duration samples');
    expect(html).toContain('first-token timing');
  });

  it('renders one compact muted line per timing metric the host does not emit', () => {
    const html = renderToStaticMarkup(
      <LatencyPanel firstTokenMs={[]} responseDurationMs={[]} />,
    );
    expect((html.match(/Not reported:/g) ?? [])).toHaveLength(2);
    expect(html).toContain('one latest duration per completed response');
    expect(html).toContain('first-token timing');
    // No icon + title + paragraph card for a metric that is simply absent.
    expect(html).not.toContain('empty-state');
  });

  it('renders compact one-line empty states for quotas and local resources', () => {
    const quota = renderToStaticMarkup(
      <QuotaPanel rows={[]} nameOf={(entry) => entry.name} />,
    );
    expect(quota).toContain('Not reported:');
    expect(quota).toContain('never infers them');
    expect(quota).not.toContain('empty-state');

    const resources = renderToStaticMarkup(<ResourcesPanel rows={[]} />);
    expect(resources).toContain('Not reported:');
    expect(resources).toContain('enable hardware sampling');
    expect(resources).not.toContain('empty-state');
  });
});

describe('resource events', () => {
  const now = Date.parse('2026-11-28T10:00:00.000Z');

  it('ranks rows by recency and keeps the host process when more than four PIDs exist', () => {
    const events = [
      resourceEvent(1, '2026-11-28T09:58:00.000Z'),
      resourceEvent(2, '2026-11-28T09:58:10.000Z'),
      resourceEvent(3, '2026-11-28T09:58:20.000Z'),
      resourceEvent(4, '2026-11-28T09:58:30.000Z'),
      resourceEvent(5, '2026-11-28T09:58:40.000Z'),
      resourceEvent(null, '2026-11-28T09:58:45.000Z'),
      resourceEvent(6, '2026-11-28T09:40:00.000Z'),
    ];
    const rows = latestResources(events, 4, undefined, now);
    expect(rows.map((row) => row.pid)).toEqual([null, 5, 4, 3]);
    expect(rows[0]?.key).toBe('process:unknown');
    expect(rows[0]?.observedTimestamp).toBe('2026-11-28T09:58:45.000Z');
  });

  it('re-evaluates freshness against the supplied clock, not the event batch', () => {
    const events = [resourceEvent(1, '2026-11-28T09:58:00.000Z')];
    expect(latestResources(events, 4, undefined, now)).toHaveLength(1);
    expect(latestResources(events, 4, undefined, now + 6 * 60 * 1000)).toHaveLength(0);
  });

  it('drops rows older than the freshness window and keeps event quality', () => {
    const events = [
      resourceEvent(7, '2026-11-28T09:59:30.000Z', 'derived'),
      resourceEvent(8, '2026-11-28T09:00:00.000Z'),
    ];
    const rows = latestResources(events, 4, undefined, now);
    expect(rows.map((row) => row.pid)).toEqual([7]);
    expect(rows[0]?.quality).toBe('derived');
  });

  it('keeps the resource selection identity when a batch carries no resource event', () => {
    const events = [resourceEvent(1, '2026-11-28T09:58:00.000Z')];
    const first = selectResourceEvents({ events });
    expect(first).toHaveLength(1);
    expect(selectResourceEvents({ events })).toBe(first);

    const withStatus = selectResourceEvents({ events: [...events, statusEvent(2)] });
    expect(withStatus).toBe(first);

    const next = selectResourceEvents({
      events: [...events, statusEvent(2), resourceEvent(2, '2026-11-28T09:59:00.000Z')],
    });
    expect(next).toHaveLength(2);
    expect(next).not.toBe(first);
  });
});

describe('bar breakdown', () => {
  it('renders unknown segments as an em dash and zero values as a zero-width bar', () => {
    const html = renderToStaticMarkup(
      <BarBreakdown
        label="Token segments"
        unit="tokens"
        items={[
          { label: 'Input', value: 0, display: '0' },
          { label: 'Cache read', value: null },
          { label: 'Output', value: 100, display: '100' },
        ]}
      />,
    );
    expect(html).toContain('Cache read');
    expect(html).toContain('—');
    expect(html).toContain('data-unknown="true"');
    expect(html).toContain('width:0%');
    expect(html).not.toContain('width:2%');
  });
});
