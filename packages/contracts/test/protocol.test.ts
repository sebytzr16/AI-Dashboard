import { describe, expect, it } from 'vitest';
import { isServerMessage } from '../src/index.js';
import type { ClientMessage, ServerMessage } from '../src/index.js';
import {
  adapterHealthMessage, agentStatusEvent, alertMessage, clientAck, clientHello, clientHelloFresh,
  eventBatchMessage, eventBatchWithStateMessage, errorMessage, gapMessage, heartbeatMessage,
  metricBatchMessage, projectedStatePatch, resetMessage, serverHello, sessionClosedMessage,
  snapshotMessage, dashboardSnapshot, AS_OF, WORK_SESSION_ID, HOST_SEQUENCE,
} from './support/contract-samples.js';
import {
  expectClientMessage, expectProjectedStatePatch, expectServerMessage, expectSnapshot,
} from './support/contract-validate.js';

type ServerMessageByType = { [T in ServerMessage['type']]: Extract<ServerMessage, { type: T }> };
type ClientMessageByType = { [T in ClientMessage['type']]: Extract<ClientMessage, { type: T }> };

/** Compile-time exhaustive map: a new ServerMessage variant fails until it is added here. */
const serverCases: ServerMessageByType = {
  hello: serverHello,
  snapshot: snapshotMessage,
  'event.batch': eventBatchWithStateMessage,
  'metric.batch': metricBatchMessage,
  alert: alertMessage,
  'adapter.health': adapterHealthMessage,
  'session.closed': sessionClosedMessage,
  reset: resetMessage,
  heartbeat: heartbeatMessage,
  gap: gapMessage,
  error: errorMessage,
};

/** Compile-time exhaustive map: a new ClientMessage variant fails until it is added here. */
const clientCases: ClientMessageByType = {
  hello: clientHello,
  ack: clientAck,
};

function roundTrip<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

describe('realtime protocol JSON round-trips', () => {
  it('covers every exported server message type', () => {
    expect(Object.keys(serverCases).sort()).toEqual([
      'adapter.health', 'alert', 'error', 'event.batch', 'gap', 'heartbeat', 'hello',
      'metric.batch', 'reset', 'session.closed', 'snapshot',
    ]);
  });

  it('round-trips every server message through JSON and validates its shape', () => {
    for (const [type, message] of Object.entries(serverCases)) {
      const parsed = roundTrip(message);
      expect(parsed, type).toStrictEqual(message);
      expectServerMessage(parsed);
    }
  });

  it('round-trips optional fields by omitting them rather than keeping undefined', () => {
    const message: Record<string, unknown> = {
      ...eventBatchMessage,
      state: undefined,
      events: [{
        ...agentStatusEvent,
        sourceTimestamp: undefined,
        provenance: undefined,
        correlationId: undefined,
        sourceCursor: undefined,
      }],
    };
    const expectedEvent = { ...agentStatusEvent } as Record<string, unknown>;
    for (const key of ['sourceTimestamp', 'provenance', 'correlationId', 'sourceCursor']) delete expectedEvent[key];
    const wire = JSON.stringify(message);
    expect(wire).not.toContain('undefined');
    const parsed = JSON.parse(wire) as Record<string, unknown>;
    expect(parsed).toStrictEqual({
      type: 'event.batch',
      workSessionId: WORK_SESSION_ID,
      throughHostSequence: HOST_SEQUENCE,
      events: [expectedEvent],
    });
    expect('state' in parsed).toBe(false);
    const event = (parsed.events as Record<string, unknown>[])[0] as Record<string, unknown>;
    for (const key of ['sourceTimestamp', 'provenance', 'correlationId', 'sourceCursor']) {
      expect(key in event, key).toBe(false);
    }
    expectServerMessage(parsed);
  });

  it('keeps a null snapshot work session distinct from an absent optional field', () => {
    const message = {
      type: 'snapshot',
      snapshot: { ...dashboardSnapshot, workSession: null, revision: undefined, capacity: undefined },
    };
    const parsed = roundTrip(message);
    expect(parsed.snapshot.workSession).toBeNull();
    expect('workSession' in parsed.snapshot).toBe(true);
    expect('revision' in parsed.snapshot).toBe(false);
    expect('capacity' in parsed.snapshot).toBe(false);
    expectServerMessage(parsed);
  });

  it('round-trips the snapshot body independently for REST consumers', () => {
    const parsed = roundTrip(dashboardSnapshot);
    expect(parsed).toEqual(dashboardSnapshot);
    expectSnapshot(parsed);
  });

  it('round-trips the projected state patch carried by event batches', () => {
    const parsed = roundTrip(projectedStatePatch);
    expect(parsed).toEqual(projectedStatePatch);
    expectProjectedStatePatch(parsed);
  });

  it('keeps every event.batch variant valid, with and without a state patch', () => {
    for (const message of [eventBatchMessage, eventBatchWithStateMessage]) {
      const parsed = roundTrip(message);
      expect(parsed).toEqual(message);
      const validated = expectServerMessage(parsed);
      expect(validated).toMatchObject({ type: 'event.batch', workSessionId: WORK_SESSION_ID });
    }
  });

  it('keeps every gap reason and reset reason valid after JSON', () => {
    const gaps = ['retention', 'session_changed', 'cursor_ahead', 'overload'] as const;
    for (const reason of gaps) {
      const message = { ...gapMessage, reason } satisfies ServerMessage;
      const parsed = roundTrip(message);
      expect(parsed).toEqual(message);
      expectServerMessage(parsed);
    }
    const resets = ['session_closed', 'session_started', 'host_reset'] as const;
    for (const reason of resets) {
      const message = { ...resetMessage, reason } satisfies ServerMessage;
      const parsed = roundTrip(message);
      expect(parsed).toEqual(message);
      expectServerMessage(parsed);
    }
  });

  it('keeps a null cursor hello and a zero-sequence ack valid after JSON', () => {
    const hello = { ...serverHello, workSessionId: null, throughHostSequence: 0 } satisfies ServerMessage;
    const parsedHello = expectServerMessage(roundTrip(hello));
    expect(parsedHello).toMatchObject({ type: 'hello', workSessionId: null, throughHostSequence: 0 });

    const ack = { type: 'ack', workSessionId: WORK_SESSION_ID, hostSequence: 0 } satisfies ClientMessage;
    expectClientMessage(roundTrip(ack));
  });

  it('covers every exported client message type and validates it with isClientMessage', () => {
    expect(Object.keys(clientCases).sort()).toEqual(['ack', 'hello']);
    for (const [type, message] of Object.entries(clientCases)) {
      const parsed = roundTrip(message);
      expect(parsed, type).toEqual(message);
      expectClientMessage(parsed);
    }
    const fresh = roundTrip(clientHelloFresh);
    expect(fresh).toEqual(clientHelloFresh);
    expectClientMessage(fresh);
    expect(fresh).toMatchObject({ lastHostSequence: null });
  });

  it('validates every sample with the exported server guard', () => {
    for (const [type, message] of Object.entries(serverCases)) {
      expect(isServerMessage(roundTrip(message)), type).toBe(true);
    }
    expect(isServerMessage({ ...serverHello, schemaVersion: 2 })).toBe(false);
    expect(isServerMessage({ ...serverHello, heartbeatMs: -1 })).toBe(false);
    expect(isServerMessage({ type: 'command.run' })).toBe(false);
  });

  it('rejects snapshot frames whose required snapshot members are missing', () => {
    const required = [
      'mode', 'asOf', 'throughHostSequence', 'workSession', 'integrations', 'connections',
      'projects', 'runtimeSessions', 'agents', 'groups', 'panels', 'tasks', 'worktrees',
      'alerts', 'notes', 'rollups', 'samples', 'recentEvents',
    ];
    expect(isServerMessage({ type: 'snapshot', snapshot: { schemaVersion: 1 } })).toBe(false);
    for (const key of required) {
      const snapshot = { ...dashboardSnapshot } as Record<string, unknown>;
      delete snapshot[key];
      expect(isServerMessage({ type: 'snapshot', snapshot }), key).toBe(false);
    }
    expect(isServerMessage({ type: 'snapshot', snapshot: dashboardSnapshot })).toBe(true);
  });

  it('rejects batch and alert frames whose elements are not valid contract entities', () => {
    expect(isServerMessage({
      type: 'event.batch', workSessionId: WORK_SESSION_ID, throughHostSequence: HOST_SEQUENCE, events: [42],
    })).toBe(false);
    expect(isServerMessage({
      type: 'event.batch', workSessionId: WORK_SESSION_ID, throughHostSequence: HOST_SEQUENCE,
      events: [{ ...agentStatusEvent, hostSequence: -1 }],
    })).toBe(false);
    expect(isServerMessage({
      type: 'event.batch', workSessionId: WORK_SESSION_ID, throughHostSequence: HOST_SEQUENCE,
      events: [agentStatusEvent], state: { baseRevision: 1, revision: 2 },
    })).toBe(false);
    expect(isServerMessage({
      type: 'metric.batch', workSessionId: WORK_SESSION_ID, throughHostSequence: HOST_SEQUENCE, samples: [{}],
    })).toBe(false);
    expect(isServerMessage({ type: 'alert', alert: {}, hostSequence: 1 })).toBe(false);
    expect(isServerMessage({ type: 'adapter.health', event: { type: 'adapter.health' } })).toBe(false);
    expect(isServerMessage(alertMessage)).toBe(true);
    expect(isServerMessage(adapterHealthMessage)).toBe(true);
  });

  it('rejects unknown server and client discriminants', () => {
    expect(() => expectServerMessage({ type: 'command.run' })).toThrow();
    expect(() => expectClientMessage({ type: 'ack', workSessionId: WORK_SESSION_ID, hostSequence: -1 })).toThrow();
    expect(() => expectClientMessage({ type: 'hello', workSessionId: WORK_SESSION_ID })).toThrow();
  });

  it('preserves the host sequence only as a safe integer', () => {
    const message = { ...metricBatchMessage, throughHostSequence: HOST_SEQUENCE } satisfies ServerMessage;
    const parsed = roundTrip(message);
    expect(parsed).toMatchObject({ throughHostSequence: HOST_SEQUENCE });
    expectServerMessage(parsed);
    expect(() => expectServerMessage({ ...message, throughHostSequence: 1.5 })).toThrow();
  });
});
