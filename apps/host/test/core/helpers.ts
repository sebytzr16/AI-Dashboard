import { SCHEMA_VERSION } from '@aidash/contracts';
import type {
  AdapterEvent, EventPayloads, EventSource, EventType, NormalizedEvent, Quality, Severity, UsagePayload,
} from '@aidash/contracts';

export const WS = 'ws:test';

let eventSeq = 0;
let hostSeq = 0;

export function resetIds(): void {
  eventSeq = 0;
  hostSeq = 0;
}

export const TEST_SOURCE: EventSource = {
  integrationId: 'test', sourceVersion: '1', connectionId: 'conn:1', sourceSessionId: 'session:1', method: 'synthetic',
};

export function statusProvenance() {
  return { quality: 'exact' as const, method: 'reported' as const, note: 'reported by source' };
}

export interface EventOptions {
  agentId?: string;
  parentAgentId?: string;
  taskId?: string;
  worktreeId?: string;
  projectId?: string;
  projectName?: string;
  runtimeSessionId?: string;
  connectionId?: string;
  integrationId?: string;
  eventId?: string;
  workSessionId?: string;
  sourceTimestamp?: string;
  correlationId?: string;
  quality?: Quality;
  severity?: Severity;
  containsSensitiveContent?: boolean;
}

function envelope<K extends EventType>(type: K, payload: EventPayloads[K], options: EventOptions): AdapterEvent {
  const event: Record<string, unknown> = {
    type,
    payload,
    eventId: options.eventId ?? `evt:${++eventSeq}`,
    schemaVersion: SCHEMA_VERSION,
    source: {
      ...TEST_SOURCE,
      ...(options.connectionId ? { connectionId: options.connectionId } : {}),
      ...(options.integrationId ? { integrationId: options.integrationId } : {}),
    },
    workSessionId: options.workSessionId ?? WS,
    severity: options.severity ?? 'info',
    quality: options.quality ?? 'exact',
    containsSensitiveContent: options.containsSensitiveContent ?? false,
  };
  if (options.agentId) event.agentId = options.agentId;
  if (options.parentAgentId) event.parentAgentId = options.parentAgentId;
  if (options.taskId) event.taskId = options.taskId;
  if (options.worktreeId) event.worktreeId = options.worktreeId;
  if (options.projectId) event.projectId = options.projectId;
  if (options.projectName) event.projectName = options.projectName;
  if (options.runtimeSessionId) event.runtimeSessionId = options.runtimeSessionId;
  if (options.sourceTimestamp) event.sourceTimestamp = options.sourceTimestamp;
  if (options.correlationId) event.correlationId = options.correlationId;
  return event as unknown as AdapterEvent;
}

export function adapterEvent<K extends EventType>(
  type: K, payload: EventPayloads[K], options: EventOptions = {},
): AdapterEvent {
  return envelope(type, payload, options);
}

export function normalizedEvent<K extends EventType>(
  type: K,
  payload: EventPayloads[K],
  options: EventOptions & { hostSequence?: number; observedTimestamp?: string } = {},
): NormalizedEvent {
  const base = envelope(type, payload, options);
  return {
    ...base,
    observedTimestamp: options.observedTimestamp ?? new Date().toISOString(),
    hostSequence: options.hostSequence ?? ++hostSeq,
  } as unknown as NormalizedEvent;
}

export function usagePayload(
  usageMode: UsagePayload['usageMode'],
  values: Partial<Omit<UsagePayload, 'usageMode'>> = {},
): UsagePayload {
  return {
    usageMode,
    inputTokens: values.inputTokens ?? 0,
    outputTokens: values.outputTokens ?? 0,
    cacheReadTokens: values.cacheReadTokens ?? null,
    cacheWriteTokens: values.cacheWriteTokens ?? null,
    reasoningTokens: values.reasoningTokens ?? null,
    ...(values.usageKey ? { usageKey: values.usageKey } : {}),
    ...(values.counterEpoch ? { counterEpoch: values.counterEpoch } : {}),
    ...(values.attribution ? { attribution: values.attribution } : {}),
    ...(values.model ? { model: values.model } : {}),
    ...(values.provider ? { provider: values.provider } : {}),
    ...(values.billing ? { billing: values.billing } : {}),
  };
}
