import { AlertTriangle } from 'lucide-react';
import type { MouseEvent } from 'react';
import type { AttentionRequest } from '@aidash/contracts';

export interface AttentionBadgeProps {
  requests: readonly AttentionRequest[];
  onClick?: (event: MouseEvent<HTMLAnchorElement>) => void;
}

/**
 * Always-visible count of evidence that an agent may need its owner. It opens the
 * read-only evidence list; it never offers a reply, approval or other control path.
 */
export function AttentionBadge({ requests, onClick }: AttentionBadgeProps) {
  if (requests.length === 0) return null;
  const agentCount = new Set(requests.map((request) => request.agentId)).size;
  const label = agentCount === 1 ? '1 agent needs attention' : `${agentCount} agents need attention`;
  const details = requests.slice(0, 3)
    .map((request) => `${request.agentId}: ${request.evidence}`)
    .join('\n');
  return (
    <a
      className="shell-link shell-bell shell-attention"
      href="/timeline"
      onClick={onClick}
      aria-label={label}
      title={details}
    >
      <AlertTriangle size={19} aria-hidden="true" />
      <span className="shell-badge" aria-hidden="true">{agentCount > 99 ? '99+' : agentCount}</span>
    </a>
  );
}
