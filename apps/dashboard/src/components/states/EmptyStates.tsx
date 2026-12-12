import { FolderOpen, RefreshCw, Sparkles, Terminal, Wifi, WifiOff } from 'lucide-react';
import type { Connection, IntegrationsResponse, Project, Timestamp, ToolIntegration } from '@aidash/contracts';
import type { ConnectionState } from '../../store';
import { EmptyState, Tag } from '../ui';
import { useNow } from '../../screens/settings/useNow';
import { enabledAdapters, lastSeenMessage, noProjectsNote } from './helpers';
import type { EnabledAdapter } from './helpers';
import { useEnabledIntegrations } from './useEnabledIntegrations';
import './emptyStates.css';

export interface AdapterListProps {
  adapters: readonly EnabledAdapter[];
}

/** Enabled adapters and the read-only sources they watch. */
export function AdapterList({ adapters }: AdapterListProps) {
  return (
    <ul className="states-adapters" aria-label="Enabled coding tools">
      {adapters.map((adapter) => (
        <li key={adapter.id} className="states-adapter">
          <span className="states-adapter-icon" aria-hidden="true"><Terminal size={14} /></span>
          <span className="states-adapter-name">{adapter.name}</span>
          <span className="states-adapter-location">
            <FolderOpen size={12} aria-hidden="true" />
            {adapter.location}
          </span>
        </li>
      ))}
    </ul>
  );
}

export interface HostUnreachableStateProps {
  connection: ConnectionState;
  /** Last host `asOf`; null when no snapshot was ever received. */
  asOf?: Timestamp | null;
  /** Fixed clock for tests; the state ticks once a second otherwise. */
  now?: number;
  onRetry?: () => void;
}

type ConnectionTone = 'neutral' | 'amber' | 'coral';

function connectionCopy(
  connection: ConnectionState,
): { title: string; status: string; reconnecting: boolean; tone: ConnectionTone } {
  if (connection === 'connected') {
    return {
      title: 'Connected — waiting for the first snapshot',
      status: 'Connected',
      reconnecting: false,
      tone: 'neutral',
    };
  }
  if (connection === 'connecting') {
    return { title: 'Connecting to the host', status: 'Connecting', reconnecting: true, tone: 'amber' };
  }
  if (connection === 'reconnecting') {
    return { title: 'Reconnecting to the host', status: 'Reconnecting', reconnecting: true, tone: 'amber' };
  }
  return { title: 'The host is unreachable', status: 'Offline', reconnecting: false, tone: 'coral' };
}

/**
 * Friendly offline state: a status that can be seen without colour, the age of the
 * last host observation, and an explicit explanation of the one-way boundary.
 */
export function HostUnreachableState({ connection, asOf = null, now, onRetry }: HostUnreachableStateProps) {
  const tick = useNow(now === undefined ? 1_000 : null);
  const current = now ?? tick;
  const copy = connectionCopy(connection);
  const waitingForFirstSnapshot = connection === 'connected';
  return (
    <EmptyState
      icon={waitingForFirstSnapshot
        ? <Wifi size={20} />
        : copy.reconnecting ? <RefreshCw size={20} /> : <WifiOff size={20} />}
      title={copy.title}
      description={(
        <>
          <span className="states-status">
            <span role="status" aria-live="polite">
              <Tag tone={copy.tone}>{copy.status}</Tag>
            </span>
            <span className="states-last-seen" aria-live="off" aria-atomic="true">
              {waitingForFirstSnapshot ? 'Waiting for the first snapshot' : lastSeenMessage(asOf, current)}
            </span>
          </span>
          <span className="states-hint">
            AI Dashboard is a one-way observer. It shows only what the host already observed and never
            sends anything to your coding tools.
          </span>
        </>
      )}
      action={onRetry && !waitingForFirstSnapshot ? (
        <button type="button" className="btn btn-primary" onClick={onRetry}>
          <RefreshCw size={16} aria-hidden="true" /> Retry now
        </button>
      ) : null}
    />
  );
}

export interface NoAgentsStateProps {
  snapshotConnections: readonly Connection[];
  snapshotIntegrations: readonly ToolIntegration[];
  projects: readonly Project[];
  /** Authoritative enablement view, when a caller already fetched it. */
  integrationsData?: IntegrationsResponse | null;
  onOpenSettings?: () => void;
}

/**
 * Empty state for a host that is reachable but has not observed an agent. It names
 * the enabled adapters and the sources they read, so the user can tell a quiet
 * session apart from a missing integration. Unknown data stays unknown.
 */
export function NoAgentsState({
  snapshotConnections, snapshotIntegrations, projects, integrationsData, onOpenSettings,
}: NoAgentsStateProps) {
  const fetched = useEnabledIntegrations();
  // An explicit `integrationsData` prop is authoritative, including null when the
  // caller already learned discovery is unavailable; only otherwise do we fetch.
  const useFetch = integrationsData === undefined;
  const data = useFetch ? fetched.data : integrationsData;
  const loading = useFetch && fetched.loading;
  // Once discovery has failed the snapshot connections are not authoritative, so keep
  // enablement unknown instead of presenting them as a confirmed adapter list.
  const discoveryUnavailable = data === null && !loading;
  const adapters = enabledAdapters(
    discoveryUnavailable ? [] : data?.connections ?? snapshotConnections,
    discoveryUnavailable ? [] : data?.integrations ?? snapshotIntegrations,
    data?.sourceRoots,
  );
  const projectNote = noProjectsNote(projects.length);
  // Never claim "none enabled" while discovery is still running or has failed.
  const unconfirmed = data === null;
  const action = onOpenSettings
    ? <button type="button" className="btn btn-primary" onClick={onOpenSettings}>Open settings</button>
    : <a className="btn btn-primary" href="/settings">Open settings</a>;
  const summary = adapters.length > 0
    ? 'These adapters are enabled and read-only. Start a coding session and keep a WorkSession open; agents appear automatically once activity arrives.'
    : loading
      ? 'Checking which coding tools are enabled on the host…'
      : unconfirmed
        ? 'Enabled coding tools could not be confirmed because integration discovery is unavailable. Check Settings once the host is reachable.'
        : 'No coding tools are enabled yet. Turn on an integration in Settings and keep a WorkSession open while you work.';

  return (
    <EmptyState
      icon={<Sparkles size={20} />}
      title="No agents detected yet"
      description={(
        <>
          <span>{summary}</span>
          {projectNote ? <span className="states-project-note">{projectNote}</span> : null}
        </>
      )}
      action={action}
    >
      {adapters.length > 0 ? <AdapterList adapters={adapters} /> : null}
    </EmptyState>
  );
}

/**
 * Visible note when the host reports no projects yet. Render this wherever projects
 * are surfaced, independently of whether agents have been observed.
 */
export function NoProjectsNote() {
  return (
    <p className="banner" data-tone="iris" role="note">
      {noProjectsNote(0)}
    </p>
  );
}
