import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer as createSecureServer, Server as SecureServer } from 'node:https';
import { isIP } from 'node:net';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import type { LanListenerState, ListenerStatus } from '@aidash/contracts';
import {
  interfaceNameForAddress, ipv4AddressForInterface, lanInterfaceSnapshot, sortLanInterfacesForPicker,
} from '../settings/LanInterfaces.js';
import type { LanInterface, LanInterfaceSnapshot } from '../settings/LanInterfaces.js';
import type { TabletTlsMaterial } from '../tls/TabletTls.js';

export interface LanListenerTarget {
  /** Whether the LAN listener should run at all. */
  enabled: boolean;
  /** Interface name persisted in settings; null means Automatic. */
  savedInterface: string | null;
  /** Interface the watcher follows, resolved from Automatic at startup. */
  watchInterface: string | null;
  /** Address to bind now, or null when the interface has no address yet. */
  address: string | null;
  /** An explicit bindAddress override is fixed; the watcher never resolves another adapter. */
  fixedAddress?: boolean;
}

export interface LanListenerOptions {
  /** Dispatch a plain HTTP request to the Fastify application. */
  dispatchRequest: (request: IncomingMessage, response: ServerResponse) => void;
  /** Dispatch an upgrade so WebSocket traffic uses the same handlers. */
  dispatchUpgrade: (request: IncomingMessage, socket: Duplex, head: Buffer) => void;
  /** Notified whenever the listener state or address changes. */
  onStatus?: (status: ListenerStatus) => void;
  /** Persist a verified address observation; failures are reported, never fatal. */
  onAddressObserved?: (interfaceName: string, address: string) => void | Promise<void>;
  /** Live persisted interface choice; lets a deferred migration replace a legacy address. */
  savedInterface?: () => string | null;
  tlsMaterial?: (address: string) => TabletTlsMaterial | null;
  /** Watcher cadence; cheap os network enumeration only. Defaults to 10 s. */
  watchIntervalMs?: number;
  now?: () => number;
  /** Test seam; production uses node:http createServer. */
  createListener?: (handler: (request: IncomingMessage, response: ServerResponse) => void) => Server;
}

const DEFAULT_WATCH_INTERVAL_MS = 10_000;
const ADDRESS_UNAVAILABLE = 'EADDRNOTAVAIL';

/** Automatic follows the first physical private IPv4 interface. */
function automaticInterface(interfaces: readonly LanInterface[]): LanInterface | null {
  return sortLanInterfacesForPicker(interfaces)
    .find(({ family, virtual }) => family === 'IPv4' && !virtual) ?? null;
}

/**
 * Owns the optional LAN socket. The loopback listener belongs to Fastify and is
 * never touched here. A 10 s watcher follows the chosen interface's IPv4 so a
 * DHCP lease change rebinds automatically instead of silently not listening.
 * Every lifecycle action is serialized so shutdown cannot race an in-flight bind.
 */
export class LanListener {
  private readonly options: LanListenerOptions;
  private readonly watchIntervalMs: number;
  private readonly now: () => number;
  private server: Server | SecureServer | null = null;
  private tlsMaterial: TabletTlsMaterial | null = null;
  private readonly sockets = new Set<Socket>();
  private timer: NodeJS.Timeout | undefined;
  private target: LanListenerTarget | null = null;
  private port: number | null = null;
  private state: LanListenerState = 'off';
  /** Address of the latest bind attempt; reported while failed. */
  private attemptAddress: string | null = null;
  /** Address of the live socket; null unless state is listening. */
  private boundAddress: string | null = null;
  /** Interface of the live socket, resolved from Automatic when applicable. */
  private appliedInterface: string | null = null;
  /** Interface the watcher follows; retained once Automatic resolves. */
  private watchInterface: string | null = null;
  /** Last IPv4 enumeration result for the watched interface. */
  private observedAddress: string | null = null;
  /** Last observation whose write succeeded; a failed write is retried on the next tick. */
  private persistedAddress: string | null = null;
  /** Observation currently being written, so ticks coalesce onto the latest address. */
  private pendingAddress: string | null = null;
  private error: string | null = null;
  private lastAddressChange: string | null = null;
  private closing = false;
  private lifecycle: Promise<void> = Promise.resolve();
  private reconcileQueued = false;

  constructor(options: LanListenerOptions) {
    this.options = options;
    this.watchIntervalMs = options.watchIntervalMs ?? DEFAULT_WATCH_INTERVAL_MS;
    this.now = options.now ?? Date.now;
  }

  status(): ListenerStatus {
    const listening = this.state === 'listening';
    return {
      kind: 'lan',
      address: this.state === 'off' ? null : listening ? this.boundAddress : this.attemptAddress,
      port: this.port,
      protocol: this.server instanceof SecureServer ? 'https' : 'http',
      state: this.state,
      error: this.error,
      savedInterface: this.target?.savedInterface ?? null,
      appliedInterface: listening ? this.appliedInterface : null,
      appliedAddress: listening ? this.boundAddress : null,
      lastAddressChange: this.lastAddressChange,
    };
  }

  /** Bind the target address. A failure is reported through status(), never thrown. */
  start(port: number, target: LanListenerTarget): Promise<void> {
    this.closing = false;
    this.stopWatch();
    // A startup candidate is not a live address: clear it before the socket binds
    // so capabilities and pairing never advertise an unbound interface.
    this.setState('off', null, null);
    return this.enqueue(async () => {
      await this.closeServer();
      this.port = port;
      this.target = { ...target };
      this.lastAddressChange = null;
      this.error = null;
      this.attemptAddress = null;
      this.boundAddress = null;
      this.appliedInterface = null;
      this.observedAddress = null;
      this.persistedAddress = null;
      this.pendingAddress = null;
      this.watchInterface = target.watchInterface ?? target.savedInterface;
      if (!target.enabled) {
        this.setState('off', null, null);
        return;
      }
      if (this.closing) return;
      let snapshot: LanInterfaceSnapshot;
      try {
        snapshot = lanInterfaceSnapshot();
      } catch (error) {
        // A transient enumeration failure is recoverable; the watcher retries.
        console.warn('LAN interface discovery failed:', error instanceof Error ? error.message : 'unknown error');
        this.setState('failed', null, ADDRESS_UNAVAILABLE);
        this.startWatch();
        return;
      }
      // Resolve from the fresh enumeration; the startup address only prefers one of
      // the watched interface's own records, so a moved address cannot be bound here.
      const resolved = this.resolveWatched(snapshot.interfaces, snapshot.names, target.address);
      const initial = resolved.address;
      this.attemptAddress = initial;
      this.observedAddress = initial;
      if (initial !== null) this.notifyObserved(resolved.name, initial);
      await this.applyAddress(initial);
      if (!this.closing) this.startWatch();
    });
  }

  stop(): Promise<void> {
    this.closing = true;
    this.stopWatch();
    return this.enqueue(async () => {
      this.target = null;
      await this.closeServer();
      this.port = null;
      this.lastAddressChange = null;
      this.observedAddress = null;
      this.persistedAddress = null;
      this.pendingAddress = null;
      this.watchInterface = null;
      this.attemptAddress = null;
      this.setState('off', null, null);
    });
  }

  refresh(): Promise<void> {
    return this.enqueue(() => this.reconcile());
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.lifecycle.then(task, task);
    // Keep the chain usable after a failed task without hiding it from callers.
    this.lifecycle = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * Follow the saved interface name. Automatic adopts the first interface it
   * resolves and keeps following it, even while that interface is temporarily
   * without an address. Only Automatic re-picks when the interface disappears.
   * A `preferred` address only chooses among the watched interface's own records.
   */
  private resolveWatched(
    interfaces: readonly LanInterface[],
    presentNames: ReadonlySet<string>,
    preferred: string | null = null,
  ): { name: string | null; address: string | null } {
    const target = this.target;
    if (target?.fixedAddress === true) {
      // An explicit override is a fixed address; retry only it, never another adapter.
      this.watchInterface = target.address === null ? null : nameForAddress(target.address, interfaces);
      return { name: this.watchInterface, address: target.address };
    }
    const saved = target?.savedInterface ?? null;
    if (saved !== null && isIP(saved) !== 0) {
      // A deferred migration can leave a legacy address as the saved value. Follow a
      // migrated name once settings are rewritten, otherwise the interface that owns
      // the literal, instead of watching the address as an interface name forever.
      const live = this.options.savedInterface?.() ?? null;
      const name = live !== null && isIP(live) === 0
        ? live
        : interfaceNameForAddress(saved, interfaces);
      this.watchInterface = name;
      if (name === null) return { name: null, address: null };
      return { name, address: ipv4AddressForInterface(name, interfaces, preferred ?? saved) };
    }
    let name = saved ?? this.watchInterface;
    // Adapter presence comes from the raw OS keys: an interface that temporarily
    // lost its address must stay selected instead of moving Automatic to another.
    if (name !== null && saved === null && !presentNames.has(name)) {
      name = null;
    }
    if (name === null) name = automaticInterface(interfaces)?.name ?? null;
    this.watchInterface = name;
    if (name === null) return { name: null, address: null };
    return { name, address: ipv4AddressForInterface(name, interfaces, preferred) };
  }

  private async applyAddress(address: string | null): Promise<void> {
    this.attemptAddress = address;
    if (address === null) {
      await this.closeServer();
      this.setState('failed', null, ADDRESS_UNAVAILABLE);
      return;
    }
    try {
      await this.bind(address, this.options.tlsMaterial?.(address) ?? null);
    } catch {
      this.setState('failed', address, 'ETLS');
    }
  }

  private bind(address: string, material: TabletTlsMaterial | null): Promise<boolean> {
    return new Promise((resolve) => {
      const server = material
        ? createSecureServer({ ...material, minVersion: 'TLSv1.2' }, this.options.dispatchRequest)
        : (this.options.createListener ?? createServer)(this.options.dispatchRequest);
      server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
        this.options.dispatchUpgrade(request, socket, head);
      });
      server.on('connection', (socket: Socket) => this.track(socket));

      let settled = false;
      let releasing = false;
      const finish = (bound: boolean): void => {
        if (settled) return;
        settled = true;
        resolve(bound);
      };
      // A canceled or failed server stays owned until its close callback completes,
      // so a queued stop never reports completion while the socket is still closing.
      const closeOwned = (): void => {
        if (releasing || settled) return;
        releasing = true;
        this.server = server;
        // Ownership lasts until the close callback completes. A rejected close must
        // still settle this bind so the serialized queue never stays occupied.
        void this.closeServer().then(
          () => finish(false),
          (error: unknown) => {
            console.warn('LAN listener close failed:', error instanceof Error ? error.message : 'unknown error');
            finish(false);
          },
        );
      };
      const fail = (error: NodeJS.ErrnoException): void => {
        if (settled || releasing) return;
        server.off('listening', onListening);
        this.setState('failed', address, error.code ?? 'EUNKNOWN');
        closeOwned();
      };
      const onListening = (): void => {
        if (settled) return;
        server.off('error', fail);
        // A bind cancelled by shutdown must never publish a live socket.
        if (this.closing) {
          closeOwned();
          return;
        }
        this.server = server;
        this.tlsMaterial = material;
        server.on('error', (error: NodeJS.ErrnoException) => this.onServerError(server, error));
        this.boundAddress = address;
        this.appliedInterface = this.watchInterface;
        this.attemptAddress = address;
        this.setState('listening', address, null);
        finish(true);
      };

      server.once('error', fail);
      server.once('listening', onListening);
      try {
        server.listen({ host: address, port: this.port ?? 0 });
      } catch (error) {
        fail(error as NodeJS.ErrnoException);
      }
    });
  }

  private onServerError(server: Server | SecureServer, error: NodeJS.ErrnoException): void {
    if (this.closing) return;
    void this.enqueue(async () => {
      if (this.closing || this.server !== server) return;
      this.setState('failed', this.attemptAddress, error.code ?? 'EUNKNOWN');
      await this.closeServer();
    }).catch((caught: unknown) => {
      console.warn('LAN listener recovery failed:', caught instanceof Error ? caught.message : 'unknown error');
    });
  }

  private track(socket: Socket): void {
    if (this.closing) {
      socket.destroy();
      return;
    }
    this.sockets.add(socket);
    socket.once('close', () => this.sockets.delete(socket));
  }

  private async closeServer(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    const server = this.server;
    this.server = null;
    this.tlsMaterial = null;
    this.boundAddress = null;
    this.appliedInterface = null;
    if (server === null) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private startWatch(): void {
    if (this.watchIntervalMs <= 0 || this.timer !== undefined) return;
    this.timer = setInterval(() => this.requestReconcile(), this.watchIntervalMs);
    this.timer.unref?.();
  }

  private stopWatch(): void {
    if (this.timer === undefined) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private requestReconcile(): void {
    if (this.reconcileQueued || this.closing) return;
    this.reconcileQueued = true;
    void this.enqueue(async () => {
      this.reconcileQueued = false;
      await this.reconcile();
    }).catch((error: unknown) => {
      console.warn('LAN listener update failed:', error instanceof Error ? error.message : 'unknown error');
    });
  }

  private async reconcile(): Promise<void> {
    const target = this.target;
    if (this.closing || target === null || !target.enabled) return;
    let snapshot: LanInterfaceSnapshot;
    try {
      // The watcher only needs raw OS enumeration; sysfs virtual classification is
      // reserved for startup and the picker, not the 10 s tick.
      snapshot = lanInterfaceSnapshot({ classifyVirtual: false });
    } catch (error) {
      // Network enumeration is best effort; the next tick retries.
      console.warn('LAN interface discovery failed:', error instanceof Error ? error.message : 'unknown error');
      return;
    }
    const resolved = this.resolveWatched(
      snapshot.interfaces,
      snapshot.names,
      this.boundAddress ?? this.observedAddress,
    );
    this.observe(resolved.name, resolved.address);
    // Retry a failed bind on every tick, including the same address.
    if (this.state === 'listening' && resolved.address !== null && this.boundAddress === resolved.address) {
      try {
        const material = this.options.tlsMaterial?.(resolved.address) ?? null;
        if (material === this.tlsMaterial) return;
        if (material && this.server instanceof SecureServer) {
          this.server.setSecureContext({ ...material, minVersion: 'TLSv1.2' });
          this.tlsMaterial = material;
          return;
        }
      } catch {
        this.setState('failed', resolved.address, 'ETLS');
        await this.closeServer();
        return;
      }
    }
    // Keep advertising the old binding until its socket actually closes; the
    // unbound gap is off, never a failure that has not happened yet.
    const wasListening = this.state === 'listening';
    await this.closeServer();
    if (this.closing) return;
    if (wasListening) this.setState('off', null, null);
    await this.applyAddress(resolved.address);
  }

  private observe(name: string | null, address: string | null): void {
    if (address !== this.observedAddress) {
      this.observedAddress = address;
      this.lastAddressChange = new Date(this.now()).toISOString();
    }
    // Persist until the newest observation is the one already saved; a transient
    // write failure is retried on the next tick instead of being marked handled.
    if (address !== null && address !== this.persistedAddress) {
      this.notifyObserved(name, address);
    }
  }

  private notifyObserved(name: string | null, address: string): void {
    if (name === null) return;
    // One write at a time. A newer observation is picked up once the in-flight
    // write settles, so two overlapping writes cannot leave storage on a stale one.
    if (this.pendingAddress !== null) return;
    this.pendingAddress = address;
    const settle = (saved: boolean): void => {
      if (this.pendingAddress === address) this.pendingAddress = null;
      if (!saved) return;
      // Record what storage now holds even if the observation moved on while the
      // write was in flight; otherwise the next tick compares against a stale value
      // and never corrects a saved address that the write overwrote.
      this.persistedAddress = address;
      const observed = this.observedAddress;
      if (observed !== null && observed !== this.persistedAddress) {
        this.notifyObserved(this.watchInterface, observed);
      }
    };
    const report = (error: unknown): void => {
      settle(false);
      console.warn('LAN address observation could not be saved:',
        error instanceof Error ? error.message : 'unknown error');
    };
    try {
      const result = this.options.onAddressObserved?.(name, address);
      if (result === undefined) {
        settle(true);
        return;
      }
      void Promise.resolve(result).then(() => settle(true), report);
    } catch (error) {
      report(error);
    }
  }

  private setState(state: LanListenerState, address: string | null, error: string | null): void {
    this.state = state;
    this.attemptAddress = address;
    this.boundAddress = state === 'listening' ? address : null;
    if (state !== 'listening') this.appliedInterface = null;
    this.error = error;
    this.emitStatus();
  }

  private emitStatus(): void {
    this.options.onStatus?.(this.status());
  }
}

function nameForAddress(address: string, interfaces: readonly LanInterface[]): string | null {
  return interfaces.find((entry) => entry.address === address)?.name ?? null;
}
