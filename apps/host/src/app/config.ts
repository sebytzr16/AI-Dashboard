import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { DashboardSettings, NetworkProfile } from '@aidash/contracts';
import { DEFAULT_SCENARIO, listScenarios } from '../mock/MockSource.js';
import type { MockScenario } from '../mock/MockSource.js';
import { ipv4AddressForInterface, isLanAddress, listLanInterfaces, primaryLanAddress } from '../settings/LanInterfaces.js';
import type { LanInterface } from '../settings/LanInterfaces.js';
import type { SettingsService } from '../settings/SettingsService.js';

export type AppMode = 'demo' | 'live';

export interface AppConfig {
  /**
   * Optional extra listener address. LAN binding is normally driven by settings;
   * wildcard addresses (0.0.0.0 / ::) are always rejected.
   */
  bindAddress?: string | null;
  port?: number;
  allowedOrigins?: readonly string[];
  dev?: boolean;
  staticRoot?: string;
  demoScenario?: MockScenario;
  /** Demo starts the synthetic source only; live starts the real adapter registry. Defaults to AIDASH_MODE or 'live'. */
  mode?: AppMode;
  /** Private data directory for settings and device identities. */
  dataDir?: string;
  /** Shared settings instance (used by the listener to resolve the LAN interface). */
  settings?: SettingsService;
  /** Opt-in anonymous aggregate retention. Default off. */
  aggregateHistory?: boolean;
  /** SQLite location for aggregate history; ignored unless aggregateHistory is true. */
  dbPath?: string;
  /** Aggregate-store sweep cadence; defaults to one hour. */
  aggregateMaintenanceIntervalMs?: number;
  /** Age after which a measured value is labelled stale. */
  stalenessMs?: number;
  /** Silence before a known-running agent is flagged as possibly stalled. */
  stallMs?: number;
  /** Read-only Windows network categories surfaced to the Settings screen. */
  networkProfiles?: () => Promise<readonly NetworkProfile[] | undefined>;
  /** Startup warnings from environment and settings validation; empty when omitted. */
  configWarnings?: readonly string[];
  /** Test seam for the LAN socket; production uses node:http createServer. */
  createLanListener?: (handler: (request: IncomingMessage, response: ServerResponse) => void) => Server;
}

/** Env value wins only for the exact literal `demo`; everything else is live. */
export function resolveMode(value: string | undefined = process.env.AIDASH_MODE): AppMode {
  return value?.trim().toLowerCase() === 'demo' ? 'demo' : 'live';
}

export interface EnvConfig {
  mode: AppMode;
  dev: boolean;
  demoScenario: MockScenario;
  /** One bounded message per invalid variable; empty when the environment is valid. */
  warnings: readonly string[];
}

/** Environment values are echoed back in warnings, so clip and neutralize control characters. */
function describeEnvValue(value: string): string {
  const clipped = value.length > 48 ? `${value.slice(0, 48)}...` : value;
  return JSON.stringify(clipped.replace(/[\u0000-\u001f\u007f]/g, '?'));
}

/**
 * Validate the small environment surface the host accepts. Every invalid value
 * falls back to the documented safe default and produces a warning instead of
 * aborting startup; the caller reports those warnings in /health and the log.
 */
export function loadEnvConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): EnvConfig {
  const warnings: string[] = [];

  const rawMode = env.AIDASH_MODE?.trim().toLowerCase();
  let mode: AppMode = 'live';
  if (rawMode !== undefined && rawMode !== '') {
    if (rawMode === 'demo' || rawMode === 'live') mode = rawMode;
    else warnings.push(`AIDASH_MODE=${describeEnvValue(env.AIDASH_MODE ?? '')} is not "demo" or "live"; using "live"`);
  }

  const rawDev = env.AIDASH_DEV?.trim();
  let dev = false;
  if (rawDev !== undefined && rawDev !== '') {
    if (rawDev === '1') dev = true;
    else if (rawDev !== '0') {
      warnings.push(`AIDASH_DEV=${describeEnvValue(env.AIDASH_DEV ?? '')} must be "0" or "1"; using "0"`);
    }
  }

  const rawScenario = env.AIDASH_SCENARIO?.trim().toLowerCase();
  let demoScenario: MockScenario = DEFAULT_SCENARIO;
  if (rawScenario !== undefined && rawScenario !== '') {
    if ((listScenarios() as readonly string[]).includes(rawScenario)) {
      demoScenario = rawScenario as MockScenario;
    } else if (rawScenario === 'unsupported-telemetry') {
      demoScenario = 'unsupported';
    } else {
      warnings.push(
        `AIDASH_SCENARIO=${describeEnvValue(env.AIDASH_SCENARIO ?? '')} is not one of ${listScenarios().join(', ')}; using "${DEFAULT_SCENARIO}"`,
      );
    }
  }

  return { mode, dev, demoScenario, warnings };
}

/**
 * Compose the startup log line. Warnings ride along when present so a
 * misconfigured host still reports them when it cannot start listening.
 */
export function formatStartupLine(mode: AppMode, address: string | null, warnings: readonly string[]): string {
  const line = address === null ? `AI Dashboard (${mode})` : `AI Dashboard (${mode}) listening at ${address}`;
  return warnings.length === 0 ? line : `${line} | config warnings: ${warnings.join('; ')}`;
}

export const DEFAULT_BIND_ADDRESS = '127.0.0.1';
export const DEFAULT_PORT = 4317;

export interface LanTarget {
  /** Whether the LAN listener should run at all. */
  enabled: boolean;
  /** Interface name persisted in settings; null means Automatic. */
  savedInterface: string | null;
  /** Interface the watcher follows, resolved from Automatic at startup. */
  watchInterface: string | null;
  /** Address to bind now, or null when LAN is disabled or currently unresolvable. */
  address: string | null;
  /** An explicit bindAddress override is fixed; it never follows a saved interface. */
  fixedAddress?: boolean;
}

/**
 * Resolve the saved interface name to the address it currently owns. The name
 * stays the saved choice so a DHCP address change is followed by the watcher.
 */
export async function resolveLanTarget(
  settings: DashboardSettings,
  override?: string | null,
): Promise<LanTarget> {
  if (override !== undefined) {
    if (override !== null && !isLanAddress(override)) {
      throw new Error('The LAN listener requires a private interface address');
    }
    const interfaces = safeLanInterfaces();
    return {
      enabled: override !== null,
      savedInterface: settings.lanInterface,
      watchInterface: override === null ? null : nameForAddress(override, interfaces),
      address: override,
      fixedAddress: true,
    };
  }
  if (!settings.lanEnabled) {
    return { enabled: false, savedInterface: settings.lanInterface, watchInterface: null, address: null };
  }
  const interfaces = safeLanInterfaces();
  if (settings.lanInterface !== null) {
    // The saved name is followed; the last observed value only chooses among
    // its IPv4 records, so a stale IPv6 value cannot mask a DHCP change.
    const address = ipv4AddressForInterface(settings.lanInterface, interfaces, settings.lanLastAddress);
    return {
      enabled: true,
      savedInterface: settings.lanInterface,
      watchInterface: settings.lanInterface,
      address: address !== null && isLanAddress(address) ? address : null,
    };
  }
  let primary: string | null = null;
  try {
    primary = await primaryLanAddress(interfaces);
  } catch (error) {
    console.warn('LAN primary address lookup failed:', error instanceof Error ? error.message : 'unknown error');
    primary = null;
  }
  const address = primary !== null && isLanAddress(primary) ? primary : null;
  return {
    enabled: true,
    savedInterface: null,
    watchInterface: address === null ? null : nameForAddress(address, interfaces),
    address,
  };
}

/** Enumeration is best effort: a transient OS failure must not block loopback startup. */
function safeLanInterfaces(): readonly LanInterface[] {
  try {
    return listLanInterfaces();
  } catch (error) {
    console.warn('LAN interface discovery failed:', error instanceof Error ? error.message : 'unknown error');
    return [];
  }
}

function nameForAddress(address: string, interfaces: readonly LanInterface[]): string | null {
  return interfaces.find((entry) => entry.address === address)?.name ?? null;
}

export async function resolveLanAddress(settings: DashboardSettings, override?: string | null): Promise<string | null> {
  return (await resolveLanTarget(settings, override)).address;
}
