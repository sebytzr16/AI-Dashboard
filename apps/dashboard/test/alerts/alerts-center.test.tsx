// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type {
  AgentInstance, Alert, DashboardSnapshot, Measured, Quality, Task,
} from '@aidash/contracts';
import { AlertsCenter } from '../../src/app/AlertsCenter';
import {
  acknowledgeAlertId, collectAlerts, readAcknowledgedAlertIds, resetAcknowledgedAlertsForTests,
  sortAlertItems, syncAcknowledgedSession, unacknowledgedAlertCount, useAcknowledgedAlerts,
} from '../../src/app/alerts';
import type { AlertItem } from '../../src/app/alerts';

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
    mode: 'live',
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

function alert(id: string, overrides: Partial<Alert> = {}): Alert {
  return {
    id,
    ruleId: 'possibly_stalled',
    title: 'Agent possibly stalled',
    summary: 'Known running state with no observable activity for 4 min.',
    severity: 'warning',
    state: 'active',
    raisedAt: '2026-11-28T09:55:00.000Z',
    acknowledged: false,
    suppressed: false,
    workSessionId: 'ws1',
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
    lastObservedAt: '2026-11-28T09:58:00.000Z',
    ...overrides,
  };
}

function task(id: string, status: Task['status'], overrides: Partial<Task> = {}): Task {
  return {
    id,
    workSessionId: 'ws1',
    title: `Task ${id}`,
    status,
    ...overrides,
  };
}

describe('collectAlerts', () => {
  it('lists active unattended alerts newest first and drops resolved or suppressed ones', () => {
    const items = collectAlerts(snapshot({
      alerts: [
        alert('alert:old', { raisedAt: '2026-11-28T09:50:00.000Z' }),
        alert('alert:new', { raisedAt: '2026-11-28T09:59:00.000Z' }),
        alert('alert:resolved', { state: 'resolved' }),
        alert('alert:suppressed', { suppressed: true }),
      ],
    }));
    expect(items.map((item) => item.id)).toEqual(['alert:new', 'alert:old']);
  });

  it('derives failed and blocked states, capacity drops and a stream gap with stable occurrence ids', () => {
    const snap = snapshot({
      capacity: { agentsDropped: 2, tasksDropped: 1 },
      agents: [agent('boom', 'failed'), agent('waiting', 'blocked')],
      tasks: [
        task('t-blocked', 'blocked', { blockingReason: 'Waiting on review' }),
        task('t-failed', 'failed'),
      ],
    });
    const items = collectAlerts(snap, { hasGap: true });

    expect(items.find((item) => item.agentId === 'boom')).toMatchObject({
      severity: 'critical',
      agentName: 'Agent boom',
    });
    expect(items.find((item) => item.agentId === 'waiting')).toMatchObject({ severity: 'warning' });
    expect(items.some((item) => item.id.startsWith('derived:agent_failed:ws1:boom'))).toBe(true);
    expect(items.some((item) => item.id.startsWith('derived:agent_blocked:ws1:waiting'))).toBe(true);
    expect(items.some((item) => item.id.startsWith('derived:task_blocked:ws1:t-blocked'))).toBe(true);
    expect(items.some((item) => item.id.startsWith('derived:task_failed:ws1:t-failed'))).toBe(true);
    expect(items.find((item) => item.id.startsWith('derived:task_blocked:ws1:t-blocked'))?.summary).toBe('Waiting on review');
    expect(items.find((item) => item.id.startsWith('derived:capacity:'))?.summary).toContain('2 agent observations');
    expect(items.some((item) => item.id.startsWith('derived:gap:'))).toBe(true);
    // Collecting again while the conditions persist keeps the same ids so an
    // acknowledgement stays attached to the same occurrence.
    expect(collectAlerts(snap, { hasGap: true }).map((item) => item.id).sort())
      .toEqual(items.map((item) => item.id).sort());
  });

  it('masks host-raised alert title and summary in privacy mode', () => {
    const items = collectAlerts(snapshot({ alerts: [alert('alert:host')] }), { privacyMode: true });
    expect(items[0]).toMatchObject({ title: 'Hidden', summary: 'Hidden' });
  });

  it('does not derive an alert row for a stale agent', () => {
    // A stale agent is a historic session from a previous day; the card already says so.
    const items = collectAlerts(snapshot({ agents: [agent('sleepy', 'stale')] }));
    expect(items).toEqual([]);
  });

  it('keeps failed and blocked rows after the agent goes stale', () => {
    const items = collectAlerts(snapshot({
      agents: [
        agent('waiting', 'blocked', { effectiveStatus: 'stale' }),
        agent('boom', 'failed', { effectiveStatus: 'stale' }),
      ],
    }));
    expect(items.find((item) => item.agentId === 'waiting')?.title).toBe('Agent blocked');
    expect(items.find((item) => item.agentId === 'boom')?.title).toBe('Agent failed');
  });

  it('does not derive a stalled row for an agent whose effective status is stale', () => {
    const items = collectAlerts(snapshot({
      agents: [agent('sleepy', 'active', { effectiveStatus: 'stale' })],
    }));
    expect(items).toEqual([]);
  });

  it('keeps a derived id stable while only lastObservedAt advances', () => {
    const first = collectAlerts(snapshot({ agents: [agent('waiting', 'blocked')] }));
    const second = collectAlerts(snapshot({
      agents: [agent('waiting', 'blocked', { lastObservedAt: '2026-11-28T10:05:00.000Z' })],
    }));
    const firstId = first.find((item) => item.agentId === 'waiting')?.id;
    expect(firstId).toBeDefined();
    expect(second.find((item) => item.agentId === 'waiting')?.id).toBe(firstId);
  });

  it('raises a distinct unacknowledged alert when the same agent condition recurs after recovery', () => {
    const first = collectAlerts(snapshot({ agents: [agent('boom', 'failed')] }));
    const firstId = first.find((item) => item.agentId === 'boom')?.id;
    expect(firstId).toBeDefined();

    const recovered = collectAlerts(snapshot({ agents: [agent('boom', 'completed')] }));
    expect(recovered.some((item) => item.agentId === 'boom')).toBe(false);

    const second = collectAlerts(snapshot({
      agents: [agent('boom', 'failed', {
        statusProvenance: { quality: 'exact', method: 'reported', asOf: '2026-11-28T10:30:00.000Z' },
      })],
    }));
    const secondBoom = second.filter((item) => item.agentId === 'boom');
    expect(secondBoom).toHaveLength(1);
    expect(secondBoom[0]?.id).not.toBe(firstId);
    // The old acknowledgement must not hide the recurrence from the badge.
    expect(unacknowledgedAlertCount(secondBoom, new Set([firstId as string]))).toBe(1);
  });

  it('raises a distinct gap alert when a gap recovers and a new gap occurs', () => {
    const first = collectAlerts(snapshot(), { hasGap: true, gapOccurrence: 1 });
    expect(first.find((item) => item.id.startsWith('derived:gap:'))?.id).toBe('derived:gap:ws1:1');

    expect(collectAlerts(snapshot(), { hasGap: false, gapOccurrence: 1 })).toEqual([]);

    const second = collectAlerts(snapshot(), { hasGap: true, gapOccurrence: 2 });
    expect(second.find((item) => item.id.startsWith('derived:gap:'))?.id).toBe('derived:gap:ws1:2');
  });

  it('scopes derived ids to the work session so drop counts do not reuse an old id', () => {
    const first = collectAlerts(snapshot({
      workSession: { ...WORK_SESSION, id: 'ws1' },
      capacity: { agentsDropped: 2, tasksDropped: 1 },
    }));
    const second = collectAlerts(snapshot({
      workSession: { ...WORK_SESSION, id: 'ws2' },
      capacity: { agentsDropped: 2, tasksDropped: 1 },
    }));
    expect(first.find((item) => item.id.startsWith('derived:capacity:'))?.id).toBe('derived:capacity:ws1:2:1');
    expect(second.find((item) => item.id.startsWith('derived:capacity:'))?.id).toBe('derived:capacity:ws2:2:1');
  });

  it('raises a distinct capacity alert when more observations are dropped', () => {
    const first = collectAlerts(snapshot({ capacity: { agentsDropped: 1, tasksDropped: 0 } }))
      .find((item) => item.title === 'Host capacity reached');
    const second = collectAlerts(snapshot({ capacity: { agentsDropped: 2, tasksDropped: 0 } }))
      .find((item) => item.title === 'Host capacity reached');
    expect(first?.id).toBeDefined();
    expect(second?.id).not.toBe(first?.id);
  });

  it('does not repeat a stalled agent already covered by an active host alert', () => {
    const items = collectAlerts(snapshot({
      alerts: [alert('alert:possibly_stalled:sleepy', {
        ruleId: 'possibly_stalled', agentId: 'sleepy', title: 'Agent possibly stalled',
      })],
      agents: [agent('sleepy', 'stale')],
    }));
    expect(items.filter((item) => item.agentId === 'sleepy')).toHaveLength(1);
  });

  it('does not invent alerts for healthy snapshots and masks agent names in privacy mode', () => {
    expect(collectAlerts(snapshot())).toEqual([]);
    const items = collectAlerts(snapshot({ agents: [agent('boom', 'failed')] }), { privacyMode: true });
    expect(items[0]?.agentName).toBe('Agent 1');
  });

  it('keeps unparseable raisedAt values in a deterministic position instead of dropping them', () => {
    const sorted = sortAlertItems([
      { id: 'b', title: 'B', severity: 'info', raisedAt: 'not-a-date' },
      { id: 'a', title: 'A', severity: 'info', raisedAt: '2026-11-28T09:00:00.000Z' },
    ]);
    expect(sorted.map((item) => item.id)).toEqual(['a', 'b']);
  });
});

describe('device-local acknowledgement', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    resetAcknowledgedAlertsForTests();
  });

  it('persists acknowledged alert ids under the device key without duplicates', () => {
    acknowledgeAlertId('alert:new');
    acknowledgeAlertId('alert:new');
    acknowledgeAlertId('alert:old');
    expect(readAcknowledgedAlertIds()).toEqual(['alert:new', 'alert:old']);
    expect(JSON.parse(window.localStorage.getItem('aidash.alerts.acknowledged') ?? '[]'))
      .toEqual(['alert:new', 'alert:old']);
  });

  it('keeps the acknowledgement in memory when storage refuses writes', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    acknowledgeAlertId('alert:new');
    expect(readAcknowledgedAlertIds()).toEqual(['alert:new']);
  });

  it('counts only unacknowledged alerts for the badge', () => {
    const items: AlertItem[] = [
      { id: 'a', title: 'A', severity: 'warning', raisedAt: '2026-11-28T09:00:00.000Z' },
      { id: 'b', title: 'B', severity: 'critical', raisedAt: '2026-11-28T09:01:00.000Z' },
    ];
    expect(unacknowledgedAlertCount(items, new Set(['a']))).toBe(1);
  });

  it('drops acknowledgements when the work session changes', () => {
    syncAcknowledgedSession('ws1');
    acknowledgeAlertId('derived:gap:ws1');
    expect(readAcknowledgedAlertIds()).toEqual(['derived:gap:ws1']);

    syncAcknowledgedSession('ws2');
    expect(readAcknowledgedAlertIds()).toEqual([]);
  });
});

describe('alerts center drawer', () => {
  let container: HTMLDivElement;
  let root: Root;
  let closed: () => void;

  beforeAll(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    resetAcknowledgedAlertsForTests();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    closed = vi.fn();
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    container.remove();
    vi.restoreAllMocks();
  });

  function Harness({ items, open }: { items: readonly AlertItem[]; open: boolean }) {
    const { acknowledged, acknowledge } = useAcknowledgedAlerts();
    return (
      <AlertsCenter
        open={open}
        alerts={items}
        acknowledged={acknowledged}
        onAcknowledge={acknowledge}
        onClose={closed}
      />
    );
  }

  async function render(items: readonly AlertItem[], open = true): Promise<void> {
    await act(async () => { root.render(<Harness items={items} open={open} />); });
  }

  it('renders newest first with severity, agent and age, and acknowledges by id', async () => {
    const items: AlertItem[] = [
      { id: 'alert:old', title: 'Adapter degraded', severity: 'warning', raisedAt: '2026-11-28T09:50:00.000Z' },
      {
        id: 'alert:new', title: 'Agent failed', severity: 'critical', raisedAt: '2026-11-28T09:59:00.000Z',
        agentName: 'DeepSeek worker',
      },
    ];
    await render(items);

    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute('aria-modal')).toBe('true');
    const rows = [...container.querySelectorAll('.alert-row')];
    expect(rows.map((row) => row.getAttribute('data-alert-id'))).toEqual(['alert:new', 'alert:old']);
    expect(container.textContent).toContain('Agent failed');
    expect(container.textContent).toContain('DeepSeek worker');
    expect(container.textContent).toContain('2 current');
    expect(container.textContent).not.toContain('currents');
    expect(container.textContent).toContain('2 unacknowledged');

    const ack = container.querySelector<HTMLButtonElement>('button[aria-label="Acknowledge Agent failed"]');
    expect(ack).not.toBeNull();
    await act(async () => { ack?.click(); });

    expect(window.localStorage.getItem('aidash.alerts.acknowledged')).toContain('alert:new');
    expect(ack?.disabled).toBe(true);
    expect(container.textContent).toContain('1 unacknowledged');
  });

  it('says "1 current" for a single alert, never "currents"', async () => {
    await render([{ id: 'alert:one', title: 'Adapter degraded', severity: 'warning', raisedAt: '2026-11-28T09:50:00.000Z' }]);
    expect(container.textContent).toContain('1 current');
    expect(container.textContent).not.toContain('currents');
  });

  it('shows an empty state and closes on Escape or the close button', async () => {
    await render([], true);
    expect(container.textContent).toContain('No current alerts');

    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    expect(closed).toHaveBeenCalledTimes(1);

    const close = container.querySelector<HTMLButtonElement>('button[aria-label="Close alerts"]');
    await act(async () => { close?.click(); });
    expect(closed).toHaveBeenCalledTimes(2);
  });

  it('renders nothing when closed', async () => {
    await render([{ id: 'a', title: 'A', severity: 'warning', raisedAt: '2026-11-28T09:00:00.000Z' }], false);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });
});
