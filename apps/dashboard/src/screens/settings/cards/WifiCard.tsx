import { QrCode, WifiOff } from 'lucide-react';
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { PairedDeviceSummary, SettingsResponse, UpdateSettingsRequest } from '@aidash/contracts';
import { ConfirmDialog, Panel, StatusChip, Tag, formatRelativeAge } from '../../../components/ui';
import {
  beginPairing, loadPairedDevices, loadSettings, renamePairedDevice, revokePairedDevice, rotatePairedDevice,
} from '../api';
import {
  DEVICE_LABEL_MAX_LENGTH, IDLE_REVOKE_FLOW, IDLE_ROTATE_FLOW, LAN_STATUS_REFRESH_MS,
  PAIRING_QR_TARGET_PX, confirmRevoke, connectionNotice, deviceCountLabel, errorText, formatCountdown,
  formatTimestamp, isHostDevice,
  listenerAddress, listenerChip, mergeNetworkSnapshot, needsLanTroubleshooting, pairingQrWidth, reduceRevokeFlow,
  reduceRotateFlow, remainingSeconds, renderPairingQr, requestRevoke, requestRotate, rotationDueNotice,
  validateDeviceLabel,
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
  /** Saves the trimmed label through the host; resolves after persistence. */
  onRename?: (device: PairedDeviceSummary, label: string) => Promise<void>;
  /** Issues a new token for this device; the old one stops working immediately. */
  onRotate?: (device: PairedDeviceSummary) => void;
  /** True while this device's token is being rotated. */
  rotating?: boolean;
}

export function PairedDeviceRow({ device, onRevoke, onRename, onRotate, rotating = false }: PairedDeviceRowProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(device.name);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputId = `pairing-device-label-${device.deviceId}`;

  useEffect(() => {
    if (!editing) setDraft(device.name);
  }, [device.name, editing]);

  function startRename(): void {
    setDraft(device.name);
    setError(null);
    setEditing(true);
  }

  function cancelRename(): void {
    setDraft(device.name);
    setError(null);
    setEditing(false);
  }

  async function saveRename(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!onRename || saving) return;
    const invalid = validateDeviceLabel(draft);
    if (invalid) {
      setError(invalid);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await onRename(device, draft.trim());
      setEditing(false);
    } catch (caught) {
      setError(errorText(caught, 'The device label could not be saved.'));
    } finally {
      setSaving(false);
    }
  }

  if (editing) {
    return (
      <li className="pairing-device">
        <form className="pairing-device-edit" onSubmit={(event) => void saveRename(event)}>
          <label className="settings-row-help" htmlFor={inputId}>Device label</label>
          <input
            id={inputId}
            className="settings-input"
            type="text"
            value={draft}
            maxLength={DEVICE_LABEL_MAX_LENGTH}
            autoComplete="off"
            aria-label="Device label"
            onChange={(event) => setDraft(event.target.value)}
          />
          <span className="pairing-device-actions">
            <button type="button" className="btn btn-quiet" onClick={cancelRename} disabled={saving}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={saving}>
              {saving ? <InlineSpinner label="Saving device label" /> : null}
              Save
            </button>
          </span>
          {error ? <span className="settings-error" role="alert">{error}</span> : null}
        </form>
      </li>
    );
  }

  return (
    <li className="pairing-device">
      <span className="pairing-device-text">
        <span className="bold truncate">{device.name || 'Paired device'}</span>
        {device.model ? <span className="xs muted">{device.model}</span> : null}
        <span className="xs muted">
          {`Paired ${formatTimestamp(device.createdAt)} · Last seen ${device.lastSeen ? `${formatRelativeAge(device.lastSeen)} ago` : 'unknown'} · Last address ${device.lastAddress ?? 'unknown'}`}
        </span>
      </span>
      <span className="pairing-device-actions">
        {onRename ? (
          <button type="button" className="btn btn-quiet" onClick={startRename}>
            Rename
          </button>
        ) : null}
        {onRotate ? (
          <button type="button" className="btn btn-quiet" onClick={() => onRotate(device)} disabled={rotating}>
            Rotate now
          </button>
        ) : null}
        <button type="button" className="btn btn-quiet" onClick={() => onRevoke(device)}>
          Revoke
        </button>
      </span>
    </li>
  );
}

/** Room for the QR card's padding and border inside its grid column. */
const PAIRING_QR_CARD_INSET_PX = 20;

export interface PairingQrProps {
  url: string;
  svg: string;
  /** Largest width the white QR card may use. */
  availableWidth?: number;
}

/**
 * White QR card sized to the largest whole-module multiple that fits the panel, so
 * a constrained card never resamples the modules into a blur.
 */
export function PairingQr({ url, svg, availableWidth = PAIRING_QR_TARGET_PX }: PairingQrProps) {
  const width = pairingQrWidth(url, Math.min(availableWidth, PAIRING_QR_TARGET_PX));
  return (
    <div className="pairing-qr">
      {/*
        QRCode emits a standalone <svg> of paths/rects with no scripts. The
        pairing URL is generated by the host; the dashboard never stores it.
      */}
      <span
        className="pairing-qr-svg"
        role="img"
        aria-label="Pairing QR code"
        style={{ width: `${width}px` }}
        dangerouslySetInnerHTML={{ __html: svg }}
      />
    </div>
  );
}

export function WifiCard({ settings, hostname, onSaved, onRefreshed }: WifiCardProps) {
  const { savingKey, error, save: saveConfirmed } = useSettingsSave(settings, onSaved);
  const refreshSettings = onRefreshed ?? onSaved;
  // The newest settings document, so a delayed poll merges into it instead of
  // replacing a value the user just saved.
  const latestSettings = useRef(settings);
  latestSettings.current = settings;
  const saveEpoch = useRef(0);
  const save = useCallback((key: string, patch: UpdateSettingsRequest) => {
    // A poll already in flight when a save starts is stale; discard its response.
    saveEpoch.current += 1;
    return saveConfirmed(key, patch);
  }, [saveConfirmed]);
  const host = isHostDevice(hostname);
  const [devices, setDevices] = useState<readonly PairedDeviceSummary[] | null>(null);
  const [devicesError, setDevicesError] = useState<string | null>(null);
  const [devicesTick, setDevicesTick] = useState(0);
  const [invite, setInvite] = useState<PairingInvite | null>(null);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [revoke, dispatchRevoke] = useReducer(reduceRevokeFlow, IDLE_REVOKE_FLOW);
  const [rotate, dispatchRotate] = useReducer(reduceRotateFlow, IDLE_ROTATE_FLOW);
  const [tokenCopy, setTokenCopy] = useState<'idle' | 'copied' | 'failed'>('idle');
  const now = useNow(invite ? 1000 : null);
  const layoutRef = useRef<HTMLDivElement>(null);
  const [qrAvailable, setQrAvailable] = useState<number | null>(null);

  // Keep the QR card on an integer module scale even when its column is constrained.
  useEffect(() => {
    const node = layoutRef.current;
    if (!node) return;
    const update = (): void => {
      const width = Math.floor(node.getBoundingClientRect().width);
      setQrAvailable(width > PAIRING_QR_CARD_INSET_PX ? width - PAIRING_QR_CARD_INSET_PX : null);
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, [invite]);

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
  // Keep polling while LAN is saved on or any LAN listener survives: a listener that
  // is failed or between binds still represents a socket that may recover, and one
  // left over from a previous setting remains active until the host restarts.
  const lanListenerAlive = settings.listeners?.some((listener) =>
    listener.kind === 'lan' && listener.state !== 'off') ?? false;
  const lanPolling = settings.lanEnabled || settings.restartRequired === true || lanListenerAlive;
  useEffect(() => {
    if (!lanPolling) return;
    let cancelled = false;
    let inFlight = false;
    const timer = setInterval(() => {
      // One poll at a time; the next tick waits for this request to settle.
      if (inFlight) return;
      const epoch = saveEpoch.current;
      inFlight = true;
      // A transient failure keeps the last confirmed listener state; the next tick retries.
      loadSettings()
        .then((next) => {
          if (cancelled || epoch !== saveEpoch.current) return;
          refreshSettings(mergeNetworkSnapshot(latestSettings.current, next));
        })
        .catch(() => undefined)
        .finally(() => { inFlight = false; });
    }, LAN_STATUS_REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [lanPolling, refreshSettings]);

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

  async function handleRename(target: PairedDeviceSummary, label: string): Promise<void> {
    const result = await renamePairedDevice(target.deviceId, label);
    setDevices((current) => current === null
      ? current
      : current.map((device) => (device.deviceId === result.device.deviceId
        ? { ...device, name: result.device.name }
        : device)));
  }

  async function handleRotate(): Promise<void> {
    const target = rotate.target;
    if (!target || rotate.rotating) return;
    dispatchRotate({ type: 'confirm' });
    setTokenCopy('idle');
    try {
      const result = await rotatePairedDevice(target.deviceId);
      dispatchRotate({ type: 'success', deviceToken: result.deviceToken });
      setDevicesTick((tick) => tick + 1);
    } catch (caught) {
      dispatchRotate({ type: 'failure', message: errorText(caught, 'The device token could not be rotated.') });
    }
  }

  async function copyToken(): Promise<void> {
    if (!rotate.token) return;
    try {
      if (!navigator.clipboard) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(rotate.token);
      setTokenCopy('copied');
    } catch {
      setTokenCopy('failed');
    }
  }

  const remaining = invite ? remainingSeconds(invite.expiresAt, now) : null;
  const deviceCount = devices === null ? null : devices.length;
  const dueNotice = devices === null ? null : rotationDueNotice(devices);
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
  // A failed bind still names the adapter it attempted, so its profile stays visible.
  const attemptedInterface = lanListener?.appliedInterface
    ?? settings.lanInterfaces.find(({ address }) => address === lanListener?.address)?.name
    ?? null;
  const profileInterface = appliedInterface ?? selectedInterface ?? attemptedInterface;
  const networkProfile = profileInterface === null
    ? undefined
    : settings.networkProfiles?.find(({ interfaceAlias }) => interfaceAlias === profileInterface);
  // An empty Windows profile list still means the host can answer: render Unknown.
  const profilesAvailable = settings.networkProfiles !== undefined;
  const profileLabel = profileInterface === null
    ? null
    : networkProfile
      ? `${networkProfile.interfaceAlias} — ${networkProfile.category}`
      : `${profileInterface} — Unknown`;
  // Troubleshooting follows the socket actually serving LAN, not the saved toggle.
  const lanServing = settings.lanEnabled || lanListener?.state === 'listening';
  const showTroubleshooting = needsLanTroubleshooting(lanServing, lanListener, networkProfile);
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
            {profilesAvailable && profileLabel ? (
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
              <div className="pairing-layout" ref={layoutRef}>
                <PairingQr
                  url={invite.url}
                  svg={invite.qrSvg}
                  {...(qrAvailable === null ? {} : { availableWidth: qrAvailable })}
                />
                <div className="pairing-details">
                  <label className="settings-row-help" htmlFor="pairing-invitation-url">Invitation link</label>
                  <input
                    id="pairing-invitation-url"
                    className="pairing-url"
                    type="text"
                    readOnly
                    value={invite.url}
                    aria-describedby="pairing-invitation-help"
                    onFocus={(event) => event.currentTarget.select()}
                  />
                  <span className="settings-row-help" id="pairing-invitation-help">
                    Scan with the tablet camera, or copy this link to the tablet. The invitation is single-use.
                  </span>
                  <div className="row">
                    <button type="button" className="btn btn-quiet" onClick={() => void copyUrl()}>
                      Copy
                    </button>
                    <button type="button" className="btn" onClick={() => void startPairing()} disabled={pairingBusy}>
                      {pairingBusy ? <InlineSpinner label="Creating invitation" /> : null}
                      New invitation
                    </button>
                  </div>
                  {copyState === 'copied' ? <span className="xs" role="status">Copied to the clipboard.</span> : null}
                  {copyState === 'failed' ? <span className="xs" role="status">Clipboard unavailable — select the link manually.</span> : null}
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
            {dueNotice ? (
              <div className="settings-notice" role="note">
                <span className="settings-notice-text">
                  <span className="settings-row-title">Rotation due</span>
                  <span className="settings-row-help">{dueNotice}</span>
                </span>
              </div>
            ) : null}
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
                    rotating={rotate.rotating && rotate.target?.deviceId === device.deviceId}
                    onRevoke={(target) => requestRevoke(dispatchRevoke, target)}
                    onRename={handleRename}
                    onRotate={(target) => requestRotate(dispatchRotate, target)}
                  />
                ))}
              </ul>
            )}
            {revoke.notice ? <p className="xs" role="status">{revoke.notice}</p> : null}
          </div>
        ) : null}

        <p className="settings-info xs muted">
          {lanListener?.protocol === 'https'
            ? 'Local network only · No internet required · LAN traffic uses HTTPS'
            : connectionNotice(settings)}
        </p>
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

      <ConfirmDialog
        open={rotate.target !== null}
        title="Rotate this device token?"
        confirmLabel="Rotate token"
        busy={rotate.rotating}
        error={rotate.error}
        success={rotate.token ? 'New token issued. The previous token no longer works.' : null}
        onConfirm={() => void handleRotate()}
        onClose={() => {
          dispatchRotate({ type: 'close' });
        }}
      >
        {rotate.token ? (
          <span className="settings-stack">
            <span className="settings-row-help">
              Copy this token now — it is shown once and cannot be recovered. Configure the device with it; its previous
              credential already stopped working.
            </span>
            <input
              className="pairing-url break-anywhere"
              type="text"
              readOnly
              aria-label="New device token"
              value={rotate.token}
              onFocus={(event) => event.currentTarget.select()}
            />
            <span className="row">
              <button type="button" className="btn btn-quiet" onClick={() => void copyToken()}>
                Copy token
              </button>
              {tokenCopy === 'copied' ? <span className="xs" role="status">Copied to the clipboard.</span> : null}
              {tokenCopy === 'failed' ? <span className="xs" role="status">Clipboard unavailable — select the token manually.</span> : null}
            </span>
          </span>
        ) : rotate.target ? (
          `${rotate.target.name || 'This device'} gets a new token. The current token stops working immediately and the device disconnects until it is configured with the new one. This host cannot install the token on the device for you.`
        ) : null}
      </ConfirmDialog>
    </Panel>
  );
}
