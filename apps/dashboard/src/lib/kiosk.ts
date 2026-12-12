import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

/**
 * Kiosk helpers for the wall tablet: fullscreen preference, screen wake lock and the
 * shared storage flags. Every browser API is treated as optional so the module stays
 * safe on desktop browsers, plain HTTP LAN origins and in test/SSR environments.
 */

export const FULLSCREEN_STORAGE_KEY = 'aidash.fullscreen';
export const KEEP_AWAKE_STORAGE_KEY = 'aidash.keepAwake';

const storedFlagOverrides = new Map<string, boolean>();

/** Test hook: drops the in-memory fallbacks so the next read goes back to `localStorage`. */
export function resetStoredFlagOverridesForTests(): void {
  storedFlagOverrides.clear();
}

export const WAKE_LOCK_HTTP_NOTE = 'Not available on plain HTTP — on the tablet enable Developer options › Stay awake, '
  + 'or open the dashboard over USB (localhost).';

function localStore(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    // Storage can be blocked (privacy mode, embedded frames); the caller falls back to defaults.
    return null;
  }
}

/** Reads a '1'/'0' flag; anything else (missing, blocked storage) yields `fallback`. */
export function readStoredFlag(key: string, fallback: boolean): boolean {
  if (storedFlagOverrides.has(key)) return storedFlagOverrides.get(key)!;
  try {
    const raw = localStore()?.getItem(key);
    if (raw === '1') return true;
    if (raw === '0') return false;
    return fallback;
  } catch {
    return fallback;
  }
}

export function writeStoredFlag(key: string, value: boolean): void {
  try {
    const storage = localStore();
    if (!storage) {
      storedFlagOverrides.set(key, value);
      return;
    }
    storage.setItem(key, value ? '1' : '0');
    storedFlagOverrides.delete(key);
  } catch {
    storedFlagOverrides.set(key, value);
  }
}

// ---------- fullscreen ----------

/** True when the browser allows the API; the button is hidden otherwise (iOS, some WebViews). */
export function canEnterFullscreen(): boolean {
  return typeof document !== 'undefined' && document.fullscreenEnabled === true;
}

/**
 * True when the page already runs as a fullscreen installed PWA, where a fullscreen button is noise.
 * Chrome also reports `(display-mode: fullscreen)` while an element is fullscreen through the
 * Fullscreen API; that state still needs the top-bar Exit button, so it only counts as an
 * installed display while no element is fullscreen.
 */
export function isInstalledDisplay(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    // A standalone app window (desktop shortcut, installed PWA in a window) still has a title
    // bar and taskbar, so it keeps the button; only an app already running fullscreen hides it.
    return window.matchMedia('(display-mode: fullscreen)').matches && !isFullscreenActive();
  } catch {
    return false;
  }
}

export function isFullscreenActive(): boolean {
  return typeof document !== 'undefined' && Boolean(document.fullscreenElement);
}

/** Resolves true when the browser accepted the request; a refusal keeps the stored choice untouched. */
export async function requestAppFullscreen(): Promise<boolean> {
  const element = typeof document === 'undefined' ? null : document.documentElement;
  if (!element || typeof element.requestFullscreen !== 'function') return false;
  try {
    await element.requestFullscreen({ navigationUI: 'hide' });
    return true;
  } catch {
    // Chrome rejects without a user gesture or inside a permissions-restricted frame.
    return false;
  }
}

export async function exitAppFullscreen(): Promise<boolean> {
  if (typeof document === 'undefined' || typeof document.exitFullscreen !== 'function') return false;
  try {
    await document.exitFullscreen();
    return true;
  } catch {
    // Nothing is active any more; `fullscreenchange` (or the next toggle) resyncs the UI.
    return false;
  }
}

export interface FullscreenControls {
  /** False when the API is unavailable or the page already runs as an installed app. */
  supported: boolean;
  active: boolean;
  toggle: () => void;
}

/**
 * Fullscreen state for the top bar. A stored '1' re-enters on the first pointerdown after a
 * reload, because browsers only grant fullscreen from a user gesture. The gesture is one-shot and
 * is also disarmed by the toggle tap and by any fullscreen exit, so Esc stays respected.
 */
export function useFullscreen(): FullscreenControls {
  const [supported, setSupported] = useState(canEnterFullscreen);
  const [active, setActive] = useState(isFullscreenActive);

  useEffect(() => {
    setSupported(canEnterFullscreen());

    let pendingGesture = readStoredFlag(FULLSCREEN_STORAGE_KEY, false) && !isFullscreenActive();

    // The re-entry gesture is one-shot: it ends on its own trigger, on the toggle tap and on any
    // fullscreen exit. Otherwise a later ordinary tap would silently re-enter and defeat Esc.
    function disarmGesture(): void {
      pendingGesture = false;
      window.removeEventListener('pointerdown', onFirstPointer, true);
    }

    const sync = (): void => {
      const fullscreen = isFullscreenActive();
      writeStoredFlag(FULLSCREEN_STORAGE_KEY, fullscreen);
      setActive(fullscreen);
      if (!fullscreen) disarmGesture();
    };
    setActive(isFullscreenActive());
    document.addEventListener('fullscreenchange', sync);

    function onFirstPointer(event: PointerEvent): void {
      if (!pendingGesture) return;
      disarmGesture();
      if (event.target instanceof Element && event.target.closest('[data-fullscreen-toggle]')) return;
      void requestAppFullscreen().then((entered) => {
        if (entered) setActive(true);
      });
    }
    if (pendingGesture) window.addEventListener('pointerdown', onFirstPointer, true);

    return () => {
      document.removeEventListener('fullscreenchange', sync);
      window.removeEventListener('pointerdown', onFirstPointer, true);
    };
  }, []);

  const toggle = useCallback((): void => {
    if (isFullscreenActive()) {
      void exitAppFullscreen().then((exited) => {
        if (!exited) return;
        writeStoredFlag(FULLSCREEN_STORAGE_KEY, false);
        setActive(false);
      });
      return;
    }
    void requestAppFullscreen().then((entered) => {
      if (!entered) return;
      writeStoredFlag(FULLSCREEN_STORAGE_KEY, true);
      setActive(true);
    });
  }, []);

  return { supported: supported && !isInstalledDisplay(), active, toggle };
}

// ---------- screen wake lock ----------

export interface WakeLockStatus {
  /** Wake Lock API present and the page is a secure context (localhost or HTTPS). */
  available: boolean;
  /** A screen wake lock is currently held. */
  active: boolean;
}

export function isWakeLockAvailable(): boolean {
  return typeof navigator !== 'undefined'
    && 'wakeLock' in navigator
    && typeof window !== 'undefined'
    && window.isSecureContext === true;
}

/** Text shown under the "Keep screen on" toggle; unknown states never read as success. */
export function wakeLockStatusText(status: WakeLockStatus, enabled: boolean): string {
  if (!status.available) {
    // The API is missing either because the origin is plain HTTP or because the browser lacks it.
    return typeof window !== 'undefined' && window.isSecureContext
      ? 'Not available in this browser'
      : WAKE_LOCK_HTTP_NOTE;
  }
  if (!enabled) return 'Off';
  return status.active ? 'Active' : 'Waiting for the page to become visible';
}

// One lock is held by the app shell; the settings card only reads this shared status.
const wakeLockListeners = new Set<() => void>();
let wakeLockActive = false;

function setWakeLockActive(next: boolean): void {
  if (wakeLockActive === next) return;
  wakeLockActive = next;
  for (const listener of wakeLockListeners) listener();
}

export function readWakeLockActive(): boolean {
  return wakeLockActive;
}

export function subscribeWakeLockActive(listener: () => void): () => void {
  wakeLockListeners.add(listener);
  return () => {
    wakeLockListeners.delete(listener);
  };
}

export function useWakeLockActive(): boolean {
  return useSyncExternalStore(subscribeWakeLockActive, readWakeLockActive, readWakeLockActive);
}

function releaseQuietly(sentinel: WakeLockSentinel): void {
  // Best effort: release rejects when the document is already hidden or being discarded.
  sentinel.release().catch(() => undefined);
}

/**
 * Holds a screen wake lock while `enabled` and the page is visible, re-acquires it when the
 * tab becomes visible again and releases it on unmount.
 */
export function useWakeLock(enabled: boolean): WakeLockStatus {
  const [available] = useState(isWakeLockAvailable);
  const active = useWakeLockActive();

  useEffect(() => {
    if (!enabled || !isWakeLockAvailable()) {
      setWakeLockActive(false);
      return;
    }
    let cancelled = false;
    let sentinel: WakeLockSentinel | null = null;
    let requesting = false;

    const acquire = async (): Promise<void> => {
      if (cancelled || sentinel || requesting || document.visibilityState !== 'visible') return;
      requesting = true;
      try {
        const next = await navigator.wakeLock.request('screen');
        requesting = false;
        if (cancelled) {
          releaseQuietly(next);
          return;
        }
        sentinel = next;
        setWakeLockActive(true);
        next.addEventListener('release', () => {
          if (cancelled) return;
          sentinel = null;
          setWakeLockActive(false);
        });
      } catch {
        requesting = false;
        // Chrome rejects when the page is hidden, low on battery or the feature is blocked.
        if (!cancelled) setWakeLockActive(false);
      }
    };

    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') void acquire();
    };

    void acquire();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      const held = sentinel;
      sentinel = null;
      if (held) releaseQuietly(held);
      setWakeLockActive(false);
    };
  }, [enabled]);

  return { available, active };
}

// ---------- keep-awake preference ----------

/** Installed app window (standalone or fullscreen), as opposed to a normal browser tab. */
export function isInstalledApp(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia('(display-mode: standalone)').matches
      || window.matchMedia('(display-mode: fullscreen)').matches;
  } catch {
    return false;
  }
}

/**
 * Launch-time display mode, snapshotted once per session. The top-bar FullscreenButton flips
 * `(display-mode: fullscreen)` on a normal tab, so re-evaluating it on every read would silently
 * change the default without writing storage or notifying subscribers. Only the mode the app
 * launched in seeds the default; an explicit toggle always wins through storage.
 */
let launchedInstalledApp: boolean | null = null;

function launchKeepAwakeDefault(): boolean {
  if (launchedInstalledApp === null) launchedInstalledApp = isInstalledApp();
  return launchedInstalledApp;
}

/** Test hook: forgets the launch-time snapshot so the next read re-samples the current mode. */
export function resetKeepAwakeLaunchModeForTests(): void {
  launchedInstalledApp = null;
}

/** Keeping the tablet awake only makes sense by default in the installed app window. */
export function defaultKeepAwake(): boolean {
  return launchKeepAwakeDefault();
}

const keepAwakeListeners = new Set<() => void>();

export function readKeepAwakePreference(): boolean {
  return readStoredFlag(KEEP_AWAKE_STORAGE_KEY, defaultKeepAwake());
}

export function writeKeepAwakePreference(enabled: boolean): void {
  writeStoredFlag(KEEP_AWAKE_STORAGE_KEY, enabled);
  for (const listener of keepAwakeListeners) listener();
}

export function subscribeKeepAwakePreference(listener: () => void): () => void {
  keepAwakeListeners.add(listener);
  return () => {
    keepAwakeListeners.delete(listener);
  };
}

/** Shared keep-awake state, so the shell and the settings card stay in sync. */
export function useKeepAwakePreference(): { enabled: boolean; setEnabled: (next: boolean) => void } {
  const enabled = useSyncExternalStore(subscribeKeepAwakePreference, readKeepAwakePreference, readKeepAwakePreference);
  return { enabled, setEnabled: writeKeepAwakePreference };
}

// ---------- idle dim ----------

/** Idle time without new events before the burn-in overlay fades in. */
export const DIM_AFTER_MS = 5 * 60 * 1000;

export const DIM_IDLE_STORAGE_KEY = 'aidash.dimWhenIdle';

const dimIdleListeners = new Set<() => void>();

export function readDimIdlePreference(): boolean {
  return readStoredFlag(DIM_IDLE_STORAGE_KEY, false);
}

export function writeDimIdlePreference(enabled: boolean): void {
  writeStoredFlag(DIM_IDLE_STORAGE_KEY, enabled);
  for (const listener of dimIdleListeners) listener();
}

export function subscribeDimIdlePreference(listener: () => void): () => void {
  dimIdleListeners.add(listener);
  return () => {
    dimIdleListeners.delete(listener);
  };
}

/** Opt-in burn-in reduction; off unless the owner turns it on for the wall tablet. */
export function useDimIdlePreference(): { enabled: boolean; setEnabled: (next: boolean) => void } {
  const enabled = useSyncExternalStore(subscribeDimIdlePreference, readDimIdlePreference, readDimIdlePreference);
  return { enabled, setEnabled: writeDimIdlePreference };
}

/**
 * Dims the dashboard after `idleMs` without a new `activityKey` (a new event). The timeout only
 * runs while the page is visible; any tap or key press wakes it and restarts the idle window.
 * While `suppressed` is set (an active alert) the sheet stays bright and the idle window restarts,
 * so the overlay never hides alert content.
 */
export function useIdleDim(
  enabled: boolean,
  activityKey: number,
  idleMs = DIM_AFTER_MS,
  suppressed = false,
): boolean {
  const [dimmed, setDimmed] = useState(false);
  const [reset, setReset] = useState(0);

  useEffect(() => {
    function onVisibilityChange(): void {
      // The cleanup clears the timeout while hidden; becoming visible starts a fresh window.
      setReset((tick) => tick + 1);
    }
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);

  useEffect(() => {
    setDimmed(false);
    if (!enabled || suppressed || document.visibilityState === 'hidden') return;
    const timer = setTimeout(() => setDimmed(true), idleMs);
    return () => clearTimeout(timer);
  }, [enabled, suppressed, activityKey, idleMs, reset]);

  useEffect(() => {
    if (!dimmed) return;
    const wake = (): void => {
      setDimmed(false);
      setReset((tick) => tick + 1);
    };
    window.addEventListener('pointerdown', wake, true);
    window.addEventListener('keydown', wake, true);
    return () => {
      window.removeEventListener('pointerdown', wake, true);
      window.removeEventListener('keydown', wake, true);
    };
  }, [dimmed]);

  return dimmed;
}
