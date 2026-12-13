import type { StartWorkSessionRequest } from '@aidash/contracts';
import fastify from 'fastify';
import type { onRequestHookHandler } from 'fastify';
import { expect, it, vi } from 'vitest';
import { registerWorkSessionRoutes } from '../../src/app/routes/work-sessions.js';
import type { WorkSessionRouteOptions } from '../../src/app/routes/work-sessions.js';
import { WorkSessionManager } from '../../src/privacy/WorkSessionManager.js';

const LOOPBACK = '127.0.0.1';
const LAN_CLIENT = '192.168.1.10';
const CURRENT = '/api/v1/work-sessions/current';
const START = '/api/v1/work-sessions/start';
const END = '/api/v1/work-sessions/end';

/** Stands in for requireAuth(auth, true): direct-socket loopback only. */
const localOnly: onRequestHookHandler = async (request, reply) => {
  const address = request.socket.remoteAddress;
  if (address !== '127.0.0.1' && address !== '::1' && address !== '::ffff:127.0.0.1') {
    await reply.code(403).send({ code: 'loopback_only', message: 'This operation is only available on the host' });
  }
};

function makeApp() {
  const app = fastify();
  const sessions = new WorkSessionManager();
  // The real startDemo reaches sessions.start through startSession; the route reads
  // sessions.current() again afterwards, so the stub must register the session here.
  const startDemo = vi.fn(async (options: StartWorkSessionRequest) => {
    sessions.start(options);
  });
  const publishBoundary = vi.fn();
  const onEndRequested = vi.fn();
  const options: WorkSessionRouteOptions = { localOnly, onEndRequested };
  registerWorkSessionRoutes(app, sessions, startDemo, publishBoundary, options);
  return { app, sessions, startDemo, publishBoundary, onEndRequested };
}

/** Startup stays pending until the test releases it, so the in-flight guard can be observed. */
function makeGatedApp() {
  const app = fastify();
  const sessions = new WorkSessionManager();
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const startDemo = vi.fn(async (options: StartWorkSessionRequest) => {
    await gate;
    sessions.start(options);
  });
  const publishBoundary = vi.fn();
  registerWorkSessionRoutes(app, sessions, startDemo, publishBoundary, { localOnly });
  return { app, sessions, startDemo, publishBoundary, release };
}

it('requires a local authorization hook before registering work-session routes', async () => {
  const app = fastify();
  try {
    const sessions = new WorkSessionManager();
    expect(() => registerWorkSessionRoutes(app, sessions, vi.fn(), vi.fn(), {} as WorkSessionRouteOptions))
      .toThrow('WorkSession routes require a local authorization hook');
    expect(app.hasRoute({ method: 'POST', url: '/api/v1/work-sessions/start' })).toBe(false);
  } finally {
    await app.close();
  }
});

it('starts a work session over loopback and publishes the boundary', async () => {
  const { app, sessions, startDemo, publishBoundary } = makeApp();
  try {
    const started = await app.inject({
      method: 'POST', url: START, remoteAddress: LOOPBACK, payload: { captureContent: true },
    });
    expect(started.statusCode).toBe(201);
    const body = started.json();
    expect(body.workSession.status).toBe('active');
    expect(body.workSession.captureContent).toBe(true);
    expect(body.workSession.retainAnonymousAggregates).toBe(false);
    expect(startDemo).toHaveBeenCalledTimes(1);
    expect(startDemo).toHaveBeenCalledWith({ captureContent: true, retainAnonymousAggregates: false });
    expect(publishBoundary).toHaveBeenCalledTimes(1);
    expect(publishBoundary).toHaveBeenCalledWith();
    expect(sessions.current()?.id).toBe(body.workSession.id);

    const current = await app.inject({ method: 'GET', url: CURRENT, remoteAddress: LOOPBACK });
    expect(current.statusCode).toBe(200);
    expect(current.json().workSession.id).toBe(body.workSession.id);
  } finally {
    await app.close();
  }
});

it('rejects start from a remote address', async () => {
  const { app, sessions, startDemo, publishBoundary } = makeApp();
  try {
    const denied = await app.inject({
      method: 'POST', url: START, remoteAddress: LAN_CLIENT, payload: { captureContent: true },
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ code: 'loopback_only' });
    expect(startDemo).not.toHaveBeenCalled();
    expect(publishBoundary).not.toHaveBeenCalled();
    expect(sessions.current()).toBeNull();
  } finally {
    await app.close();
  }
});

it('ends a session only with the exact confirmation', async () => {
  const { app, sessions, publishBoundary, onEndRequested } = makeApp();
  try {
    const started = await app.inject({
      method: 'POST', url: START, remoteAddress: LOOPBACK, payload: { captureContent: false },
    });
    expect(started.statusCode).toBe(201);
    const id = started.json().workSession.id as string;
    publishBoundary.mockClear();

    const wrongConfirm = await app.inject({
      method: 'POST', url: END, remoteAddress: LOOPBACK, payload: { workSessionId: id, confirm: 'delete' },
    });
    expect(wrongConfirm.statusCode).toBe(400);
    expect(wrongConfirm.json()).toMatchObject({ code: 'invalid_confirmation' });

    const wrongId = await app.inject({
      method: 'POST', url: END, remoteAddress: LOOPBACK, payload: { workSessionId: 'another-session', confirm: 'DELETE' },
    });
    expect(wrongId.statusCode).toBe(400);
    expect(wrongId.json()).toMatchObject({ code: 'invalid_confirmation' });

    expect(publishBoundary).not.toHaveBeenCalled();
    expect(onEndRequested).not.toHaveBeenCalled();
    expect(sessions.current()?.id).toBe(id);

    const ended = await app.inject({
      method: 'POST', url: END, remoteAddress: LOOPBACK, payload: { workSessionId: id, confirm: 'DELETE' },
    });
    expect(ended.statusCode).toBe(200);
    const body = ended.json();
    expect(body.workSessionId).toBe(id);
    expect(typeof body.closedAt).toBe('string');
    expect(body.retainedAnonymousAggregates).toBe(false);
    expect(onEndRequested).toHaveBeenCalledWith(id);
    expect(publishBoundary).toHaveBeenCalledTimes(1);
    expect(publishBoundary).toHaveBeenCalledWith({ id, at: expect.any(String) });
    expect(sessions.current()).toBeNull();
  } finally {
    await app.close();
  }
});

it('returns 404 when ending without an active session', async () => {
  const { app, sessions, publishBoundary, onEndRequested } = makeApp();
  try {
    const missing = await app.inject({
      method: 'POST', url: END, remoteAddress: LOOPBACK, payload: { workSessionId: 'ghost', confirm: 'DELETE' },
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ code: 'no_session' });
    expect(sessions.current()).toBeNull();
    expect(publishBoundary).not.toHaveBeenCalled();
    expect(onEndRequested).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it('refuses a second start while the first startup is in flight or a session is active', async () => {
  const { app, sessions, startDemo, publishBoundary, release } = makeGatedApp();
  try {
    const first = app.inject({ method: 'POST', url: START, remoteAddress: LOOPBACK, payload: {} });
    await vi.waitFor(() => expect(startDemo).toHaveBeenCalledTimes(1));

    const concurrent = await app.inject({ method: 'POST', url: START, remoteAddress: LOOPBACK, payload: {} });
    expect(concurrent.statusCode).toBe(409);
    expect(concurrent.json()).toMatchObject({ code: 'session_exists' });
    expect(startDemo).toHaveBeenCalledTimes(1);
    expect(publishBoundary).not.toHaveBeenCalled();

    release();
    const firstResponse = await first;
    expect(firstResponse.statusCode).toBe(201);
    expect(publishBoundary).toHaveBeenCalledTimes(1);

    const afterStart = await app.inject({ method: 'POST', url: START, remoteAddress: LOOPBACK, payload: {} });
    expect(afterStart.statusCode).toBe(409);
    expect(afterStart.json()).toMatchObject({ code: 'session_exists' });
    expect(startDemo).toHaveBeenCalledTimes(1);
    expect(sessions.current()?.id).toBe(firstResponse.json().workSession.id);
  } finally {
    release();
    await app.close();
  }
});
