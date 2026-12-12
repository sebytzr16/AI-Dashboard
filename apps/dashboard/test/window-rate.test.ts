import { describe, expect, it } from 'vitest';
import { windowRate } from '../src/store/metrics';

describe('windowRate', () => {
  it('averages one-second token buckets over the covered span', () => {
    const end = 120_000;
    const { rate, deltaPercent } = windowRate([{ t: 70_000, v: 600 }, { t: 110_000, v: 1_200 }], end);
    // 1,800 tokens covered from 70 s to 120 s: 50 s, not a fixed minute.
    expect(rate).toBe(36);
    expect(deltaPercent).toBe(100);
  });

  it('returns null delta when the older half was empty and null rate with no points', () => {
    // One 1 s bucket at the end of the window is a 1 s covered span.
    expect(windowRate([{ t: 119_000, v: 60 }], 120_000)).toEqual({ rate: 60, deltaPercent: null, peak: 60 });
    expect(windowRate([], 120_000)).toEqual({ rate: null, deltaPercent: null, peak: null });
    expect(windowRate([{ t: 10_000, v: 999 }], 120_000).rate).toBe(0);
  });
});
