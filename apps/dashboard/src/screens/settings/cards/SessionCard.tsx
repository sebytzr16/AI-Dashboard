import { useEffect, useRef, useState } from 'react';
import { Activity } from 'lucide-react';
import type { ReducedMotionPreference, SettingsResponse, WorkSession } from '@aidash/contracts';
import {
  ConfirmDialog, EmptyState, MeasuredValue, Panel, Tag, formatClock, formatDuration,
} from '../../../components/ui';
import { useDashboard } from '../../../store';
import {
  DIM_AFTER_MS, isWakeLockAvailable, useDimIdlePreference, useKeepAwakePreference, useWakeLockActive, wakeLockStatusText,
} from '../../../lib/kiosk';
import type { WakeLockStatus } from '../../../lib/kiosk';
import { endCurrentWorkSession, loadCurrentWorkSession } from '../api';
import { elapsedMs, workSessionStatusLabel } from '../logic';
import { useNow } from '../useNow';
import { useSettingsSave } from '../useSettingsSave';
import { FieldRow, SavingStatus, SettingToggle, SettingsError } from '../ui';

/**
 * Same confirmation copy and destructive flow as AppShell's top-bar action.
 * W4 owns the shared constant; this module mirrors it until the app shell exports it.
 */
export const END_SESSION_TITLE = 'End this monitoring session?';
export const END_SESSION_CONFIRM_LABEL = 'Delete and reset';
export const END_SESSION_CONFIRMATION = 'End this monitoring session and delete its collected prompts, responses, timeline details, temporary notes and session data? '
  + 'Original coding-tool histories, source code, and Git worktrees will not be touched.';

const MOTION_OPTIONS: readonly { value: ReducedMotionPreference; label: string }[] = [
  { value: 'system', label: 'Follow system preference' },
  { value: 'reduce', label: 'Reduce motion' },
  { value: 'no-preference', label: 'Allow motion' },
];

export interface SessionCardProps {
  settings: SettingsResponse;
  snapshotSession: WorkSession | null;
  onSaved: (settings: SettingsResponse) => void;
}

export function SessionCard({ settings, snapshotSession, onSaved }: SessionCardProps) {
  const { savingKey, error, save } = useSettingsSave(settings, onSaved);
  const [session, setSession] = useState<WorkSession | null>(null);
  const [ended, setEnded] = useState(false);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [endOpen, setEndOpen] = useState(false);
  const [targetId, setTargetId] = useState<string | null>(null);
  const [ending, setEnding] = useState(false);
  const [endError, setEndError] = useState<string | null>(null);
  const [endSuccess, setEndSuccess] = useState<string | null>(null);

  const keepAwake = useKeepAwakePreference();
  const dimIdle = useDimIdlePreference();
  const wakeLockActive = useWakeLockActive();
  const wakeLockStatus: WakeLockStatus = { available: isWakeLockAvailable(), active: wakeLockActive };
  const dimMinutes = Math.round(DIM_AFTER_MS / 60_000);

  useEffect(() => {
    let cancelled = false;
    loadCurrentWorkSession()
      .then((response) => {
        if (cancelled) return;
        setSession(response.workSession);
        setSessionError(null);
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        setSessionError(caught instanceof Error && caught.message ? caught.message : 'The current WorkSession is unavailable.');
      });
    return () => { cancelled = true; };
  }, []);

  // The live snapshot wins over the one-shot load: a session ended or started
  // elsewhere (top bar, host) replaces the stale copy and clears `ended`.
  const previousSnapshotSessionId = useRef<string | null>(null);
  useEffect(() => {
    const previousId = previousSnapshotSessionId.current;
    previousSnapshotSessionId.current = snapshotSession?.id ?? null;
    if (snapshotSession) {
      setEnded(false);
      setSession((current) => (current?.id === snapshotSession.id ? current : snapshotSession));
    } else if (previousId !== null) {
      setSession(null);
      setEnded(true);
    }
  }, [snapshotSession]);

  const activeSession = ended ? null : (snapshotSession ?? session);
  const now = useNow(activeSession ? 1000 : null);
  const elapsed = activeSession ? formatDuration(elapsedMs(activeSession.startedAt, now)) : null;

  function beginEndSession(): void {
    if (!activeSession) return;
    setTargetId(activeSession.id);
    setEndError(null);
    setEndSuccess(null);
    setEndOpen(true);
  }

  function closeEndDialog(): void {
    if (ending) return;
    setEndOpen(false);
    setTargetId(null);
    setEndError(null);
    setEndSuccess(null);
  }

  async function confirmEndSession(): Promise<void> {
    if (!targetId || ending) return;
    setEnding(true);
    setEndError(null);
    try {
      const result = await endCurrentWorkSession(targetId);
      if (result.workSessionId !== targetId) {
        throw new Error('The host reported a different WorkSession. Nothing was cleared locally.');
      }
      const state = useDashboard.getState();
      if (state.cursor.workSessionId === targetId) state.reset();
      setSession(null);
      setEnded(true);
      setEndSuccess(result.retainedAnonymousAggregates
        ? 'Session deleted. Only the opted-in anonymous totals were retained. Ready for a new session.'
        : 'Session deleted. Ready for a new session.');
    } catch (caught) {
      setEndError(caught instanceof Error && caught.message
        ? caught.message
        : 'Session cleanup could not be confirmed. Check the connection and try again.');
    } finally {
      setEnding(false);
    }
  }

  return (
    <Panel title="Session Management" subtitle="Current monitoring boundary and display choices">
      <SettingsError message={error} />
      <SavingStatus active={savingKey !== null} />
      <div className="settings-stack">
        {activeSession ? (
          <div className="session-current">
            <div className="session-current-head">
              <span className="settings-row-title">Current session</span>
              <Tag tone={activeSession.status === 'active' ? 'mint' : activeSession.status === 'closing' ? 'amber' : 'neutral'}>
                {workSessionStatusLabel(activeSession.status)}
              </Tag>
            </div>
            <div className="session-current-grid">
              <span className="settings-field">
                <span className="settings-row-help">Started at</span>
                <span className="bold tabular">{formatClock(activeSession.startedAt)}</span>
              </span>
              <span className="settings-field">
                <span className="settings-row-help">Elapsed</span>
                <span className="bold tabular">
                  {elapsed ?? <MeasuredValue value={null} unavailableReason="The session start time is unavailable" />}
                </span>
              </span>
              <span className="settings-field">
                <span className="settings-row-help">Content capture</span>
                <span className="bold">{activeSession.captureContent ? 'On' : 'Off'}</span>
              </span>
            </div>
            <button
              type="button"
              className="btn settings-danger-outline"
              onClick={beginEndSession}
            >
              <Activity size={16} aria-hidden="true" />
              Done Working for Today
            </button>
            <span className="settings-row-help">
              Ends this WorkSession, purges its collected content and resets the dashboard. Paired devices and settings are kept.
            </span>
          </div>
        ) : (
          <EmptyState
            title="No active monitoring session"
            description={sessionError ?? 'The host has no WorkSession open. Start a new one from the host service; this screen only ends the current session.'}
            icon={<Activity size={20} />}
          />
        )}

        <hr className="divider" />

        <div className="session-display">
          <span className="settings-row-title">Metrics &amp; display</span>
          <FieldRow label="Motion" htmlFor="settings-reduced-motion">
            <select
              id="settings-reduced-motion"
              className="settings-select"
              value={settings.reducedMotion}
              disabled={savingKey !== null}
              onChange={(event) => {
                void save('reducedMotion', { reducedMotion: event.target.value as ReducedMotionPreference });
              }}
            >
              {MOTION_OPTIONS.map(({ value, label }) => (
                <option key={value} value={value}>{label}</option>
              ))}
            </select>
          </FieldRow>
          <SettingToggle
            title="Hardware sampling"
            help="Opt in to local CPU, RAM, GPU and VRAM samples when this host can attribute them. Off by default; samples stay local."
            checked={settings.resourceSampling}
            busy={savingKey === 'resourceSampling'}
            onChange={(next) => { void save('resourceSampling', { resourceSampling: next }); }}
          />
          <p className="settings-info xs muted">
            Charts repaint at most once per second. This host stores no custom chart refresh rate, so the cadence stays fixed.
          </p>
        </div>

        <hr className="divider" />

        <div className="session-display">
          <span className="settings-row-title">Wall tablet</span>
          <SettingToggle
            title="Keep screen on"
            help="Holds a screen wake lock while this page is visible so the dashboard tablet does not sleep. On by default when the dashboard runs installed or full screen."
            checked={keepAwake.enabled}
            onChange={keepAwake.setEnabled}
          />
          <p className={`settings-row-help${wakeLockStatus.available ? '' : ' settings-reason'}`} role="status">
            {wakeLockStatusText(wakeLockStatus, keepAwake.enabled)}
          </p>
          <SettingToggle
            title="Dim when idle"
            help={`Fades the dashboard after ${dimMinutes} minutes without new events to reduce burn-in. An active alert keeps the dashboard bright; tap to wake.`}
            checked={dimIdle.enabled}
            onChange={dimIdle.setEnabled}
          />
          <div className="settings-row">
            <span className="settings-row-text">
              <span className="settings-row-title">Full screen</span>
              <span className="settings-row-help">
                Tap ⤢ in the top bar, or install the app: Chrome menu › Add to Home screen › Install (works on localhost/HTTPS).
              </span>
            </span>
          </div>
        </div>
        {sessionError && activeSession ? <p className="xs muted">{`Live session lookup failed: ${sessionError}`}</p> : null}
      </div>

      <ConfirmDialog
        open={endOpen}
        title={END_SESSION_TITLE}
        confirmLabel={END_SESSION_CONFIRM_LABEL}
        destructive
        busy={ending}
        error={endError}
        success={endSuccess}
        onConfirm={() => void confirmEndSession()}
        onClose={closeEndDialog}
      >
        {END_SESSION_CONFIRMATION}
      </ConfirmDialog>
    </Panel>
  );
}
