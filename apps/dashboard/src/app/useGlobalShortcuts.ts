import { useCallback, useEffect, useRef, useState } from 'react';
import { navigate } from './router';
import {
  closeOpenDrawer, focusSearchInput, GO_SHORTCUTS, isTypingTarget, SCREEN_SHORTCUTS,
} from './shortcuts';

/** How long a `g` prefix waits for its second key. */
const GO_PREFIX_WINDOW_MS = 1_500;

export interface GlobalShortcutsOptions {
  enabled?: boolean;
}

export interface GlobalShortcuts {
  helpOpen: boolean;
  closeHelp: () => void;
}

/**
 * Laptop keyboard shortcuts for the dashboard. Touch devices are unaffected because
 * nothing is added to the UI and only hardware keydown events are handled.
 */
export function useGlobalShortcuts({ enabled = true }: GlobalShortcutsOptions = {}): GlobalShortcuts {
  const [helpOpen, setHelpOpen] = useState(false);
  const helpOpenRef = useRef(helpOpen);
  helpOpenRef.current = helpOpen;

  const closeHelp = useCallback(() => setHelpOpen(false), []);

  useEffect(() => {
    if (!enabled) return;
    let pendingGo = false;
    let pendingGoAt = 0;

    function onKeyDown(event: KeyboardEvent): void {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;

      // Another modal (a confirm dialog or a future drawer) owns the keyboard while open.
      // The help dialog is excluded because it is this hook's own overlay.
      if (document.querySelector('dialog[open]:not(.shortcut-help)')) return;

      if (event.key === 'Escape') {
        // Help is this hook's own overlay; any other overlay is a drawer that owns a close control.
        if (helpOpenRef.current) {
          setHelpOpen(false);
          event.preventDefault();
        } else if (closeOpenDrawer(document)) {
          event.preventDefault();
        }
        return;
      }

      if (helpOpenRef.current || isTypingTarget(event.target)) return;

      const key = event.key;
      const lower = key.toLowerCase();
      const now = Date.now();

      if (pendingGo && now - pendingGoAt <= GO_PREFIX_WINDOW_MS) {
        pendingGo = false;
        const destination = GO_SHORTCUTS.find((shortcut) => shortcut.key === lower);
        if (destination) {
          event.preventDefault();
          navigate(destination.path);
          return;
        }
      }
      pendingGo = false;

      if (key === 'g') {
        pendingGo = true;
        pendingGoAt = now;
        return;
      }

      if (key === '?') {
        event.preventDefault();
        setHelpOpen(true);
        return;
      }

      if (key === '/') {
        if (focusSearchInput(document)) event.preventDefault();
        return;
      }

      const screen = SCREEN_SHORTCUTS.find((shortcut) => shortcut.key === key);
      if (screen) {
        event.preventDefault();
        navigate(screen.path);
      }
    }

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [enabled]);

  return { helpOpen, closeHelp };
}
