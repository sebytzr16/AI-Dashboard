import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HEALTH_PATH, PROBE_CONCURRENCY, PROBE_TIMEOUT_MS, findHost, probeAddresses,
} from '../../src/net/hostProbe';

const LAST_ORIGIN = 'http://192.168.1.42:4317';
const SERVICE_HEADER = 'x-aidash-service';

function healthUrl(origin: string): string {
  return `${origin}${HEALTH_PATH}`;
}

function answer(ok: boolean, service: string | null = ok ? 'aidash' : null, type: ResponseType = 'cors'): Response {
  const headers = new Headers();
  if (service !== null) headers.set(SERVICE_HEADER, service);
  return { ok, type, status: ok ? 200 : 404, headers } as Response;
}

interface PendingProbe {
  url: string;
  settle(response: Response | null): void;
}

/** Mock fetch that keeps every probe pending until the test settles it. */
function controlledFetch() {
  const pending: PendingProbe[] = [];
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  let failNew = false;
  const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    calls.push({ url, init });
    if (failNew) return Promise.reject(new TypeError('Failed to fetch'));
    return new Promise<Response>((resolve, reject) => {
      const abort = () => reject(new DOMException('Aborted', 'AbortError'));
      init?.signal?.addEventListener('abort', abort, { once: true });
      pending.push({
        url,
        settle: (response) => {
          init?.signal?.removeEventListener('abort', abort);
          if (response === null) reject(new TypeError('Failed to fetch'));
          else resolve(response);
        },
      });
    });
  });
  function take(url: string): PendingProbe {
    const index = pending.findIndex((probe) => probe.url === url);
    if (index < 0) throw new Error(`No pending probe for ${url}`);
    return pending.splice(index, 1)[0]!;
  }
  /** Fail everything in flight and everything the workers launch next. */
  function failAll(): void {
    failNew = true;
    for (const probe of pending.splice(0)) probe.settle(null);
  }
  return { fetchImpl, calls, pending, take, failAll };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('host probe candidates', () => {
  it('tries the last known address first, then its whole /24 on the known port', () => {
    const addresses = probeAddresses(LAST_ORIGIN);
    expect(addresses[0]).toBe(LAST_ORIGIN);
    expect(addresses).toHaveLength(1 + 253);
    expect(addresses.slice(1, 4)).toEqual([
      'http://192.168.1.1:4317',
      'http://192.168.1.2:4317',
      'http://192.168.1.3:4317',
    ]);
    expect(addresses.filter((address) => address === LAST_ORIGIN)).toHaveLength(1);
  });

  it('keeps an explicit non-default port and skips the scanning myself address', () => {
    const addresses = probeAddresses('http://10.0.0.7:8443');
    expect(addresses[0]).toBe('http://10.0.0.7:8443');
    expect(addresses).toContain('http://10.0.0.6:8443');
    expect(addresses).toContain('http://10.0.0.8:8443');
    expect(addresses.filter((address) => address === 'http://10.0.0.7:8443')).toHaveLength(1);
    expect(new Set(addresses).size).toBe(addresses.length);
  });

  it('does not scan a /24 behind a loopback or hostname origin', () => {
    expect(probeAddresses('http://127.0.0.1:4317')).toEqual(['http://127.0.0.1:4317']);
    expect(probeAddresses('http://aidash.local:4317')).toEqual(['http://aidash.local:4317']);
    expect(probeAddresses('not an origin')).toEqual([]);
  });

  it('scans the effective default port when the origin omits one', () => {
    expect(probeAddresses('http://192.168.1.42')).toContain('http://192.168.1.41:80');
    expect(probeAddresses('https://192.168.1.42')).toContain('https://192.168.1.41:443');
  });
});

describe('findHost', () => {
  it('probes the last address alone before scanning the subnet', async () => {
    const mock = controlledFetch();
    const search = findHost(LAST_ORIGIN, { fetchImpl: mock.fetchImpl as typeof fetch });
    await vi.waitFor(() => expect(mock.calls).toHaveLength(1));
    expect(mock.calls[0]?.url).toBe(healthUrl(LAST_ORIGIN));
    expect(mock.calls[0]?.init).toMatchObject({
      method: 'GET', cache: 'no-store', credentials: 'omit', mode: 'cors', redirect: 'error',
    });

    mock.take(healthUrl(LAST_ORIGIN)).settle(answer(false));
    await vi.waitFor(() => expect(mock.calls.length).toBeGreaterThan(1));
    expect(mock.calls.slice(1).map((call) => call.url)).toEqual(
      probeAddresses(LAST_ORIGIN).slice(1, 1 + PROBE_CONCURRENCY).map(healthUrl),
    );
    mock.failAll();
    await expect(search).resolves.toBeNull();
  });

  it(`never runs more than ${PROBE_CONCURRENCY} probes at once`, async () => {
    const mock = controlledFetch();
    const search = findHost(LAST_ORIGIN, { fetchImpl: mock.fetchImpl as typeof fetch });
    await vi.waitFor(() => expect(mock.pending).toHaveLength(1));

    mock.take(healthUrl(LAST_ORIGIN)).settle(answer(false));
    await vi.waitFor(() => expect(mock.pending).toHaveLength(PROBE_CONCURRENCY));

    expect(mock.pending.length).toBeLessThanOrEqual(PROBE_CONCURRENCY);
    mock.failAll();
    await expect(search).resolves.toBeNull();
  });

  it('stops on the first match and does not start another batch', async () => {
    const mock = controlledFetch();
    const search = findHost(LAST_ORIGIN, { fetchImpl: mock.fetchImpl as typeof fetch });
    await vi.waitFor(() => expect(mock.pending).toHaveLength(1));
    mock.take(healthUrl(LAST_ORIGIN)).settle(null);

    await vi.waitFor(() => expect(mock.pending).toHaveLength(PROBE_CONCURRENCY));
    const matchUrl = healthUrl('http://192.168.1.9:4317');
    mock.take(matchUrl).settle(answer(true));

    await expect(search).resolves.toBe('http://192.168.1.9:4317');
    expect(mock.calls).toHaveLength(1 + PROBE_CONCURRENCY);
  });

  it('requires the service marker, so a listener on the port is not the host', async () => {
    const mock = controlledFetch();
    const search = findHost(LAST_ORIGIN, { fetchImpl: mock.fetchImpl as typeof fetch });
    await vi.waitFor(() => expect(mock.pending).toHaveLength(1));
    mock.take(healthUrl(LAST_ORIGIN)).settle(answer(true, 'something-else'));
    await vi.waitFor(() => expect(mock.pending).toHaveLength(PROBE_CONCURRENCY));
    mock.failAll();
    await expect(search).resolves.toBeNull();
  });

  it('does not accept a CORS-opaque answer as the host', async () => {
    const mock = controlledFetch();
    const search = findHost(LAST_ORIGIN, { fetchImpl: mock.fetchImpl as typeof fetch });
    await vi.waitFor(() => expect(mock.pending).toHaveLength(1));
    mock.take(healthUrl(LAST_ORIGIN)).settle({ ok: false, type: 'opaque', status: 0, headers: new Headers() } as Response);
    await vi.waitFor(() => expect(mock.pending).toHaveLength(PROBE_CONCURRENCY));
    mock.failAll();
    await expect(search).resolves.toBeNull();
  });

  it('does not follow redirects, so a probe cannot leave the LAN', async () => {
    // With redirect: 'error', fetch rejects a redirected response; the probe must
    // report no host instead of following the candidate off the private network.
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      throw new TypeError('Failed to fetch');
    });
    await expect(findHost('http://127.0.0.1:4317', { fetchImpl: fetchImpl as typeof fetch }))
      .resolves.toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({ redirect: 'error' });
  });

  it(`aborts each probe after ${PROBE_TIMEOUT_MS} ms`, async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>(
      (_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      },
    ));
    const search = findHost('http://127.0.0.1:4317', { fetchImpl: fetchImpl as typeof fetch });
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS + 1);
    await expect(search).resolves.toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });
});
