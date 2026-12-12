import { expect, it, vi } from 'vitest';
import { findTabletHost } from '../../src/net/tabletDiscovery';

it('tries the last origin first and bounds and cancels the same /24 scan', async () => {
  let peak = 0;
  let count = 0;
  let active = 0;
  const seen: string[] = [];
  const origin = 'https://192.168.1.210:4317';
  const matched = 'https://192.168.1.17:4317';
  const result = await findTabletHost(origin, async (candidate, signal) => {
    seen.push(candidate);
    if (candidate === origin) return false;
    count++;
    peak = Math.max(peak, ++active);
    try {
      return await new Promise<boolean>((resolve) => {
        signal.addEventListener('abort', () => resolve(false), { once: true });
        setTimeout(() => resolve(candidate === matched), 2);
      });
    } finally {
      active--;
    }
  });
  expect(result).toBe(matched);
  expect(seen[0]).toBe(origin);
  expect(peak).toBe(16);
  expect(count).toBeLessThan(40);
  expect(active).toBe(0);
  expect(seen.every((value) => /^https:\/\/192\.168\.1\.\d+:4317$/.test(value))).toBe(true);
});

it('frees a worker slot exactly at the 1.5 second deadline', async () => {
  vi.useFakeTimers();
  const origin = 'https://192.168.1.210:4317';
  const match = 'https://192.168.1.17:4317';
  const deadline = vi.fn();
  try {
    const result = findTabletHost(origin, (candidate, signal) => {
      if (candidate === origin || candidate === match) return Promise.resolve(candidate === match);
      return new Promise<boolean>((resolve) => signal.addEventListener('abort', () => {
        if (signal.reason?.name === 'TimeoutError') deadline();
        resolve(false);
      }, { once: true }));
    });
    await vi.advanceTimersByTimeAsync(1_499);
    expect(deadline).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(deadline).toHaveBeenCalledTimes(1);
    await expect(result).resolves.toBe(match);
  } finally {
    vi.useRealTimers();
  }
});
