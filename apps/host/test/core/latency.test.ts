import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isClientMessage, LatencyRecorder, percentileFromSorted } from '@aidash/contracts';
import type { NormalizedEvent, ServerMessage } from '@aidash/contracts';
import type { WebSocket } from 'ws';
import { DiagnosticsService } from '../../src/diagnostics/DiagnosticsService.js';
import { EventStore } from '../../src/events/EventStore.js';
import { RealtimeHub } from '../../src/realtime/RealtimeHub.js';
import { Projection } from '../../src/state/Projection.js';
import { normalizedEvent, statusProvenance } from './helpers.js';

const payload = { name: 'A', status: 'active' as const, statusProvenance: statusProvenance() };

describe('latency percentiles', () => {
  it('uses nearest rank and keeps empty stages unavailable', () => {
    expect(percentileFromSorted([], 50)).toBeNull();
    expect(percentileFromSorted([10], 50)).toBe(10);
    const values = Array.from({ length: 100 }, (_, index) => index + 1);
    expect(percentileFromSorted(values, 50)).toBe(50);
    expect(percentileFromSorted(values, 95)).toBe(95);
    expect(percentileFromSorted(values, 99)).toBe(99);
  });

  it('never reports a negative or non-finite sample', () => {
    const recorder = new LatencyRecorder(4);
    recorder.record('sourceToIngest', -1);
    recorder.record('sourceToIngest', Number.NaN);
    recorder.record('sourceToIngest', Number.POSITIVE_INFINITY);
    expect(recorder.count('sourceToIngest')).toBe(0);
  });
});

describe('latency ring bounds', () => {
  it('keeps only the newest samples at capacity', () => {
    const recorder = new LatencyRecorder(2);
    recorder.record('sourceToIngest', 10);
    recorder.record('sourceToIngest', 20);
    recorder.record('sourceToIngest', 30);
    const stats = recorder.stats().sourceToIngest;
    expect(stats.count).toBe(2);
    // 10 was evicted: [20, 30].
    expect(stats.p50).toBe(20);
    expect(stats.p99).toBe(30);
    expect(stats.estimated).toBe(false);
  });

  it('marks transport latency as estimated and same-clock stages as exact', () => {
    const stats = new LatencyRecorder(2).stats();
    expect(stats.sourceToIngest.estimated).toBe(false);
    expect(stats.ingestToSend.estimated).toBe(false);
    expect(stats.sendToReceive.estimated).toBe(true);
    expect(stats.receiveToPaint.estimated).toBe(false);
    for (const stage of Object.values(stats)) {
      expect(stage.p50).toBeNull();
      expect(stage.count).toBe(0);
    }
  });
});

describe('host latency diagnostics', () => {
  it('records source-to-ingest and ingest-to-send from the host intake clock', () => {
    const diagnostics = new DiagnosticsService();
    const event = normalizedEvent('agent.started', payload, {
      agentId: 'a1',
      hostSequence: 1,
      sourceTimestamp: '2026-11-28T10:00:00.000Z',
      observedTimestamp: '2026-11-28T10:00:00.150Z',
    });
    diagnostics.recordIngest(event, Date.parse(event.observedTimestamp));
    diagnostics.recordSend(Date.parse('2026-11-28T10:00:00.400Z'), [event]);

    const stats = diagnostics.latencyStats();
    expect(stats.sourceToIngest).toMatchObject({ count: 1, p50: 150, p95: 150, p99: 150, estimated: false });
    expect(stats.ingestToSend).toMatchObject({ count: 1, p50: 250, p95: 250, p99: 250, estimated: false });
    // Client-only stages stay unmeasured on the host instead of reporting zero.
    expect(stats.sendToReceive).toMatchObject({ count: 0, p50: null });
    expect(stats.receiveToPaint).toMatchObject({ count: 0, p50: null });
  });

  it('uses the host intake time, not the adapter observed timestamp', () => {
    const diagnostics = new DiagnosticsService();
    // The adapter stamped the record 5 s behind intake; ingest must use the host clock.
    const event = normalizedEvent('agent.started', payload, {
      agentId: 'a1',
      hostSequence: 1,
      sourceTimestamp: '2026-11-28T10:00:00.000Z',
      observedTimestamp: '2026-11-28T10:00:05.000Z',
    });
    diagnostics.recordIngest(event, Date.parse('2026-11-28T10:00:00.150Z'));
    diagnostics.recordSend(Date.parse('2026-11-28T10:00:00.400Z'), [event]);

    const stats = diagnostics.latencyStats();
    expect(stats.sourceToIngest).toMatchObject({ count: 1, p50: 150, estimated: false });
    expect(stats.ingestToSend).toMatchObject({ count: 1, p50: 250, estimated: false });
  });

  it('leaves source-to-ingest unmeasured when the source timestamp is absent', () => {
    const diagnostics = new DiagnosticsService();
    const event = normalizedEvent('agent.started', payload, {
      agentId: 'a1',
      hostSequence: 1,
      observedTimestamp: '2026-11-28T10:00:00.150Z',
    });
    diagnostics.recordIngest(event, Date.parse(event.observedTimestamp));
    expect(diagnostics.latencyStats().sourceToIngest.count).toBe(0);
  });

  it('leaves ingest-to-send unmeasured when the intake time is unknown', () => {
    const diagnostics = new DiagnosticsService();
    const event = normalizedEvent('agent.started', payload, {
      agentId: 'a1',
      hostSequence: 1,
      observedTimestamp: '2026-11-28T10:00:00.150Z',
    });
    // No recordIngest: the host never saw this event's intake time.
    diagnostics.recordSend(Date.parse('2026-11-28T10:00:00.400Z'), [event]);
    expect(diagnostics.latencyStats().ingestToSend.count).toBe(0);
  });

  it('counts ingest-to-send once per event even when another peer re-sends the batch', () => {
    const diagnostics = new DiagnosticsService();
    const event = normalizedEvent('agent.started', payload, {
      agentId: 'a1',
      hostSequence: 1,
      observedTimestamp: '2026-11-28T10:00:00.150Z',
    });
    diagnostics.recordIngest(event, Date.parse('2026-11-28T10:00:00.150Z'));
    diagnostics.recordSend(Date.parse('2026-11-28T10:00:00.400Z'), [event]);
    // A second peer receives the same event; its mark was consumed by the first send.
    diagnostics.recordSend(Date.parse('2026-11-28T10:00:00.600Z'), [event]);
    expect(diagnostics.latencyStats().ingestToSend).toMatchObject({ count: 1, p50: 250 });
  });
});

describe('stream envelope send stamps', () => {
  let hub: RealtimeHub | null = null;

  afterEach(() => {
    hub?.close();
    hub = null;
    vi.useRealTimers();
  });

  class TestSocket extends EventEmitter {
    readyState = 1;
    bufferedAmount = 0;
    readonly close = vi.fn();
    readonly terminate = vi.fn();
    readonly send = vi.fn<(data: string) => void>();
  }

  it('stamps live batches but leaves replayed catch-up batches unstamped', () => {
    vi.useFakeTimers();
    const session = {
      id: 'ws-1', status: 'active' as const, startedAt: '2026-11-28T09:00:00.000Z',
      captureContent: false, retainAnonymousAggregates: false,
    };
    const store = new EventStore();
    const projection = new Projection();
    store.reset(session.id);
    projection.reset(session.id);
    const append = (hostSequence: number): NormalizedEvent => {
      const event = normalizedEvent('agent.status', {
        status: 'active', statusProvenance: statusProvenance(),
      }, { agentId: 'a1', workSessionId: session.id, hostSequence });
      store.append(event);
      projection.apply(event);
      return event;
    };
    append(1);
    const onBatchSent = vi.fn<(sentAt: number, events: readonly NormalizedEvent[]) => void>();
    hub = new RealtimeHub(
      store, () => projection.snapshot(session, store.recent()), () => false,
      undefined, undefined, null, null, null, null, projection, undefined, onBatchSent,
    );
    const attach = (deviceId: string): TestSocket => {
      const socket = new TestSocket();
      hub!.attach(socket as unknown as WebSocket, { role: 'device', transport: 'lan-http', deviceId });
      return socket;
    };
    const greet = (socket: TestSocket, lastHostSequence: number | null): void => {
      socket.emit('message', JSON.stringify({ type: 'hello', workSessionId: session.id, lastHostSequence }), false);
    };
    const messages = (socket: TestSocket): ServerMessage[] =>
      socket.send.mock.calls.map(([data]) => JSON.parse(data) as ServerMessage);

    const live = attach('tablet-live');
    greet(live, null);
    live.send.mockClear();
    append(2);
    vi.advanceTimersByTime(300);

    const liveBatch = messages(live).find((message) => message.type === 'event.batch');
    expect(liveBatch).toBeDefined();
    expect(liveBatch?.type === 'event.batch' ? liveBatch.events.map((event) => event.hostSequence) : []).toEqual([2]);
    expect(typeof (liveBatch as { sentAt?: unknown } | undefined)?.sentAt).toBe('number');
    expect(onBatchSent).toHaveBeenCalledTimes(1);
    expect(onBatchSent.mock.calls[0]?.[1].map((event) => event.hostSequence)).toEqual([2]);

    // A peer resuming from behind gets catch-up history, which is not live transport.
    const replay = attach('tablet-replay');
    greet(replay, 0);
    const replayBatch = messages(replay).find((message) => message.type === 'event.batch');
    expect(replayBatch).toBeDefined();
    expect(replayBatch).not.toHaveProperty('sentAt');
    expect(onBatchSent).toHaveBeenCalledTimes(1);
  });

  it('reports a batch when it is handed to the transport, not while it waits in the queue', () => {
    vi.useFakeTimers();
    const session = {
      id: 'ws-1', status: 'active' as const, startedAt: '2026-11-28T09:00:00.000Z',
      captureContent: false, retainAnonymousAggregates: false,
    };
    const store = new EventStore();
    const projection = new Projection();
    store.reset(session.id);
    projection.reset(session.id);
    const append = (hostSequence: number): NormalizedEvent => {
      const event = normalizedEvent('agent.status', {
        status: 'active', statusProvenance: statusProvenance(),
      }, { agentId: 'a1', workSessionId: session.id, hostSequence });
      store.append(event);
      projection.apply(event);
      return event;
    };
    append(1);
    const onBatchSent = vi.fn<(sentAt: number, events: readonly NormalizedEvent[]) => void>();
    hub = new RealtimeHub(
      store, () => projection.snapshot(session, store.recent()), () => false,
      undefined, undefined, null, null, null, null, projection, undefined, onBatchSent,
    );
    const socket = new TestSocket();
    hub.attach(socket as unknown as WebSocket, { role: 'device', transport: 'lan-http', deviceId: 'tablet' });
    socket.emit('message', JSON.stringify({ type: 'hello', workSessionId: session.id, lastHostSequence: null }), false);
    socket.send.mockClear();

    // Backpressure holds the batch in the queue; ingest-to-send must not start yet.
    socket.bufferedAmount = 2 * 1024 * 1024;
    append(2);
    vi.advanceTimersByTime(300);
    expect(onBatchSent).not.toHaveBeenCalled();

    // Draining hands the same batch to the transport and measures it once.
    socket.bufferedAmount = 0;
    vi.advanceTimersByTime(300);
    expect(onBatchSent).toHaveBeenCalledTimes(1);
    expect(onBatchSent.mock.calls[0]?.[1].map((event) => event.hostSequence)).toEqual([2]);
  });
});

describe('stream envelope compatibility', () => {
  it('accepts hello messages with and without the client send stamp', () => {
    expect(isClientMessage({ type: 'hello', workSessionId: null, lastHostSequence: null })).toBe(true);
    expect(isClientMessage({
      type: 'hello', workSessionId: null, lastHostSequence: null, sentAt: 1_700_000_000_000,
    })).toBe(true);
  });

  it('keeps sentAt optional on server batch envelopes', () => {
    const legacy: ServerMessage = {
      type: 'event.batch', events: [], workSessionId: null, throughHostSequence: 0,
    };
    const stamped: ServerMessage = { ...legacy, sentAt: 1_700_000_000_000 };
    expect(legacy).not.toHaveProperty('sentAt');
    expect(stamped).toHaveProperty('sentAt');
  });
});
