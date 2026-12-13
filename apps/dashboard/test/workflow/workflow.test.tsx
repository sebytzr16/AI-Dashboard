import { beforeEach, describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  AgentInstance, DashboardSnapshot, Measured, MetricRollup, NormalizedEvent, Task, Worktree,
} from '@aidash/contracts';
import { useDashboard } from '../../src/store';
import { PRIVACY_PLACEHOLDER } from '../../src/store/privacy';
import {
  agentMaskIndex, bottleneck, bottleneckFromTimes, countStages, currentTaskFor, displayTaskTitle, eventRows, gitView,
  inProjectScope, maskTaskTitle, maskedAgentName, pickBusiestAgent, relationshipTree,
  selectBlockedTaskTimes, seriesDelta, stageOf, tasksInStage, workflowTotals,
} from '../../src/screens/workflow/helpers';
import {
  AgentContextSummary, GitPanel, WorkflowProgress, WorkflowTaskList,
} from '../../src/screens/workflow/parts';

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

function agent(id: string, status: AgentInstance['status'] = 'active', overrides: Partial<AgentInstance> = {}): AgentInstance {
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

function task(id: string, status: Task['status'], overrides: Partial<Task> = {}): Task {
  return {
    id,
    workSessionId: 'ws1',
    title: `Task ${id}`,
    status,
    ...overrides,
  };
}

function measured(value: number | null): Measured<number> {
  return { value, quality: value === null ? 'unavailable' : 'exact' };
}

function agentRollup(id: string, rate: number | null): MetricRollup {
  return {
    scope: { kind: 'agent', id },
    inputTokens: measured(null),
    outputTokens: measured(null),
    totalTokens: measured(null),
    cacheReadTokens: measured(null),
    cacheWriteTokens: measured(null),
    reasoningTokens: measured(null),
    tokensPerSecond: measured(rate),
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
  };
}

function blockedEvent(taskId: string, observedTimestamp: string): NormalizedEvent<'task.blocked'> {
  return {
    eventId: `event:${taskId}`,
    schemaVersion: 1,
    type: 'task.blocked',
    source: {
      integrationId: 'integration:1',
      sourceVersion: null,
      connectionId: 'connection:1',
      sourceSessionId: null,
      method: 'synthetic',
    },
    observedTimestamp,
    severity: 'warning',
    quality: 'exact',
    containsSensitiveContent: false,
    workSessionId: 'ws1',
    taskId,
    payload: {},
    hostSequence: 1,
  };
}

const worktree: Worktree = {
  id: 'worktree:1',
  projectId: 'project:1',
  rootPath: '/home/dev/secret-repo',
  attribution: { quality: 'exact', method: 'reported' },
  branch: { value: 'feature/auth', quality: 'exact' },
  dirty: { value: true, quality: 'exact' },
  changedFiles: { value: 4, quality: 'exact' },
  insertions: { value: 127, quality: 'exact' },
  deletions: { value: 18, quality: 'exact' },
};

function feedEvent(
  type: NormalizedEvent['type'],
  payload: NormalizedEvent['payload'],
  sequence: number,
): NormalizedEvent {
  return {
    eventId: `event:${sequence}`,
    schemaVersion: 1,
    type,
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
    payload,
    hostSequence: sequence,
  } as NormalizedEvent;
}

describe('workflow pipeline', () => {
  beforeEach(() => useDashboard.getState().reset());

  it('counts stages from the store and renders failed, unknown and unassigned separately', () => {
    const owned = (id: string, status: Task['status']): Task => task(id, status, { ownerAgentId: 'a1' });
    const tasks: Task[] = [
      owned('q1', 'queued'), owned('q2', 'queued'),
      owned('w1', 'active'), owned('w2', 'active'), owned('w3', 'active'),
      task('r1', 'reviewing'), task('r2', 'reviewing'), task('r3', 'reviewing'), task('r4', 'reviewing'),
      task('b1', 'blocked'),
      task('c1', 'completed'), task('c2', 'completed'), task('c3', 'completed'),
      task('c4', 'completed'), task('c5', 'completed'),
      task('f1', 'failed'), task('u1', 'unknown'),
      task('n1', 'queued'),
    ];
    useDashboard.getState().applySnapshot(makeSnapshot({ agents: [agent('a1')], tasks }));

    const stored = useDashboard.getState().snapshot?.tasks ?? [];
    const counts = countStages(stored, [agent('a1')]);
    expect(counts).toEqual({
      queued: 2, working: 3, reviewing: 4, blocked: 1, completed: 5,
      failed: 1, unknown: 1, unassigned: 1,
    });

    const html = renderToStaticMarkup(
      <WorkflowProgress counts={counts} selected={null} onSelect={() => {}} pill={{ status: 'connected', label: 'Live' }} />,
    );
    expect(html).toContain('aria-label="Queued: 2 tasks"');
    expect(html).toContain('aria-label="Working: 3 tasks"');
    expect(html).toContain('aria-label="Reviewing: 4 tasks"');
    expect(html).toContain('aria-label="Blocked: 1 task"');
    expect(html).toContain('aria-label="Completed: 5 tasks"');
    expect(html).toContain('aria-label="Failed: 1 task"');
    expect(html).toContain('aria-label="Unknown: 1 task"');
    expect(html).toContain('aria-label="Unassigned: 1 task"');
    expect(html).toContain('Live');
    expect(html).toContain('data-stage="failed"');
    expect(html).toContain('data-stage="unknown"');
    expect(html).toContain('data-stage="unassigned"');
  });

  it('maps task statuses and filters a stage without folding failures into pending', () => {
    expect(stageOf('queued')).toBe('queued');
    expect(stageOf('active')).toBe('working');
    expect(stageOf('failed')).toBe('failed');
    expect(stageOf('unknown')).toBe('unknown');
    expect(stageOf('queued', {})).toBe('unknown');
    expect(stageOf('queued', { ownership: 'unassigned' })).toBe('unassigned');

    const tasks = [
      task('r1', 'reviewing', { ownerAgentId: 'a1' }),
      task('w1', 'active', { ownerAgentId: 'a1' }),
      task('r2', 'reviewing', { ownerAgentId: 'a1' }),
    ];
    expect(tasksInStage(tasks, 'reviewing', [agent('a1')]).map((entry) => entry.id)).toEqual(['r1', 'r2']);
    expect(tasksInStage(tasks, null)).toHaveLength(3);
  });
});

describe('workflow context', () => {
  it('renders an em dash and Not available when capacity is unknown', () => {
    const html = renderToStaticMarkup(<AgentContextSummary context={null} />);
    expect(html).toContain('—');
    expect(html).toContain('Not available');
    expect(html).not.toContain('aria-valuenow');
  });

  it('renders percent and used/capacity only when both are measured', () => {
    const html = renderToStaticMarkup(
      <AgentContextSummary context={{ used: 110_000, max: 160_000, percent: 68.75, quality: 'exact' }} />,
    );
    expect(html).toContain('68.8%');
    expect(html).toContain('110K / 160K');
    expect(html).toContain('role="meter"');
  });
});

describe('git panel privacy', () => {
  it('hides paths and masks worktree labels in privacy mode', () => {
    const hidden = gitView(worktree, true, 0);
    expect(hidden?.path).toBe(PRIVACY_PLACEHOLDER);
    expect(hidden?.branch).toBe('worktree-1');
    expect(hidden?.files.value).toBe(4);
    const html = renderToStaticMarkup(<GitPanel data={hidden} />);
    expect(html).not.toContain('/home/dev/secret-repo');
    expect(html).toContain('Hidden');
    expect(html).toContain('+127');
    expect(html).toContain('−18');
  });

  it('shows the real path when privacy mode is off and an empty state without git data', () => {
    const visible = gitView(worktree, false, 0);
    const html = renderToStaticMarkup(<GitPanel data={visible} />);
    expect(html).toContain('/home/dev/secret-repo');
    expect(html).toContain('feature/auth');

    expect(renderToStaticMarkup(<GitPanel data={null} />)).toContain('No git data');
  });

  it('keeps the Measured quality of changed-file counts and dirty state', () => {
    const derived = gitView({
      ...worktree,
      changedFiles: { value: 4, quality: 'derived' },
      insertions: { value: 127, quality: 'estimated' },
      deletions: { value: 18, quality: 'stale', asOf: '2026-11-28T09:00:00.000Z' },
      dirty: { value: true, quality: 'stale', asOf: '2026-11-28T09:00:00.000Z' },
    }, false, 0);
    expect(derived?.files.quality).toBe('derived');
    expect(derived?.dirty.quality).toBe('stale');
    const html = renderToStaticMarkup(<GitPanel data={derived} />);
    expect(html).toContain('derived');
    expect(html).toContain('est.');
    expect(html).toContain('stale');
  });
});

describe('workflow hints and selection', () => {
  it('reports the review queue only at three or more tasks', () => {
    const two = [task('r1', 'reviewing'), task('r2', 'reviewing')];
    expect(bottleneck(two, [], 0)).toBeNull();

    const three = [...two, task('r3', 'reviewing')];
    expect(bottleneck(three, [], 0)).toBe('3 tasks waiting for review');
  });

  it('reports a block only from a real block event older than ten minutes', () => {
    const blocked = [task('b1', 'blocked')];
    const now = Date.parse('2026-11-28T10:20:00.000Z');
    expect(bottleneck(blocked, [blockedEvent('b1', '2026-11-28T10:05:00.000Z')], now))
      .toBe('1 task blocked for more than 10 minutes');
    expect(bottleneck(blocked, [blockedEvent('b1', '2026-11-28T10:19:00.000Z')], now)).toBeNull();
    expect(bottleneck(blocked, [], now)).toBeNull();
  });

  it('defaults to the busiest working agent', () => {
    const list = [agent('idle-1', 'idle'), agent('busy-1', 'active'), agent('busy-2', 'awaiting_tool')];
    const chosen = pickBusiestAgent(list, [
      agentRollup('busy-1', 12),
      agentRollup('busy-2', 40),
      agentRollup('idle-1', 900),
    ]);
    expect(chosen).toBe('busy-2');
  });

  it('keeps flat agents flat and nests reported children', () => {
    const nodes = relationshipTree([
      agent('root', 'active', { parentAgentId: null }),
      agent('child', 'active', { parentAgentId: 'root' }),
      agent('flat', 'idle', { parentAgentId: null }),
    ]);
    expect(nodes.map((node) => node.agent.id)).toEqual(['root', 'flat']);
    expect(nodes[0]?.children.map((node) => node.agent.id)).toEqual(['child']);
    expect(nodes[1]?.children).toHaveLength(0);
  });

  it('renders each agent of a malformed parent cycle exactly once', () => {
    // a <-> b is a cycle, and c hangs off b; iteration order used to emit c both
    // as its own fallback root and nested under b's fallback tree.
    const nodes = relationshipTree([
      agent('c', 'idle', { parentAgentId: 'b' }),
      agent('a', 'active', { parentAgentId: 'b' }),
      agent('b', 'active', { parentAgentId: 'a' }),
    ]);
    const ids = nodes.map((node) => node.agent.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort()).toEqual(['a', 'b', 'c']);
    for (const node of nodes) expect(node.children).toHaveLength(0);
  });

  it('derives deltas only from measured points', () => {
    expect(seriesDelta([])).toEqual({ current: null, first: null, percent: null, average: null });
    const delta = seriesDelta([{ t: 1, v: 10 }, { t: 2, v: 15 }]);
    expect(delta.current).toBe(15);
    expect(delta.percent).toBeCloseTo(50, 5);
    expect(delta.average).toBe(12.5);
  });
});

describe('workflow KPI totals', () => {
  it('reads the host project rollup so inclusive parent usage is counted once', () => {
    const session: MetricRollup = {
      ...agentRollup('ws1', 99),
      scope: { kind: 'workSession', id: 'ws1' },
      totalTokens: measured(9_999),
    };
    const project: MetricRollup = {
      ...agentRollup('p1', 7),
      scope: { kind: 'project', id: 'p1' },
      totalTokens: measured(250),
    };
    const snapshot = makeSnapshot({
      rollups: [
        { ...agentRollup('a1', 10), totalTokens: measured(100) },
        { ...agentRollup('a2', 20), totalTokens: measured(200) },
        { ...agentRollup('a3', 50), totalTokens: measured(500) },
        project,
        session,
      ],
    });
    const all = [
      agent('a1', 'active', { projectId: 'p1' }),
      agent('a2', 'active', { projectId: 'p1' }),
      agent('a3', 'active', { projectId: 'p2' }),
    ];
    const scoped = workflowTotals(snapshot, all.filter((entry) => entry.projectId === 'p1'), 'p1');
    expect(scoped.totalTokens.value).toBe(250);
    expect(scoped.tokensPerSecond.value).toBe(7);

    const unscoped = workflowTotals(snapshot, all, null);
    expect(unscoped.totalTokens.value).toBe(9_999);
    expect(unscoped.tokensPerSecond.value).toBe(99);
  });

  it('keeps totals unknown without a project rollup and when an agent rollup is missing', () => {
    const all = [
      agent('a1', 'active', { projectId: 'p1' }),
      agent('a2', 'active', { projectId: 'p1' }),
    ];
    const withoutProject = makeSnapshot({
      rollups: [{ ...agentRollup('a1', 10), totalTokens: measured(100) }],
    });
    const scoped = workflowTotals(withoutProject, all, 'p1');
    expect(scoped.totalTokens.value).toBeNull();
    expect(scoped.totalTokens.quality).toBe('unavailable');

    const unscoped = workflowTotals(withoutProject, all, null);
    expect(unscoped.totalTokens.value).toBeNull();
    expect(unscoped.tokensPerSecond.value).toBeNull();
  });
});

describe('workflow event privacy', () => {
  it('hides task titles and review summaries and masks git branches', () => {
    const events = [
      feedEvent('task.assigned', { title: 'Secret task title' }, 1),
      feedEvent('git.changed', {
        branch: 'feature/secret', dirty: true, changedFiles: 2, insertions: 3, deletions: 4,
      }, 2),
      feedEvent('review.passed', {
        summary: 'Secret review summary',
        provenance: { quality: 'exact', method: 'reported' },
      }, 3),
    ];
    const hidden = eventRows(events, 'a1', [agent('a1')], true, 'all');
    const hiddenText = hidden.map((row) => `${row.text} ${row.detail ?? ''}`).join('\n');
    expect(hiddenText).not.toContain('Secret task title');
    expect(hiddenText).not.toContain('feature/secret');
    expect(hiddenText).not.toContain('Secret review summary');
    expect(hiddenText).toContain('worktree-1');

    const visible = eventRows(events, 'a1', [agent('a1')], false, 'all');
    const visibleText = visible.map((row) => `${row.text} ${row.detail ?? ''}`).join('\n');
    expect(visibleText).toContain('Secret task title');
    expect(visibleText).toContain('feature/secret');
    expect(visibleText).toContain('Secret review summary');
  });
});

describe('workflow task title privacy', () => {
  const sensitive = 'Rotate prod auth tokens';

  it('masks task titles in the task list and the selected-agent card', () => {
    const listHtml = renderToStaticMarkup(
      <WorkflowTaskList
        tasks={[task('t1', 'active', { title: sensitive, ownerAgentId: 'a1' })]}
        agents={[agent('a1')]}
        worktrees={[]}
        privacyMode
        maskIndex={new Map([['a1', 0]])}
        selectedAgentId={null}
        stage={null}
        onSelectAgent={() => {}}
        onClearStage={() => {}}
      />,
    );
    expect(listHtml).not.toContain(sensitive);
    expect(listHtml).toContain(PRIVACY_PLACEHOLDER);
    expect(maskTaskTitle(sensitive, false)).toBe(sensitive);

    // Server renders read the store's initial state, so seeding via applySnapshot
    // cannot reach <Workflow /> here (see workflow-render tests). Assert the
    // selected-agent card's masking through the helper that card uses.
    const selectedTask = task('t1', 'active', { title: sensitive, ownerAgentId: 'a1' });
    const current = currentTaskFor(agent('a1'), [selectedTask]);
    expect(current?.id).toBe('t1');
    expect(displayTaskTitle(current?.title, true, 'Agent a1')).toBe(PRIVACY_PLACEHOLDER);
    expect(displayTaskTitle(current?.title, true, 'Agent a1')).not.toContain(sensitive);
    expect(displayTaskTitle(current?.title, false, 'Agent a1')).toBe(sensitive);
  });

  it('uses the snapshot worktree position for git pseudonyms in the feed', () => {
    const gitEvent: NormalizedEvent = {
      ...feedEvent('git.changed', {
        branch: 'feature/secret', dirty: true, changedFiles: 1, insertions: 2, deletions: 3,
      }, 9),
      worktreeId: 'worktree:2',
    };
    const worktreeIndex = new Map([['worktree:0', 0], ['worktree:2', 2]]);
    const hidden = eventRows([gitEvent], 'a1', [agent('a1')], true, 'all', worktreeIndex);
    const text = `${hidden[0]?.text} ${hidden[0]?.detail ?? ''}`;
    expect(text).toContain('worktree-3');
    expect(text).not.toContain('worktree-1');

    const fallback = eventRows([gitEvent], 'a1', [agent('a1')], true, 'all');
    expect(`${fallback[0]?.text} ${fallback[0]?.detail ?? ''}`).toContain('worktree-1');
  });
});

describe('workflow git unknown state', () => {
  it('renders an em dash when the uncommitted state is unknown', () => {
    const view = gitView({ ...worktree, dirty: { value: null, quality: 'unavailable' } }, false, 0);
    const html = renderToStaticMarkup(<GitPanel data={view} />);
    expect(html).toContain('—');
    expect(html).toContain('Uncommitted state not reported');
  });
});

describe('workflow project scope', () => {
  it('keeps unattributed tasks and alerts in a project-scoped view', () => {
    expect(inProjectScope(undefined, 'p1')).toBe(true);
    expect(inProjectScope('project:unknown', 'p1')).toBe(true);
    expect(inProjectScope('p1', 'p1')).toBe(true);
    expect(inProjectScope('p2', 'p1')).toBe(false);
    expect(inProjectScope('p2', null)).toBe(true);

    // The full-screen assertion for this case lives in workflow-render.test.tsx:
    // zustand serves server renders from getInitialState(), so seeding the real store
    // through applySnapshot cannot reach the screen.
    const scopedTasks = [
      task('t1', 'active', { title: 'Unattributed task' }),
      task('t2', 'active', { title: 'Other project task', projectId: 'p2' }),
    ].filter((candidate) => inProjectScope(candidate.projectId, 'p1'));
    expect(scopedTasks.map((candidate) => candidate.id)).toEqual(['t1']);
  });

  it('caches block times per event batch and derives hints from them', () => {
    const events = [blockedEvent('b1', '2026-11-28T10:05:00.000Z')];
    const first = selectBlockedTaskTimes({ events });
    expect(first.b1).toBe(Date.parse('2026-11-28T10:05:00.000Z'));
    expect(selectBlockedTaskTimes({ events })).toBe(first);

    const next = [...events, blockedEvent('b2', '2026-11-28T10:10:00.000Z')];
    const second = selectBlockedTaskTimes({ events: next });
    expect(second).not.toBe(first);
    expect(second.b2).toBe(Date.parse('2026-11-28T10:10:00.000Z'));
    expect(bottleneckFromTimes(
      [task('b1', 'blocked')],
      first,
      Date.parse('2026-11-28T10:20:00.000Z'),
    )).toBe('1 task blocked for more than 10 minutes');
  });
});

describe('workflow task and agent selection', () => {
  it('prefers agent.taskId, else the newest active task regardless of array order', () => {
    const tasks = [
      task('t1', 'active', { ownerAgentId: 'a1', startedAt: '2026-11-28T09:00:00.000Z' }),
      task('t2', 'queued', { ownerAgentId: 'a1', startedAt: '2026-11-28T09:10:00.000Z' }),
      task('t3', 'active', { ownerAgentId: 'a1', startedAt: '2026-11-28T09:30:00.000Z' }),
    ];
    expect(currentTaskFor(agent('a1', 'active', { taskId: 't2' }), tasks)?.id).toBe('t2');
    expect(currentTaskFor(agent('a1'), tasks)?.id).toBe('t3');
    expect(currentTaskFor(agent('a1'), [...tasks].reverse())?.id).toBe('t3');
  });

  it('derives pseudonym indices from the full snapshot, not the filtered list', () => {
    const snapshotAgents = [agent('a1'), agent('a2')];
    const maskIndex = agentMaskIndex(snapshotAgents);
    const filtered = [snapshotAgents[1] as AgentInstance];
    expect(maskedAgentName(filtered[0] as AgentInstance, maskIndex, true)).toBe('Agent 2');
    expect(maskedAgentName(agent('missing'), maskIndex, true)).toBe(PRIVACY_PLACEHOLDER);
    expect(maskedAgentName(filtered[0] as AgentInstance, maskIndex, false)).toBe('Agent a2');
  });
});
