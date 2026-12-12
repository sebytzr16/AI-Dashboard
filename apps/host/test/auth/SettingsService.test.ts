import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsService } from '../../src/settings/SettingsService.js';
import { SettingsValidationError, defaultSettings } from '../../src/settings/schema.js';
import { atomicTempPath } from '../../src/settings/storage.js';

let dataDir: string;
let service: SettingsService;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'aidash-settings-'));
  service = new SettingsService({ dataDir });
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe('SettingsService', () => {
  it('starts from documented defaults', () => {
    expect(service.read()).toEqual(defaultSettings());
    expect(service.read()).toMatchObject({
      lanEnabled: false,
      lanInterface: null,
      port: 4317,
      allowLoopbackWithoutToken: true,
      privacyMode: false,
      hideProjectNames: false,
      maskCode: true,
      captureContent: false,
      retainAnonymousAggregates: false,
      autoDeleteHours: null,
      maxContentMB: 64,
      theme: 'dark',
      reducedMotion: 'system',
      notifications: { agentErrors: true, sound: false },
      thresholds: { stallMinutes: 5, contextWarnPct: 85 },
      panels: [],
      overviewPanelCount: 4,
    });
  });

  it('applies a valid patch, persists it and emits one change event', async () => {
    const listener = vi.fn();
    service.onChange(listener);
    const updated = await service.update({ privacyMode: true, thresholds: { stallMinutes: 9, contextWarnPct: 90 } });
    expect(updated).toMatchObject({ privacyMode: true, thresholds: { stallMinutes: 9, contextWarnPct: 90 } });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0]?.[0]).toMatchObject({
      changedKeys: expect.arrayContaining(['privacyMode', 'thresholds']),
      current: { privacyMode: true },
      previous: { privacyMode: false },
    });

    const raw = readFileSync(service.filePath, 'utf8');
    expect(() => JSON.parse(raw)).not.toThrow();
    expect(JSON.parse(raw)).toMatchObject({ privacyMode: true });
    expect(readdirSync(dataDir).filter((name) => name.endsWith('.tmp'))).toEqual([]);

    const reloaded = new SettingsService({ dataDir });
    expect(reloaded.read()).toMatchObject({ privacyMode: true, thresholds: { stallMinutes: 9 } });
  });

  it('rejects unknown keys, bad types and out-of-range values', async () => {
    await expect(service.update({ somethingElse: true } as never))
      .rejects.toBeInstanceOf(SettingsValidationError);
    await expect(service.update({ port: '4317' } as never)).rejects.toMatchObject({ field: 'port' });
    await expect(service.update({ port: 70_000 })).rejects.toMatchObject({ field: 'port' });
    await expect(service.update({ theme: 'light' } as never)).rejects.toMatchObject({ field: 'theme' });
    await expect(service.update({ notifications: { agentErrors: true } } as never))
      .rejects.toMatchObject({ field: 'notifications.stalled' });
    await expect(service.update({ notifications: { agentErrors: true, stalled: true, taskCompleted: true, contextWarnings: true, budgetAlerts: true, sound: true, extra: true } } as never))
      .rejects.toMatchObject({ field: 'notifications' });
    await expect(service.update({ thresholds: { stallMinutes: 0, contextWarnPct: 85 } }))
      .rejects.toMatchObject({ field: 'thresholds.stallMinutes' });
    await expect(service.update({ autoDeleteHours: 0 })).rejects.toMatchObject({ field: 'autoDeleteHours' });
    await expect(service.update({ autoDeleteHours: null })).resolves.toMatchObject({ autoDeleteHours: null });
    expect(service.read()).toEqual(expect.objectContaining({ port: 4317 }));
  });

  it('validates panels strictly and bounds them to eight', async () => {
    const panel = (slot: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8) => ({ id: `p${slot}`, slot, target: null });
    await expect(service.update({ panels: [
      panel(1), panel(2), panel(3), panel(4), panel(5), panel(6), panel(7), panel(8),
    ] })).resolves.toMatchObject({ panels: [
      panel(1), panel(2), panel(3), panel(4), panel(5), panel(6), panel(7), panel(8),
    ] });
    await expect(service.update({ panels: [
      panel(1), panel(2), panel(3), panel(4), panel(5), panel(6), panel(7), panel(8), panel(8),
    ] })).rejects.toMatchObject({ field: 'panels' });
    await expect(service.update({ panels: [{ id: 'p1', slot: 9, target: null }] } as never))
      .rejects.toMatchObject({ field: 'panels[0].slot' });
    await expect(service.update({ panels: [{ id: 'p1', slot: 1, target: { kind: 'bogus', id: 'x' } }] } as never))
      .rejects.toMatchObject({ field: 'panels[0].target.kind' });
    await expect(service.update({ panels: [{ id: 'p1', slot: 1, target: { kind: 'agent', id: 'a1' }, extra: 1 }] } as never))
      .rejects.toMatchObject({ field: 'panels[0]' });
  });

  it('accepts only 4, 6 or 8 overview cards', async () => {
    await expect(service.update({ overviewPanelCount: 6 })).resolves.toMatchObject({ overviewPanelCount: 6 });
    await expect(service.update({ overviewPanelCount: 8 })).resolves.toMatchObject({ overviewPanelCount: 8 });
    await expect(service.update({ overviewPanelCount: 5 } as never))
      .rejects.toMatchObject({ field: 'overviewPanelCount' });
    await expect(service.update({ overviewPanelCount: 4 })).resolves.toMatchObject({ overviewPanelCount: 4 });
  });

  it('keeps legacy contract fields in sync with notifications.sound', async () => {
    await service.update({ notifications: { agentErrors: true, stalled: true, taskCompleted: true, contextWarnings: true, budgetAlerts: true, sound: true } });
    expect(service.read()).toMatchObject({ alertSound: true });
    await service.update({ alertSound: false });
    expect(service.read()).toMatchObject({ notifications: { sound: false } });
  });

  it('serializes concurrent updates and leaves valid JSON', async () => {
    await Promise.all([
      service.update({ privacyMode: true }),
      service.update({ hideProjectNames: true }),
      service.update({ maxContentMB: 128 }),
    ]);
    const raw = readFileSync(service.filePath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(parsed).toMatchObject({ privacyMode: true, hideProjectNames: true, maxContentMB: 128 });
    expect(readdirSync(dataDir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('does not emit a change event for a rejected patch', async () => {
    const listener = vi.fn();
    service.onChange(listener);
    await expect(service.update({ port: -1 })).rejects.toBeInstanceOf(SettingsValidationError);
    expect(listener).not.toHaveBeenCalled();
    expect(service.read().port).toBe(4317);
  });

  it('recovers a completed write from a leftover temp file', () => {
    const document = JSON.stringify({ ...defaultSettings(), privacyMode: true });
    writeFileSync(atomicTempPath(service.filePath), document, 'utf8');
    const recovered = new SettingsService({ dataDir });
    expect(recovered.read()).toMatchObject({ privacyMode: true });
    expect(JSON.parse(readFileSync(recovered.filePath, 'utf8'))).toMatchObject({ privacyMode: true });
    expect(readdirSync(dataDir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('discards a partial leftover temp file and keeps the committed settings', () => {
    writeFileSync(service.filePath, JSON.stringify({ ...defaultSettings(), privacyMode: true }), 'utf8');
    writeFileSync(atomicTempPath(service.filePath), '{ partially written', 'utf8');
    const recovered = new SettingsService({ dataDir });
    expect(recovered.read()).toMatchObject({ privacyMode: true });
    expect(readdirSync(dataDir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('recovers from an unreadable settings file without losing writability', async () => {
    writeFileSync(join(dataDir, 'settings.json'), '{ not json', 'utf8');
    const recovered = new SettingsService({ dataDir });
    expect(recovered.read()).toEqual(defaultSettings());
    await expect(recovered.update({ maskCode: false })).resolves.toMatchObject({ maskCode: false });
    expect(() => JSON.parse(readFileSync(recovered.filePath, 'utf8'))).not.toThrow();
  });

  it('sends no secrets in the persisted document', async () => {
    await service.update({ privacyMode: true });
    const raw = readFileSync(service.filePath, 'utf8').toLowerCase();
    for (const forbidden of ['devicetoken', 'secret', 'password', 'apikey', 'api_key', 'privatekey']) {
      expect(raw).not.toContain(forbidden);
    }
  });
});
