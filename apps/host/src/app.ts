import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { CAPABILITY_KEYS, STREAM_PATH } from '@aidash/contracts';
import type {
  AdapterCapabilities, AdapterEvent, AdapterHealthPayload, Alert, Connection, DashboardSettings, EventAdmission, Id,
  IntegrationDetectionView, MetricSample, StartWorkSessionRequest, ToolIntegration,
} from '@aidash/contracts';
import { AuthService, requireAuth } from './auth/AuthService.js';
import { DEFAULT_PORT, resolveLanTarget } from './app/config.js';
import type { AppConfig } from './app/config.js';
import { createHostListeners } from './app/listen.js';
import { LanListener } from './network/LanListener.js';
import { TabletTls } from './tls/TabletTls.js';
import { resolveDataDir } from './settings/storage.js';
import { AdapterRegistry, registerBuiltInAdapters } from './adapters/registry.js';
import { DEMO_INTEGRATIONS, IntegrationEnablement, adapterServesIntegration, integrationLabelFor } from './observers/IntegrationEnablement.js';
import { IntegrationSupervisor } from './observers/IntegrationSupervisor.js';
import { DISCOVERY_INTEGRATION_NAMES, DiscoveryService } from './discovery/DiscoveryService.js';
import { GitWatcher } from './git/GitWatcher.js';
import { ResourceSampler } from './hardware/ResourceSampler.js';
import { CaptureChangeError, SettingsService } from './settings/SettingsService.js';
import { EventBus } from './events/EventBus.js';
import { EventStore } from './events/EventStore.js';
import { Projection } from './state/Projection.js';
import type { IntegrationDescription } from './state/Projection.js';
import { WorkSessionManager } from './privacy/WorkSessionManager.js';
import { ContentStore } from './privacy/ContentStore.js';
import { MetricAggregator } from './metrics/MetricAggregator.js';
import { AlertEngine } from './alerts/AlertEngine.js';
import { AggregateHistory } from './db/AggregateHistory.js';
import { PlanStore } from './db/PlanStore.js';
import type { AggregateStoreStats } from './db/AggregateHistory.js';
import { DiagnosticsService } from './diagnostics/DiagnosticsService.js';
import { RuntimeMonitor } from './diagnostics/RuntimeMonitor.js';
import { RealtimeHub } from './realtime/RealtimeHub.js';
import { DEFAULT_SCENARIO, MockSource } from './mock/MockSource.js';
import { HEALTH_PATH, registerHealthRoutes } from './app/routes/health.js';
import { registerSnapshotRoutes } from './app/routes/snapshot.js';
import { registerTelemetryRoutes } from './app/routes/telemetry.js';
import { registerWorkSessionRoutes } from './app/routes/work-sessions.js';
import { registerIntegrationRoutes } from './app/routes/integrations.js';
import { registerConversationRoutes } from './app/routes/conversations.js';
import { registerConversationRoutes as registerAgentConversationRoutes } from './app/routes/conversation.js';
import { registerSettingsRoutes } from './app/routes/settings.js';
import { CONFIRM_HANDOFF_PATH, HANDOFF_PATH, REDEEM_HANDOFF_PATH, registerPairingRoutes } from './app/routes/pairing.js';
import { registerTabletRoutes } from './app/routes/tablet.js';
import { registerStreamRoutes } from './app/routes/stream.js';
import { registerPlanRoutes } from './app/routes/plans.js';

const ALERT_SWEEP_MS = 15_000;
const GIT_SYNC_MS = 5_000;
/** No ingested event for this long means nothing is being monitored, so compaction may run. */
const HOST_ACTIVITY_IDLE_MS = 5 * 60_000;
/** Bound on waiting for peers to answer the 1001 shutdown frame. */
const WEBSOCKET_CLOSE_GRACE_MS = 250;
/** Bound on flushing a pending settings or enablement write during shutdown. */
const SHUTDOWN_FLUSH_GRACE_MS = 250;
/** Routes that must work before a device is paired. */
const SELF_VALIDATING_API_PATHS = new Set([
  HEALTH_PATH, '/api/v1/pair/complete', HANDOFF_PATH, REDEEM_HANDOFF_PATH, CONFIRM_HANDOFF_PATH,
]);
const NO_CAPABILITIES: AdapterCapabilities = Object.freeze(
  Object.fromEntries(CAPABILITY_KEYS.map((key) => [key, false])) as AdapterCapabilities,
);

function pathInside(directory: string, target: string): boolean {
  const fromDirectory = relative(directory, target);
  return !isAbsolute(fromDirectory) && fromDirectory !== '..' && !fromDirectory.startsWith(`..${sep}`);
}

/**
 * Resolve once admitted streams have answered the close frame (or the bounded
 * grace expires), so a socket destroy follows a delivered 1001 instead of racing it.
 */
function waitForWebSocketClose(app: FastifyInstance, timeoutMs: number): Promise<void> {
  // A startup failure can close the app before the WebSocket plugin installed
  // its server, so there is nothing to wait for in that case.
  const server = app.websocketServer;
  if (!server) return Promise.resolve();
  const clients = [...server.clients];
  if (clients.length === 0) return Promise.resolve();
  return new Promise((resolve) => {
    let remaining = clients.length;
    const timer = setTimeout(resolve, timeoutMs);
    timer.unref?.();
    const done = (): void => {
      remaining -= 1;
      if (remaining > 0) return;
      clearTimeout(timer);
      resolve();
    };
    for (const client of clients) {
      if (client.readyState === 3) done();
      else client.once('close', done);
    }
  });
}

/**
 * Bound a shutdown flush so a stalled write (fsync, full disk) cannot keep
 * streams and listeners open past the process deadline.
 */
function withDeadline(promise: Promise<void>, timeoutMs: number, label: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} did not settle within ${timeoutMs} ms`)), timeoutMs);
    timer.unref?.();
    promise.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export async function buildApp(config: AppConfig = {}): Promise<FastifyInstance & { listenHost(): Promise<string> }> {
  // Environment values are read by the entry point and passed in explicitly, so
  // an embedded or test call never depends on the ambient shell.
  const mode = config.mode ?? 'live';
  const startupWarnings = config.configWarnings ?? [];
  const app = fastify({ logger: false, bodyLimit: 16_384 });
  const settingsService = config.settings ?? new SettingsService(config.dataDir !== undefined ? { dataDir: config.dataDir } : {});
  // Migrate and persist a legacy address choice; enumeration failures are
  // recoverable and never block the loopback listener.
  await settingsService.initialize();
  const startupSettings = settingsService.read();
  let currentSettings: DashboardSettings = startupSettings;
  const port = config.port ?? currentSettings.port ?? DEFAULT_PORT;
  const lanTarget = await resolveLanTarget(currentSettings, config.bindAddress);
  // Only a confirmed listening socket may advertise a LAN address: `onStatus` is the
  // sole writer. The startup target is never seeded here, so an address that has not
  // bound yet cannot reach capabilities, Host validation or pairing URLs.
  let currentLanAddress: string | null = null;
  const tls = new TabletTls(config.dataDir);
  if (startupSettings.lanEnabled && lanTarget.address === null) {
    console.warn('LAN access is enabled, but no LAN listener address resolved at startup. Restart the host with an available LAN interface.');
  }
  const lanListener = new LanListener({
    dispatchRequest: (request, response) => app.server.emit('request', request, response),
    dispatchUpgrade: (request, socket, head) => app.server.emit('upgrade', request, socket, head),
    tlsMaterial: (address) => tls.materialFor(address),
    ...(config.createLanListener === undefined ? {} : { createListener: config.createLanListener }),
    onStatus: (status) => {
      // Only a confirmed listening socket may advertise a LAN address; a startup
      // candidate or a closed binding is never treated as a live address.
      currentLanAddress = status.state === 'listening' ? status.address : null;
    },
    onAddressObserved: (interfaceName, address) => settingsService.recordLanAddress(interfaceName, address),
    savedInterface: () => settingsService.read().lanInterface,
  });
  const listeners = createHostListeners(app, lanListener);
  listeners.setTarget(lanTarget);
  let hub: RealtimeHub | null = null;
  const auth = new AuthService(config.allowedOrigins ?? ((config.dev ?? false)
    ? ['http://127.0.0.1:5173', 'http://localhost:5173']
    : []), {
    ...(config.dataDir !== undefined ? { dataDir: config.dataDir } : {}),
    port: () => {
      const listening = app.server.address();
      return typeof listening === 'object' && listening ? listening.port : port;
    },
    allowLoopbackWithoutToken: () => settingsService.read().allowLoopbackWithoutToken,
    lanAddress: () => currentLanAddress,
    lanProtocol: () => lanListener.status().protocol,
    onDeviceInvalidated: (deviceId) => hub?.closeDevice(deviceId),
  });
  const authenticate = requireAuth(auth);
  const localOnly = requireAuth(auth, true);
  const integrationEnablement = new IntegrationEnablement(
    mode, mode === 'live' ? join(dirname(settingsService.filePath), 'integrations.json') : undefined,
  );
  const acceptsIntegrationSource = (integrationId: Id) =>
    integrationId === 'git' || integrationId === 'host-hardware' || integrationId === 'derived' ||
    integrationEnablement.acceptsIntegration(integrationId);
  const acceptsIntegrationEvent = (event: AdapterEvent) => acceptsIntegrationSource(event.source.integrationId);
  const store = new EventStore(undefined, acceptsIntegrationEvent);
  let describeProjectionIntegration: (integrationId: Id) => IntegrationDescription | null = () => null;
  const projection = new Projection(
    config.stalenessMs,
    acceptsIntegrationSource,
    (integrationId) => describeProjectionIntegration(integrationId),
    () => config.stallMs ?? currentSettings.thresholds.stallMinutes * 60_000,
    () => currentSettings.hideProjectNames,
  );
  projection.setMode(mode);
  const sessions = new WorkSessionManager();
  const metrics = new MetricAggregator(undefined, undefined, acceptsIntegrationSource);
  const acceptsSample = (sample: MetricSample) => acceptsIntegrationSource(sample.source.integrationId);
  const acceptsAgent = (agentId: Id) => projection.acceptsAgent(agentId);
  const acceptsAlert = (alert: Alert) => projection.acceptsAlert(alert);
  const alerts = new AlertEngine(config.stallMs);
  const diagnostics = new DiagnosticsService();
  // A WorkSession can stay open for the whole process, so idleness comes from real
  // ingest activity rather than the mere existence of a session.
  let lastActivityAt = 0;
  const isHostActive = (): boolean => Date.now() - lastActivityAt < HOST_ACTIVITY_IDLE_MS;
  const runtime = new RuntimeMonitor();
  runtime.start();
  const aggregateHistory = new AggregateHistory({
    enabled: config.aggregateHistory === true,
    ...(config.dbPath ? { path: config.dbPath } : {}),
    retentionDays: () => currentSettings.aggregateRetentionDays,
    ...(config.aggregateMaintenanceIntervalMs !== undefined
      ? { maintenanceIntervalMs: config.aggregateMaintenanceIntervalMs } : {}),
    // Expired-row deletion always runs; only VACUUM waits until no event has arrived recently.
    isActive: isHostActive,
  });
  // Plans get their own file even when a host database path is configured: the
  // aggregate-history connection can hold a write lock on that file.
  const planStore = new PlanStore({
    path: join(dirname(config.dbPath ?? settingsService.filePath), 'plans.sqlite'),
  });
  const content = new ContentStore(1_048_576, 256, 16_384,
    (id) => sessions.accepts(id) && (sessions.current()?.captureContent ?? false));
  const mock = new MockSource(config.demoScenario ?? DEFAULT_SCENARIO);
  const discovery = new DiscoveryService();
  const registry = new AdapterRegistry((adapterId, health) => diagnostics.reportAdapter(adapterId, health));

  const bus = new EventBus((id, event) => sessions.accepts(id) && acceptsIntegrationEvent(event), (event) => {
    // Capture the host intake clock here, next to append: adapter timestamps describe
    // the source, not when the host actually received the event.
    const ingestAt = Date.now();
    store.append(event);
    diagnostics.recordIngest(event, ingestAt);
    projection.apply(event);
    metrics.apply(event);
    if (event.type === 'adapter.health') {
      diagnostics.reportAdapter(event.source.connectionId, event.payload as AdapterHealthPayload);
    }
    for (const alert of alerts.evaluate(event, currentSettings)) {
      projection.applyAlert(alert, event.source.integrationId);
      hub?.publishAlert(alert, event.hostSequence);
    }
    supervisor.onCommitted(event);
  });

  function ingest(event: AdapterEvent, admission?: EventAdmission): void {
    // Any observed or synthetic event means the host is not idle; VACUUM must wait.
    lastActivityAt = Date.now();
    const overloaded = bus.overloadCount();
    const [outcome] = bus.enqueueBatch([event], admission);
    if (outcome === 'overloaded' && bus.overloadCount() > overloaded) diagnostics.noteIngestionOverload();
  }

  function publishResolvedHealth(resolved: readonly Alert[]): void {
    for (const alert of resolved) {
      projection.applyAlert(alert);
      hub?.publishAlert(alert, store.highWaterMark());
    }
  }

  const supervisor = new IntegrationSupervisor(
    registry, integrationEnablement,
    (event, admission) => { if (integrationEnablement.acceptsEvent(event)) ingest(event, admission); },
    (connectionId) => publishResolvedHealth(alerts.resolveAdapterHealth((id) => id === connectionId)),
  );
  const integrationGenerations = new Map<string, number>();
  const unsubscribeEnablement = integrationEnablement.onChange((integrationId, enabled) => {
    integrationGenerations.set(integrationId, (integrationGenerations.get(integrationId) ?? 0) + 1);
    // A re-enabled tool must not inherit the connection health recorded before it was off.
    projection.forgetConnections((sourceId) => (integrationLabelFor(sourceId, mode) ?? sourceId) === integrationId);
    if (!enabled) {
      bus.discardPending(acceptsIntegrationEvent);
      bus.forgetUsage(acceptsIntegrationSource);
      metrics.rebaseline((sourceIntegrationId) => !acceptsIntegrationSource(sourceIntegrationId));
      hub?.filterQueuedEvents(acceptsIntegrationEvent, acceptsAgent, acceptsSample, acceptsAlert, acceptsIntegrationSource);
      // Demo alerts of a disabled tool must resolve too, not stay active forever.
      publishResolvedHealth(alerts.resolveAdapterHealth((_id, source) => !acceptsIntegrationSource(source)));
    }
    const startedAt = enabled ? new Date().toISOString() : undefined;
    for (const adapterId of registry.ids()) {
      if (!adapterServesIntegration(adapterId, integrationId)) continue;
      if (enabled) supervisor.start(adapterId, startedAt);
      else if (!integrationEnablement.isEnabledForAdapter(adapterId)) supervisor.stop(adapterId);
    }
    // An open page must drop (or gain) the tool's connection without waiting for a reload.
    hub?.resnapshotAll();
  });

  const snapshot = () => projection.snapshot(sessions.current(), store.recent(64), metrics.read().samples);
  hub = new RealtimeHub(
    store,
    snapshot,
    () => sessions.isClosing(),
    undefined,
    undefined,
    () => metrics.read().samples,
    acceptsAgent,
    acceptsSample,
    acceptsAlert,
    projection,
    (context) => auth.isContextCurrent(context),
    (sentAt, events) => diagnostics.recordSend(sentAt, events),
  );

  let sourceAbort: AbortController | undefined;
  let stopDemo: (() => void) | undefined;
  let sweepTimer: NodeJS.Timeout | undefined;
  let gitTimer: NodeJS.Timeout | undefined;
  let gitStop: (() => void) | undefined;
  let gitRootsKey = '';
  let sampler: ResourceSampler | null = null;
  let samplerStop: (() => void) | undefined;
  let samplerSessionId: string | null = null;
  let adaptersRegistered = false;
  let rotatingCapture: { workSessionId: string; userEndRequested: boolean } | null = null;
  let closingHost = false;

  function resetSessionState(session: { id: string; captureContent: boolean }): void {
    store.reset(session.id);
    projection.reset(session.id);
    metrics.purge(session.id);
    alerts.purge(session.id);
  }

  async function startMock(session: { id: string; startedAt: string; captureContent: boolean }, signal: AbortSignal): Promise<void> {
    await mock.connect({
      workSessionId: session.id, connectionId: 'mock:demo', captureContent: session.captureContent,
      boundary: { startedAt: session.startedAt, sourceCursor: null }, signal,
    });
    stopDemo = await mock.subscribe(ingest);
    bus.flush();
  }

  function ensureLiveSources(sessionId: string): void {
    if (gitTimer) return;
    gitTimer = setInterval(() => syncGit(sessionId), GIT_SYNC_MS).unref();
    syncGit(sessionId);
  }

  function syncGit(workSessionId: string): void {
    if (!sessions.accepts(workSessionId)) return;
    const projects = projection.snapshot(sessions.current(), []).projects.filter((project) => project.rootPath);
    const key = projects.map((project) => `${project.id}:${project.rootPath}`).sort().join('|');
    if (key === gitRootsKey) return;
    gitRootsKey = key;
    gitStop?.();
    gitStop = undefined;
    if (projects.length === 0 || !sourceAbort || sourceAbort.signal.aborted) return;
    const watcher = new GitWatcher();
    const signal = sourceAbort.signal;
    void watcher.start(workSessionId, projects, ingest, signal)
      .then((stop) => { gitStop = stop; })
      .catch(() => undefined);
  }

  function maybeStartSampler(sessionId: string): void {
    if (mode !== 'live' || !sourceAbort || sourceAbort.signal.aborted) return;
    if (!settingsService.read().resourceSampling) {
      samplerStop?.();
      samplerStop = undefined;
      sampler = null;
      samplerSessionId = null;
      return;
    }
    if (samplerStop && samplerSessionId === sessionId) return;
    samplerStop?.();
    sampler = sampler ?? new ResourceSampler();
    samplerSessionId = sessionId;
    const signal = sourceAbort.signal;
    void sampler.start(sessionId, ingest, signal)
      .then((stop) => { samplerStop = stop; })
      .catch(() => undefined);
  }

  async function startLive(session: { id: string; startedAt: string; captureContent: boolean }, signal: AbortSignal): Promise<void> {
    if (!adaptersRegistered) {
      adaptersRegistered = true;
      await registerBuiltInAdapters(registry, {
        // A tool the user did not opt in to is never read by a shared adapter.
        isIntegrationEnabled: (integrationId) => integrationEnablement.acceptsIntegration(integrationId),
        getIntegrationGeneration: (integrationId) => integrationGenerations.get(integrationId) ?? 0,
      });
    }
    if (signal.aborted) return;
    supervisor.startSession(session, signal);
    ensureLiveSources(session.id);
    maybeStartSampler(session.id);
  }

  async function startSession(options: StartWorkSessionRequest = {}): Promise<void> {
    const session = sessions.start({
      captureContent: options.captureContent ?? currentSettings.captureContent,
      retainAnonymousAggregates: options.retainAnonymousAggregates ??
        (aggregateHistory.enabled && currentSettings.retainAnonymousAggregates),
    });
    resetSessionState(session);
    sourceAbort = new AbortController();
    if (mode === 'demo') await startMock(session, sourceAbort.signal);
    else await startLive(session, sourceAbort.signal);
  }

  function stopSources(): void {
    sourceAbort?.abort();
    sourceAbort = undefined;
    supervisor.stopAll();
    stopDemo?.();
    stopDemo = undefined;
    if (gitTimer) clearInterval(gitTimer);
    gitTimer = undefined;
    gitStop?.();
    gitStop = undefined;
    gitRootsKey = '';
    samplerStop?.();
    samplerStop = undefined;
    sampler = null;
    samplerSessionId = null;
  }

  function publishBoundary(closed?: { id: string; at: string }): void {
    hub?.reset(closed ? 'session_closed' : 'session_started', closed);
  }

  function sweepAlerts(): void {
    for (const alert of alerts.sweep(projection.agentList(), currentSettings)) {
      projection.applyAlert(alert);
      hub?.publishAlert(alert, store.highWaterMark());
    }
  }

  function purgeSessionState(workSessionId: Id): void {
    content.purge(workSessionId);
    bus.purge();
    diagnostics.resetIngestion();
    store.clear(workSessionId);
    store.reset(null);
    projection.reset(null);
    metrics.purge(workSessionId);
    alerts.purge(workSessionId);
  }

  const unsubscribeSettingsApply = settingsService.onApply(async ({ current, changedKeys }) => {
    if (!changedKeys.includes('captureContent') || closingHost) return;
    const active = sessions.current();
    if (active?.status !== 'active' || active.captureContent === current.captureContent) return;
    const rotation = { workSessionId: active.id, userEndRequested: false };
    rotatingCapture = rotation;
    try {
      try {
        await sessions.end({ workSessionId: active.id, confirm: 'DELETE' });
      } catch {
        if (!rotation.userEndRequested) {
          purgeSessionState(active.id);
          sessions.discardFailedRotation(active.id);
        }
        hub?.reset('host_reset');
        if (!closingHost && !rotation.userEndRequested) {
          await startSession({
            captureContent: active.captureContent,
            retainAnonymousAggregates: active.retainAnonymousAggregates,
          });
          publishBoundary();
        }
        throw new CaptureChangeError();
      }
      if (rotation.userEndRequested) return;
      hub?.reset('host_reset');
      if (closingHost) return;
      await startSession({
        captureContent: current.captureContent,
        retainAnonymousAggregates: active.retainAnonymousAggregates,
      });
      publishBoundary();
    } finally {
      rotatingCapture = null;
    }
  });
  const unsubscribeSettings = settingsService.onChange(({ current }) => {
    currentSettings = current;
    const active = sessions.current();
    if (!closingHost && active?.status === 'active' && mode === 'live') maybeStartSampler(active.id);
  });

  sessions.registerPurgeHook('pause', async () => {
    stopSources();
    await mock.disconnect();
  });
  sessions.registerPurgeHook('purge', async (session) => {
    // Aggregate the session before clearing the projection so opt-in totals survive.
    if (aggregateHistory.enabled) {
      if (session.retainAnonymousAggregates) {
        const aggregate = projection.snapshot({ ...session, status: 'active' }, []).rollups;
        await aggregateHistory.retain(session.id, aggregate);
      } else {
        await aggregateHistory.purge(session.id);
      }
    }
    purgeSessionState(session.id);
  });
  sessions.registerVerification((session) =>
    content.count(session.id) === 0 && store.count() === 0 && projection.isEmpty() &&
    metrics.count() === 0 && alerts.count() === 0);

  async function authorizeRequest(request: FastifyRequest, reply: FastifyReply) {
    const path = request.routeOptions.url;
    // Keep authentication on unknown API URLs that fall through to static or 404 handling.
    const isApi = path?.startsWith('/api/') || request.url.startsWith('/api/');
    if (isApi) reply.header('Cache-Control', 'no-store');
    if (!isApi) {
      if (!auth.checkRequestOrigin(request)) {
        return reply.code(403).send({ code: 'forbidden', message: 'Request not authorized' });
      }
      return;
    }
    if (path === HEALTH_PATH) {
      // The liveness answer is readable from another LAN origin so the tablet can
      // find a host whose address changed; Host validation still applies.
      const allowForeignOrigin = request.method === 'GET';
      if (!auth.checkRequestOrigin(request, { allowForeignOrigin })) {
        return reply.code(403).send({ code: 'forbidden', message: 'Request not authorized' });
      }
      return;
    }
    // Pairing and handoff routes validate their own Host/Origin (handoff allows a
    // same-subnet address change), so the global exact-Origin gate must not run.
    if (path !== undefined && SELF_VALIDATING_API_PATHS.has(path)) return;
    if (path === STREAM_PATH) {
      if (sessions.isClosing() || !auth.authorizeUpgrade(request)) {
        return reply.code(403).send({ code: 'forbidden', message: 'Request not authorized' });
      }
      return;
    }
    await authenticate(request, reply);
  }
  app.setErrorHandler((error, _request, reply) => {
    const status = typeof error === 'object' && error !== null && 'statusCode' in error ? error.statusCode : undefined;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      return reply.code(status).send({ code: 'invalid_request', message: 'Request is invalid' });
    }
    return reply.code(500).send({ code: 'internal_error', message: 'Request could not be completed' });
  });
  async function flushPendingWrites(): Promise<void> {
    // A failed or stalled flush must still close streams and listeners within
    // the process deadline.
    const flushed = await Promise.allSettled([
      withDeadline(settingsService.flush(), SHUTDOWN_FLUSH_GRACE_MS, 'settings write'),
      withDeadline(integrationEnablement.flush(), SHUTDOWN_FLUSH_GRACE_MS, 'integration enablement write'),
    ]);
    for (const result of flushed) {
      if (result.status === 'rejected') {
        console.warn('A pending host write could not be flushed on shutdown:',
          result.reason instanceof Error ? result.reason.message : 'unknown error');
      }
    }
  }
  app.addHook('preClose', async () => {
    closingHost = true;
    if (sweepTimer) clearInterval(sweepTimer);
    unsubscribeSettingsApply();
    unsubscribeSettings();
    unsubscribeEnablement();
    stopSources();
    // Let a write that was already in flight land before the process exits.
    await flushPendingWrites();
    hub?.close(app.websocketServer?.clients);
    // Give admitted streams time to receive 1001 before raw sockets are destroyed.
    await waitForWebSocketClose(app, WEBSOCKET_CLOSE_GRACE_MS);
    await listeners.close();
  });
  app.addHook('onClose', async () => {
    runtime.stop();
    // A failing step must not skip the remaining cleanup: the listener has
    // already drained, so the plan store and final flush still have to run.
    const failures: unknown[] = [];
    const settle = async (close: () => Promise<void>): Promise<void> => {
      try {
        await close();
      } catch (error: unknown) {
        failures.push(error);
      }
    };
    await settle(() => mock.disconnect());
    await settle(() => auth.flush());
    await settle(() => aggregateHistory.close());
    await settle(() => planStore.close());
    // The listener has drained; await any write an in-flight request enqueued
    // after the pre-close flush resolved.
    await flushPendingWrites();
    for (const failure of failures) {
      console.warn('A host resource could not be closed on shutdown:',
        failure instanceof Error ? failure.message : 'unknown error');
    }
    if (failures.length > 0) throw new AggregateError(failures, 'Host shutdown cleanup failed');
  });

  const demoTools = new Set(DEMO_INTEGRATIONS.values());
  const adapterIdFor = (integrationId: string) =>
    registry.ids().find((adapterId) => adapterServesIntegration(adapterId, integrationId));
  /** Capabilities are static per adapter factory, so they are described once. */
  const describedIntegrations = new Map<string, Pick<ToolIntegration, 'supportedVersions' | 'capabilities'> | null>();
  function integrationConnection(integrationId: string, label?: string, starting = false): Connection {
    const adapterId = adapterIdFor(integrationId);
    const health: AdapterHealthPayload = adapterId
      ? supervisor.isRunning(adapterId)
        ? supervisor.currentAdapter(adapterId)?.getHealth() ??
          diagnostics.adapterHealth(adapterId) ?? { status: 'connecting', lastEventAt: null }
        : { status: starting ? 'connecting' : 'disconnected', lastEventAt: null }
      : mode === 'demo' && demoTools.has(integrationId)
        ? mock.getHealth()
        : { status: 'degraded', lastEventAt: null, reason: 'Adapter unavailable' };
    return {
      id: `integration:${integrationId}`,
      integrationId,
      label: label ?? DISCOVERY_INTEGRATION_NAMES[integrationId] ?? integrationId,
      health,
    };
  }
  const integrationDeps = {
    detect: async (signal: AbortSignal): Promise<readonly IntegrationDetectionView[]> => {
      const entries = await discovery.detectDetailed(signal);
      return entries.map(({ integrationId, found, lastSeen, observedVersion, reason }) =>
        mode === 'demo' && demoTools.has(integrationId)
          ? { integrationId, found: true, lastSeen: null, observedVersion: null }
          : { integrationId, found, lastSeen, observedVersion, ...(reason ? { reason } : {}) });
    },
    describeIntegration: (integrationId: string) => {
      const adapterId = adapterIdFor(integrationId);
      const cacheKey = adapterId ?? (mode === 'demo' && demoTools.has(integrationId) ? 'mock:demo' : `unknown:${integrationId}`);
      const cached = describedIntegrations.get(cacheKey);
      if (cached !== undefined) return cached;
      const adapter = adapterId
        ? supervisor.currentAdapter(adapterId) ?? registry.create(adapterId)
        : mode === 'demo' && demoTools.has(integrationId) ? mock : null;
      const described = adapter
        ? { supportedVersions: adapter.supportedVersions, capabilities: adapter.getCapabilities() }
        : null;
      describedIntegrations.set(cacheKey, described);
      return described;
    },
    automaticConnection: (integrationId: string, label?: string) =>
      integrationEnablement.get(integrationId)?.enabled === true &&
      (mode === 'live' || (sessions.current()?.status === 'active' && demoTools.has(integrationId)))
        ? integrationConnection(integrationId, label)
        : null,
    setEnabled: (integrationId: string, enabled: boolean, label?: string) => {
      // The enablement listener resnapshots open pages once the change is committed,
      // so the snapshot it pushes already reflects the new state.
      return integrationConnection(integrationId, label, enabled && sessions.current()?.status === 'active');
    },
    sourceRoots: () => discovery.sourceRoots(),
  };
  // Snapshots describe integrations the same way the integrations route does; observed
  // adapter ids and demo ids resolve to the catalog id so fixture connections match.
  describeProjectionIntegration = (integrationId) => {
    const catalogId = integrationLabelFor(integrationId, mode);
    // An observed id that resolves to no catalog integration is not a known tool;
    // the projection skips it rather than publishing a fabricated zero-capability entry.
    if (catalogId === null) return null;
    const described = integrationDeps.describeIntegration(catalogId);
    return {
      id: catalogId,
      name: DISCOVERY_INTEGRATION_NAMES[catalogId] ?? catalogId,
      supportedVersions: described?.supportedVersions ?? [],
      capabilities: described?.capabilities ?? NO_CAPABILITIES,
    };
  };

  try {
    await app.register(websocket, {
      async preClose() {
        for (const socket of app.websocketServer.clients) socket.terminate();
        await new Promise<void>((resolve, reject) => {
          app.websocketServer.close((error) => error ? reject(error) : resolve());
        });
      },
      options: {
        maxPayload: 4096,
        handleProtocols: (protocols: Set<string>) => {
          const offered = AuthService.subprotocol();
          return protocols.has(offered) ? offered : false;
        },
      },
    });
    // Let the plugin identify upgrades before auth can send an HTTP rejection.
    app.addHook('onRequest', authorizeRequest);
    app.addHook('onSend', async (request, reply, payload) => {
      reply.header('X-Content-Type-Options', 'nosniff');
      if (!request.routeOptions.url?.startsWith('/api/')) {
        reply.header('X-Frame-Options', 'DENY');
        reply.header('Content-Security-Policy', "frame-ancestors 'none'");
        if (request.protocol === 'https') reply.header('Accept-CH', 'Sec-CH-UA-Model');
      }
      return payload;
    });
    registerHealthRoutes(app, diagnostics, {
      mode,
      // Derived per request from the live socket, not the startup snapshot.
      lan: () => currentLanAddress !== null,
      resourceSampling: () => currentSettings.resourceSampling,
      aggregateHistory: aggregateHistory.enabled,
      // Guarded so an injected settings implementation predating configWarnings()
      // cannot turn the liveness endpoint into a 500.
      configWarnings: () => [
        ...startupWarnings,
        ...(typeof settingsService.configWarnings === 'function' ? settingsService.configWarnings() : []),
      ],
    }, { auth, tls });
    app.get('/api/v1/diagnostics', async () => {
      // Diagnostics is read-only; a store that cannot be read must not turn it into a 500.
      let storeStats: AggregateStoreStats | null = null;
      try {
        storeStats = aggregateHistory.stats();
      } catch (error: unknown) {
        console.warn('Aggregate history stats failed:',
          error instanceof Error ? error.message : 'unknown error');
      }
      return {
        ingestion: diagnostics.ingestion(bus),
        store: storeStats,
        runtime: runtime.snapshot(),
        latency: diagnostics.latencyStats(),
      };
    });
    registerSnapshotRoutes(app, snapshot);
    registerTelemetryRoutes(app, store, snapshot);
    registerWorkSessionRoutes(app, sessions, startSession, publishBoundary, {
      aggregateHistoryEnabled: aggregateHistory.enabled,
      localOnly,
      isReplacingSession: () => rotatingCapture !== null,
      onEndRequested: (workSessionId) => {
        if (rotatingCapture?.workSessionId === workSessionId) rotatingCapture.userEndRequested = true;
      },
      defaultRetainAnonymousAggregates: () => currentSettings.retainAnonymousAggregates,
    });
    registerIntegrationRoutes(app, snapshot, { ...integrationDeps, localOnly, enablement: integrationEnablement });
    registerConversationRoutes(app, content, sessions, (runtimeSessionId) => projection.acceptsRuntimeSession(runtimeSessionId));
    registerAgentConversationRoutes(app, {
      content, sessions, snapshot, acceptsAgent,
      acceptsRuntimeSession: (runtimeSessionId) => projection.acceptsRuntimeSession(runtimeSessionId),
    });
    registerSettingsRoutes(app, snapshot, {
      settings: settingsService,
      auth,
      startupNetworkSettings: startupSettings,
      listeners: () => listeners.status(),
      ...(config.networkProfiles === undefined ? {} : { networkProfiles: config.networkProfiles }),
    });
    registerPairingRoutes(app, { auth, discoveryPin: () => tls.discoveryPin() });
    registerTabletRoutes(app, auth, lanListener, tls);
    registerPlanRoutes(app, { store: planStore, localOnly });
    registerStreamRoutes(app, hub, auth);

    const staticRoot = config.staticRoot;
    const serveDashboard = staticRoot !== undefined && existsSync(join(staticRoot, 'index.html'));
    if (serveDashboard) {
      const privateTlsDirectory = join(resolveDataDir(config.dataDir), 'tls');
      await app.register(fastifyStatic, {
        root: staticRoot,
        allowedPath: (pathname, root) => {
          const target = join(root, pathname);
          if (pathInside(privateTlsDirectory, target)) return false;
          try {
            if (!existsSync(privateTlsDirectory)) return true;
            return !pathInside(realpathSync(privateTlsDirectory), realpathSync(target));
          } catch (error) {
            return (error as NodeJS.ErrnoException).code === 'ENOENT';
          }
        },
      });
    }
    app.setNotFoundHandler((request, reply) => {
      if (serveDashboard && request.method === 'GET' && !request.url.startsWith('/api/')) return reply.sendFile('index.html');
      return reply.code(404).send({ code: 'not_found', message: 'Route not found' });
    });
    await startSession({ captureContent: startupSettings.captureContent });
    await aggregateHistory.start();
    sweepTimer = setInterval(sweepAlerts, ALERT_SWEEP_MS).unref();
    await app.ready();
    return Object.assign(app, { listenHost: () => listeners.listen(port) }) as unknown as FastifyInstance & { listenHost(): Promise<string> };
  } catch (error) {
    if (sweepTimer) clearInterval(sweepTimer);
    unsubscribeSettingsApply();
    unsubscribeSettings();
    unsubscribeEnablement();
    stopSources();
    runtime.stop();
    hub?.close();
    await app.close().catch(() => undefined);
    throw error;
  }
}
