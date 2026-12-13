import { afterEach, describe, expect, it, vi } from 'vitest';
import { PAIR_NETWORK_MESSAGE, submitPairing } from '../../src/screens/pair/logic';

const tabletLink = vi.hoisted(() => ({
  confirmUsbPairing: vi.fn(),
  hasPendingTabletHandoff: vi.fn(() => false),
  rememberTabletHost: vi.fn(),
}));

vi.mock('../../src/net/tabletLink', () => ({
  confirmUsbPairing: tabletLink.confirmUsbPairing,
  hasPendingTabletHandoff: tabletLink.hasPendingTabletHandoff,
  rememberTabletHost: tabletLink.rememberTabletHost,
}));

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

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('USB pairing credential promotion', () => {
  it('keeps the previous credential when the host confirmation is rejected', async () => {
    const storage = memoryStorage();
    storage.setItem('aidash.token', 'previous-token');
    storage.setItem('aidash.deviceId', 'previous-device');
    vi.stubGlobal('window', { localStorage: storage });
    tabletLink.confirmUsbPairing.mockRejectedValueOnce(new Error('not confirmed'));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      deviceId: 'new-device',
      deviceToken: 'new-token',
      confirmationRequired: true,
      discovery: { installId: 'install-id', discoveryKey: 'discovery-key' },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })));

    await expect(submitPairing({ secret: 'fragment-secret', confirmationCode: '654321', deviceName: 'Tablet' }))
      .rejects.toThrow(PAIR_NETWORK_MESSAGE);

    expect(tabletLink.confirmUsbPairing).toHaveBeenCalledWith(
      'new-device', 'new-token', { installId: 'install-id', discoveryKey: 'discovery-key' },
    );
    // The unconfirmed credential was only staged in memory, never promoted.
    expect(storage.getItem('aidash.token')).toBe('previous-token');
    expect(storage.getItem('aidash.deviceId')).toBe('previous-device');
  });
});
