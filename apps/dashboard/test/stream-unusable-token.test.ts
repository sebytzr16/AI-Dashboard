/**
 * @vitest-environment jsdom
 * @vitest-environment-options { "url": "http://192.168.1.42:4317/overview" }
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PAIR_UNAUTHORIZED_REASON } from '../src/app/router';
import { startStream } from '../src/net/stream';
import { useDashboard } from '../src/store';

const INVALID_TOKEN = 'bad\ntoken';

class NoSocket {
  constructor() {
    throw new Error('WebSocket must not be constructed for an unusable token');
  }
}

let stop: (() => void) | null = null;

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/overview');
  useDashboard.getState().reset();
  vi.stubGlobal('WebSocket', NoSocket);
});

afterEach(() => {
  stop?.();
  stop = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe('unusable stored device token', () => {
  it('routes a LAN client to pairing without probing or clearing the token', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    window.localStorage.setItem('aidash.token', INVALID_TOKEN);

    stop = startStream();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe('/pair');
    expect(new URLSearchParams(window.location.search).get('reason')).toBe(PAIR_UNAUTHORIZED_REASON);
    expect(window.localStorage.getItem('aidash.token')).toBe(INVALID_TOKEN);
  });
});
