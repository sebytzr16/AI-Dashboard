import { execFile } from 'node:child_process';
import { platform } from 'node:os';
import { performance } from 'node:perf_hooks';
import type { NetworkCategory, NetworkProfile } from '@aidash/contracts';

/**
 * A read-only Windows query; it never touches the network or changes state.
 * The console output encoding is forced to UTF-8 so non-ASCII interface aliases
 * survive the pipe and still match the adapter names in Settings.
 */
export const PROFILE_COMMAND = '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); Get-NetConnectionProfile | Select-Object InterfaceAlias,NetworkCategory | ConvertTo-Json';
export const PROFILE_TIMEOUT_MS = 3_000;
export const PROFILE_TTL_MS = 60_000;

const MAX_ALIAS_LENGTH = 128;

// A Map keeps inherited names such as "constructor" from resolving as categories.
const CATEGORY_BY_VALUE = new Map<string, NetworkCategory>([
  ['0', 'Public'],
  ['1', 'Private'],
  ['2', 'DomainAuthenticated'],
  ['public', 'Public'],
  ['private', 'Private'],
  ['domainauthenticated', 'DomainAuthenticated'],
]);

let cache: { expiresAt: number; value: Promise<readonly NetworkProfile[]> } | undefined;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** PowerShell serializes the enum as a number on some builds and a name on others. */
export function normalizeNetworkCategory(value: unknown): NetworkCategory {
  if (typeof value === 'number') return CATEGORY_BY_VALUE.get(String(value)) ?? 'Unknown';
  if (typeof value === 'string') return CATEGORY_BY_VALUE.get(value.trim().toLowerCase()) ?? 'Unknown';
  return 'Unknown';
}

/** Parse ConvertTo-Json output (one object or an array). Malformed input yields []. */
export function parseNetworkProfiles(raw: string): NetworkProfile[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const entries = Array.isArray(parsed) ? parsed : [parsed];
  const profiles: NetworkProfile[] = [];
  for (const entry of entries) {
    if (!isPlainObject(entry)) continue;
    const rawAlias = typeof entry.InterfaceAlias === 'string' ? entry.InterfaceAlias.trim() : '';
    const alias = rawAlias.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, MAX_ALIAS_LENGTH);
    if (alias.length === 0) continue;
    profiles.push({ interfaceAlias: alias, category: normalizeNetworkCategory(entry.NetworkCategory) });
  }
  return profiles;
}

function queryProfiles(): Promise<readonly NetworkProfile[]> {
  return new Promise((resolve) => {
    try {
      execFile(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', PROFILE_COMMAND],
        { encoding: 'utf8', timeout: PROFILE_TIMEOUT_MS, windowsHide: true },
        (error, stdout) => {
          resolve(error ? [] : parseNetworkProfiles(typeof stdout === 'string' ? stdout : String(stdout)));
        },
      );
    } catch {
      resolve([]);
    }
  });
}

/**
 * Windows network categories, cached for 60 s. Resolves [] on a failed query and
 * undefined on a platform that cannot report them, so the settings field is omitted
 * instead of being mistaken for "supported but empty".
 */
export function readNetworkProfiles(): Promise<readonly NetworkProfile[] | undefined> {
  try {
    if (platform() !== 'win32') return Promise.resolve(undefined);
    // A monotonic clock: forwarding the wall clock must not shorten the cache.
    const now = performance.now();
    if (cache !== undefined && now < cache.expiresAt) return cache.value;
    const value = queryProfiles();
    cache = { expiresAt: now + PROFILE_TTL_MS, value };
    return value;
  } catch {
    return Promise.resolve([]);
  }
}

/** Test seam so each case starts from an empty cache. */
export function resetNetworkProfileCache(): void {
  cache = undefined;
}
