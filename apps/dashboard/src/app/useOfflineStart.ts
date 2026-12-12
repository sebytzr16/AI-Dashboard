import { useEffect, useState } from 'react';
import type { ConnectionState } from '../store';

/**
 * How long the stream may stay down before the offline start page replaces the
 * screen. A healthy cold start and a short reconnect stay on the shell with a banner.
 */
export const OFFLINE_START_DELAY_MS = 4000;

/** Every connection state that means the dashboard is not receiving host data. */
export function isOfflineConnection(connection: ConnectionState): boolean {
  return connection === 'connecting' || connection === 'reconnecting' || connection === 'disconnected';
}

/**
 * True once the connection has been continuously down for OFFLINE_START_DELAY_MS,
 * regardless of whether a snapshot from an earlier connection is still in memory.
 */
export function useOfflineStart(connection: ConnectionState): boolean {
  const [visible, setVisible] = useState(false);
  // One boolean, not the state string: a failed attempt that moves connecting ->
  // reconnecting is still the same outage and must not restart the grace period.
  const offline = isOfflineConnection(connection);

  useEffect(() => {
    if (!offline) {
      setVisible(false);
      return;
    }
    const timer = window.setTimeout(() => setVisible(true), OFFLINE_START_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [offline]);

  return offline && visible;
}
