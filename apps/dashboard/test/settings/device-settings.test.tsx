// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DEVICE_SETTINGS_MAX_BYTES, DEVICE_SETTINGS_SCHEMA, DEVICE_SETTINGS_VERSION,
  applyDeviceSettings, buildDeviceSettingsDocument, isDevicePreferenceKey, parseDeviceSettings,
  prepareDeviceSettingsExport, serializeDeviceSettings,
} from '../../src/screens/settings/deviceSettings';
import { DeviceSettingsCard } from '../../src/screens/settings/cards/DeviceSettingsCard';
import { TOKEN_STORAGE_KEY } from '../../src/net/api';

const EXPORTED_AT = '2026-12-12T09:00:00.000Z';

function documentText(preferences: Record<string, string>): string {
  return JSON.stringify({
    schema: DEVICE_SETTINGS_SCHEMA,
    version: DEVICE_SETTINGS_VERSION,
    exportedAt: EXPORTED_AT,
    preferences,
  });
}

function seedDeviceStorage(): void {
  window.localStorage.clear();
  window.localStorage.setItem(TOKEN_STORAGE_KEY, 'super-secret-device-token');
  window.localStorage.setItem('aidash.keepAwake', '1');
  window.localStorage.setItem('aidash.fullscreen', '0');
  window.localStorage.setItem('aidash.collapse.overview.timeline', '0');
  window.localStorage.setItem('aidash.pins', '[{"slot":1,"target":{"kind":"agent","id":"agent-1"}}]');
  window.localStorage.setItem('aidash.notifications.sound', '1');
  // App-owned but outside the export surface, and an unrelated origin key.
  window.localStorage.setItem('aidash.setupDone', '1');
  window.localStorage.setItem('unrelated.preference', 'keep-me-out');
}

describe('device settings export', () => {
  beforeEach(seedDeviceStorage);

  it('exports only the owned device preferences and never the device token', () => {
    const document = buildDeviceSettingsDocument(window.localStorage, EXPORTED_AT);
    const text = serializeDeviceSettings(document);

    expect(text).not.toContain(TOKEN_STORAGE_KEY);
    expect(text).not.toContain('super-secret-device-token');
    expect(document.preferences).toEqual({
      'aidash.keepAwake': '1',
      'aidash.fullscreen': '0',
      'aidash.collapse.overview.timeline': '0',
      'aidash.pins': '[{"slot":1,"target":{"kind":"agent","id":"agent-1"}}]',
      'aidash.notifications.sound': '1',
    });
    expect(document.preferences).not.toHaveProperty('aidash.setupDone');
    expect(document.preferences).not.toHaveProperty('unrelated.preference');
  });

  it('treats the token key as never exportable', () => {
    expect(isDevicePreferenceKey(TOKEN_STORAGE_KEY)).toBe(false);
    expect(isDevicePreferenceKey('aidash.keepAwake')).toBe(true);
    expect(isDevicePreferenceKey('aidash.collapse.workflow.tasks')).toBe(true);
  });

  it('refuses to export preferences that exceed the import size cap', () => {
    window.localStorage.setItem('aidash.pins', 'x'.repeat(DEVICE_SETTINGS_MAX_BYTES));

    const result = prepareDeviceSettingsExport(window.localStorage, EXPORTED_AT);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('too_large');
  });

  it('serialises text its own importer accepts', () => {
    const result = prepareDeviceSettingsExport(window.localStorage, EXPORTED_AT);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(parseDeviceSettings(result.text).ok).toBe(true);
  });

  it('summarises the four preference groups for the preview', () => {
    const result = parseDeviceSettings(serializeDeviceSettings(
      buildDeviceSettingsDocument(window.localStorage, EXPORTED_AT),
    ));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.preview.total).toBe(5);
    expect(result.preview.categories.map((entry) => entry.category)).toEqual([
      'panelPins', 'wakeLock', 'notifications', 'layout',
    ]);
    const layout = result.preview.categories.find((entry) => entry.category === 'layout');
    expect(layout?.keys).toEqual(['aidash.collapse.overview.timeline', 'aidash.fullscreen']);
  });
});

describe('device settings import', () => {
  beforeEach(() => window.localStorage.clear());

  it('validates and applies a parsed document', () => {
    const result = parseDeviceSettings(documentText({
      'aidash.keepAwake': '0',
      'aidash.collapse.workflow.tasks': '0',
      'aidash.pins': '[]',
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    applyDeviceSettings(window.localStorage, result.document);
    expect(window.localStorage.getItem('aidash.keepAwake')).toBe('0');
    expect(window.localStorage.getItem('aidash.collapse.workflow.tasks')).toBe('0');
    expect(window.localStorage.getItem('aidash.pins')).toBe('[]');
  });

  it('rejects a file larger than the size cap', () => {
    const oversized = documentText({ 'aidash.pins': 'x'.repeat(DEVICE_SETTINGS_MAX_BYTES) });
    expect(new TextEncoder().encode(oversized).byteLength).toBeGreaterThan(DEVICE_SETTINGS_MAX_BYTES);

    const result = parseDeviceSettings(oversized);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('too_large');
  });

  it('rejects malformed JSON, the wrong schema and an unsupported version', () => {
    for (const [text, code] of [
      ['{not json', 'invalid_json'],
      [JSON.stringify({ ...JSON.parse(documentText({})), schema: 'other' }), 'invalid_schema'],
      [JSON.stringify({ ...JSON.parse(documentText({})), version: 2 }), 'unsupported_version'],
    ] as const) {
      const result = parseDeviceSettings(text);
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.error.code).toBe(code);
    }
  });

  it('rejects auth keys so an imported file can never overwrite the device token', () => {
    const result = parseDeviceSettings(documentText({ [TOKEN_STORAGE_KEY]: 'stolen-token' }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('forbidden_key');
    expect(window.localStorage.getItem(TOKEN_STORAGE_KEY)).toBeNull();
  });

  it('rejects preferences outside the owned allowlist', () => {
    const result = parseDeviceSettings(documentText({ 'aidash.setupDone': '1' }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('forbidden_key');
  });

  it('rejects a non-flag value for a flag key', () => {
    const result = parseDeviceSettings(documentText({ 'aidash.keepAwake': 'yes' }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('invalid_value');
  });

  it('rejects panel pins that are not a JSON array', () => {
    for (const value of ['not-json', '{"slot":1}', '"pins"']) {
      const result = parseDeviceSettings(documentText({ 'aidash.pins': value }));
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.error.code).toBe('invalid_value');
    }
  });

  it('rejects notification preferences that are not flags', () => {
    const result = parseDeviceSettings(documentText({ 'aidash.notifications.sound': 'loud' }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('invalid_value');
  });

  it('refuses to apply invalid panel pins', () => {
    expect(() => applyDeviceSettings(window.localStorage, {
      schema: DEVICE_SETTINGS_SCHEMA,
      version: DEVICE_SETTINGS_VERSION,
      exportedAt: EXPORTED_AT,
      preferences: { 'aidash.keepAwake': '1', 'aidash.pins': 'not-json' },
    })).toThrow();
    expect(window.localStorage.getItem('aidash.pins')).toBeNull();
    expect(window.localStorage.getItem('aidash.keepAwake')).toBeNull();
  });

  it('refuses to apply forbidden token keys itself', () => {
    expect(() => applyDeviceSettings(window.localStorage, {
      schema: DEVICE_SETTINGS_SCHEMA,
      version: DEVICE_SETTINGS_VERSION,
      exportedAt: EXPORTED_AT,
      preferences: { 'aidash.keepAwake': '1', [TOKEN_STORAGE_KEY]: 'stolen-token' },
    })).toThrow();
    expect(window.localStorage.getItem('aidash.keepAwake')).toBeNull();
    expect(window.localStorage.getItem(TOKEN_STORAGE_KEY)).toBeNull();
  });
});

describe('device settings card', () => {
  let container: HTMLDivElement;
  let root: Root;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  beforeAll(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  beforeEach(() => {
    window.localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    // defineProperty URL stubs are not undone by restoreAllMocks/unstubAllGlobals.
    for (const [name, original] of [
      ['createObjectURL', originalCreateObjectURL],
      ['revokeObjectURL', originalRevokeObjectURL],
    ] as const) {
      if (original === undefined) Reflect.deleteProperty(URL, name);
      else Object.defineProperty(URL, name, { configurable: true, value: original });
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('offers Export and Import without exposing credentials', () => {
    const html = renderToStaticMarkup(<DeviceSettingsCard />);
    expect(html).toContain('Export settings');
    expect(html).toContain('Import settings');
    expect(html).toContain('device token');
    expect(html).not.toContain(TOKEN_STORAGE_KEY);
  });

  it('downloads from a document-attached anchor and revokes the URL afterwards', async () => {
    seedDeviceStorage();
    const blobParts: BlobPart[][] = [];
    class RecordingBlob {
      constructor(parts: BlobPart[]) {
        blobParts.push(parts);
      }
    }
    vi.stubGlobal('Blob', RecordingBlob);
    const createObjectURL = vi.fn(() => 'blob:device-settings');
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL });
    let attachedAtClick = false;
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      attachedAtClick = this.isConnected;
    });

    await act(async () => {
      root.render(<DeviceSettingsCard />);
    });
    const exportButton = Array.from(container.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('Export settings'));
    expect(exportButton).toBeDefined();
    act(() => {
      exportButton?.click();
    });

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(attachedAtClick).toBe(true);
    expect(revokeObjectURL).not.toHaveBeenCalled();

    const exportedText = blobParts.map((parts) => parts.map((part) => String(part)).join('')).join('');
    expect(exportedText).toContain('"aidash.pins"');
    expect(exportedText).toContain('"aidash.keepAwake"');
    expect(exportedText).not.toContain(TOKEN_STORAGE_KEY);
    expect(exportedText).not.toContain('super-secret-device-token');

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:device-settings');
  });

  it('previews a chosen file and applies it only after confirmation', async () => {
    const content = documentText({
      'aidash.keepAwake': '0',
      'aidash.collapse.workflow.tasks': '1',
    });
    const file = {
      name: 'device-settings.json',
      size: new TextEncoder().encode(content).byteLength,
      text: async () => content,
    };

    await act(async () => {
      root.render(<DeviceSettingsCard />);
    });
    const input = container.querySelector('input[type="file"]');
    expect(input).not.toBeNull();
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    await act(async () => {
      input?.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.textContent).toContain('Review before applying');
    expect(window.localStorage.getItem('aidash.keepAwake')).toBeNull();
    expect(window.localStorage.getItem('aidash.collapse.workflow.tasks')).toBeNull();

    const applyButton = Array.from(container.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('Apply imported settings'));
    expect(applyButton).toBeDefined();
    await act(async () => {
      applyButton?.click();
    });

    expect(window.localStorage.getItem('aidash.keepAwake')).toBe('0');
    expect(window.localStorage.getItem('aidash.collapse.workflow.tasks')).toBe('1');
    expect(container.textContent).toContain('Imported 2 device preferences');
  });
});
