import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  Connection, DashboardSnapshot, Project, ToolIntegration,
} from '@aidash/contracts';
import { CAPABILITY_KEYS } from '@aidash/contracts';
import { HostUnreachableState, NoAgentsState, NoProjectsNote } from '../../src/components/states/EmptyStates';
import { enabledAdapters, lastSeenMessage, sourceLocation } from '../../src/components/states/helpers';

const CAPABILITIES = Object.fromEntries(CAPABILITY_KEYS.map((key) => [key, true])) as ToolIntegration['capabilities'];

function connection(integrationId: string, label: string): Connection {
  return {
    id: `integration:${integrationId}`,
    integrationId,
    label,
    health: { status: 'healthy', lastEventAt: null },
  };
}

function tool(id: string, name: string): ToolIntegration {
  return {
    id,
    name,
    supportedVersions: [],
    detectedVersion: null,
    capabilities: CAPABILITIES,
  };
}

function project(id: string, name: string): Project {
  return { id, name, provenance: { quality: 'exact', method: 'reported' } };
}

describe('empty state helpers', () => {
  it('shows the host-reported source location and never invents a path', () => {
    const roots = { claude: '~/.claude/projects', codex: '~/.codex/sessions' };
    expect(sourceLocation('claude', roots)).toBe('~/.claude/projects');
    expect(sourceLocation('codex', roots)).toBe('~/.codex/sessions');
    // The passive Claude adapter id resolves through the shared catalog alias.
    expect(sourceLocation('claude-code', roots)).toBe(sourceLocation('claude', roots));
    // A tool the host did not resolve to an approved root stays explicitly unknown.
    expect(sourceLocation('some-other-tool', roots)).toBe('source managed by the host');
    expect(sourceLocation('claude', null)).toBe('source managed by the host');
  });

  it('formats the host last-seen age and falls back to no data', () => {
    const now = Date.parse('2026-12-12T10:10:00.000Z');
    expect(lastSeenMessage('2026-12-12T10:08:00.000Z', now)).toBe('Last seen 2m ago');
    expect(lastSeenMessage(null, now)).toBe('No data received yet');
    expect(lastSeenMessage('not-a-date', now)).toBe('No data received yet');
  });

  it('lists each enabled adapter once with its host-reported read location', () => {
    const adapters = enabledAdapters(
      [connection('claude', 'Claude Code'), connection('claude', 'Claude Code again')],
      [tool('claude', 'Claude Code')],
      { claude: '~/.claude/projects' },
    );
    expect(adapters).toEqual([{
      id: 'claude',
      name: 'Claude Code',
      location: '~/.claude/projects',
    }]);
  });
});

describe('host unreachable state', () => {
  it('shows a reconnecting indicator with the age of the last host observation', () => {
    const html = renderToStaticMarkup(
      <HostUnreachableState
        connection="reconnecting"
        asOf="2026-12-12T10:08:00.000Z"
        now={Date.parse('2026-12-12T10:10:00.000Z')}
        onRetry={() => undefined}
      />,
    );
    expect(html).toContain('Reconnecting to the host');
    expect(html).toContain('Reconnecting');
    expect(html).toContain('Last seen 2m ago');
    expect(html).toContain('Retry now');
  });

  it('explains that no snapshot was ever received when nothing was observed yet', () => {
    const html = renderToStaticMarkup(
      <HostUnreachableState connection="disconnected" asOf={null} now={Date.now()} onRetry={() => undefined} />,
    );
    expect(html).toContain('The host is unreachable');
    expect(html).toContain('No data received yet');
    expect(html).toContain('one-way observer');
  });

  it('reports a connected host without its first snapshot as waiting, not unreachable', () => {
    const html = renderToStaticMarkup(
      <HostUnreachableState connection="connected" asOf={null} now={Date.now()} onRetry={() => undefined} />,
    );
    expect(html).toContain('Connected — waiting for the first snapshot');
    expect(html).toContain('Connected');
    expect(html).toContain('Waiting for the first snapshot');
    expect(html).not.toContain('unreachable');
    expect(html).not.toContain('Offline');
    expect(html).not.toContain('No data received yet');
  });
});

describe('no projects note', () => {
  it('renders a visible note about missing projects on its own', () => {
    const html = renderToStaticMarkup(<NoProjectsNote />);
    expect(html).toContain('No projects reported yet');
  });
});

describe('no agents state', () => {
  it('shows which adapters are enabled and where the host says they look', () => {
    const html = renderToStaticMarkup(
      <NoAgentsState
        snapshotConnections={[]}
        snapshotIntegrations={[]}
        projects={[project('p1', 'Demo project')]}
        integrationsData={{
          integrations: [tool('claude', 'Claude Code'), tool('codex', 'Codex')],
          connections: [connection('claude', 'Claude Code'), connection('codex', 'Codex')],
          detected: [],
          health: {},
          discovery: 'ok',
          sourceRoots: { claude: '~/.claude/projects', codex: '~/.codex/sessions' },
        }}
      />,
    );
    expect(html).toContain('No agents detected yet');
    expect(html).toContain('Claude Code');
    expect(html).toContain('~/.claude/projects');
    expect(html).toContain('Codex');
    expect(html).toContain('~/.codex/sessions');
    expect(html).toContain('aria-label="Enabled coding tools"');
  });

  it('prefers the authoritative enablement view over the snapshot connections', () => {
    const html = renderToStaticMarkup(
      <NoAgentsState
        snapshotConnections={[]}
        snapshotIntegrations={[]}
        projects={[]}
        integrationsData={{
          integrations: [tool('opencode', 'OpenCode')],
          connections: [connection('opencode', 'OpenCode')],
          detected: [],
          health: {},
          discovery: 'ok',
          sourceRoots: { opencode: '~/.local/share/opencode' },
        }}
      />,
    );
    expect(html).toContain('OpenCode');
    expect(html).toContain('~/.local/share/opencode');
  });

  it('does not invent a read location when the host reports none', () => {
    const html = renderToStaticMarkup(
      <NoAgentsState
        snapshotConnections={[connection('custom-tool', 'Custom Tool')]}
        snapshotIntegrations={[]}
        projects={[]}
      />,
    );
    expect(html).toContain('Custom Tool');
    expect(html).toContain('source managed by the host');
    expect(html).not.toContain('~/.custom');
  });

  it('says it is checking while discovery loads instead of claiming no tools', () => {
    // Server rendering never runs effects, so the fetch is still in flight here.
    const html = renderToStaticMarkup(
      <NoAgentsState snapshotConnections={[]} snapshotIntegrations={[]} projects={[]} />,
    );
    expect(html).toContain('Checking which coding tools are enabled');
    expect(html).not.toContain('No coding tools are enabled yet');
  });

  it('says no tools are enabled yet once discovery resolves empty', () => {
    const html = renderToStaticMarkup(
      <NoAgentsState
        snapshotConnections={[]}
        snapshotIntegrations={[]}
        projects={[]}
        integrationsData={{ integrations: [], connections: [], detected: [], health: {}, discovery: 'ok' }}
      />,
    );
    expect(html).toContain('No coding tools are enabled yet');
    expect(html).not.toContain('Checking which coding tools are enabled');
  });

  it('does not claim none are enabled when discovery is unavailable', () => {
    const html = renderToStaticMarkup(
      <NoAgentsState snapshotConnections={[]} snapshotIntegrations={[]} projects={[]} integrationsData={null} />,
    );
    expect(html).toContain('Enabled coding tools could not be confirmed');
    expect(html).not.toContain('No coding tools are enabled yet');
  });

  it('does not present snapshot connections as confirmed when discovery failed', () => {
    const html = renderToStaticMarkup(
      <NoAgentsState
        snapshotConnections={[connection('claude', 'Claude Code')]}
        snapshotIntegrations={[tool('claude', 'Claude Code')]}
        projects={[]}
        integrationsData={null}
      />,
    );
    expect(html).toContain('Enabled coding tools could not be confirmed');
    expect(html).not.toContain('These adapters are enabled');
    expect(html).not.toContain('aria-label="Enabled coding tools"');
  });

  it('notes when no projects have been reported yet', () => {
    const none = renderToStaticMarkup(
      <NoAgentsState snapshotConnections={[]} snapshotIntegrations={[]} projects={[]} />,
    );
    expect(none).toContain('No projects reported yet');

    const some = renderToStaticMarkup(
      <NoAgentsState
        snapshotConnections={[]}
        snapshotIntegrations={[]}
        projects={[project('p1', 'Demo project')]}
      />,
    );
    expect(some).not.toContain('No projects reported yet');
  });
});

/**
 * Screens subscribe through `useDashboard`; server rendering cannot seed a zustand
 * store, so this suite swaps the hook for a fixed state and still exercises the
 * real selectors and empty-state components.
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

describe('screen empty states', () => {
  it('overview shows the enabled adapters when no agent is observed', async () => {
    holder.state = {
      snapshot: snapshot({
        connections: [connection('claude', 'Claude Code')],
        integrations: [tool('claude', 'Claude Code')],
      }),
      events: [],
      samples: [],
      series: {},
      configuredPanels: null,
      agentRoles: null,
      panelSelection: null,
      connection: 'connected',
      privacyMode: false,
    };
    const { Overview } = await import('../../src/screens/overview');
    const html = renderToStaticMarkup(<Overview />);
    expect(html).toContain('No agents detected yet');
    expect(html).toContain('Claude Code');
  });

  it('overview offers a reconnecting state with the last-seen age instead of a bare wait message', async () => {
    holder.state = {
      snapshot: snapshot({ asOf: new Date(Date.now() - 120_000).toISOString() }),
      events: [],
      samples: [],
      series: {},
      configuredPanels: null,
      agentRoles: null,
      panelSelection: null,
      connection: 'reconnecting',
      privacyMode: false,
    };
    const { Overview } = await import('../../src/screens/overview');
    const html = renderToStaticMarkup(<Overview />);
    expect(html).toContain('Reconnecting to the host');
    expect(html).toContain('Reconnecting');
    expect(html).toContain('Last seen 2m ago');
    expect(html).not.toContain('Waiting for the host');
    expect(html).not.toContain('No data received yet');
  });

  it('timeline shows the enabled adapters when no agent has reported yet', async () => {
    holder.state = {
      snapshot: snapshot({
        connections: [connection('codex', 'Codex')],
        integrations: [tool('codex', 'Codex')],
        projects: [],
      }),
      events: [],
      samples: [],
      series: {},
      connection: 'connected',
      privacyMode: false,
    };
    const { Timeline } = await import('../../src/screens/timeline');
    const html = renderToStaticMarkup(<Timeline />);
    expect(html).toContain('No agents detected yet');
    expect(html).toContain('Codex');
  });
});
