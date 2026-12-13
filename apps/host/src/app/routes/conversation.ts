import type { ConversationMessage, DashboardSnapshot, Id } from '@aidash/contracts';
import type { FastifyInstance } from 'fastify';
import { admittedTransport } from '../../auth/AuthService.js';
import { LOOPBACK_CONTENT_REASON } from '../../privacy/ContentStore.js';
import type { ContentStore } from '../../privacy/ContentStore.js';
import type { WorkSessionManager } from '../../privacy/WorkSessionManager.js';

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const PAGE_SIZE = 100;
const MAX_PAGES_PER_RUNTIME = 6;

/**
 * Local response contract for GET /api/v1/agents/:id/conversation.
 * The integrator moves this shape into packages/contracts.
 */
export interface ConversationRouteEntry {
  id: Id;
  role: 'prompt' | 'response';
  at: string;
  text: string | null;
  truncated: boolean;
  state: 'complete' | 'partial' | 'redacted' | 'unavailable';
}

export interface ConversationRouteResponse {
  agentId: Id;
  captureEnabled: boolean;
  entries: ConversationRouteEntry[];
  reason?: string;
}

export interface ConversationRouteDeps {
  /** Bounded in-memory content buffer owned by the host privacy layer. */
  content: ContentStore;
  /** Active WorkSession boundary; content reads are scoped to it. */
  sessions: WorkSessionManager;
  /** Current projection snapshot used to resolve the agent and its runtime sessions. */
  snapshot: () => DashboardSnapshot;
  /** False when the agent belongs to a locally disabled integration. */
  acceptsAgent?: (agentId: Id) => boolean;
  /** False when the runtime bucket is shared with a locally disabled integration. */
  acceptsRuntimeSession?: (runtimeSessionId: Id) => boolean;
}

/** Returns null for out-of-range input so the route can answer 400 instead of guessing. */
function readLimit(raw: string | undefined): number | null {
  if (raw === undefined) return DEFAULT_LIMIT;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) return null;
  return Math.min(MAX_LIMIT, parsed);
}

function timeOf(at: string): number {
  const parsed = Date.parse(at);
  return Number.isFinite(parsed) ? parsed : 0;
}

function compareIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Newest first: parsed time, then id as a stable tie-breaker. */
function newerFirst(
  left: { entry: ConversationRouteEntry; timeMs: number },
  right: { entry: ConversationRouteEntry; timeMs: number },
): number {
  return right.timeMs - left.timeMs || compareIds(right.entry.id, left.entry.id);
}

function toEntry(message: ConversationMessage): ConversationRouteEntry {
  if (message.text === null && message.state === 'unavailable') {
    return {
      id: message.id,
      role: message.kind,
      at: message.observedAt,
      text: null,
      truncated: false,
      state: message.state,
    };
  }
  return {
    id: message.id,
    role: message.kind,
    at: message.observedAt,
    text: message.text,
    truncated: message.state === 'partial',
    state: message.state,
  };
}

/**
 * Reads only the current WorkSession. ContentStore rejects writes/reads outside the
 * active boundary, and every page is re-checked before it is merged. The candidate
 * set is bounded to the `limit` newest by parsed time with an id tie-break, so a
 * large runtime buffer never grows the response set beyond the requested page.
 * The page is returned in chronological order (oldest first, id ascending on a
 * tie): the newest `limit` entries read top to bottom like the conversation itself.
 */
function readEntries(
  content: ContentStore,
  workSessionId: Id,
  runtimeSessionIds: readonly Id[],
  limit: number,
): ConversationRouteEntry[] {
  const ranked: { entry: ConversationRouteEntry; timeMs: number }[] = [];
  const seen = new Set<Id>();

  function consider(message: ConversationMessage): void {
    if (seen.has(message.id)) return;
    seen.add(message.id);
    const candidate = { entry: toEntry(message), timeMs: timeOf(message.observedAt) };
    let low = 0;
    let high = ranked.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (newerFirst(candidate, ranked[middle]!) < 0) high = middle;
      else low = middle + 1;
    }
    ranked.splice(low, 0, candidate);
    if (ranked.length > limit) ranked.pop();
  }

  for (const runtimeSessionId of runtimeSessionIds.slice(0, 32)) {
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES_PER_RUNTIME; page += 1) {
      const result = content.page(workSessionId, runtimeSessionId, cursor, PAGE_SIZE);
      if (result.availability !== 'available') break;
      for (const message of result.messages) consider(message);
      cursor = result.nextCursor;
      if (!cursor) break;
    }
  }
  // `ranked` stays newest-first only while it is bounded, because dropping the
  // last entry must drop the oldest. Reverse the bounded page for the response.
  return ranked.map((candidate) => candidate.entry).reverse();
}

export function registerConversationRoutes(app: FastifyInstance, deps: ConversationRouteDeps): void {
  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
    '/api/v1/agents/:id/conversation',
    (request, reply): ConversationRouteResponse | { code: string; message: string } => {
      reply.header('Cache-Control', 'no-store');
      const agentId = request.params.id;
      const limit = readLimit(request.query.limit);
      if (limit === null) {
        reply.code(400);
        return { code: 'invalid_limit', message: `limit must be an integer between 1 and ${MAX_LIMIT}` };
      }
      if (admittedTransport(request) !== 'loopback') {
        return { agentId, captureEnabled: false, entries: [], reason: LOOPBACK_CONTENT_REASON };
      }

      const workSession = deps.sessions.current();
      const snapshot = deps.snapshot();
      const agent = snapshot.agents.find((candidate) => candidate.id === agentId);
      // A disabled integration hides its agents from the snapshot; check the
      // predicate too so a stale/full snapshot can never expose their content.
      if (!workSession || !agent || agent.workSessionId !== workSession.id ||
          (deps.acceptsAgent !== undefined && !deps.acceptsAgent(agentId))) {
        if (workSession && deps.acceptsAgent && !deps.acceptsAgent(agentId)) {
          return { agentId, captureEnabled: false, entries: [] };
        }
        reply.code(404);
        return { code: 'not_found', message: 'Agent not found in the active WorkSession' };
      }

      const captureEnabled = workSession.status === 'active' &&
        workSession.captureContent &&
        deps.sessions.accepts(workSession.id);
      if (!captureEnabled) {
        return { agentId: agent.id, captureEnabled: false, entries: [] };
      }

      // The agent route reads whole runtime buckets, so a bucket shared with a disabled
      // integration must be hidden exactly as the runtime conversation route hides it.
      const acceptsRuntimeSession = deps.acceptsRuntimeSession;
      const runtimeSessionIds = acceptsRuntimeSession
        ? agent.runtimeSessionIds.filter((runtimeSessionId) => acceptsRuntimeSession(runtimeSessionId))
        : agent.runtimeSessionIds;
      return {
        agentId: agent.id,
        captureEnabled: true,
        entries: readEntries(deps.content, workSession.id, runtimeSessionIds, limit),
      };
    },
  );
}
