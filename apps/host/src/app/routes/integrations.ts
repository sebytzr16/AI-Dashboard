import { CAPABILITY_KEYS } from '@aidash/contracts';
import type {
  AdapterCapabilities, AdapterHealthPayload, Connection, DashboardSnapshot, Id, IntegrationDetectionView,
  IntegrationsResponse, ToolIntegration,
} from '@aidash/contracts';
import type { FastifyInstance, onRequestHookHandler } from 'fastify';
import { isLoopbackAddress, requireLoopback } from '../../auth/request.js';
import { DISCOVERY_INTEGRATION_NAMES, DiscoveryService, isDetectOnly } from '../../discovery/DiscoveryService.js';
import { IntegrationEnablement } from '../../observers/IntegrationEnablement.js';

export interface IntegrationRouteDeps {
  localOnly?: onRequestHookHandler;
  /** Host-side discovery. Results are metadata only; absolute paths stay on the host. */
  detect?: (signal: AbortSignal) => Promise<readonly IntegrationDetectionView[]>;
  /** Prepares the connection response for an explicitly enabled integration. */
  setEnabled?: (integrationId: Id, enabled: boolean, label?: string) => Connection | Promise<Connection>;
  /** Host-owned enablement shared with adapter supervision and event intake. */
  enablement?: IntegrationEnablement;
  describeIntegration?: (integrationId: Id) => Pick<ToolIntegration, 'supportedVersions' | 'capabilities'> | null;
  automaticConnection?: (integrationId: Id, label?: string) => Connection | null;
  /** Home-relative discovery roots; production supplies the real host scanner explicitly. */
  sourceRoots?: () => Readonly<Record<Id, string>>;
}

interface ParsedConnectRequest {
  integrationId: Id;
  enabled: boolean;
  label?: string;
}

const DETECTION_TTL_MS = 5_000;
const MAX_ID = 128;
const MAX_LABEL = 128;
const MAX_REFERENCE = 512;
const ID_PATTERN = /^[A-Za-z0-9._:-]+$/;
const NO_CAPABILITIES = Object.fromEntries(CAPABILITY_KEYS.map((key) => [key, false])) as AdapterCapabilities;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseConnectRequest(body: unknown): ParsedConnectRequest | null {
  if (!isRecord(body)) return null;
  const integrationId = body.integrationId;
  if (typeof integrationId !== 'string') return null;
  const trimmedId = integrationId.trim();
  if (trimmedId.length === 0 || trimmedId.length > MAX_ID || !ID_PATTERN.test(trimmedId)) return null;

  if (body.approved !== true) return null;
  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') return null;
  const enabled = body.enabled === undefined ? true : body.enabled;

  let label: string | undefined;
  if (body.label !== undefined) {
    if (typeof body.label !== 'string') return null;
    const trimmedLabel = body.label.trim();
    if (trimmedLabel.length === 0 || trimmedLabel.length > MAX_LABEL || /[\u0000-\u001f]/.test(trimmedLabel)) return null;
    label = trimmedLabel;
  }

  if (body.setupReference !== undefined) {
    if (typeof body.setupReference !== 'string' || body.setupReference.length > MAX_REFERENCE) return null;
  }
  return { integrationId: trimmedId, enabled, ...(label ? { label } : {}) };
}

function connectionIdFor(integrationId: Id): Id {
  return `integration:${integrationId}`;
}

export function registerIntegrationRoutes(
  app: FastifyInstance,
  snapshot: () => DashboardSnapshot,
  deps: IntegrationRouteDeps = {},
): void {
  const enablement = deps.enablement ?? new IntegrationEnablement();
  const discovery = new DiscoveryService();
  let cachedDetection: { at: number; entries: readonly IntegrationDetectionView[] } | null = null;

  const detect: (signal: AbortSignal) => Promise<readonly IntegrationDetectionView[]> = deps.detect ?? (async (signal: AbortSignal) => {
    const entries = await discovery.detectDetailed(signal);
    return entries.map((entry) => ({
      integrationId: entry.integrationId,
      found: entry.found,
      lastSeen: entry.lastSeen,
      observedVersion: entry.observedVersion,
      ...(entry.reason ? { reason: entry.reason } : {}),
    }));
  });

  // Real host roots come from the injected scanner; without one, only the route's own
  // local discovery can describe them. An injected detector owns no real roots to report.
  const sourceRoots: (() => Readonly<Record<Id, string>>) | null =
    deps.sourceRoots ?? (deps.detect ? null : () => discovery.sourceRoots());

  const setEnabled: (integrationId: Id, enabled: boolean, label?: string) => Connection | Promise<Connection> =
    deps.setEnabled ?? ((integrationId: Id, _enabled: boolean, label?: string): Connection => ({
      id: connectionIdFor(integrationId),
      integrationId,
      label: label ?? integrationId,
      health: { status: 'degraded', lastEventAt: null, reason: 'Adapter startup requires host wiring' },
    }));

  async function detectEntries(): Promise<{ entries: readonly IntegrationDetectionView[]; discovery: IntegrationsResponse['discovery'] }> {
    if (cachedDetection && Date.now() - cachedDetection.at < DETECTION_TTL_MS) {
      return { entries: cachedDetection.entries, discovery: 'ok' };
    }
    try {
      const entries = await detect(new AbortController().signal);
      cachedDetection = { at: Date.now(), entries };
      return { entries, discovery: 'ok' };
    } catch {
      return { entries: [], discovery: 'degraded' };
    }
  }

  function isDisabled(integrationId: Id): boolean {
    return enablement.isDisabled(integrationId);
  }

  /** Demo connections are synthetic telemetry, never a user connection until the tool is enabled. */
  function countsAsConnection(connection: Connection): boolean {
    return !connection.id.startsWith('mock:') || enablement.get(connection.integrationId)?.enabled === true;
  }

  function snapshotConnection(integrationId: Id, view: DashboardSnapshot): Connection | null {
    for (let index = view.connections.length - 1; index >= 0; index -= 1) {
      const connection = view.connections[index];
      if (connection?.integrationId === integrationId && countsAsConnection(connection)) return connection;
    }
    return null;
  }

  function knownConnection(integrationId: Id, view: DashboardSnapshot): Connection | null {
    const recorded = enablement.get(integrationId);
    return snapshotConnection(integrationId, view) ??
      deps.automaticConnection?.(integrationId, recorded?.label) ?? recorded?.connection ?? null;
  }

  function disabledConnection(integrationId: Id, existing: Connection | null, label?: string): Connection {
    return {
      id: existing?.id ?? connectionIdFor(integrationId),
      integrationId,
      label: label ?? existing?.label ?? integrationId,
      health: {
        status: 'disconnected',
        lastEventAt: existing?.health.lastEventAt ?? null,
        reason: 'Integration disabled locally',
      },
    };
  }

  function healthFor(integrationId: Id, view: DashboardSnapshot): AdapterHealthPayload {
    const state = enablement.get(integrationId);
    if (state?.enabled === false) {
      return {
        status: 'disconnected',
        lastEventAt: state.connection?.health.lastEventAt ?? snapshotConnection(integrationId, view)?.health.lastEventAt ?? null,
        reason: 'Integration disabled locally',
      };
    }
    const connected = knownConnection(integrationId, view);
    if (connected) return connected.health;
    return { status: 'disconnected', lastEventAt: null, reason: 'Integration detected but not enabled' };
  }

  function visibleConnections(view: DashboardSnapshot, integrations: readonly ToolIntegration[]): Connection[] {
    const connections = new Map<Id, Connection>();
    for (const connection of view.connections) {
      if (!isDisabled(connection.integrationId) && countsAsConnection(connection)) connections.set(connection.id, connection);
    }
    const ids = new Set([...integrations.map((tool) => tool.id), ...enablement.entries().map(([id]) => id)]);
    for (const integrationId of ids) {
      if (isDisabled(integrationId)) continue;
      const connection = knownConnection(integrationId, view);
      if (connection && !connections.has(connection.id)) connections.set(connection.id, connection);
    }
    return [...connections.values()];
  }

  app.get('/api/v1/integrations', async (request): Promise<IntegrationsResponse> => {
    const detection = await detectEntries();
    const view = snapshot();
    const catalog = new Map(view.integrations.map((tool) => [tool.id, tool]));
    const foundIds = new Set(detection.entries.filter((entry) => entry.found).map((entry) => entry.integrationId));
    for (const [id, name] of Object.entries(DISCOVERY_INTEGRATION_NAMES)) {
      if (catalog.has(id)) continue;
      const detectOnly = isDetectOnly(id);
      // Detected-only tools are listed only when discovery actually found them,
      // and they never advertise adapter capabilities.
      if (detectOnly && !foundIds.has(id)) continue;
      const described = detectOnly ? null : (deps.describeIntegration?.(id) ?? null);
      catalog.set(id, {
        id, name, detectedVersion: null,
        supportedVersions: described?.supportedVersions ?? [],
        capabilities: described?.capabilities ?? NO_CAPABILITIES,
      });
    }
    const integrations = [...catalog.values()];
    const health: Record<Id, AdapterHealthPayload> = {};
    for (const id of catalog.keys()) health[id] = healthFor(id, view);
    for (const entry of detection.entries) health[entry.integrationId] = healthFor(entry.integrationId, view);
    return {
      integrations,
      connections: visibleConnections(view, integrations),
      detected: detection.entries,
      health,
      discovery: detection.discovery,
      // Home-relative roots name host directories, so they stay loopback-only.
      ...(sourceRoots && isLoopbackAddress(request.socket.remoteAddress ?? '')
        ? { sourceRoots: sourceRoots() } : {}),
    };
  });

  app.post('/api/v1/integrations/connect', { onRequest: deps.localOnly ?? requireLoopback }, async (request, reply) => {
    const parsed = parseConnectRequest(request.body);
    if (!parsed) return reply.code(400).send({ code: 'invalid_request', message: 'Integration request is invalid' });

    if (isDetectOnly(parsed.integrationId)) {
      return reply.code(409).send({ error: 'This tool is detected, but live telemetry is not supported yet.' });
    }

    if (!parsed.enabled) {
      const view = snapshot();
      const existing = knownConnection(parsed.integrationId, view);
      if (!existing && !enablement.get(parsed.integrationId) &&
          !Object.hasOwn(DISCOVERY_INTEGRATION_NAMES, parsed.integrationId) &&
          !view.integrations.some((tool) => tool.id === parsed.integrationId)) {
        return reply.code(404).send({ code: 'integration_not_detected', message: 'Integration was not detected on this machine' });
      }
      const disabled = disabledConnection(parsed.integrationId, existing, parsed.label ?? enablement.get(parsed.integrationId)?.label);
      await enablement.record(parsed.integrationId, false, disabled);
      return reply.code(200).send({ connection: disabled });
    }

    const detection = await detectEntries();
    if (detection.discovery !== 'ok') {
      return reply.code(503).send({ code: 'discovery_unavailable', message: 'Integration discovery is unavailable' });
    }
    if (!detection.entries.some((entry) => entry.integrationId === parsed.integrationId && entry.found)) {
      return reply.code(404).send({ code: 'integration_not_detected', message: 'Integration was not detected on this machine' });
    }

    const state = enablement.get(parsed.integrationId);
    if (state?.enabled === true) {
      // An enabled tool whose adapter is not running (after a host restart or a
      // failed adapter start) must be restarted, so wake the listeners up again.
      enablement.notifyEnabled(parsed.integrationId);
      const current = knownConnection(parsed.integrationId, snapshot()) ?? state.connection;
      if (current) return reply.code(200).send({ connection: current });
    }
    try {
      const connection = await setEnabled(parsed.integrationId, true, parsed.label ?? state?.label);
      const normalized: Connection = {
        id: connection.id,
        integrationId: connection.integrationId,
        label: connection.label,
        health: connection.health,
        ...(connection.projectId ? { projectId: connection.projectId } : {}),
      };
      await enablement.record(parsed.integrationId, true, normalized);
      return reply.code(200).send({ connection: normalized });
    } catch {
      return reply.code(500).send({ code: 'connection_failed', message: 'Integration could not be enabled' });
    }
  });
}
