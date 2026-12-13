import { isIP } from 'node:net';
import { basename, join } from 'node:path';
import { defaultSettings, sanitizePersistedSettings, validateSettingsPatch } from './schema.js';
import type { HostSettings } from './schema.js';
import {
  addressForInterface, interfaceNameForAddress, isLanAddress, listLanInterfaces, primaryLanAddress,
} from './LanInterfaces.js';
import type { LanInterface } from './LanInterfaces.js';
import { backupUnreadableFile, readJsonIfExists, recoverAtomicWrite, resolveDataDir, writeJsonAtomic } from './storage.js';

export { listLanInterfaces, primaryLanAddress } from './LanInterfaces.js';
export type { LanInterface } from './LanInterfaces.js';

export interface SettingsChange {
  previous: HostSettings;
  current: HostSettings;
  changedKeys: readonly string[];
}

export type SettingsChangeListener = (change: SettingsChange) => void | Promise<void>;

export class LanUnavailableError extends Error {
  constructor() {
    super('No available LAN interface matches this setting. Connect to a network and select an available interface.');
  }
}

export class CaptureChangeError extends Error {
  constructor() {
    super('Could not change conversation capture because WorkSession cleanup failed. Retry the capture change.');
  }
}

/** Runtime-validated patch; the index signature lets new typed fields be added without a contract release. */
export type SettingsPatch = Partial<HostSettings> & Record<string, unknown>;

export interface SettingsServiceOptions {
  /** Override the private data directory (tests, portable installs). */
  dataDir?: string;
}

interface LanDiscovery {
  interfaces: readonly LanInterface[];
  automaticLanAddress: string | null;
}

const LAN_DISCOVERY_TTL_MS = 30_000;

/**
 * Older builds persisted an address in `lanInterface`. Map it to the interface
 * name that currently owns it so a later DHCP lease change can be followed. If
 * no interface has the address any more, clear the choice and warn instead of
 * silently failing to listen.
 */
function migrateSavedInterface(settings: HostSettings, interfaces: readonly LanInterface[]): HostSettings {
  const saved = settings.lanInterface;
  if (saved === null || isIP(saved) === 0) return settings;
  const name = interfaceNameForAddress(saved, interfaces);
  if (name === null) {
    console.warn('The saved LAN interface address no longer exists. Choose an interface again in Settings.');
    return { ...settings, lanInterface: null, lanLastAddress: saved };
  }
  return { ...settings, lanInterface: name, lanLastAddress: saved };
}

/**
 * Validates and applies configuration changes transactionally. Updates are
 * serialized, written atomically to <dataDir>/settings.json and only then
 * committed in memory; failed writes leave both memory and disk unchanged.
 * Settings never contain secrets.
 */
export class SettingsService {
  readonly filePath: string;
  private current: HostSettings;
  private readonly startupWarnings: readonly string[];
  private writeChain: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<SettingsChangeListener>();
  private readonly appliers = new Set<SettingsChangeListener>();
  private lanDiscovery: { expiresAt: number; value: Promise<LanDiscovery> } | undefined;
  private migrationPending = true;

  constructor(options: SettingsServiceOptions = {}) {
    const dataDir = resolveDataDir(options.dataDir);
    this.filePath = join(dataDir, 'settings.json');
    const loaded = SettingsService.load(this.filePath);
    this.current = loaded.settings;
    this.startupWarnings = loaded.warnings;
  }

  read(): HostSettings {
    return structuredClone(this.current);
  }

  /** Wait for any in-flight persisted write to settle; used on shutdown. */
  flush(): Promise<void> {
    return this.writeChain;
  }

  /** Problems found while loading settings.json at startup, one per replaced value. */
  configWarnings(): readonly string[] {
    return [...this.startupWarnings];
  }

  /**
   * Replace a legacy saved address with the interface name that owns it and
   * persist that migration, so a restart after a DHCP change keeps the user's
   * interface choice. Enumeration failures are retried by later calls; they
   * never block loopback startup.
   */
  async initialize(): Promise<void> {
    if (!this.migrationPending) return;
    // Only a legacy address needs enumeration; a saved name is already canonical.
    if (this.current.lanInterface === null || isIP(this.current.lanInterface) === 0) {
      this.migrationPending = false;
      return;
    }
    const run = this.writeChain.then(async () => {
      if (!this.migrationPending) return;
      let interfaces: readonly LanInterface[];
      try {
        interfaces = listLanInterfaces();
      } catch (error) {
        console.warn('LAN interface discovery failed; the saved LAN interface choice stays unchanged:',
          error instanceof Error ? error.message : 'unknown error');
        return;
      }
      this.migrationPending = false;
      const migrated = migrateSavedInterface(this.current, interfaces);
      if (migrated === this.current) return;
      try {
        await writeJsonAtomic(this.filePath, migrated);
      } catch (error) {
        // The migration still applies to this run; the next start retries the write.
        console.warn('The migrated LAN interface choice could not be saved:',
          error instanceof Error ? error.message : 'unknown error');
      }
      this.current = migrated;
    });
    this.writeChain = run.then(() => undefined, () => undefined);
    await run;
  }

  /**
   * Record a verified address observation for the saved interface. Only the host
   * may write this metadata, and a change of the saved interface discards it.
   */
  async recordLanAddress(interfaceName: string, address: string): Promise<void> {
    if (!isLanAddress(address)) return;
    const run = this.writeChain.then(async () => {
      if (this.current.lanInterface !== interfaceName) return;
      if (this.current.lanLastAddress === address) return;
      const next = { ...this.current, lanLastAddress: address };
      await writeJsonAtomic(this.filePath, next);
      this.current = next;
    });
    this.writeChain = run.then(() => undefined, () => undefined);
    await run;
  }

  async discoverLan(): Promise<LanDiscovery> {
    await this.initialize();
    if (this.lanDiscovery && Date.now() < this.lanDiscovery.expiresAt) return this.lanDiscovery.value;
    return this.refreshLanDiscovery();
  }

  private refreshLanDiscovery(): Promise<LanDiscovery> {
    let interfaces: readonly LanInterface[];
    try {
      interfaces = listLanInterfaces();
    } catch (error) {
      // Do not cache a failed enumeration; the next request retries it.
      console.warn('LAN interface discovery failed:', error instanceof Error ? error.message : 'unknown error');
      this.lanDiscovery = undefined;
      return Promise.resolve({ interfaces: [], automaticLanAddress: null });
    }
    const value = primaryLanAddress(interfaces).then((automaticLanAddress) => ({ interfaces, automaticLanAddress }));
    // Share the in-flight lookup. The TTL starts when discovery finishes.
    const entry = { expiresAt: Infinity, value };
    this.lanDiscovery = entry;
    void value.then(() => {
      entry.expiresAt = Date.now() + LAN_DISCOVERY_TTL_MS;
    }, () => {
      if (this.lanDiscovery === entry) this.lanDiscovery = undefined;
    });
    return value;
  }

  /** Subscribers finish applying committed changes before update resolves. */
  onChange(listener: SettingsChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Apply required runtime changes before publishing a saved settings document. */
  onApply(listener: SettingsChangeListener): () => void {
    this.appliers.add(listener);
    return () => { this.appliers.delete(listener); };
  }

  async update(changes: SettingsPatch): Promise<HostSettings> {
    const patch = validateSettingsPatch(changes);
    if (Object.keys(patch).length === 0) return this.read();
    // Retry a deferred migration before a user change is written over it.
    await this.initialize();
    const run = this.writeChain.then(() => this.apply(patch));
    // Keep the chain usable after a rejected update without swallowing the error for callers.
    this.writeChain = run.then(() => undefined, () => undefined);
    return run;
  }

  private async apply(patch: Partial<HostSettings>): Promise<HostSettings> {
    const previous = this.current;
    const next = Object.assign(structuredClone(previous), patch);
    // A role patch names the tool it changes; omitted tools keep their saved role.
    if (patch.agentRoles !== undefined) {
      next.agentRoles = { ...previous.agentRoles, ...patch.agentRoles };
    }
    const changesLanChoice = patch.lanEnabled !== undefined || patch.lanInterface !== undefined;
    if (changesLanChoice || patch.port !== undefined) {
      const { interfaces, automaticLanAddress } = await this.refreshLanDiscovery();
      if (patch.lanInterface !== undefined && next.lanInterface !== null) {
        // A legacy address is mapped to the interface that owns it; the saved
        // choice is always the interface name so a DHCP change keeps working.
        const requested = next.lanInterface;
        const requestedAddress = isIP(requested) !== 0;
        if (requestedAddress) {
          const name = interfaceNameForAddress(requested, interfaces);
          // An explicit address choice without an owner must not silently become
          // Automatic and move the listener to a different adapter.
          if (name === null) throw new LanUnavailableError();
          next.lanInterface = name;
          next.lanLastAddress = requested;
        } else {
          // A new adapter identity must never inherit the previous adapter's last
          // address; only a verified address for this choice is retained.
          const resolved = addressForInterface(requested, interfaces);
          next.lanLastAddress = resolved ?? (requested === previous.lanInterface ? next.lanLastAddress : null);
        }
      } else if (changesLanChoice) {
        if (next.lanInterface === null) {
          next.lanLastAddress = automaticLanAddress ??
            (previous.lanInterface === null ? next.lanLastAddress : null);
        } else {
          const resolved = addressForInterface(next.lanInterface, interfaces);
          next.lanLastAddress = resolved ??
            (next.lanInterface === previous.lanInterface ? next.lanLastAddress : null);
        }
      }
      if (next.lanEnabled && changesLanChoice) {
        // The LAN listener binds IPv4 only, so an IPv6-only interface is unavailable.
        const available = next.lanInterface === null
          ? automaticLanAddress !== null
          : interfaces.some(({ name, family }) => name === next.lanInterface && family === 'IPv4');
        if (!available) throw new LanUnavailableError();
      }
    }
    // The legacy contract fields mirror the canonical values.
    if (patch.notifications !== undefined && patch.alertSound === undefined) next.alertSound = next.notifications.sound;
    if (patch.alertSound !== undefined) next.notifications = { ...next.notifications, sound: patch.alertSound };
    const changedKeys = Object.keys(patch);
    const change: SettingsChange = { previous: structuredClone(previous), current: structuredClone(next), changedKeys };
    await writeJsonAtomic(this.filePath, next);
    const applied: SettingsChangeListener[] = [];
    try {
      for (const apply of this.appliers) {
        await apply(change);
        applied.push(apply);
      }
    } catch (error) {
      // Compensate appliers that already ran so runtime matches the rollback.
      const rollback: SettingsChange = {
        previous: structuredClone(next), current: structuredClone(previous), changedKeys,
      };
      for (const apply of applied.reverse()) {
        try {
          await apply(rollback);
        } catch (rollbackError) {
          console.error('Settings applier rollback failed:',
            rollbackError instanceof Error ? rollbackError.message : 'unknown error');
        }
      }
      try {
        await writeJsonAtomic(this.filePath, previous);
      } catch (rollbackError) {
        console.error('Settings rollback write failed:',
          rollbackError instanceof Error ? rollbackError.message : 'unknown error');
      }
      throw error;
    }
    this.current = next;
    for (const listener of this.listeners) {
      try {
        await listener(change);
      } catch (error) {
        // A faulty subscriber must not roll back a persisted, valid update.
        console.error('Settings change listener failed:', error instanceof Error ? error.message : 'unknown error');
      }
    }
    return structuredClone(next);
  }

  /** Move a document we cannot use aside so the next write does not destroy it. */
  private static preserveUnreadable(path: string, warnings: string[]): void {
    try {
      warnings.push(`settings.json was moved to ${basename(backupUnreadableFile(path))}`);
    } catch {
      warnings.push('settings.json could not be backed up; using defaults');
    }
  }

  private static load(path: string): { settings: HostSettings; warnings: string[] } {
    const warnings: string[] = [];
    // Promote a complete temp left by an interrupted write before reading.
    recoverAtomicWrite(path);
    let raw: unknown;
    try {
      raw = readJsonIfExists(path);
    } catch (error) {
      // A parse failure means the document is damaged and is preserved for
      // inspection. An I/O failure (permissions, busy device) may be temporary,
      // so a possibly valid file is left in place and only reported.
      if (error instanceof SyntaxError) {
        warnings.push('settings.json is not valid JSON; using defaults');
        SettingsService.preserveUnreadable(path, warnings);
      } else {
        warnings.push('settings.json could not be read; using defaults');
      }
      return { settings: defaultSettings(), warnings };
    }
    if (raw === undefined) return { settings: defaultSettings(), warnings };
    let unusableDocument = false;
    const settings = sanitizePersistedSettings(raw, warnings, {
      onUnusableDocument: () => { unusableDocument = true; },
    });
    if (unusableDocument) SettingsService.preserveUnreadable(path, warnings);
    return { settings, warnings };
  }
}
