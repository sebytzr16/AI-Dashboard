import { readFileSync } from 'node:fs';
import { createContext, runInContext, runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const workerSource = readFileSync(new URL('../../public/sw.js', import.meta.url), 'utf8');
const coreSource = readFileSync(new URL('../../public/sw-core.js', import.meta.url), 'utf8');
const offlinePage = readFileSync(new URL('../../public/offline.html', import.meta.url), 'utf8');

const ORIGIN = 'http://192.168.1.42:4317';

interface FakeRequest {
  method: string;
  url: string;
  mode?: string;
  destination?: string;
  headers: Headers;
}

interface FakeCache {
  store: Map<string, Response>;
  match: ReturnType<typeof vi.fn>;
  put: ReturnType<typeof vi.fn>;
  add: ReturnType<typeof vi.fn>;
}

interface SwCore {
  SHELL_CACHE: string;
  SHELL_URL: string;
  OFFLINE_URL: string;
  NAVIGATION_TIMEOUT_MS: number;
  routeRequest(request: FakeRequest, workerOrigin: string): 'navigation' | 'asset' | null;
  isShellResponse(response: Response): boolean;
  withTimeout<T>(promise: Promise<T>, ms: number): Promise<T>;
  extractShellAssets(html: string): string[];
  navigationResponse(
    caches: unknown, request: FakeRequest, fetchImpl: typeof fetch, timeoutMs?: number,
  ): Promise<Response>;
  assetResponse(caches: unknown, request: FakeRequest, fetchImpl: typeof fetch): Promise<Response>;
  precacheShell(caches: unknown, fetchImpl: typeof fetch): Promise<void>;
}

const silentConsole = { warn: vi.fn(), error: vi.fn() };

function loadCore(): SwCore {
  const sandbox: Record<string, unknown> = { URL, Headers, Response, setTimeout, clearTimeout, console: silentConsole };
  runInNewContext(coreSource, sandbox);
  return sandbox.AidashSw as SwCore;
}

const core = loadCore();

function makeRequest(overrides: Partial<FakeRequest> = {}): FakeRequest {
  return {
    method: 'GET', url: `${ORIGIN}/overview`, mode: 'navigate', destination: 'document', headers: new Headers(),
    ...overrides,
  };
}

function keyOf(key: string | Request): string {
  return typeof key === 'string' ? key : key.url;
}

function fakeCache(initial: Record<string, Response> = {}): FakeCache {
  const store = new Map<string, Response>(Object.entries(initial));
  return {
    store,
    match: vi.fn(async (key: string | Request) => store.get(keyOf(key))),
    put: vi.fn(async (key: string | Request, response: Response) => { store.set(keyOf(key), response); }),
    add: vi.fn(async (key: string) => { if (!store.has(key)) store.set(key, new Response('asset', { status: 200 })); }),
  };
}

function fakeCaches(cache: FakeCache) {
  return {
    open: vi.fn(async () => cache),
    keys: vi.fn(async () => [] as string[]),
    delete: vi.fn(async () => true),
  };
}

/** A Response that looks like a same-origin network answer (type 'basic'). */
function shellResponse(body: string): Response {
  const response = new Response(body, { status: 200 });
  Object.defineProperty(response, 'type', { value: 'basic' });
  return response;
}

describe('service worker request routing', () => {
  it('routes only same-origin app shell requests', () => {
    expect(core.routeRequest(makeRequest(), ORIGIN)).toBe('navigation');
    expect(core.routeRequest(makeRequest({ destination: 'script', mode: 'no-cors' }), ORIGIN)).toBe('asset');
    expect(core.routeRequest(makeRequest({ destination: 'style', mode: 'no-cors' }), ORIGIN)).toBe('asset');
  });

  it('never routes API, cross-origin, credentialed or non-GET requests', () => {
    const cases: FakeRequest[] = [
      makeRequest({ url: `${ORIGIN}/api/v1/health` }),
      makeRequest({ url: 'http://192.168.1.9:4317/overview' }),
      makeRequest({ headers: new Headers({ authorization: 'Bearer secret' }) }),
      makeRequest({ method: 'POST' }),
      makeRequest({ mode: 'no-cors', destination: 'document' }),
    ];
    for (const request of cases) expect(core.routeRequest(request, ORIGIN)).toBeNull();
  });

  it('treats only a basic 200 response as a cacheable app shell', () => {
    expect(core.isShellResponse(shellResponse('ok'))).toBe(true);
    expect(core.isShellResponse(new Response('missing', { status: 404 }))).toBe(false);
    const opaque = { type: 'opaque', ok: false, status: 0 } as Response;
    expect(core.isShellResponse(opaque)).toBe(false);
  });

  it('precaches only built shell assets, never API paths', () => {
    const html = [
      '<script type="module" crossorigin src="/assets/index-abc.js"></script>',
      '<link rel="stylesheet" crossorigin href="/assets/index-def.css">',
      '<link rel="modulepreload" href="/assets/vendor.js">',
      '<script src="/api/v1/anything.js"></script>',
      '<script src="https://cdn.example/x.js"></script>',
      '<script src="/assets/index-abc.js"></script>',
    ].join('');
    expect(core.extractShellAssets(html)).toEqual([
      '/assets/index-abc.js', '/assets/index-def.css', '/assets/vendor.js',
    ]);
  });
});

describe('navigation and asset responses', () => {
  it('serves the cached shell when the navigation fetch fails', async () => {
    const cache = fakeCache({ [core.SHELL_URL]: shellResponse('<html>cached shell</html>') });
    const caches = fakeCaches(cache);
    const fetchImpl = (async () => { throw new TypeError('Failed to fetch'); }) as typeof fetch;
    const response = await core.navigationResponse(caches, makeRequest(), fetchImpl);
    expect(await response.text()).toBe('<html>cached shell</html>');
  });

  it('serves the cached shell when the navigation fetch hangs past the timeout', async () => {
    const cache = fakeCache({ [core.SHELL_URL]: shellResponse('<html>cached shell</html>') });
    const caches = fakeCaches(cache);
    const fetchImpl = (() => new Promise<Response>(() => undefined)) as unknown as typeof fetch;
    const response = await core.navigationResponse(caches, makeRequest(), fetchImpl, 5);
    expect(await response.text()).toBe('<html>cached shell</html>');
  });

  it('caches a successful navigation under the fixed shell key', async () => {
    const cache = fakeCache();
    const caches = fakeCaches(cache);
    const fetchImpl = (async () => shellResponse('<html>fresh</html>')) as typeof fetch;
    const response = await core.navigationResponse(caches, makeRequest(), fetchImpl);
    expect(await response.text()).toBe('<html>fresh</html>');
    expect(cache.put).toHaveBeenCalledWith(core.SHELL_URL, expect.anything());
  });

  it('does not cache a non-200 navigation', async () => {
    const cache = fakeCache();
    const caches = fakeCaches(cache);
    const response = await core.navigationResponse(caches, makeRequest(), (async () => new Response('bad', { status: 500 })) as typeof fetch);
    expect(response.status).toBe(500);
    expect(cache.put).not.toHaveBeenCalled();
  });

  it('falls back to the offline page when no shell was cached', async () => {
    const offline = shellResponse('<html>offline</html>');
    const cache = fakeCache({ [core.OFFLINE_URL]: offline });
    const caches = fakeCaches(cache);
    const response = await core.navigationResponse(caches, makeRequest(), (async () => { throw new Error('offline'); }) as typeof fetch);
    expect(await response.text()).toBe('<html>offline</html>');
  });

  it('returns a defined error response when neither shell nor offline page is cached', async () => {
    const caches = fakeCaches(fakeCache());
    const response = await core.navigationResponse(
      caches, makeRequest(), (async () => { throw new TypeError('Failed to fetch'); }) as typeof fetch,
    );
    expect(response).toBeInstanceOf(Response);
    expect(response.type).toBe('error');
    expect(response.status).toBe(0);
  });
});

describe('install precache', () => {
  it('caches the offline page strictly and tolerates a broken icon', async () => {
    const cache = fakeCache();
    const caches = fakeCaches(cache);
    cache.add.mockImplementation(async (url: string) => {
      if (url === core.OFFLINE_URL) return;
      if (url.includes('icon-192')) throw new Error('404');
    });
    const html = '<script src="/assets/app.js"></script><link rel="stylesheet" href="/assets/app.css">';
    await expect(core.precacheShell(caches, (async () => shellResponse(html)) as typeof fetch)).resolves.toBeUndefined();
    expect(cache.add).toHaveBeenCalledWith(core.OFFLINE_URL);
    expect(cache.add).toHaveBeenCalledWith('/assets/app.js');
    expect(cache.add).toHaveBeenCalledWith('/assets/app.css');
  });

  it('fails install when the offline page itself cannot be cached', async () => {
    const cache = fakeCache();
    cache.add.mockRejectedValue(new Error('offline page missing'));
    const caches = fakeCaches(cache);
    await expect(core.precacheShell(caches, (async () => shellResponse('')) as typeof fetch))
      .rejects.toThrow('offline page missing');
  });

  it('still installs the offline page when the app shell cannot be fetched', async () => {
    const cache = fakeCache();
    const caches = fakeCaches(cache);
    await expect(core.precacheShell(caches, (async () => new Response('', { status: 404 })) as typeof fetch))
      .resolves.toBeUndefined();
    expect(cache.add).toHaveBeenCalledWith(core.OFFLINE_URL);
  });
});

interface FetchEventLike {
  request: FakeRequest;
  respondWith(response: Promise<Response>): void;
}

interface LifecycleEventLike {
  waitUntil?: (promise: Promise<unknown>) => void;
}

interface WorkerHarness {
  dispatch(request: FakeRequest): Promise<Response> | null;
  dispatchEvent(type: string, event: LifecycleEventLike): Promise<void>;
  caches: ReturnType<typeof fakeCaches>;
  skipWaiting: ReturnType<typeof vi.fn>;
}

/** Runs the real sw.js in a VM with a stub service-worker global. */
function loadWorker(cache: FakeCache, fetchImpl: typeof fetch): WorkerHarness {
  const listeners = new Map<string, (event: FetchEventLike) => void>();
  const caches = fakeCaches(cache);
  const skipWaiting = vi.fn(async () => undefined);
  let context: ReturnType<typeof createContext>;
  const sandbox = {
    URL, Headers, Response, console: silentConsole, setTimeout, clearTimeout, caches, fetch: fetchImpl,
    importScripts: () => runInContext(coreSource, context),
    self: {
      location: { origin: ORIGIN },
      addEventListener: (type: string, listener: (event: FetchEventLike) => void) => listeners.set(type, listener),
      skipWaiting,
      clients: { claim: async () => undefined },
    },
  };
  context = createContext(sandbox);
  runInContext(workerSource, context);
  return {
    caches,
    skipWaiting,
    dispatch(request) {
      const listener = listeners.get('fetch');
      if (!listener) throw new Error('fetch listener was not registered');
      let responded: Promise<Response> | null = null;
      listener({ request, respondWith: (response) => { responded = response; } });
      return responded;
    },
    async dispatchEvent(type, event) {
      const listener = listeners.get(type);
      if (!listener) throw new Error(`${type} listener was not registered`);
      let waited: Promise<unknown> | undefined;
      listener({
        ...event,
        waitUntil: (promise: Promise<unknown>) => { waited = promise; },
      } as unknown as FetchEventLike);
      await waited;
    },
  };
}

describe('worker wiring', () => {
  it('resolves an offline navigation to the cached shell', async () => {
    const cache = fakeCache({ [core.SHELL_URL]: shellResponse('<html>shell</html>') });
    const harness = loadWorker(cache, (async () => { throw new TypeError('offline'); }) as typeof fetch);
    const responded = harness.dispatch(makeRequest());
    expect(responded).not.toBeNull();
    const response = await (responded as Promise<Response>);
    expect(await response.text()).toBe('<html>shell</html>');
  });

  it('leaves API, cross-origin, credentialed and non-GET requests to the browser', () => {
    const harness = loadWorker(fakeCache(), (async () => new Response('x')) as typeof fetch);
    const cases: FakeRequest[] = [
      makeRequest({ url: `${ORIGIN}/api/v1/health` }),
      makeRequest({ url: 'http://192.168.1.9:4317/overview' }),
      makeRequest({ headers: new Headers({ authorization: 'Bearer secret' }) }),
      makeRequest({ method: 'POST' }),
    ];
    for (const request of cases) expect(harness.dispatch(request)).toBeNull();
  });

  it('precaches the shell and skips waiting on install', async () => {
    const cache = fakeCache();
    const html = '<script src="/assets/app.js"></script>';
    const harness = loadWorker(cache, (async () => shellResponse(html)) as unknown as typeof fetch);
    await harness.dispatchEvent('install', {});
    expect(harness.skipWaiting).toHaveBeenCalledTimes(1);
    expect(cache.add).toHaveBeenCalledWith(core.OFFLINE_URL);
    expect(cache.add).toHaveBeenCalledWith('/assets/app.js');
    expect(cache.store.has(core.SHELL_URL)).toBe(true);
    expect(cache.store.has(core.OFFLINE_URL)).toBe(true);
  });

  it('deletes stale-era caches on activate and keeps the current shell cache', async () => {
    const harness = loadWorker(fakeCache(), (async () => new Response('x')) as typeof fetch);
    harness.caches.keys.mockResolvedValue([core.SHELL_CACHE, 'aidash-shell-v1', 'unrelated-cache']);
    await harness.dispatchEvent('activate', {});
    expect(harness.caches.delete).toHaveBeenCalledTimes(2);
    expect(harness.caches.delete).toHaveBeenCalledWith('aidash-shell-v1');
    expect(harness.caches.delete).toHaveBeenCalledWith('unrelated-cache');
    expect(harness.caches.delete).not.toHaveBeenCalledWith(core.SHELL_CACHE);
  });
});

describe('offline fallback page', () => {
  it('offers retry and a bounded find-host scan with no token access', () => {
    expect(offlinePage).toContain('Retry');
    expect(offlinePage).toContain('Find host on this network');
    expect(offlinePage).toContain('/api/v1/health');
    expect(offlinePage).toContain('X-AIDash-Service');
    expect(offlinePage).toContain('300');
    expect(offlinePage).toContain('32');
    expect(offlinePage).not.toContain('aidash.token');
  });
});
