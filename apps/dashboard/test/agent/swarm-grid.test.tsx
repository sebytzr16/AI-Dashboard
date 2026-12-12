// @vitest-environment jsdom
import { useCallback, useState } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentGroup, AgentInstance, DashboardSnapshot } from '@aidash/contracts';

/**
 * The swarm grid is a read-only drawer over the existing store snapshot. These tests
 * exercise the grouping selector, a 150-agent capped render and the tap-to-focus path.
 */
const holder = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));

vi.mock('../../src/store', () => ({
  useDashboard: (selector: (state: unknown) => unknown) => selector(holder.state),
}));

vi.mock('../../src/app/router', () => ({ navigate: vi.fn() }));

import { navigate } from '../../src/app/router';
import { AgentsSidebar } from '../../src/screens/agent/AgentsSidebar';
import { SWARM_RENDER_LIMIT, SwarmGrid } from '../../src/screens/agent/SwarmGrid';
import { swarmGrouping } from '../../src/store/selectors';

const FOCUSABLE = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function agent(id: string, overrides: Partial<AgentInstance> = {}): AgentInstance {
  return {
    id,
    workSessionId: 'ws1',
    connectionId: 'connection:1',
    name: `Agent ${id}`,
    runtimeSessionIds: [],
    parentAgentId: null,
    status: 'idle',
    statusProvenance: { quality: 'exact', method: 'reported' },
    lastObservedAt: '2026-12-12T11:00:00.000Z',
    ...overrides,
  };
}

function snapshot(agents: readonly AgentInstance[], groups: readonly AgentGroup[] = []): DashboardSnapshot {
  return {
    workSession: {
      id: 'ws1', startedAt: '2026-12-12T10:00:00.000Z', status: 'active',
      captureContent: false, retainAnonymousAggregates: false,
    },
    agents,
    groups,
    projects: [],
    tasks: [],
    worktrees: [],
    alerts: [],
    connections: [],
    integrations: [],
    runtimeSessions: [],
    panels: [],
    notes: [],
    rollups: [],
    samples: [],
    recentEvents: [],
    throughHostSequence: 0,
  } as unknown as DashboardSnapshot;
}

describe('swarm grouping selector', () => {
  const agents = [
    agent('a:parent', { name: 'Orchestrator', status: 'idle' }),
    agent('a:busy', {
      parentAgentId: 'a:parent', status: 'idle', effectiveStatus: 'active',
      lastObservedAt: '2026-12-12T10:58:00.000Z',
    }),
    agent('a:quiet', {
      parentAgentId: 'a:parent', status: 'idle', lastObservedAt: '2026-12-12T11:00:00.000Z',
    }),
    agent('a:loose', { status: 'failed', lastObservedAt: '2026-12-12T11:05:00.000Z' }),
  ];
  const groups: AgentGroup[] = [
    { id: 'g1', name: 'Core Squad', agentIds: ['a:loose', 'a:missing'], runtimeSessionIds: [] },
  ];

  it('puts every agent in exactly one group, keeping a parent with its swarm', () => {
    const grouping = swarmGrouping(agents, groups);
    expect(grouping.total).toBe(4);

    const ids = grouping.groups.flatMap((group) => group.members.map((member) => member.id));
    expect(ids).toHaveLength(4);
    expect(new Set(ids).size).toBe(4);

    const parentGroup = grouping.groups.find((group) => group.kind === 'parent');
    expect(parentGroup).toMatchObject({ id: 'a:parent', label: 'Orchestrator', busyCount: 1 });
    // The parent sits with its children; the busy child leads the ordering.
    expect(parentGroup?.members.map((member) => member.id)).toEqual(['a:busy', 'a:parent', 'a:quiet']);

    const squad = grouping.groups.find((group) => group.id === 'g1');
    expect(squad?.members.map((member) => member.id)).toEqual(['a:loose']);
  });

  it('ranks groups with live work first and keeps ordering deterministic', () => {
    const grouping = swarmGrouping(agents, groups);
    expect(grouping.groups[0]?.kind).toBe('parent');
    expect(grouping.groups.map((group) => group.id)).toEqual(['a:parent', 'g1']);
    expect(swarmGrouping(agents, groups)).toBe(grouping);
  });
});

let container: HTMLDivElement;
let root: Root;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  vi.mocked(navigate).mockClear();
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

function swarmAgents(): AgentInstance[] {
  return Array.from({ length: 150 }, (_, index) => agent(`a${index}`, {
    status: index % 5 === 0 ? 'active' : 'idle',
    lastObservedAt: `2026-12-12T11:${String(index % 60).padStart(2, '0')}:00.000Z`,
  }));
}

function swarmGroups(agents: readonly AgentInstance[]): AgentGroup[] {
  return [
    { id: 'g1', name: 'Alpha', agentIds: agents.slice(0, 75).map((item) => item.id), runtimeSessionIds: [] },
    { id: 'g2', name: 'Beta', agentIds: agents.slice(75).map((item) => item.id), runtimeSessionIds: [] },
  ];
}

function SwarmHarness({ onClose }: { onClose?: () => void }) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => {
    setOpen(false);
    onClose?.();
  }, [onClose]);
  return (
    <>
      <button type="button" data-testid="opener" onClick={() => setOpen(true)}>Grid</button>
      <SwarmGrid open={open} activeId="a0" onClose={close} />
    </>
  );
}

describe('swarm grid drawer', () => {
  it('caps rendered tiles so large swarms stay smooth', () => {
    const agents = swarmAgents();
    holder.state = { snapshot: snapshot(agents, swarmGroups(agents)), privacyMode: false };

    const html = renderToStaticMarkup(
      <SwarmGrid open activeId="a0" onClose={() => undefined} />,
    );

    const tiles = html.match(/class="dr-swarm-tile"/g) ?? [];
    expect(tiles).toHaveLength(SWARM_RENDER_LIMIT);
    expect(tiles.length).toBeLessThan(150);
    expect(html).toContain('Alpha');
    expect(html).toContain('Beta');
    expect(html).toContain('data-status="active"');
    expect(html).toContain('data-agent-id="a0"');
    expect(html).not.toContain('data-agent-id="a149"');
    expect(html).toContain('Show all 150 agents');
  });

  it('reveals the remaining agents on demand', async () => {
    const agents = swarmAgents();
    holder.state = { snapshot: snapshot(agents, swarmGroups(agents)), privacyMode: false };

    await act(async () => {
      root.render(<SwarmGrid open activeId="a0" onClose={() => undefined} />);
    });

    expect(container.querySelectorAll('.dr-swarm-tile')).toHaveLength(SWARM_RENDER_LIMIT);
    const more = container.querySelector<HTMLButtonElement>('.dr-swarm-more');
    expect(more).not.toBeNull();
    expect(more?.textContent).toContain('150');

    await act(async () => {
      more?.click();
    });

    expect(container.querySelectorAll('.dr-swarm-tile')).toHaveLength(150);
    expect(container.querySelector('.dr-swarm-more')).toBeNull();
  });

  it('focuses a colon-shaped agent id on the same URL as the sidebar row', async () => {
    const agents = [
      agent('a:parent', { name: 'Orchestrator' }),
      agent('a:child', { name: 'Worker', parentAgentId: 'a:parent' }),
    ];
    holder.state = { snapshot: snapshot(agents), privacyMode: false, agentRoles: null };

    await act(async () => {
      root.render(<AgentsSidebar activeId="a:parent" />);
    });

    const row = container.querySelector<HTMLAnchorElement>('a.dr-sidebar-row[href="/agents/a%3Aparent"]');
    expect(row).not.toBeNull();
    await act(async () => {
      row?.click();
    });

    expect(navigate).toHaveBeenCalledTimes(1);
    const sidebarPath = vi.mocked(navigate).mock.calls[0]?.[0];
    expect(sidebarPath).toBe('/agents/a%3Aparent');
    vi.mocked(navigate).mockClear();

    const onClose = vi.fn();
    await act(async () => {
      root.render(<SwarmGrid open activeId="a:parent" onClose={onClose} />);
    });

    const tile = container.querySelector<HTMLButtonElement>('[data-agent-id="a:parent"]');
    expect(tile).not.toBeNull();
    await act(async () => {
      tile?.click();
    });

    expect(navigate).toHaveBeenCalledWith(sidebarPath);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('skips swarm grouping work while the drawer is closed', async () => {
    const raw = swarmAgents();
    let touches = 0;
    const counted = new Proxy(raw, {
      get(target, property, receiver) {
        if (property === 'map' || property === 'filter' || property === Symbol.iterator) touches += 1;
        return Reflect.get(target, property, receiver);
      },
    }) as AgentInstance[];
    const groups = swarmGroups(raw);
    const onClose = () => undefined;

    holder.state = { snapshot: snapshot(counted, groups), privacyMode: false };
    await act(async () => {
      root.render(<SwarmGrid open={false} activeId="a0" onClose={onClose} />);
    });
    expect(container.querySelector('.dr-swarm-drawer')).toBeNull();

    // A closed drawer must not pay the grouping cost on every snapshot batch.
    holder.state = { snapshot: snapshot(counted, groups), privacyMode: false };
    await act(async () => {
      root.render(<SwarmGrid open={false} activeId="a0" onClose={onClose} />);
    });

    expect(touches).toBe(0);

    // Opening it must compute the real grouping once.
    await act(async () => {
      root.render(<SwarmGrid open activeId="a0" onClose={onClose} />);
    });
    expect(touches).toBeGreaterThan(0);
    expect(container.querySelectorAll('.dr-swarm-tile').length).toBeGreaterThan(0);
  });

  it('keeps unchanged tiles mounted when a batch replaces only the snapshot object', async () => {
    const agents = Array.from({ length: 40 }, (_, index) => agent(`a${index}`));
    const nameReads: string[] = [];
    const counted = agents.map((item) => new Proxy(item, {
      get(target, property, receiver) {
        if (property === 'name') nameReads.push(item.id);
        return Reflect.get(target, property, receiver);
      },
    }));
    const groups = swarmGroups(counted);
    const first = snapshot(counted, groups);
    holder.state = { snapshot: first, privacyMode: false };
    const onClose = () => undefined;
    let parentRenders = 0;
    function CountedSwarm() {
      parentRenders += 1;
      return <SwarmGrid open activeId="a0" onClose={onClose} />;
    }

    await act(async () => {
      root.render(<CountedSwarm />);
    });
    nameReads.length = 0;

    holder.state = { snapshot: { ...first, throughHostSequence: 1 }, privacyMode: false };
    await act(async () => {
      root.render(<CountedSwarm />);
    });

    // The grid re-rendered; only the memoized tiles had to stay put.
    expect(parentRenders).toBe(2);
    expect(container.querySelectorAll('.dr-swarm-tile').length).toBeGreaterThan(0);
    expect(nameReads).toEqual([]);
  });

  it('traps Tab focus, marks the background inert and restores the opener on close', async () => {
    const agents = swarmAgents();
    holder.state = { snapshot: snapshot(agents, swarmGroups(agents)), privacyMode: false };

    await act(async () => {
      root.render(<SwarmHarness />);
    });

    const opener = container.querySelector<HTMLButtonElement>('[data-testid="opener"]');
    expect(opener).not.toBeNull();
    opener?.focus();

    await act(async () => {
      opener?.click();
    });

    const drawer = container.querySelector<HTMLElement>('.dr-swarm-drawer');
    expect(drawer).not.toBeNull();
    expect(document.activeElement).toBe(container.querySelector('.dr-swarm-close'));
    expect(opener?.hasAttribute('inert')).toBe(true);

    const focusable = Array.from(drawer?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []);
    const last = focusable[focusable.length - 1];
    last?.focus();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    });
    expect(document.activeElement).toBe(focusable[0]);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });

    expect(container.querySelector('.dr-swarm-drawer')).toBeNull();
    expect(document.activeElement).toBe(opener);
    expect(opener?.hasAttribute('inert')).toBe(false);
  });

  it('leaves a background already inert by another overlay inert after closing', async () => {
    const agents = swarmAgents();
    holder.state = { snapshot: snapshot(agents, swarmGroups(agents)), privacyMode: false };
    const alreadyInert = document.createElement('div');
    alreadyInert.setAttribute('inert', '');
    document.body.appendChild(alreadyInert);

    try {
      await act(async () => {
        root.render(<SwarmHarness />);
      });

      const opener = container.querySelector<HTMLButtonElement>('[data-testid="opener"]');
      opener?.focus();
      await act(async () => {
        opener?.click();
      });

      expect(container.querySelector('.dr-swarm-drawer')).not.toBeNull();
      expect(alreadyInert.hasAttribute('inert')).toBe(true);

      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });

      expect(container.querySelector('.dr-swarm-drawer')).toBeNull();
      expect(alreadyInert.hasAttribute('inert')).toBe(true);
    } finally {
      alreadyInert.remove();
    }
  });
});
