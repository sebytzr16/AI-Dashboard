import {
  AlertTriangle, CheckCircle2, CircleHelp, Clock3, Hourglass, Play, ShieldCheck, XCircle,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { AgentInstance } from '@aidash/contracts';
import { useDashboard } from '../../store';
import { navigate } from '../../app/router';
import { useNow } from '../settings/useNow';
import { glanceCounts, lastUpdateAge, mostUrgentItem } from './glance';
import type { GlanceBucket } from './glance';
import './glance.css';

const EMPTY_AGENTS: readonly AgentInstance[] = [];

const BUCKET_META: readonly { bucket: GlanceBucket; label: string; Icon: LucideIcon; tone: string }[] = [
  { bucket: 'running', label: 'Running', Icon: Play, tone: 'mint' },
  { bucket: 'waiting', label: 'Waiting', Icon: Hourglass, tone: 'amber' },
  { bucket: 'failed', label: 'Failed', Icon: XCircle, tone: 'coral' },
  { bucket: 'done', label: 'Done', Icon: CheckCircle2, tone: 'iris' },
];

/**
 * Across-the-room view for the wall tablet: four huge counts, the single most
 * urgent item and the age of the newest host snapshot. Read-only display of the
 * existing snapshot; unknown values are shown as unknown, never zero.
 */
export function Glance() {
  const snapshot = useDashboard((state) => state.snapshot);
  const connection = useDashboard((state) => state.connection);
  const hasGap = useDashboard((state) => state.hasGap);
  const privacyMode = useDashboard((state) => state.privacyMode);
  const now = useNow(1000);

  const known = snapshot !== null;
  const counts = glanceCounts(snapshot?.agents ?? EMPTY_AGENTS);
  const urgent = snapshot ? mostUrgentItem(
    { agents: snapshot.agents, alerts: snapshot.alerts },
    { privacyMode },
  ) : null;
  const updatedAge = lastUpdateAge(snapshot?.asOf, now);
  // A stale snapshot or unknown agents cannot prove the fleet is clear.
  const offline = known && (connection === 'disconnected' || connection === 'reconnecting' || hasGap);
  const indeterminate = known && urgent === null && counts.unknown > 0;
  const state = !known
    ? 'waiting'
    : urgent
      ? 'attention'
      : offline || indeterminate
        ? 'unknown'
        : 'clear';
  const urgentTone = state === 'attention'
    ? urgent?.tone
    : state === 'unknown'
      ? 'amber'
      : state === 'clear'
        ? 'mint'
        : undefined;
  const offlineReason = connection === 'disconnected' || connection === 'reconnecting'
    ? 'Host offline'
    : 'Stream gap';

  const updatedText = known
    ? updatedAge === null ? 'Update age unknown' : `Updated ${updatedAge} ago`
    : connection === 'disconnected' || connection === 'reconnecting' ? 'Host offline' : 'Waiting for the host';

  return (
    <div className="page glance">
      <header className="glance-head">
        <div>
          <h1 className="page-title">Glance</h1>
          <p className="page-subtitle">
            {snapshot?.mode === 'demo' ? 'Demo observations' : 'Live work at a glance'}
          </p>
        </div>
        <div className="glance-meta">
          <span className="glance-updated" role="status" aria-live="polite">
            <Clock3 size={16} aria-hidden="true" />
            {updatedText}
          </span>
          <a
            className="btn"
            href="/overview"
            onClick={(event) => {
              event.preventDefault();
              navigate('/overview');
            }}
          >
            Overview
          </a>
        </div>
      </header>

      <section className="glance-counts" aria-label="Agent counts">
        {BUCKET_META.map(({ bucket, label, Icon, tone }) => (
          <article
            key={bucket}
            className="glance-count"
            data-tone={tone}
            aria-label={`${label}: ${known ? counts[bucket] : 'unknown'}`}
          >
            <span className="glance-count-icon" aria-hidden="true"><Icon size={28} /></span>
            <span className="glance-count-value tabular">{known ? counts[bucket] : '—'}</span>
            <span className="glance-count-label">{label}</span>
          </article>
        ))}
      </section>

      {known && counts.unknown > 0 ? (
        <p className="glance-unknown xs muted" role="note">
          {`${counts.unknown} agent${counts.unknown === 1 ? '' : 's'} in an unknown or stale state — not counted above.`}
        </p>
      ) : null}

      <section className="glance-urgent" data-tone={urgentTone} aria-label="Most urgent item">
        <div className="glance-urgent-head">
          <span className="glance-urgent-kicker">
            {state === 'attention'
              ? <AlertTriangle size={18} aria-hidden="true" />
              : state === 'clear'
                ? <ShieldCheck size={18} aria-hidden="true" />
                : <CircleHelp size={18} aria-hidden="true" />}
            {state === 'attention'
              ? 'Needs attention'
              : state === 'unknown'
                ? 'Urgency unknown'
                : state === 'waiting'
                  ? 'Waiting for data'
                  : 'All clear'}
          </span>
        </div>
        {state === 'attention' ? (
          <>
            <p className="glance-urgent-title">{urgent?.title}</p>
            {urgent?.detail ? <p className="glance-urgent-detail">{urgent.detail}</p> : null}
          </>
        ) : state === 'waiting' ? (
          <p className="glance-urgent-title">Waiting for the host…</p>
        ) : state === 'unknown' ? (
          <p className="glance-urgent-title">
            {indeterminate
              ? `${counts.unknown} agent${counts.unknown === 1 ? '' : 's'} in an unknown state — urgency not determinable`
              : `${offlineReason} — urgency not determinable`}
          </p>
        ) : (
          <p className="glance-urgent-title">Nothing urgent right now</p>
        )}
      </section>
    </div>
  );
}
