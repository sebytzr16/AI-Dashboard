import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import type { DashboardSnapshot, ServerMessage } from '@aidash/contracts';
import type { WebSocket } from 'ws';
import { EventStore } from '../../src/events/EventStore.js';
import { IntegrationEnablement } from '../../src/observers/IntegrationEnablement.js';
import { CLOSE_TERMINATE_GRACE_MS, RealtimeHub } from '../../src/realtime/RealtimeHub.js';
import { Projection } from '../../src/state/Projection.js';
import { normalizedEvent, statusProvenance } from './helpers.js';

class TestSocket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  readonly close = vi.fn();
  readonly terminate = vi.fn();
  readonly send = vi.fn<(data: string) => void>();
}

it('streams liveness transitions without events and recovers on the next log event', () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-28T10:00:00Z'));
  const session = {
    id: 'ws-1', status: 'active' as const, startedAt: new Date().toISOString(),
    captureContent: false, retainAnonymousAggregates: false,
  };
  const store = new EventStore();
  const projection = new Projection(undefined, undefined, undefined, () => 1_000);
  store.reset(session.id);
  projection.reset(session.id);
  const snapshot = () => projection.snapshot(session, store.recent());
  const observe = (hostSequence: number) => {
    const event = normalizedEvent('agent.status', { status: 'active', statusProvenance: statusProvenance() }, {
      agentId: 'a1', workSessionId: session.id, hostSequence,
    });
    event.source.method = 'jsonl';
    store.append(event);
    projection.apply(event);
  };
  observe(1);
  hub = new RealtimeHub(store, snapshot, () => false, undefined, undefined, null, null, null, null, projection);
  const socket = attachDevice('tablet');
  socket.emit('message', JSON.stringify({ type: 'hello', workSessionId: null, lastHostSequence: null }), false);
  const batches = () => socket.send.mock.calls
    .map(([data]) => JSON.parse(data) as ServerMessage).filter((message) => message.type === 'event.batch');
  const initial = snapshot();
  expect(initial.agents[0]?.effectiveStatus).toBe('active');

  vi.advanceTimersByTime(1_000);
  expect(snapshot().agents[0]).toMatchObject({ status: 'active', effectiveStatus: 'stale' });
  expect(batches().at(-1)).toMatchObject({
    events: [], throughHostSequence: 1,
    state: { baseRevision: initial.revision, revision: snapshot().revision, agents: { upsert: [{ effectiveStatus: 'stale' }] } },
  });
  expect(snapshot().revision).toBe(initial.revision! + 1);
  vi.advanceTimersByTime(1_000);
  expect(batches()).toHaveLength(1);

  observe(2);
  vi.advanceTimersByTime(300);
  expect(batches().at(-1)).toMatchObject({ throughHostSequence: 2, state: { agents: { upsert: [{ effectiveStatus: 'active' }] } } });
});

it('uses the source timestamp for liveness so backfilled events are stale at once', () => {
  const projection = new Projection();
  projection.reset('ws-1');
  const event = normalizedEvent('agent.started', { status: 'active', statusProvenance: statusProvenance() }, {
    agentId: 'a:old', workSessionId: 'ws-1', hostSequence: 1,
    sourceTimestamp: '2026-11-28T10:00:00.000Z',
    observedTimestamp: '2026-11-28T12:00:00.000Z',
  });
  event.source.method = 'jsonl';
  projection.apply(event);
  projection.tick(Date.parse('2026-11-28T12:00:00.000Z'));
  expect(projection.snapshot(null, []).agents[0]).toMatchObject({
    id: 'a:old',
    status: 'active',
    effectiveStatus: 'stale',
    liveness: { lastEventAt: '2026-11-28T10:00:00.000Z' },
    lastObservedAt: '2026-11-28T10:00:00.000Z',
  });
});

it('reports rejected observations when every agent and task slot is live', () => {
  const projection = new Projection();
  projection.reset('ws-1');
  let hostSequence = 0;
  for (let index = 0; index < 256; index++) {
    const event = normalizedEvent('agent.status', {
      status: index === 0 ? 'completed' : 'active', statusProvenance: statusProvenance(),
    }, { agentId: `a:${index}`, workSessionId: 'ws-1', hostSequence: ++hostSequence });
    event.source.method = 'jsonl';
    projection.apply(event);
  }
  for (let index = 0; index < 513; index++) {
    projection.apply(normalizedEvent('task.started', { title: 'In progress' }, {
      agentId: 'a:1', taskId: `t:${index}`, workSessionId: 'ws-1', hostSequence: ++hostSequence,
    }));
  }
  projection.apply(normalizedEvent('agent.started', { status: 'active', statusProvenance: statusProvenance() }, {
    agentId: 'overflow', workSessionId: 'ws-1', hostSequence: ++hostSequence,
  }));
  const snapshot = projection.snapshot(null, []);
  expect(snapshot.agents).toHaveLength(256);
  expect(snapshot.agents[0]).toMatchObject({ id: 'a:0', status: 'completed', effectiveStatus: 'idle' });
  expect(snapshot.tasks).toHaveLength(512);
  expect(snapshot.capacity).toEqual({ agentsDropped: 1, tasksDropped: 1 });
});

it('keeps live agents and their terminal parents when terminal history exceeds capacity', () => {
  const projection = new Projection();
  projection.reset('ws-1');
  let hostSequence = 0;
  const status = (agentId: string, terminal: boolean, parentAgentId?: string) => {
    projection.apply(normalizedEvent(terminal ? 'agent.stopped' : 'agent.started', {
      status: terminal ? 'completed' : 'active', statusProvenance: statusProvenance(),
    }, {
      agentId, ...(parentAgentId ? { parentAgentId } : {}), workSessionId: 'ws-1', hostSequence: ++hostSequence,
      observedTimestamp: new Date(hostSequence * 1000).toISOString(),
    }));
  };
  status('terminal:0', true);
  status('live:0', false, 'terminal:0');
  projection.apply(normalizedEvent('task.started', { title: 'Terminal agent task' }, {
    agentId: 'terminal:1', taskId: 'evicted-task', workSessionId: 'ws-1', hostSequence: ++hostSequence,
    observedTimestamp: new Date(hostSequence * 1000).toISOString(),
  }));
  for (let index = 1; index < 260; index++) status(`terminal:${index}`, true);
  for (let index = 1; index < 40; index++) status(`live:${index}`, false);
  expect(projection.count()).toBe(256);
  const ids = projection.agentList().map(({ id }) => id);
  expect(ids).toContain('terminal:0');
  expect(ids).not.toContain('terminal:1');
  expect(ids.filter((id) => id.startsWith('live:'))).toHaveLength(40);
  expect(projection.snapshot(null, []).tasks).toEqual([]);
});

let hub: RealtimeHub;
afterEach(() => {
  hub?.close();
  vi.useRealTimers();
});

function createHub(): RealtimeHub {
  return new RealtimeHub(new EventStore(), vi.fn(), () => false);
}

function attachDevice(deviceId: string): TestSocket {
  const socket = new TestSocket();
  hub.attach(socket as unknown as WebSocket, { role: 'device', transport: 'lan-http', deviceId });
  return socket;
}

it('caps each device at two streams and releases the quota when one closes', () => {
  hub = createHub();
  const first = attachDevice('tablet');
  expect(first.close).not.toHaveBeenCalled();
  expect(attachDevice('tablet').close).not.toHaveBeenCalled();
  expect(attachDevice('tablet').close).toHaveBeenCalledWith(1013, 'Too many clients');
  expect(attachDevice('phone').close).not.toHaveBeenCalled();
  first.emit('close');
  expect(attachDevice('tablet').close).not.toHaveBeenCalled();
});

it('reserves capacity for the local dashboard when paired devices fill their share', () => {
  hub = createHub();
  for (let device = 0; device < 15; device += 1) {
    expect(attachDevice(`device-${device}`).close).not.toHaveBeenCalled();
  }
  expect(attachDevice('extra-device').close).toHaveBeenCalledWith(1013, 'Too many clients');
  const local = new TestSocket();
  hub.attach(local as unknown as WebSocket, { role: 'local', transport: 'loopback' });
  expect(local.close).not.toHaveBeenCalled();
});

it('sends 1001 to upgraded streams the hub never admitted', () => {
  hub = createHub();
  const unadmitted = new TestSocket();
  hub.close([unadmitted as unknown as WebSocket]);
  expect(unadmitted.close).toHaveBeenCalledWith(1001, 'Host shutting down');
});

it('terminates a peer that never answers the close frame', () => {
  vi.useFakeTimers();
  hub = createHub();
  const socket = attachDevice('tablet');
  hub.close();
  expect(socket.close).toHaveBeenCalledWith(1001, 'Host shutting down');
  expect(socket.terminate).not.toHaveBeenCalled();
  vi.advanceTimersByTime(CLOSE_TERMINATE_GRACE_MS);
  expect(socket.terminate).toHaveBeenCalledTimes(1);
});

it('filters retained replay and discards disabled events from backpressured batches and snapshots', async () => {
  vi.useFakeTimers();
  const enablement = new IntegrationEnablement();
  await enablement.record('codex', true, null);
  await enablement.record('opencode', true, null);
  const keep = enablement.acceptsEvent.bind(enablement);
  const session = {
    id: 'ws-1', status: 'active' as const, startedAt: new Date().toISOString(),
    captureContent: false, retainAnonymousAggregates: false,
  };
  const store = new EventStore(16, keep);
  const projection = new Projection();
  store.reset(session.id);
  projection.reset(session.id);
  for (const [index, integrationId] of ['codex', 'opencode'].entries()) {
    const event = normalizedEvent('agent.started', {
      name: integrationId, status: 'active', statusProvenance: statusProvenance(),
    }, { integrationId, workSessionId: session.id, agentId: integrationId, hostSequence: index + 1 });
    store.append(event);
    projection.apply(event);
  }
  hub = new RealtimeHub(store, () => projection.snapshot(session, store.recent()), () => false);
  const hello = JSON.stringify({ type: 'hello', workSessionId: session.id, lastHostSequence: 0 });
  function expectOnlyCodex(socket: TestSocket): void {
    const messages = socket.send.mock.calls.map(([data]) => JSON.parse(data) as ServerMessage);
    const batch = messages.find((message) => message.type === 'event.batch');
    expect(batch?.events.map((event) => event.source.integrationId)).toEqual(['codex']);
    expect(batch?.throughHostSequence).toBe(2);
    const snapshot = messages.find((message) => message.type === 'snapshot');
    expect(snapshot?.snapshot.recentEvents.map((event) => event.source.integrationId)).toEqual(['codex']);
  }

  const queued = attachDevice('tablet');
  queued.bufferedAmount = 2 * 1024 * 1024;
  queued.emit('message', hello, false);
  expect(queued.send).not.toHaveBeenCalled();
  await enablement.record('opencode', false, null);
  hub.filterQueuedEvents(keep);
  const reconnecting = attachDevice('tablet');
  reconnecting.emit('message', hello, false);
  expectOnlyCodex(reconnecting);

  await enablement.record('opencode', true, null);
  queued.bufferedAmount = 0;
  vi.advanceTimersByTime(300);
  expectOnlyCodex(queued);
});

it('replays events past the peer cursor before a resnapshot moves it forward', () => {
  const session = {
    id: 'ws-1', status: 'active' as const, startedAt: '2026-11-28T09:00:00.000Z',
    captureContent: false, retainAnonymousAggregates: false,
  };
  const store = new EventStore();
  store.reset(session.id);
  const first = normalizedEvent('agent.started', {
    name: 'first', status: 'active', statusProvenance: statusProvenance(),
  }, { workSessionId: session.id, agentId: 'a1', hostSequence: 1 });
  store.append(first);
  hub = new RealtimeHub(store, (): DashboardSnapshot => ({
    schemaVersion: 1,
    mode: 'live',
    asOf: new Date().toISOString(),
    throughHostSequence: store.highWaterMark(),
    workSession: session,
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
    recentEvents: store.recent(),
  }), () => false);

  const socket = attachDevice('tablet');
  socket.emit('message', JSON.stringify({ type: 'hello', workSessionId: null, lastHostSequence: null }), false);
  expect(socket.send.mock.calls.map(([data]) => (JSON.parse(data) as ServerMessage).type)).toEqual(['hello', 'snapshot']);
  socket.send.mockClear();

  // The event lands after the peer's last replay, before the next resnapshot.
  const second = normalizedEvent('agent.status', {
    status: 'idle', statusProvenance: statusProvenance(),
  }, { workSessionId: session.id, agentId: 'a1', hostSequence: 2 });
  store.append(second);
  hub.resnapshotAll();

  const messages = socket.send.mock.calls.map(([data]) => JSON.parse(data) as ServerMessage);
  expect(messages.map((message) => message.type)).toEqual(['event.batch', 'snapshot']);
  const batch = messages[0];
  expect(batch?.type === 'event.batch' ? batch.events.map((event) => event.hostSequence) : []).toEqual([2]);
});

it('drops queued events across a session reset and sends the final close control message under backpressure', () => {
  vi.useFakeTimers();
  const store = new EventStore();
  const projection = new Projection();
  const createSession = (id: string) => ({
    id, status: 'active' as const, startedAt: new Date().toISOString(),
    captureContent: false, retainAnonymousAggregates: false,
  });
  let session = createSession('old-session');
  store.reset(session.id);
  projection.reset(session.id);
  hub = new RealtimeHub(store, () => projection.snapshot(session, store.recent()), () => false);
  const socket = attachDevice('tablet');
  socket.emit('message', JSON.stringify({ type: 'hello', workSessionId: null, lastHostSequence: null }), false);

  const messages = () => socket.send.mock.calls.map(([data]) => JSON.parse(data) as ServerMessage);
  function queueCapturedEvent(hostSequence: number): void {
    socket.send.mockClear();
    socket.bufferedAmount = 2 * 1024 * 1024;
    const event = normalizedEvent('agent.started', {
      name: 'Captured title', status: 'active', statusProvenance: statusProvenance(),
    }, { workSessionId: session.id, agentId: 'a1', hostSequence });
    store.append(event);
    projection.apply(event);
    vi.advanceTimersByTime(300);
    expect(messages()).toEqual([]);
  }

  queueCapturedEvent(1);
  session = createSession('new-session');
  store.reset(session.id);
  projection.reset(session.id);
  hub.reset('session_started');
  socket.bufferedAmount = 0;
  vi.advanceTimersByTime(300);
  expect(messages()).toMatchObject([
    { type: 'reset', reason: 'session_started', workSessionId: session.id },
    { type: 'snapshot', snapshot: { workSession: { id: session.id }, recentEvents: [] } },
  ]);

  queueCapturedEvent(2);
  const at = new Date().toISOString();
  hub.reset('session_closed', { id: session.id, at });
  expect(messages()).toEqual([{ type: 'session.closed', workSessionId: session.id, closedAt: at }]);
  expect(socket.close).toHaveBeenCalledWith(1000, 'WorkSession ended');
});
