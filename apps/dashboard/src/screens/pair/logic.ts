import type { PairCompleteRequest, PairCompleteResponse } from '@aidash/contracts';
import { ApiRequestError, TOKEN_STORAGE_KEY, completePairing, saveDeviceCredential } from '../../net/api';
import { confirmUsbPairing, hasPendingTabletHandoff, rememberTabletHost } from '../../net/tabletLink';

export const PAIR_INVALID_MESSAGE =
  'Check the 6-digit confirmation code, or create a fresh invitation on the host PC if this link expired or was already used.';
export const PAIR_RATE_LIMITED_MESSAGE = 'Too many attempts, wait a minute';
export const PAIR_NETWORK_MESSAGE = 'Cannot reach the host; check you are on the same Wi-Fi';
export const PAIR_GENERIC_MESSAGE = 'Pairing could not be completed; try again';
export const DEVICE_NAME_MESSAGE = 'Device name must be 1-40 characters';
export const CONFIRMATION_CODE_MESSAGE = 'Enter the 6-digit code shown on the host PC';
export const INVITATION_LINK_INVALID_MESSAGE = 'Paste the complete invitation link from the host PC';
export const INVITATION_LINK_WRONG_ORIGIN_MESSAGE = 'This link is for another address: open it directly';
export const PAIRING_ONBOARDING_HELP = 'On the PC open Settings -> Pair a tablet';
export const TOKEN_STORAGE_FAILED_MESSAGE = 'Paired, but this browser could not save the device token. Allow site storage and pair again.';
export const TOKEN_STORAGE_FAILED_AFTER_REDEEM_MESSAGE =
  'Paired, but this browser could not save the device token. Start pairing again on the host PC; ' +
  'you can revoke the unused device entry in Settings on the host.';
export const PAIR_RESTART_MESSAGE = 'Start pairing again on the host PC';
export const PAIR_FRESH_QR_MESSAGE = 'Scan a fresh QR code in Settings on the host PC to start pairing again.';
const MAX_INVITATION_REJECTIONS = 3;

/** A failure after which the one-time invitation cannot be retried in this tab. */
export class PairingRestartError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PairingRestartError';
  }
}

export function isPairingRestartError(error: unknown): error is PairingRestartError {
  return error instanceof PairingRestartError;
}

interface HistoryLike {
  replaceState(data: unknown, unused: string, url?: string | URL | null): void;
  readonly state?: unknown;
}

/** The host generates 16 random bytes, which is exactly 22 base64url characters. */
const INVITATION_SECRET_PATTERN = /^[A-Za-z0-9_-]{22}$/;

/** Anything outside the host's generated format is not an invitation. */
export function isValidInvitationSecret(secret: string): boolean {
  return INVITATION_SECRET_PATTERN.test(secret);
}

/**
 * Reads the one-time secret from the URL fragment and immediately replaces the
 * history entry so the credential is never kept in the address bar or history.
 */
export function takePairingSecret(hash: string, history: HistoryLike, replacePath = '/pair'): string | null {
  const secret = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!secret) return null;
  history.replaceState(null, '', replacePath);
  return secret;
}

export type InvitationLinkResult =
  | { ok: true; secret: string }
  | { ok: false; error: string };

/**
 * Accepts the complete invitation link only when it targets this origin and
 * carries a host-shaped secret in its fragment. The secret is returned in memory;
 * it is never placed in a URL, history entry or storage.
 */
export function parseInvitationLink(raw: string, origin: string): InvitationLinkResult {
  const text = raw.trim();
  if (!text) return { ok: false, error: INVITATION_LINK_INVALID_MESSAGE };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, error: INVITATION_LINK_INVALID_MESSAGE };
  }
  if (url.origin !== origin) return { ok: false, error: INVITATION_LINK_WRONG_ORIGIN_MESSAGE };
  if (url.pathname.replace(/\/+$/, '') !== '/pair') {
    return { ok: false, error: INVITATION_LINK_INVALID_MESSAGE };
  }
  const secret = url.hash.startsWith('#') ? url.hash.slice(1) : url.hash;
  if (!isValidInvitationSecret(secret)) return { ok: false, error: INVITATION_LINK_INVALID_MESSAGE };
  return { ok: true, secret };
}

/** Parses a pasted invitation and clears the address bar before the secret is redeemed. */
export function preparePastedInvitation(
  raw: string,
  origin: string,
  history: HistoryLike,
  replacePath = '/pair',
): InvitationLinkResult {
  const parsed = parseInvitationLink(raw, origin);
  if (parsed.ok) history.replaceState(null, '', replacePath);
  return parsed;
}

/**
 * StrictMode mounts the pairing screen twice on one document entry. The consumed
 * marker lives in that entry's history state, so a replay is ignored while a later
 * reopening (a fresh entry) is accepted again.
 */
const PAIRING_ENTRY_MARKER = 'aidashPairingFragmentConsumed';

function consumedInEntry(history: HistoryLike): boolean {
  const state = history.state;
  return state !== null && typeof state === 'object' &&
    (state as Record<string, unknown>)[PAIRING_ENTRY_MARKER] === true;
}

function markEntryConsumed(history: HistoryLike): void {
  const state = history.state;
  const base = state !== null && typeof state === 'object' ? state : {};
  // Only a boolean flag is stored: the fragment secret stays in memory.
  history.replaceState({ ...base, [PAIRING_ENTRY_MARKER]: true }, '');
}

function consumeBootPairingFragment(
  browser: Pick<Window, 'location' | 'history'>,
): string | null {
  const hash = browser.location.hash;
  if (!hash) return null;
  // Read the entry marker before scrubbing: takePairingSecret resets the entry state.
  const alreadyConsumed = consumedInEntry(browser.history);
  // Every nonempty fragment is scrubbed, even a replay, so the secret never stays
  // in the address bar or history.
  const secret = takePairingSecret(hash, browser.history);
  if (!secret) return null;
  markEntryConsumed(browser.history);
  return alreadyConsumed ? null : secret;
}

/** Test hook: deduplication is per history entry, so there is no module state to reset. */
export function resetPairingBootGuardForTests(): void {}

export function watchPairingLinks(
  browser: Pick<Window, 'addEventListener' | 'removeEventListener' | 'location' | 'history'>,
  onInvitation: (secret: string) => void,
): () => void {
  function readFragment(): void {
    const secret = takePairingSecret(browser.location.hash, browser.history);
    if (secret) onInvitation(secret);
  }
  browser.addEventListener('hashchange', readFragment);
  function readUsbInvitation(event: MessageEvent): void {
    if (event.source !== browser || event.origin !== browser.location.origin ||
        event.data?.type !== 'aidash.usbInvitation' || typeof event.data.secret !== 'string' ||
        !isValidInvitationSecret(event.data.secret) || !event.ports[0]) return;
    onInvitation(event.data.secret);
    event.ports[0].postMessage(true);
    event.ports[0].close();
  }
  browser.addEventListener('message', readUsbInvitation);
  const bootSecret = consumeBootPairingFragment(browser);
  if (bootSecret) onInvitation(bootSecret);
  return () => {
    browser.removeEventListener('hashchange', readFragment);
    browser.removeEventListener('message', readUsbInvitation);
  };
}

/** Maps host pairing failures to the short, non-technical tablet copy. */
export function pairErrorMessage(error: unknown): string {
  if (!(error instanceof ApiRequestError)) return PAIR_NETWORK_MESSAGE;
  if (isInvitationRejection(error)) return PAIR_INVALID_MESSAGE;
  if (error.status === 429) return PAIR_RATE_LIMITED_MESSAGE;
  return PAIR_GENERIC_MESSAGE;
}

export interface PairingFormValues {
  deviceName: string;
  confirmationCode: string;
}

/** Returns the first validation message, or null when the form may be submitted. */
export function validatePairingForm({ deviceName, confirmationCode }: PairingFormValues): string | null {
  const name = deviceName.trim();
  if (name.length < 1 || name.length > 40 ||
      /[\u0000-\u001f\u007f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(name)) return DEVICE_NAME_MESSAGE;
  if (!/^\d{6}$/.test(confirmationCode.trim())) return CONFIRMATION_CODE_MESSAGE;
  return null;
}

function saveDeviceToken(result: PairCompleteResponse): void {
  saveDeviceCredential(result.deviceId, result.deviceToken);
}

const STORAGE_PROBE_KEY = `${TOKEN_STORAGE_KEY}.probe`;

/**
 * Proves the browser storage layer accepts writes before the one-time invitation
 * is redeemed, so a storage failure cannot consume the invitation mid-flow.
 */
export function canWriteDeviceTokenStorage(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    window.localStorage.setItem(STORAGE_PROBE_KEY, '1');
    window.localStorage.removeItem(STORAGE_PROBE_KEY);
    return true;
  } catch {
    return false;
  }
}

export function isInvitationRejection(error: unknown): boolean {
  return error instanceof ApiRequestError && error.status === 400 && error.code === 'invalid_invitation';
}

export interface PairingSubmission {
  /** Fragment credential; the contract calls this field `code`. */
  secret: string;
  confirmationCode: string;
  deviceName: string;
}

/**
 * Exchanges the fragment secret plus the on-screen confirmation code for a device
 * token. The token is written only to TOKEN_STORAGE_KEY and never logged. Storage
 * is probed first so an unwritable browser never redeems the invitation.
 *
 * Once the request has been sent the signal no longer cancels the outcome: the host
 * has already redeemed the invitation, so discarding the response would leave an
 * orphan device. `onRequestSent` lets the caller record that boundary.
 */
export async function submitPairing(
  input: PairingSubmission,
  priorInvitationRejections = 0,
  signal?: AbortSignal,
  onRequestSent?: () => void,
): Promise<PairCompleteResponse> {
  if (!canWriteDeviceTokenStorage()) throw new Error(TOKEN_STORAGE_FAILED_MESSAGE);
  signal?.throwIfAborted();
  const request: PairCompleteRequest = {
    code: input.secret,
    confirmationCode: input.confirmationCode.trim(),
    deviceName: input.deviceName.trim(),
  };
  onRequestSent?.();
  const result = await completePairing(request).catch((error: unknown) => {
    const message = pairErrorMessage(error);
    if (isInvitationRejection(error) && priorInvitationRejections + 1 >= MAX_INVITATION_REJECTIONS) {
      throw new PairingRestartError(message);
    }
    if (error instanceof ApiRequestError) {
      throw new ApiRequestError(error.status, { code: error.code, message });
    }
    throw new Error(message);
  });
  if (!result.confirmationRequired) {
    try {
      saveDeviceToken(result);
    } catch {
      throw new PairingRestartError(TOKEN_STORAGE_FAILED_AFTER_REDEEM_MESSAGE);
    }
    try {
      rememberTabletHost(result.discovery);
    } catch {
      throw new Error(PAIR_NETWORK_MESSAGE);
    }
    return result;
  }
  // A USB credential is only promoted to the active slot after the host confirms it.
  // Until then it stays in memory, so a failed or rejected confirmation leaves the
  // previous credential intact instead of stranding an unusable token.
  try {
    await confirmUsbPairing(result.deviceId, result.deviceToken, result.discovery);
  } catch {
    if (hasPendingTabletHandoff()) window.location.replace('/');
    throw new Error(PAIR_NETWORK_MESSAGE);
  }
  try {
    saveDeviceToken(result);
  } catch {
    if (hasPendingTabletHandoff()) window.location.replace('/');
    throw new PairingRestartError(TOKEN_STORAGE_FAILED_AFTER_REDEEM_MESSAGE);
  }
  return result;
}
