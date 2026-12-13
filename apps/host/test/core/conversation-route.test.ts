import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import fastify from 'fastify';
import type { AgentInstance, ConversationMessage, DashboardSnapshot } from '@aidash/contracts';
import { ContentStore } from '../../src/privacy/ContentStore.js';
import { WorkSessionManager } from '../../src/privacy/WorkSessionManager.js';
import { registerConversationRoutes } from '../../src/app/routes/conversation.js';
import { registerConversationRoutes as registerRuntimeConversationRoutes } from '../../src/app/routes/conversations.js';
import { AuthService, requireAuth } from '../../src/auth/AuthService.js';

const AGENT_ID = 'agent-1';
const RUNTIME_ID = 'runtime-1';

function message(id: string, text: string, observedAt: string, kind: 'prompt' | 'response' = 'response'): ConversationMessage {
  return { id, kind, observedAt, text, state: 'complete' };
}

function snapshotFor(workSessionId: string, runtimeSessionIds: readonly string[] = [RUNTIME_ID]): DashboardSnapshot {
  const agent = {
    id: AGENT_ID,
    workSessionId,
    connectionId: 'conn:1',
    name: 'Worker',
    runtimeSessionIds,
    parentAgentId: null,
    status: 'active',
    statusProvenance: { quality: 'exact', method: 'reported' },
    lastObservedAt: null,
  } satisfies AgentInstance;
  return { agents: [agent] } as unknown as DashboardSnapshot;
}

function harness(options: {
  captureContent: boolean;
  maxMessages?: number;
  maxMessageBytes?: number;
  snapshotFor?: (workSessionId: string) => DashboardSnapshot;
  auth?: AuthService;
  acceptsAgent?: (agentId: string) => boolean;
  acceptsRuntimeSession?: (runtimeSessionId: string) => boolean;
}) {
  const sessions = new WorkSessionManager();
  // Membership-only store gate: content can be seeded even when capture is off,
  // so the route's own capture gate is what the tests exercise.
  const content = new ContentStore(
    1_000_000,
    options.maxMessages ?? 200,
    options.maxMessageBytes ?? 4096,
    (id) => sessions.accepts(id),
  );
  const session = sessions.start({ captureContent: options.captureContent });
  const app = fastify({ logger: false });
  const auth = options.auth ?? new AuthService([], { dataDir: join(tmpdir(), `aidash-${randomUUID()}`) });
  app.addHook('onRequest', requireAuth(auth));
  registerRuntimeConversationRoutes(app, content, sessions, options.acceptsRuntimeSession);
  registerConversationRoutes(app, {
    content,
    sessions,
    snapshot: () => {
      const workSessionId = sessions.current()?.id ?? session.id;
      return options.snapshotFor ? options.snapshotFor(workSessionId) : snapshotFor(workSessionId);
    },
    ...(options.acceptsAgent ? { acceptsAgent: options.acceptsAgent } : {}),
    ...(options.acceptsRuntimeSession ? { acceptsRuntimeSession: options.acceptsRuntimeSession } : {}),
  });
  return { app, sessions, content, session };
}

describe('GET /api/v1/agents/:id/conversation', () => {
  it('serves captured content only on admitted loopback transport for both routes', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aidash-conversation-'));
    const lanAddress = '192.168.1.10';
    const tablet = '192.168.1.20';
    const auth = new AuthService([], { dataDir, lanAddress: () => lanAddress });
    const { app, content, session } = harness({ captureContent: true, auth });
    const prompt = 'test prompt for local display';
    content.append(session.id, RUNTIME_ID, message('m1', prompt, '2026-11-28T10:00:00.000Z', 'prompt'));
    try {
      const invitation = await auth.begin();
      const { deviceToken } = await auth.complete({
        code: new URL(invitation.pairingUrl).hash.slice(1), confirmationCode: invitation.code, deviceName: 'Tablet',
      }, tablet);
      for (const [url, expected] of [
        [`/api/v1/agents/${AGENT_ID}/conversation`, { captureEnabled: false, entries: [] }],
        [`/api/v1/conversations/${RUNTIME_ID}`, { availability: 'unsupported', messages: [], nextCursor: null }],
      ] as const) {
        const loopback = await app.inject(url);
        expect(loopback.statusCode).toBe(200);
        expect(loopback.body).toContain(prompt);

        const localWithToken = await app.inject({ url, headers: { authorization: `Bearer ${deviceToken}` } });
        expect(localWithToken.statusCode).toBe(200);
        expect(localWithToken.body).toContain(prompt);

        const lan = await app.inject({
          url, remoteAddress: tablet, headers: { host: `${lanAddress}:4317`, authorization: `Bearer ${deviceToken}` },
        });
        expect(lan.statusCode).toBe(200);
        expect(lan.json()).toMatchObject({ ...expected, reason: expect.stringMatching(/loopback/) });
        expect(lan.body).not.toContain(prompt);

        // A tokenless or foreign-device LAN caller must be rejected on both routes.
        const noToken = await app.inject({ url, remoteAddress: tablet, headers: { host: `${lanAddress}:4317` } });
        expect(noToken.statusCode).toBe(401);
        expect(noToken.body).not.toContain(prompt);

        const garbage = await app.inject({
          url, remoteAddress: tablet,
          headers: { host: `${lanAddress}:4317`, authorization: 'Bearer not-a-real-token' },
        });
        expect(garbage.statusCode).toBe(401);
        expect(garbage.body).not.toContain(prompt);
      }
    } finally {
      await app.close();
      await auth.flush();
      rmSync(auth.filePath, { force: true });
      rmdirSync(dataDir);
    }
  });

  it('reports capture disabled with no entries and no-store', async () => {
    const { app, content, session } = harness({ captureContent: false });
    content.append(session.id, RUNTIME_ID, message('m1', 'secret', '2026-11-28T10:00:00.000Z'));
    // The store really holds content; only the route's capture gate hides it.
    expect(content.count(session.id)).toBe(1);

    const response = await app.inject({ method: 'GET', url: `/api/v1/agents/${AGENT_ID}/conversation` });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({ agentId: AGENT_ID, captureEnabled: false, entries: [] });
    await app.close();
  });

  it('returns 404 for an unknown agent and still sets no-store', async () => {
    const { app } = harness({ captureContent: true });
    const response = await app.inject({ method: 'GET', url: '/api/v1/agents/missing/conversation' });
    expect(response.statusCode).toBe(404);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toMatchObject({ code: 'not_found' });
    await app.close();
  });

  it('caps the requested limit at 50 and returns the most recent entries', async () => {
    const { app, content, session } = harness({ captureContent: true });
    for (let index = 1; index <= 60; index += 1) {
      const at = new Date(Date.parse('2026-11-28T10:00:00.000Z') + index * 60_000).toISOString();
      content.append(
        session.id,
        RUNTIME_ID,
        message(`m${index}`, `text ${index}`, at, index % 2 === 0 ? 'response' : 'prompt'),
      );
    }

    const capped = await app.inject({ method: 'GET', url: `/api/v1/agents/${AGENT_ID}/conversation?limit=100` });
    expect(capped.statusCode).toBe(200);
    const body = capped.json() as { captureEnabled: boolean; entries: { id: string; role: string; at: string }[] };
    expect(body.captureEnabled).toBe(true);
    expect(body.entries).toHaveLength(50);
    // The newest 50 entries, oldest first: the page reads like the conversation.
    expect(body.entries[0]?.id).toBe('m11');
    expect(body.entries[49]?.id).toBe('m60');
    expect(body.entries[49]?.role).toBe('response');
    const times = body.entries.map((entry) => Date.parse(entry.at));
    expect(times.every((value, index) => index === 0 || value >= times[index - 1]!)).toBe(true);

    const small = await app.inject({ method: 'GET', url: `/api/v1/agents/${AGENT_ID}/conversation?limit=3` });
    const smallBody = small.json() as { entries: { id: string }[] };
    expect(smallBody.entries.map((entry) => entry.id)).toEqual(['m58', 'm59', 'm60']);
    await app.close();
  });

  it('never returns content captured before the current WorkSession', async () => {
    const { app, sessions, content } = harness({ captureContent: true });
    const first = sessions.current();
    expect(first).not.toBeNull();
    if (!first) return;
    content.append(first.id, RUNTIME_ID, message('old', 'previous session content', '2026-11-28T09:00:00.000Z'));

    await sessions.end({ workSessionId: first.id, confirm: 'DELETE' });
    // The store is deliberately left uncleared: scoping, not deletion, must hide old content.
    const second = sessions.start({ captureContent: true });
    content.append(second.id, RUNTIME_ID, message('new', 'current session content', '2026-11-28T11:00:00.000Z'));

    const response = await app.inject({ method: 'GET', url: `/api/v1/agents/${AGENT_ID}/conversation?limit=10` });
    const body = response.json() as { entries: { id: string; text: string }[] };
    expect(body.entries.map((entry) => entry.id)).toEqual(['new']);
    expect(body.entries[0]?.text).toBe('current session content');
    await app.close();
  });

  it('returns 404 for an agent bound to another WorkSession', async () => {
    const { app } = harness({
      captureContent: true,
      snapshotFor: () => snapshotFor('another-work-session'),
    });
    const response = await app.inject({ method: 'GET', url: `/api/v1/agents/${AGENT_ID}/conversation` });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: 'not_found' });
    await app.close();
  });

  it('returns no content while the WorkSession is closing', async () => {
    const { app, sessions, content, session } = harness({ captureContent: true });
    content.append(session.id, RUNTIME_ID, message('m1', 'secret', '2026-11-28T10:00:00.000Z'));

    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = () => resolve(); });
    sessions.registerPurgeHook('pause', async () => { await gate; });
    const closing = sessions.end({ workSessionId: session.id, confirm: 'DELETE' });

    const response = await app.inject({ method: 'GET', url: `/api/v1/agents/${AGENT_ID}/conversation` });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ agentId: AGENT_ID, captureEnabled: false, entries: [] });

    release();
    await closing;
    await app.close();
  });

  it('returns empty content for an agent whose integration is disabled', async () => {
    const { app, content, session } = harness({
      captureContent: true,
      // A disabled integration hides its agents from the projection snapshot.
      snapshotFor: () => ({ agents: [] } as unknown as DashboardSnapshot),
      acceptsAgent: () => false,
      acceptsRuntimeSession: () => false,
    });
    content.append(session.id, RUNTIME_ID, message('m1', 'hidden prompt', '2026-11-28T10:00:00.000Z', 'prompt'));
    expect(content.count(session.id)).toBe(1);

    const agentResponse = await app.inject({ method: 'GET', url: `/api/v1/agents/${AGENT_ID}/conversation` });
    expect(agentResponse.statusCode).toBe(200);
    expect(agentResponse.json()).toEqual({ agentId: AGENT_ID, captureEnabled: false, entries: [] });
    expect(agentResponse.body).not.toContain('hidden prompt');

    const runtimeResponse = await app.inject({ method: 'GET', url: `/api/v1/conversations/${RUNTIME_ID}` });
    expect(runtimeResponse.statusCode).toBe(200);
    expect(runtimeResponse.json()).toEqual({ messages: [], nextCursor: null, availability: 'unsupported' });
    expect(runtimeResponse.body).not.toContain('hidden prompt');
    await app.close();
  });

  it('hides a runtime bucket shared with a disabled integration', async () => {
    const { app, content, session } = harness({
      captureContent: true,
      snapshotFor: (workSessionId) => snapshotFor(workSessionId, [RUNTIME_ID, 'shared-runtime']),
      acceptsRuntimeSession: (runtimeSessionId) => runtimeSessionId !== 'shared-runtime',
    });
    content.append(session.id, RUNTIME_ID, message('visible', 'visible text', '2026-11-28T10:00:00.000Z'));
    content.append(session.id, 'shared-runtime', message('mixed', 'hidden text', '2026-11-28T10:01:00.000Z'));

    const response = await app.inject({ method: 'GET', url: `/api/v1/agents/${AGENT_ID}/conversation?limit=10` });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { entries: { id: string }[] };
    expect(body.entries.map((entry) => entry.id)).toEqual(['visible']);
    expect(response.body).not.toContain('hidden text');
    await app.close();
  });

  it('rejects out-of-range limits instead of guessing a default', async () => {
    const { app } = harness({ captureContent: true });
    for (const value of ['0', '2.5', 'abc']) {
      const response = await app.inject({ method: 'GET', url: `/api/v1/agents/${AGENT_ID}/conversation?limit=${value}` });
      expect(response.statusCode).toBe(400);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.json()).toMatchObject({ code: 'invalid_limit' });
    }
    await app.close();
  });

  it('returns redacted and partial entries with their states', async () => {
    const { app, content, session } = harness({ captureContent: true, maxMessageBytes: 64 });
    content.append(session.id, RUNTIME_ID, message('secret', 'sk-abcdefghijklmnopqrstuvwx', '2026-11-28T10:00:00.000Z', 'prompt'));
    content.append(session.id, RUNTIME_ID, message('long', 'x'.repeat(200), '2026-11-28T10:01:00.000Z'));

    const response = await app.inject({ method: 'GET', url: `/api/v1/agents/${AGENT_ID}/conversation?limit=10` });
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      entries: { id: string; state: string; truncated: boolean; text: string | null }[];
    };
    const secret = body.entries.find((entry) => entry.id === 'secret');
    const long = body.entries.find((entry) => entry.id === 'long');
    expect(secret?.state).toBe('redacted');
    expect(secret?.text).toContain('[redacted api key]');
    expect(long?.state).toBe('partial');
    expect(long?.truncated).toBe(true);
    expect(long?.text).toHaveLength(64);
    await app.close();
  });

  it('orders by parsed time, not string order, and tie-breaks duplicate times by id', async () => {
    const { app, content, session } = harness({
      captureContent: true,
      snapshotFor: (workSessionId) => snapshotFor(workSessionId, [RUNTIME_ID, 'runtime-2']),
    });
    // String order puts the +02:00 value after the Z value, but it is an hour earlier.
    content.append(session.id, RUNTIME_ID, message('plus-two', 'earlier', '2026-11-28T10:00:00+02:00'));
    content.append(session.id, RUNTIME_ID, message('zulu', 'later', '2026-11-28T09:30:00Z'));
    // Same parsed time: the higher id is the newer "last N" entry.
    content.append(session.id, 'runtime-2', message('dup-a', 'a', '2026-11-28T12:00:00.000Z'));
    content.append(session.id, 'runtime-2', message('dup-b', 'b', '2026-11-28T12:00:00.000Z'));

    const newest = await app.inject({ method: 'GET', url: `/api/v1/agents/${AGENT_ID}/conversation?limit=1` });
    const newestBody = newest.json() as { entries: { id: string }[] };
    expect(newestBody.entries.map((entry) => entry.id)).toEqual(['dup-b']);

    const all = await app.inject({ method: 'GET', url: `/api/v1/agents/${AGENT_ID}/conversation?limit=10` });
    const allBody = all.json() as { entries: { id: string }[] };
    // The page is chronological, so the parsed-time order and the id tie-break are visible.
    expect(allBody.entries.map((entry) => entry.id)).toEqual(['plus-two', 'zulu', 'dup-a', 'dup-b']);
    await app.close();
  });
});
