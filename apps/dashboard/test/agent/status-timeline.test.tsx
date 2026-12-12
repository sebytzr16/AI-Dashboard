// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { act } from 'react-dom/test-utils';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { AgentInstance, AgentStatus, DashboardSnapshot, NormalizedEvent } from '@aidash/contracts';
import { StatusTimeline } from '../../src/screens/agent/StatusTimeline';
import {
  lastObservedMs, observationTimes, statusTimelineSegments, statusTransitions,
} from '../../src/screens/agent/statusHistory';
import { formatClock24h } from '../../src/lib/format';

const holder = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));

vi.mock('../../src/store', () => ({
  useDashboard: (selector: (state: unknown) => unknown) => selector(holder.state),
}));

vi.mock('../../src/screens/settings/useNow', () => ({
  useNow: () => Date.parse('2026-11-28T10:02:00.000Z'),
}));

beforeEach(() => {
  holder.state = {};
});

const AGENT = {
  id: 'a1', workSessionId: 'ws1', connectionId: 'c1', name: 'Agent One', runtimeSessionIds: [],
  parentAgentId: null, status: 'active', statusProvenance: { quality: 'exact', method: 'reported' },
  lastObservedAt: null,
} as unknown as AgentInstance;

function statusEvent(
  sequence: number,
  status: AgentStatus,
  timestamp: string,
  overrides: Record<string, unknown> = {},
): NormalizedEvent {
  return {
    eventId: `e${sequence}`,
    hostSequence: sequence,
    agentId: 'a1',
    type: 'agent.status',
    workSessionId: 'ws1',
    severity: 'info',
    quality: 'exact',
    observedTimestamp: timestamp,
    sourceTimestamp: timestamp,
    payload: { status, statusProvenance: { quality: 'exact', method: 'reported' } },
    ...overrides,
  } as unknown as NormalizedEvent;
}

/** A non-status observation proves the agent was alive but changes no status. */
function toolEvent(sequence: number, timestamp: string): NormalizedEvent {
  return { ...statusEvent(sequence, 'active', timestamp), type: 'tool.started' } as unknown as NormalizedEvent;
}

function snapshot(startedAt = '2026-11-28T09:59:00.000Z'): DashboardSnapshot {
  return {
    workSession: {
      id: 'ws1', startedAt, status: 'active', captureContent: false, retainAnonymousAggregates: false,
    },
    agents: [AGENT], groups: [], projects: [], tasks: [], worktrees: [], alerts: [],
    connections: [], integrations: [], runtimeSessions: [], panels: [], notes: [],
    rollups: [], samples: [], recentEvents: [], throughHostSequence: 0,
  } as unknown as DashboardSnapshot;
}

describe('status transitions from stored events', () => {
  it('keeps only this agent status events, ordered by observation time', () => {
    const events = [
      statusEvent(2, 'idle', '2026-11-28T10:01:00.000Z'),
      statusEvent(1, 'active', '2026-11-28T10:00:00.000Z'),
      statusEvent(3, 'active', '2026-11-28T10:02:00.000Z', { agentId: 'a2' }),
      { ...statusEvent(4, 'active', '2026-11-28T10:03:00.000Z'), type: 'tool.started' },
    ] as unknown as NormalizedEvent[];

    const transitions = statusTransitions(events, 'a1', 'ws1');
    expect(transitions.map((transition) => transition.status)).toEqual(['active', 'idle']);
    expect(transitions.map((transition) => transition.hostSequence)).toEqual([1, 2]);
  });

  it('is bounded to the last 200 transitions', () => {
    const events = Array.from({ length: 205 }, (_, index) => statusEvent(
      index + 1,
      'active',
      new Date(Date.UTC(2026, 10, 28, 10, 0, index)).toISOString(),
    ));

    const transitions = statusTransitions(events, 'a1', 'ws1');
    expect(transitions).toHaveLength(200);
    expect(transitions[0]?.hostSequence).toBe(6);
    expect(transitions.at(-1)?.hostSequence).toBe(205);
  });

  it('drops events whose timestamp cannot be parsed instead of guessing a time', () => {
    const events = [
      statusEvent(1, 'active', '2026-11-28T10:00:00.000Z'),
      statusEvent(2, 'idle', 'not-a-timestamp'),
    ];
    expect(statusTransitions(events, 'a1', 'ws1').map((transition) => transition.status)).toEqual(['active']);
  });

  it('ignores status events from another WorkSession with the same agent id', () => {
    const events = [
      statusEvent(1, 'active', '2026-11-28T09:00:00.000Z', { workSessionId: 'ws0' }),
      statusEvent(2, 'idle', '2026-11-28T10:00:00.000Z'),
    ];
    expect(statusTransitions(events, 'a1', 'ws1').map((transition) => transition.status)).toEqual(['idle']);
  });
});

describe('last observation', () => {
  it('takes the newest stored observation for this agent and session, never another session', () => {
    const events = [
      statusEvent(1, 'active', '2026-11-28T10:00:00.000Z', { observedTimestamp: '2026-11-28T10:00:03.000Z' }),
      statusEvent(2, 'active', '2026-11-28T10:00:00.000Z', {
        workSessionId: 'ws0', observedTimestamp: '2026-11-28T11:00:00.000Z',
      }),
    ];
    expect(lastObservedMs(events, AGENT)).toBe(Date.parse('2026-11-28T10:00:03.000Z'));
    expect(lastObservedMs(events, { ...AGENT, lastObservedAt: '2026-11-28T10:09:00.000Z' }))
      .toBe(Date.parse('2026-11-28T10:09:00.000Z'));
  });
});

describe('status timeline segments', () => {
  it('draws an unknown gap before the first retained transition', () => {
    const events = [
      statusEvent(1, 'active', '2026-11-28T10:00:00.000Z'),
      toolEvent(2, '2026-11-28T10:00:30.000Z'),
      statusEvent(3, 'idle', '2026-11-28T10:01:00.000Z'),
    ];
    const transitions = statusTransitions(events, 'a1', 'ws1');

    const segments = statusTimelineSegments(
      transitions,
      Date.parse('2026-11-28T09:59:00.000Z'),
      Date.parse('2026-11-28T10:02:00.000Z'),
      null,
      observationTimes(events, 'a1', 'ws1'),
    );

    expect(segments.map((segment) => segment.status)).toEqual(['unknown', 'active', 'unknown', 'idle']);
    expect(segments[0]).toMatchObject({ unknown: true, durationMs: 60_000 });
    expect(segments[1]).toMatchObject({ status: 'active', unknown: false, durationMs: 30_000 });
    expect(segments[2]).toMatchObject({
      status: 'unknown',
      unknown: true,
      durationMs: 30_000,
      start: Date.parse('2026-11-28T10:00:30.000Z'),
      end: Date.parse('2026-11-28T10:01:00.000Z'),
    });
    expect(segments[3]).toMatchObject({ status: 'idle', unknown: false, durationMs: 60_000 });
  });

  it('hatches an unobserved interval instead of carrying the earlier status across it', () => {
    const events = [
      statusEvent(1, 'active', '2026-11-28T10:00:00.000Z'),
      statusEvent(2, 'idle', '2026-11-28T10:20:00.000Z'),
    ];
    const transitions = statusTransitions(events, 'a1', 'ws1');

    const segments = statusTimelineSegments(
      transitions,
      Date.parse('2026-11-28T10:00:00.000Z'),
      Date.parse('2026-11-28T10:30:00.000Z'),
      null,
      observationTimes(events, 'a1', 'ws1'),
    );

    expect(segments.some((segment) => segment.status === 'active' && segment.durationMs > 0)).toBe(false);
    expect(segments[0]).toMatchObject({
      status: 'unknown',
      unknown: true,
      start: Date.parse('2026-11-28T10:00:00.000Z'),
      end: Date.parse('2026-11-28T10:20:00.000Z'),
      durationMs: 1_200_000,
    });
    expect(segments[1]).toMatchObject({ status: 'idle', unknown: false, durationMs: 600_000 });
  });

  it('keeps the earlier status only through its last observation and hatches the rest', () => {
    const events = [
      statusEvent(1, 'active', '2026-11-28T10:00:00.000Z'),
      toolEvent(2, '2026-11-28T10:05:00.000Z'),
      statusEvent(3, 'idle', '2026-11-28T10:20:00.000Z'),
    ];
    const transitions = statusTransitions(events, 'a1', 'ws1');

    const segments = statusTimelineSegments(
      transitions,
      Date.parse('2026-11-28T10:00:00.000Z'),
      Date.parse('2026-11-28T10:30:00.000Z'),
      null,
      observationTimes(events, 'a1', 'ws1'),
    );

    expect(segments.map((segment) => [segment.status, segment.unknown])).toEqual([
      ['active', false],
      ['unknown', true],
      ['idle', false],
    ]);
    expect(segments[0]).toMatchObject({
      start: Date.parse('2026-11-28T10:00:00.000Z'),
      end: Date.parse('2026-11-28T10:05:00.000Z'),
      durationMs: 300_000,
    });
    expect(segments[1]).toMatchObject({
      start: Date.parse('2026-11-28T10:05:00.000Z'),
      end: Date.parse('2026-11-28T10:20:00.000Z'),
    });
  });

  it('ends the last reported status at the last observation and hatches the rest', () => {
    const events = [
      statusEvent(1, 'active', '2026-11-28T10:00:00.000Z'),
      toolEvent(2, '2026-11-28T10:00:30.000Z'),
      statusEvent(3, 'idle', '2026-11-28T10:01:00.000Z'),
    ];
    const transitions = statusTransitions(events, 'a1', 'ws1');

    const segments = statusTimelineSegments(
      transitions,
      Date.parse('2026-11-28T10:00:00.000Z'),
      Date.parse('2026-11-28T10:05:00.000Z'),
      Date.parse('2026-11-28T10:01:00.000Z'),
      observationTimes(events, 'a1', 'ws1'),
    );

    expect(segments.map((segment) => [segment.status, segment.unknown])).toEqual([
      ['active', false],
      ['unknown', true],
      ['unknown', true],
    ]);
    expect(segments[0]).toMatchObject({
      start: Date.parse('2026-11-28T10:00:00.000Z'),
      end: Date.parse('2026-11-28T10:00:30.000Z'),
    });
    expect(segments[1]).toMatchObject({
      start: Date.parse('2026-11-28T10:00:30.000Z'),
      end: Date.parse('2026-11-28T10:01:00.000Z'),
    });
    expect(segments[2]).toMatchObject({
      start: Date.parse('2026-11-28T10:01:00.000Z'),
      end: Date.parse('2026-11-28T10:05:00.000Z'),
      durationMs: 240_000,
    });
  });

  it('merges repeated reports of the same status instead of emitting slivers', () => {
    const events = [
      statusEvent(1, 'active', '2026-11-28T10:00:00.000Z'),
      statusEvent(2, 'active', '2026-11-28T10:00:30.000Z'),
      statusEvent(3, 'idle', '2026-11-28T10:01:00.000Z'),
    ];
    const transitions = statusTransitions(events, 'a1', 'ws1');

    const segments = statusTimelineSegments(
      transitions,
      Date.parse('2026-11-28T10:00:00.000Z'),
      Date.parse('2026-11-28T10:02:00.000Z'),
      null,
      observationTimes(events, 'a1', 'ws1'),
    );

    expect(segments.map((segment) => segment.status)).toEqual(['active', 'unknown', 'idle']);
    expect(segments.filter((segment) => segment.status === 'active')).toHaveLength(1);
    expect(segments[0]?.durationMs).toBe(30_000);
  });

  it('marks explicitly unknown or stale statuses as hatched unknown spans', () => {
    const events = [
      statusEvent(1, 'active', '2026-11-28T10:00:00.000Z'),
      statusEvent(2, 'stale', '2026-11-28T10:01:00.000Z'),
    ];
    const transitions = statusTransitions(events, 'a1', 'ws1');

    const segments = statusTimelineSegments(
      transitions,
      Date.parse('2026-11-28T10:00:00.000Z'),
      Date.parse('2026-11-28T10:02:00.000Z'),
      null,
      observationTimes(events, 'a1', 'ws1'),
    );

    expect(segments.find((segment) => segment.status === 'stale')).toMatchObject({
      unknown: true,
      start: Date.parse('2026-11-28T10:01:00.000Z'),
      end: Date.parse('2026-11-28T10:02:00.000Z'),
    });
  });

  it('never fills an unknown prefix with the first known status', () => {
    const transitions = statusTransitions([
      statusEvent(1, 'active', '2026-11-28T10:00:00.000Z'),
    ], 'a1', 'ws1');

    const segments = statusTimelineSegments(
      transitions,
      Date.parse('2026-11-28T09:50:00.000Z'),
      Date.parse('2026-11-28T10:00:30.000Z'),
    );

    expect(segments[0]).toMatchObject({ status: 'unknown', unknown: true });
    expect(segments.every((segment) => segment.status === 'unknown' || segment.start >= Date.parse('2026-11-28T10:00:00.000Z')))
      .toBe(true);
  });
});

describe('Status Timeline panel', () => {
  it('renders the strip, tooltip detail and a hatched unknown tail', () => {
    holder.state = {
      snapshot: snapshot(),
      events: [
        statusEvent(1, 'active', '2026-11-28T10:00:00.000Z'),
        toolEvent(2, '2026-11-28T10:00:30.000Z'),
        statusEvent(3, 'idle', '2026-11-28T10:01:00.000Z'),
      ],
      privacyMode: false,
    };

    const activeStart = formatClock24h('2026-11-28T10:00:00.000Z');
    const toolAt = formatClock24h('2026-11-28T10:00:30.000Z');
    const idleStart = formatClock24h('2026-11-28T10:01:00.000Z');
    const now = formatClock24h('2026-11-28T10:02:00.000Z');

    const html = renderToStaticMarkup(<StatusTimeline agent={AGENT} />);
    expect(html).toContain('Status Timeline');
    expect(html).toContain('class="dr-status-tip"');
    expect(html).toContain('data-unknown="true"');
    expect(html).toContain('data-status="active"');
    expect(html).toContain(`${activeStart} – ${toolAt}`);
    expect(html).toContain(`${toolAt} – ${idleStart}`);
    expect(html).toContain(`${idleStart} – ${now}`);
    expect(html).toContain('1m 0s');
  });

  it('shows an empty state instead of inventing a status history', () => {
    holder.state = { snapshot: snapshot(), events: [], privacyMode: false };
    const html = renderToStaticMarkup(<StatusTimeline agent={AGENT} />);
    expect(html).toContain('No status changes observed');
    expect(html).not.toContain('data-status=');
  });
});

describe('Status Timeline tooltip interaction', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeAll(() => {
    // React 18 only enables act() when the test environment opts in.
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  beforeEach(() => {
    holder.state = {};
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

  it('reveals time, status and duration of a span on hover/tap', async () => {
    holder.state = {
      snapshot: snapshot(),
      events: [
        statusEvent(1, 'active', '2026-11-28T10:00:00.000Z'),
        toolEvent(2, '2026-11-28T10:00:30.000Z'),
        statusEvent(3, 'idle', '2026-11-28T10:01:00.000Z'),
      ],
      privacyMode: false,
    };

    await act(async () => {
      root.render(<StatusTimeline agent={AGENT} />);
    });

    const segment = container.querySelector<HTMLElement>('.dr-status-seg[data-status="active"]');
    expect(segment).not.toBeNull();
    const trigger = segment?.closest<HTMLElement>('.tooltip') ?? null;
    expect(trigger).not.toBeNull();
    expect(trigger?.dataset.open).toBe('false');

    const bubble = trigger?.querySelector<HTMLElement>('[role="tooltip"]') ?? null;
    expect(bubble).not.toBeNull();
    expect(bubble?.textContent).toContain('Active');
    expect(bubble?.textContent).toContain(
      `${formatClock24h('2026-11-28T10:00:00.000Z')} – ${formatClock24h('2026-11-28T10:00:30.000Z')}`,
    );
    expect(bubble?.textContent).toContain('30.0 s');

    await act(async () => {
      trigger?.click();
    });
    expect(trigger?.dataset.open).toBe('true');
  });
});
