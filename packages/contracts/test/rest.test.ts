import { describe, expect, it } from 'vitest';
import { METRIC_SCOPE_KINDS, SCHEMA_VERSION, THEME_VALUES } from '../src/index.js';
import {
  AGENT_ID, AS_OF, HOST_SEQUENCE, WORK_SESSION_ID, adapterHealth, agentStatusEvent, connection,
  dashboardSnapshot, integration, metricRollup, metricSample, panel, project, workSession,
} from './support/contract-samples.js';
import { expectRestResponse } from './support/contract-validate.js';
import type { RestResponseByKind, RestResponseKind } from './support/contract-validate.js';

/** Compile-time exhaustive map: a new response kind fails until it is added here. */
const responses: RestResponseByKind = {
  health: {
    status: 'ok', version: '1.0.0', schemaVersion: SCHEMA_VERSION,
    startedAt: AS_OF, uptimeSeconds: 3600,
  },
  capabilities: {
    mode: 'demo', lan: false, secureChat: false, resourceSampling: false, aggregateHistory: false,
  },
  integrations: {
    integrations: [integration],
    connections: [connection],
    detected: [{ integrationId: 'claude', found: true, lastSeen: AS_OF }],
    health: { claude: adapterHealth },
    discovery: 'ok',
  },
  'connect-integration': { connection },
  projects: { projects: [project] },
  'current-work-session': { workSession },
  'start-work-session': { workSession },
  'end-work-session': {
    workSessionId: WORK_SESSION_ID, closedAt: AS_OF, retainedAnonymousAggregates: false,
  },
  snapshot: dashboardSnapshot,
  events: {
    kind: 'events',
    workSessionId: WORK_SESSION_ID,
    throughHostSequence: HOST_SEQUENCE,
    events: [agentStatusEvent],
    hasMore: false,
  },
  metrics: { rollups: [metricRollup], samples: [metricSample] },
  conversation: {
    messages: [
      {
        id: 'message:fixture', kind: 'prompt', observedAt: AS_OF, text: null, state: 'redacted',
        model: 'claude-sonnet-4-5',
      },
    ],
    nextCursor: null,
    availability: 'available',
    reason: 'capture enabled',
  },
  settings: {
    lanEnabled: false,
    lanInterface: null,
    lanLastAddress: null,
    port: 4317,
    allowLoopbackWithoutToken: true,
    privacyMode: false,
    hideProjectNames: false,
    maskCode: false,
    captureContent: false,
    retainAnonymousAggregates: false,
    aggregateRetentionDays: 14,
    autoDeleteHours: null,
    maxContentMB: 256,
    theme: 'dark',
    reducedMotion: 'system',
    notifications: {
      agentErrors: true,
      stalled: true,
      taskCompleted: false,
      contextWarnings: true,
      budgetAlerts: true,
      sound: false,
    },
    thresholds: { stallMinutes: 10, contextWarnPct: 80 },
    panels: [panel],
    overviewPanelCount: 4,
    resourceSampling: false,
    alertSound: false,
    suppressedAlertRules: [],
    agentRoles: { claude: 'orchestrator' },
    lanInterfaces: [{ name: 'Wi-Fi', address: '192.168.1.10', family: 'IPv4', virtual: false }],
    lanResolvable: true,
    automaticLanAddress: '192.168.1.10',
    restartRequired: false,
    listeners: [
      {
        kind: 'loopback', address: '127.0.0.1', port: 4317, protocol: 'http', state: 'listening',
        error: null, savedInterface: null, appliedInterface: null, appliedAddress: '127.0.0.1',
        lastAddressChange: null,
      },
      {
        kind: 'lan', address: '192.168.1.10', port: 4317, protocol: 'http', state: 'off', error: null,
        savedInterface: null, appliedInterface: null, appliedAddress: null, lastAddressChange: null,
      },
    ],
    networkProfiles: [{ interfaceAlias: 'Wi-Fi', category: 'Private' }],
  },
  'pair-begin': {
    code: '123456',
    pairingUrl: 'http://192.168.1.10:4317/pair#synthetic-invite',
    expiresAt: AS_OF,
  },
  'pair-complete': { deviceId: 'device:fixture', deviceToken: 'synthetic-device-token' },
  'pair-revoke': { deviceId: 'device:fixture', revoked: true },
  'pair-devices': {
    devices: [{ deviceId: 'device:fixture', name: 'Galaxy Tab S5e', createdAt: AS_OF, lastSeen: AS_OF }],
  },
  'rotate-device': { deviceId: 'device:fixture', deviceToken: 'synthetic-rotated-token' },
  'api-error': { code: 'invalid_message', message: 'Invalid stream message' },
};

function roundTrip<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

describe('REST response JSON round-trips', () => {
  it('covers every exported response DTO', () => {
    expect(Object.keys(responses).sort()).toEqual([
      'api-error', 'capabilities', 'connect-integration', 'conversation', 'current-work-session',
      'end-work-session', 'events', 'health', 'integrations', 'metrics', 'pair-begin',
      'pair-complete', 'pair-devices', 'pair-revoke', 'projects', 'rotate-device', 'settings',
      'snapshot', 'start-work-session',
    ]);
  });

  it('round-trips every response through JSON and validates its shape', () => {
    for (const [kind, body] of Object.entries(responses)) {
      const parsed = roundTrip(body);
      expect(parsed, kind).toEqual(body);
      expectRestResponse(kind as RestResponseKind, parsed);
    }
  });

  it('keeps a null current work session valid', () => {
    const body = { workSession: null };
    expectRestResponse('current-work-session', roundTrip(body));
  });

  it('keeps the events gap variant valid after JSON', () => {
    const gap = {
      kind: 'gap',
      workSessionId: WORK_SESSION_ID,
      throughHostSequence: HOST_SEQUENCE,
      requestedHostSequence: 10,
      oldestHostSequence: 20,
      reason: 'retention',
    } as const;
    const parsed = roundTrip(gap);
    expect(parsed).toEqual(gap);
    expectRestResponse('events', parsed);
  });

  it('keeps every settings enum value valid after JSON', () => {
    const settings = responses.settings;
    for (const reducedMotion of ['system', 'reduce', 'no-preference'] as const) {
      const body = { ...settings, reducedMotion };
      expectRestResponse('settings', roundTrip(body));
    }
    for (const role of ['orchestrator', 'worker', 'reviewer', 'none'] as const) {
      const body = { ...settings, agentRoles: { custom: role } };
      expectRestResponse('settings', roundTrip(body));
    }
  });

  it('accepts every exported theme value', () => {
    for (const theme of THEME_VALUES) {
      expectRestResponse('settings', roundTrip({ ...responses.settings, theme }));
    }
  });

  it('accepts every metric scope kind and rejects kinds outside the metric union', () => {
    for (const kind of METRIC_SCOPE_KINDS) {
      const scope = { kind, id: kind === 'workSession' ? WORK_SESSION_ID : AGENT_ID };
      const body = { rollups: [], samples: [{ ...metricSample, scope }] };
      expectRestResponse('metrics', roundTrip(body));
    }
    expect(() => expectRestResponse('metrics', {
      rollups: [], samples: [{ ...metricSample, scope: { kind: 'panel', id: AGENT_ID } }],
    })).toThrow();
  });
});
