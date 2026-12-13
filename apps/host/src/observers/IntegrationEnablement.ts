import { statSync } from 'node:fs';
import { catalogIntegrationId } from '@aidash/contracts';
import type { AdapterEvent, Connection, Id } from '@aidash/contracts';
import { TOOL_CATALOG } from '../discovery/catalog.js';
import { MAX_PERSISTED_BYTES, readJsonIfExists, recoverAtomicWrite, writeJsonAtomic } from '../settings/storage.js';

interface PersistedEnablement {
  enabled: boolean;
  label?: string;
}

export interface IntegrationEnablementState extends PersistedEnablement {
  connection: Connection | null;
}

export type IntegrationEnablementListener = (integrationId: Id, enabled: boolean) => void;

export const DEMO_INTEGRATIONS: ReadonlyMap<Id, Id> = new Map([
  ['demo-claude-code', 'claude'],
  ['demo-codex', 'codex'],
  ['demo-opencode', 'opencode'],
]);

const MAX_PERSISTED_ENTRIES = 128;
const MAX_LABEL_LENGTH = 128;

const KNOWN_INTEGRATION_IDS: ReadonlySet<Id> = new Set(TOOL_CATALOG.map((entry) => entry.integrationId));

/**
 * Resolves an adapter id or an event integration id to the catalog integration
 * label the user opts in and out of. Discovery reports the Claude integration as
 * `claude` while its passive adapter registers as `claude-code`, so aliases come
 * from the shared contract: look-alike ids such as `claude-desktop` or
 * `copilot-chat` never resolve to another tool's label.
 */
export function integrationLabelFor(integrationId: Id, mode: 'demo' | 'live' = 'live'): Id | null {
  if (mode === 'demo') {
    const demoLabel = DEMO_INTEGRATIONS.get(integrationId);
    if (demoLabel !== undefined) return demoLabel;
  }
  const catalogId = catalogIntegrationId(integrationId);
  if (catalogId !== integrationId) return catalogId;
  return KNOWN_INTEGRATION_IDS.has(catalogId) ? catalogId : null;
}

/**
 * Whether a registered adapter serves an integration label. Both sides resolve
 * through the shared catalog alias, so no string-prefix match can leak one tool's
 * events into another.
 */
export function adapterServesIntegration(adapterId: Id, integrationId: Id): boolean {
  const integrationLabel = integrationLabelFor(integrationId);
  const adapterLabel = integrationLabelFor(adapterId);
  if (integrationLabel !== null && adapterLabel !== null) return integrationLabel === adapterLabel;
  // Adapters outside the catalog only ever serve an integration with the identical id.
  return adapterId === integrationId;
}

/**
 * Authoritative per-integration enablement shared by the connect route, the host
 * event intake and the adapter supervisor. Live choices are committed to disk
 * before they change collection.
 */
export class IntegrationEnablement {
  private readonly states: Map<Id, IntegrationEnablementState>;
  private readonly listeners = new Set<IntegrationEnablementListener>();
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly mode: 'demo' | 'live' = 'live',
    private readonly filePath?: string,
  ) {
    this.states = filePath ? loadStates(filePath) : new Map();
  }

  get(integrationId: Id): IntegrationEnablementState | null {
    return this.states.get(integrationId) ?? null;
  }

  /** Snapshot of the recorded states for snapshot/health views. */
  entries(): ReadonlyArray<readonly [Id, IntegrationEnablementState]> {
    return [...this.states.entries()];
  }

  isDisabled(integrationId: Id): boolean {
    const label = integrationLabelFor(integrationId, this.mode);
    return label !== null && this.states.get(label)?.enabled === false;
  }

  /** True when the recorded state of the integration label this adapter serves is disabled. */
  isDisabledForAdapter(adapterId: Id): boolean {
    const label = integrationLabelFor(adapterId, this.mode);
    return label !== null && this.states.get(label)?.enabled === false;
  }

  isEnabledForAdapter(adapterId: Id): boolean {
    return this.isLabelEnabled(adapterId);
  }

  acceptsIntegration(integrationId: Id): boolean {
    return this.isLabelEnabled(integrationId);
  }

  acceptsEvent(event: AdapterEvent): boolean {
    return this.acceptsIntegration(event.source.integrationId);
  }

  /**
   * The one gate shared by adapter startup and event intake. Demo tools are
   * fixture data and stay on until the user turns them off; live tools are only
   * accepted once the user explicitly enabled their label.
   */
  private isLabelEnabled(integrationId: Id): boolean {
    const label = integrationLabelFor(integrationId, this.mode);
    // Demo fixtures are not catalog tools; they stay on until the user turns them off.
    if (label === null) return this.mode === 'demo';
    const state = this.states.get(label);
    return this.mode === 'demo' ? state?.enabled !== false : state?.enabled === true;
  }

  /** Serialize live writes so concurrent changes cannot overwrite each other. */
  async record(integrationId: Id, enabled: boolean, connection: Connection | null): Promise<void> {
    const filePath = this.filePath;
    if (!filePath) {
      this.commit(integrationId, enabled, connection);
      return;
    }
    const run = this.writeChain.then(async () => {
      const records = new Map<Id, PersistedEnablement>();
      for (const [id, state] of this.states) records.set(id, persistedState(state.enabled, state.label));
      records.set(integrationId, persistedState(enabled, connection?.label ?? this.get(integrationId)?.label));
      await writeJsonAtomic(filePath, Object.fromEntries(records));
      this.commit(integrationId, enabled, connection);
    });
    this.writeChain = run.then(() => undefined, () => undefined);
    await run;
  }

  /**
   * Re-notifies listeners for an already-enabled tool, so an adapter that is not
   * running (after a restart or a failed start) is started again.
   */
  notifyEnabled(integrationId: Id): void {
    const label = integrationLabelFor(integrationId, this.mode);
    if (label === null || this.states.get(label)?.enabled !== true) return;
    this.notify(label, true);
  }

  private commit(integrationId: Id, enabled: boolean, connection: Connection | null): void {
    const previous = this.states.get(integrationId);
    this.states.set(integrationId, { ...persistedState(enabled, connection?.label ?? previous?.label), connection });
    if (previous?.enabled === enabled) return;
    this.notify(integrationId, enabled);
  }

  private notify(integrationId: Id, enabled: boolean): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(integrationId, enabled);
      } catch (error) {
        // A faulty subscriber must not roll back a persisted, valid update.
        console.error('Integration enablement listener failed:', error instanceof Error ? error.message : 'unknown error');
      }
    }
  }

  onChange(listener: IntegrationEnablementListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Wait for any in-flight persisted write to settle; used on shutdown. */
  flush(): Promise<void> {
    return this.writeChain;
  }
}

function sanitizedLabel(label?: string): string | undefined {
  if (label === undefined) return undefined;
  const trimmed = label.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_LABEL_LENGTH || /[\u0000-\u001f]/.test(trimmed)) return undefined;
  return trimmed;
}

function persistedState(enabled: boolean, label?: string): PersistedEnablement {
  const clean = sanitizedLabel(label);
  return { enabled, ...(clean === undefined ? {} : { label: clean }) };
}

function loadStates(filePath: string): Map<Id, IntegrationEnablementState> {
  try {
    recoverAtomicWrite(filePath);
    if (statSync(filePath).size > MAX_PERSISTED_BYTES) return new Map();
    const raw = readJsonIfExists(filePath);
    if (!isRecord(raw)) return new Map();
    const entries = Object.entries(raw);
    if (entries.length > MAX_PERSISTED_ENTRIES) return new Map();
    const states = new Map<Id, IntegrationEnablementState>();
    for (const [id, state] of entries) {
      // Unlisted ids are ignored; structurally malformed entries discard the
      // whole file, but a bad label only drops that entry's persisted choice.
      if (!KNOWN_INTEGRATION_IDS.has(id)) continue;
      if (!isRecord(state) || typeof state.enabled !== 'boolean' ||
          Object.keys(state).some((key) => key !== 'enabled' && key !== 'label')) {
        return new Map();
      }
      if (state.label !== undefined && (typeof state.label !== 'string' ||
          state.label.length === 0 || state.label.length > MAX_LABEL_LENGTH || /[\u0000-\u001f]/.test(state.label))) {
        continue;
      }
      states.set(id, { ...persistedState(state.enabled, state.label), connection: null });
    }
    return states;
  } catch {
    return new Map();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
