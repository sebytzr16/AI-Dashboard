import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  AgentGroup, AgentInstance, Connection, DashboardSnapshot, NormalizedEvent, Project, Task, ToolIntegration, Worktree,
} from '@aidash/contracts';
import { AgentContext } from '../../src/screens/agent/AgentsSidebar';
import { ChatTab } from '../../src/screens/agent/ChatTab';
import { GitTab } from '../../src/screens/agent/GitTab';
import { OverviewTab } from '../../src/screens/agent/OverviewTab';
import { CurrentTaskCard, TaskTab } from '../../src/screens/agent/TaskTab';
import { ToolIntegrationCard, WorktreeCard } from '../../src/screens/agent/cards';
import {
  INITIAL_CONVERSATION, canCopyEntry, conversationReducer, parseConversationLimit, parseConversationResponse,
  visibleEntries,
} from '../../src/screens/agent/conversation';
import type { ConversationEntry, ConversationView } from '../../src/screens/agent/conversation';
import { contextPercentSeries, milestoneProgress, parseTab, toolLogRows } from '../../src/screens/agent/helpers';
import { eventDetail, eventDotTone, eventMeta, eventTitle } from '../../src/screens/timeline/helpers';
import { eventSummary } from '../../src/screens/overview/helpers';
import { applyEventsToSnapshot } from '../../src/store/projection';
import {
  agentPseudonymIndex, buildPseudonymIndex, groupPseudonymIndex, projectPseudonymIndex,
} from '../../src/lib/pseudonyms';

/**
 * The drilldown screens subscribe through `useDashboard`; server rendering cannot
 * seed a zustand store, so this suite renders from a fixed store state and still
 * exercises the real masking and selectors.
 */
const holder = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));

vi.mock('../../src/store', () => ({
  useDashboard: (selector: (state: unknown) => unknown) => selector(holder.state),
}));

beforeEach(() => {
  holder.state = {};
});

function entry(id: string, text: string): ConversationEntry {
  return { id, role: 'response', at: '2026-11-28T11:00:00.000Z', text, truncated: false, state: 'complete' };
}

describe('Chat Inspector state', () => {
  function loaded(): ConversationView {
    let state = conversationReducer(INITIAL_CONVERSATION, { type: 'begin', sessionId: 'ws1', token: 1 });
    state = conversationReducer(state, {
      type: 'loaded',
      sessionId: 'ws1',
      token: 1,
      payload: { agentId: 'a1', captureEnabled: true, entries: [entry('m1', 'secret prompt text')] },
    });
    return state;
  }

  it('clears fetched content when the WorkSession changes', () => {
    const state = loaded();
    expect(state.entries).toHaveLength(1);

    const next = conversationReducer(state, { type: 'begin', sessionId: 'ws2', token: 2 });
    expect(next.entries).toHaveLength(0);
    expect(next.sessionId).toBe('ws2');
  });

  it('ignores a late response that belongs to the previous session', () => {
    const state = loaded();
    const next = conversationReducer(state, { type: 'begin', sessionId: 'ws2', token: 2 });
    const stale = conversationReducer(next, {
      type: 'loaded',
      sessionId: 'ws1',
      token: 1,
      payload: { agentId: 'a1', captureEnabled: true, entries: [entry('m1', 'stale text')] },
    });
    expect(stale.entries).toHaveLength(0);
    expect(stale.status).toBe('loading');
  });

  it('drops content when capture turns off or the request fails', () => {
    const state = loaded();
    const disabled = conversationReducer(state, { type: 'disabled', sessionId: 'ws1', token: 1 });
    expect(disabled.entries).toHaveLength(0);
    expect(disabled.captureEnabled).toBe(false);

    const failed = conversationReducer(state, { type: 'failed', sessionId: 'ws1', token: 1, message: 'boom' });
    expect(failed.entries).toHaveLength(0);
    expect(failed.status).toBe('error');
    expect(failed.error).toBe('boom');
  });

  it('parses responses defensively and rejects a different agent', () => {
    const payload = parseConversationResponse({
      agentId: 'a1',
      captureEnabled: true,
      entries: [{ id: 'm1', role: 'prompt', at: '2026-11-28T10:00:00.000Z', text: 'hi', truncated: false, state: 'complete' }],
    }, 'a1');
    expect(payload.entries[0]?.role).toBe('prompt');
    expect(() => parseConversationResponse({ agentId: 'other', captureEnabled: true, entries: [] }, 'a1')).toThrow();
  });
});

describe('Agent drilldown', () => {
  it('shows an em dash for unknown context in the agent list', () => {
    const unknown = renderToStaticMarkup(<AgentContext percent={null} quality={null} />);
    expect(unknown).toContain('—');
    expect(unknown).not.toContain('aria-valuenow');

    const known = renderToStaticMarkup(<AgentContext percent={42} quality="derived" />);
    expect(known).toContain('42%');
    expect(known).toContain('role="meter"');
    expect(known).toContain('derived');
  });

  it('shows the capture-off empty state in the Chat Inspector', () => {
    const html = renderToStaticMarkup(<ChatTab agentId="a1" />);
    expect(html).toContain('Conversation capture is off');
    expect(html).toContain('Read-only');
  });

  it('parses tabs and derives milestone progress only from explicit subtasks', () => {
    expect(parseTab('chat')).toBe('chat');
    expect(parseTab('nope')).toBe('overview');
    expect(parseTab(null)).toBe('overview');

    const task = {
      id: 't1', workSessionId: 'ws:1', title: 'Ship', status: 'active' as const,
      milestones: [{ label: 'a', completedAt: '2026-11-28T10:00:00.000Z' }, { label: 'b' }],
    };
    expect(milestoneProgress(task)).toEqual({ completed: 1, total: 2, percent: 50 });
    expect(milestoneProgress({ ...task, milestones: [] })).toBeNull();
  });

  it('builds context percentages only where used and capacity align', () => {
    const series = {
      'contextUsedTokens|agent:a1': [{ t: 1000, v: 50 }, { t: 2000, v: 80 }, { t: 3000, v: 10 }],
      'contextMaxTokens|agent:a1': [{ t: 1000, v: 100 }, { t: 2000, v: 0 }, { t: 3000, v: 200 }],
    };
    expect(contextPercentSeries(series, 'a1')).toEqual([{ t: 1000, v: 50 }, { t: 3000, v: 5 }]);
  });

  it('renders the tool integration name, version, connection and health', () => {
    holder.state = {
      snapshot: snapshot({ connections: [CONNECTION], integrations: [INTEGRATION] }),
      events: [],
      privacyMode: false,
    };
    const html = renderToStaticMarkup(<ToolIntegrationCard agent={AGENT} />);
    expect(html).toContain('Claude Code');
    expect(html).toContain('2.1.0');
    expect(html).toContain('degraded');
    expect(html).toContain('Adapter note: source stalled');
  });
});

describe('agent log rows', () => {
  it.each(['denied', 'interrupted', 'cancelled'] as const)('shows %s tool calls as warnings', (outcome) => {
    const event = {
      eventId: 'warning', hostSequence: 1, agentId: 'a1', type: 'tool.failed',
      severity: 'critical', payload: { tool: 'Bash', outcome },
    } as unknown as NormalizedEvent;
    expect(toolLogRows([event], 'a1', 10)).toMatchObject([{ level: 'WARN', text: `Bash ${outcome}` }]);
    expect(eventDotTone(event)).toBe('amber');
    expect(eventTitle(event, 'Agent')).toBe(`Bash ${outcome}`);
  });

  it('renders tool metadata as bounded log lines with failure levels', () => {
    const events = [
      { eventId: 'e1', hostSequence: 1, agentId: 'a1', type: 'tool.started', severity: 'info', payload: { tool: 'Read' } },
      { eventId: 'e2', hostSequence: 2, agentId: 'a1', type: 'tool.failed', severity: 'critical', payload: { tool: 'Bash' } },
      { eventId: 'e3', hostSequence: 3, agentId: 'a2', type: 'tool.started', severity: 'info', payload: { tool: 'Edit' } },
    ] as unknown as NormalizedEvent[];
    const rows = toolLogRows(events, 'a1', 10);
    expect(rows.map((row) => row.level)).toEqual(['ERROR', 'DEBUG']);
    expect(rows[0]?.text).toBe('Bash');
    expect(rows).toHaveLength(2);
  });
});

it('renders the linked task and milestone progress from streamed task events', () => {
  const base = snapshot({ agents: [{ ...AGENT, taskId: 'old' }], tasks: [] });
  const scope = {
    agentId: AGENT.id, taskId: 'live-task', workSessionId: 'ws1',
    observedTimestamp: '2026-11-28T10:00:00.000Z',
    source: { integrationId: 'claude-code', connectionId: 'c1' },
  };
  const events = [
    { ...scope, hostSequence: 1, type: 'task.started', payload: {
      ownerAgentId: AGENT.id, title: 'Live plan', stage: 'Review',
      milestones: [{ label: 'Old plan' }],
    } },
    { ...scope, hostSequence: 2, type: 'task.updated', payload: {
      title: 'Live plan', stage: 'Review',
      milestones: [{ label: 'Build', completedAt: scope.observedTimestamp }, { label: 'Review' }],
    } },
  ] as unknown as NormalizedEvent[];
  const updated = applyEventsToSnapshot(base, events);
  holder.state = { snapshot: updated };
  const agent = updated.agents[0] ?? AGENT;
  expect(agent.taskId).toBe('live-task');
  const html = renderToStaticMarkup(<CurrentTaskCard agent={agent} />);
  expect(html).toContain('Live plan');
  expect(html).toContain('active');
  expect(html).toContain('50%');
  expect(html).toContain('Review');
  expect(html).not.toContain('Old plan');

  holder.state = { snapshot: updated, privacyMode: true };
  const privateHtml = renderToStaticMarkup(<TaskTab agent={agent} />);
  expect(privateHtml).toContain('50%');
  expect(privateHtml).not.toMatch(/Live plan|>Review<|>Build</);
  const taskUpdate = events[1] as NormalizedEvent;
  expect(eventDetail(taskUpdate, true)).toBe('Hidden');
  expect(eventMeta(taskUpdate, true)).toContainEqual({ label: 'Task', value: 'Hidden' });
  expect(eventSummary(taskUpdate, new Map(), true)).toBe('Task updated: Hidden');

  const completedAt = '2026-11-28T10:02:00.000Z';
  const completed = applyEventsToSnapshot(updated, [
    { ...scope, hostSequence: 3, type: 'task.completed', observedTimestamp: completedAt,
      sourceTimestamp: '2026-11-28T10:01:00.000Z', payload: {} },
    { ...scope, hostSequence: 4, type: 'task.started', observedTimestamp: '2026-11-28T10:03:00.000Z',
      sourceTimestamp: '2026-11-28T10:00:00.000Z', payload: {} },
  ] as unknown as NormalizedEvent[]);
  expect(completed.tasks[0]).toMatchObject({ status: 'completed', completedAt });
});

it('marks the milestone named by the reported stage as in progress', () => {
  const task = {
    ...TASK,
    stage: 'Step B',
    milestones: [
      { label: 'Step A', completedAt: '2026-11-28T10:00:00.000Z' },
      { label: 'Step B' },
      { label: 'Step C' },
    ],
  } as unknown as Task;
  holder.state = { snapshot: snapshot({ tasks: [task] }), events: [], privacyMode: false };
  const html = renderToStaticMarkup(<TaskTab agent={AGENT} />);
  const rows = [...html.matchAll(/<li([^>]*)>([\s\S]*?)<\/li>/g)]
    .map((match) => ({ attrs: match[1] ?? '', body: match[2] ?? '' }));

  const current = rows.find((row) => row.body.includes('Step B'));
  expect(current?.attrs).toContain('data-current="true"');
  expect(current?.body).toContain('In progress');

  const pending = rows.find((row) => row.body.includes('Step C'));
  expect(pending?.body).toContain('Pending');
  expect(pending?.attrs).not.toContain('data-current="true"');
});

const AGENT = {
  id: 'a1', workSessionId: 'ws1', connectionId: 'c1', name: 'Claude Real', runtimeSessionIds: [],
  parentAgentId: null, status: 'active', statusProvenance: { quality: 'exact', method: 'reported' },
  lastObservedAt: null, projectId: 'p1', taskId: 't1', role: 'Worker',
} as unknown as AgentInstance;
const GROUP = { id: 'g1', name: 'Core Squad', agentIds: [], runtimeSessionIds: [] } as unknown as AgentGroup;
const PROJECT = { id: 'p1', name: 'Secret Project' } as unknown as Project;
const TASK = {
  id: 't1', workSessionId: 'ws1', title: 'Ship', status: 'active', ownerAgentId: 'a1', milestones: [],
} as unknown as Task;
const WORKTREE = {
  id: 'w1', projectId: 'p1', ownerAgentId: 'a1', rootPath: '/repo/secret',
  attribution: { quality: 'exact', method: 'reported', asOf: '2026-11-28T10:00:00.000Z' },
  branch: { value: 'feature/secret', quality: 'exact' },
  dirty: { value: true, quality: 'exact' },
  changedFiles: { value: 3, quality: 'exact' },
  insertions: { value: 10, quality: 'exact' },
  deletions: { value: 2, quality: 'exact' },
} as unknown as Worktree;
const CONNECTION = {
  id: 'c1', integrationId: 'claude', label: 'Claude Code',
  health: { status: 'degraded', lastEventAt: '2026-11-28T10:05:00.000Z', reason: 'source stalled' },
} as unknown as Connection;
const INTEGRATION = {
  id: 'claude', name: 'Claude Code', supportedVersions: ['1'], detectedVersion: '2.1.0',
  capabilities: { messageContents: true, toolCalls: true, fileChanges: false },
} as unknown as ToolIntegration;

function snapshot(overrides: Partial<Record<string, unknown>> = {}): DashboardSnapshot {
  return {
    workSession: {
      id: 'ws1', startedAt: '2026-11-28T09:00:00.000Z', status: 'active',
      captureContent: true, retainAnonymousAggregates: false,
    },
    agents: [AGENT], groups: [], projects: [], tasks: [TASK], worktrees: [],
    alerts: [], connections: [], integrations: [], runtimeSessions: [], panels: [], notes: [],
    rollups: [], samples: [], recentEvents: [], throughHostSequence: 0,
    ...overrides,
  } as unknown as DashboardSnapshot;
}

describe('shared pseudonyms and privacy masking', () => {
  it('derives one stable index per entity from snapshot order', () => {
    const index = buildPseudonymIndex(snapshot({ agents: [AGENT, { ...AGENT, id: 'a2', name: 'Second' }] }));
    expect(agentPseudonymIndex(index, 'a1')).toBe(0);
    expect(agentPseudonymIndex(index, 'a2')).toBe(1);
    expect(agentPseudonymIndex(index, 'missing')).toBe(0);
    expect(groupPseudonymIndex(index, 'g1')).toBe(0);
    expect(projectPseudonymIndex(index, 'p1')).toBe(0);
    expect(agentPseudonymIndex(buildPseudonymIndex(snapshot()), 'a1')).toBe(0);
  });

  it('masks the group overview tag with the shared group index', () => {
    holder.state = { snapshot: snapshot({ groups: [GROUP] }), events: [], privacyMode: true };
    const html = renderToStaticMarkup(<OverviewTab agent={null} group={GROUP} members={[]} />);
    expect(html).toContain('Agent 1');
    expect(html).not.toContain('Core Squad');
  });

  it('masks the task owner with the agent global index', () => {
    holder.state = { snapshot: snapshot(), events: [], privacyMode: true };
    const html = renderToStaticMarkup(<TaskTab agent={AGENT} />);
    expect(html).toContain('Agent 1');
    expect(html).not.toContain('Claude Real');
  });

  it('masks project names and branch labels in the Git tab and cards', () => {
    holder.state = {
      snapshot: snapshot({ projects: [PROJECT], worktrees: [WORKTREE] }),
      events: [],
      privacyMode: true,
    };
    const git = renderToStaticMarkup(<GitTab agent={AGENT} />);
    expect(git).toContain('Project 1');
    expect(git).not.toContain('Secret Project');
    expect(git).not.toContain('feature/secret');
    expect(git).toContain('worktree-1');

    const worktree = renderToStaticMarkup(<WorktreeCard agent={AGENT} />);
    expect(worktree).toContain('Project 1');
    expect(worktree).not.toContain('Secret Project');
    expect(worktree).not.toContain('feature/secret');
    expect(worktree).toContain('worktree-1');

    const integration = renderToStaticMarkup(<ToolIntegrationCard agent={AGENT} />);
    expect(integration).not.toContain('feature/secret');
    expect(integration).toContain('worktree-1');
  });
});

describe('Chat Inspector privacy guards', () => {
  function loaded(): ConversationView {
    let state = conversationReducer(INITIAL_CONVERSATION, { type: 'begin', sessionId: 'ws1', token: 1 });
    state = conversationReducer(state, {
      type: 'loaded', sessionId: 'ws1', token: 1,
      payload: { agentId: 'a1', captureEnabled: true, entries: [entry('m1', 'secret text')] },
    });
    return state;
  }

  it('renders entries only for the active WorkSession', () => {
    const view = loaded();
    expect(visibleEntries(view, 'ws1')).toHaveLength(1);
    expect(visibleEntries(view, 'ws2')).toEqual([]);
    expect(visibleEntries(view, null)).toEqual([]);
  });

  it('renders ChatTab blurred with Copy disabled while privacy mode is on', () => {
    holder.state = {
      snapshot: snapshot({ workSession: { id: 'ws1', startedAt: '2026-11-28T09:00:00.000Z', status: 'active', captureContent: true, retainAnonymousAggregates: false } }),
      privacyMode: true,
      events: [],
    };
    const html = renderToStaticMarkup(<ChatTab agentId="a1" />);
    expect(html).not.toContain('secret text');
    expect(html).toContain('Conversation capture is off');
  });
  it('keeps Copy unavailable until a blurred entry is revealed', () => {
    expect(canCopyEntry('secret', true, false)).toBe(false);
    expect(canCopyEntry('secret', true, true)).toBe(true);
    expect(canCopyEntry('secret', false, false)).toBe(true);
    expect(canCopyEntry(null, false, false)).toBe(false);
  });

  it('rejects a limit the UI does not offer', () => {
    expect(parseConversationLimit('25', 10)).toBe(25);
    expect(parseConversationLimit('2.5', 10)).toBe(10);
    expect(parseConversationLimit('0', 10)).toBe(10);
    expect(parseConversationLimit('100', 10)).toBe(10);
    expect(parseConversationLimit('not-a-number', 25)).toBe(25);
  });
});

describe('agent drilldown header layout', () => {
  const agentCss = readFileSync(new URL('../../src/screens/agent/agent.css', import.meta.url), 'utf8');
  const overviewCss = readFileSync(new URL('../../src/styles/overview.css', import.meta.url), 'utf8');

  it('keeps long names wrapping on the detail page and truncates only in overview cards', () => {
    // Overview cards carry the truncating rule on their own name row/class.
    expect(overviewCss).toMatch(/\.agent-name-row \.agent-name \{[^}]*white-space: nowrap/);
    expect(agentCss).toMatch(/\.dr-name \{[^}]*overflow-wrap: anywhere/);
    // The drill-down header has no truncating rule, scoped or not.
    expect(agentCss).not.toMatch(/\.dr-name[^}]*white-space: nowrap/);
  });
});
