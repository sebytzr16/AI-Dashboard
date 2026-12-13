/* The build prepends CACHE and SHELL from the emitted dashboard assets. */
const PREFIX = 'aidash-tablet-';
const OFFLINE = '/tablet-offline.html';
const STATIC = new Set(SHELL);

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // Cache each asset independently: one missing shell entry must not abort the install.
    await Promise.all(SHELL.map(async (path) => {
      try {
        await cache.add(new Request(path, { cache: 'reload', credentials: 'omit', redirect: 'error' }));
      } catch {
        // Soft-fail this asset; the rest of the shell still precaches.
      }
    }));
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((name) => name.startsWith(PREFIX) && name !== CACHE)
      .map((name) => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin ||
      url.pathname === '/api' || url.pathname.startsWith('/api/') ||
      request.headers.has('Authorization')) return;

  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      // The offline start page must never be replaced by the app shell.
      if (url.pathname === OFFLINE) {
        return await cache.match(OFFLINE) ?? fetch(request).catch(() => Response.error());
      }
      const shell = await cache.match('/index.html');
      if (shell) return shell;
      try {
        return await fetch(request);
      } catch {
        return await cache.match(OFFLINE) ?? Response.error();
      }
    })());
  } else if (!url.search && STATIC.has(url.pathname)) {
    event.respondWith(caches.open(CACHE)
      .then(async (cache) => await cache.match(url.pathname) ?? fetch(request)));
  }
});
