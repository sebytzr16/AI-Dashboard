import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import type { AttentionRequest, DashboardSnapshot, ServerMessage } from '@aidash/contracts';
import type { WebSocket } from 'ws';
import { EventStore } from '../../src/events/EventStore.js';
import { RealtimeHub } from '../../src/realtime/RealtimeHub.js';

const WORK_SESSION = {
  id: 'ws-1',
  startedAt: '2026-12-12T09:00:00.000Z',
  status: 'active' as const,
  captureContent: false,
  retainAnonymousAggregates: false,
};

class TestSocket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  readonly close = vi.fn();
  readonly terminate = vi.fn();
  readonly send = vi.fn<(data: string) => void>();
}

function attention(agentId: string): AttentionRequest {
  return {
    id: `attention:repeated_failures:${agentId}`,
    agentId,
    kind: 'error',
    since: '2026-12-12T10:00:00.000Z',
    evidence: '3 failures within 5 minutes.',
  };
}

function agent(id: string): DashboardSnapshot['agents'][number] {
  return {
    id,
    workSessionId: WORK_SESSION.id,
    connectionId: `conn:${id}`,
    name: id,
    runtimeSessionIds: [],
    parentAgentId: null,
    status: 'active',
    statusProvenance: { quality: 'exact', method: 'reported' },
    lastObservedAt: '2026-12-12T10:00:00.000Z',
  };
}

let hub: RealtimeHub | undefined;

afterEach(() => {
  hub?.close();
  vi.useRealTimers();
});

it('redacts attention requests to the agents visible in the filtered snapshot', () => {
  vi.useFakeTimers();
  const snapshot: DashboardSnapshot = {
    schemaVersion: 1,
    mode: 'live',
    asOf: '2026-12-12T10:05:00.000Z',
    throughHostSequence: 0,
    workSession: WORK_SESSION,
    integrations: [],
    connections: [],
    projects: [],
    runtimeSessions: [],
    agents: [agent('visible'), agent('restricted')],
    groups: [],
    panels: [],
    tasks: [],
    worktrees: [],
    alerts: [],
    attention: [attention('visible'), attention('restricted'), attention('ghost')],
    notes: [],
    rollups: [],
    samples: [],
    recentEvents: [],
  };
  const store = new EventStore();
  store.reset(WORK_SESSION.id);
  hub = new RealtimeHub(store, () => snapshot, () => false);

  const socket = new TestSocket();
  hub.attach(socket as unknown as WebSocket, { role: 'device', transport: 'lan-http', deviceId: 'tablet' });
  socket.bufferedAmount = 2 * 1024 * 1024;
  socket.emit('message', JSON.stringify({ type: 'hello', workSessionId: WORK_SESSION.id, lastHostSequence: null }), false);

  hub.filterQueuedEvents(() => true, (agentId) => agentId !== 'restricted');
  socket.bufferedAmount = 0;
  vi.advanceTimersByTime(300);

  const messages = socket.send.mock.calls.map(([data]) => JSON.parse(data) as ServerMessage);
  const sent = messages.find((message) => message.type === 'snapshot');
  expect(sent?.type).toBe('snapshot');
  if (sent?.type === 'snapshot') {
    expect(sent.snapshot.agents.map((entry) => entry.id)).toEqual(['visible']);
    expect(sent.snapshot.attention?.map((request) => request.agentId)).toEqual(['visible']);
  }
});
