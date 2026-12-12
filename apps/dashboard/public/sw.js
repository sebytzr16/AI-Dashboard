/*
 * AI Dashboard offline app shell worker.
 *
 * Routing, cache policy and the navigation timeout live in sw-core.js, which is
 * exercised directly by the kiosk tests. This file only wires events to it.
 */
importScripts('/sw-core.js');
const core = self.AidashSw;

self.addEventListener('install', (event) => {
  event.waitUntil(core.precacheShell(caches, fetch).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((name) => name !== core.SHELL_CACHE).map((name) => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const route = core.routeRequest(event.request, self.location.origin);
  if (route === 'navigation') {
    event.respondWith(core.navigationResponse(caches, event.request, fetch));
    return;
  }
  if (route === 'asset') {
    event.respondWith(core.assetResponse(caches, event.request, fetch));
  }
});
