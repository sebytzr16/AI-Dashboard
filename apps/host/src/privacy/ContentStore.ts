import type { ConversationMessage, ConversationPage } from '@aidash/contracts';

const CURSOR_PATTERN = /^(\d+):(\d+)$/;

interface SecretPattern {
  pattern: RegExp;
  replacement: string;
}

/** Ordered so key blocks are removed before shorter token fragments. */
const SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: '[redacted private key]',
  },
  { pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replacement: '[redacted api key]' },
  { pattern: /\bghp_[A-Za-z0-9]{20,}\b/g, replacement: '[redacted token]' },
  { pattern: /\bgho_[A-Za-z0-9]{20,}\b/g, replacement: '[redacted token]' },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replacement: '[redacted token]' },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: '[redacted access key]' },
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replacement: '[redacted token]' },
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, replacement: 'Bearer [redacted]' },
  // A full header line: `Authorization` at the start of a line removes the whole value,
  // so a multi-part Basic/Digest credential is redacted while the next line is kept.
  { pattern: /^([ \t]*Authorization[ \t]*:[ \t]*)[^\r\n]+/gim, replacement: '$1[redacted]' },
  // An inline multi-part scheme value: Digest carries space/comma-separated parameters and
  // Negotiate/NTLM a single long token. Consume only the credential (the scheme plus its
  // parameters or token) so ordinary prose after it is preserved.
  {
    pattern: /\bAuthorization[ \t]*:[ \t]*(?:Digest\b(?:(?:[ \t]*,[ \t]*|[ \t]+)[A-Za-z][A-Za-z0-9_-]*=(?:"(?:[^"\\\r\n]|\\.)*"|[^\s,;]+))*|(?:Negotiate|NTLM)\b[ \t]+[^\s,;]+)/gi,
    replacement: 'Authorization: [redacted]',
  },
  // An inline mention in prose redacts only the credential (with an optional known
  // scheme) so ordinary text after it is preserved.
  {
    pattern: /\bAuthorization[ \t]*:[ \t]*(?:(?:Bearer|Basic|Token|ApiKey)\s+)?[^\s,;]+/gi,
    replacement: 'Authorization: [redacted]',
  },
];

/** Removes likely credentials before content enters the bounded RAM buffer. */
export function redactText(text: string): { text: string; redacted: boolean } {
  let output = text;
  let redacted = false;
  for (const entry of SECRET_PATTERNS) {
    entry.pattern.lastIndex = 0;
    if (entry.pattern.test(output)) {
      redacted = true;
      entry.pattern.lastIndex = 0;
      output = output.replace(entry.pattern, entry.replacement);
    }
  }
  return { text: output, redacted };
}

function truncateToBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.byteLength <= maxBytes) return { text, truncated: false };
  return { text: buffer.subarray(0, maxBytes).toString('utf8'), truncated: true };
}

interface StoredMessage {
  runtimeSessionId: string;
  message: ConversationMessage;
  bytes: number;
  /** Monotonic per-session sequence; eviction never renumbers surviving messages. */
  seq: number;
}

interface SessionContent {
  order: StoredMessage[];
  byRuntime: Map<string, StoredMessage[]>;
  bytes: number;
  generation: number;
  nextSeq: number;
}

export const LOOPBACK_CONTENT_REASON = 'Captured conversation content is only available on the host PC over loopback.';

/** Session-scoped RAM only. Check active session and consent on both writes and reads. */
export class ContentStore {
  private readonly sessions = new Map<string, SessionContent>();

  constructor(
    readonly maxBytes = 1_048_576,
    readonly maxMessages = 256,
    readonly maxMessageBytes = 16_384,
    private readonly accepts: (workSessionId: string) => boolean = () => true,
  ) {}

  append(workSessionId: string, runtimeSessionId: string, message: ConversationMessage): boolean {
    if (!this.accepts(workSessionId)) return false;
    if (!message.id) return false;
    if (message.text === null) {
      // Metadata-only messages still count against the entry cap but carry no bytes.
      return this.store(workSessionId, runtimeSessionId, message, 0);
    }

    const redacted = redactText(message.text);
    const limit = Math.min(this.maxMessageBytes, this.maxBytes);
    const truncated = truncateToBytes(redacted.text, limit);
    const state: ConversationMessage['state'] = truncated.truncated
      ? 'partial'
      : redacted.redacted ? 'redacted' : message.state;
    const stored: ConversationMessage = {
      ...message,
      text: truncated.text,
      state,
    };
    return this.store(workSessionId, runtimeSessionId, stored, Buffer.byteLength(truncated.text, 'utf8'));
  }

  page(workSessionId: string, runtimeSessionId: string, cursor: string | null, limit: number): ConversationPage {
    const session = this.sessions.get(workSessionId);
    const available = this.accepts(workSessionId);
    if (!available) {
      return { messages: [], nextCursor: null, availability: 'capture_disabled' };
    }
    if (!session) {
      if (cursor !== null) return { messages: [], nextCursor: null, availability: 'unsupported' };
      return { messages: [], nextCursor: null, availability: 'available' };
    }

    // The cursor carries the sequence of the last delivered message, not an
    // array offset: front eviction shifts offsets but never renumbers messages.
    let afterSeq = 0;
    if (cursor !== null) {
      const match = CURSOR_PATTERN.exec(cursor);
      if (!match) return { messages: [], nextCursor: null, availability: 'unsupported' };
      const generation = Number(match[1]);
      if (generation !== session.generation) return { messages: [], nextCursor: null, availability: 'unsupported' };
      afterSeq = Number(match[2]);
      if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) {
        return { messages: [], nextCursor: null, availability: 'unsupported' };
      }
    }

    const pageSize = Math.min(100, Math.max(1, Number.isFinite(limit) ? Math.trunc(limit) : 50));
    const all = session.byRuntime.get(runtimeSessionId) ?? [];
    const found = afterSeq === 0 ? 0 : all.findIndex((item) => item.seq > afterSeq);
    const offset = found < 0 ? all.length : found;
    const slice = all.slice(offset, offset + pageSize);
    const nextOffset = offset + slice.length;
    return {
      messages: slice.map((item) => item.message),
      nextCursor: nextOffset < all.length ? `${session.generation}:${slice[slice.length - 1]?.seq ?? afterSeq}` : null,
      availability: 'available',
    };
  }

  /** Invalidates content and any cursor issued for this WorkSession. */
  purge(workSessionId: string): void {
    this.sessions.delete(workSessionId);
  }

  count(workSessionId: string): number {
    return this.sessions.get(workSessionId)?.order.length ?? 0;
  }

  bytes(workSessionId: string): number {
    return this.sessions.get(workSessionId)?.bytes ?? 0;
  }

  private store(workSessionId: string, runtimeSessionId: string, message: ConversationMessage, bytes: number): boolean {
    let session = this.sessions.get(workSessionId);
    if (!session) {
      session = { order: [], byRuntime: new Map(), bytes: 0, generation: ++ContentStore.generationSeq, nextSeq: 1 };
      this.sessions.set(workSessionId, session);
    }
    const stored: StoredMessage = { runtimeSessionId, message, bytes, seq: session.nextSeq++ };
    session.order.push(stored);
    const list = session.byRuntime.get(runtimeSessionId) ?? [];
    list.push(stored);
    session.byRuntime.set(runtimeSessionId, list);
    session.bytes += bytes;

    while (session.order.length > this.maxMessages || (session.bytes > this.maxBytes && session.order.length > 1)) {
      const oldest = session.order.shift();
      if (!oldest) break;
      session.bytes -= oldest.bytes;
      const target = session.byRuntime.get(oldest.runtimeSessionId);
      if (target) {
        const index = target.indexOf(oldest);
        if (index >= 0) target.splice(index, 1);
        if (target.length === 0) session.byRuntime.delete(oldest.runtimeSessionId);
      }
    }
    return true;
  }

  private static generationSeq = 0;
}
