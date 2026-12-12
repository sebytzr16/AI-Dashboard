import { redact } from './redact';

/**
 * Bounded, in-memory record of unhandled promise rejections for the Doctor screen.
 *
 * Rejections are observations, not content: only an error message or a plain string is kept.
 * Arbitrary payloads are never serialised, so a rejected object cannot leak tokens or a store
 * dump into the diagnostics view.
 */

export interface UnhandledRejectionEntry {
  /** ISO timestamp captured when the rejection reached the window handler. */
  at: string;
  /** Short, bounded message; never a stack or a raw payload. */
  message: string;
}

export const MAX_UNHANDLED_REJECTIONS = 50;
export const MAX_UNHANDLED_REJECTION_MESSAGE = 300;

const GENERIC_MESSAGE = 'Unhandled rejection';

let entries: UnhandledRejectionEntry[] = [];

function messageFor(reason: unknown): string {
  let text = GENERIC_MESSAGE;
  if (reason instanceof Error) {
    text = reason.message || reason.name || GENERIC_MESSAGE;
  } else if (typeof reason === 'string') {
    text = reason;
  }
  const redacted = redact(text).trim();
  // Redact again after truncation so a credential cut at the boundary cannot slip through.
  return redact(redacted.slice(0, MAX_UNHANDLED_REJECTION_MESSAGE)).trim() || GENERIC_MESSAGE;
}

/** Record one rejection, evicting the oldest entry when the buffer is full. */
export function recordUnhandledRejection(reason: unknown, at = new Date()): void {
  entries.push({ at: at.toISOString(), message: messageFor(reason) });
  if (entries.length > MAX_UNHANDLED_REJECTIONS) {
    entries = entries.slice(-MAX_UNHANDLED_REJECTIONS);
  }
}

/** Snapshot of the bounded list for the Doctor screen, oldest first. */
export function getUnhandledRejections(): readonly UnhandledRejectionEntry[] {
  return entries.slice();
}

/** Listen for browser-level unhandled rejections; call the returned function to stop. */
export function installUnhandledRejectionHandler(): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const handler = (event: PromiseRejectionEvent): void => {
    recordUnhandledRejection(event.reason);
  };
  window.addEventListener('unhandledrejection', handler);
  return () => window.removeEventListener('unhandledrejection', handler);
}

/** Test hook: clears the buffer so each case starts empty. */
export function clearUnhandledRejectionsForTests(): void {
  entries = [];
}
