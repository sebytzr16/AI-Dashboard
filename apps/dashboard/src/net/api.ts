import type { ApiError, PairCompleteRequest, PairCompleteResponse, RotateDeviceResponse } from '@aidash/contracts';

/** Legacy token key, still read when no atomic credential record exists. Never log it. */
export const TOKEN_STORAGE_KEY = 'aidash.token';
/** Legacy device-id key, kept so credentials saved before the atomic record still rotate. */
export const DEVICE_ID_STORAGE_KEY = 'aidash.deviceId';
/** Legacy issue-time key, kept for the same pre-atomic-record credentials. */
export const TOKEN_ISSUED_AT_STORAGE_KEY = 'aidash.tokenIssuedAt';
/** Device credentials are rotated on this cadence. */
export const TOKEN_ROTATION_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;

/** Atomic credential record written by pairing and rotation. */
export const CREDENTIAL_STORAGE_KEY = 'aidash.deviceCredential';

interface StoredCredential {
  deviceId: string;
  token: string;
  issuedAt: number;
}

function readStorageItem(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

/**
 * Reads the atomic credential record. Credentials saved before this record existed
 * live in separate keys, so each reader falls back to its legacy key.
 */
function readCredentialRecord(): StoredCredential | null {
  const raw = readStorageItem(CREDENTIAL_STORAGE_KEY);
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw) as Partial<StoredCredential> | null;
    if (typeof value?.deviceId === 'string' && value.deviceId.length > 0 &&
        typeof value.token === 'string' && value.token.length > 0 &&
        typeof value.issuedAt === 'number' && Number.isFinite(value.issuedAt)) {
      return { deviceId: value.deviceId, token: value.token, issuedAt: value.issuedAt };
    }
  } catch {
    // A corrupt record is ignored; the legacy keys below remain readable.
  }
  return null;
}

export function readDeviceToken(): string | null {
  const record = readCredentialRecord();
  if (record) return record.token;
  const token = readStorageItem(TOKEN_STORAGE_KEY);
  return token !== null && token.length > 0 ? token : null;
}

/** The device id this dashboard was paired as; null when unpaired or paired before tracking. */
export function readDeviceId(): string | null {
  const record = readCredentialRecord();
  if (record) return record.deviceId;
  const value = readStorageItem(DEVICE_ID_STORAGE_KEY);
  return value !== null && value.length > 0 ? value : null;
}

/** Issue time of the stored credential, or null when it predates this tracking. */
export function readTokenIssuedAt(): number | null {
  const record = readCredentialRecord();
  if (record) return record.issuedAt;
  const value = readStorageItem(TOKEN_ISSUED_AT_STORAGE_KEY);
  if (value === null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Persist the one-time credential together with the metadata a later rotation needs.
 * Device id, token and issue time are stored as one atomic record, so a failed save
 * can never leave an old token paired with new device metadata.
 */
export function saveDeviceCredential(deviceId: string, token: string, issuedAt = Date.now()): void {
  const record: StoredCredential = { deviceId, token, issuedAt };
  try {
    window.localStorage.setItem(CREDENTIAL_STORAGE_KEY, JSON.stringify(record));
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

export async function postJson<T>(path: string, body: unknown): Promise<T> {
  const response = await apiFetch(path, { method: 'POST', body });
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
