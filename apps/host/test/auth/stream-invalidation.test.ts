import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DashboardSnapshot } from '@aidash/contracts';
import type { WebSocket } from 'ws';
import { AuthService } from '../../src/auth/AuthService.js';
import { EventStore } from '../../src/events/EventStore.js';
import { RealtimeHub } from '../../src/realtime/RealtimeHub.js';

const FAKE_LAN = '192.168.1.10';

class TestSocket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  readonly close = vi.fn();
  readonly terminate = vi.fn();
  readonly send = vi.fn<(data: string) => void>();
}

function snapshot(): DashboardSnapshot {
  return {
    schemaVersion: 1,
    mode: 'live',
    asOf: new Date().toISOString(),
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
}

const cleanup: Array<() => void> = [];

afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()?.();
});

describe('live stream credential revalidation', () => {
  it('stops sending to a device whose credential is no longer current, without closeDevice', () => {
    let current = true;
    const hub = new RealtimeHub(
      new EventStore(),
      snapshot,
      () => false,
      undefined,
      undefined,
      null,
      null,
      null,
      null,
      undefined,
      (auth) => auth.role !== 'device' || current,
    );
    cleanup.push(() => hub.close());

    const socket = new TestSocket();
    hub.attach(socket as unknown as WebSocket, {
      role: 'device', transport: 'lan-http', deviceId: 'tablet', tokenDigest: 'a'.repeat(64),
    });
    socket.emit('message', JSON.stringify({ type: 'hello', workSessionId: null, lastHostSequence: null }), false);
    const sentBefore = socket.send.mock.calls.length;

    // Rotation committed but closing the old socket failed: no closeDevice call.
    current = false;
    hub.resnapshotAll();

    expect(socket.send.mock.calls.length).toBe(sentBefore);
    expect(socket.terminate).toHaveBeenCalled();
  });

  it('rejects the old admission context after the device rotates', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aidash-stream-invalidate-'));
    cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const auth = new AuthService([], { dataDir, lanAddress: () => FAKE_LAN });
    const invitation = await auth.begin();
    const completed = await auth.complete({
      code: new URL(invitation.pairingUrl).hash.replace(/^#/, ''),
      confirmationCode: invitation.code,
      deviceName: 'Tab',
    }, FAKE_LAN);
    const admitted = auth.verifyToken(completed.deviceToken);
    expect(admitted).not.toBeNull();
    expect(auth.isContextCurrent(admitted!)).toBe(true);

    const rotated = await auth.rotate(completed.deviceId);
    expect(auth.isContextCurrent(admitted!)).toBe(false);
    const fresh = auth.verifyToken(rotated.deviceToken);
    expect(fresh).not.toBeNull();
    expect(auth.isContextCurrent(fresh!)).toBe(true);
    await auth.flush();
  });
});
