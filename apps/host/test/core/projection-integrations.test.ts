import { describe, expect, it } from 'vitest';
import { CAPABILITY_KEYS } from '@aidash/contracts';
import type { AdapterCapabilities, WorkSession } from '@aidash/contracts';
import { integrationLabelFor } from '../../src/observers/IntegrationEnablement.js';
import { Projection } from '../../src/state/Projection.js';
import { normalizedEvent, resetIds, statusProvenance, WS } from './helpers.js';

function capabilities(toolCalls = false): AdapterCapabilities {
  return Object.fromEntries(CAPABILITY_KEYS.map((key) => [key, key === 'toolCalls' && toolCalls])) as AdapterCapabilities;
}

const ACTIVE_SESSION: WorkSession = {
  id: WS,
  startedAt: '2026-11-28T09:00:00.000Z',
  status: 'active',
  captureContent: false,
  retainAnonymousAggregates: false,
};

describe('snapshot integrations and connections', () => {
  it('derives a connection with health and an integration with a name from events', () => {
    resetIds();
    const projection = new Projection(120_000, () => true, (integrationId) =>
      integrationId === 'claude-code'
        ? { id: 'claude', name: 'Claude Code', supportedVersions: ['1', '2'], capabilities: capabilities(true) }
        : null);
    projection.reset(WS);

    projection.apply(normalizedEvent('agent.started', {
      name: 'Claude Agent', status: 'active', statusProvenance: statusProvenance(),
    }, {
      agentId: 'agent:claude', connectionId: 'adapter:claude-code', integrationId: 'claude-code', hostSequence: 1,
      observedTimestamp: '2026-11-28T10:00:00.000Z',
    }));
    projection.apply(normalizedEvent('adapter.health', {
      status: 'degraded', lastEventAt: '2026-11-28T10:00:05.000Z', reason: 'source stalled',
    }, {
      connectionId: 'adapter:claude-code', integrationId: 'claude-code', hostSequence: 2,
    }));

    const snapshot = projection.snapshot(ACTIVE_SESSION, []);

    expect(snapshot.connections).toHaveLength(1);
    expect(snapshot.connections[0]).toMatchObject({
      id: 'adapter:claude-code',
      integrationId: 'claude',
      label: 'Claude Code',
      health: { status: 'degraded', reason: 'source stalled' },
    });
    expect(snapshot.integrations).toEqual([{
      id: 'claude',
      name: 'Claude Code',
      supportedVersions: ['1', '2'],
      detectedVersion: '1',
      capabilities: capabilities(true),
    }]);
  });

  it('omits connections and integrations whose tool is disabled or closing', () => {
    resetIds();
    const projection = new Projection(
      120_000,
      (integrationId) => integrationId !== 'codex',
      (integrationId) => integrationId === 'claude'
        ? { id: 'claude', name: 'Claude Code', supportedVersions: [], capabilities: capabilities() }
        : null,
    );
    projection.reset(WS);
    projection.apply(normalizedEvent('agent.started', {
      status: 'active', statusProvenance: statusProvenance(),
    }, {
      agentId: 'agent:claude', connectionId: 'adapter:claude-code', integrationId: 'claude', hostSequence: 1,
    }));
    projection.apply(normalizedEvent('agent.started', {
      status: 'active', statusProvenance: statusProvenance(),
    }, {
      agentId: 'agent:codex', connectionId: 'adapter:codex', integrationId: 'codex', hostSequence: 2,
    }));

    const snapshot = projection.snapshot(ACTIVE_SESSION, []);
    expect(snapshot.connections.map((connection) => connection.id)).toEqual(['adapter:claude-code']);
    expect(snapshot.integrations.map((integration) => integration.id)).toEqual(['claude']);

    const closing: WorkSession = { ...ACTIVE_SESSION, status: 'closing' };
    const closedView = projection.snapshot(closing, []);
    expect(closedView.connections).toEqual([]);
    expect(closedView.integrations).toEqual([]);
  });

  it('bounds remembered connections to 64 entries', () => {
    resetIds();
    const projection = new Projection(120_000, () => true, () => ({
      id: 'claude', name: 'claude', supportedVersions: [], capabilities: capabilities(),
    }));
    projection.reset(WS);
    for (let index = 1; index <= 70; index++) {
      projection.apply(normalizedEvent('agent.started', {
        status: 'active', statusProvenance: statusProvenance(),
      }, {
        agentId: `agent:${index}`, connectionId: `conn:${index}`, integrationId: 'claude', hostSequence: index,
      }));
    }

    const snapshot = projection.snapshot(ACTIVE_SESSION, []);
    expect(snapshot.connections).toHaveLength(64);
    expect(snapshot.connections[0]?.id).toBe('conn:7');
    expect(snapshot.connections[0]?.label).toBe('claude · 7');
    expect(snapshot.connections[63]?.id).toBe('conn:70');
    expect(snapshot.integrations.map((integration) => integration.id)).toEqual(['claude']);
  });

  it('suppresses claude-code traffic when the claude label is disabled', () => {
    resetIds();
    const projection = new Projection(
      120_000,
      (integrationId) => integrationLabelFor(integrationId) !== 'claude',
      (integrationId) => integrationId === 'claude-code'
        ? { id: 'claude', name: 'Claude Code', supportedVersions: [], capabilities: capabilities() }
        : null,
    );
    projection.reset(WS);
    projection.apply(normalizedEvent('agent.started', {
      name: 'Claude Agent', status: 'active', statusProvenance: statusProvenance(),
    }, {
      agentId: 'agent:claude', connectionId: 'adapter:claude-code', integrationId: 'claude-code', hostSequence: 1,
    }));

    const snapshot = projection.snapshot(ACTIVE_SESSION, []);
    expect(snapshot.agents).toEqual([]);
    expect(snapshot.connections).toEqual([]);
    expect(snapshot.integrations).toEqual([]);
  });

  it('refreshes connection health on later traffic and forgets it on re-enable', () => {
    resetIds();
    const projection = new Projection(120_000, () => true, () => ({
      id: 'claude', name: 'Claude Code', supportedVersions: [], capabilities: capabilities(),
    }));
    projection.reset(WS);
    const agentSource = { agentId: 'agent:claude', connectionId: 'adapter:claude-code', integrationId: 'claude-code' };
    projection.apply(normalizedEvent('agent.started', {
      status: 'active', statusProvenance: statusProvenance(),
    }, { ...agentSource, hostSequence: 1, observedTimestamp: '2026-11-28T10:00:00.000Z' }));
    projection.apply(normalizedEvent('adapter.health', {
      status: 'degraded', lastEventAt: '2026-11-28T10:00:05.000Z', reason: 'source stalled',
    }, { connectionId: 'adapter:claude-code', integrationId: 'claude-code', hostSequence: 2 }));

    expect(projection.snapshot(ACTIVE_SESSION, []).connections[0]?.health).toMatchObject({
      status: 'degraded', reason: 'source stalled',
    });

    projection.apply(normalizedEvent('agent.status', {
      status: 'active', statusProvenance: statusProvenance(),
    }, { ...agentSource, hostSequence: 3, observedTimestamp: '2026-11-28T10:01:00.000Z' }));

    expect(projection.snapshot(ACTIVE_SESSION, []).connections[0]?.health).toEqual({
      status: 'healthy', lastEventAt: '2026-11-28T10:01:00.000Z',
    });

    projection.forgetConnections((integrationId) => integrationId === 'claude-code');
    expect(projection.snapshot(ACTIVE_SESSION, []).connections).toEqual([]);
  });

  it('retains disabled runtime provenance after its agent is evicted', () => {
    resetIds();
    const projection = new Projection(120_000, (integrationId) => integrationId !== 'disabled-tool');
    projection.reset(WS);
    const observedTimestamp = '2026-11-28T10:00:00.000Z';
    projection.apply(normalizedEvent('agent.started', {
      status: 'active', statusProvenance: statusProvenance(),
    }, {
      agentId: 'agent:hidden', runtimeSessionId: 'runtime-hidden', connectionId: 'conn:hidden',
      integrationId: 'disabled-tool', hostSequence: 1, observedTimestamp,
    }));
    projection.apply(normalizedEvent('agent.stopped', {
      status: 'completed', statusProvenance: statusProvenance(),
    }, {
      agentId: 'agent:hidden', runtimeSessionId: 'runtime-hidden', connectionId: 'conn:hidden',
      integrationId: 'disabled-tool', hostSequence: 2, observedTimestamp,
    }));
    expect(projection.acceptsRuntimeSession('runtime-hidden')).toBe(false);

    // Fill the agent cap so the terminal disabled agent is evicted; its runtime bucket
    // must stay hidden even though no live agent claims it anymore.
    for (let index = 0; index < 300; index += 1) {
      projection.apply(normalizedEvent('agent.started', {
        status: 'active', statusProvenance: statusProvenance(),
      }, {
        agentId: `agent:filler-${index}`, connectionId: `conn:${index}`,
        integrationId: 'enabled-tool', hostSequence: 3 + index, observedTimestamp,
      }));
    }

    expect(projection.snapshot(ACTIVE_SESSION, []).agents.some((agent) => agent.id === 'agent:hidden')).toBe(false);
    expect(projection.acceptsRuntimeSession('runtime-hidden')).toBe(false);
  });

  it('refreshes runtime provenance recency so an active hidden bucket survives eviction', () => {
    resetIds();
    const projection = new Projection(120_000, (integrationId) => integrationId !== 'disabled-tool');
    projection.reset(WS);
    const observedTimestamp = '2026-11-28T10:00:00.000Z';
    const hidden = {
      agentId: 'agent:hidden', runtimeSessionId: 'runtime-hidden', connectionId: 'conn:hidden',
      integrationId: 'disabled-tool',
    };
    projection.apply(normalizedEvent('agent.started', {
      status: 'active', statusProvenance: statusProvenance(),
    }, { ...hidden, hostSequence: 1, observedTimestamp }));
    projection.apply(normalizedEvent('agent.stopped', {
      status: 'completed', statusProvenance: statusProvenance(),
    }, { ...hidden, hostSequence: 2, observedTimestamp }));

    let sequence = 3;
    const fill = (prefix: string, count: number) => {
      for (let index = 0; index < count; index += 1) {
        projection.apply(normalizedEvent('agent.started', {
          status: 'active', statusProvenance: statusProvenance(),
        }, {
          agentId: `agent:${prefix}-${index}`, runtimeSessionId: `runtime-${prefix}-${index}`,
          connectionId: `conn:${prefix}-${index}`, integrationId: 'enabled-tool',
          hostSequence: sequence++, observedTimestamp,
        }));
      }
    };
    // Fill the agent cap so the terminal hidden agent is evicted from the snapshot.
    fill('a', 300);
    // A later event for the hidden runtime refreshes its recency without reviving the agent.
    projection.apply(normalizedEvent('agent.status', {
      status: 'active', statusProvenance: statusProvenance(),
    }, { ...hidden, hostSequence: sequence++, observedTimestamp }));
    // Exceed the provenance bound; eviction must drop older buckets, not the refreshed one.
    fill('b', 300);

    expect(projection.snapshot(ACTIVE_SESSION, []).agents.some((agent) => agent.id === 'agent:hidden')).toBe(false);
    expect(projection.acceptsRuntimeSession('runtime-hidden')).toBe(false);
  });

  it('omits connections whose integration id resolves to no catalog tool', () => {
    resetIds();
    const projection = new Projection();
    projection.reset(WS);
    projection.apply(normalizedEvent('agent.started', {
      status: 'active', statusProvenance: statusProvenance(),
    }, {
      agentId: 'agent:custom', connectionId: 'adapter:custom', integrationId: 'custom-tool', hostSequence: 1,
    }));

    const snapshot = projection.snapshot(ACTIVE_SESSION, []);
    expect(snapshot.connections).toEqual([]);
    expect(snapshot.integrations).toEqual([]);
  });
});
