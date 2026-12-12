import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fastify from 'fastify';
import WebSocket from 'ws';
import type {
  AgentInstance, ConversationMessage, DashboardSnapshot, ServerMessage,
} from '@aidash/contracts';
import { AuthService, requireAuth } from '../../src/auth/AuthService.js';
import { buildApp } from '../../src/app.js';
import { registerConversationRoutes } from '../../src/app/routes/conversation.js';
import { registerConversationRoutes as registerRuntimeConversationRoutes } from '../../src/app/routes/conversations.js';
import { ContentStore } from '../../src/privacy/ContentStore.js';
import { WorkSessionManager } from '../../src/privacy/WorkSessionManager.js';

/**
 * Behavioral half of the V2 docs checks: the release docs claim that captured
 * conversation content is loopback-only and that the stream carries no message
 * text. These tests assert that against the real routes and real stream frames.
 * The prose checks live in v2-docs.test.ts.
 */

const AGENT_ID = 'agent-1';
const RUNTIME_ID = 'runtime-1';
const LAN_ADDRESS = '192.168.1.10';
const TABLET_ADDRESS = '192.168.1.20';
const PROMPT = 'captured prompt that must not leave the host';

function message(id: string, text: string, kind: 'prompt' | 'response' = 'prompt'): ConversationMessage {
  return { id, kind, observedAt: '2026-11-28T10:00:00.000Z', text, state: 'complete' };
}

function snapshotFor(workSessionId: string): DashboardSnapshot {
  const agent = {
    id: AGENT_ID,
    workSessionId,
    connectionId: 'conn:1',
    name: 'Worker',
    runtimeSessionIds: [RUNTIME_ID],
    parentAgentId: null,
    status: 'active',
    statusProvenance: { quality: 'exact', method: 'reported' },
    lastObservedAt: null,
  } satisfies AgentInstance;
  return { agents: [agent] } as unknown as DashboardSnapshot;
}

describe('captured conversation content is served only over loopback', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'aidash-docs-boundary-'));
  const auth = new AuthService([], { dataDir, lanAddress: () => LAN_ADDRESS });
  const sessions = new WorkSessionManager();
  const content = new ContentStore(1_000_000, 200, 4096, (id) => sessions.accepts(id));
  const session = sessions.start({ captureContent: true });
  const app = fastify({ logger: false });
  let deviceToken = '';

  beforeAll(async () => {
    app.addHook('onRequest', requireAuth(auth));
    registerRuntimeConversationRoutes(app, content, sessions);
    registerConversationRoutes(app, {
      content,
      sessions,
      snapshot: () => snapshotFor(sessions.current()?.id ?? session.id),
    });
    content.append(session.id, RUNTIME_ID, message('m1', PROMPT));
    const invitation = await auth.begin();
    const completion = await auth.complete(
      {
        code: new URL(invitation.pairingUrl).hash.slice(1),
        confirmationCode: invitation.code,
        deviceName: 'Tablet',
      },
      TABLET_ADDRESS,
    );
    deviceToken = completion.deviceToken;
  });

  afterAll(async () => {
    await app.close();
    await auth.flush();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('serves content on loopback and drops it for a paired LAN device', async () => {
    for (const url of [`/api/v1/agents/${AGENT_ID}/conversation`, `/api/v1/conversations/${RUNTIME_ID}`]) {
      const loopback = await app.inject(url);
      expect(loopback.statusCode).toBe(200);
      expect(loopback.body).toContain(PROMPT);

      const lan = await app.inject({
        url,
        remoteAddress: TABLET_ADDRESS,
        headers: { host: `${LAN_ADDRESS}:4317`, authorization: `Bearer ${deviceToken}` },
      });
      expect(lan.statusCode).toBe(200);
      expect(lan.json()).toMatchObject({ reason: expect.stringMatching(/loopback/) });
      expect(lan.body).not.toContain(PROMPT);
    }
  });
});

/** Reviewed stream frame kinds. A new frame type fails the exhaustive switch below. */
function reviewStreamType(type: ServerMessage['type']): void {
  switch (type) {
    case 'hello':
    case 'snapshot':
    case 'event.batch':
    case 'metric.batch':
    case 'alert':
    case 'adapter.health':
    case 'session.closed':
    case 'reset':
    case 'heartbeat':
    case 'gap':
    case 'error':
      return;
    default: {
      const unreviewed: never = type;
      throw new Error(`Unreviewed stream frame type: ${String(unreviewed)}`);
    }
  }
}

describe('the live stream sends only reviewed frame kinds', () => {
  let dataDir = '';
  let app: Awaited<ReturnType<typeof buildApp>>;
  let base = '';

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'aidash-docs-stream-'));
    app = await buildApp({ allowedOrigins: ['http://127.0.0.1:5173'], mode: 'demo', dataDir });
    base = await app.listen({ host: '127.0.0.1', port: 0 });
  });

  afterAll(async () => {
    await app?.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('opens a real socket and receives only known ServerMessage kinds', async () => {
    const socket = new WebSocket(
      `${base.replace('http:', 'ws:')}/api/v1/stream`, ['aidash.v1'], { origin: base },
    );
    const frames: ServerMessage[] = [];
    try {
      await once(socket, 'open');
      socket.on('message', (data) => frames.push(JSON.parse(data.toString()) as ServerMessage));
      socket.send(JSON.stringify({ type: 'hello', workSessionId: null, lastHostSequence: null }));
      await new Promise((resolve) => setTimeout(resolve, 600));
    } finally {
      const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
      socket.once('error', () => {});
      socket.terminate();
      await closed;
    }

    expect(frames.length).toBeGreaterThan(0);
    const types = frames.map((frame) => frame.type);
    expect(types).toContain('hello');
    expect(types).toContain('snapshot');
    for (const type of types) reviewStreamType(type);
  });
});
