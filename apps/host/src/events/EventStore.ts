import type { EventsResponse, NormalizedEvent, StreamCursor } from '@aidash/contracts';

/**
 * The display-only project name is consumed by the Projection alone. Everything
 * the store retains is later replayed to clients (stream, events route, snapshot
 * timeline), so strip it here before it can leave the host.
 */
function withoutProjectName(event: NormalizedEvent): NormalizedEvent {
  if (event.projectName === undefined) return event;
  const { projectName: _projectName, ...rest } = event;
  return rest as NormalizedEvent;
}

/** Fixed-capacity metadata ring for the single current WorkSession. */
export class EventStore {
  private readonly ring: (NormalizedEvent | undefined)[];
  private next = 0;
  private size = 0;
  private workSessionId: string | null = null;
  private throughHostSequence = 0;
  private evictedThrough = 0;

  constructor(
    private readonly capacity = 256,
    private readonly visible: (event: NormalizedEvent) => boolean = () => true,
  ) {
    this.ring = new Array<NormalizedEvent | undefined>(capacity);
  }

  /** Switches retention scope and preserves the process-wide sequence high-water mark. */
  reset(workSessionId: string | null): void {
    this.ring.fill(undefined);
    this.size = 0;
    this.next = 0;
    this.evictedThrough = this.throughHostSequence;
    this.workSessionId = workSessionId;
  }

  append(event: NormalizedEvent): void {
    if (event.workSessionId !== this.workSessionId) return;
    const stored = withoutProjectName(event);
    this.evictedThrough = this.ring[this.next]?.hostSequence ?? this.evictedThrough;
    this.ring[this.next] = stored;
    this.next = (this.next + 1) % this.capacity;
    this.size = Math.min(this.size + 1, this.capacity);
    this.throughHostSequence = event.hostSequence;
  }

  /** Cursor is exclusive. A paged reply advances only through its final included event. */
  since(cursor: StreamCursor, limit = this.capacity): EventsResponse {
    const { lastHostSequence, workSessionId } = cursor;
    const window = { workSessionId: this.workSessionId, throughHostSequence: this.throughHostSequence };
    if (workSessionId === this.workSessionId && lastHostSequence === this.throughHostSequence) {
      return { kind: 'events', ...window, events: [], hasMore: false };
    }
    const events = this.recent();
    const reason = workSessionId !== this.workSessionId ? 'session_changed'
      : lastHostSequence !== null && lastHostSequence > this.throughHostSequence ? 'cursor_ahead'
      : lastHostSequence !== null && lastHostSequence < this.evictedThrough ? 'retention'
      : null;
    if (reason) {
      return {
        kind: 'gap', ...window, reason, requestedHostSequence: lastHostSequence,
        oldestHostSequence: events[0]?.hostSequence ?? null,
      };
    }
    const missed = lastHostSequence === null ? events : events.filter((event) => event.hostSequence > lastHostSequence);
    const page = missed.slice(0, Math.max(1, limit));
    const hasMore = missed.length > page.length;
    return {
      kind: 'events', ...window, events: page, hasMore,
      throughHostSequence: hasMore ? (page.at(-1)?.hostSequence ?? window.throughHostSequence) : window.throughHostSequence,
    };
  }

  recent(limit = this.capacity): NormalizedEvent[] {
    const events: NormalizedEvent[] = [];
    for (let offset = 1; offset <= this.size && events.length < limit; offset++) {
      const event = this.ring[(this.next - offset + this.capacity) % this.capacity];
      if (event && this.visible(event)) events.push(event);
    }
    return events.reverse();
  }

  /** Drops retained events for one session only; a stale or foreign id is a no-op. */
  clear(workSessionId: string): void {
    if (this.workSessionId !== workSessionId) return;
    this.ring.fill(undefined);
    this.size = 0;
    this.next = 0;
    this.evictedThrough = this.throughHostSequence;
  }

  count(): number {
    return this.size;
  }

  oldestHostSequence(): number | null {
    // recent() returns oldest-first, so the full retained window's first
    // visible event is the oldest; recent(1) would give the newest instead.
    return this.recent(this.capacity)[0]?.hostSequence ?? null;
  }

  highWaterMark(): number {
    return this.throughHostSequence;
  }
}
