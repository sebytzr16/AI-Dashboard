import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentInstance, EventType, MetricSample, NormalizedEvent } from '@aidash/contracts';
import { ContextMeter, MeasuredValue, QualityBadge, StatusChip } from '../../src/components/ui';
import { Sparkline } from '../../src/components/charts/Sparkline';
import { costTileModel } from '../../src/screens/overview/StatRow';
import {
  CATEGORY_TONE, eventCategory, eventTime, timelineRows,
} from '../../src/screens/overview/helpers';
import { readFileSync } from 'node:fs';
const overviewCss = readFileSync(new URL('../../src/screens/overview/overview.css', import.meta.url), 'utf8');

describe('MeasuredValue', () => {
  it('renders an em dash and an unavailable tooltip for null, never a zero', () => {
    const html = renderToStaticMarkup(<MeasuredValue value={null} />);
    expect(html).toContain('—');
    expect(html).toContain('Not available');
    expect(html).not.toMatch(/>0</);
    expect(html).toContain('data-unknown="true"');
  });

  it('renders a real zero as zero', () => {
    const html = renderToStaticMarkup(<MeasuredValue value={0} format={(value) => String(value)} />);
    expect(html).toContain('>0<');
    expect(html).not.toContain('—');
  });

  it('formats a known value with its unit', () => {
    const html = renderToStaticMarkup(<MeasuredValue value={1234} format={(value) => value.toLocaleString('en-US')} unit="t/s" />);
    expect(html).toContain('1,234');
    expect(html).toContain('t/s');
  });
});

describe('quality markers', () => {
  it('marks estimated values with est.', () => {
    expect(renderToStaticMarkup(<QualityBadge quality="estimated" />)).toContain('est.');
  });

  it('marks stale values with their age', () => {
    const html = renderToStaticMarkup(
      <QualityBadge quality="stale" asOf={new Date(Date.now() - 125_000).toISOString()} />,
    );
    expect(html).toMatch(/stale \d+m/);
  });

  it('hides the badge for exact values', () => {
    expect(renderToStaticMarkup(<QualityBadge quality="exact" />)).toBe('');
  });
});

describe('ContextMeter', () => {
  it('shows Not available when capacity is unknown', () => {
    const html = renderToStaticMarkup(<ContextMeter used={null} max={null} />);
    expect(html).toContain('Not available');
    expect(html).not.toContain('aria-valuenow');
  });

  it('renders a ratio and segments only when both sides are measured', () => {
    const html = renderToStaticMarkup(<ContextMeter used={110_000} max={160_000} />);
    expect(html).toContain('68.8%');
    expect(html).toContain('110K / 160K');
    expect(html).toContain('role="meter"');
  });
});

describe('StatusChip', () => {
  it('always pairs the status colour with a dot and text', () => {
    const html = renderToStaticMarkup(<StatusChip status="awaiting_tool" />);
    expect(html).toContain('status-dot');
    expect(html).toContain('Awaiting tool');
    expect(html).toContain('aria-label="Status: Awaiting tool"');
  });
});

describe('Sparkline', () => {
  it('handles an empty series', () => {
    const html = renderToStaticMarkup(<Sparkline values={[]} label="Throughput" />);
    expect(html).toContain('No samples');
    expect(html).not.toContain('<svg');
  });

  it('handles a single point without a line path', () => {
    const html = renderToStaticMarkup(<Sparkline values={[42]} label="Throughput" />);
    expect(html).toContain('<svg');
    expect(html).toContain('<circle');
    expect(html).toContain('42');
    expect(html).not.toContain('sparkline-line');
  });

  it('draws a line for two or more points and skips null gaps', () => {
    const html = renderToStaticMarkup(<Sparkline values={[1, null, 3, 2]} label="Throughput" />);
    expect(html).toContain('sparkline-line');
    expect(html).not.toContain('NaN');
  });

  it('draws a member trend when the agent has series points', () => {
    const html = renderToStaticMarkup(<Sparkline values={[5, 7, 6]} label="Worker 1 trend" width={64} height={20} />);
    expect(html).toContain('<svg');
    expect(html).toContain('sparkline-line');
    expect(html).not.toContain('No samples');
  });
});

function feedEvent(type: EventType, index: number, at: Date): NormalizedEvent {
  return {
    eventId: `event:${index}`,
    schemaVersion: 1,
    type,
    source: {
      integrationId: 'demo-claude-code',
      sourceVersion: '1',
      connectionId: 'mock:demo',
      sourceSessionId: null,
      method: 'synthetic',
    },
    observedTimestamp: at.toISOString(),
    sourceTimestamp: at.toISOString(),
    severity: 'info',
    quality: 'exact',
    containsSensitiveContent: false,
    workSessionId: 'ws1',
    agentId: 'a1',
    hostSequence: index,
    payload: {
      status: 'active',
      statusProvenance: { quality: 'exact', method: 'reported' },
      tool: 'edit',
      title: 'Demo task',
      summary: 'Demo summary',
    },
  } as unknown as NormalizedEvent;
}

const AGENTS: readonly AgentInstance[] = [{
  id: 'a1',
  workSessionId: 'ws1',
  connectionId: 'mock:demo',
  name: 'Claude Code orchestrator',
  runtimeSessionIds: [],
  parentAgentId: null,
  status: 'active',
  statusProvenance: { quality: 'exact', method: 'reported' },
  lastObservedAt: '2026-11-28T10:00:00.000Z',
}];

describe('KPI row layout', () => {
  it('puts the six tiles in one row landscape and 3x2 portrait at the design breakpoints', () => {
    expect(overviewCss).toMatch(/\.page\.overview-fit > \.overview-stats\s*\{[^}]*repeat\(2, minmax\(0, 1fr\)\)/);
    expect(overviewCss).toMatch(/@media \(min-width: 600px\)[\s\S]*?repeat\(3, minmax\(0, 1fr\)\)/);
    expect(overviewCss).toMatch(/@media \(min-width: 1100px\)[\s\S]*?repeat\(6, minmax\(0, 1fr\)\)/);
    // The responsive rules must target the row the Overview screen renders.
    expect(overviewCss).toContain('.page.overview-fit > .overview-stats');
  });
});

const COST_SAMPLE: MetricSample = {
  workSessionId: 'ws1',
  metric: 'cost',
  scope: { kind: 'workSession', id: 'ws1' },
  source: {
    integrationId: 'demo-opencode',
    sourceVersion: '1',
    connectionId: 'mock:demo',
    sourceSessionId: null,
    method: 'synthetic',
  },
  measurement: { value: 2.46, quality: 'estimated', note: 'Estimated from the synthetic demo price table' },
  unit: 'currency',
  currency: 'USD',
  periodStart: '2026-11-28T10:00:00.000Z',
  periodEnd: '2026-11-28T10:00:00.000Z',
  mode: 'cumulative',
  assumptions: 'Demo price table; not a billed amount.',
};

describe('estimated cost tile', () => {
  it('shows the estimated amount with the est. marker', () => {
    const cost = costTileModel(null, COST_SAMPLE);
    expect(cost.amount).toBe(2.46);
    expect(cost.currency).toBe('USD');
    expect(cost.quality).toBe('estimated');
    expect(cost.estimated).toBe(true);
    expect(renderToStaticMarkup(
      <QualityBadge quality={cost.quality} {...(cost.estimated ? { label: 'est.' } : {})} />,
    )).toContain('est.');
  });

  it('keeps an unknown cost null, never zero', () => {
    const cost = costTileModel({ value: null, quality: 'unavailable' }, null);
    expect(cost.amount).toBeNull();
    expect(cost.quality).toBe('unavailable');
    expect(cost.estimated).toBe(false);
  });
});

describe('unified timeline rows', () => {
  it('formats time as 24-hour HH:MM:SS', () => {
    const at = new Date(2026, 10, 28, 14, 5, 9);
    expect(eventTime(feedEvent('agent.status', 1, at))).toBe('14:05:09');
    const midnight = new Date(2026, 10, 28, 0, 0, 3);
    expect(eventTime(feedEvent('agent.status', 2, midnight))).toBe('00:00:03');
  });

  it('keeps at most six rows, newest first', () => {
    const base = Date.UTC(2026, 10, 28, 10, 0, 0);
    const events = Array.from({ length: 9 }, (_, index) =>
      feedEvent('agent.status', index + 1, new Date(base + index * 1000)));
    const rows = timelineRows(events, AGENTS, 'all', false, 6);
    expect(rows).toHaveLength(6);
    expect(rows[0]?.event.eventId).toBe('event:9');
    expect(rows[5]?.event.eventId).toBe('event:4');
  });

  it('filters by category and masks agent names in privacy mode', () => {
    const base = Date.UTC(2026, 10, 28, 10, 0, 0);
    const events = [
      feedEvent('tool.started', 1, new Date(base)),
      feedEvent('agent.status', 2, new Date(base + 1000)),
      feedEvent('tool.failed', 3, new Date(base + 2000)),
    ];
    const tools = timelineRows(events, AGENTS, 'tool', false, 6);
    expect(tools).toHaveLength(1);
    expect(tools[0]?.event.eventId).toBe('event:1');

    const failed = timelineRows(events, AGENTS, 'failed', false, 6);
    expect(failed.map((row) => row.category)).toEqual(['failed']);

    const masked = timelineRows([feedEvent('agent.status', 4, new Date(base))], AGENTS, 'all', true, 6);
    expect(masked[0]?.text).toContain('Agent 1');
    expect(masked[0]?.text).not.toContain('Claude Code orchestrator');
  });

  it('maps categories to the design accent colours', () => {
    expect(eventCategory('tool.started')).toBe('tool');
    expect(eventCategory('prompt.created')).toBe('message');
    expect(eventCategory('agent.started')).toBe('agent');
    expect(eventCategory('alert.raised')).toBe('alert');
    expect(eventCategory('tool.failed')).toBe('failed');
    expect(eventCategory('review.rejected')).toBe('failed');
    expect(CATEGORY_TONE.tool).toBe('cyan');
    expect(CATEGORY_TONE.message).toBe('iris');
    expect(CATEGORY_TONE.agent).toBe('mint');
    expect(CATEGORY_TONE.alert).toBe('amber');
    expect(CATEGORY_TONE.failed).toBe('coral');
  });

  it('masks raw git branches and alert titles in privacy mode', () => {
    const at = new Date(Date.UTC(2026, 10, 28, 10, 0, 0));
    const withPayload = (type: EventType, index: number, payload: object): NormalizedEvent => ({
      ...feedEvent(type, index, at), payload,
    } as unknown as NormalizedEvent);
    const events = [
      withPayload('git.changed', 1, {
        branch: 'secret-project', dirty: true, changedFiles: 1, insertions: 0, deletions: 0,
      }),
      withPayload('alert.raised', 2, { alertId: 'a1', ruleId: 'r1', title: 'secret alert' }),
    ];
    const text = timelineRows(events, AGENTS, 'all', true, 6).map((row) => row.text).join('\n');
    expect(text).toContain('Git change');
    expect(text).not.toContain('secret-project');
    expect(text).not.toContain('secret alert');
  });
});
