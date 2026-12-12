import { useEffect, useRef } from 'react';
import type { Id } from '@aidash/contracts';
import { deliverAttentionNotifications, unseenAttention } from '../lib/attention';
import { useDashboard } from '../store';

/**
 * Notifies once per newly observed AttentionRequest and WorkSession. Enabling the
 * setting never replays requests that were already open, and a reconnect does not
 * duplicate notifications for evidence the tablet has already seen.
 */
export function useAttentionNotifications(): void {
  const enabled = useDashboard((state) => state.attentionNotifications);
  const requests = useDashboard((state) => state.snapshot?.attention);
  const workSessionId = useDashboard((state) => state.snapshot?.workSession?.id ?? null);
  const seen = useRef<Set<Id>>(new Set());
  const session = useRef<string | null>(null);
  const started = useRef(false);

  useEffect(() => {
    const current = requests ?? [];
    const ids = new Set(current.map((request) => request.id));
    if (!started.current) {
      started.current = true;
      session.current = workSessionId;
      seen.current = ids;
      return;
    }
    if (session.current !== workSessionId) {
      session.current = workSessionId;
      seen.current = ids;
      return;
    }
    // Keep only requests that are still open, so a resolved request can notify again
    // if the host raises it once more.
    const nextSeen = new Set([...seen.current].filter((id) => ids.has(id)));
    if (!enabled) {
      // Requests that open while notifications are off must not replay on enable.
      for (const id of ids) nextSeen.add(id);
      seen.current = nextSeen;
      return;
    }
    const fresh = unseenAttention(nextSeen, current);
    // Mark only what this update delivered; a bounded burst leaves the rest for the
    // next snapshot instead of silently discarding them.
    for (const request of fresh) nextSeen.add(request.id);
    seen.current = nextSeen;
    if (fresh.length > 0) deliverAttentionNotifications(fresh);
  }, [enabled, requests, workSessionId]);
}
