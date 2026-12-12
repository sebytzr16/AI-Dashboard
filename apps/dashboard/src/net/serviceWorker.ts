/**
 * Registers the offline app-shell worker. Production only: the dev server must stay
 * outside the cache so local edits are never served stale.
 */
export function registerServiceWorker(): void {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').then((registration) => {
      // register() resolves even when install fails (e.g. a missing shell asset);
      // a redundant worker means the offline page silently never activated.
      const watch = (worker: ServiceWorker | null): void => {
        if (!worker) return;
        worker.addEventListener('statechange', () => {
          if (worker.state === 'redundant') {
            console.warn('Offline app shell installation failed; the dashboard stays online-only.');
          }
        });
      };
      watch(registration.installing);
      registration.addEventListener('updatefound', () => watch(registration.installing));
    }).catch((error: unknown) => {
      // Offline start is an enhancement; the dashboard still works without it.
      console.warn('Offline app shell could not be registered.', error);
    });
  }, { once: true });
}
