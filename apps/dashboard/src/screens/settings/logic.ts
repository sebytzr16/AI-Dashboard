import type {
  AdapterCapabilities, AgentRole, AgentStatus, DashboardSettings, IntegrationsResponse, ListenerStatus,
  NetworkProfile, NotificationSettings, PairedDeviceSummary, SettingsResponse, ThresholdSettings, Timestamp,
  ToolIntegration, UpdateSettingsRequest, WorkSession,
} from '@aidash/contracts';
import QRCode from 'qrcode';
import { AGENT_ROLE_VALUES, DEFAULT_OVERVIEW_PANEL_COUNT } from '@aidash/contracts';
import type { AttentionPermission } from '../../lib/attention';
import { ApiRequestError, TOKEN_ROTATION_INTERVAL_MS, readDeviceToken } from '../../net/api';
import { useDashboard } from '../../store';

/** Only the browser-side setup flag is stored locally; nothing else is persisted by this screen. */
export const SETUP_DONE_KEY = 'aidash.setupDone';

/**
 * Plain-HTTP notice shown without live settings: it must not promise
 * metadata-only traffic, because content capture may be enabled.
 */
export const CONNECTION_NOTICE = 'Local network only · No internet required · Traffic is not encrypted on plain HTTP';

/** Metadata-only wording is truthful only while no content capture is enabled. */
export function connectionNotice(settings?: Pick<DashboardSettings, 'captureContent'> | null): string {
  // Without live settings the capture state is unknown, so the generic warning is
  // the only honest wording; metadata-only would be an unverified promise.
  if (!settings) return CONNECTION_NOTICE;
  return settings.captureContent === true
    ? 'Local network only · No internet required · Traffic is not encrypted on plain HTTP (captured content may be included)'
    : 'Local network only · No internet required · Traffic is not encrypted on plain HTTP (metadata only)';
}

/** Keep the visible listener state aligned with the host's 10 s address watcher. */
export const LAN_STATUS_REFRESH_MS = 10_000;

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** Pairing may only be started from the host's own loopback browser session. */
export function isHostDevice(hostname: string): boolean {
  return LOOPBACK_HOSTNAMES.has(hostname.trim().toLowerCase()) && readDeviceToken() === null;
}

export function currentHostname(): string {
  return typeof window === 'undefined' ? '' : window.location.hostname;
}

function currentStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    // Private browsing modes can deny storage access; setup simply stays unset.
    return null;
  }
}

export function readSetupDone(storage: Storage | null = currentStorage()): boolean {
  try {
    return storage?.getItem(SETUP_DONE_KEY) === '1';
  } catch {
    return false;
  }
}

export function markSetupDone(storage: Storage | null = currentStorage()): void {
  try {
    storage?.setItem(SETUP_DONE_KEY, '1');
  } catch {
    // A blocked storage write must not break the wizard.
  }
}

export interface SettingsChangeResult<T extends DashboardSettings> {
  settings: T;
  error: string | null;
}

/** Pushes a confirmed settings document into the live store outside this screen. */
export function applySavedSettingsToStore(next: DashboardSettings): void {
  const state = useDashboard.getState();
  state.applyOverviewPanelCount(next.overviewPanelCount ?? DEFAULT_OVERVIEW_PANEL_COUNT);
  state.applyAgentRoles(next.agentRoles ?? null);
  state.applyAttentionNotifications(next.notifications.attentionRequests === true);
}

export function errorText(error: unknown, fallback = 'The host rejected the change.'): string {
  if (error instanceof ApiRequestError) {
    if (error.status === 403 || error.code === 'loopback_only') return 'Change this on the host PC';
    return error.message;
  }
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * Applies a settings patch only after the host confirms it. The previous document is
 * returned untouched on failure so a rejected toggle never looks applied.
 */
export async function applySettingsChange<T extends DashboardSettings>(
  current: T,
  patch: UpdateSettingsRequest,
  save: (patch: UpdateSettingsRequest) => Promise<T>,
): Promise<SettingsChangeResult<T>> {
  try {
    const next = await save(patch);
    return { settings: next, error: null };
  } catch (error) {
    return { settings: current, error: errorText(error) };
  }
}

export function notificationPatch(
  settings: DashboardSettings,
  key: keyof NotificationSettings,
  value: boolean,
): UpdateSettingsRequest {
  const notifications: NotificationSettings = { ...settings.notifications };
  notifications[key] = value;
  return { notifications };
}

/**
 * Requests browser permission for a user gesture and always saves the switch, so a
 * throwing or missing implementation cannot leave the toggle unpersisted. The
 * switch stays off whenever this browser cannot actually deliver a notification.
 */
export async function applyAttentionRequest(
  requestPermission: () => Promise<AttentionPermission>,
  save: (enabled: boolean) => Promise<unknown>,
): Promise<AttentionPermission> {
  let permission: AttentionPermission;
  try {
    permission = await requestPermission();
  } catch {
    permission = 'unsupported';
  }
  await save(permission === 'granted');
  return permission;
}

export function thresholdPatch(
  settings: DashboardSettings,
  patch: Partial<ThresholdSettings>,
): UpdateSettingsRequest {
  return { thresholds: { ...settings.thresholds, ...patch } };
}

export type IntegrationState = 'connected' | 'degraded' | 'connecting' | 'detected' | 'missing' | 'unknown';

export const INTEGRATION_STATE_CHIP: Readonly<Record<IntegrationState, { status: AgentStatus; label: string }>> = {
  connected: { status: 'active', label: 'Connected' },
  degraded: { status: 'blocked', label: 'Degraded' },
  connecting: { status: 'connecting', label: 'Connecting' },
  detected: { status: 'idle', label: 'Detected, not enabled' },
  missing: { status: 'disconnected', label: 'Not found' },
  unknown: { status: 'unknown', label: 'Detection unavailable' },
};

export interface IntegrationRow {
  id: string;
  name: string;
  detectedVersion: string | null;
  lastSeen: Timestamp | null;
  capabilities: AdapterCapabilities | null;
  enabled: boolean;
  /** Enabling requires a positive detection; disabling an enabled tool stays allowed. */
  canToggle: boolean;
  state: IntegrationState;
  label: string;
  reason: string | null;
}

/** Combines the host catalog with discovery and effective connection state. */
export function buildIntegrationRows(
  data: IntegrationsResponse | null,
  fallback: readonly ToolIntegration[],
): IntegrationRow[] {
  const tools = data && data.integrations.length > 0 ? data.integrations : fallback;
  return tools.map((tool): IntegrationRow => {
    const detection = data?.detected.find((entry) => entry.integrationId === tool.id);
    const connection = data?.connections.find((entry) => entry.integrationId === tool.id);
    const health = connection?.health ?? data?.health[tool.id];
    const enabled = Boolean(connection);
    let state: IntegrationState = 'unknown';
    let reason: string | null = null;

    if (data) {
      if (connection) {
        switch (health?.status) {
          case 'healthy': state = 'connected'; break;
          case 'connecting': state = 'connecting'; break;
          case 'degraded':
          case 'failed': state = 'degraded'; reason = health?.reason ?? null; break;
          case 'disconnected': state = 'degraded'; reason = health?.reason ?? 'Not connected'; break;
          default: state = 'connecting'; break;
        }
      } else if (detection?.found) {
        state = 'detected';
      } else if (data.discovery === 'degraded') {
        state = 'unknown';
      } else {
        state = 'missing';
      }
      reason = reason ?? detection?.reason ?? null;
    }

    const chip = INTEGRATION_STATE_CHIP[state];
    return {
      id: tool.id,
      name: tool.name || tool.id,
      detectedVersion: tool.detectedVersion,
      // Live activity beats the folder date discovery reports.
      lastSeen: newestTimestamp(health?.lastEventAt ?? null, detection?.lastSeen ?? null),
      capabilities: tool.capabilities,
      enabled,
      // A known host catalog tool may be enabled even when discovery is degraded,
      // because the switch submits an explicit request the host validates itself.
      // Detection-only tools (no live capability) never offer an enable control;
      // an already-enabled tool stays toggleable so it can be disabled.
      canToggle: enabled
        || (hasLiveCapabilities(tool.capabilities)
          && (detection?.found === true || data?.discovery === 'degraded')),
      state,
      label: chip.label,
      reason,
    };
  });
}

/**
 * A tool that discovery found but that exposes no live capability has no telemetry
 * adapter yet: it is detection-only. Detection-only tools are listed for the user
 * but must never offer an enable control, because enabling would start nothing.
 */
export function hasLiveCapabilities(capabilities: AdapterCapabilities | null): boolean {
  if (!capabilities) return false;
  return Object.values(capabilities).some((supported) => supported);
}

/** True for a detected row whose integration has every capability false. */
export function isDetectOnlyRow(row: IntegrationRow): boolean {
  return row.state === 'detected' && !hasLiveCapabilities(row.capabilities);
}

/** Honest status text for a detection-only tool: detected, but nothing is observed. */
export const DETECT_ONLY_LABEL = 'Detected, no live telemetry';

/** Compact capability line for one tool, e.g. "tokens: exact · context: unavailable". */
export function capabilitySummary(capabilities: AdapterCapabilities | null): string {
  if (!capabilities) return 'capabilities unknown';
  const tokens = capabilities.tokenTotals ? 'exact' : 'unavailable';
  const context = capabilities.contextCapacity ? 'available' : 'unavailable';
  const content = capabilities.messageContents ? 'available' : 'unavailable';
  return `tokens: ${tokens} · context: ${context} · content: ${content}`;
}

export function deviceCountLabel(count: number | null): string {
  if (count === null) return 'Device count available on the host PC';
  return `${count} device${count === 1 ? '' : 's'}`;
}

/** Chip for the real socket state, never inferred from the saved setting. */
export function listenerChip(listener: ListenerStatus | undefined): { status: AgentStatus; label: string } | null {
  if (!listener) return null;
  switch (listener.state) {
    case 'listening': return { status: 'active', label: 'Listening' };
    case 'failed': return { status: 'failed', label: listener.error ? `Failed (${listener.error})` : 'Failed' };
    case 'off': return { status: 'idle', label: 'Off' };
  }
}

/** URL the tablet must open when the LAN listener is actually bound. */
export function listenerAddress(listener: ListenerStatus | undefined): string | null {
  if (!listener || listener.state !== 'listening' || listener.address === null || listener.port === null) return null;
  const host = listener.address.includes(':') ? `[${listener.address}]` : listener.address;
  return `${listener.protocol}://${host}:${listener.port}`;
}

/**
 * Applies a periodic listener refresh without rolling back saved settings: only
 * host-derived network fields move, so a delayed poll cannot revert a save.
 */
export function mergeNetworkSnapshot(latest: SettingsResponse, refreshed: SettingsResponse): SettingsResponse {
  const merged: SettingsResponse = {
    ...latest,
    lanInterfaces: refreshed.lanInterfaces,
    lanLastAddress: refreshed.lanLastAddress,
  };
  if (refreshed.automaticLanAddress !== undefined) merged.automaticLanAddress = refreshed.automaticLanAddress;
  if (refreshed.lanResolvable !== undefined) merged.lanResolvable = refreshed.lanResolvable;
  if (refreshed.restartRequired !== undefined) merged.restartRequired = refreshed.restartRequired;
  if (refreshed.listeners !== undefined) merged.listeners = refreshed.listeners;
  if (refreshed.networkProfiles !== undefined) merged.networkProfiles = refreshed.networkProfiles;
  return merged;
}

/** Troubleshooting only when a real listener state is known and cannot be reached. */
export function needsLanTroubleshooting(
  lanEnabled: boolean,
  lan: ListenerStatus | undefined,
  profile: NetworkProfile | undefined,
): boolean {
  if (!lanEnabled || lan === undefined) return false;
  return lan.state !== 'listening' || profile?.category === 'Public';
}

export function formatTimestamp(value: Timestamp | null): string {
  if (!value) return 'Unknown';
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toLocaleString() : 'Unknown';
}

export function remainingSeconds(expiresAt: Timestamp, now = Date.now()): number | null {
  const parsed = Date.parse(expiresAt);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, Math.round((parsed - now) / 1000));
}

export function formatCountdown(seconds: number | null): string {
  if (seconds === null) return 'Expiry unknown';
  if (seconds <= 0) return 'Expired';
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return minutes > 0 ? `${minutes}m ${String(rest).padStart(2, '0')}s` : `${rest}s`;
}

export interface SelectOption {
  value: string;
  label: string;
}

const AGENT_ROLE_LABELS: Readonly<Record<AgentRole, string>> = {
  orchestrator: 'Orchestrator',
  worker: 'Worker',
  reviewer: 'Reviewer',
  none: 'None',
};

/** Derived from the contract values so a label can never drift into a host 400. */
export const AGENT_ROLE_OPTIONS: readonly SelectOption[] = AGENT_ROLE_VALUES.map((value) => ({
  value,
  label: AGENT_ROLE_LABELS[value],
}));

/** Saves one integration role without dropping the roles of the other tools. */
export function agentRolePatch(
  settings: DashboardSettings,
  integrationId: string,
  role: AgentRole,
): UpdateSettingsRequest {
  return { agentRoles: { ...(settings.agentRoles ?? {}), [integrationId]: role } };
}

const AUTO_DELETE_OPTIONS: readonly SelectOption[] = [
  { value: 'session', label: 'When the WorkSession ends' },
  { value: '1', label: 'After 1 hour' },
  { value: '24', label: 'After 24 hours' },
  { value: '168', label: 'After 7 days' },
];

const MAX_STORAGE_MB = [16, 64, 256, 1024] as const;

function formatStorageMB(size: number): string {
  return size >= 1024 && size % 1024 === 0 ? `${size / 1024} GB` : `${size} MB`;
}

/**
 * Fixed options plus the stored value when it is outside the list, so a host
 * value such as 48 hours never renders an empty select.
 */
export function autoDeleteOptions(autoDeleteHours: number | null): readonly SelectOption[] {
  if (autoDeleteHours === null) return AUTO_DELETE_OPTIONS;
  const value = String(autoDeleteHours);
  if (AUTO_DELETE_OPTIONS.some((option) => option.value === value)) return AUTO_DELETE_OPTIONS;
  return [...AUTO_DELETE_OPTIONS, { value, label: `After ${autoDeleteHours} hour${autoDeleteHours === 1 ? '' : 's'}` }];
}

/** Fixed storage presets plus the stored size when it is not one of them. */
export function maxStorageOptions(maxContentMB: number): readonly SelectOption[] {
  const options: readonly SelectOption[] = MAX_STORAGE_MB.map((size) => ({
    value: String(size),
    label: formatStorageMB(size),
  }));
  if (!Number.isInteger(maxContentMB) || maxContentMB <= 0) return options;
  const value = String(maxContentMB);
  if (options.some((option) => option.value === value)) return options;
  return [...options, { value, label: formatStorageMB(maxContentMB) }];
}

export const WORK_SESSION_STATUS_LABEL: Readonly<Record<WorkSession['status'], string>> = {
  active: 'Active',
  closing: 'Closing',
  closed: 'Closed',
};

/** Human label for the raw WorkSession status enum. */
export function workSessionStatusLabel(status: WorkSession['status']): string {
  return WORK_SESSION_STATUS_LABEL[status];
}

export const PAIRING_QR_TARGET_PX = 300;
const PAIRING_QR_MARGIN = 4;

/**
 * Integer module scaling: the SVG gets a width that is an exact multiple of its
 * module grid, so a white card can render it without resampling blur.
 */
export function pairingQrWidth(pairingUrl: string, targetPx = PAIRING_QR_TARGET_PX): number {
  const modules = QRCode.create(pairingUrl, { errorCorrectionLevel: 'M' }).modules.size + PAIRING_QR_MARGIN * 2;
  const scale = Math.max(1, Math.floor(targetPx / modules));
  return modules * scale;
}

/** Pairing QR: dark modules on a white card with a four-module quiet zone. */
export async function renderPairingQr(pairingUrl: string, targetPx = PAIRING_QR_TARGET_PX): Promise<string> {
  return QRCode.toString(pairingUrl, {
    type: 'svg',
    margin: PAIRING_QR_MARGIN,
    width: pairingQrWidth(pairingUrl, targetPx),
    errorCorrectionLevel: 'M',
    color: { dark: '#111111', light: '#FFFFFF' },
  });
}

export function requiresCaptureConfirmation(current: boolean, next: boolean): boolean {
  return current !== next;
}

export const DEVICE_LABEL_MAX_LENGTH = 40;
export const DEVICE_LABEL_MESSAGE = 'Device label must be 1-40 characters';

/** Returns the first validation message, or null when the label may be saved. */
export function validateDeviceLabel(label: string): string | null {
  const trimmed = label.trim();
  if (trimmed.length < 1 || trimmed.length > DEVICE_LABEL_MAX_LENGTH || /[\u0000-\u001f\u007f]/.test(label)) {
    return DEVICE_LABEL_MESSAGE;
  }
  return null;
}

/** Device tokens are rotated on this cadence; the dashboard rotates its own credential automatically. */
export { TOKEN_ROTATION_INTERVAL_MS };

/**
 * True when a device's current token has reached the 30-day rotation limit.
 * Older host files have no tokenIssuedAt, so pairing time is the best evidence.
 */
export function tokenRotationDue(device: PairedDeviceSummary, now = Date.now()): boolean {
  const issuedAt = device.tokenIssuedAt ?? device.createdAt;
  const parsed = Date.parse(issuedAt);
  return Number.isFinite(parsed) && now - parsed >= TOKEN_ROTATION_INTERVAL_MS;
}

export function devicesDueForRotation(
  devices: readonly PairedDeviceSummary[],
  now = Date.now(),
): PairedDeviceSummary[] {
  return devices.filter((device) => tokenRotationDue(device, now));
}

/**
 * Operator-facing explanation for the host's paired-devices list. A paired device
 * rotates its own credential automatically; the host cannot deliver a one-time
 * replacement to another device, so a due remote token stays operator-driven.
 */
export function rotationDueNotice(
  devices: readonly PairedDeviceSummary[],
  now = Date.now(),
): string | null {
  const due = devicesDueForRotation(devices, now);
  if (due.length === 0) return null;
  const names = due.map((device) => device.name || 'A device').join(', ');
  return due.length === 1
    ? `${names} reached the 30-day token rotation limit. Rotate it explicitly and configure the device with the new token.`
    : `${due.length} devices (${names}) reached the 30-day token rotation limit. Rotate each one explicitly and configure the device with its new token.`;
}

/** Revocation always runs from the confirmation dialog, never from the row button itself. */
export async function confirmRevoke(
  target: PairedDeviceSummary | null,
  revoke: (deviceId: string) => Promise<void>,
): Promise<boolean> {
  if (!target) return false;
  await revoke(target.deviceId);
  return true;
}

export interface RevokeFlowState {
  target: PairedDeviceSummary | null;
  revoking: boolean;
  error: string | null;
  notice: string | null;
}

export type RevokeFlowAction =
  | { type: 'request'; device: PairedDeviceSummary }
  | { type: 'confirm' }
  | { type: 'success'; device: PairedDeviceSummary }
  | { type: 'failure'; message: string }
  | { type: 'close' };

export const IDLE_REVOKE_FLOW: RevokeFlowState = { target: null, revoking: false, error: null, notice: null };

/**
 * Row click handler: it only selects the device so the dialog can open. The
 * revoke API is never reachable from this handler.
 */
export function requestRevoke(
  dispatch: (action: RevokeFlowAction) => void,
  device: PairedDeviceSummary,
): void {
  dispatch({ type: 'request', device });
}

/**
 * Selecting a row only opens the confirmation dialog; the revoke API is never
 * reachable from the 'request' transition.
 */
export function reduceRevokeFlow(state: RevokeFlowState, action: RevokeFlowAction): RevokeFlowState {
  switch (action.type) {
    case 'request':
      return { target: action.device, revoking: false, error: null, notice: null };
    case 'confirm':
      if (state.target === null || state.revoking) return state;
      return { ...state, revoking: true, error: null };
    case 'success':
      return { target: null, revoking: false, error: null, notice: `${action.device.name || 'The device'} was revoked.` };
    case 'failure':
      return { ...state, revoking: false, error: action.message };
    case 'close':
      return state.revoking ? state : { ...state, target: null, error: null };
  }
}

export interface RotateFlowState {
  target: PairedDeviceSummary | null;
  rotating: boolean;
  error: string | null;
  /** One-time replacement returned by the host; shown once and never persisted here. */
  token: string | null;
}

export type RotateFlowAction =
  | { type: 'request'; device: PairedDeviceSummary }
  | { type: 'confirm' }
  | { type: 'success'; deviceToken: string }
  | { type: 'failure'; message: string }
  | { type: 'close' };

export const IDLE_ROTATE_FLOW: RotateFlowState = { target: null, rotating: false, error: null, token: null };

/** Opens the confirmation dialog; rotation never starts from the row button itself. */
export function requestRotate(
  dispatch: (action: RotateFlowAction) => void,
  device: PairedDeviceSummary,
): void {
  dispatch({ type: 'request', device });
}

/**
 * The token stays attached to the dialog so the operator sees the one-time
 * replacement. Closing after success discards it, because it cannot be recovered.
 */
export function reduceRotateFlow(state: RotateFlowState, action: RotateFlowAction): RotateFlowState {
  switch (action.type) {
    case 'request':
      return { target: action.device, rotating: false, error: null, token: null };
    case 'confirm':
      if (state.target === null || state.rotating) return state;
      return { ...state, rotating: true, error: null };
    case 'success':
      return { ...state, rotating: false, error: null, token: action.deviceToken };
    case 'failure':
      return { ...state, rotating: false, error: action.message };
    case 'close':
      return state.rotating ? state : IDLE_ROTATE_FLOW;
  }
}

export function elapsedMs(startedAt: Timestamp | null, now = Date.now()): number | null {
  if (!startedAt) return null;
  const parsed = Date.parse(startedAt);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, now - parsed);
}

export const WIZARD_STEPS = ['detect', 'monitor', 'pair', 'done'] as const;
export type WizardStep = (typeof WIZARD_STEPS)[number];

export const WIZARD_STEP_LABELS: Readonly<Record<WizardStep, string>> = {
  detect: 'Detect tools',
  monitor: 'Choose what to monitor',
  pair: 'Pair tablet',
  done: 'Done',
};

export function wizardStepIndex(step: WizardStep): number {
  const index = WIZARD_STEPS.indexOf(step);
  return index < 0 ? 0 : index;
}

export function nextWizardStep(step: WizardStep): WizardStep {
  return WIZARD_STEPS[Math.min(WIZARD_STEPS.length - 1, wizardStepIndex(step) + 1)] ?? 'done';
}

export function previousWizardStep(step: WizardStep): WizardStep {
  return WIZARD_STEPS[Math.max(0, wizardStepIndex(step) - 1)] ?? 'detect';
}

export function wizardProgress(step: WizardStep): string {
  return `Step ${wizardStepIndex(step) + 1} of ${WIZARD_STEPS.length}`;
}

export interface SetupVisibilityInput {
  setupRequested: boolean;
  setupDone: boolean;
  /** True once the integration list has been loaded (successfully or not). */
  ready: boolean;
  enabledIntegrations: number;
  agentCount: number;
  /** Snapshot mode; demo data never opens the wizard on its own. */
  mode: 'demo' | 'live' | null;
}

/**
 * First run: no enabled tool and no agents yet, unless the user asked for the
 * wizard explicitly. Demo snapshots never auto-open it because their fixtures
 * are not a real installation.
 */
export function shouldAutoOpenSetup(input: SetupVisibilityInput): boolean {
  if (input.setupRequested) return true;
  if (input.mode === 'demo') return false;
  if (!input.ready) return false;
  return !input.setupDone && input.enabledIntegrations === 0 && input.agentCount === 0;
}

function newestTimestamp(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}
