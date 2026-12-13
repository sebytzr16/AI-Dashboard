import { useCallback, useEffect, useRef, useState } from 'react';
import type { DashboardSettings, SettingsResponse, UpdateSettingsRequest } from '@aidash/contracts';
import { updateSettings } from './api';
import { applySettingsChange } from './logic';

export interface SettingsSaver {
  savingKey: string | null;
  error: string | null;
  save: (key: string, patch: UpdateSettingsRequest) => Promise<boolean>;
  clearError: () => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Rebases a patch built from an older document onto the latest confirmed one.
 * Only leaf values that the caller actually changed are written, so a second
 * toggle never reverts a first toggle whose response is already known.
 */
export function rebaseSettingsPatch(
  latest: DashboardSettings,
  base: DashboardSettings,
  patch: UpdateSettingsRequest,
): UpdateSettingsRequest {
  const rebased: Record<string, unknown> = {};
  const baseRecord = base as unknown as Record<string, unknown>;
  const latestRecord = latest as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    const baseValue = baseRecord[key];
    if (isPlainObject(value) && isPlainObject(baseValue)) {
      const latestValue = latestRecord[key];
      const next: Record<string, unknown> = isPlainObject(latestValue) ? { ...latestValue } : {};
      for (const [nestedKey, nestedValue] of Object.entries(value)) {
        if (nestedValue !== baseValue[nestedKey]) next[nestedKey] = nestedValue;
      }
      rebased[key] = next;
    } else {
      rebased[key] = value;
    }
  }
  return rebased as UpdateSettingsRequest;
}

interface QueuedSave {
  key: string;
  patch: UpdateSettingsRequest;
  /** Document the patch was built from; used to rebase onto the latest confirmed one. */
  base: SettingsResponse;
  resolve: (applied: boolean) => void;
}

/**
 * Saves one control at a time. The new document is adopted only after the host
 * confirms it; a failure keeps the previous value and surfaces the host message.
 * Nested patches are rebased onto the latest confirmed document so rapid edits
 * to sibling fields compose instead of overwriting each other. A null document
 * (settings not loaded yet) makes `save` a no-op. Edits started while a save is
 * in flight are queued and applied in order once it settles, never dropped.
 */
export function useSettingsSave(
  current: SettingsResponse | null,
  onSaved: (settings: SettingsResponse) => void,
): SettingsSaver {
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef<SettingsResponse | null>(current);
  const queue = useRef<QueuedSave[]>([]);
  const draining = useRef(false);

  useEffect(() => {
    latest.current = current;
  }, [current]);

  const save = useCallback((key: string, patch: UpdateSettingsRequest): Promise<boolean> => {
    if (current === null || latest.current === null) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      queue.current.push({ key, patch, base: current, resolve });
      if (draining.current) return;
      draining.current = true;
      void (async () => {
        try {
          for (;;) {
            const item = queue.current.shift();
            if (item === undefined) break;
            const latestSettings = latest.current;
            if (latestSettings === null) {
              item.resolve(false);
              continue;
            }
            setSavingKey(item.key);
            setError(null);
            try {
              const request = rebaseSettingsPatch(latestSettings, item.base, item.patch);
              const result = await applySettingsChange(latestSettings, request, updateSettings);
              if (result.error !== null) {
                setError(result.error);
                item.resolve(false);
                continue;
              }
              latest.current = result.settings;
              onSaved(result.settings);
              item.resolve(true);
            } catch {
              item.resolve(false);
            }
          }
        } finally {
          draining.current = false;
          setSavingKey(null);
        }
      })();
    });
  }, [current, onSaved]);

  const clearError = useCallback(() => setError(null), []);
  return { savingKey, error, save, clearError };
}
