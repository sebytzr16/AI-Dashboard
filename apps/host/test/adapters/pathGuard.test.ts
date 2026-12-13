import { mkdir, mkdtemp, open, rename, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { PathDeniedError, PathGuard } from '../../src/adapters/shared/pathGuard.js';
import { cleanupTempDirs, makeHome } from './support.js';

afterAll(cleanupTempDirs);

describe('PathGuard', () => {
  it('T3 never opens a denylisted credential file and reports the denial', async () => {
    const root = await makeHome('guard');
    const sessionFile = join(root, 'sessions', 'rollout-synthetic.jsonl');
    const authFile = join(root, 'sessions', 'auth.json');
    await mkdir(join(root, 'sessions'), { recursive: true });
    await writeFile(sessionFile, '{}\n', 'utf8');
    await writeFile(authFile, '{"token":"never-read"}\n', 'utf8');

    const opened: string[] = [];
    const openFn = async (filePath: string, flags: 'r'): Promise<FileHandle> => {
      opened.push(filePath);
      return open(filePath, flags);
    };
    const guard = new PathGuard({ roots: [root], openFn });

    const handle = await guard.openReadOnly(sessionFile);
    await handle.close();
    expect(opened).toEqual([sessionFile]);

    await expect(guard.openReadOnly(authFile)).rejects.toBeInstanceOf(PathDeniedError);
    expect(opened).toEqual([sessionFile]);
    expect(guard.isAllowed(authFile)).toBe(false);
  });

  it('rejects paths outside the allowlist before opening', async () => {
    const root = await makeHome('guard-root');
    const outside = await makeHome('guard-outside');
    const outsideFile = join(outside, 'session.jsonl');
    await writeFile(outsideFile, '{}\n', 'utf8');

    const openFn = vi.fn(async (_filePath: string, _flags: 'r'): Promise<FileHandle> => {
      throw new Error('must not be called');
    });
    const guard = new PathGuard({ roots: [root], openFn });

    await expect(guard.openReadOnly(outsideFile)).rejects.toBeInstanceOf(PathDeniedError);
    expect(openFn).not.toHaveBeenCalled();
  });

  it('rejects linked roots and intermediate directories and skips them during enumeration', async ({ skip }) => {
    const fixture = await mkdtemp(join(tmpdir(), 'aidash-guard-links-'));
    const root = join(fixture, 'root');
    const target = join(fixture, 'target');
    const targetFile = join(target, 'session.jsonl');
    const link = join(root, 'linked');
    const allowed = join(root, 'allowed.jsonl');
    const denied = join(root, 'auth.json');
    let linked = false;
    try {
      await mkdir(root);
      await mkdir(target);
      await writeFile(targetFile, '{}\n');
      await writeFile(allowed, '{}\n');
      await writeFile(denied, '{}\n');
      try {
        await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
        linked = true;
      } catch (error) {
        if (!['EACCES', 'EPERM', 'ENOSYS', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        skip();
        return;
      }

      const openFn = vi.fn(open);
      const guard = new PathGuard({ roots: [root], openFn });
      const linkedFile = join(link, 'session.jsonl');
      const linkedRoot = new PathGuard({ roots: [link], openFn });
      await expect(linkedRoot.openReadOnly(linkedFile)).rejects.toBeInstanceOf(PathDeniedError);
      await expect(guard.openReadOnly(linkedFile)).rejects.toBeInstanceOf(PathDeniedError);
      await expect(guard.statPath(link)).rejects.toBeInstanceOf(PathDeniedError);
      await expect(guard.listDirectory(link)).rejects.toBeInstanceOf(PathDeniedError);
      expect(openFn).not.toHaveBeenCalled();
      await expect(guard.listDirectory(root)).resolves.toEqual([allowed]);
    } finally {
      const cleanup = async (step: () => Promise<unknown>): Promise<void> => {
        try {
          await step();
        } catch {
          // Best-effort teardown: one failed removal must not skip the rest.
        }
      };
      if (linked) {
        // unlink fails on a Windows junction; rmdir removes the link itself.
        await cleanup(() => rmdir(link));
        await cleanup(() => rm(link, { recursive: true, force: true }));
      }
      for (const file of [allowed, denied, targetFile]) await cleanup(() => unlink(file));
      for (const directory of [root, target, fixture]) await cleanup(() => rmdir(directory));
    }
  });

  it('bounds enumeration and returns only immediate children', async () => {
    const root = await makeHome('guard-list');
    const nested = join(root, 'sessions');
    const file = join(root, 'session.jsonl');
    await mkdir(nested);
    await writeFile(join(nested, 'nested.jsonl'), '{}\n');
    await writeFile(file, '{}\n');

    const guard = new PathGuard({ roots: [root] });
    expect(await guard.listDirectory(root, 1)).toHaveLength(1);
    expect((await guard.listDirectory(root)).slice().sort()).toEqual([file, nested].sort());
    await expect(guard.listDirectory(root, Infinity)).rejects.toBeInstanceOf(RangeError);
  });

  it('charges denied children to the raw page and resumes beyond them', async () => {
    const root = await makeHome('guard-page');
    const allowed = join(root, 'session.jsonl');
    await writeFile(allowed, '{}\n');
    await writeFile(join(root, 'chat-token.conversation.json'), '{}\n');

    const guard = new PathGuard({ roots: [root] });
    const cursor = await guard.openDirectoryCursor(root, 1);
    try {
      const first = await cursor.read(1);
      const second = await cursor.read(1);
      expect(first.truncated).toBe(true);
      // The second page ends exactly at the directory end, so it is not truncated.
      expect(second.truncated).toBe(false);
      expect([first.children.length, second.children.length].sort()).toEqual([0, 1]);
      expect([...first.children, ...second.children]).toEqual([allowed]);
      await expect(cursor.read(1)).resolves.toEqual({ children: [], truncated: false });
    } finally {
      await cursor.close();
    }
  });

  it('does not report truncation when the directory ends exactly at the limit', async () => {
    const root = await makeHome('guard-exact');
    await writeFile(join(root, 'a.jsonl'), '{}\n');
    await writeFile(join(root, 'b.jsonl'), '{}\n');

    const guard = new PathGuard({ roots: [root] });
    const exact = await guard.listDirectoryPage(root, 2);
    expect(exact.children).toHaveLength(2);
    expect(exact.truncated).toBe(false);

    const bounded = await guard.listDirectoryPage(root, 1);
    expect(bounded.children).toHaveLength(1);
    expect(bounded.truncated).toBe(true);
  });

  it('closes the handle if it refers to a different file than the validated path', async () => {
    const fixture = await makeHome('guard-fd');
    const root = join(fixture, 'root');
    const requested = join(root, 'session.jsonl');
    const outside = join(fixture, 'outside.jsonl');
    await mkdir(root);
    await writeFile(requested, '{}\n');
    await writeFile(outside, '{}\n');

    const handle = await open(outside, 'r');
    const guard = new PathGuard({ roots: [root], openFn: async () => handle });
    try {
      await expect(guard.openReadOnly(requested)).rejects.toThrow('opened file differs');
      expect(handle.fd).toBe(-1);
    } finally {
      await handle.close();
    }
  });

  it('closes the validated handle if its path changes during open', async () => {
    const root = await makeHome('guard-swap');
    const requested = join(root, 'session.jsonl');
    const original = join(root, 'original.jsonl');
    await writeFile(requested, '{}\n');

    const handle = await open(requested, 'r');
    const guard = new PathGuard({ roots: [root], openFn: async () => {
      await rename(requested, original);
      await writeFile(requested, '{}\n');
      return handle;
    } });
    try {
      await expect(guard.openReadOnly(requested)).rejects.toThrow('path changed during access');
      expect(handle.fd).toBe(-1);
    } finally {
      await handle.close();
    }
  });

  it('denylists key, environment and keychain paths inside an allowed root', async () => {
    const root = await makeHome('guard-names');
    const guard = new PathGuard({ roots: [root], openFn: async () => { throw new Error('no open'); } });
    for (const name of ['auth.json', 'credentials.json', 'server.pem', 'server.key', '.env.local', 'installation_id', 'api-token.txt']) {
      expect(guard.isAllowed(join(root, 'sessions', name)), name).toBe(false);
    }
    expect(guard.isAllowed(join(root, 'sessions', 'rollout-2026-11-28.jsonl'))).toBe(true);
  });
});
