// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DashboardSnapshot } from '@aidash/contracts';
import { PAIR_UNAUTHORIZED_REASON } from '../src/app/router';
import { ApiRequestError, completePairing, getJson } from '../src/net/api';
import { bootPairingPath, reconnectDelay, requestReconnect, startStream } from '../src/net/stream';
import { useDashboard } from '../src/store';

const AUTH_PROBE_PATH = '/api/v1/projects';

class FakeSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeSocket[] = [];

  readyState = FakeSocket.CONNECTING;
  readonly sent: string[] = [];
  readonly protocols: string[];
  /** Model a browser close that stays CLOSING until the test finishes it. */
  deferClose = false;
  private pendingClose: { code: number; reason: string } | null = null;

  constructor(readonly url: URL, protocols: string[]) {
    super();
    this.protocols = protocols;
    FakeSocket.instances.push(this);
  }

  send(data: string): void {
    if (this.readyState !== FakeSocket.OPEN) return;
    this.sent.push(data);
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === FakeSocket.CLOSED || this.readyState === FakeSocket.CLOSING) return;
    if (this.deferClose) {
      this.readyState = FakeSocket.CLOSING;
      this.pendingClose = { code, reason };
      return;
    }
    this.finish(code, reason);
  }

  finish(code?: number, reason?: string): void {
    if (this.readyState === FakeSocket.CLOSED) return;
    const pending = this.pendingClose;
    this.readyState = FakeSocket.CLOSED;
    this.pendingClose = null;
    this.dispatchEvent(new CloseEvent('close', {
      code: code ?? pending?.code ?? 1000,
      reason: reason ?? pending?.reason ?? '',
    }));
  }

  /** A failed WebSocket upgrade reaches the browser as an abnormal close without a status. */
  failUpgrade(): void {
    this.readyState = FakeSocket.CLOSED;
    this.dispatchEvent(new Event('error'));
    this.dispatchEvent(new CloseEvent('close', { code: 1006, reason: '' }));
  }

  serverOpen(): void {
    this.readyState = FakeSocket.OPEN;
    this.dispatchEvent(new Event('open'));
  }

  serverMessage(message: unknown): void {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
  }
}

function emptySnapshot(): DashboardSnapshot {
  return {
    schemaVersion: 1,
    mode: 'live',
    asOf: new Date(0).toISOString(),
    throughHostSequence: 0,
    workSession: null,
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
    recentEvents: [],
  };
}

function hello(): unknown {
  return {
    type: 'hello', schemaVersion: 1, heartbeatMs: 25_000, workSessionId: null, throughHostSequence: 0,
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

function unauthorized(): Response {
  return new Response(
    JSON.stringify({ code: 'unauthorized', message: 'Authentication required' }),
    { status: 401, headers: { 'Content-Type': 'application/json' } },
  );
}

let stop: (() => void) | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.instances = [];
  window.localStorage.clear();
  window.history.replaceState(null, '', '/overview');
  useDashboard.getState().reset();
  vi.stubGlobal('WebSocket', FakeSocket);
});

afterEach(() => {
  stop?.();
  stop = null;
  Reflect.deleteProperty(document, 'hidden');
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe('reconnect backoff', () => {
  it('grows with jitter and never exceeds 30 seconds', () => {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const low = reconnectDelay(attempt, () => 0);
      const high = reconnectDelay(attempt, () => 1);
      expect(low).toBeGreaterThanOrEqual(250);
      expect(high).toBeLessThanOrEqual(30_000);
      expect(low).toBeLessThanOrEqual(high);
    }
    expect(reconnectDelay(30, () => 0)).toBe(15_000);
    expect(reconnectDelay(30, () => 1)).toBe(30_000);
  });

  it('does not reset the delay on hello; only a snapshot does', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
    window.localStorage.setItem('aidash.token', 'token-value');
    stop = startStream();

    const first = FakeSocket.instances[0];
    first?.serverOpen();
    first?.serverMessage(hello());
    first?.close(1000);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(249);
    expect(FakeSocket.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeSocket.instances).toHaveLength(2);

    const second = FakeSocket.instances[1];
    second?.serverOpen();
    second?.serverMessage(hello());
    second?.close(1000);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(400);
    expect(FakeSocket.instances).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(100);
    expect(FakeSocket.instances).toHaveLength(3);
  });
});

describe('stream boot gate', () => {
  it('routes an unpaired non-loopback page to pairing', () => {
    expect(bootPairingPath('/overview', '192.168.1.50', null)).toBe('/pair');
    expect(bootPairingPath('/overview', '127.0.0.1', null)).toBeNull();
    expect(bootPairingPath('/overview', 'localhost', null)).toBeNull();
    expect(bootPairingPath('/overview', '192.168.1.50', 'token-value')).toBeNull();
    expect(bootPairingPath('/pair', '192.168.1.50', null)).toBeNull();
  });
});

describe('stream authentication handling', () => {
  it('reads the current device token again on every reconnect', async () => {
    window.localStorage.setItem('aidash.token', 'first-token');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
    stop = startStream();

    const first = FakeSocket.instances[0];
    expect(first?.protocols).toEqual(['aidash.v1', 'token.first-token']);
    first?.serverOpen();

    window.localStorage.setItem('aidash.token', 'second-token');
    first?.close(1000);
    await vi.advanceTimersByTimeAsync(1000);

    expect(FakeSocket.instances).toHaveLength(2);
    expect(FakeSocket.instances[1]?.protocols).toEqual(['aidash.v1', 'token.second-token']);
  });

  it('probes with the attempted credentials and stops on an abnormal unauthorized close', async () => {
    window.localStorage.setItem('aidash.token', 'revoked-token');
    const probe = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe(AUTH_PROBE_PATH);
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer revoked-token');
      return unauthorized();
    });
    vi.stubGlobal('fetch', probe);
    stop = startStream();

    const socket = FakeSocket.instances[0];
    const historyLength = window.history.length;
    socket?.failUpgrade();
    await vi.advanceTimersByTimeAsync(0);

    expect(probe).toHaveBeenCalledTimes(1);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(window.location.pathname).toBe('/pair');
    expect(new URLSearchParams(window.location.search).get('reason')).toBe(PAIR_UNAUTHORIZED_REASON);
    expect(window.localStorage.getItem('aidash.token')).toBe('revoked-token');
    expect(window.history.length).toBe(historyLength);

    // Wake events must not revive a terminal stream.
    window.dispatchEvent(new Event('online'));
    window.dispatchEvent(new Event('pageshow'));
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('probes anonymous attempts so a vanished token cannot loop on the LAN', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      calls += 1;
      expect((init?.headers as Record<string, string>).Authorization).toBeUndefined();
      return unauthorized();
    }));
    // The stored token vanished after boot, so this LAN attempt is anonymous.
    stop = startStream();

    const socket = FakeSocket.instances[0];
    expect(socket?.protocols).toEqual(['aidash.v1']);
    socket?.failUpgrade();
    await vi.advanceTimersByTimeAsync(0);

    expect(calls).toBe(1);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(window.location.pathname).toBe('/pair');
  });

  it('ignores a delayed rejection that belongs to a superseded connection', async () => {
    const gate = deferred<Response>();
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(() => {
      calls += 1;
      return gate.promise;
    }));
    window.localStorage.setItem('aidash.token', 'old-token');
    stop = startStream();

    const first = FakeSocket.instances[0];
    first?.serverOpen();
    first?.close(1006);
    await Promise.resolve();
    expect(calls).toBe(1);

    window.localStorage.setItem('aidash.token', 'new-token');
    window.dispatchEvent(new Event('online'));
    expect(FakeSocket.instances).toHaveLength(2);
    const second = FakeSocket.instances[1];
    second?.serverOpen();
    expect(second?.protocols).toEqual(['aidash.v1', 'token.new-token']);

    gate.resolve(unauthorized());
    await vi.advanceTimersByTimeAsync(0);
    expect(second?.readyState).toBe(FakeSocket.OPEN);
    expect(window.location.pathname).toBe('/overview');
  });

  it('keeps one live connection per tab', () => {
    window.localStorage.setItem('aidash.token', 'token-value');
    const stopFirst = startStream();
    const stopSecond = startStream();

    expect(stopSecond).toBe(stopFirst);
    expect(FakeSocket.instances).toHaveLength(1);
    stopFirst();
  });

  it('keeps an obsolete stop idempotent after a replacement stream starts', () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
    window.localStorage.setItem('aidash.token', 'token-value');
    const firstStop = startStream();
    FakeSocket.instances[0]?.serverOpen();
    firstStop();

    stop = startStream();
    const second = FakeSocket.instances[1];
    second?.serverOpen();
    // A double-invoked stop from the old stream must not disable its replacement.
    firstStop();
    requestReconnect();

    expect(second?.readyState).toBe(FakeSocket.CLOSED);
    expect(FakeSocket.instances).toHaveLength(3);
  });
});

describe('protected REST authentication', () => {
  it('routes a protected REST 401 to pairing while the socket stays open', async () => {
    window.localStorage.setItem('aidash.token', 'token-value');
    vi.stubGlobal('fetch', vi.fn(async (url: string) =>
      url === '/api/v1/settings' ? unauthorized() : new Response('{}', { status: 200 })));
    stop = startStream();

    const socket = FakeSocket.instances[0];
    socket?.serverOpen();
    useDashboard.getState().setConnection('connected');

    await expect(getJson('/api/v1/settings')).rejects.toBeInstanceOf(ApiRequestError);

    expect(window.location.pathname).toBe('/pair');
    expect(new URLSearchParams(window.location.search).get('reason')).toBe(PAIR_UNAUTHORIZED_REASON);
    expect(socket?.readyState).toBe(FakeSocket.CLOSED);
    expect(useDashboard.getState().connection).toBe('disconnected');

    // The terminal route must survive wake events, exactly like a rejected stream.
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('ignores a REST 401 for credentials that were replaced while in flight', async () => {
    const gate = deferred<Response>();
    vi.stubGlobal('fetch', vi.fn(() => gate.promise));
    window.localStorage.setItem('aidash.token', 'old-token');
    stop = startStream();
    FakeSocket.instances[0]?.serverOpen();

    const pending = getJson('/api/v1/settings').catch(() => undefined);
    window.localStorage.setItem('aidash.token', 'new-token');
    gate.resolve(unauthorized());
    await pending;
    await vi.advanceTimersByTimeAsync(0);

    expect(window.location.pathname).toBe('/overview');
  });

  it('does not treat a pairing endpoint 401 as a revoked device', async () => {
    window.localStorage.setItem('aidash.token', 'token-value');
    vi.stubGlobal('fetch', vi.fn(async () => unauthorized()));
    stop = startStream();
    FakeSocket.instances[0]?.serverOpen();

    await expect(completePairing({
      code: 'abcdefghijklmnopqrstuv', confirmationCode: '123456', deviceName: 'Tablet',
    })).rejects.toBeInstanceOf(ApiRequestError);

    expect(window.location.pathname).toBe('/overview');
  });
});

describe('stream lifecycle', () => {
  it('retries immediately when the tab is shown while its socket is still closing', () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
    window.localStorage.setItem('aidash.token', 'token-value');
    stop = startStream();

    const first = FakeSocket.instances[0];
    first!.serverOpen();
    first!.deferClose = true;
    let hidden = true;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });

    document.dispatchEvent(new Event('visibilitychange'));
    expect(first?.readyState).toBe(FakeSocket.CLOSING);
    hidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
    first?.finish();

    expect(FakeSocket.instances).toHaveLength(2);
  });

  it('reports live only after the first snapshot on a resumed connection', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
    window.localStorage.setItem('aidash.token', 'token-value');
    stop = startStream();

    const first = FakeSocket.instances[0];
    first?.serverOpen();
    first?.serverMessage({ type: 'snapshot', snapshot: emptySnapshot() });
    expect(useDashboard.getState().connection).toBe('connected');

    first?.close(1000);
    await vi.advanceTimersByTimeAsync(0);
    expect(useDashboard.getState().connection).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(250);

    const second = FakeSocket.instances[1];
    second?.serverOpen();
    second?.serverMessage(hello());
    second?.serverMessage({
      type: 'event.batch', events: [], workSessionId: null, throughHostSequence: 0,
    });
    expect(useDashboard.getState().connection).toBe('reconnecting');

    second?.serverMessage({ type: 'snapshot', snapshot: emptySnapshot() });
    expect(useDashboard.getState().connection).toBe('connected');
  });

  it('counts a stalled auth probe inside the retry deadline', async () => {
    // Grow the backoff to the 30 s cap through ordinary reconnects.
    vi.spyOn(Math, 'random').mockReturnValue(1);
    // A probe that stalls until its controller aborts after the five-second timeout.
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    })));
    window.localStorage.setItem('aidash.token', 'token-value');
    stop = startStream();

    for (let attempt = 0; attempt < 6; attempt += 1) {
      const socket = FakeSocket.instances[attempt];
      socket?.serverOpen();
      socket?.close(1000);
      await vi.advanceTimersByTimeAsync(reconnectDelay(attempt, () => 1));
    }
    expect(FakeSocket.instances).toHaveLength(7);

    const disconnectedAt = Date.now();
    FakeSocket.instances[6]?.serverOpen();
    FakeSocket.instances[6]?.close(1006);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(FakeSocket.instances).toHaveLength(7);

    // The probe aborts at 5 s, but the 30 s deadline was measured from the
    // disconnect, so the replacement connects at 30 s rather than 35 s.
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(24_999);
    expect(FakeSocket.instances).toHaveLength(7);
    await vi.advanceTimersByTimeAsync(Math.max(0, disconnectedAt + 30_000 - Date.now()));
    expect(FakeSocket.instances).toHaveLength(8);
  });
});
