import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { DiscoveryIndex } from '../../src/adapters/shared/DiscoveryIndex.js';
import { cleanupTempDirs, makeHome } from './support.js';

afterAll(cleanupTempDirs);

const NOW = 1_800_000_000_000;
const HOT_WINDOW = 30 * 60 * 1000;

describe('DiscoveryIndex', () => {
  it('admits the newest new candidate before active incumbents and evicts the quietest live file', () => {
    const index = new DiscoveryIndex({ maxHot: 2, hotWindowMs: HOT_WINDOW, now: () => NOW });
    index.observe([
      { path: 'a', size: 1, mtimeMs: NOW - 300_000 },
      { path: 'b', size: 1, mtimeMs: NOW - 240_000 },
    ]);
    const first = index.selectHot({
      openPaths: [],
      isActive: (path) => path === 'a' || path === 'b',
      isTerminal: () => false,
    });
    expect(first.hot).toEqual(['b', 'a']);
    index.applyHot(first.hot);
    index.saveCheckpoint('a', { offset: 1, sessionId: 'a', model: null, status: 'active' });
    index.saveCheckpoint('b', { offset: 1, sessionId: 'b', model: null, status: 'active' });

    index.observe([{ path: 'c', size: 1, mtimeMs: NOW }]);
    const second = index.selectHot({
      openPaths: ['a', 'b'],
      isActive: (path) => path === 'a' || path === 'b',
      isTerminal: () => false,
    });

    expect(second.hot).toEqual(['c', 'b']);
    expect(second.evict).toEqual(['a']);
    index.close();
  });

  it('evicts terminal tailers before live ones and then the quietest live tailer', () => {
    const index = new DiscoveryIndex({ maxHot: 2, hotWindowMs: HOT_WINDOW, now: () => NOW });
    index.observe([
      { path: 'terminal', size: 1, mtimeMs: NOW - 1_000 },
      { path: 'liveOld', size: 1, mtimeMs: NOW - 2_000 },
      { path: 'liveNew', size: 1, mtimeMs: NOW - 500 },
    ]);
    for (const path of ['terminal', 'liveOld', 'liveNew']) {
      index.saveCheckpoint(path, { offset: 1, sessionId: path, model: null, status: null });
    }

    const first = index.selectHot({
      openPaths: ['terminal', 'liveOld', 'liveNew'],
      isActive: (path) => path !== 'terminal',
      isTerminal: (path) => path === 'terminal',
    });
    expect(first.evict).toEqual(['terminal']);
    expect(first.hot).toEqual(['liveNew', 'liveOld']);

    index.observe([{ path: 'fresh', size: 1, mtimeMs: NOW }]);
    const second = index.selectHot({
      openPaths: ['liveOld', 'liveNew'],
      isActive: (path) => path !== 'terminal',
      isTerminal: (path) => path === 'terminal',
    });
    expect(second.hot).toEqual(['fresh', 'liveNew']);
    expect(second.evict).toEqual(['liveOld']);
    index.close();
  });

  it('retains a promotion request when more changed files compete than hot slots', () => {
    const index = new DiscoveryIndex({ maxHot: 1, hotWindowMs: 0, now: () => NOW });
    index.observe([
      { path: 'incumbent', size: 10, mtimeMs: NOW - 500 },
      { path: 'first', size: 20, mtimeMs: NOW - 1_000 },
      { path: 'second', size: 20, mtimeMs: NOW - 2_000 },
    ]);
    for (const path of ['incumbent', 'first', 'second']) {
      index.saveCheckpoint(path, { offset: 10, sessionId: path, model: null, status: 'completed' });
    }
    index.requestPromotion('first', 20);
    index.requestPromotion('second', 20);

    const firstPass = index.selectHot({
      openPaths: ['incumbent'],
      isActive: () => false,
      isTerminal: () => true,
    });
    expect(firstPass.admit).toEqual(['first']);
    index.settlePromotion('first', 20);

    const secondPass = index.selectHot({
      openPaths: ['first'],
      isActive: () => false,
      isTerminal: () => true,
    });
    expect(secondPass.admit).toEqual(['second']);
    index.close();
  });

  it('bounds the dirty queue and requests a reconcile on overflow', () => {
    const index = new DiscoveryIndex({ maxDirty: 3, dirtyBatch: 2, now: () => NOW });
    for (const path of ['a', 'b', 'c', 'd', 'e']) index.markDirty(path);

    expect(index.consumeRepairRequest()).toBe(true);
    expect(index.consumeRepairRequest()).toBe(false);
    expect(index.takeDirty()).toEqual(['a', 'b']);
    expect(index.takeDirty()).toEqual(['c']);
    expect(index.takeDirty()).toEqual([]);
    index.close();
  });

  it('reports inventory drops and hot evictions in diagnostics', () => {
    const index = new DiscoveryIndex({ maxFiles: 2, now: () => NOW });
    index.observe([
      { path: 'a', size: 1, mtimeMs: NOW - 3_000 },
      { path: 'b', size: 1, mtimeMs: NOW - 2_000 },
    ]);
    index.applyHot(['a']);
    index.observe([{ path: 'd', size: 1, mtimeMs: NOW - 500 }]);

    index.applyHot(['d']);
    const diagnostics = index.diagnostics();
    expect(diagnostics.filesSeen).toBe(3);
    expect(diagnostics.evicted).toBe(1);
    expect(diagnostics.skippedReasons['inventory-cap']).toBe(1);
    expect(diagnostics.newestIgnoredAgeMs).toBe(2000);
    index.close();
  });

  it('returns false instead of crashing when a watched path cannot be opened', async () => {
    const root = await makeHome('discovery-watch');
    const index = new DiscoveryIndex({ now: () => NOW });
    expect(index.startWatching(join(root, 'missing'))).toBe(false);
    expect(index.isWatching()).toBe(false);
    index.close();
  });

  it('bounds the watcher fallback to the configured boundary instead of walking to the home or fs root', async () => {
    const home = await makeHome('discovery-boundary');
    const boundary = join(home, '.tool');
    const index = new DiscoveryIndex({ now: () => NOW, watchBoundary: boundary });
    try {
      expect(index.startWatching(join(boundary, 'sessions'))).toBe(false);
      const internals = index as unknown as { watchers: Map<string, unknown> };
      expect(internals.watchers.size).toBe(0);
    } finally {
      index.close();
    }
  });
});

it('protects quiet active paths from inventory trimming', () => {
  const index = new DiscoveryIndex({ maxFiles: 2, maxHot: 1, hotWindowMs: 0, now: () => NOW });
  index.observe([{ path: 'live', size: 1, mtimeMs: NOW - 4000 }], true);
  index.saveCheckpoint('live', { offset: 1, sessionId: 'live', model: null, status: 'active' });
  index.applyHot(['live']);
  index.observe([
    { path: 'first', size: 1, mtimeMs: NOW - 2000 },
    { path: 'second', size: 1, mtimeMs: NOW - 1000 },
  ], true);
  index.applyHot(['live']);
  expect(index.has('live')).toBe(true);
  expect(index.has('first')).toBe(false);
  expect(index.diagnostics().filesSeen).toBe(3);
  expect(index.selectHot({ openPaths: ['live'], isActive: (path) => path === 'live' }).evict).toEqual([]);
});

it('retains a bounded known-path record when inventory trimming drops an entry', () => {
  const index = new DiscoveryIndex({ maxFiles: 2, maxHot: 1, hotWindowMs: 0, now: () => NOW });
  index.observe([
    { path: 'dropped', size: 10, mtimeMs: NOW - 3_000 },
    { path: 'kept', size: 10, mtimeMs: NOW - 2_000 },
    { path: 'hot', size: 10, mtimeMs: NOW - 1_000 },
  ], true);
  index.applyHot(['hot']);

  expect(index.has('dropped')).toBe(false);
  expect(index.repairPaths(10)).toContain('dropped');
  expect(index.observeOne({ path: 'dropped', size: 20, mtimeMs: NOW }).changed).toBe(true);
  index.close();
});

it('does not let overflow newcomers displace newer live tailers', () => {
  const index = new DiscoveryIndex({ maxHot: 1, now: () => NOW });
  index.observe([{ path: 'initial', size: 1, mtimeMs: NOW - 2000 }], true);
  index.applyHot(['initial']);
  index.observe([
    { path: 'newest', size: 1, mtimeMs: NOW },
    { path: 'overflow', size: 1, mtimeMs: NOW - 1000 },
  ]);
  expect(index.selectHot({ openPaths: ['initial'], isActive: () => true }).hot).toEqual(['newest']);
  index.applyHot(['newest']);
  expect(index.selectHot({ openPaths: ['newest'], isActive: (path) => path === 'newest' }).hot).toEqual(['newest']);
});

it('recognizes equal-size replacement and resets an obsolete promotion target', () => {
  const index = new DiscoveryIndex({ maxHot: 1, hotWindowMs: 0, now: () => NOW });
  const original = { path: 'path', size: 20, mtimeMs: NOW - 1000, identity: { dev: 1, ino: 1, birthtimeMs: 1 } };
  index.observe([original], true);
  index.requestPromotion('path', 20);
  expect(index.observeOne({ ...original, identity: { ...original.identity, ino: 2 } }).changed).toBe(true);
  index.observeOne({ ...original, size: 5 });
  index.requestPromotion('path', 5);
  index.settlePromotion('path', 5);
  expect(index.selectHot({ openPaths: [] }).hot).toEqual([]);
});

it('bounds the observation history like the checkpoint map', () => {
  const index = new DiscoveryIndex({ maxCheckpoints: 4, maxFiles: 8, now: () => NOW });
  for (let count = 0; count < 20; count++) {
    index.observe([{ path: `p${count}`, size: 1, mtimeMs: NOW }]);
  }
  const internals = index as unknown as { observedPaths: Map<string, unknown> };
  expect(internals.observedPaths.size).toBe(4);
  expect(index.diagnostics().filesSeen).toBe(4);
  index.close();
});

it('retires a forgotten path from checkpoints and the repair set', () => {
  const index = new DiscoveryIndex({ now: () => NOW });
  index.observe([{ path: 'gone', size: 10, mtimeMs: NOW }]);
  index.saveCheckpoint('gone', { offset: 10, sessionId: 'gone', model: null, status: 'completed' });
  index.forget('gone');
  expect(index.checkpoint('gone')).toBeUndefined();
  expect(index.repairPaths(10)).not.toContain('gone');
  index.close();
});

it('re-arms discovery after taking the first batch in a burst', async () => {
  const onDue = vi.fn();
  const index = new DiscoveryIndex({ onDue, debounceMs: 5 });
  try {
    for (let count = 0; count < 300; count++) index.markDirty(String(count));
    await vi.waitFor(() => expect(onDue).toHaveBeenCalledTimes(1));
    expect(index.takeDirty()).toHaveLength(256);
    await vi.waitFor(() => expect(onDue).toHaveBeenCalledTimes(2));
    expect(index.takeDirty()).toHaveLength(44);
  } finally {
    index.close();
  }
});
