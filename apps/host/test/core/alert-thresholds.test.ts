import { describe, expect, it } from 'vitest';
import type { AgentInstance, Alert } from '@aidash/contracts';
import { AlertEngine } from '../../src/alerts/AlertEngine.js';
import { defaultSettings } from '../../src/settings/schema.js';
import { Projection } from '../../src/state/Projection.js';
import { TEST_SOURCE, normalizedEvent, statusProvenance } from './helpers.js';

describe('live alert thresholds', () => {
  it.each(['denied', 'interrupted', 'cancelled'] as const)(
    'does not count a %s tool call as a repeated failure',
    (outcome) => {
      const engine = new AlertEngine();
      const settings = defaultSettings();
      for (let index = 0; index < 4; index += 1) {
        const event = normalizedEvent('tool.failed', {
          tool: 'bash', invocationId: `inv-${index}`, outcome,
        }, { agentId: 'agent' });
        expect(engine.evaluate(event, settings)).toEqual([]);
      }
    },
  );

  it.each(['error', undefined] as const)('still raises repeated failures for %s tool calls', (outcome) => {
    const engine = new AlertEngine();
    const settings = defaultSettings();
    const raised: Alert[] = [];
    for (let index = 0; index < 3; index += 1) {
      raised.push(...engine.evaluate(normalizedEvent('tool.failed', {
        tool: 'bash',
        ...(outcome === undefined ? {} : { outcome }),
      }, { agentId: 'agent' }), settings));
    }
    expect(raised).toMatchObject([{ ruleId: 'repeated_failures' }]);
  });

  it('uses the latest context percentage for each metric event', () => {
    const engine = new AlertEngine();
    const settings = defaultSettings();
    const context = normalizedEvent('metric.context', { usedTokens: 60, maxTokens: 100 }, { agentId: 'agent' });
    expect(engine.evaluate(context, settings)).toEqual([]);

    const updated = { ...settings, thresholds: { ...settings.thresholds, contextWarnPct: 60 } };
    expect(engine.evaluate(context, updated)).toMatchObject([{ ruleId: 'context_near_limit' }]);
  });

  it('applies a shorter stall threshold to an agent already being watched', () => {
    const engine = new AlertEngine();
    const projection = new Projection();
    const settings = defaultSettings();
    const started = normalizedEvent('agent.started', {
      name: 'Agent', status: 'active', statusProvenance: statusProvenance(),
    }, { agentId: 'agent' });
    projection.reset(started.workSessionId);
    projection.apply(started);
    engine.evaluate(started, settings);

    const afterFourMinutes = Date.parse(started.observedTimestamp) + 4 * 60_000;
    expect(engine.sweep(projection.agentList(), settings, afterFourMinutes)).toEqual([]);

    const updated = { ...settings, thresholds: { ...settings.thresholds, stallMinutes: 4 } };
    expect(engine.sweep(projection.agentList(), updated, afterFourMinutes)).toMatchObject([{ ruleId: 'possibly_stalled' }]);
  });

  it('reports the resolution of a stall alert when the live threshold increases', () => {
    const engine = new AlertEngine();
    const projection = new Projection();
    const settings = defaultSettings();
    const started = normalizedEvent('agent.started', {
      name: 'Agent', status: 'active', statusProvenance: statusProvenance(),
    }, { agentId: 'agent' });
    projection.reset(started.workSessionId);
    projection.apply(started);
    engine.evaluate(started, settings);

    const alertId = 'alert:possibly_stalled:agent';
    const now = Date.parse(started.observedTimestamp) + settings.thresholds.stallMinutes * 60_000;
    expect(engine.sweep(projection.agentList(), settings, now)).toMatchObject([{ id: alertId, state: 'active' }]);

    const updated = { ...settings, thresholds: { ...settings.thresholds, stallMinutes: settings.thresholds.stallMinutes + 1 } };
    expect(engine.sweep(projection.agentList(), updated, now)).toMatchObject([{ id: alertId, state: 'resolved' }]);
    expect(engine.sweep(projection.agentList(), updated, now)).toEqual([]);
  });

  it.each(['idle', 'absent'] as const)('resolves a stall alert when the agent is %s in the sweep', (outcome) => {
    const engine = new AlertEngine();
    const projection = new Projection();
    const settings = defaultSettings();
    const started = normalizedEvent('agent.started', {
      name: 'Agent', status: 'active', statusProvenance: statusProvenance(),
    }, { agentId: 'agent' });
    projection.reset(started.workSessionId);
    projection.apply(started);

    const now = Date.parse(started.observedTimestamp) + settings.thresholds.stallMinutes * 60_000;
    const id = 'alert:possibly_stalled:agent';
    expect(engine.sweep(projection.agentList(), settings, now)).toMatchObject([{ id, state: 'active' }]);

    const agents = outcome === 'absent'
      ? []
      : projection.agentList().map((agent) => ({ ...agent, status: 'idle' as const, effectiveStatus: 'idle' as const }));
    expect(engine.sweep(agents, settings, now)).toMatchObject([{ id, state: 'resolved' }]);
    expect(engine.sweep(agents, settings, now)).toEqual([]);
  });

  it('raises for a live agent after the projection marks it stale, never for a historic session', () => {
    const stallMs = 60_000;
    const settings = defaultSettings();
    const startedAt = Date.parse('2026-12-12T10:00:00.000Z');
    const engineStart = startedAt - 1_000;
    const projection = new Projection(undefined, undefined, undefined, () => stallMs);
    const started = {
      ...normalizedEvent('agent.started', {
        name: 'Agent', status: 'active', statusProvenance: statusProvenance(),
      }, { agentId: 'agent', observedTimestamp: new Date(startedAt).toISOString() }),
      // Log-backed liveness is what tick() ages into `stale`.
      source: { ...TEST_SOURCE, method: 'read_only_sqlite' as const },
    };
    projection.reset(started.workSessionId);
    projection.apply(started);

    const engine = new AlertEngine(stallMs, engineStart);
    engine.evaluate(started, settings);

    const now = startedAt + stallMs + 1_000;
    expect(projection.tick(now)).toBe(true);
    const [agent] = projection.agentList();
    expect(agent?.effectiveStatus).toBe('stale');
    expect(engine.sweep(projection.agentList(), settings, now)).toMatchObject([
      { id: 'alert:possibly_stalled:agent', state: 'active' },
    ]);

    if (!agent) throw new Error('expected the projected agent');
    const historic: AgentInstance = {
      ...agent,
      id: 'historic',
      liveness: { evidence: 'read_only_sqlite', lastEventAt: new Date(engineStart - 1).toISOString() },
      lastObservedAt: new Date(engineStart - 1).toISOString(),
    };
    const historicEngine = new AlertEngine(stallMs, engineStart);
    expect(historicEngine.sweep([historic], settings, now)).toEqual([]);
  });
});
