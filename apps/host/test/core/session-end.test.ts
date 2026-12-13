import { describe, expect, it } from 'vitest';
import { AlertEngine } from '../../src/alerts/AlertEngine.js';
import { EventBus } from '../../src/events/EventBus.js';
import { EventStore } from '../../src/events/EventStore.js';
import { MetricAggregator } from '../../src/metrics/MetricAggregator.js';
import { ContentStore } from '../../src/privacy/ContentStore.js';
import { WorkSessionManager } from '../../src/privacy/WorkSessionManager.js';
import { Projection } from '../../src/state/Projection.js';
import { adapterEvent, resetIds, statusProvenance, usagePayload } from './helpers.js';

function wire() {
  const sessions = new WorkSessionManager();
  const store = new EventStore(64);
  const projection = new Projection();
  const metrics = new MetricAggregator();
  const alerts = new AlertEngine();
  const content = new ContentStore(1024, 16, 256,
    (id) => sessions.accepts(id) && (sessions.current()?.captureContent ?? false));
  let delivered = 0;
  const bus = new EventBus((id) => sessions.accepts(id), (event) => {
    delivered++;
    store.append(event);
    projection.apply(event);
    metrics.apply(event);
  });
  sessions.registerPurgeHook('purge', (session) => {
    content.purge(session.id);
    bus.purge();
    store.clear(session.id);
    store.reset(null);
    projection.reset(null);
    metrics.purge(session.id);
    alerts.purge(session.id);
  });
  sessions.registerVerification((session) =>
    content.count(session.id) === 0 && store.count() === 0 && projection.isEmpty() &&
    metrics.count() === 0 && alerts.count() === 0);
  return { sessions, store, projection, metrics, alerts, content, bus, delivered: () => delivered };
}

const agent = (workSessionId: string, eventId: string) => adapterEvent('agent.started', {
  name: 'A', status: 'active', statusProvenance: statusProvenance(),
}, { agentId: 'a1', workSessionId, eventId });

describe('WorkSession end race', () => {
  it('discards events during and after closing and leaves the next session empty', async () => {
    resetIds();
    const runtime = wire();
    const session = runtime.sessions.start({ captureContent: true });
    runtime.store.reset(session.id);
    runtime.projection.reset(session.id);

    expect(runtime.bus.enqueue(agent(session.id, 'e1'))).toBe('queued');
    expect(runtime.bus.enqueue(adapterEvent('metric.usage', usagePayload('cumulative', {
      usageKey: 'turn-1', outputTokens: 10,
    }), { agentId: 'a1', workSessionId: session.id, eventId: 'e2' }))).toBe('queued');
    runtime.bus.flush();
    expect(runtime.content.append(session.id, 'runtime-1', {
      id: 'captured-prompt', kind: 'prompt', text: 'captured prompt text', state: 'complete',
      observedAt: '2026-11-28T10:00:00.000Z',
    })).toBe(true);
    expect(runtime.alerts.evaluate(
      adapterEvent('alert.raised', { alertId: 'alert:one', ruleId: 'test_rule', title: 'Test',
        summary: 'test' },
      { agentId: 'a1', workSessionId: session.id, eventId: 'e-alert', severity: 'warning' }) as never,
      { suppressedAlertRules: [], thresholds: { contextWarnPct: 90, stallMinutes: 5 } } as never,
    )).toHaveLength(1);
    expect(runtime.content.count(session.id)).toBe(1);
    expect(runtime.alerts.count()).toBeGreaterThan(0);
    expect(runtime.store.count()).toBe(2);
    expect(runtime.metrics.count()).toBeGreaterThan(0);

    const closing = runtime.sessions.end({ workSessionId: session.id, confirm: 'DELETE' });
    expect(runtime.sessions.accepts(session.id)).toBe(false);
    expect(runtime.bus.enqueue(agent(session.id, 'e3'))).toBe('inactive');

    const result = await closing;
    expect(result.workSessionId).toBe(session.id);
    expect(runtime.store.count()).toBe(0);
    expect(runtime.projection.isEmpty()).toBe(true);
    expect(runtime.metrics.count()).toBe(0);
    expect(runtime.alerts.count()).toBe(0);
    expect(runtime.content.count(session.id)).toBe(0);
    expect(runtime.content.page(session.id, 'runtime-1', null, 10)).toEqual({
      messages: [], nextCursor: null, availability: 'capture_disabled',
    });

    const next = runtime.sessions.start();
    expect(next.id).not.toBe(session.id);
    runtime.store.reset(next.id);
    runtime.projection.reset(next.id);
    expect(runtime.projection.snapshot(runtime.sessions.current(), runtime.store.recent())).toMatchObject({
      agents: [], recentEvents: [], tasks: [], alerts: [],
    });
    // Events from the previous boundary never resurrect in the new session.
    expect(runtime.bus.enqueue(agent(session.id, 'e4'))).toBe('inactive');
    expect(runtime.bus.enqueue(agent(next.id, 'e5'))).toBe('queued');
    runtime.bus.flush();
    expect(runtime.store.count()).toBe(1);
  });

  it('rejects a confirmation bound to a different session', async () => {
    resetIds();
    const runtime = wire();
    const session = runtime.sessions.start();
    await expect(runtime.sessions.end({ workSessionId: 'other', confirm: 'DELETE' }))
      .rejects.toThrow('confirmation');
    expect(runtime.sessions.current()?.id).toBe(session.id);
  });
});
