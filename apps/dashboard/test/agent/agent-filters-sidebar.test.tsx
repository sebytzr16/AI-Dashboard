// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentInstance, DashboardSnapshot, Project } from '@aidash/contracts';
import { act } from 'react-dom/test-utils';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { AgentsSidebar } from '../../src/screens/agent/AgentsSidebar';
import {
  EMPTY_AGENT_FILTERS, parseAgentFilters, readAgentFiltersFromLocation, serializeAgentFilters,
  writeAgentFiltersToLocation,
} from '../../src/screens/agent/agentFilters';

const holder = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));

vi.mock('../../src/store', () => ({
  useDashboard: (selector: (state: unknown) => unknown) => selector(holder.state),
}));

const CLAUDE = {
  id: 'a1', workSessionId: 'ws1', connectionId: 'c1', name: 'Claude Worker', runtimeSessionIds: [],
  parentAgentId: null, status: 'active', statusProvenance: { quality: 'exact', method: 'reported' },
  lastObservedAt: null, projectId: 'p1', taskId: null, role: 'Worker', model: 'opus', provider: 'claude',
} as unknown as AgentInstance;
const CODEX = {
  ...CLAUDE, id: 'a2', name: 'Codex Helper', projectId: 'p2', model: 'gpt', provider: 'codex',
} as unknown as AgentInstance;
const PROJECTS = [
  { id: 'p1', name: 'Alpha Project' },
  { id: 'p2', name: 'Beta Project' },
] as unknown as Project[];

function snapshot(): DashboardSnapshot {
  return {
    workSession: {
      id: 'ws1', startedAt: '2026-11-28T09:00:00.000Z', status: 'active',
      captureContent: true, retainAnonymousAggregates: false,
    },
    agents: [CLAUDE, CODEX], groups: [], projects: PROJECTS, tasks: [], worktrees: [],
    alerts: [], connections: [], integrations: [], runtimeSessions: [], panels: [], notes: [],
    rollups: [], samples: [], recentEvents: [], throughHostSequence: 0,
  } as unknown as DashboardSnapshot;
}

let container: HTMLDivElement;
let root: Root;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.scrollTo = (() => undefined) as typeof window.scrollTo;
});

beforeEach(() => {
  holder.state = { snapshot: snapshot(), privacyMode: false, agentRoles: null };
  window.history.replaceState(null, '', '/agents/a1');
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

function renderSidebar(): void {
  act(() => {
    root.render(<AgentsSidebar activeId="a1" />);
  });
}

function rows(): number {
  return container.querySelectorAll('.dr-sidebar-row').length;
}

function searchInput(): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>('input[data-agent-filter-input]');
  if (!input) throw new Error('search input not rendered');
  return input;
}

function type(value: string): void {
  const input = searchInput();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('agent filter hash helpers', () => {
  it('keeps a bare fragment verbatim instead of turning it into a parameter', () => {
    expect(serializeAgentFilters(EMPTY_AGENT_FILTERS, '#main-content')).toBe('#main-content');
    expect(serializeAgentFilters(EMPTY_AGENT_FILTERS, '#/agents/a1')).toBe('#/agents/a1');

    const serialized = serializeAgentFilters({ query: 'opus', statuses: [], providers: [] }, '#main-content');
    expect(serialized).toBe('#main-content&q=opus');
    expect(serialized).not.toContain('main-content=');
    expect(parseAgentFilters(serialized).query).toBe('opus');
  });

  it('drops filter params from a bare fragment when the filters are cleared', () => {
    expect(serializeAgentFilters(EMPTY_AGENT_FILTERS, '#main-content&q=opus')).toBe('#main-content');
    expect(serializeAgentFilters(EMPTY_AGENT_FILTERS, '#main-content&status=active&provider=claude')).toBe('#main-content');
  });

  it('replaces filter params in a bare fragment instead of appending duplicates', () => {
    let hash = '#main-content';
    for (const query of ['c', 'co', 'cod', 'code', 'codex']) {
      hash = serializeAgentFilters({ query, statuses: [], providers: [] }, hash);
    }
    expect(hash).toBe('#main-content&q=codex');
    expect(parseAgentFilters(hash).query).toBe('codex');
  });

  it('reads and writes the filters through window.location', () => {
    window.history.replaceState(null, '', '/agents/a1#q=opus&status=active');
    expect(readAgentFiltersFromLocation()).toEqual({ query: 'opus', statuses: ['active'], providers: [] });

    writeAgentFiltersToLocation({ query: 'codex', statuses: [], providers: ['codex'] });
    expect(window.location.hash).toBe('#q=codex&provider=codex');
    expect(readAgentFiltersFromLocation()).toEqual({ query: 'codex', statuses: [], providers: ['codex'] });
  });
});

describe('AgentsSidebar URL wiring', () => {
  it('writes the typed query to the hash and filters the rows', () => {
    renderSidebar();
    expect(rows()).toBe(2);

    type('codex');
    expect(window.location.hash).toBe('#q=codex');
    expect(rows()).toBe(1);
    expect(container.textContent).toContain('Codex Helper');
    expect(container.textContent).not.toContain('Claude Worker');
  });

  it('restores the filters on load and keeps the hash when a row is clicked', () => {
    window.history.replaceState(null, '', '/agents/a1#q=opus');
    renderSidebar();
    expect(searchInput().value).toBe('opus');
    expect(rows()).toBe(1);

    const row = container.querySelector<HTMLAnchorElement>('.dr-sidebar-row');
    act(() => {
      row?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(window.location.hash).toBe('#q=opus');
    expect(searchInput().value).toBe('opus');
  });

  it('follows a same-document hash change and a back/forward popstate', () => {
    renderSidebar();

    window.history.replaceState(null, '', '/agents/a1#q=codex');
    act(() => {
      window.dispatchEvent(new Event('hashchange'));
    });
    expect(searchInput().value).toBe('codex');
    expect(rows()).toBe(1);

    window.history.replaceState(null, '', '/agents/a1#q=alpha');
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(searchInput().value).toBe('alpha');
    expect(rows()).toBe(1);
    expect(container.textContent).toContain('Claude Worker');
  });
});
