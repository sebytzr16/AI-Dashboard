import type { Adapter, AdapterEvent, EventAdmission } from '@aidash/contracts';
import type { AdapterRegistry } from '../adapters/registry.js';
import type { IntegrationEnablement } from './IntegrationEnablement.js';

export interface SupervisedSession {
  id: string;
  startedAt: string;
  captureContent: boolean;
}

interface RunningSupervision {
  controller: AbortController;
  detach: () => void;
  adapter: Adapter | null;
  lastCommittedCursors: Map<string, string>;
}

const INITIAL_RESTART_DELAY_MS = 1_000;
const RESTART_MAX_DELAY_MS = 30_000;

/**
 * Keeps one passive adapter instance per registered integration alive for the
 * active WorkSession. Disabling an integration aborts its instance and unsubscribes
 * its listener; the intake filter also drops anything the adapter still emits.
 */
export class IntegrationSupervisor {
  private readonly running = new Map<string, RunningSupervision>();
  private session: SupervisedSession | null = null;
  private sessionSignal: AbortSignal | null = null;

  constructor(
    private readonly registry: AdapterRegistry,
    private readonly enablement: IntegrationEnablement,
    private readonly onEvent: (event: AdapterEvent, admission?: EventAdmission) => void,
    private readonly onStop?: (connectionId: string) => void,
  ) {}

  /** Starts every enabled adapter for a fresh WorkSession. Disabled ones stay stopped. */
  startSession(session: SupervisedSession, sessionSignal: AbortSignal): void {
    this.stopAll();
    if (sessionSignal.aborted) return;
    this.session = session;
    this.sessionSignal = sessionSignal;
    for (const adapterId of this.registry.ids()) this.start(adapterId);
  }

  /** Starts supervision for one opted-in adapter. */
  start(adapterId: string, startedAt?: string): void {
    const session = this.session;
    const sessionSignal = this.sessionSignal;
    if (!session || !sessionSignal || sessionSignal.aborted) return;
    if (this.running.has(adapterId)) return;
    if (!this.enablement.isEnabledForAdapter(adapterId)) return;

    const controller = new AbortController();
    const abort = (): void => controller.abort();
    sessionSignal.addEventListener('abort', abort, { once: true });
    const supervision: RunningSupervision = {
      controller,
      detach: () => sessionSignal.removeEventListener('abort', abort),
      adapter: null,
      lastCommittedCursors: new Map(),
    };
    this.running.set(adapterId, supervision);

    const connectionId = `adapter:${adapterId}`;
    void this.registry.supervise(adapterId, async (adapter) => {
      let accepting = true;
      try {
        controller.signal.throwIfAborted();
        await adapter.connect({
          connectionId,
          workSessionId: session.id,
          boundary: { startedAt: startedAt ?? session.startedAt, sourceCursor: null },
          captureContent: session.captureContent,
          signal: controller.signal,
        });
        controller.signal.throwIfAborted();
        supervision.adapter = adapter;
        return await adapter.subscribe((event, admission) => {
          if (accepting && !controller.signal.aborted) this.onEvent(event, admission);
        });
      } catch (error) {
        accepting = false;
        supervision.adapter = null;
        supervision.lastCommittedCursors.clear();
        if (!controller.signal.aborted) this.onStop?.(connectionId);
        throw error;
      }
    }, {
      signal: controller.signal,
      initialDelayMs: INITIAL_RESTART_DELAY_MS,
      restartMaxDelayMs: RESTART_MAX_DELAY_MS,
    }).catch(() => undefined).finally(() => this.finish(adapterId, controller));
  }

  onCommitted(event: AdapterEvent): void {
    const { connectionId, integrationId } = event.source;
    if (!connectionId.startsWith('adapter:') || event.workSessionId !== this.session?.id) return;
    const supervision = this.running.get(connectionId.slice('adapter:'.length));
    if (!supervision?.adapter?.requestReconciliation || supervision.controller.signal.aborted) return;
    if (event.type === 'ingestion.gap') {
      try {
        void Promise.resolve(supervision.adapter.requestReconciliation(
          event.source, supervision.lastCommittedCursors.get(integrationId) ?? null,
        )).catch(() => undefined);
      } catch {
        // Reconciliation is best-effort; a failed request must not crash the host.
      }
    } else if (event.sourceCursor !== undefined) {
      supervision.lastCommittedCursors.set(integrationId, event.sourceCursor);
    }
  }

  currentAdapter(adapterId: string): Adapter | null {
    return this.running.get(adapterId)?.adapter ?? null;
  }

  isRunning(adapterId: string): boolean {
    return this.running.get(adapterId)?.controller.signal.aborted === false;
  }

  /** Stops one adapter: unsubscribes, disconnects and drops any late events. */
  stop(adapterId: string): void {
    const current = this.running.get(adapterId);
    if (!current) return;
    this.running.delete(adapterId);
    current.detach();
    current.controller.abort();
    this.onStop?.(`adapter:${adapterId}`);
  }

  stopAll(): void {
    for (const adapterId of [...this.running.keys()]) this.stop(adapterId);
    this.session = null;
    this.sessionSignal = null;
  }

  private finish(adapterId: string, controller: AbortController): void {
    const current = this.running.get(adapterId);
    if (current?.controller !== controller) return;
    current.detach();
    this.running.delete(adapterId);
    this.onStop?.(`adapter:${adapterId}`);
  }
}
