// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEVICE_ID_STORAGE_KEY, TOKEN_ISSUED_AT_STORAGE_KEY, TOKEN_STORAGE_KEY,
  isTokenRotationDue, readDeviceId, readDeviceToken, readTokenIssuedAt, rotateOwnTokenIfDue,
  saveDeviceCredential,
} from '../../src/net/api';

const DAY = 24 * 60 * 60 * 1000;

function respondWith(status: number, body: unknown): ReturnType<typeof vi.fn> {
  const mock = vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response));
  globalThis.fetch = mock as unknown as typeof fetch;
  return mock;
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('automatic own-token rotation', () => {
  it('rotates a credential that reached 30 days and stores the one-time replacement', async () => {
    const oldIssuedAt = Date.now() - 31 * DAY;
    saveDeviceCredential('dev_tablet', 'old-token', oldIssuedAt);
    const fetchMock = respondWith(200, { deviceId: 'dev_tablet', deviceToken: 'new-token' });

    await expect(rotateOwnTokenIfDue()).resolves.toBe('rotated');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/v1/pair/devices/dev_tablet/rotate');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer old-token');
    expect(readDeviceToken()).toBe('new-token');
    expect(readDeviceId()).toBe('dev_tablet');
    expect(readTokenIssuedAt()).toBeGreaterThan(oldIssuedAt);
  });

  it('leaves a fresh credential alone', async () => {
    saveDeviceCredential('dev_tablet', 'fresh-token');
    const fetchMock = respondWith(200, { deviceId: 'dev_tablet', deviceToken: 'unused' });

    await expect(rotateOwnTokenIfDue()).resolves.toBe('not-due');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(readDeviceToken()).toBe('fresh-token');
  });

  it('keeps the current credential when the host rejects the rotation', async () => {
    const oldIssuedAt = Date.now() - 31 * DAY;
    saveDeviceCredential('dev_tablet', 'old-token', oldIssuedAt);
    respondWith(401, { code: 'unauthorized', message: 'Authentication required' });

    await expect(rotateOwnTokenIfDue()).resolves.toBe('failed');
    expect(readDeviceToken()).toBe('old-token');
    expect(readTokenIssuedAt()).toBe(oldIssuedAt);
  });

  it('reports unpaired when this device has no tracked id', async () => {
    window.localStorage.setItem(TOKEN_STORAGE_KEY, 'legacy-token');
    const fetchMock = respondWith(200, {});
    await expect(rotateOwnTokenIfDue()).resolves.toBe('unpaired');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('treats a missing issue time as not due', () => {
    window.localStorage.setItem(TOKEN_STORAGE_KEY, 'legacy-token');
    window.localStorage.setItem(DEVICE_ID_STORAGE_KEY, 'dev_legacy');
    window.localStorage.removeItem(TOKEN_ISSUED_AT_STORAGE_KEY);
    expect(isTokenRotationDue(readTokenIssuedAt())).toBe(false);
  });
});
