import { STREAM_PATH } from '@aidash/contracts';
import type { ClientMessage, ServerMessage } from '@aidash/contracts';
import { readDeviceToken, setUnauthorizedListener } from './api';
import type { TabletRecovery } from './tabletLink';
import { useDashboard } from '../store';
import { noteHelloReceived, noteHelloSent, recordEventBatch, resetLatency } from '../store/latency';
import {
  PAIR_ONBOARDING_PATH, requirePairing, shouldStartStream, unauthorizedPairPath,
} from '../app/router';

const BASE_RECONNECT_MS = 500;
const MAX_RECONNECT_MS = 30_000;
const WATCHDOG_MS = 60_000;
const PROTOCOL = 'aidash.v1';
const AUTH_PROBE_PATH = '/api/v1/projects';
const AUTH_PROBE_TIMEOUT_MS = 5_000;
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);
/** The host accepts `[A-Za-z0-9_-]` bearer tokens and WS protocol suffixes. */
const DEVICE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{1,512}$/;
/** Close conditions that can mean the host refused this credential. */
const AUTH_CLOSE_CODES = new Set([1006, 1008, 4401]);

let reconnectNow: (() => void) | null = null;
/** One live stream per tab, even if boot or HMR calls startStream twice. */
let activeStreamStop: (() => void) | null = null;

/** Ask the live stream to reconnect immediately (used by the disconnected-state retry button). */
export function requestReconnect(): void {
  reconnectNow?.();
}

/** The host admits tokenless loopback clients only; LAN clients must have paired. */
export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTNAMES.has(hostname.toLowerCase());
}

/**
 * A stored token the host can never accept (control characters, bad characters)
 * would make both the WS protocol and the probe fail, so it counts as unpaired.
 */
export function isUsableDeviceToken(token: string | null): token is string {
  return token !== null && DEVICE_TOKEN_PATTERN.test(token);
}

/** The credential a stream attempt would actually send for the stored token. */
function currentCredential(): string | null {
  const stored = readDeviceToken();
  return isUsableDeviceToken(stored) ? stored : null;
}

/**
 * An unpaired LAN tablet cannot be admitted, so opening the stream would only spin
 * the reconnect loop. /pair never streams; loopback may run tokenless.
 */
export function shouldOpenLiveStream(path: string, hostname: string, token: string | null): boolean {
  if (!shouldStartStream(path)) return false;
  return isUsableDeviceToken(token) || isLoopbackHostname(hostname);
}

/** Boot-time gate: reads the stored token and the page origin once. */
export function shouldOpenStreamForCurrentPage(path: string): boolean {
  const token = readDeviceToken();
  return shouldOpenLiveStream(path, window.location.hostname, token);
}

/**
 * A page opened on the LAN without a stored device token belongs on the pairing
 * onboarding screen, not on a stream that the host would reject.
 */
export function bootPairingPath(path: string, hostname: string, token: string | null): string | null {
  if (!shouldStartStream(path) || isUsableDeviceToken(token) || isLoopbackHostname(hostname)) return null;
  return PAIR_ONBOARDING_PATH;
}

/** Exponential reconnect delay with jitter; never longer than 30 seconds. */
export function reconnectDelay(attempt: number, random: () => number = Math.random): number {
  const ceiling = Math.min(MAX_RECONNECT_MS, BASE_RECONNECT_MS * 2 ** Math.min(attempt, 6));
  return Math.round(ceiling * (0.5 + random() * 0.5));
}

function socketProtocols(token: string | null): string[] {
  return token ? [PROTOCOL, `token.${token}`] : [PROTOCOL];
}

/** The host rejects an unauthorized upgrade before the socket opens. */
function isUnauthorizedClose(event: CloseEvent): boolean {
  return event.code === 4401 || (event.code === 1008 && /authoriz/i.test(event.reason));
}

/**
 * A rejected WS upgrade reaches the browser as an abnormal close without a status.
 * A same-origin request with the same credentials as the failed attempt tells a
 * revoked token (or an unpaired LAN client) apart from an outage. The caller owns
 * the controller so a superseded probe can be aborted.
 */
async function tokenWasRejected(token: string | null, controller: AbortController): Promise<boolean> {
  const timeout = window.setTimeout(() => controller.abort(), AUTH_PROBE_TIMEOUT_MS);
  try {
    const response = await fetch(AUTH_PROBE_PATH, {
      method: 'GET',
      cache: 'no-store',
      credentials: 'same-origin',
      headers: token
        ? { Accept: 'application/json', Authorization: `Bearer ${token}` }
        : { Accept: 'application/json' },
      signal: controller.signal,
    });
    return response.status === 401;
  } catch {
    return false;
  } finally {
    window.clearTimeout(timeout);
  }
}

/** One connection per app instance. Resumes from the last cursor applied to memory. */
export function startStream(recoverTablet?: TabletRecovery): () => void {
  if (activeStreamStop) return activeStreamStop;

  let socket: WebSocket | null = null;
  let retry: number | undefined;
  let watchdog: number | undefined;
  let attempts = 0;
  let stopped = false;
  let paused = false;
  let terminal = false;
  let everConnected = false;
  /** Bumped per connection attempt so a stale auth probe cannot act on a newer socket. */
  let attemptSeq = 0;
  /** A wake event arrived while the current socket was still closing. */
  let pendingImmediate = false;
  /** The auth probe in flight, so a superseded attempt can abort it. */
  let probeController: AbortController | null = null;

  function clearRetry(): void {
    if (retry !== undefined) window.clearTimeout(retry);
    retry = undefined;
  }

  function cancelProbe(): void {
    probeController?.abort();
    probeController = null;
  }

  function touchWatchdog(client: WebSocket): void {
    if (watchdog !== undefined) window.clearTimeout(watchdog);
    watchdog = window.setTimeout(() => client.close(), WATCHDOG_MS);
  }

  /** `deadline` lets a disconnect keep its retry target across a slow auth probe. */
  function scheduleReconnect(deadline?: number): void {
    clearRetry();
    const target = deadline ?? Date.now() + reconnectDelay(attempts++);
    retry = window.setTimeout(connect, Math.max(0, target - Date.now()));
  }

  function send(client: WebSocket, message: ClientMessage): void {
    if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(message));
  }

  function acknowledge(client: WebSocket): void {
    const { cursor } = useDashboard.getState();
    if (cursor.lastHostSequence === null) return;
    send(client, { type: 'ack', workSessionId: cursor.workSessionId, hostSequence: cursor.lastHostSequence });
  }

  function handleMessage(client: WebSocket, message: ServerMessage, receivedAt: number): void {
    const state = useDashboard.getState();
    switch (message.type) {
      case 'hello':
        // The socket is open, but the tablet is not live until a snapshot arrives.
        // Backoff resets only when a snapshot proves the host is serving this tab.
        noteHelloReceived(message.sentAt, receivedAt);
        return;
      case 'snapshot':
        state.applySnapshot(message.snapshot);
        state.setConnection('connected');
        everConnected = true;
        attempts = 0;
        return;
      case 'event.batch':
        if (!state.applyEventBatch(message.events, {
          workSessionId: message.workSessionId,
          lastHostSequence: message.throughHostSequence,
        }, message.state)) {
          // An empty reconnect cursor asks the host for a fresh snapshot. Latency from the
          // rejected connection would otherwise survive into the new one.
          resetLatency();
          state.reset(true);
          client.close(1000);
          return;
        }
        acknowledge(client);
        recordEventBatch(message.events, message.sentAt, receivedAt, state.bumpLatencyRevision);
        return;
      case 'metric.batch':
        state.applyMetrics(message.samples, message.workSessionId);
        return;
      case 'gap':
        // Drop stale state, then wait for the fresh snapshot that follows. The flag
        // survives the snapshot so the banner explains the missing window.
        resetLatency(true);
        state.reset();
        state.setGap(true);
        return;
      case 'session.closed':
      case 'reset':
        // The socket stays open across a session reset, so the clock offset survives.
        resetLatency(true);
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

  function routeToPairing(): void {
    // Replace rather than push: Back must not reopen the cached dashboard it came from.
    requirePairing();
    window.history.replaceState(null, '', unauthorizedPairPath());
    window.dispatchEvent(new PopStateEvent('popstate'));
  }

  /** Revocation is terminal: stop reconnecting, keep the stored token, ask to pair again. */
  function terminateUnauthorized(): void {
    if (terminal || stopped) return;
    terminal = true;
    clearRetry();
    cancelProbe();
    attempts = 0;
    pendingImmediate = false;
    const current = socket;
    socket = null;
    current?.close(1000, 'Unauthorized');
    useDashboard.getState().setConnection('disconnected');
    routeToPairing();
  }

  async function handleDisconnect(
    event: CloseEvent, attempt: number, token: string | null, disconnectedAt: number,
  ): Promise<void> {
    if (isUnauthorizedClose(event)) {
      terminateUnauthorized();
      return;
    }
    useDashboard.getState().setConnection('reconnecting');
    // The retry deadline is measured from the disconnect, so the probe below is part
    // of the backoff window rather than an extra wait on top of it.
    const deadline = disconnectedAt + reconnectDelay(attempts++);
    if (AUTH_CLOSE_CODES.has(event.code)) {
      // Probe with the credentials this attempt used, including anonymous LAN attempts:
      // a rejected upgrade only surfaces as an abnormal close.
      const controller = new AbortController();
      probeController = controller;
      const recovery = recoverTablet ? await recoverTablet(controller.signal) : 'reachable';
      if (recovery === 'navigating') {
        if (probeController === controller) probeController = null;
        return;
      }
      const rejected = recovery === 'reachable' && !controller.signal.aborted &&
        await tokenWasRejected(token, controller);
      if (probeController === controller) probeController = null;
      if (stopped || paused || terminal) return;
      // A newer attempt owns the current state; its own close handler will decide.
      if (attempt !== attemptSeq) return;
      if (currentCredential() !== token) {
        // Credentials changed while probing: retry immediately with the replacement token.
        scheduleReconnect(Date.now());
        return;
      }
      if (rejected) {
        terminateUnauthorized();
        return;
      }
    }
    if (stopped || paused || terminal) return;
    if (attempt !== attemptSeq || socket) return;
    scheduleReconnect(recoverTablet ? Math.max(deadline, Date.now() + 500) : deadline);
  }

  function connect(): void {
    if (stopped || paused || terminal || socket || (recoverTablet && probeController)) return;
    clearRetry();
    pendingImmediate = false;
    // A probe belongs to the attempt that started it; a new attempt supersedes it.
    cancelProbe();
    const attempt = ++attemptSeq;
    if (!recoverTablet) {
      openSocket(attempt);
      return;
    }
    const controller = new AbortController();
    probeController = controller;
    useDashboard.getState().setConnection(everConnected ? 'reconnecting' : 'connecting');
    void recoverTablet(controller.signal).then((recovery) => {
      if (probeController !== controller) return;
      probeController = null;
      if (stopped || paused || terminal || controller.signal.aborted) return;
      if (recovery === 'reachable') openSocket(attempt);
      if (recovery === 'unreachable') scheduleReconnect();
    });
  }

  function openSocket(attempt: number): void {
    const address = new URL(STREAM_PATH, window.location.href);
    address.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const create = (protocols: string[]): WebSocket | null => {
      try {
        return new WebSocket(address, protocols);
      } catch {
        return null;
      }
    };
    // The token is read per attempt so a pairing that finished in another tab is used.
    const stored = readDeviceToken();
    const token = isUsableDeviceToken(stored) ? stored : null;
    if (stored !== null && token === null && !isLoopbackHostname(window.location.hostname)) {
      // A token the host can never accept would only spin as an outage on the LAN.
      // Keep the stored value so the operator can still see what was paired.
      terminateUnauthorized();
      return;
    }
    const client = create(socketProtocols(token));
    if (!client) {
      scheduleReconnect();
      return;
    }
    socket = client;
    useDashboard.getState().setConnection(everConnected ? 'reconnecting' : 'connecting');

    client.addEventListener('open', () => {
      touchWatchdog(client);
      // Stamp the request so the hello reply can estimate the host clock offset.
      const sentAt = Date.now();
      noteHelloSent(sentAt);
      send(client, { type: 'hello', ...useDashboard.getState().cursor, sentAt });
    });

    client.addEventListener('message', (event: MessageEvent) => {
      touchWatchdog(client);
      if (typeof event.data !== 'string') return;
      const receivedAt = Date.now();
      let message: ServerMessage;
      try {
        message = JSON.parse(event.data) as ServerMessage;
      } catch {
        client.close(1000);
        return;
      }
      try {
        handleMessage(client, message, receivedAt);
      } catch {
        client.close(1000);
      }
    });

    client.addEventListener('error', () => client.close());

    client.addEventListener('close', (event: CloseEvent) => {
      if (watchdog !== undefined) window.clearTimeout(watchdog);
      watchdog = undefined;
      const current = socket === client;
      if (current) socket = null;
      if (stopped || terminal || paused) return;
      if (isUnauthorizedClose(event)) {
        terminateUnauthorized();
        return;
      }
      // A superseded socket must not touch the replacement's state.
      if (!current) return;
      if (pendingImmediate) {
        pendingImmediate = false;
        attempts = 0;
        connect();
        return;
      }
      void handleDisconnect(event, attempt, token, Date.now());
    });
  }

  function resume(): void {
    if (stopped || terminal) return;
    paused = false;
    attempts = 0;
    clearRetry();
    if (!socket) {
      connect();
      return;
    }
    // The close event will still fire; service the wake from its handler instead of
    // waiting for the normal backoff.
    if (socket.readyState === WebSocket.CLOSING || socket.readyState === WebSocket.CLOSED) {
      pendingImmediate = true;
    }
  }

  function onVisibilityChange(): void {
    if (document.hidden) {
      paused = true;
      clearRetry();
      cancelProbe();
      socket?.close(1000);
      return;
    }
    resume();
  }

  reconnectNow = () => {
    if (stopped || paused || terminal) return;
    clearRetry();
    attempts = 0;
    if (!socket) {
      connect();
      return;
    }
    pendingImmediate = true;
    socket.close(1000);
  };

  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('online', resume);
  window.addEventListener('pageshow', resume);
  // Protected REST 401s end in the same terminal re-pair as a rejected stream.
  setUnauthorizedListener(terminateUnauthorized);
  connect();

  const stop = (): void => {
    // Idempotent: a stale caller must not disable a replacement stream that is now active.
    if (stopped) return;
    stopped = true;
    const owned = activeStreamStop === stop;
    if (owned) {
      activeStreamStop = null;
      reconnectNow = null;
      setUnauthorizedListener(null);
    }
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('online', resume);
    window.removeEventListener('pageshow', resume);
    clearRetry();
    cancelProbe();
    if (watchdog !== undefined) window.clearTimeout(watchdog);
    watchdog = undefined;
    pendingImmediate = false;
    socket?.close(1000);
    socket = null;
    if (owned) useDashboard.getState().setConnection('disconnected');
  };
  activeStreamStop = stop;
  return stop;
}
