import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { join } from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type {
  Id, PairBeginRequest, PairBeginResponse, PairCompleteRequest, PairCompleteResponse,
  PairDeviceRenameResponse, PairedDeviceSummary, PairRevokeRequest, PairRevokeResponse, RotateDeviceResponse, Timestamp,
} from '@aidash/contracts';
import { readJsonIfExists, recoverAtomicWrite, resolveDataDir, writeJsonAtomic } from '../settings/storage.js';
import { isLanAddress } from '../settings/LanInterfaces.js';
import { constantTimeEqual } from './compare.js';
import { AuthError } from './errors.js';
import { validDeviceLabel } from './deviceLabel.js';
import { FailureLockout, SlidingWindowLimiter } from './rateLimit.js';
import {
  WS_SUBPROTOCOL, formatUrlHost, isLoopbackAddress, isLoopbackHostname,
  normalizeOrigin, normalizeRemoteAddress, offersWebSocketProtocol, originMatchesHost, parseHostHeader, readBearerToken,
  readUpgradeToken,
} from './request.js';
import type { ParsedHost } from './request.js';

export interface AuthContext {
  role: 'local' | 'device';
  transport: 'loopback' | 'lan-http' | 'lan-tls';
  deviceId?: string;
  /** Digest of the credential this context was admitted with, for liveness re-checks. */
  tokenDigest?: string;
}

export interface AuthServiceOptions {
  /** Private data directory; defaults to %APPDATA%/ai-dashboard or ~/.config/ai-dashboard. */
  dataDir?: string;
  /** Port advertised in the pairing URL (the listener port). */
  port?: number | (() => number);
  /** Invitation lifetime; 120 s by default. */
  invitationTtlMs?: number;
  /** Base lockout after repeated failures; 60 s by default. */
  pairingLockoutBaseMs?: number;
  /** Upper bound on concurrently pending invitations. */
  maxInvitations?: number;
  /** Upper bound on paired devices. */
  maxDevices?: number;
  /** Read live settings so the loopback exemption follows settings.allowLoopbackWithoutToken. */
  allowLoopbackWithoutToken?: () => boolean;
  /** Address advertised for pairing; must be the LAN interface the host binds to. */
  lanAddress?: () => string | null;
  lanProtocol?: () => 'http' | 'https';
  /** Invalidate streams immediately after a credential change is committed. */
  onDeviceInvalidated?: (deviceId: Id) => void;
  /** Clock override for tests. */
  now?: () => number;
}

/** The contract names the fragment credential `code`; the task/spec calls it `secret`. */
export type CompletePairingInput = PairCompleteRequest | (Omit<PairCompleteRequest, 'code'> & { secret: string });

export type Admission =
  | { ok: true; context: AuthContext }
  | { ok: false; status: 401 | 403 | 429 };

interface Invitation {
  confirmationCode: string;
  expiresAtMs: number;
  failedCodes: number;
  reservedAtMs: number | null;
  usbOrigin: string | null;
  pending?: { device: StoredDevice; deviceToken: string };
}

const admittedContexts = new WeakMap<FastifyRequest, AuthContext>();

export function admittedContext(request: FastifyRequest): AuthContext | undefined {
  return admittedContexts.get(request);
}

export function admittedTransport(request: FastifyRequest): AuthContext['transport'] | undefined {
  return admittedContext(request)?.transport;
}

interface StoredDevice {
  deviceId: string;
  name: string;
  tokenDigest: string;
  createdAt: Timestamp;
  /** When the current token was issued; read from disk for legacy files. */
  tokenIssuedAt: Timestamp;
  lastSeen: Timestamp | null;
  model: string | null;
  lastAddress: string | null;
}

interface Handoff {
  deviceId: string;
  tokenDigest: string;
  code: string;
  codeDigest: string;
  source: string;
  origin: string;
  expires: number;
  replacement: string | null;
}

interface DevicesFile {
  version: 1;
  devices: StoredDevice[];
}

const DEFAULT_INVITATION_TTL_MS = 120_000;
const INVITATION_WRITE_GRACE_MS = 10_000;
const DEFAULT_MAX_INVITATIONS = 32;
const DEFAULT_MAX_DEVICES = 32;
const PAIRING_LIMIT = 10;
const HANDOFF_LIMIT = 5;
const PAIRING_WINDOW_MS = 60_000;
const GLOBAL_PAIRING_LIMIT = 30;
const MAX_INVITATION_FAILURES = 3;
const PAIRING_LOCKOUT_THRESHOLD = 5;
const PAIRING_LOCKOUT_BASE_MS = 60_000;
const PAIRING_LOCKOUT_MAX_MS = 30 * 60_000;
const AUTH_FAILURE_LIMIT = 10;
const AUTH_FAILURE_WINDOW_MS = 60_000;
const LAST_SEEN_PERSIST_MS = 5_000;
const HANDOFF_TTL_MS = 45_000;
const SECRET_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const DIGEST_HEX_PATTERN = /^[0-9a-f]{64}$/;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function summarizeDevice({ deviceId, name, createdAt, lastSeen }: StoredDevice): PairedDeviceSummary {
  return { deviceId, name, createdAt, lastSeen };
}

function validText(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= maxLength &&
    !/[\u0000-\u001f\u007f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(value);
}

function deviceModel(userAgent?: string, modelHint?: string): string | null {
  const hint = /^"([^"]*)"$/.exec(modelHint ?? '')?.[1];
  const android = /\bAndroid [^;()]+;\s*([^;()]+?)\s+Build\//i.exec(userAgent ?? '')?.[1];
  const model = hint || android;
  return typeof model === 'string' && validText(model, 64) && model !== 'K' ? model.trim() : null;
}

function observedAddress(address: string | undefined): string | null {
  const normalized = normalizeRemoteAddress(address);
  return isIP(normalized) ? normalized : null;
}


/**
 * Owns pairing credentials, device identities, and request admission for HTTP and WS.
 *
 * At rest only SHA-256 token digests are persisted; plaintext tokens are returned
 * once to the pairing client. The invitation secret lives in the QR URL fragment
 * (never a query string) and is represented in memory by its digest.
 */
export class AuthService {
  readonly filePath: string;
  private readonly options: AuthServiceOptions;
  private readonly allowedOrigins: ReadonlySet<string>;
  private readonly invitationTtlMs: number;
  private readonly maxInvitations: number;
  private readonly maxDevices: number;
  private readonly now: () => number;
  private readonly pairingLimiter: SlidingWindowLimiter;
  private readonly pairingLockout: FailureLockout;
  private pairingWindowEndsAt = Number.NEGATIVE_INFINITY;
  private pairingAttempts = 0;
  private readonly failureLimiter: SlidingWindowLimiter;
  private readonly handoffLimiter: SlidingWindowLimiter;
  private readonly handoffDeviceLimiter: SlidingWindowLimiter;
  private readonly invitations = new Map<string, Invitation>();
  private readonly pairedInvitations = new Map<string, { deviceId: string; expires: number }>();
  private readonly handoffs = new Map<string, Handoff>();
  private devices = new Map<string, StoredDevice>();
  private mutationChain: Promise<void> = Promise.resolve();
  private lastSeenTimer: NodeJS.Timeout | undefined;

  constructor(allowedOrigins: readonly string[] = [], options: AuthServiceOptions = {}) {
    this.options = options;
    this.allowedOrigins = new Set(
      allowedOrigins
        .map((origin) => normalizeOrigin(origin))
        .filter((origin): origin is string => origin !== null),
    );
    this.invitationTtlMs = Math.min(Math.max(options.invitationTtlMs ?? DEFAULT_INVITATION_TTL_MS, 0), 600_000);
    this.maxInvitations = Math.max(1, options.maxInvitations ?? DEFAULT_MAX_INVITATIONS);
    this.maxDevices = Math.max(1, options.maxDevices ?? DEFAULT_MAX_DEVICES);
    this.now = options.now ?? Date.now;
    this.pairingLimiter = new SlidingWindowLimiter(PAIRING_LIMIT, PAIRING_WINDOW_MS, 1024, this.now);
    const pairingLockoutBaseMs = Math.min(
      Math.max(options.pairingLockoutBaseMs ?? PAIRING_LOCKOUT_BASE_MS, 1),
      PAIRING_LOCKOUT_MAX_MS,
    );
    this.pairingLockout = new FailureLockout(
      PAIRING_LOCKOUT_THRESHOLD, pairingLockoutBaseMs, PAIRING_LOCKOUT_MAX_MS, 1024, this.now,
    );
    this.failureLimiter = new SlidingWindowLimiter(AUTH_FAILURE_LIMIT, AUTH_FAILURE_WINDOW_MS, 1024, this.now);
    this.handoffLimiter = new SlidingWindowLimiter(HANDOFF_LIMIT, PAIRING_WINDOW_MS, 1024, this.now);
    this.handoffDeviceLimiter = new SlidingWindowLimiter(12, PAIRING_WINDOW_MS, this.maxDevices * 3, this.now);
    const dataDir = resolveDataDir(options.dataDir);
    this.filePath = join(dataDir, 'devices.json');
    this.devices = this.loadDevices();
  }

  /** Exact allowlist membership, kept for callers that only need an Origin decision. */
  checkOrigin(origin: string | undefined): boolean {
    if (origin === undefined) return false;
    const normalized = normalizeOrigin(origin);
    return normalized !== null && this.allowedOrigins.has(normalized);
  }

  /**
   * A local operator creates one single-use invitation. Loopback-only is
   * enforced here as defense in depth and again in the route.
   */
  async begin(request: PairBeginRequest = {}, remoteAddress?: string): Promise<PairBeginResponse> {
    const { pairingUrl, secret, ...invitation } = this.createInvitation(request, remoteAddress);
    return { ...invitation, pairingUrl: `${pairingUrl}#${secret}` };
  }

  beginUsb(remoteAddress?: string): PairBeginResponse & { secret: string } {
    return this.createInvitation({}, remoteAddress, true);
  }

  private createInvitation(request: PairBeginRequest, remoteAddress?: string, usb = false):
    PairBeginResponse & { secret: string } {
    if (remoteAddress !== undefined && !isLoopbackAddress(remoteAddress)) {
      throw new AuthError('loopback_only', 403, 'Pairing may only be started from the host');
    }
    if (request.label !== undefined && !validText(request.label, 64)) {
      throw new AuthError('invalid_request', 400, 'Pairing request is invalid');
    }
    const lanAddress = this.options.lanAddress?.();
    if (!lanAddress || !isLanAddress(lanAddress)) {
      throw new AuthError('lan_unavailable', 409, 'Check that LAN access is enabled and restart the host with an available LAN interface before pairing');
    }
    const now = this.now();
    this.purgeExpiredInvitations(now);
    if (this.invitations.size >= this.maxInvitations) {
      const evictable = [...this.invitations].find(([, invitation]) => invitation.reservedAtMs === null);
      if (!evictable) throw new AuthError('invitation_limit', 429, 'Too many pending invitations');
      this.invitations.delete(evictable[0]);
    }
    const secret = randomBytes(16).toString('base64url');
    const digestHex = sha256Hex(secret);
    const expiresAtMs = now + this.invitationTtlMs;
    const configuredPort = this.options.port;
    const port = typeof configuredPort === 'function' ? configuredPort() : configuredPort ?? 4317;
    const origin = `${this.options.lanProtocol?.() ?? 'http'}://${formatUrlHost(lanAddress)}:${port}`;
    const invitation: Invitation = {
      confirmationCode: randomInt(0, 1_000_000).toString().padStart(6, '0'),
      expiresAtMs,
      failedCodes: 0,
      reservedAtMs: null,
      usbOrigin: usb ? origin : null,
    };
    this.invitations.set(digestHex, invitation);
    const pairingUrl = `${origin}/pair`;
    return { code: invitation.confirmationCode, secret, pairingUrl, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  /**
   * Redeem an invitation from the tablet. `code` (or the `secret` alias) is the
   * URL fragment secret from the QR code; it is compared through its SHA-256
   * digest. A reservation excludes concurrent replays during persistence.
   */
  async complete(request: CompletePairingInput, remoteAddress: string,
    userAgent?: string, modelHint?: string, tabletOrigin?: string): Promise<PairCompleteResponse> {
    const address = normalizeRemoteAddress(remoteAddress);
    if (!this.consumePairingAttempt(address)) {
      throw new AuthError('rate_limited', 429, 'Too many pairing attempts; try again later');
    }
    const code = 'code' in request ? request.code : request.secret;
    if (typeof code !== 'string' || !SECRET_PATTERN.test(code)) {
      throw this.invalidInvitation(address);
    }
    if (!validDeviceLabel(request.deviceName) || typeof request.confirmationCode !== 'string') {
      throw this.invalidPairingRequest(address);
    }
    const deviceName = request.deviceName.trim();
    const digestHex = sha256Hex(code);
    // Invitations are keyed by the SHA-256 digest, so the secret itself is never compared
    // or retained; the lookup is a hash-table hit, not a byte comparison oracle.
    const invitation = this.invitations.get(digestHex);
    const now = this.now();
    if (invitation === undefined || invitation.reservedAtMs !== null || now >= invitation.expiresAtMs ||
        (invitation.usbOrigin !== null && invitation.usbOrigin !== tabletOrigin)) {
      throw this.invalidInvitation(address);
    }
    if (!/^\d{6}$/.test(request.confirmationCode) ||
        !constantTimeEqual(request.confirmationCode, invitation.confirmationCode)) {
      invitation.failedCodes += 1;
      if (invitation.failedCodes >= MAX_INVITATION_FAILURES) this.invitations.delete(digestHex);
      throw this.invalidInvitation(address);
    }
    const deviceToken = randomBytes(32).toString('base64url');
    const device: StoredDevice = {
      deviceId: `dev_${randomBytes(12).toString('hex')}`,
      name: deviceName,
      tokenDigest: sha256Hex(deviceToken),
      createdAt: new Date(now).toISOString(),
      tokenIssuedAt: new Date(now).toISOString(),
      lastSeen: new Date(now).toISOString(),
      model: deviceModel(userAgent, modelHint),
      lastAddress: observedAddress(remoteAddress),
    };
    if (invitation.usbOrigin) {
      invitation.pending ??= { device, deviceToken };
      return { deviceId: invitation.pending.device.deviceId, deviceToken: invitation.pending.deviceToken,
        confirmationRequired: true };
    }
    invitation.reservedAtMs = now;
    try {
      const response = await this.mutate(async () => {
        this.purgeExpiredInvitations(this.now());
        if (this.invitations.get(digestHex) !== invitation) {
          throw new AuthError('invalid_invitation', 400, 'Pairing invitation is invalid');
        }
        if (this.devices.size >= this.maxDevices) {
          throw new AuthError('device_limit', 409, 'The maximum number of paired devices is reached');
        }
        const next = new Map(this.devices);
        next.set(device.deviceId, device);
        await this.writeDevices(next);
        this.devices = next;
        this.recordPairedInvitation(digestHex, device.deviceId, now);
        return { deviceId: device.deviceId, deviceToken };
      });
      this.pairingLockout.reset(address);
      return response;
    } catch (error) {
      invitation.reservedAtMs = null;
      throw error;
    }
  }

  private recordPairedInvitation(digest: string, deviceId: string, now: number): void {
    this.invitations.delete(digest);
    if (this.pairedInvitations.size >= this.maxDevices) {
      const oldest = this.pairedInvitations.keys().next().value;
      if (oldest !== undefined) this.pairedInvitations.delete(oldest);
    }
    this.pairedInvitations.set(digest, { deviceId, expires: now + 180_000 });
  }

  pairedInvitation(digest: string): string | null {
    const receipt = this.pairedInvitations.get(digest);
    return receipt && receipt.expires > this.now() && this.devices.has(receipt.deviceId)
      ? receipt.deviceId : null;
  }

  private checkHandoffProof(address: string, action: string, device?: StoredDevice): void {
    const allowed = device
      ? this.handoffDeviceLimiter.consume(`${action}:${device.deviceId}`)
      : this.handoffLimiter.consume(`${action}:${normalizeRemoteAddress(address)}`);
    if (!allowed) throw new AuthError('rate_limited', 429, 'Too many handoff attempts');
    if (!device) throw new AuthError('unauthorized', 401, 'Authentication required');
  }

  offerHandoff(token: string | null, origin: string, source: string, address: string): Promise<{ code: string }> {
    return this.mutate(async () => {
      const device = token ? this.findDeviceForToken(token) : undefined;
      this.checkHandoffProof(address, 'offer', device);
      if (!device) throw new AuthError('unauthorized', 401, 'Authentication required');
      const prior = this.handoffs.get(device.deviceId);
      if (prior && prior.expires > this.now() && prior.origin === origin && prior.source === source) {
        return { code: prior.code };
      }
      const code = randomBytes(32).toString('base64url');
      this.handoffs.set(device.deviceId, {
        deviceId: device.deviceId, tokenDigest: device.tokenDigest, codeDigest: sha256Hex(code),
        code, source, origin, expires: this.now() + HANDOFF_TTL_MS, replacement: null,
      });
      return { code };
    });
  }

  redeemHandoff(code: string, origin: string, source: string, address: string):
    Promise<RotateDeviceResponse & { source: string }> {
    return this.mutate(async () => {
      const digest = sha256Hex(code);
      const handoff = [...this.handoffs.values()].find((entry) => entry.codeDigest === digest);
      const device = handoff ? this.devices.get(handoff.deviceId) : undefined;
      const valid = handoff && device && handoff.origin === origin && handoff.source === source &&
        handoff.expires > this.now() && handoff.tokenDigest === device.tokenDigest;
      this.checkHandoffProof(address, 'redeem', valid ? device : undefined);
      if (!valid) throw new AuthError('unauthorized', 401, 'Authentication required');
      handoff.replacement ??= randomBytes(32).toString('base64url');
      return { deviceId: device.deviceId, deviceToken: handoff.replacement, source: handoff.source };
    });
  }

  confirmHandoff(token: string, origin: string, address: string): Promise<void> {
    return this.mutate(async () => {
      const current = this.findDeviceForToken(token);
      if (current) return; // Confirmation may have committed before its response was lost.
      const digest = sha256(token);
      const usb = [...this.invitations].find(([, invitation]) =>
        invitation.usbOrigin === origin && invitation.expiresAtMs > this.now() && invitation.pending &&
        timingSafeEqual(Buffer.from(invitation.pending.device.tokenDigest, 'hex'), digest));
      if (usb) {
        const [invitationDigest, invitation] = usb;
        const device = invitation.pending!.device;
        this.checkHandoffProof(address, 'confirm', device);
        if (this.devices.size >= this.maxDevices) throw new AuthError('device_limit', 409, 'The maximum number of paired devices is reached');
        // Reserve before the write so a concurrent invitation cannot be evicted or
        // deleted (which would invalidate it) while this confirmation is committing.
        invitation.reservedAtMs = this.now();
        try {
          const next = new Map(this.devices);
          next.set(device.deviceId, device);
          await this.writeDevices(next);
          this.devices = next;
        } catch (error) {
          invitation.reservedAtMs = null;
          throw error;
        }
        this.recordPairedInvitation(invitationDigest, device.deviceId, this.now());
        this.pairingLockout.reset(normalizeRemoteAddress(address));
        return;
      }
      const handoff = [...this.handoffs.values()].find((entry) => entry.replacement &&
        timingSafeEqual(sha256(entry.replacement), digest));
      const device = handoff ? this.devices.get(handoff.deviceId) : undefined;
      const valid = handoff && device && handoff.origin === origin && handoff.expires > this.now() &&
        handoff.tokenDigest === device.tokenDigest;
      this.checkHandoffProof(address, 'confirm', valid ? device : undefined);
      if (!valid) throw new AuthError('unauthorized', 401, 'Authentication required');
      await this.replaceToken(device, observedAddress(address), token);
    });
  }

  /** Apply both pairing budgets, including payloads rejected by the pairing handler. */
  consumePairingAttempt(remoteAddress: string): boolean {
    const address = normalizeRemoteAddress(remoteAddress);
    if (this.pairingLockout.isLocked(address)) return false;
    const now = this.now();
    if (now >= this.pairingWindowEndsAt) {
      this.pairingWindowEndsAt = now + PAIRING_WINDOW_MS;
      this.pairingAttempts = 0;
    }
    if (this.pairingAttempts >= GLOBAL_PAIRING_LIMIT ||
        !this.pairingLimiter.consume(address)) return false;
    this.pairingAttempts += 1;
    return true;
  }

  /** Count one rejected pairing payload toward the per-address lockout. */
  recordPairingFailure(remoteAddress: string): void {
    this.pairingLockout.recordFailure(normalizeRemoteAddress(remoteAddress));
  }

  /** Count a rejected redemption and return the single uniform error clients receive. */
  private invalidInvitation(address: string): AuthError {
    this.pairingLockout.recordFailure(address);
    return new AuthError('invalid_invitation', 400, 'Pairing invitation is invalid');
  }

  /** Count a malformed pairing payload so it cannot sidestep the lockout. */
  private invalidPairingRequest(address: string): AuthError {
    this.pairingLockout.recordFailure(address);
    return new AuthError('invalid_request', 400, 'Pairing request is invalid');
  }

  /** Revoke a device; deleting an absent device is a successful no-op. */
  revoke(deviceId: string): Promise<PairRevokeResponse>;
  revoke(request: PairRevokeRequest): Promise<PairRevokeResponse>;
  async revoke(target: PairRevokeRequest | string): Promise<PairRevokeResponse> {
    const deviceId = typeof target === 'string' ? target : target.deviceId;
    if (typeof deviceId !== 'string' || deviceId.length === 0 || deviceId.length > 64) {
      throw new AuthError('invalid_request', 400, 'Pairing request is invalid');
    }
    return this.mutate(async () => {
      if (this.devices.has(deviceId)) {
        const next = new Map(this.devices);
        next.delete(deviceId);
        await this.writeDevices(next);
        this.devices = next;
        this.handoffs.delete(deviceId);
        this.options.onDeviceInvalidated?.(deviceId);
      }
      return { deviceId, revoked: true };
    });
  }

  /** Revoke every paired device and invalidate pending invitations. */
  async revokeAll(): Promise<void> {
    this.invitations.clear();
    await this.mutate(async () => {
      if (this.devices.size === 0) return;
      await this.writeDevices(new Map());
      const revoked = this.devices.keys();
      this.devices = new Map();
      this.handoffs.clear();
      this.pairedInvitations.clear();
      for (const id of revoked) this.options.onDeviceInvalidated?.(id);
    });
  }

  /**
   * Issue a fresh token for one device and invalidate the previous token.
   * A device caller passes the digest its request was admitted with, so a queued
   * rotation cannot replace a token issued by a newer request.
   */
  async rotate(deviceId: string, expectedTokenDigest?: string): Promise<RotateDeviceResponse> {
    if (typeof deviceId !== 'string' || deviceId.length === 0 || deviceId.length > 64) {
      throw new AuthError('invalid_request', 400, 'Pairing request is invalid');
    }
    return this.mutate(async () => {
      const existing = this.devices.get(deviceId);
      if (existing === undefined) throw new AuthError('unknown_device', 404, 'Device is not paired');
      if (expectedTokenDigest !== undefined && existing.tokenDigest !== expectedTokenDigest) {
        throw new AuthError('unauthorized', 401, 'Authentication required');
      }
      return this.replaceToken(existing, existing.lastAddress);
    });
  }

  private async replaceToken(device: StoredDevice, lastAddress: string | null,
    deviceToken = randomBytes(32).toString('base64url')): Promise<RotateDeviceResponse> {
    const { deviceId } = device;
    const issuedAt = new Date(this.now()).toISOString();
    const next = new Map(this.devices);
    next.set(deviceId, {
      ...device, tokenDigest: sha256Hex(deviceToken),
      tokenIssuedAt: issuedAt, lastSeen: issuedAt, lastAddress,
    });
    // Commit the new digest before the in-memory swap and the response, so a
    // reload can never accept the previous token once this call returns.
    await this.writeDevices(next);
    this.devices = next;
    this.handoffs.delete(deviceId);
    try {
      this.options.onDeviceInvalidated?.(deviceId);
    } catch (error) {
      // The credential change is already durable; losing the one-time token
      // because a live-stream close failed would strand the device. The stream
      // layer separately re-checks this digest per send, so access is cut anyway.
      console.error('AI Dashboard could not close invalidated device streams:', error instanceof Error ? error.message : 'unknown error');
    }
    return { deviceId, deviceToken };
  }

  /** Device summaries for the local operator; token digests are never returned. */
  listDevices(): PairedDeviceSummary[] {
    return [...this.devices.values()].map(({ deviceId, name, createdAt, tokenIssuedAt, lastSeen, model, lastAddress }) => ({
      deviceId, name, createdAt, tokenIssuedAt, lastSeen, model, lastAddress,
    }));
  }

  /** Rename one paired device; the label is trimmed and stored in the registry. */
  async rename(deviceId: string, label: string): Promise<PairDeviceRenameResponse> {
    if (typeof deviceId !== 'string' || deviceId.length === 0 || deviceId.length > 64) {
      throw new AuthError('invalid_request', 400, 'Pairing request is invalid');
    }
    if (!validDeviceLabel(label)) {
      throw new AuthError('invalid_request', 400, 'Pairing request is invalid');
    }
    const name = label.trim();
    return this.mutate(async () => {
      const existing = this.devices.get(deviceId);
      if (existing === undefined) throw new AuthError('unknown_device', 404, 'Device is not paired');
      const updated: StoredDevice = { ...existing, name };
      const next = new Map(this.devices);
      next.set(deviceId, updated);
      await this.writeDevices(next);
      // Authentication may have refreshed the live record during the write; carry
      // that activity into the copy so renaming does not discard it.
      const latest = this.devices.get(deviceId);
      if (latest !== undefined) {
        updated.lastSeen = latest.lastSeen;
        updated.lastAddress = latest.lastAddress;
      }
      this.devices = next;
      return { device: summarizeDevice(updated) };
    });
  }

  /** Constant-time digest comparison for an HTTP/WEB client bearer token. */
  verifyToken(token: string, address?: string): AuthContext | null {
    const matched = this.findDeviceForToken(token);
    if (matched === undefined) return null;
    matched.lastSeen = new Date(this.now()).toISOString();
    if (address !== undefined) matched.lastAddress = observedAddress(address);
    this.scheduleLastSeenPersist();
    return { role: 'device', transport: 'lan-http', deviceId: matched.deviceId, tokenDigest: matched.tokenDigest };
  }

  private findDeviceForToken(token: string): StoredDevice | undefined {
    if (typeof token !== 'string' || token.length === 0 || token.length > 512) return undefined;
    const candidate = sha256(token);
    let matched: StoredDevice | undefined;
    for (const device of this.devices.values()) {
      if (!DIGEST_HEX_PATTERN.test(device.tokenDigest)) continue;
      const stored = Buffer.from(device.tokenDigest, 'hex');
      // Equal-length (32 byte) digests; compare every record to avoid early-exit leakage.
      if (stored.length === candidate.length && timingSafeEqual(stored, candidate)) matched = device;
    }
    return matched;
  }

  /** The TLS socket and the active listener define the destination for discovery and handoff. */
  tabletOrigin(request: FastifyRequest): ParsedHost | null {
    if (request.protocol !== 'https') return null;
    const host = parseHostHeader(request.headers.host, true);
    const configuredPort = this.options.port;
    const port = typeof configuredPort === 'function' ? configuredPort() : configuredPort ?? 4317;
    if (!host || isIP(host.hostname) !== 4 || host.port !== port ||
        !this.hostAllowed(host, false)) return null;
    return host;
  }

  /**
   * True while the credential an admitted context carries still matches the stored
   * device digest. Live streams re-check this per send, so a rotation or revocation
   * cuts access even if closing the old socket failed.
   */
  isContextCurrent(context: AuthContext): boolean {
    if (context.role !== 'device') return true;
    if (context.deviceId === undefined || context.tokenDigest === undefined) return false;
    const device = this.devices.get(context.deviceId);
    return device !== undefined && device.tokenDigest === context.tokenDigest;
  }

  /**
   * Host/Origin validation without requiring a credential. Used by the pairing
   * completion endpoint, which is intentionally reachable before pairing.
   *
   * `allowForeignOrigin` is only for the public liveness probe: the Host header is
   * still validated, but any syntactically valid Origin may read the answer so a
   * tablet can find a host whose LAN address changed.
   */
  checkRequestOrigin(request: FastifyRequest, options: { allowForeignOrigin?: boolean } = {}): boolean {
    const local = isLoopbackAddress(request.socket.remoteAddress);
    const host = parseHostHeader(request.headers.host, request.protocol === 'https');
    if (host === null || !this.hostAllowed(host, local)) return false;
    const origin = request.headers.origin;
    if (origin === undefined) return true;
    if (options.allowForeignOrigin === true) return normalizeOrigin(origin) !== null;
    return originMatchesHost(origin, host);
  }

  /** HTTP admission. Returns null for denied requests; use `admit` when the status matters. */
  authorize(request: FastifyRequest): AuthContext | null {
    const result = this.admit(request);
    return result.ok ? result.context : null;
  }

  /** HTTP admission including the exact denial status (401/403/429). */
  admit(request: FastifyRequest): Admission {
    return this.evaluate(request, 'http');
  }

  /**
   * WebSocket admission. Authenticate with
   * `Sec-WebSocket-Protocol: aidash.v1, token.<token>` (never a URL token) and
   * echo `aidash.v1` in the upgrade response so the browser accepts the socket.
   */
  authorizeUpgrade(request: FastifyRequest): AuthContext | null {
    if (!AuthService.isWebSocketProtocolOffered(request)) return null;
    const result = this.evaluate(request, 'upgrade');
    return result.ok ? result.context : null;
  }

  /** Subprotocol the host should select when the client offered it. */
  static isWebSocketProtocolOffered(request: FastifyRequest): boolean {
    return offersWebSocketProtocol(request.headers['sec-websocket-protocol']);
  }

  static subprotocol(): string {
    return WS_SUBPROTOCOL;
  }

  /** Flush any debounced lastSeen write; safe to call on shutdown. */
  async flush(): Promise<void> {
    if (this.lastSeenTimer !== undefined) {
      clearTimeout(this.lastSeenTimer);
      this.lastSeenTimer = undefined;
    }
    await this.mutate(() => this.writeDevices(this.devices));
  }

  private evaluate(request: FastifyRequest, source: 'http' | 'upgrade'): Admission {
    const address = normalizeRemoteAddress(request.socket.remoteAddress);
    if (this.failureLimiter.isBlocked(address)) return { ok: false, status: 429 };
    const local = isLoopbackAddress(address);
    const https = request.protocol === 'https';
    const host = parseHostHeader(request.headers.host, https);
    if (host === null || !this.hostAllowed(host, local)) return { ok: false, status: 403 };
    const origin = request.headers.origin;
    if (origin !== undefined && !this.originAllowed(origin, host, local)) return { ok: false, status: 403 };

    const credential = source === 'http'
      ? readBearerToken(request.headers.authorization)
      : readUpgradeToken(request.headers['sec-websocket-protocol']);

    if (credential.present) {
      if (credential.token === null) return this.recordFailure(address);
      const context = this.verifyToken(credential.token, address);
      if (context === null) return this.recordFailure(address);
      return { ok: true, context: { ...context, transport: local ? 'loopback' : https ? 'lan-tls' : 'lan-http' } };
    }
    if (source === 'upgrade' && (origin === undefined || !originMatchesHost(origin, host))) {
      return { ok: false, status: 403 };
    }
    if (local && (this.options.allowLoopbackWithoutToken?.() ?? true)) {
      return { ok: true, context: { role: 'local', transport: 'loopback' } };
    }
    return this.recordFailure(address);
  }

  private hostAllowed(host: ParsedHost, local: boolean): boolean {
    if (isLoopbackHostname(host.hostname)) return local;
    const lanAddress = this.options.lanAddress?.();
    if (!lanAddress || !isLanAddress(lanAddress)) return false;
    return host.hostname === parseHostHeader(formatUrlHost(lanAddress), false)?.hostname;
  }

  private originAllowed(origin: string, host: ParsedHost, local: boolean): boolean {
    if (originMatchesHost(origin, host)) return true;
    if (!local || !isLoopbackHostname(host.hostname)) return false;
    const normalized = normalizeOrigin(origin);
    return normalized !== null && normalized.startsWith(`${host.protocol}//`) && this.allowedOrigins.has(normalized);
  }

  private recordFailure(address: string): Admission {
    const withinBudget = this.failureLimiter.consume(address);
    return { ok: false, status: withinBudget ? 401 : 429 };
  }

  private purgeExpiredInvitations(now: number): void {
    for (const [digest, invitation] of this.invitations) {
      const expiresAt = invitation.reservedAtMs === null
        ? invitation.expiresAtMs
        : Math.min(invitation.expiresAtMs + INVITATION_WRITE_GRACE_MS,
          invitation.reservedAtMs + this.invitationTtlMs);
      if (now >= expiresAt) this.invitations.delete(digest);
    }
  }

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.mutationChain.then(operation);
    this.mutationChain = run.then(() => undefined, () => undefined);
    return run;
  }

  private async writeDevices(devices: ReadonlyMap<string, StoredDevice>): Promise<void> {
    const file: DevicesFile = { version: 1, devices: [...devices.values()] };
    await writeJsonAtomic(this.filePath, file);
  }

  private scheduleLastSeenPersist(): void {
    if (this.lastSeenTimer !== undefined) return;
    this.lastSeenTimer = setTimeout(() => {
      this.lastSeenTimer = undefined;
      void this.mutate(() => this.writeDevices(this.devices)).catch((error: unknown) => {
        console.error('AI Dashboard could not persist device lastSeen:', error instanceof Error ? error.message : 'unknown error');
      });
    }, LAST_SEEN_PERSIST_MS);
    this.lastSeenTimer.unref();
  }

  private loadDevices(): Map<string, StoredDevice> {
    try {
      recoverAtomicWrite(this.filePath);
      const raw = readJsonIfExists(this.filePath);
      if (raw === undefined) return new Map();
      if (!isRecord(raw) || !Array.isArray(raw.devices)) return new Map();
      const loaded = new Map<string, StoredDevice>();
      for (const entry of raw.devices) {
        if (loaded.size >= this.maxDevices) break;
        if (!isRecord(entry)) continue;
        const { deviceId, name: storedName, tokenDigest, createdAt, tokenIssuedAt, lastSeen, model, lastAddress } = entry;
        // Names stored before bidi controls were rejected are cleaned, not dropped, so the
        // device stays paired; a legacy name made only of controls falls back to a neutral label.
        const cleaned = typeof storedName === 'string'
          ? storedName.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
          : storedName;
        const name = typeof cleaned === 'string' && cleaned.trim().length === 0 &&
          typeof storedName === 'string' && storedName.trim().length > 0
          ? 'Paired device'
          : cleaned;
        if (typeof deviceId !== 'string' || !DEVICE_ID_PATTERN.test(deviceId)) continue;
        if (!validText(name, 64)) continue;
        if (typeof tokenDigest !== 'string' || !DIGEST_HEX_PATTERN.test(tokenDigest)) continue;
        if (typeof createdAt !== 'string' || Number.isNaN(Date.parse(createdAt))) continue;
        if (tokenIssuedAt !== undefined &&
            (typeof tokenIssuedAt !== 'string' || Number.isNaN(Date.parse(tokenIssuedAt)))) continue;
        if (lastSeen !== null && (typeof lastSeen !== 'string' || Number.isNaN(Date.parse(lastSeen)))) continue;
        if (loaded.has(deviceId)) continue;
        loaded.set(deviceId, {
          deviceId,
          name,
          tokenDigest,
          createdAt,
          // Older device files predate rotation tracking; pairing time is the best evidence.
          tokenIssuedAt: tokenIssuedAt ?? createdAt,
          lastSeen: lastSeen ?? null,
          model: typeof model === 'string' && validText(model, 64) ? model : null,
          lastAddress: typeof lastAddress === 'string' ? observedAddress(lastAddress) : null,
        });
      }
      return loaded;
    } catch {
      console.warn('AI Dashboard device store is unreadable; pairing starts empty');
      return new Map();
    }
  }
}

/** Fastify preHandler exported for W1: reject unauthenticated HTTP requests. */
export function requireAuth(auth: AuthService, loopbackOnly: boolean | ((request: FastifyRequest) => boolean) = false) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const localRequired = typeof loopbackOnly === 'function' ? loopbackOnly(request) : loopbackOnly;
    if (localRequired && !isLoopbackAddress(request.socket.remoteAddress)) {
      await reply.code(403).send({ code: 'loopback_only', message: 'This operation is only available on the host' });
      return;
    }
    const result = auth.admit(request);
    if (result.ok) {
      if (localRequired && result.context.role !== 'local') {
        await reply.code(403).send({ code: 'loopback_only', message: 'This operation is only available on the host' });
      } else {
        admittedContexts.set(request, result.context);
      }
      return;
    }
    if (result.status === 429) {
      await reply.code(429).send({ code: 'rate_limited', message: 'Too many failed attempts; try again later' });
      return;
    }
    if (result.status === 401) {
      await reply.code(401).send({ code: 'unauthorized', message: 'Authentication required' });
      return;
    }
    await reply.code(403).send({ code: 'forbidden', message: 'Request not authorized' });
  };
}
