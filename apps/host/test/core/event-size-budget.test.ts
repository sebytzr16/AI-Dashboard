import { describe, expect, it } from 'vitest';
import type { AdapterEvent, NormalizedEvent } from '@aidash/contracts';
import { EventBus } from '../../src/events/EventBus.js';
import { adapterEvent, resetIds } from './helpers.js';

describe('EventBus per-event size budget', () => {
  it('accepts a task milestone replacement up to 36 KiB on top of the 4 KiB envelope', () => {
    resetIds();
    const delivered: NormalizedEvent[] = [];
    const bus = new EventBus(() => true, (event) => delivered.push(event));
    const milestones = Array.from({ length: 50 }, () => ({ label: 'm'.repeat(200) }));
    const event = adapterEvent('task.started', { title: 'Big plan', milestones }, { taskId: 't1' });
    expect(Buffer.byteLength(JSON.stringify(event))).toBeGreaterThan(4096);

    expect(bus.enqueue(event)).toBe('queued');
    bus.flush();

    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.payload).toMatchObject({ milestones });
  });

  it('rejects an oversized milestone event whole instead of truncating it', () => {
    resetIds();
    const delivered: NormalizedEvent[] = [];
    const bus = new EventBus(() => true, (event) => delivered.push(event));
    const milestones = Array.from({ length: 51 }, () => ({ label: 'm'.repeat(200) }));
    const event = adapterEvent('task.updated', { milestones }, { taskId: 't1' });
    expect(Buffer.byteLength(JSON.stringify(event))).toBeGreaterThan(4096);

    expect(bus.enqueue(event)).toBe('too_large');
    expect(bus.statsSnapshot().tooLarge).toBe(1);
    bus.flush();
    expect(delivered).toHaveLength(0);
  });

  it('truncates an oversized ordinary event to the 4 KiB budget and marks it', () => {
    resetIds();
    const delivered: NormalizedEvent[] = [];
    const bus = new EventBus(() => true, (event) => delivered.push(event));
    const event = adapterEvent('task.updated', { reason: 'x'.repeat(20_000) }, { taskId: 't1' });
    expect(Buffer.byteLength(JSON.stringify(event))).toBeGreaterThan(4096);

    expect(bus.enqueue(event)).toBe('queued');
    bus.flush();

    const fitted = delivered[0] as AdapterEvent<'task.updated'>;
    expect(Buffer.byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(4096);
    expect(fitted.payload.reason).toHaveLength(512);
    expect(fitted.provenance?.note).toBe('payload truncated to host size cap');
  });
});
