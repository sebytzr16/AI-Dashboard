import type { AgentStatus } from '@aidash/contracts';

export const STATUS_LABELS: Readonly<Record<AgentStatus, string>> = {
  connecting: 'Connecting',
  active: 'Active',
  awaiting_tool: 'Awaiting tool',
  awaiting_other_agent: 'Awaiting agent',
  idle: 'Idle',
  completed: 'Completed',
  blocked: 'Blocked',
  failed: 'Failed',
  cancelled: 'Cancelled',
  disconnected: 'Disconnected',
  unknown: 'Unknown',
  stale: 'Stale',
};

/** Visible text for a status, shared by chips, legends and tooltips. */
export function statusLabel(status: AgentStatus): string {
  return STATUS_LABELS[status];
}

export interface StatusChipProps {
  status: AgentStatus;
  /** Override the visible label while keeping the status color and dot. */
  label?: string;
  compact?: boolean;
  title?: string;
}

/** Status always carries a dot and text, never color alone. */
export function StatusChip({ status, label, compact, title }: StatusChipProps) {
  const text = label ?? statusLabel(status);
  return (
    <span
      className="status-chip"
      data-status={status}
      data-compact={compact ? 'true' : undefined}
      aria-label={`Status: ${text}`}
      title={title}
    >
      <span className="status-dot" aria-hidden="true" />
      {text}
    </span>
  );
}
