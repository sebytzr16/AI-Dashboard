import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentInstance, DashboardSnapshot, Task } from '@aidash/contracts';
import { Workflow } from '../../src/screens/workflow';
import { RelationshipList } from '../../src/screens/workflow/parts';
import { relationshipTree } from '../../src/screens/workflow/helpers';

/**
 * Same fixed-store approach as workflow-render.test.tsx: zustand answers server
 * renders from `getInitialState()`, so the hook is swapped for a fixed state and
 * the real selectors and panels still run.
 */
const holder = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));

vi.mock('../../src/store', () => ({
  useDashboard: (selector: (state: unknown) => unknown) => selector(holder.state),
}));

const workflowCss = readFileSync(new URL('../../src/screens/workflow/workflow.css', import.meta.url), 'utf8');
const baseCss = readFileSync(new URL('../../src/styles/base.css', import.meta.url), 'utf8');

interface CssDeclaration {
  property: string;
  value: string;
}

interface CssRule {
  selectors: string[];
  declarations: CssDeclaration[];
}

/** Top-level rules only; at-rule blocks are skipped whole, comments stripped. */
function flatRules(css: string): CssRule[] {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules: CssRule[] = [];
  let index = 0;
  while (index < source.length) {
    const open = source.indexOf('{', index);
    if (open === -1) break;
    const selector = source.slice(index, open).trim();
    let depth = 0;
    let close = open;
    for (; close < source.length; close += 1) {
      if (source[close] === '{') depth += 1;
      if (source[close] === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    if (!selector.startsWith('@')) {
      rules.push({
        selectors: selector.split(',').map((part) => part.trim()),
        declarations: source.slice(open + 1, close)
          .split(';')
          .map((entry) => entry.trim())
          .filter(Boolean)
          .map((entry) => {
            const colon = entry.indexOf(':');
            return { property: entry.slice(0, colon).trim(), value: entry.slice(colon + 1).trim() };
          }),
      });
    }
    index = close + 1;
  }
  return rules;
}

/**
 * Value the cascade gives `property` on an element with exactly `classes`, given
 * the stylesheets in import order. Only plain compound selectors are considered,
 * which is where the shared `.page-header` vs. screen-class conflict lives.
 */
function cascadeValue(sheets: readonly string[], classes: readonly string[], property: string): string | null {
  let winner: { weight: number; value: string } | null = null;
  for (const sheet of sheets) {
    for (const rule of flatRules(sheet)) {
      for (const selector of rule.selectors) {
        if (!selector || /\s|[>+~]/.test(selector)) continue;
        const tokens = selector.match(/\.[\w-]+/g) ?? [];
        if (tokens.length === 0 || selector.replace(/\.[\w-]+/g, '') !== '') continue;
        const names = tokens.map((token) => token.slice(1));
        if (!names.every((name) => classes.includes(name))) continue;
        const declaration = rule.declarations.find((entry) => entry.property === property);
        if (!declaration) continue;
        // Equal specificity keeps the later declaration: source order is iteration order.
        if (!winner || names.length >= winner.weight) winner = { weight: names.length, value: declaration.value };
      }
    }
  }
  return winner ? winner.value : null;
}

const WORK_SESSION = {
  id: 'ws1',
  startedAt: '2026-11-28T09:00:00.000Z',
  status: 'active' as const,
  captureContent: false,
  retainAnonymousAggregates: false,
};

const LONG_AGENT_NAME = 'Claude Code reviewer agent on the tablet branch';
const LONG_TASK_TITLE = 'Refactor the workflow header so the wall tablet fits one screen';

function makeSnapshot(overrides: Partial<DashboardSnapshot> = {}): DashboardSnapshot {
  return {
    schemaVersion: 1,
    mode: 'demo',
    asOf: '2026-11-28T10:00:00.000Z',
    throughHostSequence: 10,
    workSession: WORK_SESSION,
    integrations: [],
    connections: [],
    projects: [],
    runtimeSessions: [],
    agents: [],
    groups: [],
    panels: [],
    tasks: [],
    worktrees: [],
    alerts: [],
    notes: [],
    rollups: [],
    samples: [],
    recentEvents: [],
    ...overrides,
  };
}

function agent(overrides: Partial<AgentInstance> = {}): AgentInstance {
  return {
    id: 'a1',
    workSessionId: 'ws1',
    connectionId: 'connection:1',
    name: LONG_AGENT_NAME,
    runtimeSessionIds: [],
    parentAgentId: null,
    status: 'active',
    statusProvenance: { quality: 'exact', method: 'reported' },
    lastObservedAt: '2026-11-28T09:59:00.000Z',
    ...overrides,
  };
}

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: 't1',
    workSessionId: 'ws1',
    title: LONG_TASK_TITLE,
    status: 'active',
    ownerAgentId: 'a1',
    ...overrides,
  };
}

/** Store state the screen reads: snapshot, series, events, scope and privacy. */
function storeState(privacyMode = false): Record<string, unknown> {
  return {
    snapshot: makeSnapshot({ agents: [agent()], tasks: [task()] }),
    series: {},
    events: [],
    projectId: null,
    privacyMode,
    connection: 'connected',
  };
}

function workflowHeader(html: string): string {
  const start = html.indexOf('<header');
  const end = html.indexOf('</header>');
  return start === -1 || end === -1 ? '' : html.slice(start, end);
}

describe('tight workflow header', () => {
  it('renders title, Demo pill and subtitle in one header row', () => {
    holder.state = storeState();
    const html = renderToStaticMarkup(<Workflow />);
    const header = workflowHeader(html);

    expect(header).toContain('class="page-header wf-header"');
    expect(header).toContain('>Workflow<');
    expect(header).toContain('wf-header-subtitle');
    expect(header).toContain('Task pipeline');
    expect(header).toContain('Demo');
    // One row: a single heading, no nested flex wrapper around title + subtitle.
    expect((header.match(/<h1\b/g) ?? []).length).toBe(1);
    expect(header).not.toContain('<div');
  });

  it('wins the shared page-header defaults with a heavier selector', () => {
    // base.css is imported after the screen CSS, so an equal-specificity
    // `.wf-header` rule would lose to `.page-header` (flex-end alignment, wider gap).
    const sheets = [workflowCss, baseCss];
    expect(cascadeValue(sheets, ['page-header', 'wf-header'], 'align-items')).toBe('center');
    expect(cascadeValue(sheets, ['page-header', 'wf-header'], 'gap')).toBe('var(--space-1) var(--space-3)');
  });

  it('keeps the stage strip hugging its chevrons instead of stretching them', () => {
    expect(cascadeValue([workflowCss, baseCss], ['wf-stages'], 'align-content')).toBe('start');
  });

  it('keeps the fill root and hugs the compact pipeline', () => {
    holder.state = storeState();
    const html = renderToStaticMarkup(<Workflow />);

    expect(html).toContain('class="page workflow-page wf-fill"');
    expect(workflowCss).toMatch(/\.workflow-page\s*\{[^}]*--wf-fill-height:\s*calc\(100dvh/);
    expect(workflowCss).toMatch(/\.workflow-page\s*\{[^}]*min-width: 0/);
    expect(workflowCss).toMatch(/\.workflow-page\s*\{[^}]*max-width: 100%/);
    expect(workflowCss).toMatch(/\.workflow-page\.wf-fill\s*\{[^}]*min-height:\s*var\(--wf-fill-height/);
    // The stage strip is no longer stretched into the leftover viewport height.
    expect(workflowCss).toMatch(/\.workflow-page\.wf-fill > \.wf-progress\s*\{[^}]*flex: 0 0 auto/);
    expect(workflowCss).toMatch(/\.workflow-page\.wf-fill > \.wf-progress > \.panel-body\s*\{[^}]*flex-direction: column/);
    expect(workflowCss).toMatch(/\.workflow-page\.wf-fill > \.wf-progress \.wf-stages\s*\{[^}]*flex: 0 0 auto/);
  });

  it('renders compact KPI tiles, one-line stage labels and short rows', () => {
    holder.state = storeState();
    const html = renderToStaticMarkup(<Workflow />);

    expect((html.match(/<article\b[^>]*data-compact="true"/g) ?? [])).toHaveLength(4);
    expect(html).toContain('wf-stage-head');
    expect(html).not.toContain('wf-stage-unit');
    expect(html).toMatch(/wf-stage-count">\d+<\/span><span class="wf-stage-label">[A-Za-z]+</);

    expect(workflowCss).toMatch(/\.workflow-page \.stat-tile\[data-compact="true"\] \{[^}]*min-height: 80px/);
    expect(workflowCss).toMatch(/\.wf-task \{[^}]*min-height: 40px/);
    expect(workflowCss).toMatch(/\.wf-event-summary \{[^}]*min-height: 40px/);
    // Both cards in the agent row stretch to the same height.
    expect(workflowCss).toMatch(/@container page \(min-width: 980px\) \{[^}]*align-items: stretch/);
  });

  it('uses the smaller spacing token steps for cards and stage tiles', () => {
    expect(workflowCss).toMatch(/\.workflow-page\.wf-fill\s*\{[^}]*gap:\s*var\(--space-2\)/);
    expect(workflowCss).toMatch(/\.workflow-page \.panel-head\s*\{[^}]*padding:\s*var\(--space-3\)/);
    expect(workflowCss).toMatch(/\.workflow-page \.panel-body\s*\{[^}]*padding:\s*var\(--space-2\)/);
    expect(workflowCss).toMatch(/\.wf-stage\s*\{[^}]*min-height: 56px/);
  });
});

describe('truncated agent and task names', () => {
  it('exposes the full name through title attributes when privacy mode is off', () => {
    holder.state = storeState();
    const html = renderToStaticMarkup(<Workflow />);
    expect(html).toContain('class="truncate"');
    expect(html).toContain(`title="${LONG_AGENT_NAME}"`);
    expect(html).toContain(`title="${LONG_TASK_TITLE}"`);
  });

  it('never puts the raw name or title in a title attribute in privacy mode', () => {
    holder.state = storeState(true);
    const html = renderToStaticMarkup(<Workflow />);
    expect(html).not.toContain(LONG_AGENT_NAME);
    expect(html).not.toContain(LONG_TASK_TITLE);
    expect(html).toContain('title="Agent 1"');
    expect(html).toContain('title="Hidden"');
  });
});

describe('compact agent relationships', () => {
  function relationships(agents: AgentInstance[]) {
    return renderToStaticMarkup(
      <RelationshipList
        nodes={relationshipTree(agents)}
        privacyMode={false}
        maskIndex={new Map<string, number>()}
        selectedAgentId="worker-0"
        reviewerAgentIds={new Set<string>()}
        onSelectAgent={() => {}}
      />,
    );
  }

  it('flows eight leaf agents into a multi-column container', () => {
    const group = agent({ id: 'group', name: 'Lead agent' });
    const workers = Array.from({ length: 8 }, (_, index) => (
      agent({ id: `worker-${index}`, name: `Worker ${index}`, parentAgentId: 'group' })
    ));
    const html = relationships([group, ...workers]);

    expect(html).toContain('class="wf-tree-children" data-columns="true"');
    expect((html.match(/class="wf-tree-row"/g) ?? [])).toHaveLength(9);
    expect(html).toContain('aria-pressed="true"');
    expect(workflowCss).toMatch(/\.wf-tree-row \{[^}]*min-height: var\(--touch-target\)/);
    expect(workflowCss).toMatch(/\.wf-tree-children\[data-columns="true"\] \{[^}]*display: grid/);
    expect(workflowCss).toMatch(/\.wf-tree-children\[data-columns="true"\] \{[^}]*grid-template-columns: repeat\(auto-fill, minmax/);
  });

  it('keeps a group with sub-groups as a single indented column', () => {
    const html = relationships([
      agent({ id: 'root' }),
      agent({ id: 'middle', parentAgentId: 'root' }),
      agent({ id: 'worker-0', parentAgentId: 'middle' }),
    ]);

    const rootList = html.indexOf('class="wf-tree-children"');
    expect(rootList).toBeGreaterThan(-1);
    expect(html.slice(rootList, rootList + 60)).not.toContain('data-columns="true"');
  });
});
