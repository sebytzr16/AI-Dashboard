import { AlertTriangle, BellRing } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  AttentionController, FLASH_DURATION_MS, playAttentionTone, readAttentionPreferences, vibrateAttention,
} from '../lib/attention';
import type { AttentionEntry } from '../lib/attention';
import { useDashboard } from '../store';

interface FlashState {
  entry: AttentionEntry;
  key: number;
}

function flashLabel(entry: AttentionEntry): string {
  return entry.status === 'failed' ? 'Agent failed' : 'Agent awaiting input';
}

/**
 * Renders the local attention flash and forwards transitions to the opt-in sound and
 * vibration effects. Observer-only: it reads the existing snapshot and never calls the host.
 */
export function AttentionAlerts() {
  const agents = useDashboard((state) => state.snapshot?.agents);
  const workSessionId = useDashboard((state) => state.snapshot?.workSession?.id ?? null);
  const [flash, setFlash] = useState<FlashState | null>(null);
  const flashKey = useRef(0);
  const controller = useRef<AttentionController | null>(null);
  const sessionInitialized = useRef(false);
  const previousSessionId = useRef<string | null>(null);

  if (controller.current === null) {
    controller.current = new AttentionController({
      effects: {
        flash: (entry) => {
          flashKey.current += 1;
          setFlash({ entry, key: flashKey.current });
        },
        sound: playAttentionTone,
        vibrate: vibrateAttention,
      },
      preferences: readAttentionPreferences,
    });
  }

  useEffect(() => {
    const active = controller.current;
    if (!active) return;
    // A new WorkSession starts with a fresh baseline, applied before observing so a reused
    // agent id cannot fire a spurious transition from the previous session's state. A null
    // session id is an unknown/transient gap (snapshot cleared on gap or reset), not a new
    // session, so it must neither reset the baseline nor overwrite the last known id.
    if (sessionInitialized.current
      && previousSessionId.current !== null
      && workSessionId !== null
      && previousSessionId.current !== workSessionId) {
      active.reset();
      setFlash(null);
    }
    sessionInitialized.current = true;
    if (workSessionId !== null) previousSessionId.current = workSessionId;
    // Without a snapshot the agent list is unknown, not empty: observing [] would wipe the
    // baseline and hide a failure that happened while the dashboard was catching up.
    if (agents === undefined) return;
    active.observe(agents);
  }, [agents, workSessionId]);

  // Flush flashes queued while the page was hidden once it becomes visible again.
  useEffect(() => {
    const onVisibilityChange = (): void => {
      controller.current?.flushPending();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  useEffect(() => {
    if (!flash) return;
    const timer = window.setTimeout(() => setFlash(null), FLASH_DURATION_MS);
    return () => window.clearTimeout(timer);
  }, [flash]);

  if (!flash) return null;
  const { entry } = flash;
  return (
    <div
      key={flash.key}
      className="attention-flash"
      data-status={entry.status}
      role="status"
      aria-live="polite"
    >
      <span className="attention-flash-card">
        {entry.status === 'failed'
          ? <AlertTriangle size={18} aria-hidden="true" />
          : <BellRing size={18} aria-hidden="true" />}
        <span className="attention-flash-text">
          <span className="attention-flash-title">{flashLabel(entry)}</span>
          <span className="attention-flash-hint">Respond on the workstation</span>
        </span>
      </span>
    </div>
  );
}
