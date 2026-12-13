import { Check, Loader2, Radar, RefreshCw, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { IntegrationsResponse, SettingsResponse } from '@aidash/contracts';
import { EmptyState, StatusChip, Tag } from '../../../components/ui';
import { loadIntegrations, connectIntegration } from '../api';
import { WifiCard } from '../cards/WifiCard';
import {
  DETECT_ONLY_LABEL, INTEGRATION_STATE_CHIP, WIZARD_STEP_LABELS, WIZARD_STEPS, buildIntegrationRows,
  errorText, isDetectOnlyRow, nextWizardStep, previousWizardStep, wizardProgress, wizardStepIndex,
} from '../logic';
import type { IntegrationRow, WizardStep } from '../logic';
import { SettingsError, Switch } from '../ui';

export interface MonitorStepProps {
  rows: readonly IntegrationRow[];
  busyId: string | null;
  onToggle: (row: IntegrationRow) => void;
}

/**
 * "Choose what to monitor": only tools with live telemetry get a switch. A
 * detection-only tool is listed honestly instead, because enabling it would
 * start nothing.
 */
export function MonitorStep({ rows, busyId, onToggle }: MonitorStepProps) {
  const controllable = rows.filter((row) => row.state === 'detected' || row.enabled).filter((row) => !isDetectOnlyRow(row));
  const detectionOnly = rows.filter(isDetectOnlyRow);
  return (
    <div className="settings-stack">
      <h2 className="settings-row-title">Choose what to monitor</h2>
      <p className="settings-row-help">
        Enabled tools are observed read-only. DeepSeek sessions are reported through the OpenCode adapter when that tool exposes them.
      </p>
      {controllable.length === 0 && detectionOnly.length === 0 ? (
        <p className="xs muted">No detected tool can be enabled yet. Rescan on the previous step after opening a coding tool.</p>
      ) : null}
      {controllable.length > 0 ? (
        <ul className="wizard-list" aria-label="Tools to monitor">
          {controllable.map((row) => (
            <li key={row.id} className="wizard-list-row">
              <span className="wizard-list-text">
                <span className="bold truncate">{row.name}</span>
                <span className="xs muted">{row.detectedVersion ? `Version ${row.detectedVersion}` : 'Version not reported'}</span>
              </span>
              <span className="row">
                {busyId === row.id ? <Loader2 size={15} className="settings-spin" aria-hidden="true" /> : null}
                <Switch
                  checked={row.enabled}
                  label={`${row.enabled ? 'Disable' : 'Enable'} ${row.name}`}
                  disabled={busyId !== null}
                  onChange={() => onToggle(row)}
                />
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {detectionOnly.length > 0 ? (
        <ul className="wizard-list" aria-label="Detected tools without live telemetry">
          {detectionOnly.map((row) => (
            <li key={row.id} className="wizard-list-row">
              <span className="wizard-list-text">
                <span className="bold truncate">{row.name}</span>
                <span className="xs muted">{row.detectedVersion ? `Version ${row.detectedVersion}` : 'Version not reported'}</span>
              </span>
              <StatusChip status="idle" label={DETECT_ONLY_LABEL} compact />
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export interface OnboardingWizardProps {
  hostname: string;
  snapshotMode: 'demo' | 'live' | null;
  settings: SettingsResponse | null;
  onSaved: (settings: SettingsResponse) => void;
  onFinish: (completed: boolean) => void;
  /** Test/deep-link entry point; defaults to the first step. */
  initialStep?: WizardStep;
}

export function OnboardingWizard({
  hostname, snapshotMode, settings, onSaved, onFinish, initialStep = 'detect',
}: OnboardingWizardProps) {
  const [step, setStep] = useState<WizardStep>(initialStep);
  const [data, setData] = useState<IntegrationsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [scanTick, setScanTick] = useState(0);

  /**
   * F0239: monotonic ticket shared by every async reader of this screen. Each
   * load and each toggle takes the next ticket before it awaits; a response may
   * only commit state while its ticket is still the newest one. Rescans, newer
   * loads and unmount all bump the counter, so a slow response can never
   * overwrite fresher data or touch an unmounted component.
   */
  const requestRef = useRef(0);
  /** False from the moment this wizard unmounts; guards state writes that must not be replayed. */
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const ticket = requestRef.current + 1;
    requestRef.current = ticket;
    setLoading(true);
    loadIntegrations()
      .then((response) => {
        if (requestRef.current !== ticket) return;
        setData(response);
        setLoadError(null);
      })
      .catch((caught: unknown) => {
        if (requestRef.current !== ticket) return;
        setData(null);
        setLoadError(errorText(caught, 'Integration discovery is unavailable.'));
      })
      .finally(() => {
        if (requestRef.current !== ticket) return;
        setLoading(false);
      });
    // A rescan or unmount invalidates this load: bumping the ticket is what
    // makes any in-flight response (and any in-flight toggle) stale.
    return () => { requestRef.current += 1; };
  }, [scanTick]);

  const rows = buildIntegrationRows(data, []);
  const enabledCount = rows.filter((row) => row.enabled).length;

  async function toggle(row: IntegrationRow): Promise<void> {
    if (busyId !== null) return;
    // F0239: the toggle owns a ticket too, so a rescan landing mid-flight (or an
    // unmount) invalidates the whole sequence, not just the final setData.
    const ticket = requestRef.current + 1;
    requestRef.current = ticket;
    setBusyId(row.id);
    setActionError(null);
    try {
      await connectIntegration(row.id, !row.enabled);
      const response = await loadIntegrations();
      if (!mountedRef.current || requestRef.current !== ticket) return;
      setData(response);
      setLoadError(null);
    } catch (caught) {
      if (!mountedRef.current || requestRef.current !== ticket) return;
      setActionError(errorText(caught, 'The integration could not be changed.'));
    } finally {
      // busyId is owned by this toggle, not by a request generation, so it is
      // released whenever the wizard is still mounted — a superseded toggle that
      // kept it set would leave every switch disabled. Unmount writes nothing.
      if (mountedRef.current) setBusyId(null);
    }
  }

  function finish(completed: boolean): void {
    onFinish(completed);
  }

  const index = wizardStepIndex(step);

  return (
    <section className="wizard" aria-label="First-run setup">
      <header className="wizard-head">
        <div>
          <span className="wizard-eyebrow">First-run setup</span>
          <h1 className="page-title">Set up AI Dashboard</h1>
          <p className="page-subtitle">
            Detect the coding tools on this computer, choose what to monitor, then pair a tablet. Everything stays on your local network.
          </p>
        </div>
        <button type="button" className="btn btn-quiet" onClick={() => finish(false)}>
          <X size={16} aria-hidden="true" /> Not now
        </button>
      </header>

      <ol className="wizard-steps" aria-label="Setup steps">
        {WIZARD_STEPS.map((entry, entryIndex) => (
          <li
            key={entry}
            className="wizard-step"
            data-state={entryIndex < index ? 'done' : entryIndex === index ? 'current' : 'todo'}
            aria-current={entryIndex === index ? 'step' : undefined}
          >
            <span className="wizard-step-number" aria-hidden="true">
              {entryIndex < index ? <Check size={13} /> : entryIndex + 1}
            </span>
            <span>{WIZARD_STEP_LABELS[entry]}</span>
          </li>
        ))}
      </ol>

      <p className="xs muted">{wizardProgress(step)}</p>

      <div className="wizard-panel">
        <SettingsError message={loadError} />
        <SettingsError message={actionError} />

        {step === 'detect' ? (
          <div className="settings-stack">
            <h2 className="settings-row-title">Detected coding tools</h2>
            <p className="settings-row-help">
              Discovery only looks at the tools you already installed. It never edits their configuration and never sends them commands.
            </p>
            <div className="row">
              <button
                type="button"
                className="btn"
                onClick={() => setScanTick((tick) => tick + 1)}
                disabled={loading}
              >
                {loading ? <Loader2 size={15} className="settings-spin" aria-hidden="true" /> : <RefreshCw size={15} aria-hidden="true" />}
                Rescan
              </button>
            </div>
            {rows.length === 0 && !loading ? (
              <EmptyState
                title="No tools detected yet"
                description="You can continue and rescan later from Settings once a coding tool has run on this computer."
                icon={<Radar size={20} />}
              />
            ) : (
              <ul className="wizard-list" aria-label="Detected tools">
                {rows.map((row) => {
                  const chip = INTEGRATION_STATE_CHIP[row.state];
                  return (
                    <li key={row.id} className="wizard-list-row">
                      <span className="bold truncate">{row.name}</span>
                      {isDetectOnlyRow(row)
                        ? <StatusChip status="idle" label={DETECT_ONLY_LABEL} compact />
                        : <StatusChip status={chip.status} label={chip.label} compact />}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        ) : null}

        {step === 'monitor' ? (
          <div className="settings-stack">
            <MonitorStep rows={rows} busyId={busyId} onToggle={(row) => { void toggle(row); }} />
            <Tag tone={enabledCount > 0 ? 'mint' : 'neutral'}>
              {enabledCount > 0 ? `${enabledCount} enabled` : 'Nothing enabled yet'}
            </Tag>
          </div>
        ) : null}

        {step === 'pair' ? (
          <div className="settings-stack">
            <h2 className="settings-row-title">Pair a tablet</h2>
            <p className="settings-row-help">
              Optional. The tablet opens the dashboard over your local Wi-Fi; skip this if you only use this computer.
            </p>
            {settings ? (
              <WifiCard settings={settings} hostname={hostname} onSaved={onSaved} />
            ) : (
              <p className="xs muted">Settings are still loading. You can pair a tablet later from Settings.</p>
            )}
          </div>
        ) : null}

        {step === 'done' ? (
          <div className="settings-stack">
            <h2 className="settings-row-title">Setup complete</h2>
            <div className="wizard-mode">
              <Tag tone={snapshotMode === 'live' ? 'mint' : 'iris'}>
                {snapshotMode === 'live' ? 'Live data' : snapshotMode === 'demo' ? 'Demo data' : 'Mode unknown'}
              </Tag>
              <p className="settings-row-help">
                {snapshotMode === 'live'
                  ? 'The host is reporting observations from your own coding tools. Open the dashboard to see the active WorkSession.'
                  : snapshotMode === 'demo'
                    ? 'The host is running the built-in synthetic source, so the dashboard shows demo data. Connect a real tool from Settings when you are ready.'
                    : 'The dashboard has not received a snapshot yet. Start the host service, then open the dashboard.'}
              </p>
            </div>
            <p className="settings-info xs muted">
              You can reopen this wizard from Settings at any time. Pairing and privacy choices never leave your local network.
            </p>
          </div>
        ) : null}
      </div>

      <footer className="wizard-actions">
        <button
          type="button"
          className="btn"
          onClick={() => setStep(previousWizardStep(step))}
          disabled={index === 0}
        >
          Back
        </button>
        <span className="push" />
        {step === 'pair' ? (
          <button type="button" className="btn btn-quiet" onClick={() => setStep(nextWizardStep(step))}>
            Skip pairing
          </button>
        ) : null}
        {step === 'done' ? (
          <button type="button" className="btn btn-primary" onClick={() => finish(true)}>
            Finish setup
          </button>
        ) : (
          <button type="button" className="btn btn-primary" onClick={() => setStep(nextWizardStep(step))}>
            Next
          </button>
        )}
      </footer>
    </section>
  );
}
