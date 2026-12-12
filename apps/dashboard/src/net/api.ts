import type { ApiError, PairCompleteRequest, PairCompleteResponse } from '@aidash/contracts';

/** Paired-device credential written by the pairing flow. Never log or render it. */
export const TOKEN_STORAGE_KEY = 'aidash.token';

export function readDeviceToken(): string | null {
  try {
    const token = window.localStorage.getItem(TOKEN_STORAGE_KEY);
    return token && token.length > 0 ? token : null;
  } catch {
    return null;
  }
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
