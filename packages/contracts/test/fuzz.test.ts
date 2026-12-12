import { describe, expect, it } from 'vitest';
import * as contracts from '../src/index.js';
import {
  EVENT_TYPES,
  LATENCY_STAGES,
  LatencyRecorder,
  QUALITIES,
  catalogIntegrationId,
  isClientMessage,
  isEventType,
  isHostSequence,
  isQuality,
  isServerMessage,
  percentileFromSorted,
} from '../src/index.js';

/**
 * Contract fuzz tests: every runtime guard must accept anything `unknown`
 * without throwing, hang or leak non-contract values. No new dependency; the
 * generator is a seeded mulberry32 so failures reproduce.
 */

type Random = () => number;

function createFuzzRandom(seed: number): Random {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function randomInt(random: Random, min: number, max: number): number {
  return min + Math.floor(random() * (max - min + 1));
}

function pick<T>(random: Random, items: readonly T[]): T {
  return items[Math.min(items.length - 1, Math.floor(random() * items.length))]!;
}

const UNICODE_STRINGS = [
  '',
  ' ',
  '\u0000',
  '\uD800',
  '\uDFFF',
  '\uD800\uD800',
  '🚀',
  '🚀'.repeat(512),
  'ａｃｋ',
  'ack\u200B',
  '\u202Eack',
  'héllo',
  '𝕒𝕔𝕜',
  '{"type":"ack","workSessionId":null,"hostSequence":0',
  '{"type":"hello","workSessionId":null,"lastHost',
  'not json at all',
  '0x10',
  '-0',
  'NaN',
] as const;

/** Serialized frames as they arrive on the wire, before JSON.parse. */
const SERIALIZED_FRAMES = [
  '{"type":"ack","workSessionId":"ws-1","hostSequence":42}',
  '{"type":"hello","workSessionId":null,"lastHostSequence":null}',
  '{"type":"ack","workSessionId":"워크-세션","hostSequence":0}',
] as const;

const HOSTILE_NUMBERS = [
  -1,
  1.5,
  -1.5,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  Number.MAX_SAFE_INTEGER + 1,
  Number.MAX_SAFE_INTEGER + 2,
  Number.MIN_SAFE_INTEGER,
  1e308,
  -1e308,
] as const;

const HOSTILE_NON_STRINGS: readonly unknown[] = [
  undefined,
  null,
  false,
  true,
  ...HOSTILE_NUMBERS,
  0n,
  1n,
  -1n,
  Symbol('ack'),
  Symbol('type'),
  () => 'ack',
  [],
  ['ack'],
  ['hello', null, 0],
  {},
  { type: 'ack' },
  new Date(0),
  new Map(),
  new Set(),
  /ack/,
  new Uint8Array(0),
];

/** Names inherited by every plain object; no guard may treat them as contract values. */
const INHERITED_MEMBERS = [
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
  '__defineGetter__',
  '__lookupGetter__',
] as const;

const MALFORMED_CLIENT_MESSAGES: readonly unknown[] = [
  {},
  Object.create({ type: 'ack', workSessionId: null, hostSequence: 0 }),
  Object.create({ type: 'hello', workSessionId: null, lastHostSequence: 0 }),
  { type: 'ack' },
  { type: 'ack', workSessionId: null },
  { type: 'ack', workSessionId: null, hostSequence: -1 },
  { type: 'ack', workSessionId: null, hostSequence: 1.5 },
  { type: 'ack', workSessionId: null, hostSequence: Number.MAX_SAFE_INTEGER + 1 },
  { type: 'ack', workSessionId: null, hostSequence: '0' },
  { type: 'ack', workSessionId: 7, hostSequence: 0 },
  { type: 'ack', workSessionId: '', hostSequence: 0 },
  { type: 'ack', workSessionId: {}, hostSequence: 0 },
  { type: 'hello', workSessionId: null },
  { type: 'hello', workSessionId: null, lastHostSequence: -1 },
  { type: 'hello', workSessionId: null, lastHostSequence: '0' },
  { type: 'hello', workSessionId: '', lastHostSequence: null },
  { type: 'snapshot', workSessionId: null, hostSequence: 0 },
  { type: 'ack\u0000', workSessionId: null, hostSequence: 0 },
  { type: '__proto__', workSessionId: null, hostSequence: 0 },
  { type: Symbol('ack'), workSessionId: null, hostSequence: 0 },
  Object.create(null),
  [['type', 'ack']],
];

const VALID_CLIENT_MESSAGES: readonly unknown[] = [
  { type: 'hello', workSessionId: null, lastHostSequence: null },
  { type: 'hello', workSessionId: 'ws-1', lastHostSequence: 0 },
  { type: 'hello', workSessionId: 'ws-1', lastHostSequence: 42 },
  { type: 'ack', workSessionId: null, hostSequence: 0 },
  { type: 'ack', workSessionId: '워크-세션', hostSequence: 9007199254740991 },
  { type: 'ack', workSessionId: 'a'.repeat(4096), hostSequence: 1, extra: '🚀' },
];

/** One valid frame per ServerMessage variant, shaped from src/protocol.ts. */
const SERVER_EVENT_SOURCE = {
  integrationId: 'claude',
  sourceVersion: null,
  connectionId: 'conn-1',
  sourceSessionId: null,
  method: 'hook',
};

const VALID_NORMALIZED_EVENT = {
  type: 'agent.started',
  schemaVersion: 1,
  eventId: 'evt-1',
  workSessionId: 'ws-1',
  source: SERVER_EVENT_SOURCE,
  observedTimestamp: '2026-01-01T00:00:00.000Z',
  severity: 'info',
  quality: 'exact',
  containsSensitiveContent: false,
  hostSequence: 0,
  payload: {},
};

const VALID_HEALTH_EVENT = {
  ...VALID_NORMALIZED_EVENT,
  type: 'adapter.health',
  eventId: 'evt-health',
  payload: { status: 'healthy', lastEventAt: null },
};

const VALID_SNAPSHOT = {
  schemaVersion: 1,
  mode: 'live',
  asOf: '2026-01-01T00:00:00.000Z',
  throughHostSequence: 0,
  workSession: null,
  integrations: [],
  connections: [],
  projects: [],
  runtimeSessions: [],
  agents: [],
  groups: [],
  panels: [],
  tasks: [],
  worktrees: [],
  alerts: [],
  notes: [],
  rollups: [],
  samples: [],
  recentEvents: [],
};

const VALID_METRIC_SAMPLE = {
  workSessionId: 'ws-1',
  metric: 'tokens',
  scope: { kind: 'agent', id: 'agent-1' },
  source: SERVER_EVENT_SOURCE,
  measurement: { value: 1, quality: 'exact' },
  unit: 'tokens',
  periodStart: '2026-01-01T00:00:00.000Z',
  periodEnd: '2026-01-01T00:01:00.000Z',
  mode: 'delta',
};

const VALID_ALERT = {
  id: 'alert-1',
  ruleId: 'rule-1',
  title: 'High latency',
  workSessionId: 'ws-1',
  severity: 'warning',
  state: 'active',
  raisedAt: '2026-01-01T00:00:00.000Z',
  acknowledged: false,
  suppressed: false,
};

const VALID_STATE_PATCH = {
  baseRevision: 0,
  revision: 1,
  asOf: '2026-01-01T00:00:00.000Z',
  groups: [],
  rollups: [],
};

const VALID_SERVER_MESSAGES: readonly unknown[] = [
  { type: 'hello', schemaVersion: 1, heartbeatMs: 15000, workSessionId: null, throughHostSequence: 0 },
  { type: 'hello', schemaVersion: 1, heartbeatMs: 15000, workSessionId: 'ws-1', throughHostSequence: 42 },
  { type: 'snapshot', snapshot: VALID_SNAPSHOT },
  {
    type: 'event.batch',
    workSessionId: 'ws-1',
    throughHostSequence: 3,
    events: [VALID_NORMALIZED_EVENT],
    state: VALID_STATE_PATCH,
  },
  { type: 'event.batch', workSessionId: null, throughHostSequence: 3, events: [] },
  { type: 'metric.batch', workSessionId: 'ws-1', throughHostSequence: 4, samples: [VALID_METRIC_SAMPLE] },
  { type: 'alert', alert: VALID_ALERT, hostSequence: 5 },
  { type: 'adapter.health', event: VALID_HEALTH_EVENT },
  { type: 'session.closed', workSessionId: 'ws-1', closedAt: '2026-01-01T00:00:00.000Z' },
  { type: 'reset', workSessionId: null, reason: 'session_closed' },
  { type: 'heartbeat', sentAt: '2026-01-01T00:00:00.000Z' },
  {
    type: 'gap',
    workSessionId: 'ws-1',
    throughHostSequence: 6,
    requestedHostSequence: null,
    oldestHostSequence: null,
    reason: 'retention',
  },
  { type: 'error', code: 'bad_request', message: 'Malformed frame' },
];

const MALFORMED_SERVER_MESSAGES: readonly unknown[] = [
  {},
  // Structurally valid as a frame, but every field is inherited: a guard must trust own properties only.
  Object.create({
    type: 'hello',
    schemaVersion: 1,
    heartbeatMs: 15000,
    workSessionId: null,
    throughHostSequence: 0,
  }),
  { type: 'unknown' },
  { type: 'hello' },
  { type: 'hello', schemaVersion: 2, heartbeatMs: 15000, workSessionId: null, throughHostSequence: 0 },
  { type: 'hello', schemaVersion: 1, heartbeatMs: -1, workSessionId: null, throughHostSequence: 0 },
  { type: 'hello', schemaVersion: 1, heartbeatMs: 15000, workSessionId: '', throughHostSequence: 0 },
  { type: 'hello', schemaVersion: 1, heartbeatMs: 15000, workSessionId: null, throughHostSequence: '0' },
  { type: 'snapshot', snapshot: null },
  { type: 'snapshot', snapshot: { ...VALID_SNAPSHOT, schemaVersion: 2 } },
  { type: 'snapshot', snapshot: { ...VALID_SNAPSHOT, integrations: 'none' } },
  { type: 'event.batch', workSessionId: 'ws-1', throughHostSequence: 0, events: 'none' },
  { type: 'event.batch', workSessionId: 'ws-1', throughHostSequence: 0, events: [{}] },
  {
    type: 'event.batch',
    workSessionId: 'ws-1',
    throughHostSequence: 0,
    events: [VALID_NORMALIZED_EVENT],
    state: { baseRevision: 0 },
  },
  { type: 'metric.batch', workSessionId: 'ws-1', throughHostSequence: 0, samples: [{}] },
  { type: 'alert', alert: VALID_ALERT },
  { type: 'alert', alert: { ...VALID_ALERT, acknowledged: 'no' }, hostSequence: 0 },
  { type: 'adapter.health', event: VALID_NORMALIZED_EVENT },
  { type: 'session.closed', workSessionId: '', closedAt: '2026-01-01T00:00:00.000Z' },
  { type: 'reset', workSessionId: null, reason: 'host_restart' },
  { type: 'heartbeat', sentAt: '' },
  {
    type: 'gap',
    workSessionId: null,
    throughHostSequence: 0,
    requestedHostSequence: -1,
    oldestHostSequence: null,
    reason: 'retention',
  },
  { type: 'error', code: 'bad_request' },
  { type: '__proto__' },
  { type: Symbol('hello') },
  Object.create(null),
  [['type', 'hello']],
];

const GUARDS: readonly [string, (value: unknown) => boolean][] = [
  ['isQuality', isQuality],
  ['isEventType', isEventType],
  ['isHostSequence', isHostSequence],
  ['isClientMessage', isClientMessage],
  ['isServerMessage', isServerMessage],
];

/**
 * Every runtime function exported by packages/contracts. Guards are fuzzed by
 * GUARDS above; parsers get their own named describe section instead of a
 * boolean return. A new runtime export must be added here (and covered) or the
 * exhaustiveness test below fails, so the suite cannot silently shrink.
 */
const RUNTIME_EXPORTS: readonly string[] = [
  ...GUARDS.map(([name]) => name),
  'catalogIntegrationId',
  'LatencyRecorder',
  'percentileFromSorted',
];

/** Positive and negative samples per guard, so each symbol has an explicit matrix. */
const GUARD_CASES: Readonly<Record<string, { accept: readonly unknown[]; reject: readonly unknown[] }>> = {
  isQuality: {
    accept: QUALITIES,
    reject: ['', ' ', 'Exact', 'exact ', 'unknown', ...INHERITED_MEMBERS, ...HOSTILE_NON_STRINGS],
  },
  isEventType: {
    accept: EVENT_TYPES,
    reject: ['', 'agent.', 'Agent.Started', 'agent.started ', ...INHERITED_MEMBERS, ...HOSTILE_NON_STRINGS],
  },
  isHostSequence: {
    accept: [0, 1, 42, Number.MAX_SAFE_INTEGER],
    reject: [
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      '0',
      null,
      undefined,
      ...INHERITED_MEMBERS,
      ...UNICODE_STRINGS,
    ],
  },
  isClientMessage: {
    accept: VALID_CLIENT_MESSAGES,
    reject: [...MALFORMED_CLIENT_MESSAGES, ...HOSTILE_NON_STRINGS, ...INHERITED_MEMBERS, ...UNICODE_STRINGS],
  },
  isServerMessage: {
    accept: VALID_SERVER_MESSAGES,
    reject: [...MALFORMED_SERVER_MESSAGES, ...HOSTILE_NON_STRINGS, ...INHERITED_MEMBERS, ...UNICODE_STRINGS],
  },
};

const OBJECT_KEYS = [
  'type',
  'workSessionId',
  'hostSequence',
  'lastHostSequence',
  'payload',
  'events',
  'snapshot',
  'alert',
  'schemaVersion',
  '🚀',
  '\u0000',
  '',
  '0',
] as const;

function randomPrimitive(random: Random): unknown {
  switch (randomInt(random, 0, 12)) {
    case 0:
      return null;
    case 1:
      return undefined;
    case 2:
      return pick(random, [0, -0, 1, -1, 0.5, ...HOSTILE_NUMBERS]);
    case 3:
      return pick(random, ['', 'ack', 'hello', 'agent.started', 'exact', ...INHERITED_MEMBERS, ...UNICODE_STRINGS]);
    case 4:
      return randomInt(random, 0, 1) === 0;
    case 5:
      return BigInt(randomInt(random, -1000, 1000));
    case 6:
      return Symbol(pick(random, ['type', '__proto__', '🚀']));
    case 7:
      return () => randomInt(random, 0, 10);
    case 8:
      return new Date(randomInt(random, 0, 2 ** 40));
    case 9:
      return new Map([[randomInt(random, 0, 10), randomInt(random, 0, 10)]]);
    case 10:
      return new Set([randomInt(random, 0, 10)]);
    default:
      return new Uint8Array(randomInt(random, 0, 8));
  }
}

function randomValue(random: Random, depth = 0): unknown {
  const roll = random();
  if (depth >= 4 || roll < 0.55) {
    return randomPrimitive(random);
  }
  if (roll < 0.7) {
    return Array.from({ length: randomInt(random, 0, 4) }, () => randomValue(random, depth + 1));
  }
  if (roll < 0.8) {
    return new Map([[randomValue(random, depth + 1), randomValue(random, depth + 1)]]);
  }
  const record: Record<string, unknown> = {};
  for (let index = 0; index < randomInt(random, 0, 5); index += 1) {
    record[pick(random, OBJECT_KEYS)] = randomValue(random, depth + 1);
  }
  return record;
}

function expectNoThrow(guard: (value: unknown) => boolean, value: unknown, label: string): boolean {
  let result = false;
  expect(() => { result = guard(value); }, `${label} threw`).not.toThrow();
  expect(typeof result, `${label} returned a non-boolean`).toBe('boolean');
  return result;
}

describe('contract fuzz: runtime guards', () => {
  it('fuzzes every runtime function the package exports', () => {
    const exportedFunctions = Object.entries(contracts)
      .filter(([, value]) => typeof value === 'function')
      .map(([name]) => name)
      .sort();
    expect(exportedFunctions).toEqual([...RUNTIME_EXPORTS].sort());
    for (const name of RUNTIME_EXPORTS) {
      expect(contracts, `${name} is registered but no longer exported`).toHaveProperty(name);
    }
  });

  it('accepts every documented positive sample and rejects every negative one', () => {
    for (const [name, guard] of GUARDS) {
      const cases = GUARD_CASES[name];
      expect(cases, `${name} has no positive/negative cases`).toBeDefined();
      for (const value of cases!.accept) {
        expect(guard(value), `${name} rejected a positive sample`).toBe(true);
      }
      for (const value of cases!.reject) {
        expect(guard(value), `${name} accepted a negative sample`).toBe(false);
      }
    }
  });

  it('returns a boolean for every randomly generated value', () => {
    const random = createFuzzRandom(0x5eed1);
    for (let iteration = 0; iteration < 1500; iteration += 1) {
      const value = randomValue(random);
      for (const [name, guard] of GUARDS) {
        expectNoThrow(guard, value, `${name} iteration ${iteration}`);
      }
    }
  });

  it('only accepts members of the declared unions and never inherited values', () => {
    const random = createFuzzRandom(0x5eed2);
    let clientMatches = 0;
    for (let iteration = 0; iteration < 1500; iteration += 1) {
      // Seed the corpus with handcrafted valid messages: purely random values
      // almost never satisfy the structural client-message guard, so without
      // this seed the accept-side assertions below are dead code.
      const value = iteration < VALID_CLIENT_MESSAGES.length
        ? VALID_CLIENT_MESSAGES[iteration]
        : random() < 0.3
          ? pick(random, VALID_CLIENT_MESSAGES)
          : randomValue(random);
      if (isQuality(value)) {
        expect(QUALITIES).toContain(value);
      }
      if (isEventType(value)) {
        expect(EVENT_TYPES).toContain(value);
      }
      if (isHostSequence(value)) {
        expect(Number.isSafeInteger(value)).toBe(true);
        expect(value).toBeGreaterThanOrEqual(0);
      }
      if (isClientMessage(value)) {
        clientMatches += 1;
        const message = value as Record<string, unknown>;
        expect(message.workSessionId === null || typeof message.workSessionId === 'string').toBe(true);
        if (message.workSessionId === '') {
          expect.fail('empty workSessionId must be rejected');
        }
        if (message.type === 'hello') {
          expect('lastHostSequence' in message).toBe(true);
          expect(isHostSequence(message.lastHostSequence) || message.lastHostSequence === null).toBe(true);
        } else {
          expect(message.type).toBe('ack');
          expect(isHostSequence(message.hostSequence)).toBe(true);
        }
      }
    }
    expect(clientMatches).toBeGreaterThanOrEqual(VALID_CLIENT_MESSAGES.length);
  });

  it('rejects unicode-heavy text and every truncated serialized frame', () => {
    for (const text of UNICODE_STRINGS) {
      expect(isQuality(text), `isQuality accepted ${JSON.stringify(text)}`).toBe(false);
      expect(isEventType(text), `isEventType accepted ${JSON.stringify(text)}`).toBe(false);
      expect(isHostSequence(text), `isHostSequence accepted ${JSON.stringify(text)}`).toBe(false);
      expect(isClientMessage(text), `isClientMessage accepted ${JSON.stringify(text)}`).toBe(false);
      // Wire text is parsed before the guard sees it, so a truncated frame must
      // die cleanly in JSON.parse rather than reaching the guard as a string.
      if (text.startsWith('{') || text.startsWith('[')) {
        expect(() => JSON.parse(text), `JSON.parse accepted ${JSON.stringify(text)}`).toThrow(SyntaxError);
      }
    }
    for (const raw of SERIALIZED_FRAMES) {
      expect(isClientMessage(JSON.parse(raw))).toBe(true);
      for (let end = 0; end < raw.length; end += 1) {
        const prefix = raw.slice(0, end);
        // Wire text is parsed before the guard sees it (RealtimeHub), so a
        // truncated frame must die in JSON.parse and never reach a value.
        expect(() => JSON.parse(prefix), `JSON.parse accepted ${JSON.stringify(prefix)}`).toThrow(SyntaxError);
        expect(isClientMessage(prefix), `isClientMessage accepted ${JSON.stringify(prefix)}`).toBe(false);
      }
    }
  });

  it('rejects hostile non-string primitives and plain objects', () => {
    for (const value of HOSTILE_NON_STRINGS) {
      expect(isQuality(value)).toBe(false);
      expect(isEventType(value)).toBe(false);
      expect(isHostSequence(value)).toBe(false);
      expect(isClientMessage(value)).toBe(false);
    }
  });

  it('rejects members inherited from a prototype', () => {
    const inheritedAck = Object.create({ type: 'ack', workSessionId: null, hostSequence: 0 });
    const inheritedHello = Object.create({ type: 'hello', workSessionId: null, lastHostSequence: 0 });
    for (const value of [inheritedAck, inheritedHello]) {
      expectNoThrow(isClientMessage, value, 'isClientMessage inherited');
      expect(isClientMessage(value)).toBe(false);
    }
    for (const name of INHERITED_MEMBERS) {
      expect(isQuality(name), `isQuality accepted inherited ${name}`).toBe(false);
      expect(isEventType(name), `isEventType accepted inherited ${name}`).toBe(false);
      expect(isHostSequence(name)).toBe(false);
      expect(isClientMessage(name)).toBe(false);
    }
  });

  it('rejects every malformed client message', () => {
    for (const value of MALFORMED_CLIENT_MESSAGES) {
      expectNoThrow(isClientMessage, value, 'isClientMessage malformed');
      expect(isClientMessage(value), `accepted ${String(JSON.stringify(value))}`).toBe(false);
    }
  });

  it('accepts well-formed client messages without mutating them', () => {
    for (const value of VALID_CLIENT_MESSAGES) {
      const frozen = Object.freeze(value as Record<string, unknown>);
      const before = JSON.stringify(frozen);
      expect(isClientMessage(frozen)).toBe(true);
      expect(isClientMessage(frozen)).toBe(true);
      expect(JSON.stringify(frozen)).toBe(before);
    }
  });

  it('applies structural checks to oversized values without hanging', () => {
    const huge = 'x'.repeat(1_000_000);
    const oversizedType = { type: huge, workSessionId: null, hostSequence: 0 };
    const oversizedSequence = { type: 'ack', workSessionId: null, hostSequence: huge };
    const rejected: readonly unknown[] = [huge, oversizedType, oversizedSequence, ['agent.started', huge]];
    const started = Date.now();
    for (const value of rejected) {
      expect(isQuality(value)).toBe(false);
      expect(isEventType(value)).toBe(false);
      expect(isHostSequence(value)).toBe(false);
      expectNoThrow(isClientMessage, value, 'isClientMessage oversized');
      expect(isClientMessage(value), `accepted oversized ${String(typeof value)}`).toBe(false);
    }
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('records the known gap: id and payload size are bounded only by the transport', () => {
    // Known gap, documented rather than asserted as correct: isClientMessage is
    // purely structural. An Id is any non-empty string and unknown extra
    // properties are never inspected, so an oversized Session id or `payload`
    // passes this guard. The wire-level bound lives in the transport
    // (apps/host app.ts websocket maxPayload: 4096), so such frames never reach
    // the guard. Assert only that these stay non-throwing and bounded in time;
    // do not lock in unbounded acceptance as contract behavior.
    const huge = 'x'.repeat(1_000_000);
    const oversizedSession = { type: 'ack', workSessionId: huge, hostSequence: 0 };
    const unknownExtra = { type: 'ack', workSessionId: null, hostSequence: 0, payload: huge };
    expectNoThrow(isClientMessage, oversizedSession, 'isClientMessage oversized session');
    expectNoThrow(isClientMessage, unknownExtra, 'isClientMessage oversized payload');
  });

  it('rejects deep values in validated fields without recursing into them', () => {
    let nested: unknown = { leaf: true };
    for (let depth = 0; depth < 10_000; depth += 1) {
      nested = { nested };
    }
    // workSessionId is validated by typeof alone, so a 10k-deep object is
    // rejected in O(1) with no recursion and no stack overflow.
    const deepSession = { type: 'ack', workSessionId: nested, hostSequence: 0 };
    expectNoThrow(isClientMessage, deepSession, 'isClientMessage deep workSessionId');
    expect(isClientMessage(deepSession)).toBe(false);
    // A bare deep object has neither `type` nor `workSessionId`.
    expectNoThrow(isClientMessage, nested, 'isClientMessage nested');
    expect(isClientMessage(nested)).toBe(false);
    // Extra fields such as `payload` are never inspected, so a deep value there
    // is accepted without being walked.
    const deepPayload = { type: 'ack', workSessionId: null, hostSequence: 0, payload: nested };
    expectNoThrow(isClientMessage, deepPayload, 'isClientMessage deep payload');
    expect(isClientMessage(deepPayload)).toBe(true);
  });
});

describe('contract fuzz: catalogIntegrationId', () => {
  it('returns unknown ids unchanged, including inherited property names', () => {
    for (const id of [
      '__proto__',
      'constructor',
      'prototype',
      'toString',
      'valueOf',
      'hasOwnProperty',
      'isPrototypeOf',
      'propertyIsEnumerable',
      'toLocaleString',
      '__defineGetter__',
      '__lookupGetter__',
    ]) {
      expect(catalogIntegrationId(id)).toBe(id);
    }
  });

  it('returns unicode and oversized ids unchanged', () => {
    for (const id of [...UNICODE_STRINGS, 'x'.repeat(1_000_000)]) {
      expect(catalogIntegrationId(id)).toBe(id);
    }
  });

  it('still normalizes the known adapter alias', () => {
    expect(catalogIntegrationId('claude-code')).toBe('claude');
    expect(catalogIntegrationId('claude')).toBe('claude');
  });
});

describe('contract fuzz: latency helpers', () => {
  it('percentileFromSorted selects a rank without throwing for arbitrary input', () => {
    const random = createFuzzRandom(0x1a7e);
    const percentiles = [
      0, 1, 50, 95, 99, 100, -1, -0.5, 101, 1e308,
      Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY,
    ];
    for (let iteration = 0; iteration < 1000; iteration += 1) {
      const sorted = Array.from({ length: randomInt(random, 0, 24) }, () =>
        pick(random, [0, 0.5, 1, -0, -1, ...HOSTILE_NUMBERS]));
      for (const percentile of percentiles) {
        expect(
          () => percentileFromSorted(sorted, percentile),
          `percentileFromSorted threw on ${JSON.stringify(sorted)} at ${String(percentile)}`,
        ).not.toThrow();
        const result = percentileFromSorted(sorted, percentile);
        expect(
          result === null || typeof result === 'number',
          `percentileFromSorted returned a non-number for ${String(percentile)}`,
        ).toBe(true);
      }
    }
    expect(percentileFromSorted([], 50)).toBeNull();
    expect(percentileFromSorted([10, 20, 30], 50)).toBe(20);
    expect(percentileFromSorted([10, 20, 30], 100)).toBe(30);
  });

  it('LatencyRecorder records arbitrary values and summarizes without throwing', () => {
    const random = createFuzzRandom(0x1a7f);
    for (const capacity of [1, 2, 7, 64, 2000]) {
      const recorder = new LatencyRecorder(capacity);
      for (let iteration = 0; iteration < 400; iteration += 1) {
        const stage = pick(random, LATENCY_STAGES);
        const valueMs = pick(random, [0, 0.5, 1, -0, -1, ...HOSTILE_NUMBERS]);
        expect(() => recorder.record(stage, valueMs), 'LatencyRecorder.record threw').not.toThrow();
      }
      expect(() => recorder.stats(), 'LatencyRecorder.stats threw').not.toThrow();
      const stats = recorder.stats();
      for (const stage of LATENCY_STAGES) {
        expect(() => recorder.count(stage), 'LatencyRecorder.count threw').not.toThrow();
        const summary = stats[stage];
        expect(summary.count).toBe(recorder.count(stage));
        expect(summary.count).toBeLessThanOrEqual(capacity);
        for (const percentile of [summary.p50, summary.p95, summary.p99]) {
          expect(percentile === null || Number.isFinite(percentile)).toBe(true);
        }
        expect(typeof summary.estimated).toBe('boolean');
      }
      expect(() => recorder.clear(), 'LatencyRecorder.clear threw').not.toThrow();
      for (const stage of LATENCY_STAGES) {
        expect(recorder.count(stage)).toBe(0);
      }
    }
  });
});
