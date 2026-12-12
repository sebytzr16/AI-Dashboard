import { useMemo } from 'react';
import type { DashboardSnapshot } from '@aidash/contracts';
import { maskAgentName } from '../../store/privacy';
import { selectRecentlyFinished } from '../../store/selectors';
import { StatusChip, formatRelativeAge } from '../../components/ui';

export interface RecentlyFinishedProps {
  snapshot: DashboardSnapshot | null;
  privacyMode: boolean;
  nowMs?: number;
}

/**
 * Compact, collapsed-by-default list of work that just left the overview. The
 * overview panels show only live agents; completed, failed, cancelled and stale
 * agents stay visible here for the last 24 hours (newest first, max ten).
 */
export function RecentlyFinished({ snapshot, privacyMode, nowMs }: RecentlyFinishedProps) {
  const now = nowMs ?? Date.now();
  const finished = useMemo(() => selectRecentlyFinished(snapshot, now), [snapshot, now]);
  if (finished.length === 0) return null;

  return (
    <details className="overview-finished">
      <summary className="overview-finished-summary">
        <span>Recently finished</span>
        <span className="overview-finished-count">{finished.length}</span>
      </summary>
      <ul className="overview-finished-list">
        {finished.map(({ agent, integrationId, finishedMs }) => {
          const status = agent.effectiveStatus ?? agent.status;
          const index = Math.max(snapshot?.agents.findIndex((candidate) => candidate.id === agent.id) ?? 0, 0);
          const name = maskAgentName(agent.name, index, privacyMode);
          const integration = integrationId
            ? snapshot?.integrations.find((tool) => tool.id === integrationId)?.name ?? integrationId
            : 'Unknown integration';
          const age = formatRelativeAge(new Date(finishedMs).toISOString(), now) ?? 'just now';
          return (
            <li key={agent.id} className="overview-finished-row">
              <span className="overview-finished-name truncate" title={name}>{name}</span>
              <span className="overview-finished-integration truncate">{integration}</span>
              <StatusChip status={status} compact />
              <span className="overview-finished-time xs muted">{`${age} ago`}</span>
            </li>
          );
        })}
      </ul>
    </details>
  );
}
