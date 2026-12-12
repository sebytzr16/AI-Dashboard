// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
// uPlot reads matchMedia at import time; jsdom has none.
vi.hoisted(() => Object.defineProperty(window, 'matchMedia', { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }) }));
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { LineChart, formatTimeLabels, timeRange, toAligned } from '../src/components/charts/LineChart';

/**
 * Regression: a lone sample used to reach uPlot as a zero-width time span, which uPlot widened
 * to a ~1000-day axis (midnight ticks reading "0:00") and drew the point at the far left.
 */

// Local wall clock so the label assertions hold in any timezone.
const T = new Date(2026, 0, 1, 10, 3, 20).getTime();

describe('LineChart with one sample', () => {
  it('renders on a last-60-seconds window ending at the sample', () => {
    const [xs, ys] = toAligned([{ t: T, v: 42 }]);
    expect(xs).toEqual([T / 1000 - 60, T / 1000]);
    expect(ys).toEqual([null, 42]);
  });

  it('keeps real clock labels instead of collapsing to 0:00', () => {
    const [xs] = toAligned([{ t: T, v: 42 }]);
    const start = xs[0] as number;
    const labels = formatTimeLabels([start, start + 20, start + 40]);
    expect(labels).toEqual(['10:02:20', '10:02:40', '10:03:00']);
    expect(labels.every((label) => label !== '0:00' && label !== '0:00:00')).toBe(true);
  });

  it('leaves series with two or more samples untouched', () => {
    const [xs, ys] = toAligned([{ t: T, v: 1 }, { t: T + 5_000, v: 2 }]);
    expect(xs).toEqual([T / 1000, T / 1000 + 5]);
    expect(ys).toEqual([1, 2]);
  });
});

describe('LineChart axis range', () => {
  it('keeps a real span as-is', () => {
    expect(timeRange(undefined, T - 60, T)).toEqual([T - 60, T]);
  });

  it('falls back to a last-60-seconds window for a zero-width span', () => {
    expect(timeRange(undefined, T, T)).toEqual([T - 60, T]);
  });
});

describe('LineChart accessible summary', () => {
  it('reports the newest value for a CPU chart by default', () => {
    const html = renderToStaticMarkup(createElement(LineChart, {
      points: [{ t: T, v: 42 }, { t: T + 1_000, v: 57 }],
      label: 'CPU percent for this agent',
      unit: '%',
    }));
    expect(html).toContain('CPU percent for this agent: 57 %');
    expect(html).not.toContain('CPU percent for this agent: 99');
  });

  it('reports the covered-span rate only when opted in', () => {
    const html = renderToStaticMarkup(createElement(LineChart, {
      points: [{ t: T, v: 100 }, { t: T + 1_000, v: 200 }],
      label: 'tokens per second',
      unit: 't/s',
      summary: 'window-rate',
    }));
    // 300 tokens over the 1 s covered span.
    expect(html).toContain('tokens per second: 300 t/s');
  });
});

describe('toAligned guards', () => {
  it('returns two empty series for no samples', () => {
    expect(toAligned([])).toEqual([[], []]);
  });

  it('pads a lone null sample to a real minute with no value', () => {
    expect(toAligned([{ t: T, v: null }])).toEqual([[T / 1000 - 60, T / 1000], [null, null]]);
  });

  it('treats a lone NaN sample as missing, not zero', () => {
    expect(toAligned([{ t: T, v: Number.NaN }])).toEqual([[T / 1000 - 60, T / 1000], [null, null]]);
  });
});
