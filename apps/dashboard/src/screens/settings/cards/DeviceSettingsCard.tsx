import { Download, Upload } from 'lucide-react';
import { useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { Panel, Tag } from '../../../components/ui';
import {
  DEVICE_SETTINGS_MAX_BYTES, applyDeviceSettings, deviceSettingsStorage, parseDeviceSettings,
  prepareDeviceSettingsExport,
} from '../deviceSettings';
import type { DeviceSettingsDocument, DeviceSettingsPreview } from '../deviceSettings';
import { SettingsError } from '../ui';

interface PendingImport {
  document: DeviceSettingsDocument;
  preview: DeviceSettingsPreview;
  fileName: string;
}

function downloadName(exportedAt: string): string {
  return `ai-dashboard-device-settings-${exportedAt.slice(0, 10)}.json`;
}

/**
 * Firefox and Safari need the anchor in the document for a download to start, and an
 * immediate revoke can cancel it, so the URL is released once the click is delivered.
 */
function downloadSettingsFile(text: string, fileName: string): void {
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.append(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}

/**
 * Backs up the preferences this browser owns. Pairing state and the device token are
 * excluded by the allowlist in `deviceSettings`, not by masking the exported values.
 */
export function DeviceSettingsCard() {
  const inputRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingImport | null>(null);

  function exportSettings(): void {
    setError(null);
    setNotice(null);
    const storage = deviceSettingsStorage();
    if (!storage) {
      setError('Local storage is unavailable, so device preferences cannot be exported.');
      return;
    }
    try {
      const result = prepareDeviceSettingsExport(storage);
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      downloadSettingsFile(result.text, downloadName(result.document.exportedAt));
      setNotice(`Exported ${Object.keys(result.document.preferences).length} device preferences. The device token is never included.`);
    } catch {
      setError('The device preferences could not be exported.');
    }
  }

  async function chooseFile(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0];
    event.target.value = '';
    setError(null);
    setNotice(null);
    setPending(null);
    if (!file) return;
    if (file.size > DEVICE_SETTINGS_MAX_BYTES) {
      setError(`Settings files must be ${DEVICE_SETTINGS_MAX_BYTES / 1024} KB or smaller.`);
      return;
    }
    try {
      const result = parseDeviceSettings(await file.text());
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      setPending({ document: result.document, preview: result.preview, fileName: file.name });
    } catch {
      setError('The selected file could not be read.');
    }
  }

  function applyPending(): void {
    if (!pending) return;
    const storage = deviceSettingsStorage();
    if (!storage) {
      setError('Local storage is unavailable, so device preferences cannot be imported.');
      return;
    }
    try {
      applyDeviceSettings(storage, pending.document);
      setNotice(`Imported ${pending.preview.total} device preferences from ${pending.fileName}. Reload the dashboard to apply layout and wake-lock changes.`);
      setPending(null);
      setError(null);
    } catch {
      setError('The device preferences could not be saved to this browser.');
    }
  }

  return (
    <Panel title="Device preferences" subtitle="Back up this device's local settings">
      <div className="settings-stack">
        <p className="settings-row-help">
          Exports only the preferences this browser owns: panel pins, wake lock, notifications and layout.
          The pairing device token and any authentication key are never included.
        </p>
        <div className="settings-device-actions">
          <button type="button" className="btn" onClick={exportSettings}>
            <Download size={16} aria-hidden="true" /> Export settings
          </button>
          <button type="button" className="btn" onClick={() => inputRef.current?.click()}>
            <Upload size={16} aria-hidden="true" /> Import settings
          </button>
          <input
            ref={inputRef}
            className="sr-only"
            type="file"
            accept="application/json,.json"
            aria-label="Import device settings JSON"
            onChange={(event) => { void chooseFile(event); }}
          />
        </div>

        <SettingsError message={error} />
        {notice ? (
          <p className="settings-device-notice" role="status">
            <Tag tone="mint">Settings</Tag> {notice}
          </p>
        ) : null}

        {pending ? (
          <div className="settings-device-preview" role="group" aria-label="Import preview">
            <span className="settings-row-title">Review before applying</span>
            <span className="settings-row-help">
              {`${pending.fileName} · ${pending.preview.total} preferences · ${DEVICE_SETTINGS_MAX_BYTES / 1024} KB limit`}
            </span>
            <ul className="settings-device-list">
              {pending.preview.categories.map((entry) => (
                <li key={entry.category}>
                  <Tag tone="iris">{entry.label}</Tag>
                  <span className="xs muted">
                    {entry.keys.length} {entry.keys.length === 1 ? 'setting' : 'settings'}
                  </span>
                </li>
              ))}
            </ul>
            <div className="settings-device-actions">
              <button type="button" className="btn btn-primary" onClick={applyPending}>
                Apply imported settings
              </button>
              <button type="button" className="btn btn-quiet" onClick={() => setPending(null)}>
                Cancel import
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </Panel>
  );
}
