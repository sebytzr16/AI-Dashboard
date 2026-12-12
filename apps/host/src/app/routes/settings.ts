import type {
  DashboardSettings, DashboardSnapshot, ListenerStatus, NetworkProfile, SettingsResponse,
} from '@aidash/contracts';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { requireAuth } from '../../auth/AuthService.js';
import type { AuthService } from '../../auth/AuthService.js';
import type { SettingsPatch, SettingsService } from '../../settings/SettingsService.js';
import { CaptureChangeError, LanUnavailableError } from '../../settings/SettingsService.js';
import { SettingsValidationError } from '../../settings/schema.js';
import { sortLanInterfacesForPicker } from '../../settings/LanInterfaces.js';

export interface SettingsRouteOptions {
  /** Shared instances so pairing/auth and settings agree on the data directory. */
  settings: SettingsService;
  auth: AuthService;
  startupNetworkSettings?: Pick<DashboardSettings, 'lanEnabled' | 'lanInterface' | 'port'>;
  /** Live socket truth; absent in route-only tests. */
  listeners?: () => readonly ListenerStatus[];
  /** Cached read-only Windows network categories; undefined when unsupported. */
  networkProfiles?: () => Promise<readonly NetworkProfile[] | undefined>;
}

const DEVICE_PREFERENCES = new Set([
  'theme', 'reducedMotion', 'panels', 'agentRoles',
]);

export function registerSettingsRoutes(
  app: FastifyInstance,
  snapshot: () => DashboardSnapshot,
  { settings, auth, startupNetworkSettings = settings.read(), listeners, networkProfiles }: SettingsRouteOptions,
): void {
  // The snapshot provider stays in the signature for W1 composition; the
  // persisted settings document is the source of truth for the panels list.
  void snapshot;
  async function response(current: DashboardSettings): Promise<SettingsResponse> {
    const { interfaces, automaticLanAddress } = await settings.discoverLan();
    // The LAN listener binds IPv4 only, so only IPv4 records are offered.
    const lanInterfaces = sortLanInterfacesForPicker(interfaces)
      .filter(({ family }) => family === 'IPv4')
      .map(({ name, address, family, virtual }) => ({ name, address, family, virtual }));
    const profiles = networkProfiles === undefined ? undefined : await networkProfiles().catch(() => []);
    // Live listener truth, but savedInterface always names the persisted choice;
    // appliedInterface says which interface the socket actually bound.
    const liveListeners = listeners === undefined ? undefined : listeners().map((listener) =>
      listener.kind === 'lan' ? { ...listener, savedInterface: current.lanInterface } : listener);
    return {
      ...current,
      lanInterfaces,
      automaticLanAddress,
      lanResolvable: current.lanInterface === null
        ? automaticLanAddress !== null
        : interfaces.some(({ name, family }) => name === current.lanInterface && family === 'IPv4'),
      restartRequired: current.lanEnabled !== startupNetworkSettings.lanEnabled ||
        current.lanInterface !== startupNetworkSettings.lanInterface || current.port !== startupNetworkSettings.port,
      ...(liveListeners === undefined ? {} : { listeners: liveListeners }),
      ...(profiles === undefined ? {} : { networkProfiles: profiles }),
    };
  }
  const preHandler = requireAuth(auth);
  const writeGuard = requireAuth(auth, ({ body }) => typeof body === 'object' && body !== null &&
    Object.keys(body).some((key) => !DEVICE_PREFERENCES.has(key)));

  function reject(reply: FastifyReply, error: unknown): FastifyReply {
    if (error instanceof CaptureChangeError) {
      return reply.code(500).send({ code: 'capture_change_failed', message: error.message });
    }
    if (error instanceof LanUnavailableError) {
      return reply.code(409).send({ code: 'lan_unavailable', message: error.message });
    }
    if (error instanceof SettingsValidationError) {
      return reply.code(400).send({ code: error.code, message: 'Settings request is invalid' });
    }
    return reply.code(500).send({ code: 'settings_failed', message: 'Could not save settings' });
  }

  app.get('/api/v1/settings', { preHandler }, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    // A deferred migration can complete now; read the snapshot after it.
    await settings.initialize();
    return response(settings.read());
  });

  app.patch('/api/v1/settings', { preHandler: writeGuard, bodyLimit: 16_384 }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      const body = request.body;
      if (body === undefined) throw new SettingsValidationError('body', 'Settings body must be a JSON object');
      const updated = await settings.update(body as SettingsPatch);
      return reply.send(await response(updated));
    } catch (error) {
      return reject(reply, error);
    }
  });
}
