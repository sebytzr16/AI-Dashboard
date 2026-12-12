import { STREAM_PATH } from '@aidash/contracts';
import type { ClientMessage, ServerMessage } from '@aidash/contracts';
import { readDeviceToken } from './api';
import { useDashboard } from '../store';
import { shouldStartStream } from '../app/router';

const BASE_RECONNECT_MS = 500;
const MAX_RECONNECT_MS = 30_000;
const WATCHDOG_MS = 60_000;
const PROTOCOL = 'aidash.v1';
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

let reconnectNow: (() => void) | null = null;

/** Ask the live stream to reconnect immediately (used by the disconnected-state retry button). */
export function requestReconnect(): void {
  reconnectNow?.();
}

/** The host admits tokenless loopback clients only; LAN clients must have paired. */
export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTNAMES.has(hostname.toLowerCase());
}

/**
 * An unpaired LAN tablet cannot be admitted, so opening the stream would only spin
 * the reconnect loop. /pair never streams; loopback may run tokenless.
 */
export function shouldOpenLiveStream(path: string, hostname: string, token: string | null): boolean {
  if (!shouldStartStream(path)) return false;
  return token !== null || isLoopbackHostname(hostname);
}

/** Boot-time gate: reads the stored token and the page origin once. */
export function shouldOpenStreamForCurrentPage(path: string): boolean {
  const token = readDeviceToken();
  return shouldOpenLiveStream(path, window.location.hostname, token);
}

function socketProtocols(token: string | null): string[] {
  return token ? [PROTOCOL, `token.${token}`] : [PROTOCOL];
}

/** One connection per app instance. Resumes from the last cursor applied to memory. */
export function startStream(): () => void {
  let socket: WebSocket | null = null;
  let retry: number | undefined;
  let watchdog: number | undefined;
  let attempts = 0;
  let stopped = false;
  let paused = false;
  const token = readDeviceToken();

  function clearRetry(): void {
    if (retry !== undefined) window.clearTimeout(retry);
    retry = undefined;
  }

  function touchWatchdog(client: WebSocket): void {
    if (watchdog !== undefined) window.clearTimeout(watchdog);
    watchdog = window.setTimeout(() => client.close(), WATCHDOG_MS);
  }

  function scheduleReconnect(): void {
    clearRetry();
    const delay = Math.min(MAX_RECONNECT_MS, BASE_RECONNECT_MS * 2 ** Math.min(attempts++, 6));
    retry = window.setTimeout(connect, delay * (0.5 + Math.random() * 0.5));
  }

  function send(client: WebSocket, message: ClientMessage): void {
    if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(message));
  }

  function acknowledge(client: WebSocket): void {
    const { cursor } = useDashboard.getState();
    if (cursor.lastHostSequence === null) return;
    send(client, { type: 'ack', workSessionId: cursor.workSessionId, hostSequence: cursor.lastHostSequence });
  }

  function handleMessage(client: WebSocket, message: ServerMessage): void {
    const state = useDashboard.getState();
    switch (message.type) {
      case 'hello':
        state.setConnection('connected');
        attempts = 0;
        return;
      case 'snapshot':
        state.applySnapshot(message.snapshot);
        state.setConnection('connected');
        attempts = 0;
        return;
      case 'event.batch':
        if (!state.applyEventBatch(message.events, {
          workSessionId: message.workSessionId,
          lastHostSequence: message.throughHostSequence,
        }, message.state)) {
          // An empty reconnect cursor asks the host for a fresh snapshot.
          state.reset(true);
          client.close(1000);
          return;
        }
        acknowledge(client);
        return;
      case 'metric.batch':
        state.applyMetrics(message.samples, message.workSessionId);
        return;
      case 'gap':
        // Drop stale state, then wait for the fresh snapshot that follows. The flag
        // survives the snapshot so the banner explains the missing window.
        state.reset();
        state.setGap(true);
        return;
      case 'session.closed':
      case 'reset':
        state.reset();
        return;
      case 'alert':
        state.applyAlert(message.alert);
        return;
      case 'heartbeat':
        return;
      case 'adapter.health':
        return;
      case 'error':
        client.close(1000);
        return;
      default:
        return;
    }
  }

  function connect(): void {
    if (stopped || paused || socket) return;
    clearRetry();
    const address = new URL(STREAM_PATH, window.location.href);
    address.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const create = (protocols: string[]): WebSocket | null => {
      try {
        return new WebSocket(address, protocols);
      } catch {
        return null;
      }
    };
    // A malformed stored token can make the protocol list invalid; retry without it.
    const client = create(socketProtocols(token)) ?? create([PROTOCOL]);
    if (!client) {
      scheduleReconnect();
      return;
    }
    socket = client;
    useDashboard.getState().setConnection(attempts === 0 ? 'connecting' : 'reconnecting');

    client.addEventListener('open', () => {
      touchWatchdog(client);
      send(client, { type: 'hello', ...useDashboard.getState().cursor });
    });

    client.addEventListener('message', (event: MessageEvent) => {
      touchWatchdog(client);
      if (typeof event.data !== 'string') return;
      let message: ServerMessage;
      try {
        message = JSON.parse(event.data) as ServerMessage;
      } catch {
        client.close(1000);
        return;
      }
      try {
        handleMessage(client, message);
      } catch {
        client.close(1000);
      }
    });

    client.addEventListener('error', () => client.close());

    client.addEventListener('close', () => {
      if (watchdog !== undefined) window.clearTimeout(watchdog);
      watchdog = undefined;
      if (socket === client) socket = null;
      if (stopped || paused) return;
      useDashboard.getState().setConnection('reconnecting');
      scheduleReconnect();
    });
  }

  function onVisibilityChange(): void {
    if (document.hidden) {
      paused = true;
      clearRetry();
      socket?.close(1000);
      return;
    }
    if (!paused) return;
    paused = false;
    attempts = 0;
    connect();
  }

  reconnectNow = () => {
    if (stopped || paused) return;
    clearRetry();
    attempts = 0;
    if (socket) socket.close(1000);
    else connect();
  };

  document.addEventListener('visibilitychange', onVisibilityChange);
  connect();

  return () => {
    stopped = true;
    reconnectNow = null;
    document.removeEventListener('visibilitychange', onVisibilityChange);
    clearRetry();
    if (watchdog !== undefined) window.clearTimeout(watchdog);
    watchdog = undefined;
    socket?.close(1000);
    socket = null;
    useDashboard.getState().setConnection('disconnected');
  };
}
