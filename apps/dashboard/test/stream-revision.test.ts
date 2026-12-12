// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import type { ServerMessage } from '@aidash/contracts';
import { Projection } from '../../host/src/state/Projection';
import { startStream } from '../src/net/stream';
import { useDashboard } from '../src/store';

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
    expect(next.send).toHaveBeenCalledWith(JSON.stringify({
      type: 'hello', workSessionId: null, lastHostSequence: null,
    }));
  } finally {
    stop();
    useDashboard.getState().reset();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
