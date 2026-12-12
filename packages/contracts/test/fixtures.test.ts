import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  expectClientMessage, expectProjectedStatePatch, expectServerMessage, expectSnapshot,
} from './support/contract-validate.js';

/**
 * Frozen v1 wire shapes. These fixtures are the backward-compatibility baseline:
 * a later protocol change must keep parsing them, so never regenerate them in place.
 */
function readFixture(name: string): unknown {
  const text = readFileSync(new URL(`./fixtures/protocol/${name}`, import.meta.url), 'utf8');
  return JSON.parse(text) as unknown;
}

describe('frozen protocol fixtures', () => {
  it('still parses the v1 server hello', () => {
    const message = expectServerMessage(readFixture('hello.json'));
    expect(message).toMatchObject({
      type: 'hello', schemaVersion: 1, heartbeatMs: 25000,
      workSessionId: 'ws:fixture', throughHostSequence: 42,
    });
  });

  it('still parses the v1 client hello and ack', () => {
    expectClientMessage(readFixture('client-hello.json'));
    expectClientMessage(readFixture('client-ack.json'));
  });

  it('still parses the v1 snapshot message and its snapshot body', () => {
    const message = readFixture('snapshot.json');
    expectServerMessage(message);
    const snapshotMessage = message as { type: string; snapshot: unknown };
    expect(snapshotMessage.type).toBe('snapshot');
    const snapshot = expectSnapshot(snapshotMessage.snapshot);
    expect(snapshot).toMatchObject({ schemaVersion: 1, revision: 7, throughHostSequence: 42 });
    expect(snapshot.workSession?.id).toBe('ws:fixture');
  });

  it('still parses the v1 event batch carrying a projected state patch', () => {
    const message = readFixture('state-patch.json');
    expectServerMessage(message);
    const batch = message as { type: string; state?: unknown };
    expect(batch.type).toBe('event.batch');
    expect(batch.state).toBeDefined();
    const state = expectProjectedStatePatch(batch.state);
    expect(state).toMatchObject({ baseRevision: 6, revision: 7 });
    expect(state.agents?.upsert).toHaveLength(1);
  });
});
