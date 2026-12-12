import { beforeEach, describe, expect, it } from 'vitest';
import type { NormalizedEvent } from '@aidash/contracts';
import {
  LATENCY_CAPACITY, noteHelloReceived, noteHelloSent, notePaint, readLatencyStats, recordEventBatch, resetLatency,
} from '../src/store/latency';
import { selectLatencyStats } from '../src/store/selectors';

const BASE = Date.parse('2026-11-28T10:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();

function event(sourceMs: number | null, observedMs: number): NormalizedEvent {
  const base = {
    eventId: `event:${observedMs}`,
    schemaVersion: 1 as const,
    type: 'agent.status' as const,
    source: {
      integrationId: 'test', sourceVersion: null, connectionId: 'conn:1', sourceSessionId: null, method: 'synthetic' as const,
    },
    observedTimestamp: iso(observedMs),
    severity: 'info' as const,
    quality: 'exact' as const,
    containsSensitiveContent: false,
    workSessionId: 'ws1',
    agentId: 'agent-1',
    payload: {
      status: 'active' as const,
      statusProvenance: { quality: 'exact' as const, method: 'reported' as const },
    },
    hostSequence: 1,
  };
  return (sourceMs === null ? base : { ...base, sourceTimestamp: iso(sourceMs) }) as NormalizedEvent;
}

beforeEach(() => resetLatency());

describe('dashboard latency stages', () => {
  it('never derives host stages from the adapter observation timestamp', () => {
    // observedTimestamp is the adapter's observation, not the host intake clock, so the
    // tablet must leave source-to-ingest and ingest-to-send to the host diagnostics.
    recordEventBatch([event(BASE, BASE + 5_000)], BASE + 400, BASE + 500);
    const stats = readLatencyStats();
    expect(stats.sourceToIngest.count).toBe(0);
    expect(stats.ingestToSend.count).toBe(0);
  });

  it('estimates send-to-receive from the hello round trip', () => {
    noteHelloSent(1_000);
    // Clock offset = (client send + client receive) / 2 - server send = 0.
    noteHelloReceived(1_050, 1_100);
    recordEventBatch([event(BASE, BASE + 100)], BASE, BASE + 60);
    const stats = readLatencyStats();
    expect(stats.sendToReceive).toMatchObject({ count: 1, p50: 60, p95: 60, p99: 60, estimated: true });
  });

  it('does not guess transport latency without a client hello or host stamp', () => {
    // A host hello without a server timestamp leaves the offset unknown.
    noteHelloSent(1_000);
    noteHelloReceived(undefined, 1_100);
    recordEventBatch([event(BASE, BASE + 100)], BASE, BASE + 60);
    expect(readLatencyStats().sendToReceive.count).toBe(0);

    // Even with an offset, a legacy batch without sentAt cannot be measured.
    resetLatency();
    noteHelloSent(1_000);
    noteHelloReceived(1_050, 1_100);
    recordEventBatch([event(BASE, BASE + 100)], undefined, BASE + 60);
    expect(readLatencyStats().sendToReceive.count).toBe(0);
  });

  it('records receive-to-paint on the tablet clock', () => {
    notePaint(1_000, 1_120);
    expect(readLatencyStats().receiveToPaint).toMatchObject({ count: 1, p50: 120, p99: 120, estimated: false });
  });

  it('keeps only the last 2000 samples per stage', () => {
    for (let value = 0; value <= LATENCY_CAPACITY + 4; value += 1) notePaint(0, value);
    const stats = readLatencyStats().receiveToPaint;
    expect(stats.count).toBe(LATENCY_CAPACITY);
    // Values 0..4 were evicted, so the retained range is 5..2004.
    expect(stats.p50).toBe(1_004);
    expect(stats.p99).toBe(1_984);
  });

  it('does not let replayed batches without a send stamp fill the ring', () => {
    noteHelloSent(1_000);
    noteHelloReceived(1_050, 1_100);
    recordEventBatch([event(BASE, BASE + 150)], BASE + 400, BASE + 500);
    for (let index = 1; index <= 100; index += 1) {
      // Catch-up history is sent without sentAt and must not be measured.
      recordEventBatch([event(BASE - index * 1_000, BASE + 150)], undefined, BASE + 500);
    }
    expect(readLatencyStats().sendToReceive.count).toBe(1);
  });

  it('keeps the clock estimate across a same-connection reset', () => {
    noteHelloSent(1_000);
    noteHelloReceived(1_050, 1_100);
    recordEventBatch([event(BASE, BASE + 100)], BASE, BASE + 60);
    // A gap/session reset clears the ring while the socket stays open; the offset
    // is a property of the live connection and must survive, or transport stops.
    resetLatency(true);
    recordEventBatch([event(BASE, BASE + 100)], BASE, BASE + 60);
    expect(readLatencyStats().sendToReceive).toMatchObject({ count: 1, p50: 60, estimated: true });
  });

  it('returns a cached stats object until a sample changes', () => {
    notePaint(1_000, 1_050);
    const first = readLatencyStats();
    expect(readLatencyStats()).toBe(first);
    expect(selectLatencyStats()).toBe(first);
    notePaint(1_000, 1_060);
    const second = readLatencyStats();
    expect(second).not.toBe(first);
    expect(selectLatencyStats()).toBe(second);
  });

  it('clears the ring when the recorder is reset', () => {
    notePaint(1_000, 1_050);
    expect(readLatencyStats().receiveToPaint.count).toBe(1);
    resetLatency();
    expect(readLatencyStats().receiveToPaint.count).toBe(0);
  });

  it('exposes the stats through the store selector', () => {
    notePaint(1_000, 1_050);
    expect(selectLatencyStats()).toBe(readLatencyStats());
  });
});
