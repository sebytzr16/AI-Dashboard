import { useEffect, useState } from 'react';

export const ROUTES = [
  '/overview', '/performance', '/workflow', '/timeline', '/doctor', '/glance', '/settings', '/pair',
] as const;

export const PAIR_ONBOARDING_PATH = '/pair';
export const PAIR_UNAUTHORIZED_REASON = 'unauthorized';
export const PAIR_UNAUTHORIZED_MESSAGE = 'This tablet is no longer authorized. Pair again.';

/**
 * A revoked tablet is gated on pairing until the page reloads after pairing again;
 * cached dashboard data must not be re-shown by browser navigation.
 */
let pairingGate = false;

export function requirePairing(): void {
  pairingGate = true;
}

export function isPairingRequired(): boolean {
  return pairingGate;
}

/** Same-origin /pair address that carries the revoked-tablet notice. */
export function unauthorizedPairPath(): string {
  return `${PAIR_ONBOARDING_PATH}?reason=${PAIR_UNAUTHORIZED_REASON}`;
}

/** Human notice for a `/pair?reason=...` route, shown by the pairing screen. */
export function pairingNoticeFromSearch(search: string): string | null {
  return new URLSearchParams(search).get('reason') === PAIR_UNAUTHORIZED_REASON
    ? PAIR_UNAUTHORIZED_MESSAGE
    : null;
}

/** The pairing screen is reached from the host QR code and renders without the app shell. */
export function isPairingPath(path: string): boolean {
  return path === '/pair';
}

/**
 * The boot module must not open the live stream before a device token exists:
 * gate `startStream()` with this helper so `/pair` renders without a WebSocket.
 */
export function shouldStartStream(path: string): boolean {
  return !isPairingPath(path);
}

export function readPath(): string {
  const path = window.location.pathname.replace(/\/+$/, '');
  return path || '/overview';
}

/** History-based navigation; no router dependency. */
export function navigate(path: string): void {
  if (path === readPath()) return;
  window.history.pushState(null, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
  window.scrollTo({ top: 0 });
}

export function useCurrentPath(): string {
  const [path, setPath] = useState(readPath);
  useEffect(() => {
    const sync = () => setPath(readPath());
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);
  return path;
}

/** Agent detail routes are the only parameterized paths today. */
export function agentIdFromPath(path: string): string | null {
  const match = /^\/agents\/([^/]+)$/.exec(path);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}
