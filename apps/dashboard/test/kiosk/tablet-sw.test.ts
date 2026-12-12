import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

const workerSource = readFileSync(new URL('../../src/tablet-sw.js', import.meta.url), 'utf8');
const ORIGIN = 'https://192.168.1.10:4317';
const SHELL = ['/index.html', '/tablet-offline.html', '/assets/app.js'];
const SHELL_BODY = '<title>dashboard shell</title>';
const OFFLINE_BODY = '<h1>AI Dashboard is offline</h1>';

interface NavigateEvent {
  request: { method: string; url: string; mode: string; headers: Headers };
  respondWith(response: Promise<Response>): void;
}

function loadWorker(network: () => Promise<Response>) {
  let fetchListener: ((event: NavigateEvent) => void) | undefined;
  const cache = {
    match: async (key: string) => new Response(key === '/tablet-offline.html' ? OFFLINE_BODY : SHELL_BODY),
    addAll: async () => undefined,
  };
  const scope = {
    addEventListener(type: string, listener: (event: NavigateEvent) => void) {
      if (type === 'fetch') fetchListener = listener;
    },
    clients: { claim: async () => undefined },
    location: { origin: ORIGIN },
  };
  const cachesStub = { open: async () => cache, keys: async () => [] };
  const fetchStub = vi.fn(network);
  const factory = new Function('CACHE', 'SHELL', 'self', 'caches', 'fetch', workerSource);
  factory('aidash-tablet-test', SHELL, scope, cachesStub, fetchStub);
  if (!fetchListener) throw new Error('The worker did not register a fetch listener');
  return fetchListener;
}

function navigate(listener: (event: NavigateEvent) => void, path: string): Promise<Response> {
  return new Promise((resolve) => {
    listener({
      request: { method: 'GET', url: `${ORIGIN}${path}`, mode: 'navigate', headers: new Headers() },
      respondWith: (response) => { void resolve(response); },
    });
  });
}

describe('tablet service worker navigation', () => {
  it('serves the cached offline start page instead of the app shell when offline', async () => {
    const listener = loadWorker(async () => { throw new TypeError('network down'); });
    const response = await navigate(listener, '/tablet-offline.html');
    expect(await response.text()).toBe(OFFLINE_BODY);
  });

  it('falls back to the cached app shell for dashboard routes while offline', async () => {
    const listener = loadWorker(async () => { throw new TypeError('network down'); });
    const response = await navigate(listener, '/overview');
    expect(await response.text()).toBe(SHELL_BODY);
  });
});
