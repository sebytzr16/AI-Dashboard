import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { projectIdFor, projectNameFor, projectRootFor } from '../../src/adapters/shared/eventSupport.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aidash-project-root-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function posix(path: string): string {
  return path.replace(/\\/g, '/');
}

function dir(...segments: string[]): string {
  const path = join(root, ...segments);
  mkdirSync(path, { recursive: true });
  return path;
}

/** Creates a linked worktree whose `.git` file points at `<main>/.git/worktrees/x`. */
function linkedWorktree(main: string, name = 'worktree'): string {
  const worktreeMeta = dir('main', '.git', 'worktrees', 'x');
  const worktree = dir(name);
  writeFileSync(join(worktree, '.git'), `gitdir: ${posix(worktreeMeta)}\n`, 'utf8');
  return worktree;
}

describe('projectRootFor', () => {
  it('uses a plain repository root as the project root', () => {
    const repo = dir('repo');
    mkdirSync(join(repo, '.git'));
    expect(projectRootFor(repo)).toBe(posix(repo));
  });

  it('collapses a repository subfolder to the repository root', () => {
    const repo = dir('repo');
    mkdirSync(join(repo, '.git'));
    const sub = dir('repo', 'src', 'nested');
    expect(projectRootFor(sub)).toBe(posix(repo));
  });

  it('maps a linked worktree back to its main repository', () => {
    const main = dir('main');
    mkdirSync(join(main, '.git'));
    const worktree = linkedWorktree(main);
    expect(projectRootFor(worktree)).toBe(posix(main));
  });

  it('falls back to the string rule for a Claude worktree without git metadata', () => {
    const worktree = dir('plain', '.claude', 'worktrees', 'x');
    expect(projectRootFor(worktree)).toBe(posix(join(root, 'plain')));
  });

  it('keeps a non-git folder unchanged', () => {
    const loose = dir('loose');
    expect(projectRootFor(loose)).toBe(posix(loose));
  });

  it('returns undefined without a working directory', () => {
    expect(projectRootFor(null)).toBeUndefined();
    expect(projectRootFor('')).toBeUndefined();
  });
});

describe('project identity uses the repository root', () => {
  it('shares one id and name between a repo, its subfolder and a linked worktree', () => {
    const main = dir('main');
    mkdirSync(join(main, '.git'));
    const sub = dir('main', 'src');
    const worktree = linkedWorktree(main);

    const id = projectIdFor(main);
    expect(id).toMatch(/^project:[0-9a-f]{16}$/);
    expect(projectIdFor(sub)).toBe(id);
    expect(projectIdFor(worktree)).toBe(id);
    expect(projectNameFor(main)).toBe('main');
    expect(projectNameFor(sub)).toBe('main');
    expect(projectNameFor(worktree)).toBe('main');
  });

  it('uses the main folder name for a Claude worktree without git metadata', () => {
    const main = dir('plain');
    const worktree = dir('plain', '.claude', 'worktrees', 'x');
    expect(projectIdFor(worktree)).toBe(projectIdFor(main));
    expect(projectNameFor(worktree)).toBe('plain');
  });
});
