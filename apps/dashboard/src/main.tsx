import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { AppShell } from './app/AppShell';
import { bootPairingPath, startStream, shouldOpenStreamForCurrentPage } from './net/stream';
import { readDeviceToken, rotateOwnTokenIfDue } from './net/api';
import { readPath } from './app/router';
import 'uplot/dist/uPlot.min.css';
import './styles/tokens.css';
import './styles/base.css';
import './styles/components.css';
import './styles/charts.css';
import './styles/overview.css';

const root = document.getElementById('root');
if (!root) throw new Error('Missing dashboard mount point');

// An unpaired LAN tablet lands on the pairing onboarding screen, not a dead stream.
const pairingStart = bootPairingPath(readPath(), window.location.hostname, readDeviceToken());
if (pairingStart) window.history.replaceState(null, '', pairingStart);

createRoot(root).render(<StrictMode><AppShell /></StrictMode>);

// Rotate this tablet's own credential before a stream can open with a stale one.
let stopStream: (() => void) | null = null;
async function bootLiveStream(): Promise<void> {
  await rotateOwnTokenIfDue().catch(() => 'failed');
  if (shouldOpenStreamForCurrentPage(readPath())) stopStream = startStream();
}
void bootLiveStream();
if (import.meta.hot) import.meta.hot.dispose(() => stopStream?.());
