import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { PairForm } from '../../src/screens/pair';
import {
  CONFIRMATION_CODE_MESSAGE,
  DEVICE_NAME_MESSAGE,
  PAIR_GENERIC_MESSAGE,
  PAIR_INVALID_MESSAGE,
  PAIR_NETWORK_MESSAGE,
  PAIR_RATE_LIMITED_MESSAGE,
  PAIR_RESTART_MESSAGE,
  TOKEN_STORAGE_FAILED_AFTER_REDEEM_MESSAGE,
  TOKEN_STORAGE_FAILED_MESSAGE,
  canWriteDeviceTokenStorage,
  isInvitationRejection,
  isPairingRestartError,
  submitPairing,
  takePairingSecret,
  validatePairingForm,
  watchPairingLinks,
} from '../../src/screens/pair/logic';
import { isPairingPath, shouldStartStream } from '../../src/app/router';
import { shouldOpenLiveStream, shouldOpenStreamForCurrentPage } from '../../src/net/stream';

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    clear: () => { data.clear(); },
    getItem: (key: string) => data.get(key) ?? null,
    key: (index: number) => Array.from(data.keys())[index] ?? null,
    removeItem: (key: string) => { data.delete(key); },
    setItem: (key: string, value: string) => { data.set(key, value); },
  };
}

function stubBrowser(): Storage {
  const storage = memoryStorage();
  vi.stubGlobal('window', { localStorage: storage });
  return storage;
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const noop = (): void => undefined;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('pairing fragment secret', () => {
  it('reads the secret from the hash and immediately clears it from the address bar', () => {
    const replaceState = vi.fn();
    const secret = takePairingSecret('#s3cr3t-from-qr', { replaceState });
    expect(secret).toBe('s3cr3t-from-qr');
    expect(replaceState).toHaveBeenCalledTimes(1);
    expect(replaceState).toHaveBeenCalledWith(null, '', '/pair');
  });

  it('returns null without touching history when the page has no fragment', () => {
    const replaceState = vi.fn();
    expect(takePairingSecret('', { replaceState })).toBeNull();
    expect(takePairingSecret('#', { replaceState })).toBeNull();
    expect(replaceState).not.toHaveBeenCalled();
  });

  it('strips each fresh QR immediately and stops reading hashes after unmount', () => {
    const browser = new EventTarget();
    const location = { hash: '#first-qr' };
    const replaceState = vi.fn(() => { location.hash = ''; });
    const onInvitation = vi.fn(() => expect(location.hash).toBe(''));
    const stop = watchPairingLinks(Object.assign(browser, {
      location, history: { replaceState },
    }) as unknown as Window, onInvitation);

    location.hash = '#fresh-qr';
    browser.dispatchEvent(new Event('hashchange'));
    browser.dispatchEvent(new Event('hashchange'));
    expect(onInvitation.mock.calls).toEqual([['first-qr'], ['fresh-qr']]);
    expect(replaceState).toHaveBeenLastCalledWith(null, '', '/pair');

    stop();
    location.hash = '#after-unmount';
    browser.dispatchEvent(new Event('hashchange'));
    expect(onInvitation).toHaveBeenCalledTimes(2);
  });
});

describe('pairing form validation', () => {
  it('accepts a 1-64 character name and exactly six digits', () => {
    expect(validatePairingForm({ deviceName: 'Tablet', confirmationCode: '123456' })).toBeNull();
    expect(validatePairingForm({ deviceName: 'x'.repeat(64), confirmationCode: '000000' })).toBeNull();
  });

  it('rejects an empty or overlong device name', () => {
    expect(validatePairingForm({ deviceName: '   ', confirmationCode: '123456' })).toBe(DEVICE_NAME_MESSAGE);
    expect(validatePairingForm({ deviceName: 'x'.repeat(65), confirmationCode: '123456' })).toBe(DEVICE_NAME_MESSAGE);
  });

  it('rejects anything that is not six digits', () => {
    expect(validatePairingForm({ deviceName: 'Tablet', confirmationCode: '12345' })).toBe(CONFIRMATION_CODE_MESSAGE);
    expect(validatePairingForm({ deviceName: 'Tablet', confirmationCode: '12345a' })).toBe(CONFIRMATION_CODE_MESSAGE);
  });
});

describe('pairing submission', () => {
  it('sends the fragment secret as code and the six digits as confirmationCode', async () => {
    stubBrowser();
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(
      { deviceId: 'dev-1', deviceToken: 'token-value' },
      200,
    ));
    vi.stubGlobal('fetch', fetchMock);

    const result = await submitPairing({ secret: 'fragment-secret', confirmationCode: '654321', deviceName: ' Kitchen tablet ' });

    expect(result.deviceToken).toBe('token-value');
    const call = fetchMock.mock.calls[0];
    expect(call?.[0]).toBe('/api/v1/pair/complete');
    expect(call?.[1]?.method).toBe('POST');
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({
      code: 'fragment-secret',
      confirmationCode: '654321',
      deviceName: 'Kitchen tablet',
    });
    expect(String(call?.[0])).not.toContain('fragment-secret');
  });

  it('stores the device token only under aidash.token with rotation metadata', async () => {
    const storage = stubBrowser();
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(
      { deviceId: 'dev-1', deviceToken: 'token-value' },
      200,
    )));

    await submitPairing({ secret: 'fragment-secret', confirmationCode: '654321', deviceName: 'Tablet' });

    // The credential itself appears under exactly one key; the id and issue time let
    // the tablet rotate that credential later without recovering the token from disk.
    const values = Array.from({ length: storage.length }, (_, index) => {
      const key = storage.key(index);
      return key === null ? null : storage.getItem(key);
    });
    expect(values.filter((value) => value === 'token-value')).toHaveLength(1);
    expect(storage.getItem('aidash.token')).toBe('token-value');
    expect(storage.getItem('aidash.deviceId')).toBe('dev-1');
    expect(Number(storage.getItem('aidash.tokenIssuedAt'))).not.toBeNaN();
  });

  it('keeps the redeemed token when the invitation is replaced after the request was sent', async () => {
    const storage = stubBrowser();
    const replaced = new AbortController();
    const onRequestSent = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => {
      // A second QR arrives while the host request is in flight.
      replaced.abort();
      return jsonResponse({ deviceId: 'dev-1', deviceToken: 'previous-token' }, 200);
    }));
    const result = await submitPairing({
      secret: 'fragment-secret', confirmationCode: '654321', deviceName: 'Tablet',
    }, 0, replaced.signal, onRequestSent);
    expect(onRequestSent).toHaveBeenCalledTimes(1);
    expect(result.deviceToken).toBe('previous-token');
    expect(storage.getItem('aidash.token')).toBe('previous-token');
  });

  it('does not redeem the invitation when the form was cancelled before sending', async () => {
    stubBrowser();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(submitPairing({
      secret: 'fragment-secret', confirmationCode: '654321', deviceName: 'Tablet',
    }, 0, cancelled.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('pairing error messages', () => {
  async function submitAndExpect(status: number, code: string, message: string): Promise<void> {
    stubBrowser();
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ code, message: 'host detail' }, status)));
    await expect(submitPairing({ secret: 'fragment-secret', confirmationCode: '654321', deviceName: 'Tablet' }))
      .rejects.toThrow(message);
  }

  it('maps 400 to an invalid code or link', async () => {
    await submitAndExpect(400, 'invalid_invitation', PAIR_INVALID_MESSAGE);
  });

  it('maps 429 to rate limiting', async () => {
    await submitAndExpect(429, 'rate_limited', PAIR_RATE_LIMITED_MESSAGE);
  });

  it('maps other host failures to a generic retry message', async () => {
    await submitAndExpect(409, 'device_limit', PAIR_GENERIC_MESSAGE);
    await submitAndExpect(500, 'pairing_failed', PAIR_GENERIC_MESSAGE);
  });

  it('maps network failures to the same-Wi-Fi message', async () => {
    stubBrowser();
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    await expect(submitPairing({ secret: 'fragment-secret', confirmationCode: '654321', deviceName: 'Tablet' }))
      .rejects.toThrow(PAIR_NETWORK_MESSAGE);
  });
});

describe('pairing route', () => {
  it('renders outside the shell and never opens the stream', () => {
    expect(isPairingPath('/pair')).toBe(true);
    expect(isPairingPath('/overview')).toBe(false);
    expect(shouldStartStream('/pair')).toBe(false);
    expect(shouldStartStream('/overview')).toBe(true);
  });

  it('renders the code fields and the host instruction', () => {
    const html = renderToStaticMarkup(<PairForm secret="fragment-secret" onPaired={noop} />);
    expect(html).toContain('Pair this tablet with AI Dashboard');
    expect(html).toContain('Enter the 6-digit code shown on the host PC');
    expect(html).toContain('value="Tablet"');
    expect(html).toContain('inputMode="numeric"');
    expect(html).toContain('autoComplete="one-time-code"');
    expect(html).toContain('pattern="\\d{6}"');
    expect(html).toContain('Pair');
    expect(html).not.toContain('fragment-secret');
  });

  it('disables a replacement form while another pairing request is in flight', () => {
    const normal = renderToStaticMarkup(<PairForm secret="fragment-secret" onPaired={noop} />);
    expect(normal).not.toMatch(/<button[^>]*type="submit"[^>]*disabled/);

    const blocked = renderToStaticMarkup(<PairForm secret="fragment-secret" blocked onPaired={noop} />);
    expect(blocked).toMatch(/<button[^>]*type="submit"[^>]*disabled/);
  });
});

describe('pairing storage preflight', () => {
  it('detects a writable storage layer with a write and remove probe', () => {
    const storage = stubBrowser();
    expect(canWriteDeviceTokenStorage()).toBe(true);
    expect(storage.length).toBe(0);
  });

  it('refuses to redeem the invitation when storage rejects writes', async () => {
    const storage = memoryStorage();
    storage.setItem = () => {
      throw new Error('storage disabled');
    };
    vi.stubGlobal('window', { localStorage: storage });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(submitPairing({ secret: 'fragment-secret', confirmationCode: '654321', deviceName: 'Tablet' }))
      .rejects.toThrow(TOKEN_STORAGE_FAILED_MESSAGE);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('pairing terminal failures', () => {
  async function failure(status: number, code: string, priorRejections: number): Promise<unknown> {
    stubBrowser();
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ code, message: 'host detail' }, status)));
    try {
      await submitPairing({ secret: 'fragment-secret', confirmationCode: '654321', deviceName: 'Tablet' }, priorRejections);
    } catch (error) {
      return error;
    }
    throw new Error('expected pairing to fail');
  }

  it('allows two generic invitation rejections and requires a fresh QR after the third', async () => {
    for (const priorRejections of [0, 1]) {
      const error = await failure(400, 'invalid_invitation', priorRejections);
      expect(isInvitationRejection(error)).toBe(true);
      expect(isPairingRestartError(error)).toBe(false);
    }
    const third = await failure(400, 'invalid_invitation', 2);
    expect(isPairingRestartError(third)).toBe(true);
    expect(third).toMatchObject({ message: PAIR_INVALID_MESSAGE });
  });

  it('keeps cooldown and device capacity failures separate from invitation rejections', async () => {
    const rateLimit = await failure(429, 'rate_limited', 2);
    expect(rateLimit).toMatchObject({ status: 429, message: PAIR_RATE_LIMITED_MESSAGE });
    expect(isInvitationRejection(rateLimit)).toBe(false);
    const deviceLimit = await failure(409, 'device_limit', 2);
    expect(isPairingRestartError(deviceLimit)).toBe(false);
    expect(isInvitationRejection(deviceLimit)).toBe(false);
  });

  it('marks a token write failure after redemption as requiring a fresh pairing', async () => {
    const storage = memoryStorage();
    const write = storage.setItem.bind(storage);
    storage.setItem = (key: string, value: string) => {
      if (key === 'aidash.token') throw new Error('quota exceeded');
      write(key, value);
    };
    vi.stubGlobal('window', { localStorage: storage });
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(
      { deviceId: 'dev-1', deviceToken: 'token-value' }, 200,
    )));

    const error = await (async (): Promise<unknown> => {
      try {
        await submitPairing({ secret: 'fragment-secret', confirmationCode: '654321', deviceName: 'Tablet' });
      } catch (caught) {
        return caught;
      }
      throw new Error('expected pairing to fail');
    })();
    expect(isPairingRestartError(error)).toBe(true);
    expect((error as Error).message).toBe(TOKEN_STORAGE_FAILED_AFTER_REDEEM_MESSAGE);
    expect((error as Error).message).toContain(PAIR_RESTART_MESSAGE);
    expect((error as Error).message).toContain('revoke the unused device entry in Settings');
  });
});

describe('live stream gating', () => {
  it('never streams on the pairing page, even with a stored token', () => {
    expect(shouldOpenLiveStream('/pair', '127.0.0.1', null)).toBe(false);
    expect(shouldOpenLiveStream('/pair', '127.0.0.1', 'token-value')).toBe(false);
  });

  it('allows tokenless streaming only for loopback origins', () => {
    expect(shouldOpenLiveStream('/overview', '127.0.0.1', null)).toBe(true);
    expect(shouldOpenLiveStream('/overview', '::1', null)).toBe(true);
    expect(shouldOpenLiveStream('/overview', '[::1]', null)).toBe(true);
    expect(shouldOpenLiveStream('/overview', 'localhost', null)).toBe(true);
    expect(shouldOpenLiveStream('/overview', '192.168.1.50', null)).toBe(false);
  });

  it('allows a paired LAN tablet to stream', () => {
    expect(shouldOpenLiveStream('/overview', '192.168.1.50', 'token-value')).toBe(true);
  });

  it('reads the stored token from the page storage for the boot gate', () => {
    const storage = stubBrowser();
    vi.stubGlobal('window', { localStorage: storage, location: { hostname: '192.168.1.50' } });
    expect(shouldOpenStreamForCurrentPage('/overview')).toBe(false);
    storage.setItem('aidash.token', 'token-value');
    expect(shouldOpenStreamForCurrentPage('/overview')).toBe(true);
  });
});
