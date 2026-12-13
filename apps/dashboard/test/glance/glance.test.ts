// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentInstance, Alert, DashboardSnapshot } from '@aidash/contracts';
import {
  DEFAULT_IDLE_GLANCE_MINUTES,
  GLANCE_PATH,
  IDLE_GLANCE_ENABLED_KEY,
  IDLE_GLANCE_MINUTES_KEY,
  MAX_IDLE_GLANCE_MINUTES,
  MIN_IDLE_GLANCE_MINUTES,
  agentGlanceBucket,
  clampIdleMinutes,
  glanceCounts,
  idleGlanceThresholdMs,
  lastUpdateAge,
  mostUrgentItem,
  readIdleGlanceSettings,
  shouldShowGlance,
  subscribeIdleGlanceSettings,
  writeIdleGlanceSettings,
} from '../../src/screens/glance/glance';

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
    lastObservedAt: '2026-11-28T09:59:00.000Z',
    ...overrides,
  };
}

function alert(
  id: string,
  severity: Alert['severity'],
  title: string,
  overrides: Partial<Alert> = {},
): Alert {
  return {
    id,
    ruleId: 'rule:1',
    title,
    severity,
    state: 'active',
    raisedAt: '2026-11-28T10:00:00.000Z',
    acknowledged: false,
    suppressed: false,
    workSessionId: 'ws1',
    ...overrides,
  };
}

function snapshotData(agents: AgentInstance[], alerts: Alert[] = []): Pick<DashboardSnapshot, 'agents' | 'alerts'> {
  return { agents, alerts };
}

beforeEach(() => {
  window.localStorage.clear();
  writeIdleGlanceSettings({ enabled: false, minutes: DEFAULT_IDLE_GLANCE_MINUTES });
  window.localStorage.clear();
});

describe('glance buckets', () => {
  it('maps every status into running, waiting, failed, done or unknown', () => {
    expect(agentGlanceBucket('active')).toBe('running');
    expect(agentGlanceBucket('connecting')).toBe('running');
    expect(agentGlanceBucket('awaiting_tool')).toBe('waiting');
    expect(agentGlanceBucket('awaiting_other_agent')).toBe('waiting');
    expect(agentGlanceBucket('blocked')).toBe('waiting');
    expect(agentGlanceBucket('idle')).toBe('waiting');
    expect(agentGlanceBucket('failed')).toBe('failed');
    expect(agentGlanceBucket('disconnected')).toBe('failed');
    expect(agentGlanceBucket('completed')).toBe('done');
    expect(agentGlanceBucket('cancelled')).toBe('done');
    // Unknown data never fills a known bucket.
    expect(agentGlanceBucket('unknown')).toBe('unknown');
    expect(agentGlanceBucket('stale')).toBe('unknown');
  });

  it('counts by effective status when the host publishes one', () => {
    const counts = glanceCounts([
      agent('a', 'active'),
      agent('b', 'active', { effectiveStatus: 'failed' }),
      agent('c', 'awaiting_other_agent'),
      agent('d', 'completed'),
      agent('e', 'unknown'),
    ]);
    expect(counts).toEqual({ running: 1, waiting: 1, failed: 1, done: 1, unknown: 1 });
  });

  it('keeps an empty agent list as known zeros', () => {
    expect(glanceCounts([])).toEqual({ running: 0, waiting: 0, failed: 0, done: 0, unknown: 0 });
  });
});

describe('most urgent item', () => {
  it('chooses the highest-severity active alert', () => {
    const urgent = mostUrgentItem(snapshotData(
      [agent('a', 'failed', { name: 'Worker' })],
      [
        alert('warn', 'warning', 'Context window warning'),
        alert('crit', 'critical', 'Agent stopped responding'),
      ],
    ));
    expect(urgent?.kind).toBe('alert');
    expect(urgent?.title).toBe('Agent stopped responding');
    expect(urgent?.tone).toBe('coral');
  });

  it('ignores resolved and suppressed alerts', () => {
    const urgent = mostUrgentItem(snapshotData([], [
      alert('resolved', 'critical', 'Resolved issue', { state: 'resolved' }),
      alert('suppressed', 'critical', 'Suppressed issue', { suppressed: true }),
    ]));
    expect(urgent).toBeNull();
  });

  it('falls back to a failed agent and masks its name in privacy mode', () => {
    const urgent = mostUrgentItem(
      snapshotData([agent('a', 'failed', { name: 'Secret bot' })]),
      { privacyMode: true },
    );
    expect(urgent).toMatchObject({ kind: 'agent', tone: 'coral', title: 'Agent 1' });
  });

  it('prefers a blocked agent over a done one but never invents urgency', () => {
    const blocked = mostUrgentItem(snapshotData([
      agent('done', 'completed'),
      agent('blocked', 'blocked', { name: 'Reviewer' }),
    ]));
    expect(blocked).toMatchObject({ kind: 'agent', tone: 'amber', title: 'Reviewer' });
    expect(mostUrgentItem(snapshotData([agent('done', 'completed')]))).toBeNull();
  });

  it('does not let an info alert hide a failed agent', () => {
    const urgent = mostUrgentItem(snapshotData(
      [agent('a', 'failed', { name: 'Worker' })],
      [alert('info', 'info', 'Session started')],
    ));
    expect(urgent).toMatchObject({ kind: 'agent', tone: 'coral', title: 'Worker' });
  });

  it('still lets a warning or critical alert preempt agents', () => {
    expect(mostUrgentItem(snapshotData(
      [agent('a', 'failed', { name: 'Worker' })],
      [alert('warn', 'warning', 'Context window warning')],
    ))).toMatchObject({ kind: 'alert', title: 'Context window warning' });
    expect(mostUrgentItem(snapshotData(
      [agent('a', 'blocked', { name: 'Reviewer' })],
      [alert('crit', 'critical', 'Agent stopped responding')],
    ))).toMatchObject({ kind: 'alert', title: 'Agent stopped responding' });
  });

  it('reports the worst info alert when no agent is urgent', () => {
    const urgent = mostUrgentItem(snapshotData(
      [agent('a', 'active')],
      [alert('info', 'info', 'Session started')],
    ));
    expect(urgent).toMatchObject({ kind: 'alert', tone: 'iris', title: 'Session started' });
  });

  it('masks alert text in privacy mode', () => {
    const urgent = mostUrgentItem(
      snapshotData([], [alert('crit', 'critical', 'Secret bot stopped responding', {
        summary: 'Secret bot is stuck on /home/secret/project',
      })]),
      { privacyMode: true },
    );
    expect(urgent?.kind).toBe('alert');
    expect(urgent?.title).not.toContain('Secret');
    expect(urgent?.detail ?? '').not.toContain('secret');
  });
});

describe('idle glance settings', () => {
  it('defaults off so the screen never takes over unasked', () => {
    expect(readIdleGlanceSettings()).toEqual({ enabled: false, minutes: DEFAULT_IDLE_GLANCE_MINUTES });
  });

  it('round-trips the device-local setting and notifies subscribers', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeIdleGlanceSettings(listener);
    writeIdleGlanceSettings({ enabled: true, minutes: 25 });
    expect(readIdleGlanceSettings()).toEqual({ enabled: true, minutes: 25 });
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    writeIdleGlanceSettings({ enabled: false, minutes: 5 });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('clamps idle minutes into a safe range', () => {
    expect(clampIdleMinutes(0)).toBe(MIN_IDLE_GLANCE_MINUTES);
    expect(clampIdleMinutes(999)).toBe(MAX_IDLE_GLANCE_MINUTES);
    expect(clampIdleMinutes(Number.NaN)).toBe(DEFAULT_IDLE_GLANCE_MINUTES);
    expect(clampIdleMinutes(12.6)).toBe(13);
  });

  it('falls back to safe defaults when storage holds malformed values', () => {
    // Seeded straight into storage, so this only passes when the read really consults localStorage.
    window.localStorage.setItem(IDLE_GLANCE_MINUTES_KEY, 'not-a-number');
    window.localStorage.setItem(IDLE_GLANCE_ENABLED_KEY, 'garbage');
    expect(() => readIdleGlanceSettings()).not.toThrow();
    expect(readIdleGlanceSettings()).toEqual({ enabled: false, minutes: DEFAULT_IDLE_GLANCE_MINUTES });
  });

  it('clamps out-of-range minutes stored by an older build', () => {
    window.localStorage.setItem(IDLE_GLANCE_MINUTES_KEY, '9999');
    expect(readIdleGlanceSettings().minutes).toBe(MAX_IDLE_GLANCE_MINUTES);
    window.localStorage.setItem(IDLE_GLANCE_MINUTES_KEY, '0');
    expect(readIdleGlanceSettings().minutes).toBe(MIN_IDLE_GLANCE_MINUTES);
    window.localStorage.setItem(IDLE_GLANCE_MINUTES_KEY, '-5');
    expect(readIdleGlanceSettings().minutes).toBe(MIN_IDLE_GLANCE_MINUTES);
  });

  it('reads a valid stored minute value back from storage', () => {
    window.localStorage.setItem(IDLE_GLANCE_MINUTES_KEY, '25');
    expect(readIdleGlanceSettings()).toEqual({ enabled: false, minutes: 25 });
  });

  it('only auto-selects the glance screen after the idle threshold', () => {
    const on = { enabled: true, minutes: 10 };
    const threshold = idleGlanceThresholdMs(10);
    expect(shouldShowGlance('/overview', threshold, on)).toBe(true);
    expect(shouldShowGlance('/overview', threshold - 1, on)).toBe(false);
    expect(shouldShowGlance(GLANCE_PATH, threshold * 10, on)).toBe(false);
    expect(shouldShowGlance('/pair', threshold * 10, on)).toBe(false);
    expect(shouldShowGlance('/overview', threshold * 10, { enabled: false, minutes: 10 })).toBe(false);
  });
});

describe('last update age', () => {
  const now = Date.parse('2026-11-28T10:05:00.000Z');

  it('formats known ages and keeps unknown unknown', () => {
    expect(lastUpdateAge('2026-11-28T10:04:30.000Z', now)).toBe('30s');
    expect(lastUpdateAge('2026-11-28T10:02:00.000Z', now)).toBe('3m');
    expect(lastUpdateAge(null, now)).toBeNull();
    expect(lastUpdateAge('not-a-date', now)).toBeNull();
  });
});
