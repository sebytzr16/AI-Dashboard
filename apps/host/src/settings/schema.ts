import type {
  AgentRole, DashboardPanel, DashboardSettings, Id, NotificationSettings, PanelTarget, ThresholdSettings,
} from '@aidash/contracts';
import {
  AGENT_ROLE_VALUES, DEFAULT_AGENT_ROLES, DEFAULT_OVERVIEW_PANEL_COUNT, OVERVIEW_PANEL_COUNTS, PANEL_SLOT_VALUES,
  PANEL_TARGET_KINDS, REDUCED_MOTION_VALUES, catalogIntegrationId,
} from '@aidash/contracts';
import type { OverviewPanelCount, ReducedMotionPreference } from '@aidash/contracts';
import { isIP } from 'node:net';
import { isLanAddress } from './LanInterfaces.js';

export { REDUCED_MOTION_VALUES } from '@aidash/contracts';
export type { NotificationSettings, ReducedMotionPreference, ThresholdSettings } from '@aidash/contracts';

/**
 * Persisted host settings. The contract is the single source of truth; the host
 * keeps the legacy alias name for its internal call sites.
 */
export type HostSettings = DashboardSettings;

export function defaultSettings(): HostSettings {
  return {
    lanEnabled: false,
    lanInterface: null,
    lanLastAddress: null,
    port: 4317,
    allowLoopbackWithoutToken: true,
    privacyMode: false,
    hideProjectNames: false,
    maskCode: true,
    captureContent: false,
    retainAnonymousAggregates: false,
    aggregateRetentionDays: 14,
    autoDeleteHours: null,
    maxContentMB: 64,
    theme: 'dark',
    reducedMotion: 'system',
    notifications: {
      agentErrors: true,
      stalled: true,
      taskCompleted: true,
      contextWarnings: true,
      budgetAlerts: true,
      sound: false,
      attentionRequests: false,
    },
    thresholds: { stallMinutes: 5, contextWarnPct: 85 },
    panels: [],
    overviewPanelCount: DEFAULT_OVERVIEW_PANEL_COUNT,
    resourceSampling: false,
    alertSound: false,
    suppressedAlertRules: [],
    agentRoles: { ...DEFAULT_AGENT_ROLES },
  };
}

/** Error raised for invalid user input; routes translate it to HTTP 400. */
export class SettingsValidationError extends Error {
  readonly code = 'invalid_settings';
  readonly statusCode = 400;
  constructor(readonly field: string, message: string) {
    super(message);
    this.name = 'SettingsValidationError';
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(field: string, message: string): never {
  throw new SettingsValidationError(field, message);
}

function readBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') fail(field, `${field} must be a boolean`);
  return value;
}

function readInteger(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    fail(field, `${field} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function readFiniteNumber(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    fail(field, `${field} must be a number between ${min} and ${max}`);
  }
  return value;
}

function readLabel(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string') fail(field, `${field} must be a string`);
  const text = value.trim();
  if (text.length === 0 || text.length > maxLength || /[\u0000-\u001f\u007f]/.test(text)) {
    fail(field, `${field} must be 1-${maxLength} characters without control characters`);
  }
  return text;
}

const PANEL_KEYS = new Set(['id', 'slot', 'title', 'target']);
const PANEL_TARGET_KIND_SET = new Set<string>(PANEL_TARGET_KINDS);
const MAX_PANELS = PANEL_SLOT_VALUES.length;
const OVERVIEW_PANEL_COUNT_SET = new Set<number>(OVERVIEW_PANEL_COUNTS);

function readOverviewPanelCount(value: unknown): OverviewPanelCount {
  if (typeof value !== 'number' || !OVERVIEW_PANEL_COUNT_SET.has(value)) {
    fail('overviewPanelCount', `overviewPanelCount must be one of ${OVERVIEW_PANEL_COUNTS.join(', ')}`);
  }
  return value as OverviewPanelCount;
}

function readPanelTarget(value: unknown, field: string): PanelTarget | null {
  if (value === null) return null;
  if (!isPlainObject(value)) fail(field, `${field} must be null or a panel target`);
  for (const key of Object.keys(value)) {
    if (key !== 'kind' && key !== 'id') fail(field, `${field} has an unknown key "${key}"`);
  }
  if (typeof value.kind !== 'string' || !PANEL_TARGET_KIND_SET.has(value.kind)) {
    fail(`${field}.kind`, `${field}.kind is not a supported panel target`);
  }
  const id = readLabel(value.id, `${field}.id`, 128);
  return { kind: value.kind as PanelTarget['kind'], id };
}

function readPanels(value: unknown): DashboardPanel[] {
  if (!Array.isArray(value)) fail('panels', 'panels must be an array');
  if (value.length > MAX_PANELS) fail('panels', `panels may contain at most ${MAX_PANELS} entries`);
  const seenIds = new Set<string>();
  const seenSlots = new Set<number>();
  return value.map((entry, index) => {
    const field = `panels[${index}]`;
    if (!isPlainObject(entry)) fail(field, `${field} must be an object`);
    for (const key of Object.keys(entry)) {
      if (!PANEL_KEYS.has(key)) fail(field, `${field} has an unknown key "${key}"`);
    }
    const id = readLabel(entry.id, `${field}.id`, 64);
    if (seenIds.has(id)) fail(field, `${field}.id is duplicated`);
    seenIds.add(id);
    const slot = readInteger(entry.slot, `${field}.slot`, 1, MAX_PANELS);
    if (seenSlots.has(slot)) fail(field, `${field}.slot is duplicated`);
    seenSlots.add(slot);
    const panel: DashboardPanel = { id, slot: slot as DashboardPanel['slot'], target: readPanelTarget(entry.target, `${field}.target`) };
    if (entry.title !== undefined) panel.title = readLabel(entry.title, `${field}.title`, 80);
    return panel;
  });
}

function readNotifications(value: unknown): NotificationSettings {
  if (!isPlainObject(value)) fail('notifications', 'notifications must be an object');
  const known = new Set(['agentErrors', 'stalled', 'taskCompleted', 'contextWarnings', 'budgetAlerts', 'sound', 'attentionRequests']);
  for (const key of Object.keys(value)) {
    if (!known.has(key)) fail('notifications', `notifications has an unknown key "${key}"`);
  }
  return {
    agentErrors: readBoolean(value.agentErrors, 'notifications.agentErrors'),
    stalled: readBoolean(value.stalled, 'notifications.stalled'),
    taskCompleted: readBoolean(value.taskCompleted, 'notifications.taskCompleted'),
    contextWarnings: readBoolean(value.contextWarnings, 'notifications.contextWarnings'),
    budgetAlerts: readBoolean(value.budgetAlerts, 'notifications.budgetAlerts'),
    sound: readBoolean(value.sound, 'notifications.sound'),
    // Absent in settings persisted before this option existed; default off.
    attentionRequests: value.attentionRequests === undefined
      ? false
      : readBoolean(value.attentionRequests, 'notifications.attentionRequests'),
  };
}

function readThresholds(value: unknown): ThresholdSettings {
  if (!isPlainObject(value)) fail('thresholds', 'thresholds must be an object');
  for (const key of Object.keys(value)) {
    if (key !== 'stallMinutes' && key !== 'contextWarnPct') {
      fail('thresholds', `thresholds has an unknown key "${key}"`);
    }
  }
  return {
    stallMinutes: readInteger(value.stallMinutes, 'thresholds.stallMinutes', 1, 1440),
    contextWarnPct: readFiniteNumber(value.contextWarnPct, 'thresholds.contextWarnPct', 1, 100),
  };
}

const AGENT_ROLE_SET = new Set<string>(AGENT_ROLE_VALUES);

/** Integration ids are adapter-defined; they are bounded, not restricted to a catalog. */
function readAgentRoles(value: unknown): Record<string, AgentRole> {
  if (!isPlainObject(value)) fail('agentRoles', 'agentRoles must be an object');
  const entries = Object.entries(value);
  if (entries.length > 64) fail('agentRoles', 'agentRoles may contain at most 64 entries');
  const roles: Record<string, AgentRole> = {};
  const seen = new Set<string>();
  for (const [integrationId, role] of entries) {
    if (integrationId.length === 0 || integrationId.length > 64 || /[\u0000-\u001f\u007f]/.test(integrationId)) {
      fail('agentRoles', 'agentRoles keys must be 1-64 characters without control characters');
    }
    if (typeof role !== 'string' || !AGENT_ROLE_SET.has(role)) {
      fail(`agentRoles.${integrationId}`, `agentRoles values must be one of ${AGENT_ROLE_VALUES.join(', ')}`);
    }
    // Stored roles use the catalog id the host publishes, never the adapter id.
    const catalogId = catalogIntegrationId(integrationId);
    // Two spellings of one integration would resolve last-wins without telling anyone.
    if (seen.has(catalogId)) {
      fail(`agentRoles.${integrationId}`, `agentRoles defines ${catalogId} more than once`);
    }
    seen.add(catalogId);
    roles[catalogId] = role as AgentRole;
  }
  return roles;
}

/**
 * Strictly validate a partial settings patch. Unknown keys, wrong types and
 * out-of-range values are rejected instead of being merged or coerced.
 */
export function validateSettingsPatch(value: unknown): Partial<HostSettings> {
  if (!isPlainObject(value)) fail('body', 'Settings body must be a JSON object');
  const patch: Partial<HostSettings> = {};
  for (const key of Object.keys(value)) {
    const fieldValue = value[key];
    switch (key) {
      case 'lanEnabled': patch.lanEnabled = readBoolean(fieldValue, key); break;
      case 'lanInterface': {
        if (fieldValue === null) {
          patch.lanInterface = null;
          break;
        }
        // The saved choice is an interface name; a legacy private address is
        // accepted and mapped to its interface name by SettingsService.
        const text = readLabel(fieldValue, key, 128);
        // Dotted quads and real IP literals are addresses, not interface names.
        // Other names may contain a colon and still be valid adapter names.
        const looksLikeAddress = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(text) || isIP(text) !== 0;
        if (looksLikeAddress && !isLanAddress(text)) {
          fail(key, 'A saved LAN interface must be an interface name or a private LAN address');
        }
        patch.lanInterface = text;
        break;
      }
      case 'port': patch.port = readInteger(fieldValue, key, 1, 65535); break;
      case 'allowLoopbackWithoutToken': patch.allowLoopbackWithoutToken = readBoolean(fieldValue, key); break;
      case 'privacyMode': patch.privacyMode = readBoolean(fieldValue, key); break;
      case 'hideProjectNames': patch.hideProjectNames = readBoolean(fieldValue, key); break;
      case 'maskCode': patch.maskCode = readBoolean(fieldValue, key); break;
      case 'captureContent': patch.captureContent = readBoolean(fieldValue, key); break;
      case 'retainAnonymousAggregates': patch.retainAnonymousAggregates = readBoolean(fieldValue, key); break;
      case 'aggregateRetentionDays':
        patch.aggregateRetentionDays = readInteger(fieldValue, key, 1, 365);
        break;
      case 'autoDeleteHours':
        patch.autoDeleteHours = fieldValue === null ? null : readInteger(fieldValue, key, 1, 8760);
        break;
      case 'maxContentMB': patch.maxContentMB = readInteger(fieldValue, key, 1, 4096); break;
      case 'theme':
        if (fieldValue !== 'dark') fail(key, 'theme must be "dark"');
        patch.theme = 'dark';
        break;
      case 'reducedMotion':
        if (typeof fieldValue !== 'string' || !(REDUCED_MOTION_VALUES as readonly string[]).includes(fieldValue)) {
          fail(key, `reducedMotion must be one of ${REDUCED_MOTION_VALUES.join(', ')}`);
        }
        patch.reducedMotion = fieldValue as ReducedMotionPreference;
        break;
      case 'notifications': patch.notifications = readNotifications(fieldValue); break;
      case 'thresholds': patch.thresholds = readThresholds(fieldValue); break;
      case 'panels': patch.panels = readPanels(fieldValue); break;
      case 'overviewPanelCount': patch.overviewPanelCount = readOverviewPanelCount(fieldValue); break;
      case 'resourceSampling': patch.resourceSampling = readBoolean(fieldValue, key); break;
      case 'alertSound': patch.alertSound = readBoolean(fieldValue, key); break;
      case 'suppressedAlertRules': {
        if (!Array.isArray(fieldValue)) fail(key, 'suppressedAlertRules must be an array');
        if (fieldValue.length > 64) fail(key, 'suppressedAlertRules may contain at most 64 entries');
        const rules: Id[] = fieldValue.map((entry, index) => readLabel(entry, `suppressedAlertRules[${index}]`, 64));
        if (new Set(rules).size !== rules.length) fail(key, 'suppressedAlertRules must not contain duplicates');
        patch.suppressedAlertRules = rules;
        break;
      }
      case 'agentRoles': patch.agentRoles = readAgentRoles(fieldValue); break;
      default:
        fail(key, `Unknown setting "${key.length > 64 ? `${key.slice(0, 64)}...` : key}"`);
    }
  }
  return patch;
}

export interface PersistedSettingsOptions {
  /** Called when the whole document is unusable (valid JSON but not an object). */
  onUnusableDocument?: () => void;
}

/**
 * Rebuild a complete settings object from persisted data, defaulting bad fields.
 * Every field that cannot be used is reported through `warnings` so startup can
 * surface it instead of silently discarding a user's configuration.
 */
export function sanitizePersistedSettings(
  value: unknown,
  warnings?: string[],
  options: PersistedSettingsOptions = {},
): HostSettings {
  const settings = defaultSettings();
  if (!isPlainObject(value)) {
    options.onUnusableDocument?.();
    warnings?.push('settings.json must contain a JSON object; using defaults');
    return settings;
  }
  for (const key of Object.keys(value)) {
    // Server-derived metadata is never accepted from a client PATCH, but it is
    // restored from the persisted document so the last observation survives.
    if (key === 'lanLastAddress') {
      const address = value[key];
      if (typeof address === 'string' && isLanAddress(address)) settings.lanLastAddress = address;
      else warnings?.push('settings.json: lanLastAddress is not a private LAN address; ignoring it');
      continue;
    }
    try {
      const patch = validateSettingsPatch({ [key]: value[key] });
      // A persisted role map is merged over the built-in defaults, so a partial map
      // (or `agentRoles: {}`) cannot silently drop every known integration's role.
      if (patch.agentRoles !== undefined) {
        patch.agentRoles = { ...DEFAULT_AGENT_ROLES, ...patch.agentRoles };
      }
      Object.assign(settings, patch);
    } catch (error) {
      // A corrupted field falls back to its default; other fields remain usable.
      const detail = error instanceof SettingsValidationError ? error.message : `"${key}" is invalid`;
      warnings?.push(`settings.json: ${detail}; using the default`);
    }
  }
  return settings;
}
