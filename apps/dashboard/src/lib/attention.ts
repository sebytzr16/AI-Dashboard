import { useSyncExternalStore } from 'react';
import type {
  AgentInstance, AgentStatus, AttentionKind, AttentionRequest, Id,
} from '@aidash/contracts';
import { readStoredFlag, writeStoredFlag } from './kiosk';

/**
 * Local attention alerts for the wall tablet. The dashboard is a one-way observer:
 * this module only reads agent status from the existing snapshot and plays local
 * effects (tone, vibration, visual flash). It never contacts the host, an agent or a
 * provider, and it never answers the observed request.
 *
 * An "awaiting input" observation is the agent's `awaiting_tool` status: the closest
 * status this host exposes while an agent is waiting for a tool result, which is also
 * where a permission or confirmation prompt surfaces. `unknown`/`stale` stay unknown.
 */

export const ATTENTION_RATE_LIMIT_MS = 2 * 60 * 1000;
export const FLASH_DURATION_MS = 4 * 1000;
const MAX_PENDING_FLASHES = 8;

export const ATTENTION_SOUND_KEY = 'aidash.notify.sound';
export const ATTENTION_VIBRATION_KEY = 'aidash.notify.vibration';
export const ATTENTION_HIDDEN_KEY = 'aidash.notify.alertWhenHidden';

export type AttentionStatus = 'failed' | 'awaiting_tool';

export interface AttentionEntry {
  agentId: string;
  status: AttentionStatus;
}

export interface AttentionEffects {
  flash(entry: AttentionEntry): void;
  sound(): void;
  vibrate(): void;
}

export interface AttentionPreferences {
  sound: boolean;
  vibration: boolean;
  whenHidden: boolean;
}

export type AttentionPreferenceKey = keyof AttentionPreferences;

const PREFERENCE_KEYS: Readonly<Record<AttentionPreferenceKey, string>> = {
  sound: ATTENTION_SOUND_KEY,
  vibration: ATTENTION_VIBRATION_KEY,
  whenHidden: ATTENTION_HIDDEN_KEY,
};

const ATTENTION_STATUSES: ReadonlySet<AgentStatus> = new Set<AgentStatus>(['failed', 'awaiting_tool']);

export function attentionStatus(status: AgentStatus): AttentionStatus | null {
  if (status === 'failed') return 'failed';
  if (status === 'awaiting_tool') return 'awaiting_tool';
  return null;
}

function effectiveStatus(agent: Pick<AgentInstance, 'status' | 'effectiveStatus'>): AgentStatus {
  return agent.effectiveStatus ?? agent.status;
}

// ---------- device-local preferences ----------

let cachedPreferences: AttentionPreferences | null = null;
const preferenceListeners = new Set<() => void>();

export function readAttentionPreferences(): AttentionPreferences {
  if (cachedPreferences === null) {
    cachedPreferences = {
      sound: readStoredFlag(ATTENTION_SOUND_KEY, false),
      vibration: readStoredFlag(ATTENTION_VIBRATION_KEY, false),
      whenHidden: readStoredFlag(ATTENTION_HIDDEN_KEY, false),
    };
  }
  return cachedPreferences;
}

export function writeAttentionPreference(key: AttentionPreferenceKey, value: boolean): void {
  writeStoredFlag(PREFERENCE_KEYS[key], value);
  cachedPreferences = { ...readAttentionPreferences(), [key]: value };
  for (const listener of preferenceListeners) listener();
}

export function subscribeAttentionPreferences(listener: () => void): () => void {
  preferenceListeners.add(listener);
  return () => {
    preferenceListeners.delete(listener);
  };
}

/** Test hook: drops the cache so the next read goes back to device storage. */
export function resetAttentionPreferencesForTests(): void {
  cachedPreferences = null;
}

/** Device-local opt-ins (all off by default); never persisted on the host. */
export function useAttentionPreferences(): AttentionPreferences {
  return useSyncExternalStore(subscribeAttentionPreferences, readAttentionPreferences, readAttentionPreferences);
}

// ---------- local effects (no network, no provider) ----------

// One shared context is reused: creating a fresh AudioContext per alert leaks against the
// browser's small per-page cap (so later alerts go silent) and one left suspended never
// advances currentTime nor fires onended, keeping it open forever.
let sharedAudioContext: AudioContext | null = null;
const AUDIO_FALLBACK_MS = 1500;

function audioContextCtor(): typeof AudioContext | null {
  if (typeof window === 'undefined') return null;
  return window.AudioContext
    ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    ?? null;
}

function releaseAudioContext(context: AudioContext): void {
  if (sharedAudioContext === context) sharedAudioContext = null;
  void context.close().catch(() => undefined);
}

/** Test hook: drops the shared context so the next tone starts from a clean instance. */
export function resetAttentionAudioForTests(): void {
  sharedAudioContext = null;
}

/** Short local tone; silent when the browser blocks audio or lacks Web Audio. */
export function playAttentionTone(): void {
  const Ctor = audioContextCtor();
  if (!Ctor) return;
  try {
    if (sharedAudioContext === null || sharedAudioContext.state === 'closed') {
      sharedAudioContext = new Ctor();
    }
    const context = sharedAudioContext;
    // A context created before any user gesture starts suspended; resume so scheduling works.
    if (context.state === 'suspended') void context.resume().catch(() => undefined);

    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = 'sine';
    oscillator.frequency.value = 880;
    gain.gain.setValueAtTime(0.0001, context.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.12, context.currentTime + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, context.currentTime + 0.18);
    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.start();
    oscillator.stop(context.currentTime + 0.2);

    let ended = false;
    oscillator.onended = () => {
      ended = true;
      oscillator.disconnect();
      gain.disconnect();
    };
    // If the context never advances (suspended without a gesture), onended never fires and the
    // context would leak. Replace it on a timer so the next alert starts fresh instead of silent.
    window.setTimeout(() => {
      if (ended) return;
      oscillator.onended = null;
      // Release the nodes on the abandoned context too, or the audio graph keeps growing.
      oscillator.disconnect();
      gain.disconnect();
      releaseAudioContext(context);
    }, AUDIO_FALLBACK_MS);
  } catch {
    // Audio is blocked without a user gesture on some browsers; the flash still shows.
  }
}

/** Device vibration where the browser supports it (Android Chrome); a no-op elsewhere. */
export function vibrateAttention(): void {
  if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return;
  try {
    navigator.vibrate([180, 120, 180]);
  } catch {
    // Vibration can be rejected by the OS; alerts stay visual.
  }
}

export function isPageHidden(): boolean {
  return typeof document !== 'undefined'
    && (document.visibilityState === 'hidden' || document.hidden === true);
}

// ---------- transition watcher ----------

export interface AttentionControllerOptions {
  effects: AttentionEffects;
  preferences?: () => AttentionPreferences;
  isHidden?: () => boolean;
  now?: () => number;
  rateLimitMs?: number;
}

/**
 * Watches successive agent status lists. Only a transition into `failed` or
 * `awaiting_tool` alerts; the first observation of an agent (including one that is
 * already failed when the dashboard connects) seeds the state silently. At most one
 * alert per agent per rate-limit window.
 */
export class AttentionController {
  private readonly effects: AttentionEffects;
  private readonly preferences: () => AttentionPreferences;
  private readonly isHidden: () => boolean;
  private readonly now: () => number;
  private readonly rateLimitMs: number;
  private readonly statuses = new Map<string, AgentStatus>();
  private readonly lastAlerted = new Map<string, number>();
  private readonly pendingFlash: AttentionEntry[] = [];

  constructor(options: AttentionControllerOptions) {
    this.effects = options.effects;
    this.preferences = options.preferences ?? readAttentionPreferences;
    this.isHidden = options.isHidden ?? isPageHidden;
    this.now = options.now ?? (() => Date.now());
    this.rateLimitMs = options.rateLimitMs ?? ATTENTION_RATE_LIMIT_MS;
  }

  /** Applies one agent list and returns the alerts that fired. */
  observe(agents: readonly Pick<AgentInstance, 'id' | 'status' | 'effectiveStatus'>[]): readonly AttentionEntry[] {
    const seen = new Set<string>();
    const fired: AttentionEntry[] = [];
    const now = this.now();

    for (const agent of agents) {
      seen.add(agent.id);
      const status = effectiveStatus(agent);
      const previous = this.statuses.get(agent.id);
      this.statuses.set(agent.id, status);
      // First sighting is a baseline, not a transition.
      if (previous === undefined || previous === status) continue;

      const attention = attentionStatus(status);
      if (!attention) continue;

      const preferences = this.preferences();
      const hidden = this.isHidden();
      if (hidden && !preferences.whenHidden) continue;

      const last = this.lastAlerted.get(agent.id);
      if (last !== undefined && now - last < this.rateLimitMs) continue;
      this.lastAlerted.set(agent.id, now);

      const entry: AttentionEntry = { agentId: agent.id, status: attention };
      if (!hidden) {
        this.effects.flash(entry);
      } else if (this.pendingFlash.length < MAX_PENDING_FLASHES) {
        // Opted in while hidden: keep the visual cue until the page is visible again.
        this.pendingFlash.push(entry);
      }
      if (preferences.sound) this.effects.sound();
      if (preferences.vibration) this.effects.vibrate();
      fired.push(entry);
    }

    for (const id of this.statuses.keys()) {
      if (!seen.has(id)) this.statuses.delete(id);
    }
    // Keep the per-agent window across absences (leaving the snapshot must not re-arm an
    // alert) and prune only entries older than the window so the map stays bounded.
    for (const [id, at] of this.lastAlerted) {
      if (now - at >= this.rateLimitMs) this.lastAlerted.delete(id);
    }
    return fired;
  }

  /** Paints flashes queued while the page was hidden, once it is visible again. */
  flushPending(): void {
    if (this.isHidden() || this.pendingFlash.length === 0) return;
    const pending = this.pendingFlash.splice(0);
    for (const entry of pending) this.effects.flash(entry);
  }

  /** Clears transition state and rate limits (new WorkSession or session end). */
  reset(): void {
    this.statuses.clear();
    this.lastAlerted.clear();
    this.pendingFlash.length = 0;
  }
}

/** At most three OS notifications per update; the badge always shows the full count. */
export const MAX_ATTENTION_NOTIFICATIONS = 3;

export const ATTENTION_KIND_LABEL: Readonly<Record<AttentionKind, string>> = {
  approval: 'Approval needed',
  question: 'Question waiting',
  error: 'Tool errors',
  stalled: 'No progress',
};

/** Requests the dashboard has not notified about yet, bounded per update. */
export function unseenAttention(
  seen: ReadonlySet<Id>,
  requests: readonly AttentionRequest[],
): AttentionRequest[] {
  return requests.filter((request) => !seen.has(request.id)).slice(0, MAX_ATTENTION_NOTIFICATIONS);
}

/** Notification text carries host evidence metadata only, never message content. */
export function attentionNotificationBody(request: AttentionRequest): string {
  return `${ATTENTION_KIND_LABEL[request.kind]}: ${request.evidence}`;
}

export type AttentionPermission = NotificationPermission | 'unsupported';

/** This browser's notification permission, without prompting. */
export function attentionPermissionState(): AttentionPermission {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
}

export function attentionPermissionLabel(permission: AttentionPermission): string {
  switch (permission) {
    case 'granted': return 'Allowed in this browser.';
    case 'denied': return 'Blocked in this browser. Allow notifications in the browser site settings.';
    case 'default': return 'Not allowed yet. The attention badge always works without notifications.';
    case 'unsupported': return 'This browser does not support notifications. The attention badge always works.';
  }
}

/**
 * Ask for OS notification permission from a user gesture. The dashboard never
 * prompts on its own and falls back to the in-app badge when permission is denied.
 * Resolves with the browser's state; a thrown or absent implementation never
 * propagates, so the caller can always save its setting.
 */
export async function requestAttentionPermission(): Promise<AttentionPermission> {
  if (typeof Notification === 'undefined') return 'unsupported';
  if (Notification.permission !== 'default') return Notification.permission;
  try {
    const result = await Notification.requestPermission();
    return result ?? attentionPermissionState();
  } catch {
    return attentionPermissionState();
  }
}

export function deliverAttentionNotifications(requests: readonly AttentionRequest[]): void {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  for (const request of requests) {
    try {
      new Notification('AI Dashboard: attention needed', {
        body: attentionNotificationBody(request),
        tag: request.id,
      });
    } catch {
      // Some browsers refuse page notifications; the always-visible badge remains.
      return;
    }
  }
}
