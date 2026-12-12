import {
  Activity, Bell, Circle, Clock3, Eye, EyeOff, GitFork, LayoutGrid, Loader2, Maximize2, Minimize2, Settings, Stethoscope,
  SunDim, Wifi, WifiOff,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import type { EndWorkSessionRequest, EndWorkSessionResponse, SettingsResponse } from '@aidash/contracts';
import { DEFAULT_AGENT_ROLES, DEFAULT_OVERVIEW_PANEL_COUNT } from '@aidash/contracts';
import { Agent } from '../screens/agent';
import { Doctor } from '../screens/doctor';
import { Glance } from '../screens/glance';
import { useAutoGlance } from '../screens/glance/useIdleGlance';
import { OfflineStart } from '../screens/offline';
import { Overview } from '../screens/overview';
import { Pair } from '../screens/pair';
import { Performance } from '../screens/performance';
import { DashboardSettingsScreen } from '../screens/settings';
import { Timeline } from '../screens/timeline';
import { Workflow } from '../screens/workflow';
import { useDashboard } from '../store';
import { connectionPill, projectDisplayName } from '../store/selectors';
import type { ConnectionPillStatus } from '../store/selectors';
import { postJson, getJson, rotateOwnTokenIfDue } from '../net/api';
import { requestReconnect } from '../net/stream';
import { rememberHost } from '../net/hostProbe';
import {
  isWakeLockAvailable, useDimIdlePreference, useFullscreen, useIdleDim, useKeepAwakePreference, useWakeLock, useWakeLockActive,
} from '../lib/kiosk';
import { AttentionAlerts } from '../components/AttentionAlerts';
import { ConfirmDialog, EmptyState, ErrorBoundary, IconButton, ShortcutHelp, formatRelativeAge } from '../components/ui';
import { NoProjectsNote } from '../components/states/EmptyStates';
import { useNow } from '../screens/settings/useNow';
import { AlertsCenter } from './AlertsCenter';
import { selectAlertItems, unacknowledgedAlertCount, useAcknowledgedAlerts } from './alerts';
import { AttentionBadge } from '../components/AttentionBadge';
import { useAttentionNotifications } from './useAttentionNotifications';
import {
  agentIdFromPath, isPairingPath, isPairingRequired, navigate, unauthorizedPairPath, useCurrentPath,
} from './router';
import { useGlobalShortcuts } from './useGlobalShortcuts';
import { useOfflineStart } from './useOfflineStart';

export { navigate } from './router';

const tabs = [
  { path: '/overview', label: 'Overview', Icon: LayoutGrid },
  { path: '/performance', label: 'Performance', Icon: Activity },
  { path: '/workflow', label: 'Workflow', Icon: GitFork },
  { path: '/timeline', label: 'Timeline', Icon: Clock3 },
] as const;

/** How often a long-running tablet re-checks its own credential for the 30-day rotation. */
const TOKEN_ROTATION_CHECK_MS = 60 * 60 * 1000;

function ConnectionIcon({ status }: { status: ConnectionPillStatus }) {
  if (status === 'demo') return <Circle size={8} fill="currentColor" aria-hidden="true" />;
  if (status === 'connected') return <Wifi size={14} aria-hidden="true" />;
  if (status === 'disconnected') return <WifiOff size={14} aria-hidden="true" />;
  if (status === 'reconnecting' || status === 'connecting') return <Loader2 size={14} aria-hidden="true" />;
}

const CONFIRMATION_TEXT = 'End this monitoring session and delete its collected prompts, responses, timeline details, temporary notes and session data? '
  + 'Original coding-tool histories, source code, and Git worktrees will not be touched.';

/** Warn once per page load when saved roles cannot be fetched. */
let agentRolesFallbackWarned = false;

function DoneButton({ disabled, onClick }: { disabled: boolean; onClick: () => void }) {
  return (
    <button
      className="btn btn-primary"
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={disabled ? 'No active monitoring session' : 'End the monitoring session and delete its collected data'}
    >
      <Activity size={16} aria-hidden="true" />
      <span className="done-label-full">Done Working for Today</span>
      <span className="done-label-short">Done for today</span>
    </button>
  );
}

/**
 * Top-bar kiosk toggle. Hidden when the browser cannot enter fullscreen or the page already
 * runs as an installed app, so the wall tablet shows only actions that do something.
 */
export function FullscreenButton() {
  const { supported, active, toggle } = useFullscreen();
  if (!supported) return null;
  return (
    <IconButton
      label={active ? 'Exit full screen' : 'Enter full screen'}
      data-fullscreen-toggle
      onClick={toggle}
    >
      {active ? <Minimize2 size={19} aria-hidden="true" /> : <Maximize2 size={19} aria-hidden="true" />}
    </IconButton>
  );
}

/**
 * Small kiosk indicator. It stays out of the way while the wake lock works and appears only when
 * the owner asked to keep the screen on but the browser cannot hold, or has dropped, the lock.
 */
export function WakeLockIndicator() {
  const keepAwake = useKeepAwakePreference();
  const active = useWakeLockActive();
  if (!keepAwake.enabled) return null;
  const available = isWakeLockAvailable();
  if (available && active) return null;
  const label = available ? 'Screen wake lock paused' : 'Screen wake lock unavailable';
  return (
    <span className="shell-wakelock" data-wakelock={available ? 'lost' : 'unsupported'} role="status" title={label}>
      <SunDim size={15} aria-hidden="true" />
      <span className="sr-only">{label}</span>
    </span>
  );
}

function screenContent(path: string): ReactNode {
  switch (path) {
    case '/overview': return <Overview />;
    case '/pair': return <Pair />;
    case '/performance': return <Performance />;
    case '/workflow': return <Workflow />;
    case '/timeline': return <Timeline />;
    case '/doctor': return <Doctor />;
    case '/glance': return <Glance />;
    case '/settings': return <DashboardSettingsScreen />;
    default: {
      const agentId = agentIdFromPath(path);
      if (agentId) return <Agent agentId={agentId} />;
      return (
        <EmptyState
          title="Page unavailable"
          description="This address does not match a dashboard view."
          action={<a className="btn" href="/overview">Back to overview</a>}
        />
      );
    }
  }
}

/** A crash in one screen leaves its card in place while the rest of the shell keeps working. */
function screen(path: string): ReactNode {
  return (
    <ErrorBoundary key={path}>
      {screenContent(path)}
    </ErrorBoundary>
  );
}

export function AppShell() {
  const path = useCurrentPath();
  // Device-local: idle tablets may switch to the across-the-room glance screen.
  useAutoGlance(path);
  const snapshot = useDashboard((state) => state.snapshot);
  const connection = useDashboard((state) => state.connection);
  const hasGap = useDashboard((state) => state.hasGap);
  const setGap = useDashboard((state) => state.setGap);
  const projectId = useDashboard((state) => state.projectId);
  const selectProject = useDashboard((state) => state.selectProject);
  const privacyMode = useDashboard((state) => state.privacyMode);
  const setPrivacyMode = useDashboard((state) => state.setPrivacyMode);

  const { acknowledged, acknowledge, clear: clearAlerts } = useAcknowledgedAlerts(snapshot?.workSession?.id ?? null);
  // One selector also feeds the Overview/Workflow ALERTS tiles, so the badge and cards agree.
  const alertItems = useDashboard(selectAlertItems);
  const alertCount = unacknowledgedAlertCount(alertItems, acknowledged);

  const [alertsOpen, setAlertsOpen] = useState(false);
  const closeAlerts = useCallback(() => setAlertsOpen(false), []);

  const shortcuts = useGlobalShortcuts({ enabled: !isPairingPath(path) && !isPairingRequired() });
  const attention = useDashboard((state) => state.snapshot?.attention);

  const [targetSessionId, setTargetSessionId] = useState<string | null>(null);
  const [endOpen, setEndOpen] = useState(false);
  const [ending, setEnding] = useState(false);
  const [endError, setEndError] = useState<string | null>(null);
  const [endSuccess, setEndSuccess] = useState<string | null>(null);

  // Kiosk behaviour: keep the tablet awake (shared preference) while this shell is mounted.
  const keepAwake = useKeepAwakePreference();
  useWakeLock(keepAwake.enabled);
  useAttentionNotifications();

  // The stylesheet keys its one-row top bar to the viewport orientation; mirror it
  // on the shell so the rendered branch is observable and stays in sync on resize.
  const [orientation, setOrientation] = useState<'portrait' | 'landscape'>(() =>
    (typeof window === 'undefined' || window.innerWidth > window.innerHeight ? 'landscape' : 'portrait'));

  useEffect(() => {
    const updateOrientation = (): void => {
      setOrientation(window.innerWidth > window.innerHeight ? 'landscape' : 'portrait');
    };
    window.addEventListener('resize', updateOrientation);
    return () => window.removeEventListener('resize', updateOrientation);
  }, []);

  // A tablet that stays open past 30 days rotates its own token, then reconnects with it.
  useEffect(() => {
    let cancelled = false;
    const check = (): void => {
      void rotateOwnTokenIfDue().then((outcome) => {
        if (!cancelled && outcome === 'rotated') requestReconnect();
      });
    };
    check();
    const timer = window.setInterval(check, TOKEN_ROTATION_CHECK_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  // Burn-in dimming only runs when the page is visible; the monotonic tick changes for every
  // newly received event, so a replay that leaves the cursor sequence untouched still restarts
  // the idle window. An active alert suppresses the overlay and restarts the idle window, so
  // alert cards and text are never dimmed; the sheet stays readable until the alert is cleared.
  const dimIdle = useDimIdlePreference();
  const activityTick = useDashboard((state) => state.activityTick);
  const dimmed = useIdleDim(dimIdle.enabled, activityTick, undefined, alertCount > 0);

  const workSessionId = snapshot?.workSession?.id ?? null;
  const pill = connectionPill(connection, snapshot?.mode);
  // Tick while reconnecting so the banner's last-seen age stays truthful.
  const now = useNow(connection === 'reconnecting' ? 1_000 : null);
  const lastSeen = snapshot ? formatRelativeAge(snapshot.asOf, now) : null;

  // A cached shell with no live socket shows the offline start page after a grace
  // period, even mid-session when the host dies with a snapshot still in memory.
  const offlineStart = useOfflineStart(connection);

  useEffect(() => {
    if (connection === 'connected') rememberHost(window.location.origin);
  }, [connection]);

  // Layout comes from settings when the host exposes it; failure keeps the snapshot panels.
  useEffect(() => {
    if (connection !== 'connected') return;
    let cancelled = false;
    getJson<SettingsResponse>('/api/v1/settings')
      .then((settings) => {
        if (cancelled) return;
        const state = useDashboard.getState();
        state.applySettingsPanels(settings.panels);
        state.applyOverviewPanelCount(settings.overviewPanelCount ?? DEFAULT_OVERVIEW_PANEL_COUNT);
        state.applyAgentRoles(settings.agentRoles ?? null);
        state.applyAttentionNotifications(settings.notifications.attentionRequests === true);
      })
      .catch(() => {
        if (cancelled) return;
        const state = useDashboard.getState();
        state.applySettingsPanels(null);
        state.applyOverviewPanelCount(DEFAULT_OVERVIEW_PANEL_COUNT);
        state.applyAttentionNotifications(false);
        // Built-in defaults only after a failed load; until then the dashboard keeps
        // role chips and role-based panel ordering off to avoid a reorder flicker.
        state.applyAgentRoles({ ...DEFAULT_AGENT_ROLES });
        if (!agentRolesFallbackWarned) {
          agentRolesFallbackWarned = true;
          console.warn('Agent role settings could not be loaded; using the built-in defaults.');
        }
      });
    return () => { cancelled = true; };
  }, [connection]);

  function follow(event: MouseEvent<HTMLAnchorElement>): void {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (event.currentTarget.target === '_blank') return;
    event.preventDefault();
    navigate(event.currentTarget.pathname);
  }

  function beginEndSession(): void {
    if (!workSessionId) return;
    setTargetSessionId(workSessionId);
    setEndError(null);
    setEndSuccess(null);
    setEndOpen(true);
  }

  function closeEndDialog(): void {
    if (ending) return;
    setEndOpen(false);
    setEndError(null);
    setEndSuccess(null);
  }

  async function confirmEndSession(): Promise<void> {
    if (!targetSessionId || ending) return;
    setEnding(true);
    setEndError(null);
    const body: EndWorkSessionRequest = { workSessionId: targetSessionId, confirm: 'DELETE' };
    try {
      const result = await postJson<EndWorkSessionResponse>('/api/v1/work-sessions/end', body);
      if (result.workSessionId !== targetSessionId) {
        throw new Error('The host reported a different WorkSession. Nothing was cleared locally.');
      }
      const state = useDashboard.getState();
      if (state.cursor.workSessionId === targetSessionId) state.reset();
      clearAlerts();
      setEndSuccess(result.retainedAnonymousAggregates
        ? 'Session deleted. Only the opted-in anonymous totals were retained. Ready for a new session.'
        : 'Session deleted. Ready for a new session.');
    } catch (error) {
      setEndError(error instanceof Error
        ? error.message
        : 'Session cleanup could not be confirmed. Check the connection and try again.');
    } finally {
      setEnding(false);
    }
  }

  // A revoked tablet stays on pairing, even if browser navigation reaches a dashboard path.
  useEffect(() => {
    if (!isPairingRequired() || isPairingPath(path)) return;
    window.history.replaceState(null, '', unauthorizedPairPath());
  }, [path]);

  // The pairing route is standalone: it must not render shell chrome or snapshot panels.
  if (isPairingPath(path) || isPairingRequired()) return <Pair />;

  return (
    <div className="app-shell" data-orientation={orientation}>
      <AttentionAlerts />
      <a className="skip-link" href="#main-content">Skip to main content</a>
      <header className="shell-top">
        <a className="shell-brand" href="/overview" onClick={follow}>
          <span className="shell-brand-mark" aria-hidden="true"><Activity size={18} /></span>
          AI Dashboard
        </a>

        <div className="shell-project">
          <label className="sr-only" htmlFor="project-switcher">Project</label>
          <select
            id="project-switcher"
            className="shell-control shell-project-select"
            value={projectId ?? ''}
            onChange={(event) => selectProject(event.target.value || null)}
          >
            <option value="">Project: All projects</option>
            {snapshot && snapshot.projects.length === 0 ? (
              <option value="__no_projects__" disabled>No projects reported yet</option>
            ) : null}
            {(snapshot?.projects ?? []).map((project) => (
              <option key={project.id} value={project.id}>
                {`Project: ${projectDisplayName(project.id, snapshot?.projects ?? [], privacyMode)}`}
              </option>
            ))}
          </select>
          <span className="live-dot" data-live={pill.status === 'connected' ? 'true' : 'false'} aria-hidden="true" />
        </div>

        <nav className="shell-tabs" aria-label="Dashboard tabs">
          {tabs.map(({ path: target, label, Icon }) => (
            <a
              key={target}
              className="shell-nav-link"
              href={target}
              onClick={follow}
              aria-current={path === target ? 'page' : undefined}
            >
              <Icon size={17} aria-hidden="true" /> <span>{label}</span>
            </a>
          ))}
        </nav>

        <div className="shell-actions">
          <span className="shell-pill" data-status={pill.status} role="status" aria-live="polite">
            <ConnectionIcon status={pill.status} />
            {pill.label}
          </span>
          <FullscreenButton />
          <WakeLockIndicator />
          <AttentionBadge requests={attention ?? []} onClick={follow} />
          <IconButton
            label={privacyMode ? 'Privacy mode on' : 'Privacy mode off'}
            pressed={privacyMode}
            onClick={() => setPrivacyMode(!privacyMode)}
          >
            {privacyMode ? <EyeOff size={19} aria-hidden="true" /> : <Eye size={19} aria-hidden="true" />}
          </IconButton>
          <button
            type="button"
            className="shell-link shell-bell"
            aria-haspopup="dialog"
            aria-expanded={alertsOpen}
            aria-label={`Alerts${alertCount ? `, ${alertCount} unacknowledged` : ''}`}
            onClick={() => setAlertsOpen(true)}
          >
            <Bell size={19} aria-hidden="true" />
            {alertCount > 0 ? <span className="shell-badge" aria-hidden="true">{alertCount > 99 ? '99+' : alertCount}</span> : null}
          </button>
          <a className="shell-link" href="/doctor" onClick={follow} aria-label="Doctor" aria-current={path === '/doctor' ? 'page' : undefined}>
            <Stethoscope size={19} aria-hidden="true" />
          </a>
          <a className="shell-link" href="/settings" onClick={follow} aria-label="Settings" aria-current={path === '/settings' ? 'page' : undefined}>
            <Settings size={19} aria-hidden="true" />
          </a>
          <span className="shell-done-wide">
            <DoneButton disabled={!workSessionId} onClick={beginEndSession} />
          </span>
        </div>
      </header>

      <main className="shell-main" id="main-content">
        <div className="shell-banners">
          {snapshot?.mode === 'demo' ? (
            <p className="banner" data-tone="iris">
              Demo mode — synthetic observations from the built-in mock source.
            </p>
          ) : null}
          {snapshot && snapshot.projects.length === 0 ? <NoProjectsNote /> : null}
          {connection === 'reconnecting' && !offlineStart ? (
            <p className="banner" data-tone="warning" role="status">
              Disconnected from the host — reconnecting.
              {lastSeen ? ` Last seen ${lastSeen} ago.` : ' No data received yet.'}
              {' '}Live values may be out of date.
            </p>
          ) : null}
          {connection === 'disconnected' && !offlineStart ? (
            <p className="banner" data-tone="danger" role="status">
              Not connected to the host. Start the AI Dashboard host service to see live data.
            </p>
          ) : null}
          {hasGap ? (
            <p className="banner" data-tone="warning" role="status">
              Some events are unavailable.
              <span className="banner-spacer" />
              <button type="button" className="btn btn-quiet xs" onClick={() => setGap(false)}>
                Dismiss
              </button>
            </p>
          ) : null}
          {snapshot?.capacity && (snapshot.capacity.agentsDropped > 0 || snapshot.capacity.tasksDropped > 0) ? (
            <p className="banner" data-tone="warning" role="status">
              Host capacity reached. Dropped {snapshot.capacity.agentsDropped} agent observations and{' '}
              {snapshot.capacity.tasksDropped} task observations.
            </p>
          ) : null}
        </div>
        {offlineStart ? <OfflineStart /> : screen(path)}
      </main>

      <nav className="shell-nav" aria-label="Dashboard">
        {tabs.map(({ path: target, label, Icon }) => (
          <a
            key={target}
            className="shell-nav-link"
            href={target}
            onClick={follow}
            aria-current={path === target ? 'page' : undefined}
          >
            <Icon size={18} aria-hidden="true" /> <span>{label}</span>
          </a>
        ))}
        <button
          className="btn btn-primary shell-end"
          type="button"
          onClick={beginEndSession}
          disabled={!workSessionId}
          title={workSessionId ? 'End the monitoring session and delete its collected data' : 'No active monitoring session'}
        >
          <Activity size={16} aria-hidden="true" /> Done Working for Today
        </button>
      </nav>

      <AlertsCenter
        open={alertsOpen}
        alerts={alertItems}
        acknowledged={acknowledged}
        onAcknowledge={acknowledge}
        onClose={closeAlerts}
      />
      <ShortcutHelp open={shortcuts.helpOpen} onClose={shortcuts.closeHelp} />

      <ConfirmDialog
        open={endOpen}
        title="End this monitoring session?"
        confirmLabel="Delete and reset"
        destructive
        busy={ending}
        error={endError}
        success={endSuccess}
        onConfirm={() => void confirmEndSession()}
        onClose={closeEndDialog}
      >
        {CONFIRMATION_TEXT}
      </ConfirmDialog>

      {dimmed ? <div className="idle-dim" aria-hidden="true" /> : null}
    </div>
  );
}
