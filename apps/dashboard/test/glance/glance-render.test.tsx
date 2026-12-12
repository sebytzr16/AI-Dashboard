import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentInstance, Alert, DashboardSnapshot } from '@aidash/contracts';
import { Glance } from '../../src/screens/glance';

/**
 * Server rendering cannot seed a zustand store, so this suite swaps the hook for a
 * fixed store state and still exercises the real screen and glance selectors.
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

function agent(id: string, status: AgentInstance['status'], overrides: Partial<AgentInstance> = {}): AgentInstance {
  return {
    id,
    workSessionId: 'ws1',
    connectionId: 'connection:1',
    name: `Agent ${id}`,
    runtimeSessionIds: [],
    parentAgentId: null,
    status,
    statusProvenance: { quality: 'exact', method: 'reported' },
    lastObservedAt: '2026-11-28T09:59:00.000Z',
    ...overrides,
  };
}

const ALERT: Alert = {
  id: 'alert:1',
  ruleId: 'rule:stall',
  title: 'Worker stopped responding',
  severity: 'critical',
  state: 'active',
  raisedAt: '2026-11-28T09:58:00.000Z',
  acknowledged: false,
  suppressed: false,
  workSessionId: 'ws1',
};

describe('glance screen', () => {
  it('shows large running, waiting, failed and done counts plus the urgent item', () => {
    holder.state = {
      snapshot: makeSnapshot({
        agents: [
          agent('a1', 'active'),
          agent('a2', 'active'),
          agent('a3', 'awaiting_tool'),
          agent('a4', 'failed'),
          agent('a5', 'completed'),
          agent('a6', 'completed'),
          agent('a7', 'completed'),
          agent('a8', 'unknown'),
        ],
        alerts: [ALERT],
      }),
      connection: 'connected',
      privacyMode: false,
    };

    const html = renderToStaticMarkup(<Glance />);

    expect(html).toContain('Running');
    expect(html).toContain('Waiting');
    expect(html).toContain('Failed');
    expect(html).toContain('Done');
    expect(html).toContain('aria-label="Running: 2"');
    expect(html).toContain('aria-label="Waiting: 1"');
    expect(html).toContain('aria-label="Failed: 1"');
    expect(html).toContain('aria-label="Done: 3"');
    expect(html).toContain('Needs attention');
    expect(html).toContain('Worker stopped responding');
    // Unknown states are surfaced separately, never folded into a known count.
    expect(html).toContain('unknown or stale state');
  });

  it('does not claim all clear while agents are in an unknown state', () => {
    holder.state = {
      snapshot: makeSnapshot({ agents: [agent('a1', 'unknown')] }),
      connection: 'connected',
      privacyMode: false,
    };

    const html = renderToStaticMarkup(<Glance />);

    expect(html).not.toContain('All clear');
    expect(html).not.toContain('Nothing urgent right now');
    expect(html).toContain('Urgency unknown');
  });

  it('renders unknown counts as an em dash before the first snapshot, never zero', () => {
    holder.state = { snapshot: null, connection: 'connecting', privacyMode: false };
    const html = renderToStaticMarkup(<Glance />);
    expect(html).toContain('—');
    expect(html).not.toMatch(/aria-label="Running: 0"/);
    expect(html).toContain('Waiting for the host');
    // No data means the fleet state is unknown, not healthy.
    expect(html).not.toContain('All clear');
    expect(html).not.toContain('Nothing urgent right now');
    expect(html).toContain('Waiting for data');
  });

  it('does not claim all clear while the host is offline', () => {
    holder.state = {
      snapshot: makeSnapshot({ agents: [agent('a1', 'active')] }),
      connection: 'disconnected',
      hasGap: false,
      privacyMode: false,
    };

    const html = renderToStaticMarkup(<Glance />);

    expect(html).not.toContain('All clear');
    expect(html).not.toContain('Nothing urgent right now');
    expect(html).toContain('Urgency unknown');
    expect(html).toContain('Host offline');
  });

  it('does not claim all clear after a stream gap', () => {
    holder.state = {
      snapshot: makeSnapshot({ agents: [agent('a1', 'active')] }),
      connection: 'connected',
      hasGap: true,
      privacyMode: false,
    };

    const html = renderToStaticMarkup(<Glance />);

    expect(html).not.toContain('All clear');
    expect(html).toContain('Urgency unknown');
    expect(html).toContain('Stream gap');
  });
});
