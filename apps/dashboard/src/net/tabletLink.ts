import type { DiscoveryPin } from '@aidash/contracts';
import { readDeviceToken, saveDeviceCredential } from './api';
import { findTabletHost, isTabletOrigin, sameTabletSubnet } from './tabletDiscovery';

const LINK_KEY = 'aidash.tabletLink';
const HANDOFF_PATH = '/api/v1/pair/handoff';
const PENDING_KEY = 'aidash.tabletHandoff';
const SUCCESSOR_KEY = 'aidash.tabletSuccessor';
const CREDENTIAL_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const KEY_PATTERN = /^[A-Za-z0-9_-]{122}$/;

interface HostLink extends DiscoveryPin {
  origin: string;
}

interface PendingHandoff {
  deviceId: string;
  deviceToken: string;
  discovery: DiscoveryPin;
  source: string | null;
}

export type TabletRecovery = (signal: AbortSignal) => Promise<'reachable' | 'unreachable' | 'navigating'>;

function validPin(value: unknown): value is DiscoveryPin {
  if (!value || typeof value !== 'object') return false;
  const pin = value as Partial<DiscoveryPin>;
  return typeof pin.installId === 'string' && CREDENTIAL_PATTERN.test(pin.installId) &&
    typeof pin.discoveryKey === 'string' && KEY_PATTERN.test(pin.discoveryKey);
}

export function rememberTabletHost(discovery: DiscoveryPin | undefined): void {
  if (!validPin(discovery) || !isTabletOrigin(window.location.origin)) return;
  const link: HostLink = { ...discovery, origin: window.location.origin };
  window.localStorage.setItem(LINK_KEY, JSON.stringify(link));
}

function readLink(): HostLink | null {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(LINK_KEY) ?? 'null');
    if (validPin(stored) && 'origin' in stored && stored.origin === window.location.origin) {
      return { ...stored, origin: window.location.origin };
    }
  } catch {
    // Storage may have been cleared or disabled.
  }
  return null;
}

function readPending(): PendingHandoff | null {
  try {
    const value = JSON.parse(window.localStorage.getItem(PENDING_KEY) ?? 'null') as Partial<PendingHandoff> | null;
    if (typeof value?.deviceId === 'string' && DEVICE_ID_PATTERN.test(value.deviceId) &&
        typeof value?.deviceToken === 'string' && CREDENTIAL_PATTERN.test(value.deviceToken) &&
        validPin(value.discovery) && (value.source === null || (typeof value.source === 'string' &&
        value.source !== window.location.origin && sameTabletSubnet(window.location.origin, value.source)))) {
      return { deviceId: value.deviceId, deviceToken: value.deviceToken, discovery: value.discovery, source: value.source };
    }
  } catch {
    // Storage may have been cleared or disabled.
  }
  return null;
}

export function hasPendingTabletHandoff(): boolean {
  return readPending() !== null;
}

export function hasTabletRecoveryState(): boolean {
  try {
    return readPending() !== null || (readLink() !== null && window.localStorage.getItem(SUCCESSOR_KEY) !== null);
  } catch {
    return false;
  }
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (part) => part.charCodeAt(0));
}

function toBase64Url(value: Uint8Array): string {
  return btoa(String.fromCharCode(...value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const networkOptions: RequestInit = {
  cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
};

async function confirmToken(token: string, signal: AbortSignal): Promise<Response> {
  return fetch(`${HANDOFF_PATH}/confirm`, {
    ...networkOptions, referrerPolicy: 'same-origin', method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceToken: token }), signal,
  });
}

function saveConfirmedToken(pending: PendingHandoff): void {
  rememberTabletHost(pending.discovery);
  saveDeviceCredential(pending.deviceId, pending.deviceToken);
  window.localStorage.removeItem(SUCCESSOR_KEY);
  window.localStorage.removeItem(PENDING_KEY);
}

export async function confirmUsbPairing(deviceId: string, deviceToken: string, discovery: DiscoveryPin | undefined): Promise<void> {
  if (!DEVICE_ID_PATTERN.test(deviceId) || !validPin(discovery) ||
      !CREDENTIAL_PATTERN.test(deviceToken)) throw new Error('Invalid tablet credential');
  const pending = { deviceId, deviceToken, discovery, source: null };
  window.localStorage.setItem(PENDING_KEY, JSON.stringify(pending));
  const staged = readPending();
  if (staged?.deviceToken !== deviceToken) throw new Error('The browser did not store the tablet credential');
  const response = await confirmToken(staged.deviceToken, AbortSignal.timeout(5_000));
  if (!response.ok) throw new Error('The host did not confirm the stored tablet credential');
  if (readPending()?.deviceToken === deviceToken) saveConfirmedToken(staged);
  else if (readDeviceToken() !== deviceToken) throw new Error('The stored tablet credential changed');
}

function submitHandoff(origin: string, code: string): void {
  const form = document.createElement('form');
  form.method = 'post';
  form.action = `${origin}${HANDOFF_PATH}/redeem`;
  form.hidden = true;
  const input = document.createElement('input');
  input.type = 'hidden';
  input.name = 'code';
  input.value = code;
  form.append(input);
  document.body.append(form);
  try {
    form.submit();
  } finally {
    form.remove();
  }
}

export function tabletRecovery(): TabletRecovery | undefined {
  const pendingAtBoot = readPending();
  const link = pendingAtBoot ? { ...pendingAtBoot.discovery, origin: window.location.origin } : readLink();
  if (!link || !isTabletOrigin(link.origin) || !window.crypto?.subtle) return undefined;
  let verifiedUntil = 0;
  return async (signal) => {
    if (signal.aborted) return 'unreachable';
    if (Date.now() < verifiedUntil) return 'reachable';
    try {
      const pending = readPending();
      const token = pending?.deviceToken ?? readDeviceToken();
      const credentialChanged = () => readPending()?.deviceToken !== pending?.deviceToken ||
        (!pending && readDeviceToken() !== token);
      const successor = window.localStorage.getItem(SUCCESSOR_KEY);
      const followSuccessor = (): 'navigating' | 'unreachable' => {
        const next = successor ?? pending?.source;
        if (!next || next === link.origin || !sameTabletSubnet(link.origin, next)) return 'unreachable';
        window.location.replace(next);
        return 'navigating';
      };
      if (!token && successor) return followSuccessor();
      const spki = fromBase64Url(link.discoveryKey);
      const publicKey = await crypto.subtle.importKey('spki', spki,
        { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
      const origin = await findTabletHost(link.origin, async (candidate, probeSignal) => {
        const nonce = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
        const response = await fetch(`${candidate}/api/v1/health?nonce=${nonce}`, {
          ...networkOptions, signal: probeSignal,
        });
        if (!response.ok || !response.headers.get('content-type')?.startsWith('application/json')) return false;
        const health = await response.json() as { installId?: unknown; discoverySignature?: unknown };
        if (health.installId !== link.installId || typeof health.discoverySignature !== 'string' ||
            !/^[A-Za-z0-9_-]{86}$/.test(health.discoverySignature)) return false;
        return crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey,
          fromBase64Url(health.discoverySignature), new TextEncoder().encode(`aidash-discovery-v1\n${nonce}\n${candidate}`));
      }, signal);
      if (!origin || signal.aborted) return 'unreachable';
      if (origin === link.origin) {
        if (token && (pending || successor)) {
          const response = await confirmToken(token, AbortSignal.any([signal, AbortSignal.timeout(5_000)]));
          if (signal.aborted || credentialChanged()) return 'unreachable';
          if (response.status === 401) {
            if (pending) window.localStorage.removeItem(PENDING_KEY);
            const recovery = followSuccessor();
            if (recovery === 'navigating') return recovery;
          } else if (!response.ok) {
            return 'unreachable';
          } else if (pending) {
            saveConfirmedToken(pending);
          }
        }
        verifiedUntil = Date.now() + 2_000;
        return 'reachable';
      }
      if (!token || !CREDENTIAL_PATTERN.test(token)) return 'unreachable';
      const response = await fetch(`${origin}${HANDOFF_PATH}`, {
        ...networkOptions, method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
      });
      if (signal.aborted || credentialChanged()) return 'unreachable';
      if (response.status === 401) {
        if (pending) window.localStorage.removeItem(PENDING_KEY);
        const recovery = followSuccessor();
        if (recovery === 'navigating') return recovery;
        if (pending?.source === null || !successor) {
          window.location.replace(`${origin}/pair`);
          return 'navigating';
        }
        return 'unreachable';
      }
      if (!response.ok) return 'unreachable';
      const { code } = await response.json() as { code?: unknown };
      if (signal.aborted || credentialChanged() || typeof code !== 'string' || !CREDENTIAL_PATTERN.test(code)) return 'unreachable';
      window.localStorage.setItem(SUCCESSOR_KEY, origin);
      submitHandoff(origin, code);
      return 'navigating';
    } catch {
      return 'unreachable';
    }
  };
}
