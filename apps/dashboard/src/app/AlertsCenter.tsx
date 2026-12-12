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
  const items = useMemo(() => sortAlertItems(alerts), [alerts]);
  const unacknowledged = unacknowledgedAlertCount(items, acknowledged);

  useEffect(() => {
    if (!open) return;
    panel.current?.querySelector<HTMLButtonElement>('button')?.focus();
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      onClose();
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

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
              {items.length} current{items.length === 1 ? '' : 's'} · {unacknowledged} unacknowledged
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
