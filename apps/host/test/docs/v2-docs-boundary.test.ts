import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
import { startScenario } from '../mock/helpers.js';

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

/**
 * Message text the demo source records only while captureContent is on
 * (MockSource.rememberMessage). The stream fixture below boots capture-enabled, so the demo
 * source is recording prompt/response text that starts with these prefixes; a frame that
 * carried message text would serialize one of them.
 */
const CAPTURED_MESSAGE_MARKERS = ['Demo prompt:', 'Demo response:'] as const;

describe('the live stream sends only reviewed frame kinds', () => {
  let dataDir = '';
  let app: Awaited<ReturnType<typeof buildApp>>;
  let base = '';

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'aidash-docs-stream-'));
    // Capture has to be on for the demo source to hold message text at all: MockSource only
    // records prompt/response text while captureContent is enabled, and the host starts its
    // real WorkSession from the persisted settings at boot (there is no ContentStore handle
    // on the object buildApp returns, so this is the public way in).
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ captureContent: true }));
    app = await buildApp({ allowedOrigins: ['http://127.0.0.1:5173'], mode: 'demo', dataDir });
    base = await app.listen({ host: '127.0.0.1', port: 0 });
  });

  afterAll(async () => {
    await app?.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('opens a real socket and receives only known ServerMessage kinds', async () => {
    // Non-vacuous baseline: the fixture's host really is capture-enabled (the only mode in
    // which the demo source records message text) and the demo really produced agents, so
    // "no message text on the wire" is not asserted against an idle host.
    const current = await app.inject('/api/v1/work-sessions/current');
    expect(current.statusCode).toBe(200);
    expect(current.json()).toMatchObject({ workSession: { captureContent: true } });

    const httpSnapshot = await app.inject('/api/v1/snapshot');
    expect(httpSnapshot.statusCode).toBe(200);
    const httpAgents = (httpSnapshot.json() as DashboardSnapshot).agents;
    expect(httpAgents.length).toBeGreaterThan(0);
    const demoAgentId = httpAgents[0]?.id ?? '';
    expect(demoAgentId).not.toBe('');

    // The loopback-only content route answers with the capture gate open for this session:
    // captured conversation text is served there, and must never ride a stream frame.
    const loopbackConversation = await app.inject(`/api/v1/agents/${demoAgentId}/conversation`);
    expect(loopbackConversation.statusCode).toBe(200);
    expect(loopbackConversation.json()).toMatchObject({ captureEnabled: true });

    // The demo never populates the host ContentStore, so prove a captured message and its
    // prompt event really exist by driving the same demo source directly with capture on.
    // This makes the no-text scan below non-vacuous even though the bus drops the sensitive
    // prompt/response events before they can reach the stream.
    const source = await startScenario('founder', { captureContent: true });
    try {
      source.clock.advance(20_000);
      const promptEvent = source.events.find((event) => event.type === 'prompt.created');
      expect(promptEvent, 'the demo source emitted a prompt event').toBeDefined();
      expect(promptEvent?.containsSensitiveContent).toBe(true);
      const runtimeId = source.events.find((event) => event.type === 'agent.started')?.runtimeSessionId;
      expect(runtimeId).toBeTruthy();
      const page = await source.source.getMessageHistory(runtimeId!, null, 10);
      const captured = page.messages.find((entry) =>
        CAPTURED_MESSAGE_MARKERS.some((marker) => (entry.text ?? '').startsWith(marker)));
      expect(captured, 'the demo source recorded a captured message').toBeDefined();
    } finally {
      await source.stop();
    }

    const socket = new WebSocket(
      `${base.replace('http:', 'ws:')}/api/v1/stream`, ['aidash.v1'], { origin: base },
    );
    const frames: ServerMessage[] = [];
    const hasEventBatch = (): boolean => frames.some((frame) =>
      frame.type === 'event.batch' && frame.events.length > 0);
    try {
      await once(socket, 'open');
      socket.on('message', (data) => frames.push(JSON.parse(data.toString()) as ServerMessage));
      socket.send(JSON.stringify({ type: 'hello', workSessionId: null, lastHostSequence: null }));
      // Wait until a real event batch is on the wire, so the no-leak frame scan below
      // covers live demo events rather than passing on an idle stream.
      const streamDeadline = Date.now() + 4_000;
      while (!hasEventBatch() && Date.now() < streamDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } finally {
      const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
      socket.once('error', () => {});
      socket.terminate();
      await closed;
    }

    expect(frames.length).toBeGreaterThan(0);
    expect(hasEventBatch(), 'the stream delivered live demo events').toBe(true);
    const types = frames.map((frame) => frame.type);
    expect(types).toContain('hello');
    expect(types).toContain('snapshot');
    for (const type of types) reviewStreamType(type);

    // The snapshot frame is the prime leak surface, so it must describe the demo's agents
    // rather than arrive as an empty shell.
    const snapshotFrame = frames.find(
      (frame): frame is Extract<ServerMessage, { type: 'snapshot' }> => frame.type === 'snapshot',
    );
    expect(snapshotFrame).toBeDefined();
    expect(snapshotFrame?.snapshot.agents.length).toBeGreaterThan(0);

    // F0162: the docs claim the stream carries no message text. Capture is on and a captured
    // message + prompt event are proven above, so no frame — snapshot, event.batch,
    // metric.batch or anything else — may serialize any captured marker. While capture is on
    // the bus rejects the sensitive prompt/response events outright, so none may appear.
    const contentEvents = frames
      .flatMap((frame) => frame.type === 'event.batch' ? frame.events : [])
      .filter((event) => event.type.startsWith('prompt.') || event.type.startsWith('response.'));
    expect(contentEvents, 'sensitive prompt/response events are rejected by the bus').toEqual([]);
    for (const frame of frames) {
      const serialized = JSON.stringify(frame);
      for (const captured of CAPTURED_MESSAGE_MARKERS) {
        expect(serialized, `${frame.type} frame carried captured message text`).not.toContain(captured);
      }
    }
  }, 20_000);
});
