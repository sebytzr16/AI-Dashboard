import { platform } from 'node:os';
import { performance } from 'node:perf_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  normalizeNetworkCategory, parseNetworkProfiles, PROFILE_COMMAND, PROFILE_TIMEOUT_MS, readNetworkProfiles,
  resetNetworkProfileCache,
} from '../../src/network/networkProfile.js';

const { execFileMock } = vi.hoisted(() => ({ execFileMock: vi.fn() }));

vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execFile: (...args: unknown[]) => execFileMock(...args),
}));
vi.mock('node:os', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:os')>(),
  platform: vi.fn(),
}));

const json = (value: unknown): string => JSON.stringify(value);

let monotonic = 1_000_000;

beforeEach(() => {
  resetNetworkProfileCache();
  execFileMock.mockReset();
  vi.mocked(platform).mockReturnValue('win32');
  monotonic = 1_000_000;
  vi.spyOn(performance, 'now').mockImplementation(() => monotonic);
  vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
});

afterEach(() => {
  vi.mocked(platform).mockReset();
  vi.restoreAllMocks();
});

describe('parseNetworkProfiles', () => {
  it('forces UTF-8 console output before the alias query', () => {
    expect(PROFILE_COMMAND).toMatch(/\[Console\]::OutputEncoding\s*=\s*\[System\.Text\.UTF8Encoding\]/);
    expect(PROFILE_COMMAND.indexOf('OutputEncoding'))
      .toBeLessThan(PROFILE_COMMAND.indexOf('Get-NetConnectionProfile'));
  });

  it('round-trips a non-ASCII interface alias', () => {
    expect(parseNetworkProfiles(json([{ InterfaceAlias: 'Café Wi-Fi', NetworkCategory: 'Private' }])))
      .toEqual([{ interfaceAlias: 'Café Wi-Fi', category: 'Private' }]);
  });

  it('parses an array with numeric enum values', () => {
    expect(parseNetworkProfiles(json([
      { InterfaceAlias: 'Wi-Fi', NetworkCategory: 0 },
      { InterfaceAlias: 'Ethernet', NetworkCategory: 1 },
      { InterfaceAlias: 'Corp', NetworkCategory: 2 },
    ]))).toEqual([
      { interfaceAlias: 'Wi-Fi', category: 'Public' },
      { interfaceAlias: 'Ethernet', category: 'Private' },
      { interfaceAlias: 'Corp', category: 'DomainAuthenticated' },
    ]);
  });

  it('parses a single object with string enum values', () => {
    expect(parseNetworkProfiles(json({ InterfaceAlias: ' Wi-Fi ', NetworkCategory: 'Private' })))
      .toEqual([{ interfaceAlias: 'Wi-Fi', category: 'Private' }]);
  });

  it('drops malformed entries and never throws', () => {
    expect(parseNetworkProfiles('not json')).toEqual([]);
    expect(parseNetworkProfiles(json([
      null,
      { NetworkCategory: 1 },
      { InterfaceAlias: '', NetworkCategory: 1 },
      { InterfaceAlias: 'Wi-Fi', NetworkCategory: 99 },
    ]))).toEqual([{ interfaceAlias: 'Wi-Fi', category: 'Unknown' }]);
  });

  it('maps unknown categories to Unknown, including inherited object names', () => {
    expect(normalizeNetworkCategory(undefined)).toBe('Unknown');
    expect(normalizeNetworkCategory('garbage')).toBe('Unknown');
    expect(normalizeNetworkCategory('constructor')).toBe('Unknown');
    expect(normalizeNetworkCategory('__proto__')).toBe('Unknown');
    expect(normalizeNetworkCategory(0)).toBe('Public');
  });
});

describe('readNetworkProfiles', () => {
  it('returns undefined off Windows without running a child process', async () => {
    vi.mocked(platform).mockReturnValue('darwin');
    await expect(readNetworkProfiles()).resolves.toBeUndefined();
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('runs the read-only PowerShell query with a 3 s timeout and caches for 60 s', async () => {
    execFileMock.mockImplementation((_file, _args, _options, callback: (error: Error | null, stdout: string) => void) => {
      callback(null, json([{ InterfaceAlias: 'Wi-Fi', NetworkCategory: 0 }]));
    });

    await expect(readNetworkProfiles()).resolves.toEqual([{ interfaceAlias: 'Wi-Fi', category: 'Public' }]);
    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(execFileMock).toHaveBeenCalledWith(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', expect.stringContaining('Get-NetConnectionProfile')],
      expect.objectContaining({ timeout: PROFILE_TIMEOUT_MS, windowsHide: true }),
      expect.any(Function),
    );

    await readNetworkProfiles();
    expect(execFileMock).toHaveBeenCalledTimes(1);

    monotonic += 60_000;
    await readNetworkProfiles();
    expect(execFileMock).toHaveBeenCalledTimes(2);
  });

  it('uses a monotonic clock so a forward wall-clock change cannot expire the cache', async () => {
    execFileMock.mockImplementation((_file, _args, _options, callback: (error: Error | null, stdout: string) => void) => {
      callback(null, json([{ InterfaceAlias: 'Wi-Fi', NetworkCategory: 0 }]));
    });
    await readNetworkProfiles();
    expect(execFileMock).toHaveBeenCalledTimes(1);

    // A wall-clock forward jump must not shorten the 60 s monotonic window.
    vi.mocked(Date.now).mockReturnValue(1_000_000 + 3_600_000);
    monotonic += 1_000;
    await readNetworkProfiles();
    expect(execFileMock).toHaveBeenCalledTimes(1);

    monotonic += 59_000;
    await readNetworkProfiles();
    expect(execFileMock).toHaveBeenCalledTimes(2);
  });

  it('resolves [] instead of rejecting when the query fails', async () => {
    execFileMock.mockImplementation((_file, _args, _options, callback: (error: Error | null, stdout: string) => void) => {
      callback(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }), '');
    });
    await expect(readNetworkProfiles()).resolves.toEqual([]);
  });
});
