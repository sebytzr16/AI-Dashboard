import { describe, expect, it } from 'vitest';
import { Projection } from '../../src/state/Projection.js';
import { normalizedEvent, resetIds, statusProvenance, usagePayload, WS } from './helpers.js';

describe('parent/child aggregation', () => {
  it('does not double count 8 workers covered by an inclusive parent', () => {
    resetIds();
    const projection = new Projection();
    projection.reset(WS);
    let sequence = 0;
    const started = (id: string, parentAgentId?: string) => {
      projection.apply(normalizedEvent('agent.started', {
        name: id, status: 'active', statusProvenance: statusProvenance(),
      }, { agentId: id, ...(parentAgentId ? { parentAgentId } : {}), hostSequence: ++sequence }));
    };
    const usage = (id: string, outputTokens: number, attribution?: 'includes_descendants') => {
      projection.apply(normalizedEvent('metric.usage', usagePayload('cumulative', {
        usageKey: `turn:${id}`, counterEpoch: 'e1', outputTokens,
        ...(attribution ? { attribution } : {}),
      }), { agentId: id, hostSequence: ++sequence }));
    };

    started('parent-1');
    started('parent-2');
    started('parent-3');
    for (let index = 1; index <= 8; index++) started(`worker-${index}`, 'parent-1');

    // The first parent reports totals that already include its eight workers.
    usage('parent-1', 1000, 'includes_descendants');
    usage('parent-2', 50);
    usage('parent-3', 50);
    for (let index = 1; index <= 8; index++) usage(`worker-${index}`, 100);

    const snapshot = projection.snapshot(null, []);
    const workSession = snapshot.rollups.find((rollup) => rollup.scope.kind === 'workSession');
    expect(workSession?.outputTokens.value).toBe(1100);
    expect(workSession?.outputTokens.quality).toBe('exact');

    const parentRollup = snapshot.rollups.find((rollup) => rollup.scope.kind === 'agent' && rollup.scope.id === 'parent-1');
    expect(parentRollup?.outputTokens.value).toBe(1000);

    const workerRollup = snapshot.rollups.find((rollup) => rollup.scope.kind === 'agent' && rollup.scope.id === 'worker-1');
    expect(workerRollup?.outputTokens.value).toBe(100);

    const groupRollup = snapshot.rollups.find((rollup) => rollup.scope.kind === 'group' && rollup.scope.id === 'group:parent-1');
    expect(groupRollup?.outputTokens.value).toBe(800);
    expect(snapshot.groups.find((group) => group.id === 'group:parent-1')?.agentIds).toHaveLength(8);
  });

  it('advances the revision when a terminal agent rollup ages out of freshness', () => {
    resetIds();
    const stalenessMs = 60_000;
    const projection = new Projection(stalenessMs);
    projection.reset(WS);
    const observedTimestamp = new Date().toISOString();
    let sequence = 0;
    projection.apply(normalizedEvent('agent.started', {
      name: 'solo', status: 'active', statusProvenance: statusProvenance(),
    }, { agentId: 'solo', hostSequence: ++sequence, observedTimestamp }));
    projection.apply(normalizedEvent('metric.usage', usagePayload('cumulative', {
      usageKey: 'turn:solo', counterEpoch: 'e1', outputTokens: 100,
    }), { agentId: 'solo', hostSequence: ++sequence, observedTimestamp }));
    projection.apply(normalizedEvent('agent.stopped', {
      status: 'completed', statusProvenance: statusProvenance(),
    }, { agentId: 'solo', hostSequence: ++sequence, observedTimestamp }));

    expect(projection.tick(Date.now() + stalenessMs * 2)).toBe(true);
    const rollup = projection.snapshot(null, []).rollups
      .find((candidate) => candidate.scope.kind === 'agent' && candidate.scope.id === 'solo');
    expect(rollup?.outputTokens.quality).toBe('stale');
  });
});

describe('unknown member totals', () => {
  function unknownUsage(agentId: string, sequence: number, quality: 'unavailable' | 'exact' = 'unavailable') {
    return normalizedEvent('metric.usage', {
      usageMode: 'cumulative',
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      reasoningTokens: null,
      usageKey: `turn:${agentId}`,
      counterEpoch: 'e1',
    }, { agentId, hostSequence: sequence, quality });
  }

  function snapshotFor(order: readonly ('known' | 'unknown')[], unknownQuality: 'unavailable' | 'exact' = 'unavailable') {
    resetIds();
    const projection = new Projection();
    projection.reset(WS);
    let sequence = 0;
    const started = (id: string) => projection.apply(normalizedEvent('agent.started', {
      name: id, status: 'active', statusProvenance: statusProvenance(),
    }, { agentId: id, parentAgentId: 'lead', projectId: 'project:1', hostSequence: ++sequence }));
    projection.apply(normalizedEvent('agent.started', {
      name: 'lead', status: 'active', statusProvenance: statusProvenance(),
    }, { agentId: 'lead', projectId: 'project:1', hostSequence: ++sequence }));
    for (const member of order) started(member === 'known' ? 'a' : 'b');

    let usageSequence = sequence;
    for (const member of order) {
      usageSequence += 1;
      if (member === 'known') {
        projection.apply(normalizedEvent('metric.usage', usagePayload('cumulative', {
          usageKey: 'turn:a', counterEpoch: 'e1', inputTokens: 1000,
        }), { agentId: 'a', hostSequence: usageSequence }));
      } else {
        projection.apply(unknownUsage('b', usageSequence, unknownQuality));
      }
    }
    return projection.snapshot(null, []);
  }

  function rollup(snapshot: ReturnType<typeof snapshotFor>, kind: 'agent' | 'group' | 'project' | 'workSession', id: string) {
    return snapshot.rollups.find((candidate) => candidate.scope.kind === kind && candidate.scope.id === id);
  }

  for (const order of [
    ['known', 'unknown'] as const,
    ['unknown', 'known'] as const,
  ]) {
    it(`keeps group, project and WorkSession totals unavailable regardless of member order (${order.join(' then ')})`, () => {
      const snapshot = snapshotFor(order);
      for (const [kind, id] of [
        ['group', 'group:lead'],
        ['project', 'project:1'],
        ['workSession', WS],
      ] as const) {
        const value = rollup(snapshot, kind, id)?.totalTokens;
        expect(value?.value).toBeNull();
        expect(value?.quality).toBe('unavailable');
      }
      const known = rollup(snapshot, 'agent', 'a')?.totalTokens;
      expect(known?.value).toBe(1000);
      expect(known?.quality).toBe('exact');
      const unknown = rollup(snapshot, 'agent', 'b')?.totalTokens;
      expect(unknown?.value).toBeNull();
      expect(unknown?.quality).toBe('unavailable');
    });
  }

  for (const order of [
    ['known', 'unknown'] as const,
    ['unknown', 'known'] as const,
  ]) {
    it(`treats an all-null member report as unknown even when it claims exact quality (${order.join(' then ')})`, () => {
      const snapshot = snapshotFor(order, 'exact');
      for (const [kind, id] of [
        ['group', 'group:lead'],
        ['project', 'project:1'],
        ['workSession', WS],
      ] as const) {
        const value = rollup(snapshot, kind, id)?.totalTokens;
        expect(value?.value).toBeNull();
        expect(value?.quality).toBe('unavailable');
      }
      // The known member still reports its own total; only the aggregate stays unknown.
      expect(rollup(snapshot, 'agent', 'a')?.totalTokens).toMatchObject({ value: 1000, quality: 'exact' });
    });
  }
});
