// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { AgentInstance, DashboardSnapshot } from '@aidash/contracts';
import {
  AttentionController, ATTENTION_RATE_LIMIT_MS, FLASH_DURATION_MS, playAttentionTone,
  readAttentionPreferences, resetAttentionAudioForTests, resetAttentionPreferencesForTests,
  writeAttentionPreference,
} from '../../src/lib/attention';
import type { AttentionPreferences } from '../../src/lib/attention';
import { resetStoredFlagOverridesForTests } from '../../src/lib/kiosk';
import { AttentionAlerts } from '../../src/components/AttentionAlerts';
import { useDashboard } from '../../src/store';

const OPEN_PREFS: AttentionPreferences = { sound: true, vibration: true, whenHidden: false };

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
    lastObservedAt: '2026-11-28T09:59:00.000Z',
    ...overrides,
  };
}

function snapshot(agents: readonly AgentInstance[], sessionId = 'ws1'): DashboardSnapshot {
  return {
    schemaVersion: 1,
    mode: 'demo',
    asOf: '2026-11-28T10:00:00.000Z',
    throughHostSequence: 10,
    workSession: {
      id: sessionId,
      startedAt: '2026-11-28T09:00:00.000Z',
      status: 'active',
      captureContent: false,
      retainAnonymousAggregates: false,
    },
    integrations: [],
    connections: [],
    projects: [],
    runtimeSessions: [],
    agents: [...agents],
    groups: [],
    panels: [],
    tasks: [],
    worktrees: [],
    alerts: [],
    notes: [],
    rollups: [],
    samples: [],
    recentEvents: [],
  };
}

function controller(overrides: {
  preferences?: () => AttentionPreferences;
  hidden?: () => boolean;
} = {}) {
  const effects = { flash: vi.fn(), sound: vi.fn(), vibrate: vi.fn() };
  const instance = new AttentionController({
    effects,
    preferences: overrides.preferences ?? (() => OPEN_PREFS),
    isHidden: overrides.hidden ?? (() => false),
  });
  return { effects, instance };
}

describe('AttentionController', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('seeds the first observation without notifying, including an already failed agent', () => {
    const { effects, instance } = controller();
    instance.observe([agent('a', 'failed'), agent('b', 'active')]);
    expect(effects.flash).not.toHaveBeenCalled();
    expect(effects.sound).not.toHaveBeenCalled();
    expect(effects.vibrate).not.toHaveBeenCalled();
  });

  it('flashes, sounds and vibrates when an agent enters failed or awaiting-tool', () => {
    const { effects, instance } = controller();
    instance.observe([agent('a', 'active'), agent('b', 'active')]);

    instance.observe([agent('a', 'failed'), agent('b', 'awaiting_tool')]);

    expect(effects.flash.mock.calls.map(([entry]) => entry)).toEqual([
      { agentId: 'a', status: 'failed' },
      { agentId: 'b', status: 'awaiting_tool' },
    ]);
    expect(effects.sound).toHaveBeenCalledTimes(2);
    expect(effects.vibrate).toHaveBeenCalledTimes(2);
  });

  it('treats an unknown or stale agent as unknown, not as awaiting input', () => {
    const { effects, instance } = controller();
    instance.observe([agent('a', 'active'), agent('b', 'active')]);
    instance.observe([agent('a', 'unknown'), agent('b', 'stale')]);
    instance.observe([agent('a', 'idle'), agent('b', 'blocked')]);
    expect(effects.flash).not.toHaveBeenCalled();
  });

  it('rate-limits one alert per agent per two minutes', () => {
    const { effects, instance } = controller();
    instance.observe([agent('a', 'active')]);

    instance.observe([agent('a', 'failed')]);
    expect(effects.flash).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(ATTENTION_RATE_LIMIT_MS - 1);
    instance.observe([agent('a', 'active')]);
    instance.observe([agent('a', 'failed')]);
    expect(effects.flash).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    instance.observe([agent('a', 'active')]);
    instance.observe([agent('a', 'failed')]);
    expect(effects.flash).toHaveBeenCalledTimes(2);
  });

  it('mutes while the page is hidden unless the device opted in', () => {
    let hidden = true;
    let prefs: AttentionPreferences = OPEN_PREFS;
    const { effects, instance } = controller({ preferences: () => prefs, hidden: () => hidden });

    instance.observe([agent('a', 'active')]);
    instance.observe([agent('a', 'failed')]);
    expect(effects.flash).not.toHaveBeenCalled();
    expect(effects.sound).not.toHaveBeenCalled();

    prefs = { ...OPEN_PREFS, whenHidden: true };
    vi.advanceTimersByTime(ATTENTION_RATE_LIMIT_MS);
    instance.observe([agent('a', 'active')]);
    instance.observe([agent('a', 'failed')]);

    // The flash is not painted while hidden; sound and vibration still fire.
    expect(effects.flash).not.toHaveBeenCalled();
    expect(effects.sound).toHaveBeenCalledTimes(1);
    expect(effects.vibrate).toHaveBeenCalledTimes(1);

    hidden = false;
  });

  it('does not sound or vibrate when those opt-ins are off but still flashes', () => {
    const { effects, instance } = controller({
      preferences: () => ({ sound: false, vibration: false, whenHidden: false }),
    });
    instance.observe([agent('a', 'active')]);
    instance.observe([agent('a', 'failed')]);
    expect(effects.flash).toHaveBeenCalledTimes(1);
    expect(effects.sound).not.toHaveBeenCalled();
    expect(effects.vibrate).not.toHaveBeenCalled();
  });

  it('queues the flash while hidden when opted in and paints it once visible', () => {
    let hidden = true;
    const { effects, instance } = controller({
      preferences: () => ({ sound: true, vibration: true, whenHidden: true }),
      hidden: () => hidden,
    });
    instance.observe([agent('a', 'active')]);
    instance.observe([agent('a', 'failed')]);

    expect(effects.flash).not.toHaveBeenCalled();
    expect(effects.sound).toHaveBeenCalledTimes(1);
    expect(effects.vibrate).toHaveBeenCalledTimes(1);

    hidden = false;
    instance.flushPending();
    expect(effects.flash).toHaveBeenCalledWith({ agentId: 'a', status: 'failed' });
    instance.flushPending();
    expect(effects.flash).toHaveBeenCalledTimes(1);
  });

  it('does not queue a flash while hidden and not opted in', () => {
    let hidden = true;
    const { effects, instance } = controller({
      preferences: () => ({ sound: true, vibration: true, whenHidden: false }),
      hidden: () => hidden,
    });
    instance.observe([agent('a', 'active')]);
    instance.observe([agent('a', 'failed')]);
    hidden = false;
    instance.flushPending();
    expect(effects.flash).not.toHaveBeenCalled();
    expect(effects.sound).not.toHaveBeenCalled();
  });

  it('keeps the per-agent rate limit while an agent is absent from the snapshot', () => {
    const { effects, instance } = controller();
    instance.observe([agent('a', 'active')]);
    instance.observe([agent('a', 'failed')]);
    expect(effects.flash).toHaveBeenCalledTimes(1);

    // The agent leaves and reappears well inside the window; the window still holds.
    instance.observe([]);
    vi.advanceTimersByTime(1000);
    instance.observe([agent('a', 'active')]);
    instance.observe([agent('a', 'failed')]);
    expect(effects.flash).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(ATTENTION_RATE_LIMIT_MS - 1000);
    instance.observe([agent('a', 'active')]);
    instance.observe([agent('a', 'failed')]);
    expect(effects.flash).toHaveBeenCalledTimes(2);
  });
});

describe('AttentionAlerts', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeAll(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    window.localStorage.clear();
    useDashboard.setState({ snapshot: null });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    container.remove();
    useDashboard.setState({ snapshot: null });
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('paints a flash when an agent fails and clears it after the flash duration', () => {
    act(() => {
      useDashboard.setState({ snapshot: snapshot([agent('a', 'active')]) });
      root.render(<AttentionAlerts />);
    });
    expect(container.querySelector('.attention-flash')).toBeNull();

    act(() => {
      useDashboard.setState({ snapshot: snapshot([agent('a', 'failed')]) });
    });
    expect(container.querySelector('.attention-flash')).not.toBeNull();

    act(() => { vi.advanceTimersByTime(FLASH_DURATION_MS); });
    expect(container.querySelector('.attention-flash')).toBeNull();
  });

  it('does not swallow a failure after a WorkSession change reuses an agent id', () => {
    act(() => {
      useDashboard.setState({ snapshot: snapshot([agent('a', 'failed')]) });
      root.render(<AttentionAlerts />);
    });
    expect(container.querySelector('.attention-flash')).toBeNull();

    // New session: the same agent id starts active, then fails.
    act(() => {
      useDashboard.setState({ snapshot: snapshot([agent('a', 'active')], 'ws2') });
    });
    expect(container.querySelector('.attention-flash')).toBeNull();

    act(() => {
      useDashboard.setState({ snapshot: snapshot([agent('a', 'failed')], 'ws2') });
    });
    expect(container.querySelector('.attention-flash')).not.toBeNull();
  });

  it('keeps the transition baseline across a brief unknown snapshot (gap)', () => {
    act(() => {
      useDashboard.setState({ snapshot: snapshot([agent('a', 'active')]) });
      root.render(<AttentionAlerts />);
    });
    expect(container.querySelector('.attention-flash')).toBeNull();

    // A gap/reset clears the snapshot briefly; the agent list is unknown, not empty.
    act(() => {
      useDashboard.setState({ snapshot: null });
    });
    expect(container.querySelector('.attention-flash')).toBeNull();

    // The same WorkSession resumes and the agent failed while the snapshot was unknown.
    act(() => {
      useDashboard.setState({ snapshot: snapshot([agent('a', 'failed')]) });
    });
    expect(container.querySelector('.attention-flash')).not.toBeNull();
  });
});

describe('playAttentionTone', () => {
  class FakeOscillator {
    type = 'sine';
    frequency = { value: 0 };
    onended: (() => void) | null = null;
    disconnect = vi.fn();
    connect(): this { return this; }
    start(): void {}
    stop(): void {}
  }
  class FakeGain {
    gain = { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() };
    disconnect = vi.fn();
    connect(): this { return this; }
  }
  class FakeAudioContext {
    static instances: FakeAudioContext[] = [];
    state: AudioContextState = 'suspended';
    currentTime = 0;
    destination = {};
    oscillators: FakeOscillator[] = [];
    gains: FakeGain[] = [];
    close = vi.fn(() => { this.state = 'closed'; return Promise.resolve(); });
    resume = vi.fn(() => { this.state = 'running'; return Promise.resolve(); });
    constructor() { FakeAudioContext.instances.push(this); }
    createOscillator(): FakeOscillator {
      const oscillator = new FakeOscillator();
      this.oscillators.push(oscillator);
      return oscillator;
    }
    createGain(): FakeGain {
      const gain = new FakeGain();
      this.gains.push(gain);
      return gain;
    }
  }
  const original = window.AudioContext;

  beforeEach(() => {
    vi.useFakeTimers();
    FakeAudioContext.instances = [];
    resetAttentionAudioForTests();
    (window as unknown as { AudioContext: typeof FakeAudioContext }).AudioContext = FakeAudioContext;
  });

  afterEach(() => {
    resetAttentionAudioForTests();
    (window as unknown as { AudioContext: typeof AudioContext }).AudioContext = original;
    vi.useRealTimers();
  });

  it('reuses one AudioContext and resumes it before scheduling', () => {
    playAttentionTone();
    playAttentionTone();
    expect(FakeAudioContext.instances).toHaveLength(1);
    expect(FakeAudioContext.instances[0]!.resume).toHaveBeenCalledTimes(1);
  });

  it('closes and replaces a suspended context that never fires onended', () => {
    playAttentionTone();
    const first = FakeAudioContext.instances[0]!;
    const [oscillator] = first.oscillators;
    const [gain] = first.gains;
    expect(first.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1500);
    expect(first.close).toHaveBeenCalledTimes(1);
    // The fallback also releases the nodes it scheduled on the abandoned context.
    expect(oscillator!.disconnect).toHaveBeenCalledTimes(1);
    expect(gain!.disconnect).toHaveBeenCalledTimes(1);
    playAttentionTone();
    expect(FakeAudioContext.instances).toHaveLength(2);
  });

  it('disconnects the oscillator and gain when the tone ends on its own', () => {
    playAttentionTone();
    const context = FakeAudioContext.instances[0]!;
    const [oscillator] = context.oscillators;
    const [gain] = context.gains;
    expect(oscillator!.disconnect).not.toHaveBeenCalled();
    expect(gain!.disconnect).not.toHaveBeenCalled();

    oscillator!.onended?.();

    expect(oscillator!.disconnect).toHaveBeenCalledTimes(1);
    expect(gain!.disconnect).toHaveBeenCalledTimes(1);
    expect(context.close).not.toHaveBeenCalled();
  });
});

describe('attention preferences', () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetStoredFlagOverridesForTests();
    resetAttentionPreferencesForTests();
  });

  it('defaults to all notifications off and persists device-local choices', () => {
    expect(readAttentionPreferences()).toEqual({ sound: false, vibration: false, whenHidden: false });

    writeAttentionPreference('sound', true);
    writeAttentionPreference('whenHidden', true);
    expect(readAttentionPreferences()).toEqual({ sound: true, vibration: false, whenHidden: true });

    resetAttentionPreferencesForTests();
    expect(readAttentionPreferences()).toEqual({ sound: true, vibration: false, whenHidden: true });
  });
});
