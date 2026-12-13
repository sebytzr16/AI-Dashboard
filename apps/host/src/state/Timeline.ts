import type { NormalizedEvent, Provenance, Timestamp } from '@aidash/contracts';

/** A source clock may drift from the host clock by this much before we stop trusting it for order. */
export const DEFAULT_CLOCK_SKEW_MS = 30_000;

function parseTime(value: Timestamp | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function withNote(event: NormalizedEvent, note: string): NormalizedEvent {
  const provenance: Provenance = {
    ...(event.provenance ?? { quality: event.quality, method: 'inferred' as const }),
    note,
  };
  return { ...event, provenance } as NormalizedEvent;
}

/** Trusted source time for display, or host receipt time when the source clock is unusable. */
export function timelineSortTime(event: NormalizedEvent, skewMs = DEFAULT_CLOCK_SKEW_MS): number {
  const source = parseTime(event.sourceTimestamp);
  const observed = parseTime(event.observedTimestamp) ?? source ?? 0;
  if (source !== null && source <= observed + skewMs) return source;
  return observed;
}

function annotate(event: NormalizedEvent, skewMs: number): NormalizedEvent {
  const source = parseTime(event.sourceTimestamp);
  const observed = parseTime(event.observedTimestamp);
  if (source === null) return withNote(event, 'clock uncertainty: no source timestamp; ordered by host receipt');
  if (observed === null) return withNote(event, 'clock uncertainty: missing host observation time');
  if (source > observed + skewMs) return withNote(event, 'clock uncertainty: source clock ahead of host; ordered by host receipt');
  if (observed - source > skewMs) return withNote(event, 'clock uncertainty: delayed delivery');
  return event;
}

/**
 * Stable chronological display: trusted source timestamp first, host sequence as tie-breaker.
 * Reconnect catch-up keeps raw host-sequence order; this helper is for the visible timeline only.
 */
export function orderTimeline(events: readonly NormalizedEvent[], skewMs = DEFAULT_CLOCK_SKEW_MS): NormalizedEvent[] {
  return events
    .map((event) => annotate(event, skewMs))
    .map((event, index) => ({ event, index, key: timelineSortTime(event, skewMs) }))
    .sort((left, right) => left.key - right.key || left.event.hostSequence - right.event.hostSequence || left.index - right.index)
    .map(({ event }) => event);
}
