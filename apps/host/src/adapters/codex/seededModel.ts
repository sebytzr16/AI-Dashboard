import { basename } from 'node:path';
import type { AgentStatus } from '@aidash/contracts';
import type { DiscoverySnapshot } from '../shared/DiscoveryIndex.js';
import { parseCodexLine, sessionIdFromFilename } from './parse.js';

/**
 * Metadata recovery for a rollout file that is seeded at EOF.
 *
 * T13 keeps every line before the connect boundary out of the event stream, so
 * an already-running session never learns its model or last reported status
 * from a pre-boundary session_meta/turn_context/event_msg line. This helper
 * reads a bounded window before the seed offset and returns only metadata
 * (newest non-empty model, source session id, cwd, last turn status, last
 * record timestamp); it never yields events, usage, tool calls or content
 * bodies, and the boundary rule itself is unchanged.
 */

export interface SeededModelInfo {
  /** Runtime session id reported by a pre-boundary session_meta line, when present. */
  sourceSessionId: string | null;
  /** Newest non-empty model from session_meta/turn_context before the seed offset. */
  model: string | null;
  cwd: string | null;
  /** Last source-reported turn lifecycle status before the seed offset. */
  status: AgentStatus | null;
  /** Timestamp of the last record seen before the seed offset. */
  timestamp: string | null;
  /** Timestamp of the session_meta record that establishes the session start. */
  startedAt: string | null;
}

function scanRecords(records: readonly unknown[]): SeededModelInfo {
  const state: SeededModelInfo = { sourceSessionId: null, model: null, cwd: null, status: null, timestamp: null, startedAt: null };
  for (const value of records) {
    const line = parseCodexLine(value);
    if (!line) continue;
    if (line.sessionId) state.sourceSessionId = line.sessionId;
    if (line.model) state.model = line.model;
    if (line.cwd) state.cwd = line.cwd;
    if (line.timestamp) state.timestamp = line.timestamp;
    if (line.type === 'session_meta' && line.timestamp && state.startedAt === null) state.startedAt = line.timestamp;
    if (line.turn) {
      state.status = line.turn.kind === 'completed' ? 'completed' : line.turn.kind === 'aborted' ? 'idle' : 'active';
    }
  }
  return state;
}

export function recoverSeededModel(snapshot: DiscoverySnapshot): SeededModelInfo {
  const state = scanRecords(snapshot.tail);
  const head = scanRecords(snapshot.head);
  state.sourceSessionId ??= head.sourceSessionId;
  state.model ??= head.model;
  state.cwd ??= head.cwd;
  state.startedAt ??= head.startedAt;
  return state;
}

/** Source session id for a rollout file, matching the adapter's fallback rule. */
export function sourceSessionIdFor(filePath: string, recovered: SeededModelInfo): string {
  return recovered.sourceSessionId ?? sessionIdFromFilename(basename(filePath));
}
