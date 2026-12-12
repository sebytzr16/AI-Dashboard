import type {
  ApiError, ConnectIntegrationRequest, ConnectIntegrationResponse, CurrentWorkSessionResponse, EndWorkSessionRequest,
  EndWorkSessionResponse, IntegrationsResponse, PairBeginResponse, PairDeviceRenameResponse, PairDevicesResponse,
  PairRevokeResponse, RotateDeviceResponse, SettingsResponse, UpdateSettingsRequest,
} from '@aidash/contracts';
import { ApiRequestError, apiFetch, getJson, postJson } from '../../net/api';

async function parseError(response: Response): Promise<ApiRequestError> {
  try {
    const body = (await response.json()) as Partial<ApiError>;
    if (typeof body.code === 'string' && typeof body.message === 'string') {
      return new ApiRequestError(response.status, { code: body.code, message: body.message });
    }
  } catch {
    // Non-JSON failures fall back to the HTTP status below.
  }
  return new ApiRequestError(response.status, {
    code: 'request_failed',
    message: `Request failed with status ${response.status}`,
  });
}

export function loadSettings(): Promise<SettingsResponse> {
  return getJson<SettingsResponse>('/api/v1/settings');
}

/** PATCH is applied by the host only after validation; the returned document is authoritative. */
export async function updateSettings(patch: UpdateSettingsRequest): Promise<SettingsResponse> {
  const response = await apiFetch('/api/v1/settings', { method: 'PATCH', body: patch });
  if (!response.ok) throw await parseError(response);
  return (await response.json()) as SettingsResponse;
}

export function loadIntegrations(): Promise<IntegrationsResponse> {
  return getJson<IntegrationsResponse>('/api/v1/integrations');
}

export function connectIntegration(integrationId: string, enabled: boolean): Promise<ConnectIntegrationResponse> {
  const body: ConnectIntegrationRequest = { integrationId, approved: true, enabled };
  return postJson<ConnectIntegrationResponse>('/api/v1/integrations/connect', body);
}

export function beginPairing(label?: string): Promise<PairBeginResponse> {
  return postJson<PairBeginResponse>('/api/v1/pair/begin', label ? { label } : {});
}

export function loadPairedDevices(): Promise<PairDevicesResponse> {
  return getJson<PairDevicesResponse>('/api/v1/pair/devices');
}

export function revokePairedDevice(deviceId: string): Promise<PairRevokeResponse> {
  return postJson<PairRevokeResponse>('/api/v1/pair/revoke', { deviceId });
}

/** Rename a paired device; the host is authoritative and returns the updated summary. */
export async function renamePairedDevice(deviceId: string, label: string): Promise<PairDeviceRenameResponse> {
  const response = await apiFetch(`/api/v1/pair/devices/${encodeURIComponent(deviceId)}`, {
    method: 'PATCH',
    body: { label },
  });
  if (!response.ok) throw await parseError(response);
  return (await response.json()) as PairDeviceRenameResponse;
}

/** Issue a fresh token for one device; the previous token stops working immediately. */
export function rotatePairedDevice(deviceId: string): Promise<RotateDeviceResponse> {
  return postJson<RotateDeviceResponse>(`/api/v1/pair/devices/${encodeURIComponent(deviceId)}/rotate`, {});
}

export function loadCurrentWorkSession(): Promise<CurrentWorkSessionResponse> {
  return getJson<CurrentWorkSessionResponse>('/api/v1/work-sessions/current');
}

export async function endCurrentWorkSession(workSessionId: string): Promise<EndWorkSessionResponse> {
  const body: EndWorkSessionRequest = { workSessionId, confirm: 'DELETE' };
  return postJson<EndWorkSessionResponse>('/api/v1/work-sessions/end', body);
}
