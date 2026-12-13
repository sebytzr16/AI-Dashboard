import { useEffect, useMemo, useRef } from 'react';
import { X } from 'lucide-react';
import { IconButton } from '../components/ui';
import { formatRelativeAge } from '../components/ui/format';
import {
  sortAlertItems, unacknowledgedAlertCount,
} from './alerts';
import type { AlertItem } from './alerts';

const SEVERITY_LABEL: Record<AlertItem['severity'], string> = {
  info: 'Info',
  warning: 'Warning',
  critical: 'Critical',
};

/** Elements the drawer accepts as tab stops while it is open. */
const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

/** Tab stops inside the panel, in DOM order, skipping what is explicitly hidden. */
function focusableIn(panel: HTMLElement | null): HTMLElement[] {
  if (!panel) return [];
  return [...panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
    (node) => !node.hasAttribute('hidden') && node.getAttribute('aria-hidden') !== 'true',
  );
}

export interface AlertsCenterProps {
  open: boolean;
  alerts: readonly AlertItem[];
  acknowledged: ReadonlySet<string>;
  onAcknowledge: (alertId: string) => void;
  onClose: () => void;
}

/**
 * Compact, read-only alerts drawer. Acknowledge only changes this device's display
 * state; it never resolves the condition upstream or contacts the monitored tool.
 */
export function AlertsCenter({
  open, alerts, acknowledged, onAcknowledge, onClose,
}: AlertsCenterProps) {
  const panel = useRef<HTMLElement>(null);
  const onCloseRef = useRef(onClose);
  const items = useMemo(() => sortAlertItems(alerts), [alerts]);
  const unacknowledged = unacknowledgedAlertCount(items, acknowledged);

  // The latest close handler without re-running the trap effect: a parent that passes a
  // fresh callback each render must not reset the remembered trigger element.
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!open) return;
    // Remember what had focus so closing the drawer puts it back where it came from.
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const node = panel.current;
    focusableIn(node)[0]?.focus();

    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      // Trap Tab: focus cycles inside the drawer instead of reaching the page behind it.
      const focusables = focusableIn(node);
      if (focusables.length === 0) {
        event.preventDefault();
        node?.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (!first || !last) return;
      const active = document.activeElement;
      const inside = active instanceof HTMLElement && node !== null && node.contains(active);
      if (event.shiftKey) {
        if (!inside || active === first) {
          event.preventDefault();
          last.focus();
        }
        return;
      }
      if (!inside || active === last) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      // Restore only if the trigger is still mounted; a removed element cannot take focus.
      if (trigger && trigger !== document.body && trigger.isConnected) trigger.focus();
    };
  }, [open]);

  if (!open) return null;

  return (
    <div className="alerts-layer">
      <div className="alerts-backdrop" onClick={onClose} aria-hidden="true" />
      <aside
        ref={panel}
        className="alerts-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="alerts-title"
      >
        <header className="alerts-head">
          <div className="alerts-heading">
            <h2 id="alerts-title" className="alerts-title">Alerts</h2>
            <p className="alerts-sub">
              {items.length} current · {unacknowledged} unacknowledged
            </p>
          </div>
          <IconButton label="Close alerts" onClick={onClose}>
            <X size={18} aria-hidden="true" />
          </IconButton>
        </header>

        {items.length === 0 ? (
          <p className="alerts-empty">No current alerts.</p>
        ) : (
          <ul className="alerts-list">
            {items.map((alert) => {
              const acked = acknowledged.has(alert.id);
              const age = formatRelativeAge(alert.raisedAt);
              return (
                <li
                  key={alert.id}
                  className="alert-row"
                  data-alert-id={alert.id}
                  data-severity={alert.severity}
                  data-acknowledged={acked ? 'true' : undefined}
                >
                  <span className="alert-sev" aria-hidden="true" />
                  <div className="alert-main">
                    <div className="alert-title-row">
                      <span className="alert-title">{alert.title}</span>
                      <span className="alert-severity">{SEVERITY_LABEL[alert.severity]}</span>
                    </div>
                    {alert.summary ? <p className="alert-summary">{alert.summary}</p> : null}
                    <p className="alert-meta">
                      {alert.agentName ? <span className="alert-agent">{alert.agentName}</span> : null}
                      {age ? <span className="alert-age"><time dateTime={alert.raisedAt}>{age} ago</time></span> : null}
                      {acked ? <span className="alert-acked">Acknowledged</span> : null}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="btn btn-quiet xs alert-ack"
                    aria-label={`Acknowledge ${alert.title}`}
                    disabled={acked}
                    onClick={() => onAcknowledge(alert.id)}
                  >
                    Acknowledge
                  </button>
                </li>
              );
            })}
          </ul>
        )}

        <footer className="alerts-footer">
          Acknowledgement is local to this device. Nothing is sent to the monitored tools.
        </footer>
      </aside>
    </div>
  );
}
