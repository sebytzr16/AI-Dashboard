import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  DashboardSettings, IntegrationsResponse, ListenerStatus, NetworkProfile, PairedDeviceSummary, ToolIntegration,
} from '@aidash/contracts';
import { ApiRequestError } from '../../src/net/api';
import { IntegrationsCard } from '../../src/screens/settings/cards/IntegrationsCard';
import { NotificationsCard } from '../../src/screens/settings/cards/NotificationsCard';
import { OverviewCard } from '../../src/screens/settings/cards/OverviewCard';
import { PairedDeviceRow, WifiCard } from '../../src/screens/settings/cards/WifiCard';
import type { AttentionPermission } from '../../src/lib/attention';
import {
  CONNECTION_NOTICE, IDLE_REVOKE_FLOW, TOKEN_ROTATION_INTERVAL_MS, applyAttentionRequest,
  applySavedSettingsToStore, applySettingsChange, autoDeleteOptions, buildIntegrationRows, capabilitySummary,
  confirmRevoke, connectionNotice, devicesDueForRotation, listenerAddress, listenerChip, maxStorageOptions,
  mergeNetworkSnapshot, needsLanTroubleshooting, nextWizardStep, previousWizardStep, reduceRevokeFlow,
  requestRevoke, requiresCaptureConfirmation, shouldAutoOpenSetup, thresholdPatch, tokenRotationDue, wizardProgress,
  workSessionStatusLabel,
} from '../../src/screens/settings/logic';
import { rebaseSettingsPatch } from '../../src/screens/settings/useSettingsSave';
import { useDashboard } from '../../src/store';
import {
  capabilities, claudeTool, degradedFixture, detectedFixture, enabledFixture, settingsFixture,
} from './fixtures';

const noop = (): void => undefined;

describe('connection notice', () => {
  it('never promises metadata-only traffic when the capture state is unknown', () => {
    expect(connectionNotice(null)).toBe(CONNECTION_NOTICE);
    expect(CONNECTION_NOTICE).not.toContain('metadata only');
    expect(connectionNotice({ captureContent: false })).toContain('(metadata only)');
    expect(connectionNotice({ captureContent: true })).toContain('captured content may be included');
  });

  it('renders the live capture notice in WifiCard', () => {
    const html = renderToStaticMarkup(
      <WifiCard settings={{ ...settingsFixture, captureContent: true }} hostname="127.0.0.1" onSaved={noop} />,
    );
    expect(html).toContain('captured content may be included');
  });
});

describe('integration rows', () => {
  it('distinguishes detected, connected, degraded and missing tools with text labels', () => {
    const detected = buildIntegrationRows(detectedFixture, []);
    expect(detected[0]?.state).toBe('detected');
    expect(detected[0]?.label).toBe('Detected, not enabled');
    expect(detected[0]?.enabled).toBe(false);

    const connected = buildIntegrationRows(enabledFixture, []);
    expect(connected[0]?.state).toBe('connected');
    expect(connected[0]?.label).toBe('Connected');
    expect(connected[0]?.canToggle).toBe(true);

    const degraded = buildIntegrationRows(degradedFixture, []);
    expect(degraded[0]?.state).toBe('degraded');
    expect(degraded[0]?.reason).toBe('Permission denied reading hook output');

    const missing = buildIntegrationRows({ ...detectedFixture, detected: [] }, [claudeTool]);
    expect(missing[0]?.state).toBe('missing');
    expect(missing[0]?.canToggle).toBe(false);
  });

  it('falls back to the snapshot tools while discovery is unavailable', () => {
    const rows = buildIntegrationRows(null, [claudeTool]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.state).toBe('unknown');
    expect(rows[0]?.label).toBe('Detection unavailable');
  });

  it('summarises capabilities honestly', () => {
    expect(capabilitySummary(claudeTool.capabilities)).toBe('tokens: exact · context: unavailable · content: unavailable');
    expect(capabilitySummary({ ...claudeTool.capabilities, contextCapacity: true, messageContents: true }))
      .toContain('context: available');
    expect(capabilitySummary(null)).toBe('capabilities unknown');
  });
});

describe('integrations card', () => {
  it('enables a known host catalog tool when discovery is degraded and nothing is connected', () => {
    const data = { ...enabledFixture, connections: [], detected: [], discovery: 'degraded' as const };
    const rows = buildIntegrationRows(data, []);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.enabled).toBe(false);
    expect(rows[0]?.state).toBe('unknown');
    expect(rows[0]?.canToggle).toBe(true);

    const html = renderToStaticMarkup(
      <IntegrationsCard data={data} fallback={[]} loading={false} error={null} onRefresh={noop} />,
    );
    expect(html).toContain('aria-label="Enable Claude Code"');
    expect(html).toContain('aria-checked="false"');
    expect(html).not.toContain('disabled=""');
  });

  it('offers Rescan and never an Add Coding Tool action that edits tool configs', () => {
    const html = renderToStaticMarkup(
      <IntegrationsCard data={detectedFixture} fallback={[]} loading={false} error={null} onRefresh={noop} />,
    );
    expect(html).toContain('Rescan');
    expect(html).not.toContain('Add Coding Tool');
    expect(html).toContain('Claude Code');
    expect(html).toContain('Detected, not enabled');
  });

  it('shows the host error text when discovery fails', () => {
    const html = renderToStaticMarkup(
      <IntegrationsCard
        data={null}
        fallback={[]}
        loading={false}
        error="Integration discovery is unavailable."
        onRefresh={noop}
      />,
    );
    expect(html).toContain('Integration discovery is unavailable.');
  });

  it('groups detect-only tools without an enable control', () => {
    const noCapabilities = capabilities({
      sessions: false, messageMetadata: false, tokenTotals: false, toolCalls: false, status: false,
    });
    const cursorTool: ToolIntegration = {
      id: 'cursor',
      name: 'Cursor',
      supportedVersions: [],
      detectedVersion: null,
      capabilities: noCapabilities,
    };
    const data: IntegrationsResponse = {
      ...detectedFixture,
      integrations: [claudeTool, cursorTool],
      detected: [
        ...detectedFixture.detected,
        { integrationId: 'cursor', found: true, lastSeen: '2026-11-28T02:00:00.000Z' },
      ],
    };
    const html = renderToStaticMarkup(
      <IntegrationsCard data={data} fallback={[]} loading={false} error={null} onRefresh={noop} />,
    );
    expect(html).toContain('Live telemetry');
    expect(html).toContain('Detected (no live telemetry yet)');
    expect(html).toContain('Detection only');
    expect(html).toContain('aria-label="Enable Claude Code"');
    expect(html).not.toContain('aria-label="Enable Cursor"');
    expect(html).toContain('Last seen');
  });

  it('shows the saved role for a connected tool keyed by its catalog id', () => {
    const html = renderToStaticMarkup(
      <IntegrationsCard
        data={enabledFixture}
        fallback={[]}
        loading={false}
        error={null}
        onRefresh={noop}
        settings={settingsFixture}
        onSaved={noop}
      />,
    );
    expect(html).toContain('id="integration-role-claude"');
    expect(html).toMatch(/<option[^>]*selected=""[^>]*>Orchestrator<\/option>/);
  });
});

describe('pairing is host-only', () => {
  it('shows the off-host notice instead of the pairing action', () => {
    const html = renderToStaticMarkup(
      <WifiCard settings={settingsFixture} hostname="192.168.1.42" onSaved={noop} />,
    );
    expect(html).toContain('role="note"');
    expect(html).toContain('Open Settings on the host PC to pair');
    expect(html).toContain('Pairing can only be started from the computer that runs the AI Dashboard host service.');
    expect(html).not.toContain('Pair a tablet');
    expect(html).not.toContain('Paired devices');
  });

  it('shows the pairing action on the host itself', () => {
    for (const hostname of ['127.0.0.1', 'localhost', '::1']) {
      const html = renderToStaticMarkup(
        <WifiCard settings={settingsFixture} hostname={hostname} onSaved={noop} />,
      );
      expect(html).toContain('Pair a tablet');
      expect(html).not.toContain('Open Settings on the host PC to pair');
    }
  });

  it('includes the plain-HTTP metadata warning', () => {
    const html = renderToStaticMarkup(
      <WifiCard settings={settingsFixture} hostname="127.0.0.1" onSaved={noop} />,
    );
    expect(html).toContain('No internet required');
    expect(html).toContain('not encrypted on plain HTTP');
  });

  it('labels the header by LAN state rather than claiming a connection', () => {
    const loopback = renderToStaticMarkup(
      <WifiCard settings={settingsFixture} hostname="127.0.0.1" onSaved={noop} />,
    );
    expect(loopback).toContain('Loopback only');
    expect(loopback).not.toContain('LAN enabled');

    const lan = renderToStaticMarkup(
      <WifiCard
        settings={{ ...settingsFixture, lanEnabled: true, lanInterfaces: [{ name: 'Wi-Fi', address: '192.168.1.42', family: 'IPv4' }] }}
        hostname="127.0.0.1"
        onSaved={noop}
      />,
    );
    expect(lan).toContain('LAN enabled');
    expect(lan).not.toContain('Status: Connected');
  });

  it('offers available interfaces before LAN is enabled and labels a missing saved address', () => {
    const html = renderToStaticMarkup(
      <WifiCard
        settings={{
          ...settingsFixture,
          lanInterface: 'Old Wi-Fi',
          automaticLanAddress: '192.168.1.42',
          lanInterfaces: [{ name: 'Wi-Fi', address: '192.168.1.42', family: 'IPv4' }],
        }}
        hostname="127.0.0.1"
        onSaved={noop}
      />,
    );
    expect(html).toContain('Automatic (192.168.1.42)');
    expect(html).toContain('<option value="Wi-Fi">Wi-Fi (192.168.1.42)</option>');
    expect(html).toContain('Old Wi-Fi (unavailable)');
    expect(html).not.toMatch(/<select[^>]*disabled/);
  });

  it('labels virtual interfaces and shows the Automatic address when available', () => {
    const lanInterfaces = [
      { name: 'Wi-Fi', address: '192.168.1.42', family: 'IPv4' },
      { name: 'WireGuard', address: '10.0.0.2', family: 'IPv4', virtual: true },
    ] as const;
    const render = (lanResolvable: boolean, automaticLanAddress: string | null) => renderToStaticMarkup(
      <WifiCard
        settings={{ ...settingsFixture, lanEnabled: true, lanInterfaces, lanResolvable, automaticLanAddress }}
        hostname="127.0.0.1"
        onSaved={noop}
      />,
    );

    const available = render(true, '192.168.1.42');
    expect(available).toContain('Automatic (192.168.1.42)');
    expect(available).toContain('WireGuard (10.0.0.2) — virtual — manual only');
    const unavailable = render(false, null);
    expect(unavailable).toContain('Automatic (unavailable)');
    expect(unavailable).toContain('LAN interface unavailable');
  });

  it('uses the interface family when an older payload omits LAN resolvability', () => {
    const html = renderToStaticMarkup(
      <WifiCard
        settings={{
          ...settingsFixture,
          lanEnabled: true,
          lanInterfaces: [{ name: 'Wi-Fi', address: 'fd12::1', family: 'IPv6' }],
        }}
        hostname="127.0.0.1"
        onSaved={noop}
      />,
    );
    expect(html).toContain('LAN interface unavailable');
  });
});

describe('LAN listener truth', () => {
  const loopback: ListenerStatus = {
    kind: 'loopback', address: '127.0.0.1', port: 4317, protocol: 'http', state: 'listening',
    error: null, savedInterface: null, appliedInterface: '127.0.0.1', appliedAddress: '127.0.0.1',
    lastAddressChange: null,
  };
  const lan = (state: ListenerStatus['state'], address: string | null, error: string | null): ListenerStatus => ({
    kind: 'lan', address, port: 4317, protocol: 'http', state, error,
    savedInterface: 'Wi-Fi', appliedInterface: state === 'listening' ? 'Wi-Fi' : null,
    appliedAddress: state === 'listening' ? address : null, lastAddressChange: null,
  });
  const privateProfile: NetworkProfile = { interfaceAlias: 'Wi-Fi', category: 'Private' };
  const publicProfile: NetworkProfile = { interfaceAlias: 'Wi-Fi', category: 'Public' };
  const renderWifi = (listeners: readonly ListenerStatus[], networkProfiles: readonly NetworkProfile[]) =>
    renderToStaticMarkup(
      <WifiCard
        settings={{
          ...settingsFixture,
          lanEnabled: true,
          lanInterface: 'Wi-Fi',
          lanInterfaces: [{ name: 'Wi-Fi', address: '192.168.1.42', family: 'IPv4' }],
          listeners,
          networkProfiles,
        }}
        hostname="127.0.0.1"
        onSaved={noop}
      />,
    );

  it('shows the real listener state and the address the tablet must open', () => {
    const html = renderWifi([loopback, lan('listening', '192.168.1.42', null)], [privateProfile]);
    expect(html).toContain('Listener status');
    expect(html).toContain('Local network');
    expect(html).toContain('http://192.168.1.42:4317');
    expect(html).toContain('Network profile: Wi-Fi — Private');
    expect(html).not.toContain('The tablet may not reach this computer');
  });

  it('shows the socket error and troubleshooting when LAN is on but not listening', () => {
    const html = renderWifi([loopback, lan('failed', '192.168.1.42', 'EADDRINUSE')], [publicProfile]);
    expect(html).toContain('Failed (EADDRINUSE)');
    expect(html).toContain('The tablet may not reach this computer');
    expect(html).toContain('set this Wi-Fi network to Private');
    expect(html).toContain('Windows Defender Firewall');
    expect(html).not.toContain('http://192.168.1.42:4317');
  });

  it('shows Unknown instead of another adapter profile when nothing matches', () => {
    const html = renderWifi(
      [loopback, lan('listening', '192.168.1.42', null)],
      [{ interfaceAlias: 'Ethernet', category: 'Public' }],
    );
    expect(html).toContain('Network profile: Wi-Fi — Unknown');
    expect(html).not.toContain('Ethernet — Public');
    // An unrelated Public adapter must not raise Wi-Fi troubleshooting.
    expect(html).not.toContain('The tablet may not reach this computer');
  });

  it('renders Unknown when a supported Windows host returns an empty profile list', () => {
    const html = renderWifi([loopback, lan('listening', '192.168.1.42', null)], []);
    expect(html).toContain('Network profile: Wi-Fi — Unknown');
  });

  it('does not claim Unknown when the host cannot report network profiles', () => {
    // A host that omits the field is unsupported, distinct from Windows returning [].
    const html = renderToStaticMarkup(
      <WifiCard
        settings={{
          ...settingsFixture,
          lanEnabled: true,
          lanInterface: 'Wi-Fi',
          lanInterfaces: [{ name: 'Wi-Fi', address: '192.168.1.42', family: 'IPv4' }],
          listeners: [loopback, lan('listening', '192.168.1.42', null)],
        }}
        hostname="127.0.0.1"
        onSaved={noop}
      />,
    );
    expect(html).toContain('http://192.168.1.42:4317');
    expect(html).not.toContain('Network profile');
    expect(html).not.toContain('— Unknown');
  });

  it('keeps the attempted interface profile when an Automatic bind fails', () => {
    const failedAutomatic: ListenerStatus = {
      kind: 'lan', address: '192.168.1.42', port: 4317, protocol: 'http', state: 'failed',
      error: 'EADDRINUSE', savedInterface: null, appliedInterface: null, appliedAddress: null,
      lastAddressChange: null,
    };
    const html = renderToStaticMarkup(
      <WifiCard
        settings={{
          ...settingsFixture,
          lanEnabled: true,
          lanInterface: null,
          lanInterfaces: [{ name: 'Wi-Fi', address: '192.168.1.42', family: 'IPv4' }],
          listeners: [loopback, failedAutomatic],
          networkProfiles: [{ interfaceAlias: 'Wi-Fi', category: 'Public' }],
        }}
        hostname="127.0.0.1"
        onSaved={noop}
      />,
    );
    expect(html).toContain('Network profile: Wi-Fi — Public');
    expect(html).toContain('The tablet may not reach this computer');
  });

  it('does not show troubleshooting for a listening Private network', () => {
    expect(needsLanTroubleshooting(false, lan('failed', null, 'EADDRNOTAVAIL'), publicProfile)).toBe(false);
    expect(needsLanTroubleshooting(true, undefined, publicProfile)).toBe(false);
    expect(needsLanTroubleshooting(true, lan('listening', '192.168.1.42', null), publicProfile)).toBe(true);
    expect(needsLanTroubleshooting(true, lan('listening', '192.168.1.42', null), privateProfile)).toBe(false);
  });

  it('builds listener chips and tablet URLs only from a real listening state', () => {
    expect(listenerChip(undefined)).toBeNull();
    expect(listenerChip(lan('off', null, null))).toEqual({ status: 'idle', label: 'Off' });
    expect(listenerChip(lan('failed', null, 'EACCES'))).toEqual({ status: 'failed', label: 'Failed (EACCES)' });
    expect(listenerAddress(lan('failed', '192.168.1.42', 'EADDRINUSE'))).toBeNull();
    expect(listenerAddress(lan('listening', 'fd12::10', null))).toBe('http://[fd12::10]:4317');
  });
});

describe('host alert settings', () => {
  it('applies a saved attention-requests setting to the live store without a reload', () => {
    useDashboard.setState({ attentionNotifications: false, agentRoles: null });
    applySavedSettingsToStore({
      ...settingsFixture,
      notifications: { ...settingsFixture.notifications, attentionRequests: true },
    });
    expect(useDashboard.getState().attentionNotifications).toBe(true);
  });

  it('offers a segmented 4 / 6 / 8 overview card choice and marks the saved value', () => {
    const html = renderToStaticMarkup(
      <OverviewCard settings={{ ...settingsFixture, overviewPanelCount: 6 }} onSaved={noop} />,
    );
    expect(html).toContain('Overview cards');
    expect(html).toContain('aria-label="Overview cards"');
    expect(html).toContain('>4<');
    expect(html).toContain('>8<');
    expect(html).toMatch(/aria-pressed="true"[^>]*>6</);
    expect(html.match(/aria-pressed="true"/g) ?? []).toHaveLength(1);
  });

  it('applies a saved overview card count to the live store', () => {
    useDashboard.setState({ overviewPanelCount: 4 });
    applySavedSettingsToStore({ ...settingsFixture, overviewPanelCount: 8 });
    expect(useDashboard.getState().overviewPanelCount).toBe(8);
  });

  it('shows the stored threshold and disables alert controls on paired devices', () => {
    const paired = renderToStaticMarkup(
      <NotificationsCard settings={settingsFixture} hostname="192.168.1.42" onSaved={noop} />,
    );
    expect(paired).toContain('Change this on the host PC');
    expect(paired).toMatch(/<input(?=[^>]*id="settings-context-warn")(?=[^>]*disabled)(?=[^>]*value="85")/);
    expect(paired.match(/<input(?=[^>]*type="checkbox")(?=[^>]*disabled)/g)).toHaveLength(6);

    const host = renderToStaticMarkup(
      <NotificationsCard settings={settingsFixture} hostname="localhost" onSaved={noop} />,
    );
    expect(host).not.toMatch(/<input(?=[^>]*id="settings-context-warn")(?=[^>]*disabled)/);
  });
});

describe('attention notification permission', () => {
  it('always saves the switch and keeps it off when permission is denied or unavailable', async () => {
    const denied = vi.fn(async (_enabled: boolean) => undefined);
    await expect(applyAttentionRequest(
      async (): Promise<AttentionPermission> => 'denied',
      denied,
    )).resolves.toBe('denied');
    expect(denied).toHaveBeenCalledWith(false);

    const threw = vi.fn(async (_enabled: boolean) => undefined);
    await expect(applyAttentionRequest(
      async (): Promise<AttentionPermission> => { throw new Error('requestPermission unavailable'); },
      threw,
    )).resolves.toBe('unsupported');
    expect(threw).toHaveBeenCalledWith(false);

    const granted = vi.fn(async (_enabled: boolean) => undefined);
    await expect(applyAttentionRequest(
      async (): Promise<AttentionPermission> => 'granted',
      granted,
    )).resolves.toBe('granted');
    expect(granted).toHaveBeenCalledWith(true);
  });

  it('offers a device-local permission control to paired devices', () => {
    const html = renderToStaticMarkup(
      <NotificationsCard
        settings={{ ...settingsFixture, notifications: { ...settingsFixture.notifications, attentionRequests: true } }}
        hostname="192.168.1.42"
        onSaved={noop}
      />,
    );
    expect(html).toContain('Browser notifications on this device');
  });
});

describe('revoke requires confirmation', () => {
  const device: PairedDeviceSummary = {
    deviceId: 'device-1',
    name: 'Galaxy Tab S5e',
    createdAt: '2026-11-28T08:00:00.000Z',
    lastSeen: null,
  };

  it('opens the dialog on request without calling the revoke API', async () => {
    const revoke = vi.fn(async (_deviceId: string): Promise<void> => undefined);
    const requested = reduceRevokeFlow(IDLE_REVOKE_FLOW, { type: 'request', device });
    expect(requested.target).toBe(device);
    expect(requested.revoking).toBe(false);
    expect(requested.error).toBeNull();
    // The dialog is open but nothing was confirmed, so the API gate stays closed.
    expect(IDLE_REVOKE_FLOW.target).toBeNull();
    await expect(confirmRevoke(IDLE_REVOKE_FLOW.target, revoke)).resolves.toBe(false);
    expect(revoke).not.toHaveBeenCalled();
    expect(reduceRevokeFlow(requested, { type: 'close' }).target).toBeNull();
  });

  it('renders a paired device row whose actions are never fired by rendering', () => {
    const onRevoke = vi.fn();
    const onRotate = vi.fn();
    const html = renderToStaticMarkup(
      <PairedDeviceRow device={device} onRevoke={onRevoke} onRotate={onRotate} />,
    );
    expect(html).toContain('Galaxy Tab S5e');
    expect(html).toContain('Rotate now');
    expect(html).toContain('Revoke');
    expect(html).toContain('Last seen unknown');
    expect(html).toContain('Last address unknown');
    expect(onRevoke).not.toHaveBeenCalled();
    expect(onRotate).not.toHaveBeenCalled();
  });

  it('row click handler only selects the target and never revokes', async () => {
    const revoke = vi.fn(async (_deviceId: string): Promise<void> => undefined);
    // Wire the spy through the only path that may call it, as WifiCard does on confirm.
    let state = IDLE_REVOKE_FLOW;
    const dispatch = (action: Parameters<typeof reduceRevokeFlow>[1]): void => {
      state = reduceRevokeFlow(state, action);
      if (action.type === 'confirm' && state.target) void confirmRevoke(state.target, revoke);
    };
    requestRevoke(dispatch, device);
    expect(state.target).toBe(device);
    expect(state.revoking).toBe(false);
    expect(revoke).not.toHaveBeenCalled();

    dispatch({ type: 'confirm' });
    expect(state.revoking).toBe(true);
    expect(revoke).toHaveBeenCalledWith('device-1');
    await Promise.resolve();
  });

  it('calls the revoke API only after the dialog is confirmed', async () => {
    const revoke = vi.fn(async (_deviceId: string): Promise<void> => undefined);
    const requested = reduceRevokeFlow(IDLE_REVOKE_FLOW, { type: 'request', device });
    const confirmed = reduceRevokeFlow(requested, { type: 'confirm' });
    expect(confirmed.revoking).toBe(true);

    await expect(confirmRevoke(confirmed.target, revoke)).resolves.toBe(true);
    expect(revoke).toHaveBeenCalledWith('device-1');

    const done = reduceRevokeFlow(confirmed, { type: 'success', device });
    expect(done.target).toBeNull();
    expect(done.notice).toBe('Galaxy Tab S5e was revoked.');
  });

  it('keeps the dialog open with the host error when revocation fails', () => {
    const requested = reduceRevokeFlow(IDLE_REVOKE_FLOW, { type: 'request', device });
    const failed = reduceRevokeFlow(reduceRevokeFlow(requested, { type: 'confirm' }), {
      type: 'failure',
      message: 'The device could not be revoked.',
    });
    expect(failed.target).toBe(device);
    expect(failed.revoking).toBe(false);
    expect(failed.error).toBe('The device could not be revoked.');
  });

  it('does nothing for an empty target', async () => {
    const revoke = vi.fn(async (_deviceId: string): Promise<void> => undefined);
    await expect(confirmRevoke(null, revoke)).resolves.toBe(false);
    expect(revoke).not.toHaveBeenCalled();
  });
});

describe('device token rotation', () => {
  const base = Date.parse('2026-11-01T00:00:00.000Z');
  const day = 24 * 60 * 60 * 1000;
  const device = (overrides: Partial<PairedDeviceSummary> = {}): PairedDeviceSummary => ({
    deviceId: 'device-1',
    name: 'Galaxy Tab S5e',
    createdAt: new Date(base).toISOString(),
    tokenIssuedAt: new Date(base).toISOString(),
    lastSeen: null,
    ...overrides,
  });

  it('is not due before the 30-day limit and is due exactly at it', () => {
    expect(tokenRotationDue(device(), base + TOKEN_ROTATION_INTERVAL_MS - 1)).toBe(false);
    expect(tokenRotationDue(device(), base + TOKEN_ROTATION_INTERVAL_MS)).toBe(true);
  });

  it('counts from the latest issuance and falls back to pairing time on older hosts', () => {
    const issued = base + 20 * day;
    expect(tokenRotationDue(device({ tokenIssuedAt: new Date(issued).toISOString() }), base + 31 * day)).toBe(false);
    const legacy = device();
    delete legacy.tokenIssuedAt;
    expect(tokenRotationDue(legacy, base + 31 * day)).toBe(true);
  });

  it('selects only the devices whose credential is due', () => {
    const devices = [
      device({ deviceId: 'fresh', tokenIssuedAt: new Date(base + 20 * day).toISOString() }),
      device({ deviceId: 'stale', tokenIssuedAt: new Date(base).toISOString() }),
    ];
    expect(devicesDueForRotation(devices, base + 31 * day).map((entry) => entry.deviceId)).toEqual(['stale']);
  });

  it('never treats an unparseable issuance timestamp as due', () => {
    expect(tokenRotationDue(device({ tokenIssuedAt: 'not-a-date' }), base + 31 * day)).toBe(false);
  });
});

describe('conversation capture confirmation', () => {
  it('requires confirmation when turning capture on or off', () => {
    expect(requiresCaptureConfirmation(false, true)).toBe(true);
    expect(requiresCaptureConfirmation(false, false)).toBe(false);
    expect(requiresCaptureConfirmation(true, true)).toBe(false);
    expect(requiresCaptureConfirmation(true, false)).toBe(true);
  });
});

describe('settings save', () => {
  it('keeps the old document and shows the host error when PATCH fails', async () => {
    const save = async (): Promise<typeof settingsFixture> => {
      throw new ApiRequestError(400, {
        code: 'invalid_settings',
        message: 'thresholds.contextWarnPct must be a number between 1 and 100',
      });
    };
    const result = await applySettingsChange(
      settingsFixture,
      thresholdPatch(settingsFixture, { contextWarnPct: 130 }),
      save,
    );
    expect(result.settings).toBe(settingsFixture);
    expect(result.settings.thresholds.contextWarnPct).toBe(85);
    expect(result.error).toBe('thresholds.contextWarnPct must be a number between 1 and 100');
  });

  it('explains that loopback-only settings must change on the host PC', async () => {
    const save = async (): Promise<typeof settingsFixture> => {
      throw new ApiRequestError(403, { code: 'loopback_only', message: 'Pairing may only be started from the host' });
    };
    const result = await applySettingsChange(settingsFixture, { lanEnabled: true }, save);
    expect(result.settings).toBe(settingsFixture);
    expect(result.error).toBe('Change this on the host PC');
  });

  it('adopts the document returned by the host', async () => {
    const updated = { ...settingsFixture, privacyMode: true };
    const result = await applySettingsChange(settingsFixture, { privacyMode: true }, async () => updated);
    expect(result.settings).toBe(updated);
    expect(result.error).toBeNull();
  });
});

describe('settings save merging', () => {
  it('keeps a sibling toggle saved while a second patch was built from the old document', () => {
    const latest: DashboardSettings = {
      ...settingsFixture,
      notifications: { ...settingsFixture.notifications, agentErrors: false },
    };
    const stalePatch = { notifications: { ...settingsFixture.notifications, stalled: false } };
    const rebased = rebaseSettingsPatch(latest, settingsFixture, stalePatch);
    expect(rebased.notifications).toMatchObject({ agentErrors: false, stalled: false, taskCompleted: true });
    expect(Object.keys(rebased)).toEqual(['notifications']);
  });

  it('rebases threshold patches without dropping the other threshold', () => {
    const latest: DashboardSettings = {
      ...settingsFixture,
      thresholds: { ...settingsFixture.thresholds, stallMinutes: 12 },
    };
    const rebased = rebaseSettingsPatch(latest, settingsFixture, thresholdPatch(settingsFixture, { contextWarnPct: 70 }));
    expect(rebased.thresholds).toEqual({ stallMinutes: 12, contextWarnPct: 70 });
  });

  it('passes scalar patches through unchanged', () => {
    const rebased = rebaseSettingsPatch(settingsFixture, settingsFixture, { privacyMode: true });
    expect(rebased).toEqual({ privacyMode: true });
  });

  it('merges a stale listener refresh without rolling back saved choices', () => {
    const latest = { ...settingsFixture, lanEnabled: false, lanInterface: 'Ethernet' };
    const refreshed = {
      ...settingsFixture,
      lanEnabled: true,
      lanInterface: null,
      lanLastAddress: '192.168.1.43',
      listeners: [],
      networkProfiles: [],
    };
    const merged = mergeNetworkSnapshot(latest, refreshed);
    expect(merged.lanEnabled).toBe(false);
    expect(merged.lanInterface).toBe('Ethernet');
    expect(merged.listeners).toBe(refreshed.listeners);
    expect(merged.networkProfiles).toEqual([]);
    expect(merged.lanLastAddress).toBe('192.168.1.43');
  });
});

describe('temporary conversation choices', () => {
  it('appends a stored auto-delete value that is not one of the presets', () => {
    const values = autoDeleteOptions(48).map((option) => option.value);
    expect(values).toContain('48');
    expect(autoDeleteOptions(48).find((option) => option.value === '48')?.label).toBe('After 48 hours');
    expect(autoDeleteOptions(null).map((option) => option.value)).toEqual(['session', '1', '24', '168']);
    expect(autoDeleteOptions(24)).toHaveLength(4);
  });

  it('appends a stored storage size that is not one of the presets', () => {
    expect(maxStorageOptions(128).map((option) => option.value)).toContain('128');
    expect(maxStorageOptions(2048).at(-1)?.label).toBe('2 GB');
    expect(maxStorageOptions(64)).toHaveLength(4);
    expect(maxStorageOptions(1024).find((option) => option.value === '1024')?.label).toBe('1 GB');
  });
});

describe('work session status label', () => {
  it('maps the raw status enum to readable text', () => {
    expect(workSessionStatusLabel('active')).toBe('Active');
    expect(workSessionStatusLabel('closing')).toBe('Closing');
    expect(workSessionStatusLabel('closed')).toBe('Closed');
  });
});

describe('wizard navigation', () => {
  it('walks the four steps without leaving the range', () => {
    expect(nextWizardStep('detect')).toBe('monitor');
    expect(nextWizardStep('monitor')).toBe('pair');
    expect(nextWizardStep('pair')).toBe('done');
    expect(nextWizardStep('done')).toBe('done');
    expect(previousWizardStep('done')).toBe('pair');
    expect(previousWizardStep('detect')).toBe('detect');
    expect(wizardProgress('detect')).toBe('Step 1 of 4');
    expect(wizardProgress('pair')).toBe('Step 3 of 4');
  });
});

describe('first-run setup visibility', () => {
  it('opens on request, or on a live first run with no integrations and no agents', () => {
    expect(shouldAutoOpenSetup({
      setupRequested: true, setupDone: true, ready: true, enabledIntegrations: 2, agentCount: 4, mode: 'demo',
    })).toBe(true);
    expect(shouldAutoOpenSetup({
      setupRequested: false, setupDone: false, ready: true, enabledIntegrations: 0, agentCount: 0, mode: 'live',
    })).toBe(true);
    expect(shouldAutoOpenSetup({
      setupRequested: false, setupDone: true, ready: true, enabledIntegrations: 0, agentCount: 0, mode: 'live',
    })).toBe(false);
    expect(shouldAutoOpenSetup({
      setupRequested: false, setupDone: false, ready: true, enabledIntegrations: 1, agentCount: 0, mode: 'live',
    })).toBe(false);
    expect(shouldAutoOpenSetup({
      setupRequested: false, setupDone: false, ready: false, enabledIntegrations: 0, agentCount: 0, mode: 'live',
    })).toBe(false);
  });

  it('never auto-opens over demo data', () => {
    expect(shouldAutoOpenSetup({
      setupRequested: false, setupDone: false, ready: true, enabledIntegrations: 0, agentCount: 0, mode: 'demo',
    })).toBe(false);
    expect(shouldAutoOpenSetup({
      setupRequested: false, setupDone: false, ready: true, enabledIntegrations: 0, agentCount: 0, mode: null,
    })).toBe(true);
  });
});
