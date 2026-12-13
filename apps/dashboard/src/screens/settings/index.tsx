import { Sparkles } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { IntegrationsResponse, SettingsResponse, ToolIntegration, WorkSession } from '@aidash/contracts';
import { EmptyState, SkeletonPanel } from '../../components/ui';
import { useDashboard } from '../../store';
import { loadIntegrations, loadSettings } from './api';
import { ConversationsCard } from './cards/ConversationsCard';
import { DeviceAlertsCard } from './cards/DeviceAlertsCard';
import { DeviceSettingsCard } from './cards/DeviceSettingsCard';
import { GlanceCard } from './cards/GlanceCard';
import { IntegrationsCard } from './cards/IntegrationsCard';
import { NotificationsCard } from './cards/NotificationsCard';
import { OverviewCard } from './cards/OverviewCard';
import { PrivacyCard } from './cards/PrivacyCard';
import { SessionCard } from './cards/SessionCard';
import { WifiCard } from './cards/WifiCard';
import {
  applySavedSettingsToStore, currentHostname, errorText, markSetupDone, readSetupDone, shouldAutoOpenSetup,
} from './logic';
import { OnboardingWizard } from './onboarding';
import './settings.css';

const EMPTY_TOOLS: readonly ToolIntegration[] = [];

export function DashboardSettingsScreen() {
  const connection = useDashboard((state) => state.connection);
  const agentCount = useDashboard((state) => state.snapshot?.agents.length ?? 0);
  const tools = useDashboard((state) => state.snapshot?.integrations ?? EMPTY_TOOLS);
  const session = useDashboard((state): WorkSession | null => state.snapshot?.workSession ?? null);
  const mode = useDashboard((state) => state.snapshot?.mode ?? null);

  const [settings, setSettings] = useState<SettingsResponse | null>(null);
  const [settingsLoading, setSettingsLoading] = useState(true);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [integrations, setIntegrations] = useState<IntegrationsResponse | null>(null);
  const [integrationsLoading, setIntegrationsLoading] = useState(false);
  const [integrationsError, setIntegrationsError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState(0);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardDismissed, setWizardDismissed] = useState(false);
  const hostname = useMemo(currentHostname, []);

  useEffect(() => {
    let cancelled = false;
    setSettingsLoading(true);
    loadSettings()
      .then((next) => {
        if (cancelled) return;
        setSettings(next);
        setSettingsError(null);
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        setSettingsError(errorText(caught, 'Settings are unavailable from this host.'));
      })
      .finally(() => {
        if (!cancelled) setSettingsLoading(false);
      });
    return () => { cancelled = true; };
  }, [connection, retryTick]);

  const applySavedSettings = useCallback((next: SettingsResponse): void => {
    setSettings(next);
    // Agent cards and OS notifications read from the live store, not just this screen.
    applySavedSettingsToStore(next);
  }, []);

  // Sequence guard: only the newest refresh may write state, so an older
  // response finishing late cannot overwrite newer data or clear its loading.
  const integrationsRequest = useRef(0);

  useEffect(() => () => {
    integrationsRequest.current += 1;
  }, []);

  const refreshIntegrations = useCallback(async (): Promise<void> => {
    const requestId = ++integrationsRequest.current;
    setIntegrationsLoading(true);
    try {
      const next = await loadIntegrations();
      if (requestId !== integrationsRequest.current) return;
      setIntegrations(next);
      setIntegrationsError(null);
    } catch (caught) {
      if (requestId !== integrationsRequest.current) return;
      setIntegrationsError(errorText(caught, 'Integration discovery is unavailable.'));
    } finally {
      if (requestId === integrationsRequest.current) setIntegrationsLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshIntegrations();
  }, [refreshIntegrations, connection]);

  useEffect(() => {
    if (wizardOpen || wizardDismissed || settings === null) return;
    const setupRequested = typeof window !== 'undefined'
      && new URLSearchParams(window.location.search).has('setup');
    const ready = settings !== null && (integrations !== null || integrationsError !== null);
    if (shouldAutoOpenSetup({
      setupRequested,
      setupDone: readSetupDone(),
      ready,
      enabledIntegrations: integrations?.connections.length ?? 0,
      agentCount,
      mode,
    })) {
      setWizardOpen(true);
    }
  }, [agentCount, integrations, integrationsError, mode, settings, wizardDismissed, wizardOpen]);

  function closeWizard(): void {
    markSetupDone();
    setWizardDismissed(true);
    setWizardOpen(false);
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      if (url.searchParams.has('setup')) {
        url.searchParams.delete('setup');
        window.history.replaceState(null, '', `${url.pathname}${url.search}`);
      }
    }
  }

  if (wizardOpen) {
    return (
      <div className="page">
        <OnboardingWizard
          hostname={hostname}
          snapshotMode={mode}
          settings={settings}
          onSaved={applySavedSettings}
          onFinish={closeWizard}
        />
      </div>
    );
  }

  if (settings === null) {
    return (
      <div className="page">
        <header className="page-header settings-head">
          <div>
            <h1 className="page-title">Settings</h1>
            <p className="page-subtitle">Host connection, coding tools, privacy, pairing and session cleanup.</p>
          </div>
        </header>
        {settingsLoading ? (
          <div className="settings-grid" aria-busy="true">
            <SkeletonPanel label="Loading settings" />
            <SkeletonPanel label="Loading settings" />
            <SkeletonPanel label="Loading settings" />
          </div>
        ) : (
          <EmptyState
            title="Settings are unavailable"
            description={settingsError ?? 'The host did not return the settings document. Check that the host service is running on this computer.'}
            icon={<Sparkles size={20} />}
            action={(
              <button type="button" className="btn btn-primary" onClick={() => setRetryTick((tick) => tick + 1)}>
                Retry
              </button>
            )}
          />
        )}
      </div>
    );
  }

  return (
    <div className="page">
      <header className="page-header settings-head">
        <div>
          <h1 className="page-title">Settings</h1>
          <p className="page-subtitle">Host connection, coding tools, privacy, pairing and session cleanup.</p>
        </div>
        <div className="row push">
          <button type="button" className="btn" onClick={() => setWizardOpen(true)}>
            <Sparkles size={16} aria-hidden="true" /> Run setup
          </button>
        </div>
      </header>

      <div className="settings-grid">
        <IntegrationsCard
          data={integrations}
          fallback={tools}
          loading={integrationsLoading}
          error={integrationsError}
          onRefresh={refreshIntegrations}
          settings={settings}
          onSaved={applySavedSettings}
        />
        <WifiCard settings={settings} hostname={hostname} onSaved={applySavedSettings} />
        <PrivacyCard settings={settings} onSaved={applySavedSettings} />
        <OverviewCard settings={settings} onSaved={applySavedSettings} />
        <NotificationsCard settings={settings} hostname={hostname} onSaved={applySavedSettings} />
        <DeviceAlertsCard />
        <ConversationsCard settings={settings} onSaved={applySavedSettings} />
        <SessionCard settings={settings} snapshotSession={session} onSaved={applySavedSettings} />
        <GlanceCard />
        <DeviceSettingsCard />
      </div>
    </div>
  );
}
