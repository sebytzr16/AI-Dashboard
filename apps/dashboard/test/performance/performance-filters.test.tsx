// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { act } from 'react-dom/test-utils';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { EMPTY_FILTERS, filterSummaryText } from '../../src/screens/performance/helpers';
import type { PerformanceFilters, PerfTotals } from '../../src/screens/performance/helpers';
import { PerformanceFilterBar, PerformanceKpiRow } from '../../src/screens/performance/parts';
import type { ChipOption } from '../../src/screens/performance/parts';

// uPlot (pulled in through the shared chart index) reads matchMedia at import time.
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
 * The filter card used to spend ~580 of 1280 portrait pixels on wrapped agent chips.
 * These tests drive the real component in jsdom: collapsed at tablet width, one tap to
 * open, and the summary row always naming the active filters.
 */
const performanceCss = readFileSync(
  join(__dirname, '../../src/screens/performance/performance.css'),
  'utf8',
);

const PROVIDERS: ChipOption[] = [{ value: 'anthropic', label: 'anthropic' }, { value: 'openai', label: 'openai' }];
const MODELS: ChipOption[] = [{ value: 'opus', label: 'opus' }, { value: 'gpt', label: 'gpt' }];
const AGENTS: ChipOption[] = [
  { value: 'a1', label: 'Agent a1' },
  { value: 'a2', label: 'Agent a2' },
  { value: 'a3', label: 'Agent a3' },
  { value: 'a4', label: 'Agent a4' },
];
const PROJECTS: ChipOption[] = [{ value: 'p1', label: 'Alpha', title: 'p1' }];

function setViewport(width: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
  window.dispatchEvent(new Event('resize'));
}

function bar(filters: PerformanceFilters = EMPTY_FILTERS): ReactElement {
  return (
    <PerformanceFilterBar
      workSession={null}
      period="session"
      onPeriodChange={() => undefined}
      providerOptions={PROVIDERS}
      modelOptions={MODELS}
      agentOptions={AGENTS}
      projectOptions={PROJECTS}
      filters={filters}
      onFiltersChange={() => undefined}
      summary={filterSummaryText(
        filters,
        AGENTS.find((option) => option.value === filters.agentId)?.label ?? null,
        PROJECTS.find((option) => option.value === filters.projectId)?.label ?? null,
      )}
      onClear={() => undefined}
      showClear={filters !== EMPTY_FILTERS}
    />
  );
}

let container: HTMLDivElement;
let root: Root;

beforeAll(() => {
  // React 18 only enables act() when the test environment opts in.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  setViewport(800);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

function render(element: ReactElement): void {
  act(() => {
    root.render(element);
  });
}

function filtersToggle(): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>(
    'button[aria-controls="perf-filter-detail"]',
  );
  if (!button) throw new Error('Filters toggle is missing');
  return button;
}

describe('collapsible filter card', () => {
  it('starts collapsed on a narrow tablet viewport and keeps the summary row', () => {
    render(bar());
    expect(filtersToggle().getAttribute('aria-expanded')).toBe('false');
    const detail = container.querySelector<HTMLElement>('#perf-filter-detail');
    // The detail stays mounted so aria-controls always resolves; [hidden] keeps it collapsed.
    expect(detail).not.toBeNull();
    expect(detail?.hasAttribute('hidden')).toBe(true);
    expect(container.textContent).toContain(
      'All providers · All models · All agents · All projects',
    );
  });

  it('expands on tap and puts the agent chips in one scrollable row', () => {
    render(bar());
    act(() => {
      filtersToggle().click();
    });

    expect(filtersToggle().getAttribute('aria-expanded')).toBe('true');
    const detail = container.querySelector<HTMLElement>('#perf-filter-detail');
    expect(detail).not.toBeNull();
    expect(detail?.hasAttribute('hidden')).toBe(false);

    const agentGroup = container.querySelector('[aria-label="Filter by agent"]');
    expect(agentGroup?.className).toContain('perf-filter-scroll');
    // All four agent options plus the "All" chip stay in the single scroll row.
    const agentChips = agentGroup?.querySelectorAll('.perf-chip-scroll > .perf-chip') ?? [];
    expect(agentChips).toHaveLength(AGENTS.length + 1);
    // Provider, model and project rows scroll the same way instead of wrapping.
    expect(detail?.querySelectorAll('.perf-chip-scroll')).toHaveLength(4);

    act(() => {
      filtersToggle().click();
    });
    expect(filtersToggle().getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector<HTMLElement>('#perf-filter-detail')?.hasAttribute('hidden')).toBe(true);
  });

  it('starts collapsed on load at landscape wall width and opens on tap', () => {
    setViewport(1280);
    render(bar());
    expect(filtersToggle().getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector<HTMLElement>('#perf-filter-detail')?.hasAttribute('hidden')).toBe(true);
    expect(container.textContent).toContain(
      'All providers · All models · All agents · All projects',
    );

    act(() => {
      filtersToggle().click();
    });
    expect(filtersToggle().getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector<HTMLElement>('#perf-filter-detail')?.hasAttribute('hidden')).toBe(false);
  });

  it('names the active filters in the summary row', () => {
    const active: PerformanceFilters = {
      provider: 'openai', model: 'gpt', agentId: 'a1', projectId: 'p1',
    };
    render(bar(active));
    expect(container.querySelector('.perf-summary-text')?.textContent)
      .toBe('openai · gpt · Agent a1 · Alpha');
    expect(filtersToggle().getAttribute('aria-expanded')).toBe('false');
  });

  it('summarises filters without leaking ids when a label is missing', () => {
    expect(filterSummaryText(EMPTY_FILTERS))
      .toBe('All providers · All models · All agents · All projects');
    expect(filterSummaryText({ ...EMPTY_FILTERS, agentId: 'a9', projectId: 'p9' }))
      .toBe('All providers · All models · Selected agent · Selected project');
    expect(filterSummaryText({ ...EMPTY_FILTERS, model: 'gpt' }, null, null))
      .toBe('All providers · gpt · All agents · All projects');
  });
});

const TOTALS: PerfTotals = {
  total: { value: 1_000, quality: 'derived' },
  input: { value: 600, quality: 'exact' },
  output: { value: 400, quality: 'exact' },
  cacheRead: { value: null, quality: 'unavailable' },
  cacheWrite: { value: null, quality: 'unavailable' },
  rate: { value: 12, quality: 'exact' },
  cost: { value: { amount: 1.5, currency: 'USD' }, quality: 'estimated' },
  errors: { value: 0, quality: 'exact' },
  requests: { value: null, quality: 'unavailable' },
};

describe('compact KPI tiles', () => {
  it('renders all eight tiles in compact one-subtitle mode', () => {
    render(<PerformanceKpiRow totals={TOTALS} rate="average" />);
    const html = container.innerHTML;
    expect((html.match(/class="stat-tile"/g) ?? [])).toHaveLength(8);
    expect((html.match(/data-compact="true"/g) ?? [])).toHaveLength(8);
    // Same facts asserted on the rendered tree, so the hooks the CSS rules target exist.
    const grid = container.querySelector('.stat-grid.perf-kpis');
    expect(grid).not.toBeNull();
    expect(grid?.getAttribute('aria-label')).toBe('Performance summary');
    const tiles = Array.from(grid?.querySelectorAll<HTMLElement>('.stat-tile') ?? []);
    expect(tiles).toHaveLength(8);
    expect(tiles.every((tile) => tile.dataset.compact === 'true')).toBe(true);
    // The honesty labels are still there, each rendered once, and null stays "—".
    expect((html.match(/>derived</g) ?? [])).toHaveLength(1);
    expect((html.match(/>est\.</g) ?? [])).toHaveLength(1);
    expect(html).toContain('—');
    expect(html).toContain('requests not reported');
    // The rate badge is short enough for a 4-up tile; the full wording stays in the title.
    expect(html).toContain('>Per resp.<');
    expect(html).toContain('title="Per completed response"');
    expect(html).not.toContain('>Per completed response<');
    // The extra "estimated from catalog" sentence no longer competes with the subtitle line.
    expect(html).not.toContain('estimated from catalog');
  });

  // jsdom has no layout engine, so this test can only assert the stylesheet rules that
  // express the 4-up / 2-up grid; the rendered hooks they target are asserted above.
  it('defines the 4-up / 2-up KPI grid in CSS', () => {
    expect(performanceCss).toMatch(/\.stat-grid\.perf-kpis\s*\{[^}]*grid-template-columns: repeat\(2,/);
    expect(performanceCss).toMatch(/@container page \(min-width: 700px\) \{[\s\S]*?\.stat-grid\.perf-kpis \{[^}]*grid-template-columns: repeat\(4,/);
    expect(performanceCss).toMatch(/\.perf-kpis \.stat-tile\[data-compact="true"\] \{[^}]*min-height: 86px/);
    expect(performanceCss).toMatch(/\.perf-kpis \.stat-tile\[data-compact="true"\] \.stat-meta \{[^}]*flex-wrap: nowrap/);
    // Badges may shrink to an ellipsis instead of overflowing a narrow tile.
    expect(performanceCss).toMatch(/\.perf-kpis \.stat-tile\[data-compact="true"\] \.stat-meta > \* \{[^}]*text-overflow: ellipsis/);
  });

  it('never silently hides a third meta item from a KPI tile', () => {
    expect(performanceCss).not.toMatch(/\.stat-meta > :nth-child/);
  });

  // CSS rules again: the no-wrap behaviour is a stylesheet fact, but the class hooks the
  // rules target are also asserted on the rendered filter card.
  it('defines the ellipsis summary row and the scrolling chip rows in CSS', () => {
    expect(performanceCss).toMatch(/\.perf-summary-text \{[^}]*text-overflow: ellipsis/);
    expect(performanceCss).toMatch(/\.perf-chip-scroll \{[^}]*overflow-x: auto/);

    render(bar());
    expect(container.querySelectorAll('.perf-summary-text')).toHaveLength(1);
    expect(container.querySelectorAll('.perf-chip-scroll')).toHaveLength(4);
  });

  it('defines the collapsed filter detail as display:none in CSS', () => {
    expect(performanceCss).toMatch(/\.perf-filter-detail\[hidden\] \{[^}]*display: none/);

    // The rendered detail carries both the class the rule targets and the hidden attribute.
    render(bar());
    const detail = container.querySelector('.perf-filter-detail');
    expect(detail).not.toBeNull();
    expect(detail?.hasAttribute('hidden')).toBe(true);
  });
});
