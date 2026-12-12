import { QrCode, WifiOff } from 'lucide-react';
import { useEffect, useReducer, useState } from 'react';
import type { PairedDeviceSummary, SettingsResponse } from '@aidash/contracts';
import { ConfirmDialog, Panel, StatusChip, Tag, formatRelativeAge } from '../../../components/ui';
import { beginPairing, loadPairedDevices, loadSettings, revokePairedDevice } from '../api';
import {
  CONNECTION_NOTICE, IDLE_REVOKE_FLOW, LAN_STATUS_REFRESH_MS, confirmRevoke, deviceCountLabel, errorText,
  formatCountdown, formatTimestamp, isHostDevice, listenerAddress, listenerChip, needsLanTroubleshooting,
  reduceRevokeFlow, remainingSeconds, renderPairingQr, requestRevoke,
} from '../logic';
import { useNow } from '../useNow';
import { useSettingsSave } from '../useSettingsSave';
import { FieldRow, InlineSpinner, SavingStatus, SettingToggle, SettingsError } from '../ui';

export interface WifiCardProps {
  settings: SettingsResponse;
  hostname: string;
  onSaved: (settings: SettingsResponse) => void;
  /** Adopt a listener refresh; defaults to onSaved so the card updates in place. */
  onRefreshed?: (settings: SettingsResponse) => void;
}

interface PairingInvite {
  url: string;
  code: string;
  expiresAt: string;
  qrSvg: string;
}

export interface PairedDeviceRowProps {
  device: PairedDeviceSummary;
  /** Opens the confirmation dialog; it must never revoke directly. */
  onRevoke: (device: PairedDeviceSummary) => void;
}

export function PairedDeviceRow({ device, onRevoke }: PairedDeviceRowProps) {
  return (
    <li className="pairing-device">
      <span className="pairing-device-text">
        <span className="bold truncate">{device.name || 'Paired device'}</span>
        <span className="xs muted">
          {`Paired ${formatTimestamp(device.createdAt)} · Last seen ${device.lastSeen ? `${formatRelativeAge(device.lastSeen)} ago` : 'never'}`}
        </span>
      </span>
      <button type="button" className="btn btn-quiet" onClick={() => onRevoke(device)}>
        Revoke
      </button>
    </li>
  );
}

export function WifiCard({ settings, hostname, onSaved, onRefreshed }: WifiCardProps) {
  const { savingKey, error, save } = useSettingsSave(settings, onSaved);
  const refreshSettings = onRefreshed ?? onSaved;
  const host = isHostDevice(hostname);
  const [devices, setDevices] = useState<readonly PairedDeviceSummary[] | null>(null);
  const [devicesError, setDevicesError] = useState<string | null>(null);
  const [devicesTick, setDevicesTick] = useState(0);
  const [invite, setInvite] = useState<PairingInvite | null>(null);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [revoke, dispatchRevoke] = useReducer(reduceRevokeFlow, IDLE_REVOKE_FLOW);
  const now = useNow(invite ? 1000 : null);

  useEffect(() => {
    if (!host) return;
    let cancelled = false;
    loadPairedDevices()
      .then((response) => {
        if (cancelled) return;
        setDevices(response.devices);
        setDevicesError(null);
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        setDevices([]);
        setDevicesError(errorText(caught, 'Paired devices are not available.'));
      });
    return () => { cancelled = true; };
  }, [host, devicesTick]);

  // The host rebinds LAN after a DHCP change; follow it without a save or reload.
  useEffect(() => {
    if (!settings.lanEnabled) return;
    let cancelled = false;
    const timer = setInterval(() => {
      // A transient failure keeps the last confirmed listener state; the next tick retries.
      loadSettings()
        .then((next) => {
          if (!cancelled) refreshSettings(next);
        })
        .catch(() => undefined);
    }, LAN_STATUS_REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [settings.lanEnabled, refreshSettings]);

  async function startPairing(): Promise<void> {
    setPairingBusy(true);
    setPairingError(null);
    setCopyState('idle');
    try {
      const result = await beginPairing();
      const qrSvg = await renderPairingQr(result.pairingUrl);
      setInvite({
        url: result.pairingUrl,
        code: result.code.trim(),
        expiresAt: result.expiresAt,
        qrSvg,
      });
    } catch (caught) {
      setPairingError(errorText(caught, 'Pairing could not be started.'));
    } finally {
      setPairingBusy(false);
    }
  }

  async function copyUrl(): Promise<void> {
    if (!invite) return;
    try {
      if (!navigator.clipboard) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(invite.url);
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
  }

  async function handleRevoke(): Promise<void> {
    const target = revoke.target;
    if (!target || revoke.revoking) return;
    dispatchRevoke({ type: 'confirm' });
    try {
      await confirmRevoke(target, async (deviceId) => {
        await revokePairedDevice(deviceId);
      });
      dispatchRevoke({ type: 'success', device: target });
      setDevicesTick((tick) => tick + 1);
    } catch (caught) {
      dispatchRevoke({ type: 'failure', message: errorText(caught, 'The device could not be revoked.') });
    }
  }

  const remaining = invite ? remainingSeconds(invite.expiresAt, now) : null;
  const deviceCount = devices === null ? null : devices.length;
  const saving = savingKey !== null;
  const selectedInterface = settings.lanInterface;
  const automaticInterface = settings.automaticLanAddress === null
    ? 'unavailable'
    : settings.automaticLanAddress ?? 'primary interface';
  const interfaceAvailable = settings.lanInterfaces.some(({ name }) => name === selectedInterface);
  const lanResolvable = settings.lanResolvable ?? (selectedInterface === null
    ? settings.lanInterfaces.some(({ family, virtual }) => !virtual && family === 'IPv4')
    : interfaceAvailable);
  const lanUnavailable = settings.lanEnabled && !lanResolvable;
  const lanListener = settings.listeners?.find(({ kind }) => kind === 'lan');
  const lanChip = listenerChip(lanListener);
  const tabletUrl = listenerAddress(lanListener);
  const appliedInterface = lanListener?.appliedInterface
    ?? settings.lanInterfaces.find(({ address }) => address === lanListener?.appliedAddress)?.name
    ?? null;
  const profileInterface = appliedInterface ?? selectedInterface;
  const networkProfile = profileInterface === null
    ? undefined
    : settings.networkProfiles?.find(({ interfaceAlias }) => interfaceAlias === profileInterface);
  const hasProfiles = (settings.networkProfiles?.length ?? 0) > 0;
  const profileLabel = profileInterface === null
    ? null
    : networkProfile
      ? `${networkProfile.interfaceAlias} — ${networkProfile.category}`
      : `${profileInterface} — Unknown`;
  const showTroubleshooting = needsLanTroubleshooting(settings.lanEnabled, lanListener, networkProfile);
  const interfaceChoices = settings.lanInterfaces.filter((entry, index, all) =>
    all.findIndex(({ name }) => name === entry.name) === index);

  return (
    <Panel
      title="Local Wi-Fi Connection"
      subtitle="Tablet and devices on your local network"
      badge={(
        <span className="settings-status-inline">
          {settings.restartRequired
            ? <StatusChip status="idle" label="Restart the host to apply" />
            : lanChip
              ? <StatusChip status={lanChip.status} label={lanChip.label} />
              : lanUnavailable
                ? <StatusChip status="idle" label="LAN interface unavailable" />
                : <StatusChip status={settings.lanEnabled ? 'active' : 'idle'} label={settings.lanEnabled ? 'LAN enabled' : 'Loopback only'} />}
          <span className="xs muted">{deviceCountLabel(deviceCount)}</span>
        </span>
      )}
    >
      <SettingsError message={error} />
      <SavingStatus active={savingKey !== null} />
      <div className="settings-stack">
        <SettingToggle
          title="Local network (LAN)"
          help={!host ? 'Change this on the host PC' : 'Restart the host after enabling or disabling LAN access.'}
          checked={settings.lanEnabled}
          disabled={!host || saving}
          busy={savingKey === 'lanEnabled'}
          onChange={(next) => { void save('lanEnabled', { lanEnabled: next }); }}
        />
        <FieldRow
          label="Network interface"
          htmlFor="settings-lan-interface"
          help="The host follows this interface's address automatically; switching interfaces needs a restart."
        >
          <select
            id="settings-lan-interface"
            className="settings-select"
            value={selectedInterface ?? ''}
            disabled={!host || saving}
            onChange={(event) => { void save('lanInterface', { lanInterface: event.target.value || null }); }}
          >
            <option value="">Automatic ({automaticInterface})</option>
            {selectedInterface && !interfaceAvailable
              ? <option value={selectedInterface}>{selectedInterface} (unavailable)</option>
              : null}
            {interfaceChoices.map(({ name, address, virtual }) => (
              <option key={`${name}:${address}`} value={name}>
                {name} ({address}){virtual ? ' — virtual — manual only' : ''}
              </option>
            ))}
          </select>
        </FieldRow>

        {settings.listeners !== undefined ? (
          <div className="settings-listener" aria-label="Listener status">
            <span className="settings-row-title">Listener status</span>
            {settings.listeners.map((listener) => {
              const chip = listenerChip(listener);
              return (
                <div className="settings-listener-row" key={listener.kind}>
                  <span className="settings-listener-name">
                    {listener.kind === 'lan' ? 'Local network' : 'Loopback'}
                  </span>
                  {chip ? <StatusChip status={chip.status} label={chip.label} /> : null}
                  <span className="xs muted">
                    {listener.state === 'listening'
                      ? `${listener.address}:${listener.port}`
                      : listener.error ?? 'Not running'}
                  </span>
                </div>
              );
            })}
            {tabletUrl ? (
              <span className="settings-row-help">
                Open this address on the tablet:
                {' '}<code className="pairing-url break-anywhere">{tabletUrl}</code>
              </span>
            ) : null}
            {lanListener?.lastAddressChange ? (
              <span className="settings-row-help">
                {`LAN address changed automatically at ${formatTimestamp(lanListener.lastAddressChange)}.`}
              </span>
            ) : null}
            {hasProfiles && profileLabel ? (
              <span className="settings-row-help">{`Network profile: ${profileLabel}`}</span>
            ) : null}
          </div>
        ) : null}

        {showTroubleshooting ? (
          <div className="settings-notice" role="note">
            <WifiOff size={18} aria-hidden="true" />
            <span className="settings-notice-text">
              <span className="settings-row-title">The tablet may not reach this computer</span>
              <ul className="settings-troubleshoot">
                <li>Windows: set this Wi-Fi network to Private under Settings → Network &amp; internet → Wi-Fi.</li>
                <li>Allow Node.js on Private networks in Windows Defender Firewall.</li>
                <li>Use the same Wi-Fi network, not a guest or isolated network.</li>
                <li>VPN apps may hide this computer on the LAN; disconnect the VPN or allow local traffic.</li>
              </ul>
            </span>
          </div>
        ) : null}

        <hr className="divider" />

        {host ? (
          <div className="pairing-block">
            <div className="pairing-head">
              <span className="settings-row-title">Pair a tablet</span>
              {invite && remaining !== null
                ? <Tag tone={remaining <= 0 ? 'coral' : 'amber'}>{remaining <= 0 ? 'Invitation expired' : `Expires in ${formatCountdown(remaining)}`}</Tag>
                : null}
            </div>
            <SettingsError message={pairingError} />
            {invite ? (
              <div className="pairing-layout">
                <div className="pairing-qr">
                  {/*
                    QRCode emits a standalone <svg> of paths/rects with no scripts. The
                    pairing URL is generated by the host; the dashboard never stores it.
                  */}
                  <span
                    className="pairing-qr-svg"
                    role="img"
                    aria-label="Pairing QR code"
                    dangerouslySetInnerHTML={{ __html: invite.qrSvg }}
                  />
                </div>
                <div className="pairing-details">
                  <span className="settings-row-help">Scan with the tablet camera, or open this URL on the tablet. The code is single-use.</span>
                  <code className="pairing-url break-anywhere">{invite.url}</code>
                  <div className="row">
                    <button type="button" className="btn btn-quiet" onClick={() => void copyUrl()}>
                      Copy URL
                    </button>
                    <button type="button" className="btn" onClick={() => void startPairing()} disabled={pairingBusy}>
                      {pairingBusy ? <InlineSpinner label="Creating code" /> : null}
                      New code
                    </button>
                  </div>
                  {copyState === 'copied' ? <span className="xs" role="status">Copied to the clipboard.</span> : null}
                  {copyState === 'failed' ? <span className="xs" role="status">Clipboard unavailable — select the URL manually.</span> : null}
                  {invite.code ? (
                    <span className="settings-row-help">
                      Confirmation code: <span className="mono bold">{invite.code}</span>
                    </span>
                  ) : null}
                  {remaining === 0
                    ? <span className="settings-error" role="status">This invitation expired. Create a new code.</span>
                    : null}
                </div>
              </div>
            ) : (
              <div className="pairing-start">
                <button type="button" className="btn btn-primary" onClick={() => void startPairing()} disabled={pairingBusy}>
                  {pairingBusy ? <InlineSpinner label="Preparing pairing" /> : <QrCode size={16} aria-hidden="true" />}
                  Pair a tablet
                </button>
                <span className="xs muted">A short-lived, single-use pairing code is shown here; it never leaves this screen.</span>
              </div>
            )}
          </div>
        ) : (
          <div className="settings-notice" role="note">
            <WifiOff size={18} aria-hidden="true" />
            <span className="settings-notice-text">
              <span className="settings-row-title">Open Settings on the host PC to pair</span>
              <span className="settings-row-help">Pairing can only be started from the computer that runs the AI Dashboard host service.</span>
            </span>
          </div>
        )}

        {host ? (
          <div className="pairing-devices">
            <span className="settings-row-title">Paired devices</span>
            {devicesError ? <SettingsError message={devicesError} /> : null}
            {devices === null ? (
              <span className="xs muted">Loading paired devices…</span>
            ) : devices.length === 0 ? (
              <span className="xs muted">No tablet is paired yet.</span>
            ) : (
              <ul className="pairing-device-list" aria-label="Paired devices">
                {devices.map((device) => (
                  <PairedDeviceRow
                    key={device.deviceId}
                    device={device}
                    onRevoke={(target) => requestRevoke(dispatchRevoke, target)}
                  />
                ))}
              </ul>
            )}
            {revoke.notice ? <p className="xs" role="status">{revoke.notice}</p> : null}
          </div>
        ) : null}

        <p className="settings-info xs muted">{CONNECTION_NOTICE}</p>
      </div>

      <ConfirmDialog
        open={revoke.target !== null}
        title="Revoke this device?"
        confirmLabel="Revoke device"
        destructive
        busy={revoke.revoking}
        error={revoke.error}
        onConfirm={() => void handleRevoke()}
        onClose={() => {
          dispatchRevoke({ type: 'close' });
        }}
      >
        {revoke.target
          ? `${revoke.target.name || 'This device'} loses access immediately and must pair again with a new code. Its already-received plaintext stays in that browser until it is closed.`
          : null}
      </ConfirmDialog>
    </Panel>
  );
}
