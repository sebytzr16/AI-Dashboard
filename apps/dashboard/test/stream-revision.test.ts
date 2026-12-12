// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import type { NormalizedEvent, ServerMessage } from '@aidash/contracts';
import { Projection } from '../../host/src/state/Projection';
import { startStream } from '../src/net/stream';
import { useDashboard } from '../src/store';
import { notePaint, readLatencyStats, resetLatency } from '../src/store/latency';

function statusEvent(hostSequence: number): NormalizedEvent {
  return {
    eventId: `event:${hostSequence}`,
    schemaVersion: 1,
    type: 'agent.status',
    source: {
      integrationId: 'test', sourceVersion: null, connectionId: 'conn:1', sourceSessionId: null, method: 'synthetic',
    },
    observedTimestamp: '2026-11-28T10:00:00.000Z',
    severity: 'info',
    quality: 'exact',
    containsSensitiveContent: false,
    workSessionId: 'ws1',
    agentId: 'agent-1',
    payload: { status: 'active', statusProvenance: { quality: 'exact', method: 'reported' } },
    hostSequence,
  } as unknown as NormalizedEvent;
}

class TestSocket extends EventTarget {
  static readonly OPEN = 1;
  static readonly sockets: TestSocket[] = [];
  readonly readyState = TestSocket.OPEN;
  readonly send = vi.fn<(data: string) => void>();
  readonly close = vi.fn(() => this.dispatchEvent(new Event('close')));

  constructor() {
    super();
    TestSocket.sockets.push(this);
  }

  receive(message: ServerMessage): void {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
  }
}

it('reconnects with an empty cursor to request a snapshot after a revision mismatch', () => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', TestSocket);
  useDashboard.getState().reset();
  const stop = startStream();
  try {
    const socket = TestSocket.sockets[0]!;
    const snapshot = new Projection().snapshot(null, []);
    socket.receive({ type: 'snapshot', snapshot });
    socket.receive({
      type: 'event.batch', workSessionId: null, throughHostSequence: 0, events: [],
      state: { baseRevision: 5, revision: 6, asOf: snapshot.asOf, groups: [], rollups: [] },
    });
    expect(socket.close).toHaveBeenCalled();
    expect(socket.send).not.toHaveBeenCalled();
    expect(useDashboard.getState().snapshot).toBeNull();
    vi.advanceTimersByTime(1000);
    const next = TestSocket.sockets[1]!;
    next.dispatchEvent(new Event('open'));
    const hello = JSON.parse(String(next.send.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    expect(hello).toMatchObject({ type: 'hello', workSessionId: null, lastHostSequence: null });
    // The client stamps its send time so the reply can estimate the host clock offset.
    expect(typeof hello.sentAt).toBe('number');
  } finally {
    stop();
    useDashboard.getState().reset();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('applies a legacy batch without sentAt and clears latency on a revision mismatch', () => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', TestSocket);
  useDashboard.getState().reset();
  resetLatency();
  const stop = startStream();
  try {
    const socket = TestSocket.sockets[0]!;
    const snapshot = new Projection().snapshot(null, []);
    socket.receive({ type: 'snapshot', snapshot });

    // A host that predates latency measurement sends no sentAt; the batch still applies.
    socket.receive({
      type: 'event.batch', workSessionId: null, throughHostSequence: 1, events: [statusEvent(1)],
    });
    expect(useDashboard.getState().events.map((event) => event.hostSequence)).toEqual([1]);
    expect(useDashboard.getState().cursor.lastHostSequence).toBe(1);

    // A revision mismatch asks for a fresh snapshot and drops stale latency samples.
    notePaint(0, 25);
    expect(readLatencyStats().receiveToPaint.count).toBe(1);
    socket.receive({
      type: 'event.batch', workSessionId: null, throughHostSequence: 0, events: [],
      state: { baseRevision: 5, revision: 6, asOf: snapshot.asOf, groups: [], rollups: [] },
    });
    expect(socket.close).toHaveBeenCalled();
    expect(readLatencyStats().receiveToPaint.count).toBe(0);
  } finally {
    stop();
    useDashboard.getState().reset();
    resetLatency();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
