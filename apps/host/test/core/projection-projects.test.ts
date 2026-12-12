import { describe, expect, it } from 'vitest';
import type { WorkSession } from '@aidash/contracts';
import { EventBus } from '../../src/events/EventBus.js';
import { EventStore } from '../../src/events/EventStore.js';
import { Projection } from '../../src/state/Projection.js';
import { adapterEvent, normalizedEvent, resetIds, statusProvenance, WS } from './helpers.js';

const ACTIVE_SESSION: WorkSession = {
  id: WS,
  startedAt: '2026-11-28T09:00:00.000Z',
  status: 'active',
  captureContent: false,
  retainAnonymousAggregates: false,
};

const PROJECT_ID = 'project:claude-code:0328453261ae6aee';

function startAgent(name: string, hostSequence: number, projectName: string | undefined = 'aidash') {
  return normalizedEvent('agent.started', {
    name, status: 'active', statusProvenance: statusProvenance(),
  }, {
    agentId: `agent:${hostSequence}`, connectionId: 'adapter:claude-code', integrationId: 'claude-code',
    projectId: PROJECT_ID, projectName, hostSequence,
  });
}

/** Mirrors the host ingestion callback: Projection reads the name, storage retains a stripped event. */
function busPipeline(hideProjectNames = false) {
  const projection = new Projection(undefined, undefined, undefined, undefined, () => hideProjectNames);
  projection.reset(WS);
  const store = new EventStore();
  store.reset(WS);
  const bus = new EventBus(() => true, (event) => {
    store.append(event);
    projection.apply(event);
  });
  return { projection, store, bus };
}

function busAgentStarted() {
  return adapterEvent('agent.started', {
    name: 'Claude Code', status: 'active', statusProvenance: statusProvenance(),
  }, {
    agentId: 'agent:1', connectionId: 'adapter:claude-code', integrationId: 'claude-code',
    projectId: PROJECT_ID, projectName: 'aidash',
  });
}

describe('project display names', () => {
  it('uses the event project name and falls back to the project id', () => {
    resetIds();
    const projection = new Projection();
    projection.reset(WS);
    projection.apply(startAgent('Claude Code', 1));

    expect(projection.snapshot(ACTIVE_SESSION, []).projects).toMatchObject([
      { id: PROJECT_ID, name: 'aidash' },
    ]);

    resetIds();
    const fallback = new Projection();
    fallback.reset(WS);
    fallback.apply(normalizedEvent('agent.started', {
      status: 'active', statusProvenance: statusProvenance(),
    }, {
      agentId: 'agent:1', connectionId: 'adapter:claude-code', integrationId: 'claude-code',
      projectId: PROJECT_ID, hostSequence: 1,
    }));

    expect(fallback.snapshot(ACTIVE_SESSION, []).projects).toMatchObject([
      { id: PROJECT_ID, name: PROJECT_ID },
    ]);
  });

  it('keeps the hashed id as the name when hideProjectNames is enabled', () => {
    resetIds();
    const projection = new Projection(undefined, undefined, undefined, undefined, () => true);
    projection.reset(WS);
    projection.apply(startAgent('Claude Code', 1));

    expect(projection.snapshot(ACTIVE_SESSION, []).projects).toMatchObject([
      { id: PROJECT_ID, name: PROJECT_ID },
    ]);
  });

  it('strips the project name from stored and streamed events while /projects keeps it', () => {
    resetIds();
    const { projection, store, bus } = busPipeline();
    bus.enqueue(busAgentStarted());
    bus.flush();

    expect(store.recent()).not.toHaveLength(0);
    expect(store.recent().every((event) => event.projectName === undefined)).toBe(true);
    const page = store.since({ workSessionId: WS, lastHostSequence: null });
    if (page.kind !== 'events') throw new Error('expected an events page');
    expect(page.events.every((event) => event.projectName === undefined)).toBe(true);

    const snapshot = projection.snapshot(ACTIVE_SESSION, store.recent());
    expect(snapshot.recentEvents.every((event) => event.projectName === undefined)).toBe(true);
    expect(snapshot.projects).toMatchObject([{ id: PROJECT_ID, name: 'aidash' }]);
  });

  it('shows the project id through the bus when hideProjectNames is enabled', () => {
    resetIds();
    const { projection, store, bus } = busPipeline(true);
    bus.enqueue(busAgentStarted());
    bus.flush();

    expect(projection.snapshot(ACTIVE_SESSION, store.recent()).projects).toMatchObject([
      { id: PROJECT_ID, name: PROJECT_ID },
    ]);
  });

  it('ignores path-like, control-bearing or oversized project names', () => {
    const invalid = ['x'.repeat(129), 'folder/name', 'folder\\name', 'bad\u0000name', 'bad\nname'];
    for (const projectName of invalid) {
      resetIds();
      const projection = new Projection();
      projection.reset(WS);
      projection.apply(startAgent('Claude Code', 1, projectName));

      expect(projection.snapshot(ACTIVE_SESSION, []).projects).toMatchObject([
        { id: PROJECT_ID, name: PROJECT_ID },
      ]);
    }

    resetIds();
    const projection = new Projection();
    projection.reset(WS);
    projection.apply(startAgent('Claude Code', 1, 'x'.repeat(128)));
    expect(projection.snapshot(ACTIVE_SESSION, []).projects).toMatchObject([
      { id: PROJECT_ID, name: 'x'.repeat(128) },
    ]);
  });
});
