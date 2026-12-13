import { afterEach, describe, expect, it, vi } from 'vitest';
import { CREDENTIAL_STORAGE_KEY, readDeviceId, readDeviceToken } from '../../src/net/api';
import { PAIR_NETWORK_MESSAGE, submitPairing } from '../../src/screens/pair/logic';

const DEVICE_ID = 'dev_usb_1';
const DEVICE_TOKEN = 't'.repeat(43);
const DISCOVERY = { installId: 'i'.repeat(43), discoveryKey: 'k'.repeat(122) };
const PENDING_KEY = 'aidash.tabletHandoff';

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

function stubBrowser(storage: Storage): void {
  vi.stubGlobal('window', {
    localStorage: storage,
    location: { origin: 'https://192.168.1.50:4317', replace: vi.fn() },
  });
}

/** Routes the pairing exchange and the host confirmation; the helper's fetch is real. */
function stubFetch(confirm: () => Response): void {
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    if (input === '/api/v1/pair/complete') {
      return new Response(JSON.stringify({
        deviceId: DEVICE_ID,
        deviceToken: DEVICE_TOKEN,
        confirmationRequired: true,
        discovery: DISCOVERY,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (input === '/api/v1/pair/handoff/confirm') return confirm();
    throw new Error(`unexpected request ${input}`);
  }));
}

const submit = (): Promise<unknown> =>
  submitPairing({ secret: 'fragment-secret', confirmationCode: '654321', deviceName: 'Tablet' });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('USB pairing credential promotion', () => {
  it('promotes the staged credential once the host confirms it', async () => {
    const storage = memoryStorage();
    stubBrowser(storage);
    stubFetch(() => new Response(null, { status: 204 }));

    await submit();

    expect(readDeviceToken()).toBe(DEVICE_TOKEN);
    expect(readDeviceId()).toBe(DEVICE_ID);
    expect(storage.getItem(PENDING_KEY)).toBeNull();
  });

  it('keeps the previous credential when the host rejects the confirmation', async () => {
    const storage = memoryStorage();
    storage.setItem(CREDENTIAL_STORAGE_KEY, JSON.stringify({ deviceId: 'previous-device', token: 'previous-token', issuedAt: 1 }));
    stubBrowser(storage);
    stubFetch(() => new Response(null, { status: 401 }));

    await expect(submit()).rejects.toThrow(PAIR_NETWORK_MESSAGE);

    expect(readDeviceToken()).toBe('previous-token');
    expect(readDeviceId()).toBe('previous-device');
  });

  it('does not fail after the helper has already promoted the credential', async () => {
    const storage = memoryStorage();
    const write = storage.setItem.bind(storage);
    // A second credential write (the redundant one the pairing code used to make) fails.
    storage.setItem = (key: string, value: string) => {
      if (key === CREDENTIAL_STORAGE_KEY && storage.getItem(key) !== null) throw new Error('quota exceeded');
      write(key, value);
    };
    stubBrowser(storage);
    stubFetch(() => new Response(null, { status: 204 }));

    await expect(submit()).resolves.toMatchObject({ deviceId: DEVICE_ID });
    expect(readDeviceToken()).toBe(DEVICE_TOKEN);
  });

  it('reports a failure when the confirmed credential cannot be stored', async () => {
    const storage = memoryStorage();
    const write = storage.setItem.bind(storage);
    storage.setItem = (key: string, value: string) => {
      if (key === CREDENTIAL_STORAGE_KEY) throw new Error('quota exceeded');
      write(key, value);
    };
    stubBrowser(storage);
    stubFetch(() => new Response(null, { status: 204 }));

    await expect(submit()).rejects.toThrow(PAIR_NETWORK_MESSAGE);
    expect(readDeviceToken()).toBeNull();
  });
});
