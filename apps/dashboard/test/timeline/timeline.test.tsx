import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { SCHEMA_VERSION } from '@aidash/contracts';
import type {
  AgentInstance, DashboardSnapshot, EventPayloads, EventSource, EventType, NormalizedEvent,
} from '@aidash/contracts';
import { Timeline } from '../../src/screens/timeline';
import { MinuteChart } from '../../src/screens/timeline/MinuteChart';
import { EventRow } from '../../src/screens/timeline/EventRow';
import { EventDetails } from '../../src/screens/timeline/EventDetails';
import { formatClock24h } from '../../src/lib/format';
import {
  buildTimelineRows, defaultFilters, eventsPerMinute, splitByPause,
} from '../../src/screens/timeline/filters';
import type { TimelineFilters } from '../../src/screens/timeline/filters';

/**
 * The screen subscribes through `useDashboard`; server rendering cannot seed a
 * zustand store, so this suite renders from a fixed store state instead.
 */
const holder = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));

vi.mock('../../src/store', () => ({
  useDashboard: (selector: (state: unknown) => unknown) => selector(holder.state),
}));

beforeEach(() => {
  holder.state = { snapshot: null, events: [], privacyMode: false };
});

const SOURCE: EventSource = {
  integrationId: 'claude-code',
  sourceVersion: '1.0.0',
  connectionId: 'conn:1',
  sourceSessionId: 'session:1',
  method: 'hook',
};
const NOW = Date.parse('2026-11-28T12:00:00.000Z');

let eventSeq = 0;
let hostSeq = 0;

interface EventOptions {
  agentId?: string;
  projectId?: string;
  taskId?: string;
  at: string;
  severity?: 'info' | 'warning' | 'critical';
}

function makeEvent(type: EventType, payload: EventPayloads[EventType], options: EventOptions): NormalizedEvent {
  eventSeq += 1;
  hostSeq += 1;
  return {
    type,
    payload,
    eventId: `evt:${eventSeq}`,
    schemaVersion: SCHEMA_VERSION,
    source: SOURCE,
    workSessionId: 'ws:1',
    severity: options.severity ?? 'info',
    quality: 'exact',
    containsSensitiveContent: false,
    observedTimestamp: options.at,
    hostSequence: hostSeq,
    ...(options.agentId ? { agentId: options.agentId } : {}),
    ...(options.projectId ? { projectId: options.projectId } : {}),
    ...(options.taskId ? { taskId: options.taskId } : {}),
  } as unknown as NormalizedEvent;
}

const AGENTS = [
  { id: 'a1', name: 'Claude', projectId: 'p1' },
  { id: 'a2', name: 'Codex', projectId: 'p2' },
] as unknown as AgentInstance[];

function sampleEvents(): NormalizedEvent[] {
  return [
    makeEvent('tool.started', { tool: 'Read' }, { agentId: 'a1', projectId: 'p1', at: '2026-11-28T11:50:00.000Z' }),
    makeEvent('task.completed', { title: 'Ship the timeline' }, { agentId: 'a1', projectId: 'p1', at: '2026-11-28T11:51:00.000Z' }),
    makeEvent('git.changed', {
      branch: 'main', dirty: true, changedFiles: 12, insertions: 642, deletions: 38,
    }, { agentId: 'a1', at: '2026-11-28T11:52:00.000Z' }),
    makeEvent('alert.raised', { alertId: 'al:1', ruleId: 'rule:1', title: 'Context nearly full' }, {
      agentId: 'a1', at: '2026-11-28T11:53:00.000Z', severity: 'critical',
    }),
    makeEvent('tool.completed', { tool: 'Bash' }, { agentId: 'a2', projectId: 'p2', at: '2026-11-28T11:54:00.000Z' }),
    makeEvent('agent.status', {
      status: 'idle', statusProvenance: { quality: 'exact', method: 'reported' },
    }, { agentId: 'a2', at: '2026-11-28T09:30:00.000Z' }),
  ];
}

function filter(patch: Partial<TimelineFilters>): TimelineFilters {
  return { ...defaultFilters(), ...patch };
}

describe('timeline filters and search', () => {
  it('narrows the list by category, tool, agent, project and severity', () => {
    const events = sampleEvents();
    expect(buildTimelineRows(events, AGENTS, defaultFilters(), null, NOW)).toHaveLength(6);
    expect(buildTimelineRows(events, AGENTS, filter({ category: 'tool' }), null, NOW)).toHaveLength(2);
    expect(buildTimelineRows(events, AGENTS, filter({ tool: 'Read' }), null, NOW)).toHaveLength(1);
    expect(buildTimelineRows(events, AGENTS, filter({ agentId: 'a2' }), null, NOW)).toHaveLength(2);
    expect(buildTimelineRows(events, AGENTS, filter({ projectId: 'p1' }), null, NOW)).toHaveLength(4);
    expect(buildTimelineRows(events, AGENTS, filter({ severity: 'critical' }), null, NOW)).toHaveLength(1);
  });

  it('searches metadata titles only and never the detail line', () => {
    const events = sampleEvents();
    expect(buildTimelineRows(events, AGENTS, filter({ search: 'git' }), null, NOW)).toHaveLength(1);
    expect(buildTimelineRows(events, AGENTS, filter({ search: 'task' }), null, NOW)).toHaveLength(1);
    // "642" only exists in the detail line, so it must not match.
    expect(buildTimelineRows(events, AGENTS, filter({ search: '642' }), null, NOW)).toHaveLength(0);
  });

  it('applies the range window relative to the visible range', () => {
    const events = sampleEvents();
    expect(buildTimelineRows(events, AGENTS, defaultFilters(), 15, NOW)).toHaveLength(5);
    expect(buildTimelineRows(events, AGENTS, defaultFilters(), 240, NOW)).toHaveLength(6);
    expect(buildTimelineRows(events, AGENTS, defaultFilters(), 60, NOW)).toHaveLength(5);
  });

  it('orders by displayed event time and uses host sequence only as a tie-break', () => {
    const backfill = makeEvent('tool.started', { tool: 'Read' }, { agentId: 'a1', at: '2026-11-28T09:00:00.000Z' });
    const newest = makeEvent('tool.completed', { tool: 'Bash' }, { agentId: 'a1', at: '2026-11-28T11:00:00.000Z' });
    const tie = makeEvent('tool.started', { tool: 'Bash' }, { agentId: 'a1', at: '2026-11-28T11:00:00.000Z' });
    const rows = buildTimelineRows([backfill, newest, tie], AGENTS, defaultFilters(), null, NOW);
    expect(rows.map((row) => row.event.eventId)).toEqual([tie.eventId, newest.eventId, backfill.eventId]);
  });

  it('keeps only feed events and orders newest first', () => {
    const rows = buildTimelineRows(sampleEvents(), AGENTS, defaultFilters(), null, NOW);
    expect(rows[0]?.event.type).toBe('tool.completed');
    expect(rows[rows.length - 1]?.event.type).toBe('agent.status');
    expect(rows.every((row, index) => index === 0 ||
      eventTimeMsOf(rows[index - 1]!.event) >= eventTimeMsOf(row.event))).toBe(true);
  });
});

function eventTimeMsOf(event: NormalizedEvent): number {
  return Date.parse(event.sourceTimestamp ?? event.observedTimestamp);
}

describe('timeline pause behaviour', () => {
  it('freezes visible rows and counts newer events', () => {
    const rows = buildTimelineRows(sampleEvents(), AGENTS, defaultFilters(), null, NOW);
    // Pause is anchored on arrival order (host sequence), and a backfilled event
    // can arrive after newer-looking rows, so the newest arrival is not necessarily
    // the top displayed row.
    const newest = Math.max(...rows.map((row) => row.event.hostSequence));
    const paused = splitByPause(rows, newest - 2);
    expect(paused.pending).toHaveLength(2);
    expect(paused.visible).toHaveLength(rows.length - 2);
    expect(splitByPause(rows, null).pending).toHaveLength(0);
    expect(rows.filter((row) => row.event.hostSequence > newest - 2)).toHaveLength(2);
  });

  it('buckets events per minute for the histogram', () => {
    const rows = buildTimelineRows(sampleEvents(), AGENTS, defaultFilters(), 15, NOW);
    const histogram = eventsPerMinute(rows, 15, NOW);
    expect(histogram.values).toHaveLength(5);
    expect(histogram.peak).toBeGreaterThan(0);
    expect(histogram.values.reduce((sum, value) => sum + value, 0)).toBe(rows.length);
  });

  it('plots only the observed span instead of zero-filling an empty range', () => {
    expect(eventsPerMinute([], 1440, NOW)).toEqual({ values: [], peak: 0, startMs: null, endMs: null });

    const single = buildTimelineRows(
      [makeEvent('tool.started', { tool: 'Read' }, { agentId: 'a1', at: '2026-11-28T11:59:00.000Z' })],
      AGENTS,
      defaultFilters(),
      1440,
      NOW,
    );
    const histogram = eventsPerMinute(single, 1440, NOW);
    expect(histogram.values).toEqual([1]);
    expect(histogram.peak).toBe(1);
  });
});

describe('minute chart and shared clock', () => {
  it('renders "No data" for an all-zero minute series instead of a full-height bar', () => {
    const empty = renderToStaticMarkup(<MinuteChart values={[0, 0, 0]} label="Events per minute" />);
    expect(empty).toContain('No data');
    expect(empty).not.toContain('<rect');

    const chart = renderToStaticMarkup(<MinuteChart values={[0, 2, 0]} label="Events per minute" />);
    expect(chart).toContain('peak 2');
    expect(chart).toContain('<rect');
  });

  it('formats one 24-hour clock label everywhere', () => {
    const local = new Date(2026, 10, 28, 7, 4, 9);
    expect(formatClock24h(local.toISOString())).toBe('07:04:09');
    expect(formatClock24h('not-a-time')).toBe('not-a-time');
  });
});

describe('Timeline event rows and details', () => {
  it('renders title, one-line detail and the alert tint', () => {
    const rows = buildTimelineRows(sampleEvents(), AGENTS, defaultFilters(), null, NOW);
    const git = rows.find((row) => row.event.type === 'git.changed');
    const alert = rows.find((row) => row.event.type === 'alert.raised');
    expect(git).toBeDefined();
    expect(alert).toBeDefined();
    if (!git || !alert) return;

    const gitHtml = renderToStaticMarkup(
      <EventRow row={git} selected={false} privacyMode={false} onSelect={() => undefined} />,
    );
    expect(gitHtml).toContain('Git change');
    expect(gitHtml).toContain('12 files, +642 / −38');
    expect(gitHtml).toContain('data-dot="cyan"');

    const alertHtml = renderToStaticMarkup(
      <EventRow row={alert} selected privacyMode={false} onSelect={() => undefined} />,
    );
    expect(alertHtml).toContain('data-alert="true"');
    expect(alertHtml).toContain('data-dot="amber"');
    expect(alertHtml).toContain('Context nearly full');
  });

  it('renders the title and detail on one compact row line after a separator', () => {
    const rows = buildTimelineRows(sampleEvents(), AGENTS, defaultFilters(), null, NOW);
    const git = rows.find((row) => row.event.type === 'git.changed');
    expect(git).toBeDefined();
    if (!git) return;

    const html = renderToStaticMarkup(
      <EventRow row={git} selected={false} privacyMode={false} onSelect={() => undefined} />,
    );
    // Exactly one row line holds both the bold title and the muted detail.
    const lineStart = html.indexOf('class="tl-text"');
    const lineEnd = html.indexOf('class="tl-aside"', lineStart);
    expect(lineStart).toBeGreaterThan(-1);
    expect(lineEnd).toBeGreaterThan(lineStart);
    const rowLine = html.slice(lineStart, lineEnd);
    expect(rowLine).toContain('<span class="tl-title">Git change</span>');
    expect(rowLine).toContain('<span class="tl-sep" aria-hidden="true"> · </span>');
    expect(rowLine).toContain('<span class="tl-row-detail">12 files, +642 / −38</span>');
    expect(html.match(/class="tl-text"/g) ?? []).toHaveLength(1);
    expect(html).not.toContain('tl-meta-line');
    expect(html).toContain('class="tl-state" data-dot="cyan"');
    expect(html).toContain('Activity');
  });

  it('renders the selected event details with metadata and relative age', () => {
    const events = sampleEvents();
    const alert = events.find((event) => event.type === 'alert.raised');
    expect(alert).toBeDefined();
    if (!alert) return;

    const html = renderToStaticMarkup(
      <EventDetails event={alert} agents={AGENTS} tasks={[]} events={events} privacyMode={false} />,
    );
    expect(html).toContain('Event Details');
    expect(html).toContain('Context nearly full');
    expect(html).toContain('critical');
    expect(html).toContain('ago');
    expect(html).toContain('Metadata');
  });

  it('asks for a selection before showing details', () => {
    const html = renderToStaticMarkup(
      <EventDetails event={null} agents={[]} tasks={[]} events={[]} privacyMode={false} />,
    );
    expect(html).toContain('Select an event');
  });

  it('waits for a host snapshot instead of inventing activity', () => {
    holder.state = { snapshot: null, events: [], privacyMode: false, connection: 'disconnected' };
    const html = renderToStaticMarkup(<Timeline />);
    expect(html).toContain('The host is unreachable');
    expect(html).toContain('No data received yet');
    expect(html).not.toContain('All events');
  });

  it('shows a connecting indicator before the first host response', () => {
    holder.state = { snapshot: null, events: [], privacyMode: false, connection: 'connecting' };
    const html = renderToStaticMarkup(<Timeline />);
    expect(html).toContain('Connecting to the host');
    expect(html).not.toContain('The host is unreachable');
  });

  it('pages at the bounded buffer size and labels the session token rollup honestly', () => {
    const at = new Date(Date.now() - 60_000).toISOString();
    const events = Array.from({ length: 200 }, () => (
      makeEvent('tool.started', { tool: 'Read' }, { agentId: 'a1', projectId: 'p1', at })
    ));
    holder.state = {
      snapshot: {
        workSession: {
          id: 'ws:1', startedAt: new Date(Date.now() - 3_600_000).toISOString(), status: 'active',
          captureContent: false, retainAnonymousAggregates: false,
        },
        agents: AGENTS, groups: [], projects: [], tasks: [], worktrees: [], alerts: [],
        connections: [], integrations: [], runtimeSessions: [], panels: [], notes: [],
        rollups: [], samples: [], recentEvents: events, throughHostSequence: 200,
      } as unknown as DashboardSnapshot,
      events,
      samples: [],
      series: {},
      connection: 'connected',
      privacyMode: false,
    };

    const html = renderToStaticMarkup(<Timeline />);
    expect(html).toContain('Showing 128 of 200 events.');
    expect(html).toContain('Load older');
    expect(html).toContain('Session tokens');
    expect(html).not.toContain('Tokens today');
  });
});

/** Wall-tablet layout: 1280x800 landscape / 800x1280 portrait, browser chrome included. */
describe('Timeline tablet layout', () => {
  function setTabletState(sessionId: string, startedAt: string): void {
    const events = sampleEvents();
    holder.state = {
      snapshot: {
        workSession: {
          id: sessionId, startedAt, status: 'active', captureContent: false, retainAnonymousAggregates: false,
        },
        agents: AGENTS, groups: [], projects: [], tasks: [], worktrees: [], alerts: [],
        connections: [], integrations: [], runtimeSessions: [], panels: [], notes: [],
        rollups: [], samples: [], recentEvents: events, throughHostSequence: 10,
      } as unknown as DashboardSnapshot,
      events,
      samples: [],
      series: {},
      connection: 'connected',
      privacyMode: false,
    };
  }

  it('keeps the live badge in the header and every filter in one row container', () => {
    setTabletState('ws:1', '2026-11-28T11:00:00.000Z');
    const html = renderToStaticMarkup(<Timeline />);

    expect(html).not.toContain('tl-pause-note');
    const headerEnd = html.indexOf('</header>');
    expect(headerEnd).toBeGreaterThan(-1);
    expect(html.slice(0, headerEnd)).toMatch(/Live · .{0,12}Live.{0,12} window/);

    const start = html.indexOf('class="tl-filters"');
    expect(start).toBeGreaterThan(-1);
    const filters = html.slice(start, html.indexOf('</section>', start));
    expect(filters.match(/class="tl-select"/g) ?? []).toHaveLength(5);
    expect(filters).toContain('id="tl-search"');
    expect(filters).toContain('tl-field-search');
    expect(filters).toContain('class="icon-btn tl-clear"');
    expect(filters).toContain('aria-label="Clear filters"');
    expect(filters).not.toContain('>Clear<');
  });

  it('shows the session start time instead of the raw UUID', () => {
    const sessionId = 'ea1c8ebc-196d-4f4f-9a53-3f7c2f3a9b21';
    const startedAt = new Date(2026, 10, 28, 7, 4, 9).toISOString();
    setTabletState(sessionId, startedAt);

    const html = renderToStaticMarkup(<Timeline />);
    expect(html).toContain(`title="${sessionId}"`);
    expect(html).not.toContain(`>${sessionId}<`);
    expect(html).toMatch(/Started .{0,12}07:04:09/);
  });

  it('marks the events list as the landscape scroll container', () => {
    setTabletState('ws:1', new Date(Date.now() - 60_000).toISOString());

    const html = renderToStaticMarkup(<Timeline />);
    expect(html).toContain('class="tl-list tl-list-fill"');
    expect(html).toContain('aria-label="Event list"');
  });
});
