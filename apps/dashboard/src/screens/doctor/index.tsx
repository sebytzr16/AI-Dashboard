import { useEffect, useState } from 'react';
import type {
  CapabilitiesResponse, HealthResponse, IntegrationsResponse, SettingsResponse,
} from '@aidash/contracts';
import { getJson } from '../../net/api';
import { useDashboard } from '../../store';
import { DoctorView } from './DoctorView';
import type { DoctorDiagnostics } from './logic';

export { DoctorView } from './DoctorView';
export type { DoctorViewProps } from './DoctorView';
export { buildDoctorReport, redactReportText } from './logic';
export type { DoctorDiagnostics } from './logic';

const POLL_MS = 5_000;
/* Abandon a wedged batch before the next 5 s tick, so polling never dies for the mount. */
const BATCH_TIMEOUT_MS = 4_000;

interface DoctorData {
  health: HealthResponse | null;
  capabilities: CapabilitiesResponse | null;
  diagnostics: DoctorDiagnostics | null;
  settings: SettingsResponse | null;
  integrations: IntegrationsResponse | null;
  errors: string[];
}

const EMPTY_DATA: DoctorData = {
  health: null,
  capabilities: null,
  diagnostics: null,
  settings: null,
  integrations: null,
  errors: [],
};

function failureMessage(label: string, result: PromiseSettledResult<unknown>): string | null {
  if (result.status === 'fulfilled') return null;
  // Request error text can carry URLs or credentials; render a fixed message instead.
  return `${label}: unavailable`;
}

/** Polls the read-only host endpoints only while the Doctor screen is visible. */
export function Doctor() {
  const connection = useDashboard((state) => state.connection);
  const reconnectCount = useDashboard((state) => state.reconnectCount);
  const [data, setData] = useState<DoctorData>(EMPTY_DATA);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    let disposed = false;
    let timer: number | undefined;
    let inFlight = false;
    let current: AbortController | null = null;
    let generation = 0;

    function stopTimer(): void {
      if (timer !== undefined) {
        window.clearInterval(timer);
        timer = undefined;
      }
      if (current) {
        current.abort();
        current = null;
        inFlight = false;
      }
    }

    async function load(): Promise<void> {
      // Serialize polling: a slow batch must finish before the next tick starts.
      if (disposed || inFlight) return;
      inFlight = true;
      const batch = (generation += 1);
      const controller = new AbortController();
      current = controller;
      const deadline = window.setTimeout(() => {
        controller.abort();
        // A slow request must not keep the gate closed: release it so the next tick can
        // start a fresh batch. Responses that already fulfilled still render below.
        if (current === controller) {
          inFlight = false;
          current = null;
        }
      }, BATCH_TIMEOUT_MS);
      try {
        const [health, capabilities, diagnostics, settings, integrations] = await Promise.allSettled([
          getJson<HealthResponse>('/api/v1/health', { signal: controller.signal }),
          getJson<CapabilitiesResponse>('/api/v1/capabilities', { signal: controller.signal }),
          getJson<DoctorDiagnostics>('/api/v1/diagnostics', { signal: controller.signal }),
          getJson<SettingsResponse>('/api/v1/settings', { signal: controller.signal }),
          getJson<IntegrationsResponse>('/api/v1/integrations', { signal: controller.signal }),
        ]);
        // An aborted batch can still carry fulfilled responses; keep those and let the
        // aborted ones fall through as unknown instead of discarding the whole batch.
        // A batch superseded by a newer poll must not overwrite the newer results.
        if (disposed || batch !== generation) return;
        const errors = [
          failureMessage('Health', health),
          failureMessage('Capabilities', capabilities),
          failureMessage('Diagnostics', diagnostics),
          failureMessage('Settings', settings),
          failureMessage('Integrations', integrations),
        ].filter((message): message is string => message !== null);
        setData({
          health: health.status === 'fulfilled' ? health.value : null,
          capabilities: capabilities.status === 'fulfilled' ? capabilities.value : null,
          diagnostics: diagnostics.status === 'fulfilled' ? diagnostics.value : null,
          settings: settings.status === 'fulfilled' ? settings.value : null,
          integrations: integrations.status === 'fulfilled' ? integrations.value : null,
          errors,
        });
        setNow(Date.now());
      } finally {
        window.clearTimeout(deadline);
        if (current === controller) {
          inFlight = false;
          current = null;
        }
      }
    }

    function start(): void {
      stopTimer();
      if (document.hidden) return;
      void load();
      timer = window.setInterval(() => { void load(); }, POLL_MS);
    }

    function onVisibilityChange(): void {
      if (document.hidden) stopTimer();
      else start();
    }

    start();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      disposed = true;
      stopTimer();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  return (
    <DoctorView
      health={data.health}
      capabilities={data.capabilities}
      diagnostics={data.diagnostics}
      settings={data.settings}
      integrations={data.integrations}
      connection={connection}
      reconnectCount={reconnectCount}
      errors={data.errors}
      now={now}
    />
  );
}
