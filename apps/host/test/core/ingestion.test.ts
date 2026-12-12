import type { AdapterEvent, NormalizedEvent } from '@aidash/contracts';
import { describe, expect, it } from 'vitest';
import { EventBus } from '../../src/events/EventBus.js';
import { adapterEvent, statusProvenance } from './helpers.js';

const status = { status: 'active' as const, statusProvenance: statusProvenance() };
const critical = (connectionId = 'conn:1') => adapterEvent('agent.status', status, { connectionId });
const sample = (usedTokens: number) => adapterEvent('metric.context', { usedTokens, maxTokens: null });

function inbox(capacity?: number) {
  const delivered: NormalizedEvent[] = [];
  const bus = new EventBus(() => true, (event) => delivered.push(event), capacity);
  return { bus, delivered };
}

describe('event ingestion integrity', () => {
  it('delivers a synchronous burst of 200 critical events exactly once and in order', async () => {
    const { bus, delivered } = inbox();
    const events = Array.from({ length: 200 }, () => critical());
    const outcomes = bus.enqueueBatch(events);
    expect(outcomes).toHaveLength(200);
    expect(outcomes).toContain('accepted');
    expect(outcomes).toContain('overloaded');
    await Promise.resolve();
    await Promise.resolve();
    expect(delivered.map((event) => event.eventId)).toEqual(events.map((event) => event.eventId));
    expect(delivered.map((event) => event.hostSequence)).toEqual(events.map((_, index) => index + 1));
    expect(bus.statsSnapshot()).toMatchObject({ accepted: 200, retried: 72, gap: 0 });
  });

  it('handles 1,000 events per simulated second for three seconds with reserved capacity', () => {
    const { bus, delivered } = inbox(100);
    const usageEvents: AdapterEvent[] = [];
    const statusEvents: AdapterEvent[] = [];
    for (let second = 0; second < 3; second++) {
      // Ten synchronous, 100-event polls per second. Each poll exceeds the shared capacity.
      for (let poll = 0; poll < 10; poll++) {
        const usage = Array.from({ length: 80 }, (_, index) => adapterEvent('metric.usage', {
          usageMode: 'delta', inputTokens: null, outputTokens: index + 1, cacheReadTokens: null,
          cacheWriteTokens: null, reasoningTokens: null,
        }));
        const statuses = Array.from({ length: 10 }, () => critical('conn:2'));
        const samples = Array.from({ length: 10 }, (_, index) => sample(index));
        usageEvents.push(...usage);
        statusEvents.push(...statuses);
        const outcomes = bus.enqueueBatch([...samples, ...usage, ...statuses]);
        expect(outcomes.slice(10, 90)).toContain('overloaded');
        expect(outcomes.slice(90)).toEqual(Array(10).fill('accepted'));
        bus.flush();
        bus.flush();
      }
    }
    expect(delivered.filter((event) => event.type === 'metric.usage').map((event) => event.eventId))
      .toEqual(usageEvents.map((event) => event.eventId));
    expect(delivered.filter((event) => event.type === 'agent.status').map((event) => event.eventId))
      .toEqual(statusEvents.map((event) => event.eventId));
    expect(delivered.filter((event) => event.type === 'metric.context').map((event) => event.payload.usedTokens))
      .toEqual(Array(30).fill(9));
    expect(bus.statsSnapshot()).toMatchObject({ coalesced: 270, gap: 0 });
  });

  it('keeps a retried duplicate out of the queue and emits one ordered source gap after overflow', () => {
    const { bus, delivered } = inbox(8);
    const events = Array.from({ length: 400 }, () => critical());
    expect(bus.enqueueBatch(events.slice(0, 9)).at(-1)).toBe('overloaded');
    expect(bus.enqueueBatch([events[8]!])).toEqual(['duplicate']);
    bus.enqueueBatch(events.slice(9));
    for (let index = 0; index < 60; index++) bus.flush();
    const gap = delivered.at(-1);
    expect(gap).toMatchObject({ type: 'ingestion.gap', source: { connectionId: 'conn:1' } });
    expect(delivered.filter((event) => event.type === 'ingestion.gap')).toHaveLength(1);
    expect(delivered.slice(0, -1).map((event) => event.eventId))
      .toEqual(events.slice(0, delivered.length - 1).map((event) => event.eventId));
    expect(delivered.length).toBeLessThan(events.length);
    expect(bus.statsSnapshot()).toMatchObject({ duplicate: 1, gap: 1 });
    expect(bus.enqueueBatch([events[8]!, critical()])).toEqual(['duplicate', 'accepted']);
  });

  it('puts a replacement sample after intervening observations from its source', () => {
    const { bus, delivered } = inbox();
    const lifecycle = critical();
    const latest = sample(2);
    bus.enqueueBatch([sample(1), lifecycle, latest]);
    bus.flush();
    expect(delivered.map((event) => event.eventId)).toEqual([lifecycle.eventId, latest.eventId]);
  });

  it('coalesces a sample in the retry buffer instead of dropping the newest buffered value', () => {
    const { bus, delivered } = inbox(1);
    bus.enqueueBatch([critical()]);
    bus.enqueueBatch([critical()]);
    bus.enqueueBatch([sample(1)]);
    bus.enqueueBatch([sample(2)]);
    for (let index = 0; index < 4; index++) bus.flush();
    expect(delivered.filter((event) => event.type === 'metric.context').map((event) => event.payload.usedTokens))
      .toEqual([2]);
    expect(bus.statsSnapshot()).toMatchObject({ coalesced: 1, retried: 2, gap: 0 });
  });

  it('buffers a startup backfill burst instead of rejecting it as an overload', () => {
    const { bus, delivered } = inbox(128);
    const events = Array.from({ length: 384 }, () => critical());
    expect(bus.enqueueBatch(events, { backfill: true })).toEqual(Array(384).fill('accepted'));
    for (let index = 0; index < 4; index++) bus.flush();
    expect(bus.overloadCount()).toBe(0);
    expect(delivered.map((event) => event.eventId)).toEqual(events.map((event) => event.eventId));
  });

  it('still reports a live flood beyond the queue limit as overloaded', () => {
    const { bus, delivered } = inbox(8);
    const events = Array.from({ length: 24 }, () => critical());
    expect(bus.enqueueBatch(events)).toContain('overloaded');
    for (let index = 0; index < 5; index++) bus.flush();
    expect(bus.overloadCount()).toBeGreaterThan(0);
    expect(delivered.map((event) => event.eventId)).toEqual(events.map((event) => event.eventId));
  });

  it('does not let a critical event overtake a retained usage delta from its source', () => {
    const { bus, delivered } = inbox(2);
    const usage = () => adapterEvent('metric.usage', {
      usageMode: 'delta', inputTokens: null, outputTokens: 1, cacheReadTokens: null,
      cacheWriteTokens: null, reasoningTokens: null,
    });
    const events = [usage(), usage(), critical()];
    expect(bus.enqueueBatch(events)).toEqual(['accepted', 'overloaded', 'overloaded']);
    expect(bus.enqueueBatch([events[1]!])).toEqual(['duplicate']);
    bus.flush();
    bus.flush();
    expect(delivered.map((event) => event.eventId)).toEqual(events.map((event) => event.eventId));
  });
});
