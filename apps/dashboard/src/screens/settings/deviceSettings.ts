import { COLLAPSE_STORAGE_PREFIX } from '../../components/ui/useCollapsed';
import { FULLSCREEN_STORAGE_KEY, KEEP_AWAKE_STORAGE_KEY } from '../../lib/kiosk';
import { TOKEN_STORAGE_KEY } from '../../net/api';

/**
 * Device-local preferences only: the dashboard may read and rewrite the small set of
 * keys it owns in localStorage. The paired-device token and every authentication key
 * are outside this surface, so they can never be exported or imported.
 */

export const DEVICE_SETTINGS_SCHEMA = 'aidash.device-settings';
export const DEVICE_SETTINGS_VERSION = 1;
export const DEVICE_SETTINGS_MAX_BYTES = 32 * 1024;

/** Panel pins kept by this device. Exact key plus a namespaced form for future pins. */
export const PANEL_PINS_STORAGE_KEY = 'aidash.pins';
export const PANEL_PINS_STORAGE_PREFIX = 'aidash.pins.';
/** Notification display choices kept by this device. */
export const NOTIFICATIONS_STORAGE_KEY = 'aidash.notifications';
export const NOTIFICATIONS_STORAGE_PREFIX = 'aidash.notifications.';

export type DevicePreferenceCategory = 'panelPins' | 'wakeLock' | 'notifications' | 'layout';

export const DEVICE_PREFERENCE_CATEGORY_LABELS: Readonly<Record<DevicePreferenceCategory, string>> = {
  panelPins: 'Panel pins',
  wakeLock: 'Wake lock',
  notifications: 'Notifications',
  layout: 'Layout',
};

const CATEGORY_ORDER: readonly DevicePreferenceCategory[] = ['panelPins', 'wakeLock', 'notifications', 'layout'];
const AUTH_LIKE_KEY = /token|secret|credential|auth/i;

export interface DeviceSettingsDocument {
  schema: typeof DEVICE_SETTINGS_SCHEMA;
  version: typeof DEVICE_SETTINGS_VERSION;
  exportedAt: string;
  preferences: Record<string, string>;
}

export type DeviceSettingsErrorCode =
  | 'too_large'
  | 'invalid_json'
  | 'invalid_schema'
  | 'unsupported_version'
  | 'forbidden_key'
  | 'invalid_value';

export interface DeviceSettingsError {
  code: DeviceSettingsErrorCode;
  message: string;
}

export interface DeviceSettingsPreviewEntry {
  category: DevicePreferenceCategory;
  label: string;
  keys: string[];
}

export interface DeviceSettingsPreview {
  total: number;
  categories: DeviceSettingsPreviewEntry[];
}

export type DeviceSettingsParseResult =
  | { ok: true; document: DeviceSettingsDocument; preview: DeviceSettingsPreview }
  | { ok: false; error: DeviceSettingsError };

export type DeviceSettingsExportResult =
  | { ok: true; document: DeviceSettingsDocument; text: string }
  | { ok: false; error: DeviceSettingsError };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasPrefix(key: string, prefix: string): boolean {
  return key.length > prefix.length && key.startsWith(prefix);
}

function isFlagValue(value: string): boolean {
  return value === '0' || value === '1';
}

function isPanelPinsValue(key: string, value: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return false;
  }
  return key === PANEL_PINS_STORAGE_KEY ? Array.isArray(parsed) : Array.isArray(parsed) || isPlainObject(parsed);
}

function isNotificationsValue(key: string, value: string): boolean {
  if (key === NOTIFICATIONS_STORAGE_KEY) {
    try {
      return isPlainObject(JSON.parse(value));
    } catch {
      return false;
    }
  }
  return isFlagValue(value);
}

function isValidPreferenceValue(key: string, value: string): boolean {
  if (key === KEEP_AWAKE_STORAGE_KEY || key === FULLSCREEN_STORAGE_KEY || hasPrefix(key, COLLAPSE_STORAGE_PREFIX)) {
    return isFlagValue(value);
  }
  if (key === PANEL_PINS_STORAGE_KEY || hasPrefix(key, PANEL_PINS_STORAGE_PREFIX)) {
    return isPanelPinsValue(key, value);
  }
  if (key === NOTIFICATIONS_STORAGE_KEY || hasPrefix(key, NOTIFICATIONS_STORAGE_PREFIX)) {
    return isNotificationsValue(key, value);
  }
  return false;
}

/**
 * True only for the device-local keys this app owns. The token check comes first so
 * a future allowlist edit can never widen the export surface onto credentials.
 */
export function isDevicePreferenceKey(key: string): boolean {
  if (key === TOKEN_STORAGE_KEY || AUTH_LIKE_KEY.test(key)) return false;
  if (key === KEEP_AWAKE_STORAGE_KEY || key === FULLSCREEN_STORAGE_KEY) return true;
  if (key === PANEL_PINS_STORAGE_KEY || key === NOTIFICATIONS_STORAGE_KEY) return true;
  return hasPrefix(key, COLLAPSE_STORAGE_PREFIX)
    || hasPrefix(key, PANEL_PINS_STORAGE_PREFIX)
    || hasPrefix(key, NOTIFICATIONS_STORAGE_PREFIX);
}

export function preferenceCategory(key: string): DevicePreferenceCategory | null {
  if (key === PANEL_PINS_STORAGE_KEY || hasPrefix(key, PANEL_PINS_STORAGE_PREFIX)) return 'panelPins';
  if (key === KEEP_AWAKE_STORAGE_KEY) return 'wakeLock';
  if (key === NOTIFICATIONS_STORAGE_KEY || hasPrefix(key, NOTIFICATIONS_STORAGE_PREFIX)) return 'notifications';
  if (key === FULLSCREEN_STORAGE_KEY || hasPrefix(key, COLLAPSE_STORAGE_PREFIX)) return 'layout';
  return null;
}

/** Local storage when the browser allows it; blocked storage yields null. */
export function deviceSettingsStorage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** Sorted allowlisted key/value pairs currently held by this browser. */
export function collectDevicePreferences(storage: Storage): Record<string, string> {
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key !== null && isDevicePreferenceKey(key)) keys.push(key);
  }
  keys.sort();
  const preferences: Record<string, string> = {};
  for (const key of keys) {
    const value = storage.getItem(key);
    if (value !== null) preferences[key] = value;
  }
  return preferences;
}

export function buildDeviceSettingsDocument(
  storage: Storage,
  exportedAt = new Date().toISOString(),
): DeviceSettingsDocument {
  return {
    schema: DEVICE_SETTINGS_SCHEMA,
    version: DEVICE_SETTINGS_VERSION,
    exportedAt,
    preferences: collectDevicePreferences(storage),
  };
}

export function serializeDeviceSettings(document: DeviceSettingsDocument): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}

/**
 * Export is held to the same byte cap as import, so a backup this device writes is
 * always a file this device (or another one) can restore.
 */
export function prepareDeviceSettingsExport(
  storage: Storage,
  exportedAt = new Date().toISOString(),
): DeviceSettingsExportResult {
  const document = buildDeviceSettingsDocument(storage, exportedAt);
  const text = serializeDeviceSettings(document);
  if (new TextEncoder().encode(text).byteLength > DEVICE_SETTINGS_MAX_BYTES) {
    return {
      ok: false,
      error: {
        code: 'too_large',
        message: `Device preferences exceed the ${DEVICE_SETTINGS_MAX_BYTES / 1024} KB limit and cannot be exported. Remove some panel pins or notification settings and try again.`,
      },
    };
  }
  return { ok: true, document, text };
}

export function previewDeviceSettings(document: DeviceSettingsDocument): DeviceSettingsPreview {
  const grouped: Record<DevicePreferenceCategory, string[]> = {
    panelPins: [],
    wakeLock: [],
    notifications: [],
    layout: [],
  };
  for (const key of Object.keys(document.preferences).sort()) {
    const category = preferenceCategory(key);
    if (category !== null) grouped[category].push(key);
  }
  const categories = CATEGORY_ORDER
    .filter((category) => grouped[category].length > 0)
    .map<DeviceSettingsPreviewEntry>((category) => ({
      category,
      label: DEVICE_PREFERENCE_CATEGORY_LABELS[category],
      keys: grouped[category],
    }));
  return { total: Object.keys(document.preferences).length, categories };
}

function failure(code: DeviceSettingsErrorCode, message: string): DeviceSettingsParseResult {
  return { ok: false, error: { code, message } };
}

/** Validates the bounded schema before anything is previewed or written. */
export function parseDeviceSettings(text: string): DeviceSettingsParseResult {
  if (new TextEncoder().encode(text).byteLength > DEVICE_SETTINGS_MAX_BYTES) {
    return failure('too_large', `Settings files must be ${DEVICE_SETTINGS_MAX_BYTES / 1024} KB or smaller.`);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return failure('invalid_json', 'This file is not valid JSON.');
  }
  if (!isPlainObject(raw)) return failure('invalid_schema', 'The settings file must contain a JSON object.');
  if (raw.schema !== DEVICE_SETTINGS_SCHEMA) {
    return failure('invalid_schema', 'This is not an AI Dashboard device settings file.');
  }
  if (raw.version !== DEVICE_SETTINGS_VERSION) {
    return failure('unsupported_version', 'This device settings version is not supported.');
  }
  if (typeof raw.exportedAt !== 'string' || !Number.isFinite(Date.parse(raw.exportedAt))) {
    return failure('invalid_schema', 'The export timestamp is missing or invalid.');
  }
  if (!isPlainObject(raw.preferences)) {
    return failure('invalid_schema', 'The settings file has no preferences object.');
  }

  const preferences: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw.preferences)) {
    if (typeof value !== 'string') {
      return failure('invalid_schema', `Preference "${key}" must be a string.`);
    }
    if (!isDevicePreferenceKey(key)) {
      return failure('forbidden_key', `"${key}" is not a device preference this dashboard may import.`);
    }
    if (!isValidPreferenceValue(key, value)) {
      return failure('invalid_value', `Preference "${key}" has an invalid value.`);
    }
    preferences[key] = value;
  }

  const document: DeviceSettingsDocument = {
    schema: DEVICE_SETTINGS_SCHEMA,
    version: DEVICE_SETTINGS_VERSION,
    exportedAt: raw.exportedAt,
    preferences,
  };
  return { ok: true, document, preview: previewDeviceSettings(document) };
}

/** Writes a validated document; every key is re-checked before the first write. */
export function applyDeviceSettings(storage: Storage, document: DeviceSettingsDocument): void {
  const entries = Object.entries(document.preferences);
  for (const [key, value] of entries) {
    if (!isDevicePreferenceKey(key) || !isValidPreferenceValue(key, value)) {
      throw new Error(`Refusing to import "${key}" as a device preference.`);
    }
  }
  for (const [key, value] of entries) storage.setItem(key, value);
}
