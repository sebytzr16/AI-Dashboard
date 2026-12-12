import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentInstance, Alert, DashboardSnapshot, Task } from '@aidash/contracts';
import { selectAlertItems, unacknowledgedAlertCount } from '../../src/app/alerts';
import { StatRow } from '../../src/screens/overview/StatRow';
import { Workflow } from '../../src/screens/workflow';

/** The cards subscribe through `useDashboard`; this fixed store feeds them. */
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

function alert(id: string): Alert {
  return {
    id,
    ruleId: 'adapter_health',
    title: 'Adapter degraded',
    severity: 'warning',
    state: 'active',
    raisedAt: '2026-11-28T09:55:00.000Z',
    acknowledged: false,
    suppressed: false,
    workSessionId: 'ws1',
  };
}

function agent(id: string, status: AgentInstance['status'], effectiveStatus?: AgentInstance['status']): AgentInstance {
  return {
    id,
    workSessionId: 'ws1',
    connectionId: 'connection:1',
    name: `Agent ${id}`,
    runtimeSessionIds: [],
    parentAgentId: null,
    status,
    ...(effectiveStatus === undefined ? {} : { effectiveStatus }),
    statusProvenance: { quality: 'exact', method: 'reported' },
    lastObservedAt: '2026-11-28T09:58:00.000Z',
  };
}

function task(id: string, status: Task['status']): Task {
  return { id, workSessionId: 'ws1', title: `Task ${id}`, status };
}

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

describe('alert count consistency', () => {
  const state = {
    snapshot: snapshot({
      alerts: [alert('alert:host')],
      agents: [
        agent('boom', 'failed'),
        agent('waiting', 'blocked'),
        agent('sleepy', 'active', 'stale'),
        agent('live', 'active'),
      ],
      tasks: [task('t-blocked', 'blocked'), task('t-failed', 'failed')],
    }),
    hasGap: true,
    gapGeneration: 1,
    privacyMode: false,
    series: {},
    events: [],
    samples: [],
    connection: 'connected',
    projectId: null,
  };

  it('feeds the header bell and both ALERTS cards from one selector', () => {
    const items = selectAlertItems(state);
    // host + failed agent + blocked agent + blocked task + failed task + gap
    expect(unacknowledgedAlertCount(items, new Set())).toBe(6);
    expect(items.some((item) => item.id.startsWith('derived:gap:'))).toBe(true);

    holder.state = state;
    expect(tileValue(renderToStaticMarkup(<StatRow />), 'Alerts')).toBe('6');
    expect(tileValue(renderToStaticMarkup(<Workflow />), 'Alerts')).toBe('6');
  });

  it('never derives a row for an agent whose effective status is stale', () => {
    const items = selectAlertItems(state);
    expect(items.some((item) => item.agentId === 'sleepy')).toBe(false);
  });

  it('keeps a blocked agent row after the projection marks it stale', () => {
    const items = selectAlertItems({
      snapshot: snapshot({ agents: [agent('blocked', 'blocked', 'stale')] }),
      privacyMode: false,
    });
    const row = items.find((item) => item.agentId === 'blocked');
    expect(row?.title).toBe('Agent blocked');
    expect(row?.id.startsWith('derived:agent_blocked:')).toBe(true);
  });
});
