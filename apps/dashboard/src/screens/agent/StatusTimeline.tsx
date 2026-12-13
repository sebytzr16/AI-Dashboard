import { useMemo } from 'react';
import type { AgentInstance, AgentStatus, NormalizedEvent } from '@aidash/contracts';
import { useDashboard } from '../../store';
import {
  EmptyState, Panel, StatusChip, Tooltip, formatDuration, statusLabel,
} from '../../components/ui';
import { formatClock24h } from '../../lib/format';
import { useNow } from '../settings/useNow';
import {
  STATUS_TRANSITION_LIMIT, lastObservedMs, observationTimes, statusTimelineSegments, statusTransitions,
} from './statusHistory';
import type { StatusTimelineSegment } from './statusHistory';

const EMPTY_EVENTS: readonly NormalizedEvent[] = [];

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function segmentTitle(segment: StatusTimelineSegment): string {
  const name = segment.unknown ? 'Unknown' : statusLabel(segment.status);
  const duration = formatDuration(segment.durationMs) ?? 'duration unknown';
  return `${name} from ${formatClock24h(iso(segment.start))} to ${formatClock24h(iso(segment.end))}, ${duration}`;
}

function SegmentTip({ segment }: { segment: StatusTimelineSegment }) {
  return (
    <span className="dr-status-tip">
      <StatusChip status={segment.unknown ? 'unknown' : segment.status} compact />
      <span className="tabular">{`${formatClock24h(iso(segment.start))} – ${formatClock24h(iso(segment.end))}`}</span>
      <span className="muted">{formatDuration(segment.durationMs) ?? 'Duration unknown'}</span>
    </span>
  );
}

/**
 * Horizontal history of one agent's reported status changes, built only from
 * events already in the store. Unknown spans stay visibly hatched.
 */
export function StatusTimeline({ agent }: { agent: AgentInstance }) {
  const events = useDashboard((state) => state.events);
  const startedAt = useDashboard((state) => state.snapshot?.workSession?.startedAt ?? null);
  const nowMs = useNow(1_000);

  const transitions = useMemo(
    () => statusTransitions(events ?? EMPTY_EVENTS, agent.id, agent.workSessionId),
    [events, agent.id, agent.workSessionId],
  );
  const observedEndMs = useMemo(
    () => lastObservedMs(events ?? EMPTY_EVENTS, agent),
    [events, agent],
  );
  const observations = useMemo(
    () => observationTimes(events ?? EMPTY_EVENTS, agent.id, agent.workSessionId),
    [events, agent.id, agent.workSessionId],
  );
  const windowStartMs = useMemo(() => {
    if (!startedAt) return null;
    const parsed = Date.parse(startedAt);
    return Number.isFinite(parsed) ? parsed : null;
  }, [startedAt]);
  const segments = useMemo(
    () => statusTimelineSegments(transitions, windowStartMs, nowMs, observedEndMs, observations),
    [transitions, windowStartMs, nowMs, observedEndMs, observations],
  );

  if (segments.length === 0) {
    return (
      <Panel title="Status Timeline" className="dr-card">
        <EmptyState
          title="No status changes observed"
          description="This agent has not reported a status event in the retained events for this WorkSession. Unknown periods are never filled in."
        />
      </Panel>
    );
  }

  const statuses = [...new Set<AgentStatus>(
    segments.map((segment) => (segment.unknown ? 'unknown' : segment.status)),
  )];
  const changes = transitions.length;

  return (
    <Panel
      title="Status Timeline"
      subtitle={`${changes} status change${changes === 1 ? '' : 's'} · last ${STATUS_TRANSITION_LIMIT} retained`}
      className="dr-card"
    >
      <div className="dr-status-strip" role="group" aria-label="Agent status timeline">
        {segments.map((segment) => (
          <span
            key={segment.id}
            className="dr-status-slot"
            style={{ flexGrow: Math.max(1, segment.durationMs) }}
          >
            <Tooltip label={segmentTitle(segment)} content={<SegmentTip segment={segment} />}>
              <span
                tabIndex={0}
                aria-label={segmentTitle(segment)}
                className="dr-status-seg"
                data-status={segment.unknown ? 'unknown' : segment.status}
                {...(segment.unknown ? { 'data-unknown': 'true' } : {})}
              />
            </Tooltip>
          </span>
        ))}
      </div>
      <ul className="dr-status-legend" aria-label="Status legend">
        {statuses.map((status) => (
          <li key={status}>
            <span
              className="dr-status-swatch"
              data-status={status}
              {...(status === 'unknown' || status === 'stale' ? { 'data-unknown': 'true' } : {})}
              aria-hidden="true"
            />
            {statusLabel(status)}
          </li>
        ))}
      </ul>
      <p className="xs faint">
        Spans come from reported status events only. Periods without a status observation are hatched as unknown,
        never guessed.
      </p>
    </Panel>
  );
}
