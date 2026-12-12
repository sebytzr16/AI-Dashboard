import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const renameGate = vi.hoisted(() => ({
  reached: null as null | (() => void),
  release: null as null | (() => void),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rename: async (from: string, to: string): Promise<void> => {
      if (renameGate.reached !== null) {
        const reached = renameGate.reached;
        renameGate.reached = null;
        reached();
        await new Promise<void>((resolve) => {
          renameGate.release = resolve;
        });
      }
      return actual.rename(from, to);
    },
  };
});

import { atomicTempPath, recoverAtomicWrite, writeJsonAtomic } from '../../src/settings/storage.js';

const directories: string[] = [];

function dataDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'aidash-storage-'));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('atomic JSON writes', () => {
  it('promotes a complete temp that is newer than the committed document', () => {
    const directory = dataDir();
    const file = join(directory, 'settings.json');
    writeFileSync(file, JSON.stringify({ version: 1 }), 'utf8');
    const temp = atomicTempPath(file);
    writeFileSync(temp, JSON.stringify({ version: 2 }), 'utf8');

    recoverAtomicWrite(file);

    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 2 });
    expect(readdirSync(directory).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('keeps the committed document over a partial newer temp', () => {
    const directory = dataDir();
    const file = join(directory, 'settings.json');
    writeFileSync(file, JSON.stringify({ version: 1 }), 'utf8');
    writeFileSync(atomicTempPath(file), '{ partially written', 'utf8');

    recoverAtomicWrite(file);

    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1 });
    expect(readdirSync(directory).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('ignores a temp larger than the persisted document bound', () => {
    const directory = dataDir();
    const file = join(directory, 'settings.json');
    writeFileSync(file, JSON.stringify({ version: 1 }), 'utf8');
    const temp = atomicTempPath(file);
    writeFileSync(temp, JSON.stringify({ version: 2, padding: 'x'.repeat(80 * 1024) }), 'utf8');

    recoverAtomicWrite(file);

    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1 });
    expect(existsSync(temp)).toBe(false);
  });

  it('ignores a temp that belongs to a sibling file sharing the prefix', () => {
    const directory = dataDir();
    const file = join(directory, 'settings.json');
    const sibling = join(directory, 'settings.json.bak.tmp');
    writeFileSync(file, JSON.stringify({ version: 1 }), 'utf8');
    writeFileSync(sibling, JSON.stringify({ version: 2 }), 'utf8');

    recoverAtomicWrite(file);

    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1 });
    expect(existsSync(sibling)).toBe(true);
  });

  it('leaves the temp of an in-flight write alone so its rename still lands', async () => {
    const directory = dataDir();
    const file = join(directory, 'settings.json');
    writeFileSync(file, JSON.stringify({ version: 1 }), 'utf8');
    try {
      const renaming = new Promise<void>((resolve) => {
        renameGate.reached = resolve;
        renameGate.release = null;
      });
      const write = writeJsonAtomic(file, { version: 2 });
      await renaming;
      // Startup recovery of a second instance must not consume the writer's temp.
      recoverAtomicWrite(file);
      expect(readdirSync(directory).filter((name) => name.endsWith('.tmp'))).toHaveLength(1);
      renameGate.release?.();
      await expect(write).resolves.toBeUndefined();
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 2 });
    } finally {
      renameGate.reached = null;
      renameGate.release?.();
      renameGate.release = null;
    }
  });
});
