import { afterEach, describe, expect, it, vi } from 'vitest';
import { beginPairing } from '../../src/screens/settings/api';
import { renderPairingQr } from '../../src/screens/settings/logic';

const PAIRING_URL = 'http://192.168.1.42:4317/pair#code=7q4k2m';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('pairing QR', () => {
  it('renders the QR from the URL returned by POST /api/v1/pair/begin', async () => {
    const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(
      JSON.stringify({ code: '7Q4K2M', pairingUrl: PAIRING_URL, expiresAt }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ));
    vi.stubGlobal('fetch', fetchMock);

    const invite = await beginPairing();
    expect(invite.pairingUrl).toBe(PAIRING_URL);
    expect(invite.code).toBe('7Q4K2M');

    const svg = await renderPairingQr(invite.pairingUrl);
    expect(svg).toContain('<svg');
    expect(svg).toContain('</svg>');
    // The payload must actually be encoded: same URL repeats, a different URL differs.
    expect(await renderPairingQr(invite.pairingUrl)).toBe(svg);
    expect(await renderPairingQr(`${PAIRING_URL}&other=1`)).not.toBe(svg);
    expect(svg.length).toBeGreaterThan(100);

    const call = fetchMock.mock.calls[0];
    expect(call?.[0]).toBe('/api/v1/pair/begin');
    expect(call?.[1]?.method).toBe('POST');
  });

  it('surfaces the host error when pairing cannot start', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, _init?: RequestInit) => new Response(
      JSON.stringify({ code: 'loopback_only', message: 'Pairing may only be started from the host' }),
      { status: 403, headers: { 'Content-Type': 'application/json' } },
    )));
    await expect(beginPairing()).rejects.toMatchObject({
      status: 403,
      code: 'loopback_only',
      message: 'Pairing may only be started from the host',
    });
  });
});
