import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { AppShell } from './app/AppShell';
import { ErrorBoundary } from './components/ui';
import { installUnhandledRejectionHandler } from './lib/diagnostics';
import { bootPairingPath, startStream, shouldOpenStreamForCurrentPage } from './net/stream';
import { readDeviceToken, rotateOwnTokenIfDue } from './net/api';
import { hasPendingTabletHandoff, hasTabletRecoveryState, tabletRecovery } from './net/tabletLink';
import { isTabletOrigin } from './net/tabletDiscovery';
import { registerServiceWorker } from './net/serviceWorker';
import { readPath, shouldStartStream } from './app/router';
import 'uplot/dist/uPlot.min.css';
import './styles/tokens.css';
import './styles/base.css';
import './styles/components.css';
import './styles/charts.css';
import './styles/overview.css';
import './styles/attention.css';

async function boot(): Promise<void> {
  const root = document.getElementById('root');
  if (!root) throw new Error('Missing dashboard mount point');
  if (!shouldStartStream(readPath()) && hasPendingTabletHandoff()) window.history.replaceState(null, '', '/');
  const restoring = shouldStartStream(readPath()) && hasTabletRecoveryState();
  const pairingStart = restoring ? null : bootPairingPath(readPath(), window.location.hostname, readDeviceToken());
  if (pairingStart) window.history.replaceState(null, '', pairingStart);
  const stopRejectionLog = installUnhandledRejectionHandler();
  createRoot(root).render(
    <StrictMode>
      <ErrorBoundary variant="screen"><AppShell /></ErrorBoundary>
    </StrictMode>,
  );

  // Exactly one worker may own an origin's service-worker scope. The tablet origin
  // uses its own offline shell worker; every other origin uses the generic one.
  if (import.meta.env.PROD && 'serviceWorker' in navigator && isTabletOrigin(window.location.origin)) {
    void navigator.serviceWorker.register('/tablet-sw.js').catch(() => undefined);
  } else {
    // Register the offline app-shell worker so a cached shell survives a host outage.
    registerServiceWorker();
  }
  // Rotate this tablet's own credential before a stream can open with a stale one.
  if (!restoring) await rotateOwnTokenIfDue().catch(() => 'failed');
  const stopStream = restoring || shouldOpenStreamForCurrentPage(readPath()) ? startStream(tabletRecovery()) : () => {};
  if (import.meta.hot) import.meta.hot.dispose(() => { stopStream(); stopRejectionLog(); });
}

void boot();
