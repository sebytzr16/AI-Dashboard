// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  AgentInstance, Measured, MetricRollup, WorkSession,
} from '@aidash/contracts';
import { TokenUsagePanel } from '../../src/screens/usage/TokenUsagePanel';
import {
  agentUsageRows, projectUsageRows, sessionStartedToday, sessionUsage, usageFromRollup,
} from '../../src/screens/usage/helpers';

const NOW = new Date(2026, 11, 12, 10, 0, 0).getTime();
const SAME_DAY = new Date(2026, 11, 12, 9, 0, 0).toISOString();
const PREVIOUS_DAY = new Date(2026, 11, 11, 23, 0, 0).toISOString();

function measured(value: number | null, quality: Measured<number>['quality'] = value === null ? 'unavailable' : 'exact'): Measured<number> {
  return { value, quality };
}

function rollup(scopeKind: MetricRollup['scope']['kind'], scopeId: string, overrides: Partial<MetricRollup> = {}): MetricRollup {
  return {
    scope: { kind: scopeKind, id: scopeId },
    inputTokens: measured(null),
    outputTokens: measured(null),
    totalTokens: measured(null),
    cacheReadTokens: measured(null),
    cacheWriteTokens: measured(null),
    reasoningTokens: measured(null),
    tokensPerSecond: measured(null),
    firstTokenLatencyMs: measured(null),
    responseDurationMs: measured(null),
    contextUsedTokens: measured(null),
    contextMaxTokens: measured(null),
    quotaUsedPercent: measured(null),
    cost: { value: null, quality: 'unavailable' },
    requests: measured(null),
    errors: measured(null),
    retries: measured(null),
    activeAgents: measured(null),
    ...overrides,
  };
}

function usageRollup(scopeKind: MetricRollup['scope']['kind'], scopeId: string, input: number, output: number, cacheRead: number, cacheWrite: number): MetricRollup {
  return rollup(scopeKind, scopeId, {
    inputTokens: measured(input),
    outputTokens: measured(output),
    totalTokens: measured(input + output),
    cacheReadTokens: measured(cacheRead),
    cacheWriteTokens: measured(cacheWrite),
  });
}

function agent(id: string, overrides: Partial<AgentInstance> = {}): AgentInstance {
  return {
    id,
    workSessionId: 'ws1',
    connectionId: 'connection:1',
    name: `Agent ${id}`,
    runtimeSessionIds: [],
    parentAgentId: null,
    status: 'active',
    statusProvenance: { quality: 'exact', method: 'reported' },
    lastObservedAt: SAME_DAY,
    projectId: 'p1',
    ...overrides,
  };
}

const WORK_SESSION: WorkSession = {
  id: 'ws1',
  startedAt: SAME_DAY,
  status: 'active',
  captureContent: false,
  retainAnonymousAggregates: false,
};

describe('usageFromRollup', () => {
  it('copies the reported input, output, cache and total counts', () => {
    const usage = usageFromRollup(usageRollup('agent', 'a1', 100, 50, 20, 10));
    expect(usage.input.value).toBe(100);
    expect(usage.output.value).toBe(50);
    expect(usage.cacheRead.value).toBe(20);
    expect(usage.cacheWrite.value).toBe(10);
    expect(usage.total.value).toBe(150);
  });

  it('keeps every field unknown when the source has no rollup', () => {
    const usage = usageFromRollup(undefined);
    for (const field of [usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.total]) {
      expect(field.value).toBeNull();
      expect(field.quality).toBe('unavailable');
    }
  });

  it('keeps a missing individual count unknown instead of defaulting it to zero', () => {
    const usage = usageFromRollup(rollup('agent', 'a1', {
      inputTokens: measured(100),
      totalTokens: measured(100),
    }));
    expect(usage.input.value).toBe(100);
    expect(usage.output.value).toBeNull();
    expect(usage.cacheRead.value).toBeNull();
    expect(usage.total.value).toBe(100);
  });
});

describe('agentUsageRows', () => {
  it('lists every agent, including one without a rollup, with known totals first', () => {
    const rows = agentUsageRows(
      [agent('a2'), agent('a1')],
      [usageRollup('agent', 'a1', 100, 50, 20, 10)],
    );
    expect(rows.map((row) => row.agent.id)).toEqual(['a1', 'a2']);
    expect(rows[0]?.usage.total.value).toBe(150);
    expect(rows[1]?.usage.total.value).toBeNull();
  });
});

describe('projectUsageRows', () => {
  it('uses the host project rollup instead of summing member agent rollups', () => {
    const rows = projectUsageRows(
      [
        usageRollup('agent', 'a1', 100, 50, 0, 0),
        usageRollup('agent', 'a2', 200, 100, 0, 0),
        usageRollup('project', 'p1', 1000, 500, 100, 50),
      ],
      [agent('a1'), agent('a2')],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.projectId).toBe('p1');
    expect(rows[0]?.agentCount).toBe(2);
    expect(rows[0]?.usage.total.value).toBe(1500);
  });

  it('leaves a project unknown when only agent rollups exist', () => {
    const rows = projectUsageRows(
      [usageRollup('agent', 'a1', 100, 50, 0, 0)],
      [agent('a1')],
    );
    expect(rows[0]?.usage.total.value).toBeNull();
    expect(rows[0]?.usage.input.value).toBeNull();
  });

  it('groups agents whose source reported no project under the host unknown project', () => {
    const bare = agent('a1');
    delete bare.projectId;
    const rows = projectUsageRows([], [bare]);
    expect(rows.map((row) => row.projectId)).toEqual(['project:unknown']);
    expect(rows[0]?.usage.total.value).toBeNull();
  });
});

describe('sessionUsage and sessionStartedToday', () => {
  it('reads the WorkSession rollup', () => {
    const usage = sessionUsage([usageRollup('workSession', 'ws1', 400, 100, 20, 5)], WORK_SESSION);
    expect(usage.total.value).toBe(500);
  });

  it('stays unknown without a WorkSession rollup', () => {
    expect(sessionUsage([], WORK_SESSION).total.value).toBeNull();
    expect(sessionUsage([], null).total.value).toBeNull();
  });

  it('detects a WorkSession that began on the same local day', () => {
    expect(sessionStartedToday(WORK_SESSION, NOW)).toBe(true);
    const older: WorkSession = { ...WORK_SESSION, startedAt: PREVIOUS_DAY };
    expect(sessionStartedToday(older, NOW)).toBe(false);
    expect(sessionStartedToday(null, NOW)).toBe(false);
    expect(sessionStartedToday({ ...WORK_SESSION, startedAt: 'not-a-date' }, NOW)).toBe(false);
  });
});

describe('TokenUsagePanel', () => {
  interface PanelOverrides {
    rollups?: MetricRollup[];
    workSession?: WorkSession | null;
  }

  function renderPanel(overrides: PanelOverrides = {}): string {
    const agents = [
      agent('a1', { name: 'Claude worker' }),
      agent('a2', { name: 'Codex worker', projectId: 'p2' }),
    ];
    return renderToStaticMarkup(
      <TokenUsagePanel
        agents={agents}
        rollups={overrides.rollups ?? [
          usageRollup('agent', 'a1', 1000, 200, 3400, 50),
          usageRollup('project', 'p1', 1000, 200, 3400, 50),
          usageRollup('workSession', 'ws1', 1200, 300, 3400, 50),
        ]}
        workSession={overrides.workSession === undefined ? WORK_SESSION : overrides.workSession}
        nameOf={(item) => item.name}
        projectNameOf={(projectId) => (projectId === 'p1' ? 'Alpha' : 'Beta')}
        now={NOW}
      />,
    );
  }

  function rowFor(html: string, label: string): string {
    return html.split('<tr>').find((row) => row.includes(label)) ?? '';
  }

  function summaryCard(html: string, label: string): string {
    const marker = `class="usage-summary-label">${label}<`;
    return html
      .split('<div class="usage-summary-card">')
      .slice(1)
      .find((card) => card.includes(marker)) ?? '';
  }

  it('renders per-agent and per-project token columns with unknown as an em dash', () => {
    const html = renderPanel();
    expect(html).toContain('Token usage');
    expect(html).toContain('By agent');
    expect(html).toContain('By project');
    expect(html).toContain('Claude worker');
    expect(html).toContain('Codex worker');
    expect(html).toContain('Alpha');
    expect(html).toContain('Beta');
    expect(html).toContain('Cache read');
    expect(html).toContain('Cache write');

    // Every number cell of the Claude row is checked in column order: input 1000,
    // output 200, cache read 3400, cache write 50, total 1200. formatCompact is the
    // en-US compact formatter with one fraction digit, so 1000 is "1K", not "1.0K".
    const row = rowFor(html, 'Claude worker');
    const cells = row.slice(row.indexOf('</th>'));
    const values = [...cells.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)]
      .map((match) => (match[1] ?? '').replace(/<[^>]+>/g, '').trim());
    expect(values).toEqual(['1K', '200', '3.4K', '50', '1.2K']);
    expect(cells).not.toContain('data-unknown="true"');
  });

  it('keeps every number cell unknown for an agent without a rollup', () => {
    // Codex has no agent or project rollup, so each of its five number cells must
    // carry the unavailable marker rather than a zero or an empty cell.
    const row = rowFor(renderPanel(), 'Codex worker');
    const cells = row.slice(row.indexOf('</th>'));
    expect(cells.match(/data-unknown="true"/g)).toHaveLength(5);
    expect(cells).toContain('—');
    expect(cells).not.toMatch(/>0</);
  });

  it('does not present the session total as today’s total', () => {
    const html = renderPanel();
    const todayCard = summaryCard(html, 'Session started today');
    expect(todayCard).toContain('Session started today');
    expect(todayCard).toContain('this is the WorkSession that began today');
    expect(html).not.toContain('class="usage-summary-label">Today<');
  });

  it('does not claim today matches the session when the session rollup is missing', () => {
    const html = renderPanel({ rollups: [] });
    const todayCard = summaryCard(html, 'Session started today');
    expect(todayCard).toContain('Session started today');
    expect(todayCard).toContain('data-unknown="true"');
    expect(todayCard).not.toContain('1.5K');
    expect(todayCard).not.toContain('this is the WorkSession that began today');
  });

  it('reports today as unknown when the WorkSession began on an earlier day', () => {
    const html = renderPanel({ workSession: { ...WORK_SESSION, startedAt: PREVIOUS_DAY } });
    expect(html).not.toContain('Session started today');
    expect(html).toContain('usage is unknown');
    const todayCard = summaryCard(html, 'Today');
    expect(todayCard).toContain('Today');
    expect(todayCard).toContain('data-unknown="true"');
    expect(todayCard).not.toContain('1.5K');
  });

  it('never renders a cost, even when the rollup carries one', () => {
    // The host can report a cost estimate; this panel only shows token counts, so a
    // reported cost must not reach the DOM as a value, label or marker.
    const withCost = (scopeKind: MetricRollup['scope']['kind'], scopeId: string, input: number, output: number): MetricRollup => ({
      ...usageRollup(scopeKind, scopeId, input, output, 0, 0),
      cost: { value: { amount: 12.34, currency: 'USD' }, quality: 'estimated' },
    });
    const html = renderPanel({
      rollups: [
        withCost('agent', 'a1', 1000, 200),
        withCost('project', 'p1', 1000, 200),
        withCost('workSession', 'ws1', 1200, 300),
      ],
    });
    expect(html).toContain('no cost is calculated');
    expect(html).not.toContain('12.34');
    expect(html).not.toContain('Cost');
    expect(html).not.toContain('USD');
    expect(html).not.toContain('$');
  });

  it('shows the session total and the session-started-today total side by side', () => {
    const html = renderPanel();
    expect(html).toContain('Session');
    expect(html).toContain('Session started today');
    expect(html).toContain('1.5K');
  });
});
