import type { AgentInstance, AgentStatus, NormalizedEvent, Quality } from '@aidash/contracts';

/** The dashboard detail timeline only renders the most recent status transitions. */
export const STATUS_TRANSITION_LIMIT = 200;

export interface StatusTransition {
  eventId: string;
  status: AgentStatus;
  /** Epoch milliseconds parsed from the event timestamp; never guessed. */
  at: number;
  hostSequence: number;
  quality: Quality;
}

export interface StatusTimelineSegment {
  id: string;
  status: AgentStatus;
  /** A span the events do not describe; rendered hatched, never interpolated. */
  unknown: boolean;
  start: number;
  end: number;
  durationMs: number;
}

function isStatusEvent(event: NormalizedEvent): event is NormalizedEvent<
  'agent.started' | 'agent.status' | 'agent.idle' | 'agent.stopped'
> {
  return event.type === 'agent.started' || event.type === 'agent.status' ||
    event.type === 'agent.idle' || event.type === 'agent.stopped';
}

function isUnknownStatus(status: AgentStatus): boolean {
  return status === 'unknown' || status === 'stale';
}

/**
 * Status transitions for one agent and WorkSession, oldest first, bounded to
 * the newest `limit`. Only events already held in the store are read; a
 * timestamp that cannot be parsed keeps its event out instead of inventing a
 * position.
 */
export function statusTransitions(
  events: readonly NormalizedEvent[],
  agentId: string,
  workSessionId: string,
  limit: number = STATUS_TRANSITION_LIMIT,
): StatusTransition[] {
  const transitions: StatusTransition[] = [];
  for (const event of events) {
    if (event.agentId !== agentId || event.workSessionId !== workSessionId || !isStatusEvent(event)) continue;
    const at = Date.parse(event.sourceTimestamp ?? event.observedTimestamp);
    if (!Number.isFinite(at)) continue;
    transitions.push({
      eventId: event.eventId,
      status: event.payload.status,
      at,
      hostSequence: event.hostSequence,
      quality: event.quality,
    });
  }
  transitions.sort((left, right) => left.at - right.at || left.hostSequence - right.hostSequence);
  const bounded = Math.max(0, Math.trunc(limit));
  return transitions.slice(Math.max(0, transitions.length - bounded));
}

/**
 * Epoch milliseconds of the last moment the agent was observed at all, from
 * the snapshot's `lastObservedAt` or the newest stored event in this
 * WorkSession. `null` when nothing was observed.
 */
export function lastObservedMs(
  events: readonly NormalizedEvent[],
  agent: Pick<AgentInstance, 'id' | 'workSessionId' | 'lastObservedAt'>,
): number | null {
  let latest = Number.NEGATIVE_INFINITY;
  const reported = agent.lastObservedAt ? Date.parse(agent.lastObservedAt) : Number.NaN;
  if (Number.isFinite(reported)) latest = reported;
  for (const event of events) {
    if (event.agentId !== agent.id || event.workSessionId !== agent.workSessionId) continue;
    const at = Date.parse(event.observedTimestamp);
    if (Number.isFinite(at) && at > latest) latest = at;
  }
  return Number.isFinite(latest) ? latest : null;
}

/**
 * Epoch milliseconds of every stored observation of this agent in the
 * WorkSession, oldest first. A status report is an observation too, so a
 * repeated report extends the span it repeats.
 */
export function observationTimes(
  events: readonly NormalizedEvent[],
  agentId: string,
  workSessionId: string,
): number[] {
  const times: number[] = [];
  for (const event of events) {
    if (event.agentId !== agentId || event.workSessionId !== workSessionId) continue;
    const at = Date.parse(event.observedTimestamp);
    if (Number.isFinite(at)) times.push(at);
  }
  return times.sort((left, right) => left - right);
}

/** Newest observation strictly before `beforeMs`, from an ascending list. */
function lastObservationBefore(observations: readonly number[], beforeMs: number): number | null {
  let low = 0;
  let high = observations.length - 1;
  let found: number | null = null;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const value = observations[mid];
    if (value === undefined) break;
    if (value < beforeMs) {
      found = value;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return found;
}

function segment(
  id: string,
  status: AgentStatus,
  unknown: boolean,
  start: number,
  end: number,
): StatusTimelineSegment {
  return { id, status, unknown, start, end, durationMs: Math.max(0, end - start) };
}

/** End of the newest known span: the last observation, capped at `nowMs`. */
function knownEnd(transition: StatusTransition, observedEnd: number | null, nowMs: number): number {
  if (observedEnd === null) return Number.isFinite(nowMs) ? Math.max(transition.at, nowMs) : transition.at;
  const cap = Number.isFinite(nowMs) ? Math.min(observedEnd, nowMs) : observedEnd;
  return Math.max(transition.at, cap);
}

/**
 * Proportional spans for the horizontal strip. A segment runs from one reported
 * status to the next; it stops at the last observation before the next report,
 * so an unobserved interval is hatched as unknown instead of carrying the
 * earlier status across it. The final status likewise runs only to the last
 * observation, so a silent agent (crash/disconnect without an event) is hatched
 * afterwards rather than shown with a guessed status. Time before the first
 * retained transition (including history dropped by the 200-transition bound)
 * is an unknown gap, drawn hatched rather than filled with the first known
 * status.
 */
export function statusTimelineSegments(
  transitions: readonly StatusTransition[],
  windowStartMs: number | null,
  nowMs: number,
  observedEndMs: number | null = null,
  observations: readonly number[] = [],
): StatusTimelineSegment[] {
  const kept: StatusTransition[] = [];
  for (const transition of transitions) {
    // A repeated report of the same status is not a change; merge it into the span.
    if (kept.at(-1)?.status === transition.status) continue;
    kept.push(transition);
  }
  const first = kept[0];
  if (!first) return [];

  const observedEnd = observedEndMs !== null && Number.isFinite(observedEndMs) ? observedEndMs : null;
  const segments: StatusTimelineSegment[] = [];
  const windowStart = windowStartMs !== null && Number.isFinite(windowStartMs) && windowStartMs < first.at
    ? windowStartMs
    : first.at;
  if (first.at > windowStart) {
    segments.push(segment('unknown-prefix', 'unknown', true, windowStart, first.at));
  }

  kept.forEach((transition, index) => {
    const next = kept[index + 1];
    const unknownStatus = isUnknownStatus(transition.status);
    if (!next) {
      const end = knownEnd(transition, observedEnd, nowMs);
      if (end > transition.at) {
        segments.push(segment(transition.eventId, transition.status, unknownStatus, transition.at, end));
      }
      return;
    }
    // The next report only tells us the status at its own time; everything after
    // the last observation before it was never observed.
    const observed = unknownStatus
      ? next.at
      : Math.min(next.at, lastObservationBefore(observations, next.at) ?? transition.at);
    const end = Math.max(transition.at, observed);
    if (end > transition.at) {
      segments.push(segment(transition.eventId, transition.status, unknownStatus, transition.at, end));
    }
    if (next.at > end) {
      segments.push(segment(`unknown-gap-${transition.eventId}`, 'unknown', true, end, next.at));
    }
  });

  const last = kept[kept.length - 1];
  if (last) {
    const end = knownEnd(last, observedEnd, nowMs);
    const ceiling = Number.isFinite(nowMs) ? nowMs : (observedEnd ?? end);
    if (ceiling > end) {
      segments.push(segment('unknown-suffix', 'unknown', true, end, ceiling));
    }
  }
  return segments;
}
