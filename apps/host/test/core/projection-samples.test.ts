import { describe, expect, it } from 'vitest';
import type { MetricSample } from '@aidash/contracts';
import { Projection } from '../../src/state/Projection.js';
import { normalizedEvent, resetIds, TEST_SOURCE, usagePayload, WS } from './helpers.js';

const SAMPLE_CAP = 512;

function externalSample(index: number): MetricSample {
  const at = new Date(Date.UTC(2026, 10, 28, 0, 0, 0) + index).toISOString();
  return {
    workSessionId: WS,
    metric: 'agg:test',
    scope: { kind: 'agent', id: `agg-${index}` },
    source: TEST_SOURCE,
    measurement: { value: index, quality: 'exact' },
    unit: 'tokens',
    periodStart: at,
    periodEnd: at,
    mode: 'delta',
  };
}

describe('snapshot sample headroom', () => {
  it('keeps every projection context sample and trims aggregator samples by oldest periodEnd', () => {
    resetIds();
    const projection = new Projection();
    projection.reset(WS);
    const agentCount = 100;
    for (let index = 0; index < agentCount; index++) {
      projection.apply(normalizedEvent('metric.context', { usedTokens: 1000, maxTokens: 2000 }, {
        agentId: `agent-${index}`, hostSequence: index + 1,
      }));
    }
    // Delivered newest-first so array position and periodEnd disagree.
    const external = Array.from({ length: 600 }, (_, index) => externalSample(599 - index));

    const snapshot = projection.snapshot(null, [], external);

    expect(snapshot.samples).toHaveLength(SAMPLE_CAP);
    // The earliest context sample is the one the old front slice removed.
    expect(snapshot.samples.some((sample) =>
      sample.metric === 'context.percent' && sample.agentId === 'agent-0')).toBe(true);
    const kept = snapshot.samples.filter((sample) => sample.metric === 'agg:test');
    expect(kept).toHaveLength(SAMPLE_CAP - agentCount);
    // Trimming follows periodEnd, not the array front, so the newest samples survive.
    expect(kept[0]?.measurement.value).toBe(600 - kept.length);
    expect(kept[kept.length - 1]?.measurement.value).toBe(599);
  });
});

describe('provider and model aggregates', () => {
  it('keeps the WorkSession id in scope and names the group in the measurement', () => {
    resetIds();
    const projection = new Projection();
    projection.reset(WS);
    projection.apply(normalizedEvent('metric.usage', usagePayload('cumulative', {
      inputTokens: 100, outputTokens: 40, provider: 'anthropic', model: 'claude-3',
    }), { agentId: 'agent-1', hostSequence: 1 }));

    const samples = projection.snapshot(null, []).samples;
    const byProvider = samples.filter((sample) => sample.metric === 'tokens.total.byProvider');
    expect(byProvider).toHaveLength(1);
    expect(byProvider[0]?.scope).toEqual({ kind: 'workSession', id: WS });
    expect(byProvider[0]?.measurement.note).toContain('anthropic');

    const byModel = samples.filter((sample) => sample.metric === 'tokens.total.byModel');
    expect(byModel).toHaveLength(1);
    expect(byModel[0]?.scope).toEqual({ kind: 'workSession', id: WS });
    expect(byModel[0]?.measurement.note).toContain('claude-3');
  });
});
