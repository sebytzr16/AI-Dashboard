import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  AgentGroup, AgentInstance, AgentRole, DashboardPanel, DashboardSnapshot, Measured, MetricRollup, PanelTarget, Quality,
} from '@aidash/contracts';
import {
  applyPanelHysteresis, autoPanelCandidates, isLiveStatus, resolvePanels, selectLiveOverflow, selectRecentlyFinished,
} from '../../src/store/selectors';
import type { PanelSelectionState } from '../../src/store/selectors';

/**
 * Overview reads the zustand store through `useDashboard`; server rendering cannot
 * seed a real store, so the screen gets a fixed state while the real selectors and
 * widgets still run. Selector tests below never touch the hook.
 */
const holder = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));

vi.mock('../../src/store', () => ({
  useDashboard: (selector: (state: unknown) => unknown) => selector(holder.state),
}));

import { Overview } from '../../src/screens/overview';

const WORK_SESSION = {
  id: 'ws1',
  startedAt: '2026-11-28T09:00:00.000Z',
  status: 'active' as const,
  captureContent: false,
  retainAnonymousAggregates: false,
};

const NOW = '2026-11-28T10:00:00.000Z';
const ROLES: Readonly<Record<string, AgentRole>> = {
  claude: 'orchestrator',
  codex: 'worker',
  opencode: 'worker',
};

function makeSnapshot(agents: AgentInstance[], groups: AgentGroup[] = []): DashboardSnapshot {
  return {
    schemaVersion: 1,
    mode: 'live',
    asOf: NOW,
    throughHostSequence: 10,
    workSession: WORK_SESSION,
    integrations: [],
    connections: [],
    projects: [],
    runtimeSessions: [],
    agents,
    groups,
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
  };
}

function agent(
  id: string,
  status: AgentInstance['status'],
  overrides: Partial<AgentInstance> = {},
): AgentInstance {
  return {
    id,
    workSessionId: 'ws1',
    connectionId: 'connection:1',
    name: `Agent ${id}`,
    runtimeSessionIds: [],
    parentAgentId: null,
    status,
    statusProvenance: { quality: 'exact', method: 'reported' },
    lastObservedAt: '2026-11-28T09:59:30.000Z',
    ...overrides,
  };
}

function measured<T>(value: T | null, quality: Quality = 'exact'): Measured<T> {
  return { value, quality };
}

function rateRollup(id: string, rate: number, asOf: string): MetricRollup {
  const unavailable = measured<number>(null, 'unavailable');
  return {
    scope: { kind: 'agent', id },
    inputTokens: unavailable,
    outputTokens: unavailable,
    totalTokens: unavailable,
    cacheReadTokens: unavailable,
    cacheWriteTokens: unavailable,
    reasoningTokens: unavailable,
    tokensPerSecond: { value: rate, quality: 'derived', asOf },
    firstTokenLatencyMs: unavailable,
    responseDurationMs: unavailable,
    contextUsedTokens: unavailable,
    contextMaxTokens: unavailable,
    quotaUsedPercent: unavailable,
    cost: measured<{ amount: number; currency: string }>(null, 'unavailable'),
    requests: unavailable,
    errors: unavailable,
    retries: unavailable,
    activeAgents: measured(0, 'derived'),
  };
}

function targetsOf(panels: ReturnType<typeof resolvePanels>): PanelTarget[] {
  return panels.flatMap((panel) => (panel.target ? [panel.target] : []));
}

function keyOf(target: PanelTarget): string {
  return `${target.kind}:${target.id}`;
}

/**
 * The owner incident: fifteen live gpt-6-luna Codex workers with no parent links,
 * one live DeepSeek worker and one live Claude orchestrator, plus a historical
 * group of two failed OpenCode agents. Four panels must show the orchestrator and
 * three live workers, never the failed group.
 */
function incidentFixture(): { snapshot: DashboardSnapshot; liveIds: Set<string>; failedGroup: AgentGroup } {
  const codex = Array.from({ length: 15 }, (_, index) => agent(
    `codex:luna:${index + 1}`,
    'active',
    { name: `Luna ${index + 1}`, model: 'gpt-6-luna' },
  ));
  const deepseek = agent('deepseek:worker:1', 'active', { name: 'DeepSeek worker' });
  const orchestrator = agent('claude:orchestrator', 'active', { name: 'Claude Code orchestrator' });
  const failed = [
    agent('opencode:failed:1', 'failed', { name: 'OpenCode failed 1' }),
    agent('opencode:failed:2', 'failed', { name: 'OpenCode failed 2' }),
  ];
  const failedGroup: AgentGroup = {
    id: 'group:opencode-failed',
    name: 'Failed OpenCode team',
    agentIds: failed.map((member) => member.id),
    runtimeSessionIds: [],
  };
  const liveIds = new Set([orchestrator.id, deepseek.id, ...codex.map((member) => member.id)]);
  return {
    snapshot: makeSnapshot([orchestrator, ...codex, deepseek, ...failed], [failedGroup]),
    liveIds,
    failedGroup,
  };
}

describe('live status', () => {
  it('treats working and waiting statuses as live and finished ones as historical', () => {
    for (const status of ['connecting', 'active', 'awaiting_tool', 'awaiting_other_agent', 'blocked'] as const) {
      expect(isLiveStatus(status)).toBe(true);
    }
    for (const status of ['idle', 'completed', 'failed', 'disconnected', 'unknown'] as const) {
      expect(isLiveStatus(status)).toBe(false);
    }
  });
});

describe('Overview panel selection during the incident', () => {
  it('reserves the first slot for the live orchestrator and never selects the failed group', () => {
    const { snapshot, liveIds, failedGroup } = incidentFixture();
    const panels = resolvePanels(snapshot, null, ROLES);

    expect(panels[0]?.target).toEqual({ kind: 'agent', id: 'claude:orchestrator' });
    const otherSlots = panels.slice(1).flatMap((panel) => (panel.target ? [panel.target] : []));
    expect(otherSlots).toHaveLength(3);
    for (const target of otherSlots) {
      expect(target.kind).toBe('agent');
      expect(liveIds.has(target.id)).toBe(true);
    }
    expect(targetsOf(panels).some((target) => target.id === failedGroup.id)).toBe(false);
  });

  it('reports the live agents that did not get a panel, up to a readable list', () => {
    const { snapshot } = incidentFixture();
    const panels = resolvePanels(snapshot, null, ROLES);
    const overflow = selectLiveOverflow(snapshot, panels);
    expect(overflow.count).toBe(13);
    expect(overflow.agents).toHaveLength(13);
  });

  it('never auto-selects a group whose members are all historical', () => {
    const { snapshot, failedGroup } = incidentFixture();
    const candidates = autoPanelCandidates(snapshot, ROLES);
    expect(candidates.some((candidate) => candidate.target.id === failedGroup.id)).toBe(false);
    expect(targetsOf(resolvePanels(snapshot, null, ROLES)).some((target) => target.id === failedGroup.id)).toBe(false);
  });

  it('keeps a freshly finished pinned group through the 30 s grace, then releases it', () => {
    const { snapshot, failedGroup } = incidentFixture();
    const configured: DashboardPanel[] = [{ id: 'pin-1', slot: 1, target: { kind: 'group', id: failedGroup.id } }];

    // The failed members were last observed 20 s before this clock.
    const duringGrace = resolvePanels(snapshot, configured, ROLES, null, Date.parse(NOW) - 10_000);
    expect(duringGrace[0]).toMatchObject({
      slot: 1,
      target: { kind: 'group', id: failedGroup.id },
      pinned: true,
    });

    // Exactly 30 s after the finish the slot is released to live work.
    const afterGrace = resolvePanels(snapshot, configured, ROLES, null, Date.parse(NOW));
    expect(afterGrace[0]?.pinned).toBe(false);
    expect(afterGrace.some((panel) => (
      panel.target?.kind === 'group' && panel.target.id === failedGroup.id
    ))).toBe(false);
  });

  it('never auto-places completed, failed, cancelled or stale agents in a panel', () => {
    const snapshot = makeSnapshot([
      agent('live', 'active'),
      agent('done', 'completed', { lastObservedAt: '2026-11-28T09:59:40.000Z' }),
      agent('failed', 'failed', { lastObservedAt: '2026-11-28T09:59:40.000Z' }),
      agent('cancelled', 'cancelled', { lastObservedAt: '2026-11-28T09:59:40.000Z' }),
      agent('stale', 'stale', { lastObservedAt: '2026-11-28T09:59:40.000Z' }),
    ]);
    const candidateIds = autoPanelCandidates(snapshot, ROLES).map((candidate) => candidate.target.id);
    expect(candidateIds).toEqual(['live']);
    const shown = targetsOf(resolvePanels(snapshot, null, ROLES));
    expect(shown).toEqual([{ kind: 'agent', id: 'live' }]);
  });
});

describe('Overview overflow line', () => {
  it('renders the live count and up to six names as plain text', () => {
    const { snapshot } = incidentFixture();
    holder.state = {
      snapshot,
      events: [],
      samples: [],
      series: {},
      configuredPanels: null,
      agentRoles: ROLES,
      panelSelection: null,
      connection: 'connected',
      privacyMode: false,
    };

    const html = renderToStaticMarkup(createElement(Overview));
    expect(html).toContain('overview-overflow');
    expect(html).toContain('13 more active agents');

    const overflow = html.split('overview-overflow')[1]?.split('</p>')[0] ?? '';
    expect(overflow).toContain('13 more active agents');
    // At most six names are listed, even though thirteen agents overflow.
    expect((overflow.match(/Luna \d+/g) ?? [])).toHaveLength(6);
    expect(overflow).toContain('Luna 4, Luna 5, Luna 6, Luna 7, Luna 8, Luna 9');
    // No all-agents drawer route exists yet, so the overflow line is not a control.
    expect(overflow).not.toContain('<a ');
  });
});

describe('orchestrator reservation only applies to live orchestrators', () => {
  it('does not reserve an idle orchestrator ahead of a live worker', () => {
    const orchestrator = agent('claude:orchestrator', 'idle', { name: 'Idle orchestrator' });
    const worker = agent('codex:worker:1', 'active', { name: 'Live worker' });
    const snapshot = makeSnapshot([orchestrator, worker]);

    // Idle work is historical, so it is not even an automatic candidate.
    expect(autoPanelCandidates(snapshot, ROLES).some((entry) => entry.target.id === orchestrator.id)).toBe(false);
    expect(resolvePanels(snapshot, null, ROLES)[0]?.target).toEqual({ kind: 'agent', id: worker.id });
  });

  it('keeps the live orchestrator first even when a live group has a higher score', () => {
    const orchestrator = agent('claude:orchestrator', 'active', { name: 'Live orchestrator' });
    const lead = agent('codex:lead', 'active', { name: 'Lead worker' });
    const w1 = agent('codex:w1', 'active', { parentAgentId: lead.id });
    const w2 = agent('codex:w2', 'active', { parentAgentId: lead.id });
    const groups: AgentGroup[] = [
      { id: 'group:team', name: 'Live team', agentIds: [w1.id, w2.id], runtimeSessionIds: [] },
    ];
    const snapshot = makeSnapshot([orchestrator, lead, w1, w2], groups);

    const panels = resolvePanels(snapshot, null, ROLES);
    // The group scores two live members, but the explicit reservation still owns slot 1.
    expect(panels[0]?.target).toEqual({ kind: 'agent', id: orchestrator.id });
    expect(panels[1]?.target).toEqual({ kind: 'group', id: 'group:team' });
  });
});

describe('automatic panel hysteresis', () => {
  function liveSelection(ids: string[]): PanelSelectionState {
    return {
      targets: ids.map((id) => ({ kind: 'agent', id })),
      challenges: {},
    };
  }

  it('keeps the previous automatic selection at 3 s and swaps to a stronger group after 4 s', () => {
    const agents = [
      agent('a1', 'active'),
      agent('a2', 'active'),
      agent('a3', 'active'),
      agent('a4', 'active'),
      agent('w1', 'active', { parentAgentId: 'lead' }),
      agent('w2', 'active', { parentAgentId: 'lead' }),
    ];
    const groups: AgentGroup[] = [
      { id: 'group:lead', name: 'Lead team', agentIds: ['w1', 'w2'], runtimeSessionIds: [] },
    ];
    const snapshot = makeSnapshot(agents, groups);
    const candidates = autoPanelCandidates(snapshot, ROLES);
    const previous = liveSelection(['a1', 'a2', 'a3', 'a4']);
    const nowMs = Date.parse(NOW);

    const atZero = applyPanelHysteresis(candidates, previous, nowMs);
    expect(atZero.targets.some((target) => target.id === 'group:lead')).toBe(false);

    const atThreeSeconds = applyPanelHysteresis(candidates, atZero, nowMs + 3_000);
    expect(atThreeSeconds.targets.some((target) => target.id === 'group:lead')).toBe(false);

    const atFourSeconds = applyPanelHysteresis(candidates, atThreeSeconds, nowMs + 4_000);
    expect(atFourSeconds.targets.some((target) => target.id === 'group:lead')).toBe(true);
  });

  it('replaces a historical target with a live agent immediately', () => {
    const snapshot = makeSnapshot([
      agent('live', 'active'),
      agent('dead', 'failed'),
    ]);
    const candidates = autoPanelCandidates(snapshot, ROLES);
    const previous: PanelSelectionState = {
      targets: [{ kind: 'agent', id: 'dead' }],
      challenges: {},
    };
    const result = applyPanelHysteresis(candidates, previous, Date.parse(NOW), 1);
    expect(result.targets).toEqual([{ kind: 'agent', id: 'live' }]);
  });

  it('does not churn between live agents that have the same score', () => {
    const snapshot = makeSnapshot([
      agent('a1', 'active'),
      agent('a2', 'active'),
    ]);
    const candidates = autoPanelCandidates(snapshot, ROLES);
    const previous = liveSelection(['a2']);
    const result = applyPanelHysteresis(candidates, previous, Date.parse(NOW), 1);
    expect(result.targets.map(keyOf)).toEqual(['agent:a2']);
  });
});

describe('equal-score ranking', () => {
  it('orders by most recent activity before throughput', () => {
    const older = agent('codex:older', 'active', {
      name: 'Older busier worker',
      lastObservedAt: '2026-11-28T09:58:00.000Z',
    });
    const newer = agent('codex:newer', 'active', {
      name: 'Newer quieter worker',
      lastObservedAt: '2026-11-28T09:59:50.000Z',
    });
    // The older agent has a huge fresh rate; recency must still win for equal scores.
    const snapshot: DashboardSnapshot = {
      ...makeSnapshot([older, newer]),
      rollups: [rateRollup(older.id, 999, '2026-11-28T09:59:59.000Z')],
    };

    const order = autoPanelCandidates(snapshot, ROLES)
      .filter((candidate) => candidate.live)
      .map((candidate) => candidate.target.id);
    expect(order.slice(0, 2)).toEqual([newer.id, older.id]);
  });
});

describe('configurable overview card count', () => {
  it('resolves 6 and 8 slots while keeping old 4-slot data valid', () => {
    const agents = Array.from({ length: 10 }, (_, index) => agent(`a${index + 1}`, 'active'));
    const snapshot = makeSnapshot(agents);
    expect(resolvePanels(snapshot, null, ROLES)).toHaveLength(4);
    expect(resolvePanels(snapshot, null, ROLES, null, undefined, 6)).toHaveLength(6);
    expect(resolvePanels(snapshot, null, ROLES, null, undefined, 8)).toHaveLength(8);
    // The 6-card layout shows six live agents and leaves no null target.
    const six = resolvePanels(snapshot, null, ROLES, null, undefined, 6);
    expect(six.every((panel) => panel.target !== null)).toBe(true);
  });

  it('keeps a 1-4 pin valid when the count grows and accepts slots 5-8', () => {
    const agents = Array.from({ length: 8 }, (_, index) => agent(`a${index + 1}`, 'active'));
    const snapshot = makeSnapshot(agents);
    const panels = resolvePanels(snapshot, [{ id: 'p8', slot: 8, target: { kind: 'agent', id: 'a8' } }], ROLES, null, undefined, 8);
    expect(panels).toHaveLength(8);
    expect(panels[7]).toMatchObject({ slot: 8, target: { kind: 'agent', id: 'a8' }, pinned: true });
  });

  it('drops a slot-8 pin when the card count shrinks back to 4', () => {
    const agents = Array.from({ length: 8 }, (_, index) => agent(`a${index + 1}`, 'active'));
    const snapshot = makeSnapshot(agents);
    const panels = resolvePanels(snapshot, [{ id: 'p8', slot: 8, target: { kind: 'agent', id: 'a8' } }], ROLES, null, undefined, 4);
    expect(panels).toHaveLength(4);
    expect(panels.map((panel) => panel.slot)).toEqual([1, 2, 3, 4]);
    expect(panels.some((panel) => panel.pinned)).toBe(false);
    expect(panels.some((panel) => panel.target?.id === 'a8')).toBe(false);
  });
});

describe('group live rule', () => {
  it('keeps a group with at least one live member and drops an all-finished group', () => {
    const live = agent('w1', 'active');
    const done = agent('w2', 'completed', { lastObservedAt: '2026-11-28T09:59:00.000Z' });
    const dead1 = agent('d1', 'failed', { lastObservedAt: '2026-11-28T09:59:00.000Z' });
    const dead2 = agent('d2', 'completed', { lastObservedAt: '2026-11-28T09:59:00.000Z' });
    const groups: AgentGroup[] = [
      { id: 'group:mixed', name: 'Mixed team', agentIds: [live.id, done.id], runtimeSessionIds: [] },
      { id: 'group:dead', name: 'Finished team', agentIds: [dead1.id, dead2.id], runtimeSessionIds: [] },
    ];
    const snapshot = makeSnapshot([live, done, dead1, dead2], groups);
    const candidateIds = autoPanelCandidates(snapshot, ROLES).map((candidate) => candidate.target.id);
    expect(candidateIds).toContain('group:mixed');
    expect(candidateIds).not.toContain('group:dead');
  });
});

describe('recently finished list', () => {
  it('lists the last 24 hours of finished work newest first', () => {
    const snapshot = makeSnapshot([
      agent('done', 'completed', { lastObservedAt: '2026-11-28T09:30:00.000Z' }),
      agent('failed', 'failed', { lastObservedAt: '2026-11-28T09:45:00.000Z' }),
      agent('old', 'completed', { lastObservedAt: '2026-11-26T09:00:00.000Z' }),
      agent('live', 'active', { lastObservedAt: '2026-11-28T09:59:50.000Z' }),
    ]);
    const finished = selectRecentlyFinished(snapshot, Date.parse(NOW));
    expect(finished.map((entry) => entry.agent.id)).toEqual(['failed', 'done']);
  });

  it('caps the list at ten entries', () => {
    const agents = Array.from({ length: 14 }, (_, index) => agent(
      `done${index}`,
      'completed',
      { lastObservedAt: `2026-11-28T09:${String(index).padStart(2, '0')}:00.000Z` },
    ));
    const finished = selectRecentlyFinished(makeSnapshot(agents), Date.parse(NOW));
    expect(finished).toHaveLength(10);
  });
});
