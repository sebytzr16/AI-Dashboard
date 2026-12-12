import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import type { AdapterDetection, Id, Timestamp } from '@aidash/contracts';
import { TOOL_CATALOG } from './catalog.js';
import type { CatalogContext, CatalogPlatform } from './catalog.js';
import { defaultObservedVersionReader } from './observedVersion.js';
import type { ObservedVersionReader } from './observedVersion.js';

export { isDetectOnly } from './catalog.js';

/** Matches the integrations route detection TTL so a version scan runs at most that often. */
const VERSION_CACHE_TTL_MS = 5_000;

export interface DiscoveryPathOptions {
  home?: string;
  appData?: string | null;
  localAppData?: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: CatalogPlatform;
}

export interface DiscoveryProbeResult {
  exists: boolean;
  lastModifiedAt: Timestamp | null;
}

/** Injected filesystem seam: the service must never touch a path outside its known list. */
export type DiscoveryProbe = (path: string, kind: DiscoveryEntry['kind']) => DiscoveryProbeResult;

export interface DiscoveryEntry {
  integrationId: Id;
  found: boolean;
  lastSeen: Timestamp | null;
  kind: 'directory' | 'database';
  /** Version read from the tool's own logs; null when the source does not report one. */
  observedVersion: string | null;
  reason?: string;
}

export const DISCOVERY_INTEGRATION_NAMES: Readonly<Record<Id, string>> = Object.freeze(
  Object.fromEntries(TOOL_CATALOG.map((entry) => [entry.integrationId, entry.name] as const)),
);

interface KnownLocation {
  integrationId: Id;
  path: string;
  kind: 'directory' | 'database';
}

function normalizePlatform(platform: NodeJS.Platform): CatalogPlatform {
  if (platform === 'win32' || platform === 'darwin') return platform;
  return 'linux';
}

/**
 * Collapse the host home directory to `~` so a catalog root can be described
 * without ever exposing an absolute path. Returns null when the root is outside
 * home, in which case the dashboard must treat the location as unknown.
 */
function homeRelative(path: string, home: string): string | null {
  const normalized = path.replace(/\\/gu, '/');
  const normalizedHome = home.replace(/\\/gu, '/').replace(/\/+$/u, '');
  if (normalizedHome.length === 0) return null;
  if (normalized === normalizedHome) return '~';
  const prefix = `${normalizedHome}/`;
  return normalized.startsWith(prefix) ? `~/${normalized.slice(prefix.length)}` : null;
}

function defaultProbe(path: string, kind: DiscoveryEntry['kind']): DiscoveryProbeResult {
  try {
    const stats = lstatSync(path);
    if (stats.isSymbolicLink()) return { exists: false, lastModifiedAt: null };
    const exists = kind === 'database' ? stats.isFile() : stats.isDirectory();
    return { exists, lastModifiedAt: exists ? new Date(stats.mtimeMs).toISOString() : null };
  } catch {
    return { exists: false, lastModifiedAt: null };
  }
}

/** Probe only approved local locations with bounded time and I/O. */
export class DiscoveryService {
  private readonly home: string;
  private readonly appData: string | null;
  private readonly localAppData: string | null;
  private readonly env: NodeJS.ProcessEnv;
  private readonly platform: CatalogPlatform;
  private readonly probe: DiscoveryProbe;
  private readonly readVersion: ObservedVersionReader;
  private readonly versionCache = new Map<Id, { value: string | null; at: number }>();

  constructor(
    options: DiscoveryPathOptions = {},
    probe: DiscoveryProbe = defaultProbe,
    readVersion: ObservedVersionReader = defaultObservedVersionReader,
  ) {
    this.home = options.home ?? homedir();
    this.appData = options.appData === undefined ? process.env.APPDATA ?? null : options.appData;
    this.localAppData = options.localAppData === undefined ? process.env.LOCALAPPDATA ?? null : options.localAppData;
    this.env = options.env ?? process.env;
    this.platform = options.platform ?? normalizePlatform(process.platform);
    this.probe = probe;
    this.readVersion = readVersion;
  }

  async detect(signal: AbortSignal): Promise<Readonly<Record<Id, AdapterDetection>>> {
    const entries = await this.detectDetailed(signal);
    const result: Record<Id, AdapterDetection> = {};
    for (const entry of entries) {
      result[entry.integrationId] = {
        detected: entry.found,
        sourceVersion: entry.observedVersion,
        permissionRequired: false,
        ...(entry.found ? {} : { reason: 'Source not found' }),
      };
    }
    return result;
  }

  /** Extended, host-side view. Absolute paths are never part of this result. */
  async detectDetailed(signal: AbortSignal): Promise<readonly DiscoveryEntry[]> {
    const locations = this.knownLocations();
    const entries = new Map<Id, DiscoveryEntry>();
    for (const location of locations) {
      if (signal.aborted) break;
      const existing = entries.get(location.integrationId);
      if (existing?.found) continue;
      const probed = this.probe(location.path, location.kind);
      if (!probed.exists) {
        if (!existing) {
          entries.set(location.integrationId, {
            integrationId: location.integrationId,
            found: false,
            lastSeen: null,
            kind: location.kind,
            observedVersion: null,
            reason: 'Source not found',
          });
        }
        continue;
      }
      let observedVersion: string | null = null;
      const cached = this.versionCache.get(location.integrationId);
      if (cached && Date.now() - cached.at < VERSION_CACHE_TTL_MS) {
        observedVersion = cached.value;
      } else {
        try {
          observedVersion = await this.readVersion({
            integrationId: location.integrationId,
            path: location.path,
            kind: location.kind,
          }, signal);
        } catch {
          // Version metadata is optional: an unreadable log must not hide a detected tool.
          observedVersion = null;
        }
        // An aborted scan must not cache a partial result, but the tool that was
        // already detected must still be reported.
        if (signal.aborted) {
          observedVersion = null;
        } else {
          this.versionCache.set(location.integrationId, { value: observedVersion, at: Date.now() });
        }
      }
      entries.set(location.integrationId, {
        integrationId: location.integrationId,
        found: true,
        lastSeen: probed.lastModifiedAt,
        kind: location.kind,
        observedVersion,
      });
    }
    return [...entries.values()];
  }

  /**
   * Machine-independent read hints for the catalog: the first approved root per
   * integration with the home directory collapsed to `~`. Absolute paths stay on
   * the host; unresolved roots are omitted rather than guessed.
   */
  sourceRoots(): Readonly<Record<Id, string>> {
    const hints: Record<Id, string> = {};
    for (const location of this.knownLocations()) {
      if (hints[location.integrationId] !== undefined) continue;
      const relative = homeRelative(location.path, this.home);
      if (relative !== null) hints[location.integrationId] = relative;
    }
    return hints;
  }

  /** Expands the catalog with the injected host facts; no other path is ever probed. */
  private knownLocations(): readonly KnownLocation[] {
    const context: CatalogContext = {
      home: this.home,
      appData: this.appData,
      localAppData: this.localAppData,
      env: this.env,
      platform: this.platform,
    };
    const locations: KnownLocation[] = [];
    for (const entry of TOOL_CATALOG) {
      for (const location of entry.locations(context)) {
        locations.push({ integrationId: entry.integrationId, path: location.path, kind: location.kind });
      }
    }
    return locations;
  }
}
