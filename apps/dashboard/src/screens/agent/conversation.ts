/**
 * Chat Inspector state. Conversation text lives only in this component-level reducer
 * state: never in the zustand store, localStorage or the URL. Every action carries the
 * WorkSession it belongs to and the request token, so a late response from a previous
 * session is ignored and cleared content never reappears.
 */
export const CONVERSATION_LIMITS = [10, 25, 50] as const;
export type ConversationLimit = (typeof CONVERSATION_LIMITS)[number];

export type ConversationEntryRole = 'prompt' | 'response';
export type ConversationEntryState = 'complete' | 'partial' | 'redacted' | 'unavailable';

export interface ConversationEntry {
  id: string;
  role: ConversationEntryRole;
  at: string;
  text: string | null;
  truncated: boolean;
  state: ConversationEntryState;
}

export interface ConversationResponse {
  agentId: string;
  captureEnabled: boolean;
  entries: readonly ConversationEntry[];
  reason?: string;
}

export type ConversationStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface ConversationView {
  sessionId: string | null;
  requestToken: number;
  status: ConversationStatus;
  captureEnabled: boolean;
  entries: readonly ConversationEntry[];
  error: string | null;
  reason?: string;
}

export const INITIAL_CONVERSATION: ConversationView = {
  sessionId: null,
  requestToken: 0,
  status: 'idle',
  captureEnabled: false,
  entries: [],
  error: null,
};

export type ConversationAction =
  | { type: 'begin'; sessionId: string | null; token: number }
  | { type: 'loaded'; sessionId: string | null; token: number; payload: ConversationResponse }
  | { type: 'failed'; sessionId: string | null; token: number; message: string }
  | { type: 'disabled'; sessionId: string | null; token: number }
  | { type: 'reset' };

export function conversationReducer(state: ConversationView, action: ConversationAction): ConversationView {
  switch (action.type) {
    case 'reset':
      return INITIAL_CONVERSATION;
    case 'begin':
      // A different WorkSession or a new request always drops the previous content.
      return {
        sessionId: action.sessionId,
        requestToken: action.token,
        status: action.sessionId === null ? 'ready' : 'loading',
        captureEnabled: false,
        entries: [],
        error: null,
      };
    case 'disabled': {
      if (action.sessionId !== state.sessionId || action.token !== state.requestToken) return state;
      return {
        sessionId: action.sessionId,
        requestToken: action.token,
        status: 'ready',
        captureEnabled: false,
        entries: [],
        error: null,
      };
    }
    case 'loaded': {
      if (action.sessionId !== state.sessionId || action.token !== state.requestToken) return state;
      return {
        ...state,
        status: 'ready',
        captureEnabled: action.payload.captureEnabled,
        entries: action.payload.captureEnabled ? action.payload.entries : [],
        ...(action.payload.reason === undefined ? {} : { reason: action.payload.reason }),
        error: null,
      };
    }
    case 'failed': {
      if (action.sessionId !== state.sessionId || action.token !== state.requestToken) return state;
      return {
        ...state,
        status: 'error',
        captureEnabled: false,
        entries: [],
        error: action.message,
      };
    }
    default:
      return state;
  }
}

/**
 * Entries may only be rendered when the reducer's view belongs to the active
 * WorkSession. The after-paint effect is not enough: React paints first, so a
 * session change could show the previous session's text under the new header.
 */
export function visibleEntries(
  view: ConversationView,
  workSessionId: string | null,
): readonly ConversationEntry[] {
  return view.sessionId === workSessionId ? view.entries : [];
}

/**
 * Copy must stay unavailable while privacy mode blurs the text. Otherwise the
 * Clipboard button bypasses tap-to-reveal and moves hidden content to the OS.
 */
export function canCopyEntry(text: string | null, privacyMode: boolean, revealed: boolean): boolean {
  if (text === null) return false;
  return !privacyMode || revealed;
}

/** The DOM is untrusted: only an offered limit may replace the current one. */
export function parseConversationLimit(raw: string, current: ConversationLimit): ConversationLimit {
  const parsed = Number(raw);
  return (CONVERSATION_LIMITS as readonly number[]).includes(parsed)
    ? parsed as ConversationLimit
    : current;
}

/** Bounded, defensive parse of the route payload before it reaches the UI. */
export function parseConversationResponse(value: unknown, agentId: string): ConversationResponse {
  if (typeof value !== 'object' || value === null) {
    throw new Error('Conversation response was not an object');
  }
  const record = value as Record<string, unknown>;
  if (record.agentId !== agentId) throw new Error('Conversation response belongs to another agent');
  if (typeof record.captureEnabled !== 'boolean') throw new Error('Conversation response is missing captureEnabled');
  const entries = Array.isArray(record.entries) ? record.entries : [];
  const parsed: ConversationEntry[] = [];
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null) continue;
    const item = entry as Record<string, unknown>;
    if (typeof item.id !== 'string' || (item.role !== 'prompt' && item.role !== 'response')) continue;
    if (typeof item.at !== 'string') continue;
    parsed.push({
      id: item.id,
      role: item.role,
      at: item.at,
      text: typeof item.text === 'string' ? item.text : null,
      truncated: item.truncated === true,
      state: item.state === 'partial' || item.state === 'redacted' || item.state === 'unavailable'
        ? item.state
        : 'complete',
    });
  }
  return {
    agentId,
    captureEnabled: record.captureEnabled,
    entries: parsed,
    ...(typeof record.reason === 'string' ? { reason: record.reason } : {}),
  };
}
