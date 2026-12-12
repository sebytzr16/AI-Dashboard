import type { ConversationPage } from './adapter.js';
import type { Id, SCHEMA_VERSION, Timestamp } from './common.js';
import type { Connection, DashboardPanel, OverviewPanelCount, Project, ToolIntegration, WorkSession } from './entities.js';
import type { AdapterHealthPayload, NormalizedEvent } from './events.js';
import type { StreamCursor, StreamGap, StreamWindow } from './protocol.js';
import type { DashboardSnapshot, MetricRollup, MetricSample, MetricScope } from './snapshot.js';

export interface ApiError { code: string; message: string }
export interface DiscoveryPin { installId: string; discoveryKey: string }
export interface HealthResponse {
  status: 'ok' | 'degraded';
  version: string;
  schemaVersion: typeof SCHEMA_VERSION;
  /** Host process start time, captured once at startup; absent on older hosts. */
  startedAt?: Timestamp;
  /** Whole seconds the host process has been running; absent on older hosts. */
  uptimeSeconds?: number;
  installId?: string;
  discoverySignature?: string;
  /** Startup configuration problems replaced with safe defaults; absent when the config is valid. */
  configWarnings?: readonly string[];
}
export interface CapabilitiesResponse {
  mode: 'demo' | 'live';
  /** Whether this host startup configured a LAN listener. */
  lan: boolean;
  secureChat: boolean;
  resourceSampling: boolean;
  aggregateHistory: boolean;
}
/** Host-side discovery result for one integration. Absolute paths never leave the host. */
export interface IntegrationDetectionView {
  integrationId: Id;
  found: boolean;
  lastSeen: Timestamp | null;
  /** Version the tool reports in its own local logs, or null when unknown. */
  observedVersion?: string | null;
  reason?: string;
}
export type IntegrationDiscoveryState = 'ok' | 'degraded' | 'unsupported';
export interface IntegrationsResponse {
  integrations: readonly ToolIntegration[];
  connections: readonly Connection[];
  detected: readonly IntegrationDetectionView[];
  health: Readonly<Record<Id, AdapterHealthPayload>>;
  discovery: IntegrationDiscoveryState;
  /**
   * Read-only, machine-independent source hints per integration, with the host's
   * home directory collapsed to `~`. Absolute paths stay on the host; a tool the
   * host cannot resolve to an approved relative root is simply absent.
   */
  sourceRoots?: Readonly<Record<Id, string>>;
}
export interface ConnectIntegrationRequest {
  integrationId: Id;
  label?: string;
  approved: true;
  /** False disables an integration without starting an adapter. Defaults to true. */
  enabled?: boolean;
  setupReference?: string;
}
export interface ConnectIntegrationResponse { connection: Connection }
export interface ProjectsResponse { projects: readonly Project[] }
export interface CurrentWorkSessionResponse { workSession: WorkSession | null }
export interface StartWorkSessionRequest { captureContent?: boolean; retainAnonymousAggregates?: boolean }
export interface StartWorkSessionResponse { workSession: WorkSession }
/** Explicit confirmation bound to the exact session displayed in the confirmation dialog. */
export interface EndWorkSessionRequest { workSessionId: Id; confirm: 'DELETE' }
export interface EndWorkSessionResponse { workSessionId: Id; closedAt: Timestamp; retainedAnonymousAggregates: boolean }
export type SnapshotResponse = DashboardSnapshot;
/** REST encodes lastHostSequence as cursor and workSessionId as its own query parameter. */
export type EventsQuery = StreamCursor & { limit?: number };
export type EventsResponse =
  | ({ kind: 'events'; events: readonly NormalizedEvent[]; hasMore: boolean } & StreamWindow)
  | ({ kind: 'gap' } & StreamGap);
export interface MetricsQuery { scope?: MetricScope; since?: Timestamp; limit?: number }
export interface MetricsResponse { rollups: readonly MetricRollup[]; samples: readonly MetricSample[] }
export interface ConversationParams { id: Id }
export interface ConversationQuery { cursor?: string; limit?: number }
export type ConversationResponse = ConversationPage & { reason?: string };

export const REDUCED_MOTION_VALUES = ['system', 'reduce', 'no-preference'] as const;
export type ReducedMotionPreference = (typeof REDUCED_MOTION_VALUES)[number];

export const THEME_VALUES = ['dark'] as const;
export type Theme = (typeof THEME_VALUES)[number];

export const AGENT_ROLE_VALUES = ['orchestrator', 'worker', 'reviewer', 'none'] as const;
export type AgentRole = (typeof AGENT_ROLE_VALUES)[number];

/**
 * Default card role for each catalog integration; any other integration is
 * `none`. Roles are keyed on the catalog id the host publishes, so hosts and the
 * dashboard share one source of truth.
 */
export const DEFAULT_AGENT_ROLES: Readonly<Record<string, AgentRole>> = {
  claude: 'orchestrator',
  codex: 'worker',
  opencode: 'worker',
};

/** Adapter ids that differ from the catalog integration id they report as. */
const ADAPTER_INTEGRATION_ALIASES: Readonly<Record<string, Id>> = {
  'claude-code': 'claude',
};

/** Resolve an adapter id to the catalog integration id settings and roles are keyed on. */
export function catalogIntegrationId(integrationId: Id): Id {
  return Object.hasOwn(ADAPTER_INTEGRATION_ALIASES, integrationId)
    ? ADAPTER_INTEGRATION_ALIASES[integrationId]!
    : integrationId;
}

export interface NotificationSettings {
  agentErrors: boolean;
  stalled: boolean;
  taskCompleted: boolean;
  contextWarnings: boolean;
  budgetAlerts: boolean;
  sound: boolean;
  /**
   * Opt-in browser notification for an AttentionRequest. Off by default and
   * absent from settings persisted before this option existed.
   */
  attentionRequests?: boolean;
}

export interface ThresholdSettings {
  /** Minutes without observed output before a running agent may be flagged. */
  stallMinutes: number;
  /** Context usage percentage that raises a warning. */
  contextWarnPct: number;
}

/** Complete persisted settings document. Contains no secrets, prompts or credentials. */
export interface DashboardSettings {
  lanEnabled: boolean;
  /**
   * Interface name chosen for the LAN listener (`os.networkInterfaces()` key),
   * or null for Automatic. An address would silently stop matching after DHCP
   * assigns a new one, so the name is the saved choice.
   */
  lanInterface: string | null;
  /** Last private address observed for the chosen interface; server-derived, read-only. */
  lanLastAddress: string | null;
  port: number;
  allowLoopbackWithoutToken: boolean;
  privacyMode: boolean;
  hideProjectNames: boolean;
  maskCode: boolean;
  captureContent: boolean;
  retainAnonymousAggregates: boolean;
  /** Days of opted-in anonymous aggregate history to keep. Defaults to 14. */
  aggregateRetentionDays: number;
  autoDeleteHours: number | null;
  maxContentMB: number;
  theme: Theme;
  reducedMotion: ReducedMotionPreference;
  notifications: NotificationSettings;
  thresholds: ThresholdSettings;
  panels: readonly DashboardPanel[];
  /** How many live overview cards to show: 4, 6 or 8. Defaults to 4. */
  overviewPanelCount: OverviewPanelCount;
  resourceSampling: boolean;
  alertSound: boolean;
  suppressedAlertRules: readonly Id[];
  /** Role shown on agent cards, keyed by integration id. Other integrations default to `none`. */
  agentRoles: Record<string, AgentRole>;
}
export type LanListenerState = 'listening' | 'failed' | 'off';

/** Truthful runtime state of one socket listener; never inferred from settings. */
export interface ListenerStatus {
  kind: 'loopback' | 'lan';
  address: string | null;
  port: number | null;
  protocol: 'http' | 'https';
  state: LanListenerState;
  /** Socket error code such as EADDRNOTAVAIL, EADDRINUSE or EACCES when failed. */
  error: string | null;
  /** Interface name saved in settings (null for Automatic), not the address. */
  savedInterface: string | null;
  /** Interface name the listener actually bound, or null when it is not listening. */
  appliedInterface: string | null;
  /** Address the listener actually bound, or null when it is not listening. */
  appliedAddress: string | null;
  /** When the watcher rebound the LAN listener after an address change. */
  lastAddressChange: Timestamp | null;
}

export type NetworkCategory = 'Public' | 'Private' | 'DomainAuthenticated' | 'Unknown';
export interface NetworkProfile {
  interfaceAlias: string;
  category: NetworkCategory;
}

export type SettingsResponse = DashboardSettings & {
  lanInterfaces: readonly { name: string; address: string; family: 'IPv4' | 'IPv6'; virtual?: boolean }[];
  /** Whether the saved interface choice currently resolves to an address, even with LAN disabled. */
  lanResolvable?: boolean;
  /** Address Automatic would choose, even when a manual interface is saved. */
  automaticLanAddress?: string | null;
  /** Saved listener settings differ from the settings loaded at host startup. */
  restartRequired?: boolean;
  /** Live listener truth for the loopback and LAN sockets. */
  listeners?: readonly ListenerStatus[];
  /** Read-only Windows network categories; empty or absent when unavailable. */
  networkProfiles?: readonly NetworkProfile[];
};
/** Clients never write server-derived LAN metadata such as the last observed address. */
export type UpdateSettingsRequest = Partial<Omit<DashboardSettings, 'lanLastAddress'>>;
export interface PairBeginRequest { label?: string }
/** The host displays the six-digit code separately from the pairing URL. */
export interface PairBeginResponse { code: string; pairingUrl: string; expiresAt: Timestamp }
/** The URL fragment credential and the six-digit code displayed on the host. */
export interface PairCompleteRequest { code: string; confirmationCode: string; deviceName: string }
export interface PairCompleteResponse {
  deviceId: Id;
  deviceToken: string;
  discovery?: DiscoveryPin;
  confirmationRequired?: true;
}
export interface PairRevokeRequest { deviceId: Id }
export interface PairRevokeResponse { deviceId: Id; revoked: true }
export interface PairedDeviceSummary {
  deviceId: Id;
  name: string;
  createdAt: Timestamp;
  /** When the current device token was issued; absent on older host files. */
  tokenIssuedAt?: Timestamp;
  lastSeen: Timestamp | null;
  model?: string | null;
  lastAddress?: string | null;
}
export interface PairDevicesResponse { devices: readonly PairedDeviceSummary[] }
export interface PairDeviceRenameRequest { label: string }
export interface PairDeviceRenameResponse { device: PairedDeviceSummary }
export interface RotateDeviceResponse { deviceId: Id; deviceToken: string }

/** Every REST response body the host can return. Keeps clients exhaustive. */
export type RestResponse =
  | HealthResponse
  | CapabilitiesResponse
  | IntegrationsResponse
  | ConnectIntegrationResponse
  | ProjectsResponse
  | CurrentWorkSessionResponse
  | StartWorkSessionResponse
  | EndWorkSessionResponse
  | SnapshotResponse
  | EventsResponse
  | MetricsResponse
  | ConversationResponse
  | SettingsResponse
  | PairBeginResponse
  | PairCompleteResponse
  | PairRevokeResponse
  | PairDevicesResponse
  | RotateDeviceResponse
  | ApiError;
