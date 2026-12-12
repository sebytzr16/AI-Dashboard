import { useEffect, useRef, useState } from 'react';
import { navigate } from '../../app/router';
import {
  GLANCE_PATH, readIdleGlanceSettings, shouldShowGlance, subscribeIdleGlanceSettings,
} from './glance';
import type { IdleGlanceSettings } from './glance';

/** Idle is checked on a low-rate tick; the count only changes when a minute passes anyway. */
export const IDLE_CHECK_INTERVAL_MS = 5_000;

const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'touchstart', 'wheel', 'scroll'] as const;

/** Device-local setting shared by the settings card and the app shell. */
export function useIdleGlanceSettings(): IdleGlanceSettings {
  const [settings, setSettings] = useState(readIdleGlanceSettings);
  useEffect(() => subscribeIdleGlanceSettings(() => setSettings(readIdleGlanceSettings())), []);
  return settings;
}

/**
 * Opens the glance screen once the owner has been idle for the configured number
 * of minutes. It is a display-only navigation: no request is made and nothing is
 * sent to the monitored tools. Activity resets the timer, and the hook does nothing
 * until the owner enables it in Settings.
 */
export function useAutoGlance(path: string): void {
  const settings = useIdleGlanceSettings();
  const lastActivity = useRef(Date.now());

  useEffect(() => {
    lastActivity.current = Date.now();
  }, [path, settings.enabled, settings.minutes]);

  useEffect(() => {
    if (!settings.enabled) return;
    const markActive = (): void => {
      lastActivity.current = Date.now();
    };
    const timer = window.setInterval(() => {
      const idleMs = Date.now() - lastActivity.current;
      if (!shouldShowGlance(path, idleMs, settings)) return;
      // Keep the idle clock moving so a failed navigation cannot retry every tick.
      lastActivity.current = Date.now();
      navigate(GLANCE_PATH);
    }, IDLE_CHECK_INTERVAL_MS);
    for (const event of ACTIVITY_EVENTS) {
      window.addEventListener(event, markActive, { passive: true });
    }
    return () => {
      window.clearInterval(timer);
      for (const event of ACTIVITY_EVENTS) {
        window.removeEventListener(event, markActive);
      }
    };
  }, [path, settings]);
}
