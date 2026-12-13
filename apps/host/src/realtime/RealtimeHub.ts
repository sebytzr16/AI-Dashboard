import { isClientMessage, SCHEMA_VERSION } from '@aidash/contracts';
import type {
  Alert, DashboardSnapshot, Id, MetricSample, NormalizedEvent, ServerMessage, StreamCursor, Timestamp,
} from '@aidash/contracts';
import type { WebSocket } from 'ws';
import type { AuthContext } from '../auth/AuthService.js';
import type { EventStore } from '../events/EventStore.js';
import type { Projection } from '../state/Projection.js';
import { diffProjectedState } from './projectedState.js';

const MAX_CLIENTS = 16;
const MAX_DEVICE_CLIENTS = MAX_CLIENTS - 1;
const MAX_CLIENTS_PER_DEVICE = 2;
const MAX_SEND_QUEUE = 128;
const MAX_BUFFERED_BYTES = 1_048_576;
const HELLO_DEADLINE_MS = 5000;
/** Bound on waiting for a peer to answer the 1001 close frame before terminating. */
export const CLOSE_TERMINATE_GRACE_MS = 1_000;

/** A queued message plus whether the transport should stamp it when it is actually sent. */
interface QueuedMessage {
  message: ServerMessage;
  measure: boolean;
}

interface Peer {
  auth: AuthContext;
  cursor: StreamCursor | null;
  snapshot: DashboardSnapshot | null;
  lastAck: number | null;
  deadline: number;
  queue: QueuedMessage[];
  metricWatermark: string;
}

export class RealtimeHub {
  private readonly peers = new Map<WebSocket, Peer>();
  private readonly flushTimer: NodeJS.Timeout;
  private readonly heartbeatTimer: NodeJS.Timeout;
  private readonly freshnessTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly store: EventStore,
    private readonly snapshot: () => DashboardSnapshot,
    private readonly isClosing: () => boolean,
    private readonly heartbeatMs = 25_000,
    batchMs = 300,
    private readonly metrics: (() => readonly MetricSample[]) | null = null,
    private readonly acceptsAgent: ((agentId: Id) => boolean) | null = null,
    private readonly acceptsSample: ((sample: MetricSample) => boolean) | null = null,
    private readonly acceptsAlert: ((alert: Alert) => boolean) | null = null,
    private readonly projection?: Pick<Projection, 'revision' | 'tick'>,
    /** Re-checked per send so a rotated or revoked device stops receiving even if its close failed. */
    private readonly isCredentialCurrent?: (auth: AuthContext) => boolean,
    private readonly onBatchSent?: (sentAt: number, events: readonly NormalizedEvent[]) => void,
  ) {
    this.flushTimer = setInterval(() => this.flush(), batchMs).unref();
    this.heartbeatTimer = setInterval(() => this.heartbeat(), heartbeatMs).unref();
    if (projection) {
      this.freshnessTimer = setInterval(() => {
        if (!this.isClosing() && projection.tick()) this.flush();
      }, 1000).unref();
    }
  }

  /** Only admitted sockets are attached. Client hello must arrive before any server data. */
  attach(socket: WebSocket, auth: AuthContext): void {
    if (this.isClosing()) {
      socket.close(1008, 'WorkSession is closing');
      return;
    }
    if (this.peers.size >= MAX_CLIENTS) {
      socket.close(1013, 'Too many clients');
      return;
    }
    if (auth.role === 'device') {
      let deviceClients = 0;
      let clientsForDevice = 0;
      for (const peer of this.peers.values()) {
        if (peer.auth.role !== 'device') continue;
        deviceClients += 1;
        if (peer.auth.deviceId === auth.deviceId) clientsForDevice += 1;
      }
      if (deviceClients >= MAX_DEVICE_CLIENTS || clientsForDevice >= MAX_CLIENTS_PER_DEVICE) {
        socket.close(1013, 'Too many clients');
        return;
      }
    }
    const peer: Peer = {
      auth, cursor: null, snapshot: null, lastAck: null, deadline: Date.now() + HELLO_DEADLINE_MS, queue: [], metricWatermark: '',
    };
    this.peers.set(socket, peer);
    socket.once('close', () => this.peers.delete(socket));
    socket.once('error', () => socket.terminate());
    socket.on('message', (raw, binary) => {
      if (!this.peers.has(socket) || this.isClosing()) return;
      try {
        const message: unknown = binary ? null : JSON.parse(raw.toString());
        if (!isClientMessage(message)) throw new Error('Invalid stream message');
        if (peer.cursor) {
          if (message.type !== 'ack') throw new Error('Invalid acknowledgment');
          if (message.workSessionId !== peer.cursor.workSessionId) return;
          if (message.hostSequence > (peer.cursor.lastHostSequence ?? 0)) throw new Error('Invalid acknowledgment');
          peer.lastAck = Math.max(peer.lastAck ?? 0, message.hostSequence);
          return;
        }
        if (message.type !== 'hello') throw new Error('Expected hello');
        this.handleHello(socket, peer, message);
      } catch {
        this.send(socket, { type: 'error', code: 'invalid_message', message: 'Invalid stream message' });
        socket.close(1008);
      }
    });
  }

  /** Invalidate old session cursors, including sockets that have yet to send hello. */
  reset(reason: 'session_closed' | 'session_started' | 'host_reset', closed?: { id: Id; at: Timestamp }): void {
    const snapshot = this.snapshot();
    for (const [socket, peer] of this.peers) {
      peer.queue.length = 0;
      if (closed) {
        // Submit the final control message even if the ordinary queue is backpressured.
        if (socket.readyState === 1) {
          const message: ServerMessage = { type: 'session.closed', workSessionId: closed.id, closedAt: closed.at };
          try { socket.send(JSON.stringify(message)); } catch {
            this.drop(socket);
            continue;
          }
        }
        this.peers.delete(socket);
        socket.close(1000, 'WorkSession ended');
        continue;
      }
      if (!peer.cursor) continue;
      this.send(socket, { type: 'reset', reason, workSessionId: snapshot.workSession?.id ?? null });
      this.sendSnapshot(socket, peer, snapshot);
    }
  }

  /** Push a fresh filtered snapshot to every attached peer without invalidating its cursor. */
  resnapshotAll(): void {
    if (this.isClosing()) return;
    const snapshot = this.snapshot();
    for (const [socket, peer] of this.peers) {
      if (!peer.cursor) continue;
      // Deliver events and samples the peer has not seen before the snapshot overwrites
      // its cursor, so the batch committed just before this call is not skipped.
      this.replay(socket, peer);
      this.flushMetrics(socket, peer);
      this.sendSnapshot(socket, peer, snapshot);
    }
  }

  closeDevice(deviceId: Id): void {
    for (const [socket, peer] of this.peers) {
      if (peer.auth.deviceId === deviceId) this.drop(socket);
    }
  }

  filterQueuedEvents(
    keepEvent: (event: NormalizedEvent) => boolean,
    keepAgent?: (agentId: Id) => boolean,
    keepSample?: (sample: MetricSample) => boolean,
    keepAlert?: (alert: Alert) => boolean,
    keepIntegration?: (integrationId: Id) => boolean,
  ): void {
    const acceptsAgent = keepAgent ?? this.acceptsAgent ?? (() => true);
    const acceptsSample = keepSample ?? this.acceptsSample ?? (() => true);
    const acceptsAlert = keepAlert ?? this.acceptsAlert ?? (() => true);
    const acceptsIntegration = keepIntegration ?? (() => true);
    for (const peer of this.peers.values()) {
      peer.queue = peer.queue.flatMap((queued): QueuedMessage[] => {
        const message = queued.message;
        if (message.type === 'event.batch') {
          const events = message.events.filter(keepEvent);
          // The replacement snapshot is built after enablement changes. Keep only
          // replayable events from queued batches at the previous visibility.
          const { state: _state, ...batch } = message;
          return events.length ? [{ ...queued, message: { ...batch, events } }] : [];
        }
        if (message.type === 'metric.batch') {
          const samples = message.samples.filter((sample) =>
            (sample.scope.kind !== 'agent' || acceptsAgent(sample.scope.id)) && acceptsSample(sample));
          return samples.length ? [{ ...queued, message: { ...message, samples } }] : [];
        }
        if (message.type === 'alert') {
          return acceptsAlert(message.alert) ? [queued] : [];
        }
        if (message.type === 'snapshot') {
          if (this.projection) return [];
          const snapshot = message.snapshot;
          const agents = snapshot.agents.filter((agent) => acceptsAgent(agent.id));
          const visible = new Set(agents.map((agent) => agent.id));
          const keepsAgent = (sample: MetricSample): boolean =>
            (sample.scope.kind !== 'agent' || visible.has(sample.scope.id)) && acceptsSample(sample);
          return [{
            ...queued,
            message: {
              ...message,
              snapshot: {
                ...snapshot,
                agents,
                connections: snapshot.connections.filter((connection) => acceptsIntegration(connection.integrationId)),
                integrations: snapshot.integrations.filter((integration) => acceptsIntegration(integration.id)),
                groups: snapshot.groups
                  .map((group) => ({ ...group, agentIds: group.agentIds.filter((id) => visible.has(id)) }))
                  .filter((group) => group.agentIds.length > 0),
                recentEvents: snapshot.recentEvents.filter(keepEvent),
                samples: snapshot.samples.filter(keepsAgent),
                alerts: snapshot.alerts.filter(acceptsAlert),
                ...(snapshot.attention ? {
                  attention: snapshot.attention.filter((request) => visible.has(request.agentId)),
                } : {}),
                notes: snapshot.notes.filter((note) => note.agentId === undefined || visible.has(note.agentId)),
                rollups: snapshot.rollups.filter((rollup) =>
                  rollup.scope.kind !== 'agent' || visible.has(rollup.scope.id)),
              },
            },
          }];
        }
        return [queued];
      });
    }
  }

  publishAlert(alert: Alert, hostSequence: number): void {
    if (this.isClosing()) return;
    if (this.acceptsAlert && !this.acceptsAlert(alert)) return;
    for (const [socket, peer] of this.peers) {
      if (peer.cursor?.workSessionId === alert.workSessionId) this.send(socket, { type: 'alert', alert, hostSequence });
    }
  }

  /**
   * Close every stream with 1001 (going away). `upgraded` carries sockets the
   * server accepted but the hub never admitted, so they get the same code
   * instead of an abrupt 1006 when the server tears down.
   */
  close(upgraded: Iterable<WebSocket> = []): void {
    clearInterval(this.flushTimer);
    clearInterval(this.heartbeatTimer);
    clearInterval(this.freshnessTimer);
    // 1001 (going away) tells the tablet the host is restarting, not that the
    // stream failed. A peer that ignores it is terminated within a bounded grace
    // instead of holding the HTTP server open until ws's ~30 s close timeout.
    const sockets = new Set<WebSocket>(this.peers.keys());
    for (const socket of upgraded) sockets.add(socket);
    for (const socket of sockets) this.closeGracefully(socket);
    this.peers.clear();
  }

  private closeGracefully(socket: WebSocket): void {
    if (socket.readyState === 3) return;
    try {
      socket.close(1001, 'Host shutting down');
    } catch {
      socket.terminate();
      return;
    }
    const timer = setTimeout(() => socket.terminate(), CLOSE_TERMINATE_GRACE_MS);
    timer.unref?.();
    socket.once('close', () => clearTimeout(timer));
  }

  private handleHello(
    socket: WebSocket,
    peer: Peer,
    hello: { workSessionId: Id | null; lastHostSequence: number | null },
  ): void {
    const current = this.snapshot();
    this.send(socket, {
      type: 'hello', schemaVersion: SCHEMA_VERSION, heartbeatMs: this.heartbeatMs,
      workSessionId: current.workSession?.id ?? null, throughHostSequence: current.throughHostSequence,
    });

    const resumable = hello.lastHostSequence !== null || hello.workSessionId !== null;
    if (resumable && !this.isClosing()) {
      const result = this.store.since({ workSessionId: hello.workSessionId, lastHostSequence: hello.lastHostSequence });
      if (result.kind === 'gap') {
        const { kind: _kind, ...gap } = result;
        this.send(socket, { type: 'gap', ...gap });
      } else if (result.events.length > 0) {
        // Catch-up history is not live transport: send it without a send stamp.
        this.send(socket, {
          type: 'event.batch', events: result.events,
          workSessionId: result.workSessionId, throughHostSequence: result.throughHostSequence,
        }, false);
      }
    }
    // A fresh snapshot always follows replay or a gap, at a consistent horizon.
    this.sendSnapshot(socket, peer, current);
  }

  /** A rotated or revoked credential must not keep receiving, even if its close failed. */
  private isPeerAuthorized(peer: Peer): boolean {
    return this.isCredentialCurrent === undefined || this.isCredentialCurrent(peer.auth);
  }

  private flush(): void {
    if (this.isClosing()) return;
    let current: DashboardSnapshot | undefined;
    for (const [socket, peer] of this.peers) {
      if (!this.isPeerAuthorized(peer)) {
        this.drop(socket);
        continue;
      }
      if (!peer.cursor) {
        if (Date.now() >= peer.deadline) socket.close(1008, 'Hello required');
        continue;
      }
      if (this.projection && peer.snapshot?.revision !== this.projection.revision) current ??= this.snapshot();
      this.replay(socket, peer, current);
      this.flushMetrics(socket, peer);
      this.drain(socket, peer);
    }
  }

  private replay(socket: WebSocket, peer: Peer, current?: DashboardSnapshot): void {
    const cursor = peer.cursor;
    if (!cursor) return;
    const result = this.store.since(cursor);
    if (result.kind === 'gap') {
      const { kind: _kind, ...gap } = result;
      this.send(socket, { type: 'gap', ...gap });
      this.sendSnapshot(socket, peer, current ?? this.snapshot());
      return;
    }
    const state = current && peer.snapshot ? diffProjectedState(peer.snapshot, current) : undefined;
    if (result.events.length > 0 || state) {
      this.send(socket, {
        type: 'event.batch', events: result.events,
        workSessionId: result.workSessionId, throughHostSequence: result.throughHostSequence,
        ...(state ? { state } : {}),
      });
    }
    if (state && current) peer.snapshot = current;
    peer.cursor = { ...cursor, lastHostSequence: result.throughHostSequence };
  }

  private flushMetrics(socket: WebSocket, peer: Peer): void {
    if (!this.metrics || !peer.cursor) return;
    let samples: readonly MetricSample[];
    try {
      samples = this.metrics();
    } catch {
      return;
    }
    const current = peer.cursor.workSessionId;
    const fresh = samples.filter((sample) =>
      sample.workSessionId === current &&
      sample.periodEnd > peer.metricWatermark &&
      (!this.acceptsSample || this.acceptsSample(sample)));
    if (fresh.length === 0) return;
    let watermark = peer.metricWatermark;
    for (const sample of fresh) {
      if (sample.periodEnd > watermark) watermark = sample.periodEnd;
    }
    peer.metricWatermark = watermark;
    this.send(socket, {
      type: 'metric.batch', samples: fresh,
      workSessionId: current, throughHostSequence: this.store.highWaterMark(),
    });
  }

  private heartbeat(): void {
    if (this.isClosing()) return;
    for (const [socket, peer] of this.peers) {
      if (!this.isPeerAuthorized(peer)) {
        this.drop(socket);
        continue;
      }
      if (peer.cursor) this.send(socket, { type: 'heartbeat', sentAt: new Date().toISOString() });
      this.drain(socket, peer);
    }
  }

  private sendSnapshot(socket: WebSocket, peer: Peer, snapshot: DashboardSnapshot): void {
    this.send(socket, { type: 'snapshot', snapshot });
    peer.cursor = { workSessionId: snapshot.workSession?.id ?? null, lastHostSequence: snapshot.throughHostSequence };
    peer.lastAck = null;
    peer.snapshot = snapshot;
    // Samples have their own stream clock, independent of the projection revision.
    peer.metricWatermark = this.projection ? new Date().toISOString() : snapshot.asOf;
  }

  private send(socket: WebSocket, message: ServerMessage, measure = true): void {
    const peer = this.peers.get(socket);
    if (!peer || socket.readyState !== 1) return;
    if (!this.isPeerAuthorized(peer)) {
      this.drop(socket);
      return;
    }
    if (peer.queue.length >= MAX_SEND_QUEUE) {
      this.drop(socket);
      return;
    }
    peer.queue.push({ message, measure });
    this.drain(socket, peer);
  }

  /**
   * Stamps the host clock when the message is actually handed to the transport,
   * not when it was queued, so a batch held by backpressure does not understate
   * ingest-to-send and overstate send-to-receive. Replayed catch-up batches are
   * sent unmeasured.
   */
  private stampSend(queued: QueuedMessage): ServerMessage {
    const { message, measure } = queued;
    if (!measure || (message.type !== 'hello' && message.type !== 'event.batch' && message.type !== 'metric.batch')) {
      return message;
    }
    const sentAt = Date.now();
    if (message.type === 'event.batch' && this.onBatchSent) this.onBatchSent(sentAt, message.events);
    return { ...message, sentAt };
  }

  private drain(socket: WebSocket, peer: Peer): void {
    while (peer.queue.length > 0) {
      if (socket.readyState !== 1 || socket.bufferedAmount > MAX_BUFFERED_BYTES) return;
      const next = peer.queue.shift();
      if (next === undefined) return;
      try {
        socket.send(JSON.stringify(this.stampSend(next)));
      } catch {
        this.drop(socket);
        return;
      }
    }
  }

  private drop(socket: WebSocket): void {
    this.peers.delete(socket);
    try {
      socket.terminate();
    } catch {
      // The socket may already be closed.
    }
  }
}
