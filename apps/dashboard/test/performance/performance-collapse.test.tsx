// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { act } from 'react-dom/test-utils';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { AgentInstance } from '@aidash/contracts';
import { Panel } from '../../src/components/ui/Panel';
import {
  ContextOccupancyPanel, QuotaPanel, TokenBreakdownPanel,
} from '../../src/screens/performance/parts';
import { SpeedSeriesPanel } from '../../src/screens/performance/SpeedSeriesPanel';
import type {
  AgentContextRow, AgentShare, BreakdownRow, PerfTotals, QuotaRow, SpeedSeries,
} from '../../src/screens/performance/helpers';

// uPlot reads matchMedia at import time; jsdom has none.
vi.hoisted(() => Object.defineProperty(window, 'matchMedia', {
  configurable: true,
  value: (query: string): MediaQueryList => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }),
}));

/**
 * Performance cards collapse through the shared Panel chevron: the three top rows stay
 * visible, the rest are hidden until the header chevron is tapped. uPlot and
 * ResizeObserver do not exist in jsdom, so the chart is stubbed to its outer div.
 */
vi.mock('../../src/components/charts/LineChart', async () => {
  const { createElement } = await import('react');
  return {
    LineChart: ({ label }: { label: string }) => createElement('div', {
      className: 'line-chart', role: 'img', 'aria-label': label,
    }),
  };
});

let container!: HTMLDivElement;
let root!: Root;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

/** Fresh container + root, the way a page reload rebuilds the tree. Leaves localStorage alone. */
function resetRoot(): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
}

beforeEach(() => {
  window.localStorage.clear();
  resetRoot();
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

async function mount(ui: ReactElement): Promise<void> {
  await act(async () => {
    root.render(ui);
  });
}

function chevron(): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>('button.panel-collapse');
  expect(button).not.toBeNull();
  return button!;
}

function collapseCount(): string | null {
  return container.querySelector('.panel-collapse-count')?.textContent?.trim() ?? null;
}

async function click(element: Element): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

function agent(id: string): AgentInstance {
  return {
    id,
    workSessionId: 'ws1',
    connectionId: 'connection:1',
    name: `Agent ${id}`,
    runtimeSessionIds: [],
    parentAgentId: null,
    status: 'active',
    statusProvenance: { quality: 'exact', method: 'reported' },
    lastObservedAt: '2026-11-28T09:59:00.000Z',
  };
}

function contextRow(id: string, index: number, percent: number | null): AgentContextRow {
  return {
    agent: agent(id),
    index,
    context: percent === null ? null : { used: percent * 1_000, max: 100_000, percent, quality: 'exact' },
  };
}

const TOTALS: PerfTotals = {
  total: { value: 10_000, quality: 'derived' },
  input: { value: 4_000, quality: 'exact' },
  output: { value: 3_000, quality: 'exact' },
  cacheRead: { value: 2_000, quality: 'exact' },
  cacheWrite: { value: 1_000, quality: 'exact' },
  rate: { value: 12, quality: 'exact' },
  cost: { value: null, quality: 'unavailable' },
  errors: { value: 0, quality: 'exact' },
  requests: { value: null, quality: 'unavailable' },
};

function rows(count: number, prefix: string): BreakdownRow[] {
  return Array.from({ length: count }, (_, index) => ({
    label: `${prefix} ${index + 1}`,
    value: (count - index) * 100,
  }));
}

function shares(count: number): AgentShare[] {
  return Array.from({ length: count }, (_, index) => ({
    agent: agent(`s${index + 1}`),
    index,
    value: (count - index) * 100,
  }));
}

function speedSeries(count: number): SpeedSeries[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `s${index + 1}`,
    label: `Agent s${index + 1}`,
    points: [{ t: 2_000, v: index + 1 }],
    latest: index + 1,
    tone: 'cyan' as const,
  }));
}

describe('context occupancy collapse', () => {
  it('keeps the three highest-usage agents and the Not reported line while collapsed', async () => {
    const items = [
      contextRow('a1', 0, 90),
      contextRow('a2', 1, 75),
      contextRow('a3', 2, 60),
      contextRow('a4', 3, 45),
      contextRow('a5', 4, 20),
      contextRow('a6', 5, null),
    ];
    await mount(<ContextOccupancyPanel rows={items} nameOf={(entry) => entry.name} />);

    expect(container.querySelectorAll('.context-meter')).toHaveLength(3);
    expect(collapseCount()).toBe('3 of 6');
    expect(container.textContent).toContain('Agent a1');
    expect(container.textContent).not.toContain('Agent a4');
    expect(container.textContent).toContain('Not reported:');
    expect(container.textContent).toContain('Agent a6');

    await click(chevron());
    expect(container.querySelectorAll('.context-meter')).toHaveLength(5);
    expect(collapseCount()).toBeNull();
    expect(container.textContent).toContain('Agent a4');
  });
});

describe('token breakdown collapse', () => {
  it('cuts every bar list and the share legend to three rows', async () => {
    await mount(
      <TokenBreakdownPanel
        totals={TOTALS}
        byModel={rows(5, 'Model')}
        byProvider={rows(4, 'Provider')}
        shares={shares(5)}
        nameOf={(entry) => entry.name}
      />,
    );

    const list = (label: string): number => (
      container.querySelector(`[aria-label="${label}"]`)?.querySelectorAll('.bar-row').length ?? 0
    );
    expect(list('Tokens by model')).toBe(3);
    expect(list('Tokens by provider')).toBe(3);
    expect(list('Token segments')).toBe(3);
    expect(container.querySelectorAll('.perf-share-legend .donut-legend-row')).toHaveLength(3);
    expect(collapseCount()).toBe('3 of 5');

    await click(chevron());
    expect(list('Tokens by model')).toBe(5);
    expect(list('Tokens by provider')).toBe(4);
    expect(list('Token segments')).toBe(4);
    expect(container.querySelectorAll('.perf-share-legend .donut-legend-row')).toHaveLength(5);
    expect(collapseCount()).toBeNull();
  });
});

describe('quota collapse', () => {
  it('shows one row per reporting agent and only the first three when collapsed', async () => {
    const quotaRows: QuotaRow[] = Array.from({ length: 5 }, (_, index) => ({
      agent: agent(`q${index + 1}`),
      index,
      percent: 80 - index * 10,
      quality: 'estimated' as const,
      note: `Resets ${index + 1}:00`,
    }));
    await mount(<QuotaPanel rows={quotaRows} nameOf={(entry) => entry.name} />);

    expect(container.querySelectorAll('.perf-quota')).toHaveLength(3);
    expect(collapseCount()).toBe('3 of 5');

    await click(chevron());
    expect(container.querySelectorAll('.perf-quota')).toHaveLength(5);
  });
});

describe('live speed collapse', () => {
  const LIVE_SPEED_KEY = 'aidash.collapse.performance.live-speed';

  function liveSpeed(): ReactElement {
    const series = speedSeries(5);
    return (
      <Panel
        title="Live speed"
        collapsible={{ storageKey: 'performance.live-speed', total: series.length, limit: 4 }}
      >
        <SpeedSeriesPanel series={series} foldedCount={2} />
      </Panel>
    );
  }

  it('keeps the first four chart cells (one full 4-column row) and the folded-agents note', async () => {
    await mount(liveSpeed());

    expect(container.querySelectorAll('.perf-series')).toHaveLength(4);
    expect(collapseCount()).toBe('4 of 5');
    expect(container.textContent).toContain('2 more agents folded into Others.');

    await click(chevron());
    expect(container.querySelectorAll('.perf-series')).toHaveLength(5);
  });

  it('persists the expanded card and keeps it expanded across a remount', async () => {
    // Nothing is written until the user taps: the default (collapsed) is not persisted.
    await mount(liveSpeed());
    expect(window.localStorage.getItem(LIVE_SPEED_KEY)).toBeNull();

    await click(chevron());

    // '0' is the expanded flag, so a reload cannot silently re-collapse the card.
    expect(window.localStorage.getItem(LIVE_SPEED_KEY)).toBe('0');
    expect(container.querySelectorAll('.perf-series')).toHaveLength(5);
    expect(collapseCount()).toBeNull();

    // Remount from scratch (no localStorage clear): the stored flag must win over the default.
    await act(async () => {
      root.unmount();
    });
    container.remove();
    resetRoot();

    await mount(liveSpeed());

    expect(window.localStorage.getItem(LIVE_SPEED_KEY)).toBe('0');
    expect(container.querySelectorAll('.perf-series')).toHaveLength(5);
    expect(collapseCount()).toBeNull();
    expect(chevron().getAttribute('aria-expanded')).toBe('true');
  });
});
