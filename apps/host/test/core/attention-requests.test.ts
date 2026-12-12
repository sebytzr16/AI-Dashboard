import { describe, expect, it } from 'vitest';
import type { Alert } from '@aidash/contracts';
import { AlertEngine } from '../../src/alerts/AlertEngine.js';
import { attentionFromAlerts } from '../../src/attention/AttentionRequests.js';
import { defaultSettings } from '../../src/settings/schema.js';
import { Projection } from '../../src/state/Projection.js';
import { normalizedEvent, statusProvenance } from './helpers.js';

function alert(overrides: Partial<Alert> = {}): Alert {
  return {
    id: 'alert:repeated_failures:agent',
    ruleId: 'repeated_failures',
    title: 'Repeated tool failures',
    summary: '3 failures within 5 minutes.',
    severity: 'critical',
    state: 'active',
    raisedAt: '2026-12-12T10:00:00.000Z',
    acknowledged: false,
    suppressed: false,
    workSessionId: 'ws:test',
    agentId: 'agent',
    ...overrides,
  };
}

describe('attention requests', () => {
  it('derives an error request from a confirmed repeated-failure alert', () => {
    expect(attentionFromAlerts([alert()])).toEqual([{
      id: 'attention:repeated_failures:agent',
      agentId: 'agent',
      kind: 'error',
      since: '2026-12-12T10:00:00.000Z',
      evidence: '3 failures within 5 minutes.',
    }]);
  });

  it('derives a stalled request from a confirmed stall alert', () => {
    const stalled = alert({
      id: 'alert:possibly_stalled:agent',
      ruleId: 'possibly_stalled',
      title: 'Agent possibly stalled',
      summary: 'Known running state with no observable activity for 5 min.',
      severity: 'warning',
    });
    expect(attentionFromAlerts([stalled])).toMatchObject([{
      agentId: 'agent',
      kind: 'stalled',
      evidence: 'Known running state with no observable activity for 5 min.',
    }]);
  });

  it('ignores resolved alerts, agentless alerts and unmatched rules', () => {
    expect(attentionFromAlerts([alert({ state: 'resolved' })])).toEqual([]);
    const agentless = alert();
    delete agentless.agentId;
    expect(attentionFromAlerts([agentless])).toEqual([]);
    expect(attentionFromAlerts([alert({ ruleId: 'context_near_limit' })])).toEqual([]);
  });

  it('ignores a suppressed alert, matching the dashboard alert count', () => {
    expect(attentionFromAlerts([alert({ suppressed: true })])).toEqual([]);
  });

  it('deduplicates two evidence paths for the same rule and agent', () => {
    expect(attentionFromAlerts([
      alert(),
      alert({ id: 'alert:other-source', summary: '4 failures within 5 minutes.' }),
    ])).toHaveLength(1);
  });

  it('never carries more than the bounded evidence length', () => {
    const [request] = attentionFromAlerts([alert({ summary: 'x'.repeat(400) })]);
    expect(request?.evidence.length).toBeLessThanOrEqual(200);
  });

  it('never turns a plain awaiting-tool status into an approval request', () => {
    const projection = new Projection();
    const started = normalizedEvent('agent.started', {
      name: 'Worker', status: 'awaiting_tool', statusProvenance: statusProvenance(),
    }, { agentId: 'agent' });
    projection.reset(started.workSessionId);
    projection.apply(started);
    expect(projection.snapshot(null, []).attention).toEqual([]);
  });

  it('publishes repeated tool errors as attention in the snapshot', () => {
    const projection = new Projection();
    const engine = new AlertEngine();
    const settings = defaultSettings();
    const started = normalizedEvent('agent.started', {
      name: 'Worker', status: 'active', statusProvenance: statusProvenance(),
    }, { agentId: 'agent' });
    projection.reset(started.workSessionId);
    projection.apply(started);
    engine.evaluate(started, settings);

    for (let index = 0; index < 3; index += 1) {
      const failed = normalizedEvent('tool.failed', { tool: 'bash', outcome: 'error' }, { agentId: 'agent' });
      projection.apply(failed);
      for (const raised of engine.evaluate(failed, settings)) projection.applyAlert(raised);
    }

    const attention = projection.snapshot(null, []).attention ?? [];
    expect(attention).toHaveLength(1);
    expect(attention[0]).toMatchObject({ agentId: 'agent', kind: 'error' });
    expect(attention[0]?.evidence).toContain('3 failures');
  });

  it('publishes a confirmed stall as attention in the snapshot', () => {
    const projection = new Projection(undefined, undefined, undefined, () => 5 * 60_000);
    const engine = new AlertEngine();
    const settings = defaultSettings();
    const started = normalizedEvent('agent.started', {
      name: 'Worker', status: 'active', statusProvenance: statusProvenance(),
    }, { agentId: 'agent' });
    projection.reset(started.workSessionId);
    projection.apply(started);
    engine.evaluate(started, settings);

    const stalledAt = Date.parse(started.observedTimestamp) + 5 * 60_000;
    for (const raised of engine.sweep(projection.agentList(), settings, stalledAt)) {
      projection.applyAlert(raised);
    }

    expect(projection.snapshot(null, []).attention).toMatchObject([{ agentId: 'agent', kind: 'stalled' }]);
  });
});
