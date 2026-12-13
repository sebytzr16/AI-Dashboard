/*
 * Pure helpers for the AI Dashboard offline app shell worker.
 *
 * sw.js loads this file with importScripts and the kiosk tests execute it in a
 * VM, so the routing and no-cache guarantees are asserted without a browser.
 *
 * Only same-origin app shell responses are cached. API traffic (including the
 * WebSocket path), credentialed requests and cross-origin responses never enter
 * the cache, so no live data, conversation content or device token is stored.
 */
(function (global) {
  'use strict';

  var SHELL_CACHE = 'aidash-shell-v2';
  var SHELL_URL = '/overview';
  var OFFLINE_URL = '/offline.html';
  var NAVIGATION_TIMEOUT_MS = 1500;
  var SHELL_ASSET_DESTINATIONS = ['script', 'style', 'font', 'image'];
  // Best effort: a missing icon must never stop the worker from activating.
  var OPTIONAL_PRECACHE = [
    '/manifest.webmanifest', '/icons/icon.svg', '/icons/icon-192.png', '/icons/icon-512.png',
  ];

  /** Decide how a request is handled: 'navigation', 'asset', or null (browser default). */
  function routeRequest(request, workerOrigin) {
    if (request.method !== 'GET') return null;
    var url;
    try {
      url = new URL(request.url);
    } catch (_error) {
      return null;
    }
    if (url.origin !== workerOrigin) return null;
    // Live data and credentials never belong in the offline cache.
    if (url.pathname.indexOf('/api/') === 0) return null;
    if (request.headers && request.headers.has('authorization')) return null;
    if (request.mode === 'navigate') return 'navigation';
    if (request.destination && SHELL_ASSET_DESTINATIONS.indexOf(request.destination) !== -1) return 'asset';
    return null;
  }

  /** Only a same-origin 200 may be written to the cache. */
  function isShellResponse(response) {
    return response.type === 'basic' && response.ok === true && response.status === 200;
  }

  /**
   * A packet-dropped host can leave a fetch pending for the browser's full connect
   * timeout. Race it so the cached offline page appears instead of a blank screen;
   * the losing fetch keeps settling in the background.
   */
  function withTimeout(promise, ms) {
    var timer;
    var timeout = new Promise(function (_resolve, reject) {
      timer = setTimeout(function () {
        reject(new Error('timeout'));
      }, ms);
    });
    return Promise.race([promise, timeout]).then(function (value) {
      clearTimeout(timer);
      return value;
    }, function (error) {
      clearTimeout(timer);
      throw error;
    });
  }

  function remember(cache, key, response) {
    return cache.put(key, response).catch(function (error) {
      console.warn('Offline cache write failed; serving the network response.', error);
    });
  }

  function offlineShell(cache) {
    return cache.match(SHELL_URL).then(function (cached) {
      if (cached) return cached;
      return cache.match(OFFLINE_URL).then(function (fallback) {
        return fallback || Response.error();
      });
    });
  }

  function navigationResponse(caches, request, fetchImpl, timeoutMs) {
    return caches.open(SHELL_CACHE).then(function (cache) {
      var network = fetchImpl(request);
      // Cache a slow-but-successful response even if it loses the timeout
      // race, so a consistently slow host still warms the shell cache.
      network.then(function (response) {
        if (!isShellResponse(response)) return undefined;
        return remember(cache, SHELL_URL, response.clone());
      }, function () { return undefined; });
      return withTimeout(network, timeoutMs || NAVIGATION_TIMEOUT_MS).then(function (response) {
        if (!isShellResponse(response)) return response;
        return remember(cache, SHELL_URL, response.clone()).then(function () {
          return response;
        });
      }, function () {
        return offlineShell(cache);
      });
    });
  }

  function assetResponse(caches, request, fetchImpl) {
    return caches.open(SHELL_CACHE).then(function (cache) {
      return cache.match(request).then(function (cached) {
        if (cached) return cached;
        return fetchImpl(request).then(function (response) {
          if (!isShellResponse(response)) return response;
          return remember(cache, request, response.clone()).then(function () {
            return response;
          });
        });
      });
    });
  }

  /** Built shell assets referenced by the app HTML; API and foreign URLs are ignored. */
  function extractShellAssets(html) {
    var urls = [];
    var pattern = /<(?:script|link)\b[^>]*?(?:src|href)="([^"]+)"/gi;
    var match;
    while ((match = pattern.exec(html)) !== null) {
      var url = match[1];
      if (url.indexOf('/assets/') !== 0 || urls.indexOf(url) !== -1) continue;
      urls.push(url);
    }
    return urls;
  }

  function cacheOptional(cache, url) {
    return cache.add(url).catch(function (error) {
      console.warn('Offline asset could not be cached: ' + url, error);
    });
  }

  function precacheShell(caches, fetchImpl) {
    return caches.open(SHELL_CACHE).then(function (cache) {
      // The offline page is the one asset install cannot do without, so a broken
      // shell build still leaves a usable offline start page.
      return cache.add(OFFLINE_URL).then(function () {
        return fetchImpl(SHELL_URL, { cache: 'no-store' }).then(function (response) {
          if (!response.ok) throw new Error('App shell request failed with ' + response.status);
          var copy = response.clone();
          return response.text().then(function (html) {
            return cache.put(SHELL_URL, copy).then(function () {
              var assets = extractShellAssets(html);
              var optional = OPTIONAL_PRECACHE.concat(assets).map(function (url) {
                return cacheOptional(cache, url);
              });
              return Promise.all(optional).then(function () {
                return undefined;
              });
            });
          });
        }).catch(function (error) {
          // The offline page is cached; a failed shell fetch must not disable it.
          console.warn('Offline app shell could not be cached; the offline page remains.', error);
        });
      });
    });
  }

  global.AidashSw = Object.freeze({
    SHELL_CACHE: SHELL_CACHE,
    SHELL_URL: SHELL_URL,
    OFFLINE_URL: OFFLINE_URL,
    NAVIGATION_TIMEOUT_MS: NAVIGATION_TIMEOUT_MS,
    routeRequest: routeRequest,
    isShellResponse: isShellResponse,
    withTimeout: withTimeout,
    extractShellAssets: extractShellAssets,
    navigationResponse: navigationResponse,
    assetResponse: assetResponse,
    precacheShell: precacheShell,
  });
}(typeof self !== 'undefined' ? self : globalThis));
