import type { ApiError, PairCompleteRequest, PairCompleteResponse, RotateDeviceResponse } from '@aidash/contracts';

/** Paired-device credential written by the pairing flow. Never log or render it. */
export const TOKEN_STORAGE_KEY = 'aidash.token';
/** Device id issued at pairing; needed to rotate this device's own credential. */
export const DEVICE_ID_STORAGE_KEY = 'aidash.deviceId';
/** Epoch-ms issue time of the stored credential, so the dashboard can rotate itself. */
export const TOKEN_ISSUED_AT_STORAGE_KEY = 'aidash.tokenIssuedAt';
/** Device credentials are rotated on this cadence. */
export const TOKEN_ROTATION_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;
/** A rotation POST may not hang the dashboard's rotation check forever. */
export const TOKEN_ROTATION_TIMEOUT_MS = 10_000;

export function readDeviceToken(): string | null {
  try {
    const token = window.localStorage.getItem(TOKEN_STORAGE_KEY);
    return token && token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

function readStorageItem(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** The device id this dashboard was paired as; null when unpaired or paired before tracking. */
export function readDeviceId(): string | null {
  const value = readStorageItem(DEVICE_ID_STORAGE_KEY);
  return value !== null && value.length > 0 ? value : null;
}

/** Issue time of the stored credential, or null when it predates this tracking. */
export function readTokenIssuedAt(): number | null {
  const value = readStorageItem(TOKEN_ISSUED_AT_STORAGE_KEY);
  if (value === null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Persist the one-time credential together with the metadata a later rotation needs.
 * The token is written last: a partial save leaves this dashboard unpaired (which
 * rotation reports correctly) rather than holding a token it cannot identify.
 */
export function saveDeviceCredential(deviceId: string, token: string, issuedAt = Date.now()): void {
  try {
    window.localStorage.setItem(DEVICE_ID_STORAGE_KEY, deviceId);
    window.localStorage.setItem(TOKEN_ISSUED_AT_STORAGE_KEY, String(issuedAt));
    window.localStorage.setItem(TOKEN_STORAGE_KEY, token);
  } catch {
    throw new Error('This browser could not save the device credential. Allow site storage and try again.');
  }
}

/** True when the stored credential has reached the rotation limit. */
export function isTokenRotationDue(issuedAt: number | null, now = Date.now()): boolean {
  return issuedAt !== null && now - issuedAt >= TOKEN_ROTATION_INTERVAL_MS;
}

export function authHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  const token = readDeviceToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, error: ApiError) {
    super(error.message);
    this.name = 'ApiRequestError';
    this.status = status;
    this.code = error.code;
  }
}

export interface ApiOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

const PAIRING_API_PREFIX = '/api/v1/pair';

type UnauthorizedListener = () => void;
let unauthorizedListener: UnauthorizedListener | null = null;

/**
 * Registers the tab's terminal pairing handler. A protected REST 401 is as
 * authoritative as a rejected stream, so both must end in the same re-pair.
 */
export function setUnauthorizedListener(listener: UnauthorizedListener | null): void {
  unauthorizedListener = listener;
}

/** Pairing endpoints may legitimately answer before a device exists. */
function isPairingApiPath(path: string): boolean {
  return path === PAIRING_API_PREFIX || path.startsWith(`${PAIRING_API_PREFIX}/`);
}

async function readError(response: Response): Promise<ApiError> {
  try {
    const body = (await response.json()) as Partial<ApiError>;
    if (typeof body.code === 'string' && typeof body.message === 'string') {
      return { code: body.code, message: body.message };
    }
  } catch {
    // The body was not JSON; fall back to a generic message below.
  }
  return { code: 'request_failed', message: `Request failed with status ${response.status}` };
}

/** Same-origin fetch with bearer credentials, JSON bodies and no-store semantics. */
export async function apiFetch(path: string, options: ApiOptions = {}): Promise<Response> {
  const hasBody = options.body !== undefined;
  const token = readDeviceToken();
  const headers = authHeaders({
    Accept: 'application/json',
    ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
    ...options.headers,
  });
  const response = await fetch(path, {
    method: options.method ?? 'GET',
    cache: 'no-store',
    credentials: 'same-origin',
    headers,
    ...(hasBody ? { body: JSON.stringify(options.body) } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  // A 401 from a protected route can arrive while the stream is still open. Route it
  // to pairing, but ignore a late answer for a credential that was already replaced.
  if (response.status === 401 && !isPairingApiPath(path) && readDeviceToken() === token) {
    unauthorizedListener?.();
  }
  return response;
}

export async function getJson<T>(path: string, options: ApiOptions = {}): Promise<T> {
  const response = await apiFetch(path, options);
  if (!response.ok) throw new ApiRequestError(response.status, await readError(response));
  return (await response.json()) as T;
}

export async function postJson<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const response = await apiFetch(path, { method: 'POST', body, ...(signal ? { signal } : {}) });
  if (!response.ok) throw new ApiRequestError(response.status, await readError(response));
  return (await response.json()) as T;
}

export function completePairing(request: PairCompleteRequest): Promise<PairCompleteResponse> {
  return postJson<PairCompleteResponse>('/api/v1/pair/complete', request);
}

export type OwnRotationOutcome = 'unpaired' | 'not-due' | 'rotated' | 'failed';

let rotationInFlight: Promise<OwnRotationOutcome> | null = null;

/**
 * Rotates this dashboard's own device credential once it reaches the 30-day limit.
 * Only the calling device can receive and persist the one-time replacement, so the
 * dashboard rotates itself; remote devices in the host's list stay operator-driven.
 * A failure leaves the current credential in place and is retried on the next check.
 */
export function rotateOwnTokenIfDue(now = Date.now()): Promise<OwnRotationOutcome> {
  if (rotationInFlight) return rotationInFlight;
  const deviceId = readDeviceId();
  const token = readDeviceToken();
  if (deviceId === null || token === null) return Promise.resolve('unpaired');
  if (!isTokenRotationDue(readTokenIssuedAt(), now)) return Promise.resolve('not-due');
  rotationInFlight = (async (): Promise<OwnRotationOutcome> => {
    try {
      const rotated = await postJson<RotateDeviceResponse>(
        `/api/v1/pair/devices/${encodeURIComponent(deviceId)}/rotate`, {},
        AbortSignal.timeout(TOKEN_ROTATION_TIMEOUT_MS),
      );
      saveDeviceCredential(rotated.deviceId, rotated.deviceToken);
      return 'rotated';
    } catch {
      return 'failed';
    }
  })().finally(() => {
    rotationInFlight = null;
  });
  return rotationInFlight;
}
