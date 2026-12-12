import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentGroup, AgentInstance, DashboardSnapshot, Measured, MetricRollup, Quality } from '@aidash/contracts';
import { GroupPanel } from '../../src/screens/overview/GroupPanel';
import { AgentPanel } from '../../src/screens/overview/AgentPanel';
import { StatRow } from '../../src/screens/overview/StatRow';
import { Overview } from '../../src/screens/overview';
import {
  GROUP_FALLBACK_ROWS, groupRowsForTable,
} from '../../src/screens/overview/helpers';

/**
 * Same fixed-store approach as overview-render.test.tsx: server rendering cannot
 * seed zustand, so the hook is swapped for a fixed state and the real selectors
 * and widgets still run.
 */
const holder = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));

vi.mock('../../src/store', () => ({
  useDashboard: (selector: (state: unknown) => unknown) => selector(holder.state),
}));

const overviewCss = readFileSync(new URL('../../src/screens/overview/overview.css', import.meta.url), 'utf8');
const sharedOverviewCss = readFileSync(new URL('../../src/styles/overview.css', import.meta.url), 'utf8');

/** Whole `@media (min-width: Npx)` block, braces included, or '' if absent. */
function mediaBlock(minWidth: number): string {
  const marker = `@media (min-width: ${minWidth}px)`;
  const start = overviewCss.indexOf(marker);
  if (start === -1) return '';
  const open = overviewCss.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < overviewCss.length; index += 1) {
    if (overviewCss[index] === '{') depth += 1;
    if (overviewCss[index] === '}') {
      depth -= 1;
      if (depth === 0) return overviewCss.slice(start, index + 1);
    }
  }
  return overviewCss.slice(start);
}

const WORK_SESSION = {
  id: 'ws1',
  startedAt: '2026-11-28T09:00:00.000Z',
  status: 'active' as const,
  captureContent: false,
  retainAnonymousAggregates: false,
};

function measured<T>(value: T | null, quality: Quality = 'exact'): Measured<T> {
  return { value, quality };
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
    connectionId: 'mock:demo',
    name: `Agent ${id}`,
    runtimeSessionIds: [],
    parentAgentId,
    status,
    statusProvenance: { quality: 'exact', method: 'reported' },
    lastObservedAt: '2026-11-28T09:59:00.000Z',
  };
}

function agentRollup(id: string, tokens: number | null): MetricRollup {
  const unavailable = measured<number>(null, 'unavailable');
  return {
    scope: { kind: 'agent', id },
    inputTokens: unavailable,
    outputTokens: unavailable,
    totalTokens: measured(tokens, tokens === null ? 'unavailable' : 'exact'),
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
    activeAgents: measured(2, 'derived'),
  };
}

function storeState(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    snapshot: snapshot({ agents: [agent('a1', 'active')] }),
    configuredPanels: null,
    events: [],
    samples: [],
    series: {},
    connection: 'connected',
    privacyMode: false,
    ...overrides,
  };
}

describe('fit-to-viewport root', () => {
  it('renders the overview root with the fit class and no page scrolling', () => {
    holder.state = storeState();
    const html = renderToStaticMarkup(<Overview />);
    expect(html).toContain('class="page overview-fit"');
    expect(overviewCss).toMatch(/\.page\.overview-fit\s*\{[^}]*display: grid/);
    expect(overviewCss).toMatch(/\.page\.overview-fit\s*\{[^}]*height: var\(--overview-height/);
    expect(overviewCss).toMatch(/\.page\.overview-fit\s*\{[^}]*overflow: hidden/);
  });

  it('uses size containers for agent and group panels', () => {
    expect(overviewCss).toMatch(/\.page\.overview-fit \.agent-panel,\s*\.page\.overview-fit \.group-panel \{[\s\S]*?container-type: size/);
  });

  it('grows the panel body and the full-width agent chart into the cell so there is no dead space', () => {
    // Without a growing body the chart stopped at its 60 px minimum and left the
    // bottom of tall single-agent cells empty.
    expect(overviewCss).toMatch(/\.page\.overview-fit \.panel-body \{[^}]*flex: 1 1 auto/);
    expect(overviewCss).toMatch(/\.page\.overview-fit \.agent-panel \.agent-chart \{[^}]*flex: 1 1 auto/);
    expect(overviewCss).toMatch(/\.page\.overview-fit \.agent-panel \.agent-chart \{[^}]*min-height: 60px/);
    // The header row keeps its content size; only the chart takes the leftover height.
    expect(overviewCss).toMatch(/\.page\.overview-fit \.agent-panel \.agent-metrics \{[^}]*flex: 0 0 auto/);
  });

  it('spans filled panels when fewer than four are configured', () => {
    expect(overviewCss).toMatch(/\.page\.overview-fit > \.overview-panels\[data-filled="1"\] > \.panel/);
    expect(overviewCss).toMatch(/\.page\.overview-fit > \.overview-panels\[data-filled="2"\] > \.add-panel/);
  });

  it('does not count panel kinds the screen cannot render as filled', () => {
    // A configured project/connection/runtimeSession target is not rendered, so it
    // must not claim a filled cell; the agent auto-fills a free slot beside it.
    holder.state = storeState({
      snapshot: snapshot({ agents: [agent('a1', 'active')] }),
      configuredPanels: [
        { id: 'panel:1', slot: 1, target: { kind: 'project', id: 'project:1' } },
        { id: 'panel:2', slot: 2, target: null },
        { id: 'panel:3', slot: 3, target: null },
        { id: 'panel:4', slot: 4, target: null },
      ],
    });
    const html = renderToStaticMarkup(<Overview />);
    expect(html).toContain('class="overview-panels" aria-label="Monitoring panels" data-filled="1"');
    expect((html.match(/class="add-panel"/g) ?? [])).toHaveLength(1);
  });
});

describe('landscape body row', () => {
  it('puts the timeline in the right-hand column beside the panels at tablet width', () => {
    const landscape = mediaBlock(1100);
    expect(landscape).toMatch(/grid-template-columns:\s*minmax\(0, 1fr\) minmax\(280px, 340px\)/);
    expect(landscape).toMatch(/grid-template-rows:\s*auto auto minmax\(0, 1fr\) auto/);
    // KPI and projects rows span both columns; panels sit left of the timeline.
    expect(landscape).toMatch(/grid-template-areas:\s*"stats stats"\s*"projects projects"\s*"panels timeline"/);
  });

  it('assigns panels and the timeline to those body-row areas', () => {
    expect(overviewCss).toMatch(/\.page\.overview-fit > \.overview-panels \{[^}]*grid-area: panels/);
    expect(overviewCss).toMatch(/\.page\.overview-fit \.overview-timeline \{[^}]*grid-area: timeline/);
    // FIT-3 regression: a later grid-row/grid-column on the strip moved it under
    // the panels into an implicit row and squeezed every panel cell.
    expect(overviewCss).not.toMatch(/\.overview-timeline[^{}]*\{[^}]*grid-(row|column):/);
  });

  it('keeps the portrait default stacking the strip under the panels', () => {
    expect(overviewCss).toMatch(
      /\.page\.overview-fit \{[^}]*grid-template-areas:\s*"stats"\s*"projects"\s*"panels"\s*"finished"\s*"timeline"/,
    );
  });
});

describe('compact KPI tiles', () => {
  it('renders all six tiles in compact mode', () => {
    holder.state = storeState({
      snapshot: snapshot({
        agents: [agent('a1', 'active'), agent('a2', 'idle')],
        rollups: [agentRollup('a1', 4000), agentRollup('a2', null)],
      }),
    });
    const html = renderToStaticMarkup(<StatRow compact />);
    expect((html.match(/class="stat-tile"/g) ?? [])).toHaveLength(6);
    expect((html.match(/data-compact="true"/g) ?? [])).toHaveLength(6);
  });

  it('keeps the default tile density for other screens', () => {
    holder.state = storeState();
    expect(renderToStaticMarkup(<StatRow />)).not.toContain('data-compact');
  });

  it('lets the compact sparkline fill the free right part of the tile', () => {
    const base = Date.UTC(2026, 10, 28, 10, 0, 0);
    holder.state = storeState({
      series: {
        'totalTokens|workSession:ws1': [{ t: base + 1000, v: 1000 }, { t: base + 2000, v: 5000 }],
        'tokensPerSecond|workSession:ws1': [{ t: base + 1000, v: 4 }, { t: base + 2000, v: 9 }],
      },
    });
    const html = renderToStaticMarkup(<StatRow compact />);
    // The old fixed 56x28 box squeezed the trend into an unreadable strip.
    expect((html.match(/height="38"/g) ?? [])).toHaveLength(2);
    expect(html).not.toContain('width="56"');
    expect(overviewCss).toMatch(/\.stat-tile\[data-compact="true"\] \.stat-spark \{[^}]*width: 100%/);
    expect(overviewCss).toMatch(/\.stat-spark svg,[^}]*width: 100%;\s*height: 38px;/);
  });
});

describe('agent panel card layout', () => {
  it('renders the configured role chip next to the agent name', () => {
    holder.state = storeState({
      agentRoles: { claude: 'orchestrator' },
      snapshot: snapshot({
        agents: [agent('a1', 'active')],
        connections: [{
          id: 'mock:demo',
          integrationId: 'claude',
          label: 'Claude Code',
          health: { status: 'healthy', lastEventAt: null },
        }],
      }),
    });
    const html = renderToStaticMarkup(<AgentPanel agentId="a1" />);
    expect(html).toContain('class="tag agent-role-chip"');
    expect(html).toContain('data-tone="iris"');
    expect(html).toContain('>Orchestrator<');
  });

  it('renders a subagent as the neutral Subagent chip', () => {
    holder.state = storeState({
      agentRoles: { claude: 'orchestrator' },
      snapshot: snapshot({ agents: [agent('a1', 'active'), agent('child', 'active', 'a1')] }),
    });
    const html = renderToStaticMarkup(<AgentPanel agentId="child" />);
    expect(html).toContain('>Subagent<');
    expect(html).toContain('data-tone="neutral"');
  });

  it('renders a compact metric header and puts the chart underneath at full width', () => {
    const base = Date.UTC(2026, 10, 28, 10, 0, 0);
    holder.state = storeState({
      snapshot: snapshot({ agents: [agent('a1', 'active')] }),
      series: {
        'tokensPerSecond|agent:a1': [{ t: base + 1000, v: 4 }, { t: base + 2000, v: 9 }],
      },
    });
    const html = renderToStaticMarkup(<AgentPanel agentId="a1" />);
    const metrics = html.indexOf('class="agent-metrics"');
    const chart = html.indexOf('class="agent-chart"');
    expect(metrics).toBeGreaterThan(-1);
    expect(chart).toBeGreaterThan(metrics);
    // The chart is a sibling of the metric header, not nested inside its first block.
    expect(html).toMatch(/<\/div><\/div><div class="agent-chart">/);
    expect(html).toContain('Tokens/s · last 1 min');
    expect(html).toContain('tokens per second, last minute');
  });
});

describe('group panel full-width table', () => {
  it('uses the whole card width instead of a side summary column', () => {
    expect(sharedOverviewCss).toMatch(/\.group-table \{[^}]*width: 100%/);
    expect(sharedOverviewCss).not.toMatch(/\.group-body \{ grid-template-columns/);
    expect(overviewCss).toMatch(/\.page\.overview-fit \.group-panel \.group-table \{[^}]*overflow: hidden/);
  });

  it('distributes the member columns so worktree names are not squeezed', () => {
    expect(sharedOverviewCss).toMatch(/grid-template-columns:[\s\S]*?minmax\(0, 1\.25fr\)[\s\S]*?minmax\(0, 1\.1fr\)/);
    expect(sharedOverviewCss).toMatch(/\.group-col-trend \.sparkline \{[^}]*width: 100%/);
  });
});

describe('group panel row adaptation', () => {
  const memberIds = ['w1', 'w2', 'w3', 'w4', 'w5', 'w6', 'w7', 'w8'];
  const groups: AgentGroup[] = [
    { id: 'group:wrapper', name: 'Worker group team', agentIds: memberIds, runtimeSessionIds: [] },
  ];

  it('shows the fallback row count until the panel can measure its table', () => {
    // Server rendering has no layout, so the panel starts from the historical
    // glance size and a real measurement takes over on the client.
    holder.state = storeState({
      snapshot: snapshot({
        agents: [agent('wrapper', 'active'), ...memberIds.map((id) => agent(id, 'active', 'wrapper'))],
        groups,
      }),
    });
    const html = renderToStaticMarkup(<GroupPanel groupId="group:wrapper" />);
    expect((html.match(/class="group-row"/g) ?? [])).toHaveLength(GROUP_FALLBACK_ROWS);
    expect(html).toContain(`+${memberIds.length - GROUP_FALLBACK_ROWS} more`);
  });

  it('fills the measured table area using the real row pitch', () => {
    // The old 70 px-per-row heuristic showed 3 rows for 250 px even though eight
    // ~30 px rows fit; the measured table area must show all members.
    expect(groupRowsForTable(250, 8, 30)).toBe(8);
    expect(groupRowsForTable(368, 8, 26)).toBe(8);
    // Hidden members still leave room for the "+N more" line.
    expect(groupRowsForTable(120, 8, 30)).toBe(3);
    expect(groupRowsForTable(120, 2, 30)).toBe(2);
    expect(groupRowsForTable(null, 8)).toBe(GROUP_FALLBACK_ROWS);
    expect(groupRowsForTable(0, 8)).toBe(GROUP_FALLBACK_ROWS);
    expect(groupRowsForTable(250, 0, 30)).toBe(0);
  });
});
