import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import fastify from 'fastify';
import { AuthService } from '../../src/auth/AuthService.js';
import type { AuthServiceOptions } from '../../src/auth/AuthService.js';
import { constantTimeEqual } from '../../src/auth/compare.js';
import { FailureLockout } from '../../src/auth/rateLimit.js';
import { registerPairingRoutes } from '../../src/app/routes/pairing.js';

const FAKE_LAN = '192.168.1.10';
const LOOPBACK = '127.0.0.1';
const LOOPBACK_HOST = `${LOOPBACK}:4317`;
const WRONG_CODE = { code: 'n'.repeat(22), confirmationCode: '123456', deviceName: 'Tab' };
const dirs: string[] = [];
const services: AuthService[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aidash-pairlimit-'));
  dirs.push(dir);
  return dir;
}

function makeAuth(overrides: Partial<AuthServiceOptions> = {}): AuthService {
  const auth = new AuthService([], {
    dataDir: tempDir(),
    port: 4317,
    lanAddress: () => FAKE_LAN,
    ...overrides,
  });
  services.push(auth);
  return auth;
}

function secretFrom(pairingUrl: string): string {
  return new URL(pairingUrl).hash.replace(/^#/, '');
}

function errorShape(error: unknown): { code: unknown; statusCode: unknown; message: unknown } {
  const { code, statusCode, message } = error as { code?: unknown; statusCode?: unknown; message?: unknown };
  return { code, statusCode, message };
}

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.flush().catch(() => undefined)));
  for (const dir of dirs.splice(0)) {
    rmSync(join(dir, 'devices.json'), { force: true });
    rmdirSync(dir);
  }
});

describe('pairing lockout', () => {
  it('locks an address after five failures and doubles the lockout for the next failure', async () => {
    let now = 0;
    const auth = makeAuth({ now: () => now });
    const address = '198.51.100.50';
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(auth.complete(WRONG_CODE, address)).rejects.toMatchObject({ code: 'invalid_invitation' });
    }
    await expect(auth.complete(WRONG_CODE, address))
      .rejects.toMatchObject({ code: 'rate_limited', statusCode: 429 });
    now = 59_999;
    await expect(auth.complete(WRONG_CODE, address)).rejects.toMatchObject({ code: 'rate_limited' });
    now = 60_000;
    // The base lockout and the attempt window have both expired; this failure
    // must lock the address for twice as long.
    await expect(auth.complete(WRONG_CODE, address)).rejects.toMatchObject({ code: 'invalid_invitation' });
    await expect(auth.complete(WRONG_CODE, address)).rejects.toMatchObject({ code: 'rate_limited' });
    now = 60_000 + 120_000 - 1;
    await expect(auth.complete(WRONG_CODE, address)).rejects.toMatchObject({ code: 'rate_limited' });
    now = 60_000 + 120_000;
    await expect(auth.complete(WRONG_CODE, address)).rejects.toMatchObject({ code: 'invalid_invitation' });
  });

  it('redeems a valid invitation once the lockout expires', async () => {
    let now = 0;
    const auth = makeAuth({ now: () => now });
    const address = '198.51.100.60';
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(auth.complete(WRONG_CODE, address)).rejects.toMatchObject({ code: 'invalid_invitation' });
    }
    await expect(auth.complete(WRONG_CODE, address)).rejects.toMatchObject({ code: 'rate_limited' });
    now = 60_000;
    const invitation = await auth.begin();
    await expect(auth.complete({
      code: secretFrom(invitation.pairingUrl), confirmationCode: invitation.code, deviceName: 'Tab',
    }, address)).resolves.toMatchObject({ deviceToken: expect.any(String) });
  });

  it('allows ten pairing attempts per address before rate limiting', () => {
    let now = 0;
    const auth = makeAuth({ now: () => now });
    const address = '198.51.100.80';
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect(auth.consumePairingAttempt(address)).toBe(true);
    }
    expect(auth.consumePairingAttempt(address)).toBe(false);
    now = 59_999;
    // One millisecond before the window ends the ten hits are still live.
    expect(auth.consumePairingAttempt(address)).toBe(false);
    now = 60_000;
    // At the boundary the sliding window drops every hit recorded at 0 (only
    // hits with `at > now - windowMs` are retained) and the global fixed window
    // rolls over too, so the address has its full budget back.
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect(auth.consumePairingAttempt(address)).toBe(true);
    }
    expect(auth.consumePairingAttempt(address)).toBe(false);
  });

  it('resets the global pairing budget after the window expires', () => {
    let now = 0;
    const auth = makeAuth({ now: () => now });
    for (const address of ['198.51.100.81', '198.51.100.82', '198.51.100.83']) {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        expect(auth.consumePairingAttempt(address)).toBe(true);
      }
    }
    const fresh = '198.51.100.84';
    // Thirty attempts exhaust the global budget for the fixed window, so an
    // untouched address is refused until that window expires.
    now = 59_999;
    expect(auth.consumePairingAttempt(fresh)).toBe(false);
    now = 60_000;
    expect(auth.consumePairingAttempt(fresh)).toBe(true);
  });

  it('counts malformed pairing payloads toward the lockout', async () => {
    const auth = makeAuth();
    const address = '198.51.100.90';
    const { pairingLockout } = auth as unknown as { pairingLockout: FailureLockout };
    const malformed = { code: 'n'.repeat(22), confirmationCode: '123456', deviceName: '   ' };
    expect(pairingLockout.isLocked(address)).toBe(false);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(auth.complete(malformed, address)).rejects.toMatchObject({ code: 'invalid_request' });
    }
    expect(pairingLockout.isLocked(address)).toBe(true);
  });

  it('allows another attempt when only the lockout has expired', async () => {
    let now = 0;
    const auth = makeAuth({ now: () => now, pairingLockoutBaseMs: 1_000 });
    const address = '198.51.100.61';
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(auth.complete(WRONG_CODE, address)).rejects.toMatchObject({ code: 'invalid_invitation' });
    }
    await expect(auth.complete(WRONG_CODE, address)).rejects.toMatchObject({ code: 'rate_limited' });
    now = 1_000;
    // The 60 s attempt window still tracks the five earlier hits; only the 1 s
    // lockout has expired, so the next redemption is attempted again.
    await expect(auth.complete(WRONG_CODE, address)).rejects.toMatchObject({ code: 'invalid_invitation' });
  });

  it('clears the pairing lockout after a USB handoff is confirmed', async () => {
    const auth = makeAuth();
    const usbOrigin = `http://${FAKE_LAN}:4317`;
    const invitation = auth.beginUsb();
    const paired = await auth.complete({
      code: invitation.secret, confirmationCode: invitation.code, deviceName: 'Tablet',
    }, '198.51.100.40', undefined, undefined, usbOrigin);
    expect(paired).toMatchObject({ confirmationRequired: true });
    const { pairingLockout } = auth as unknown as { pairingLockout: FailureLockout };
    const address = '198.51.100.41';
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(auth.complete(WRONG_CODE, address)).rejects.toMatchObject({ code: 'invalid_invitation' });
    }
    expect(pairingLockout.isLocked(address)).toBe(true);
    await auth.confirmHandoff(paired.deviceToken, usbOrigin, address);
    expect(pairingLockout.isLocked(address)).toBe(false);
  });

  it('does not reveal whether an invitation exists through the error response', async () => {
    const auth = makeAuth();
    const invitation = await auth.begin();
    const secret = secretFrom(invitation.pairingUrl);
    const wrongCode = invitation.code === '000000' ? '111111' : '000000';
    const unknown = await auth.complete(WRONG_CODE, '198.51.100.70').catch((error: unknown) => error);
    const wrongConfirmation = await auth.complete(
      { code: secret, confirmationCode: wrongCode, deviceName: 'Tab' }, '198.51.100.71',
    ).catch((error: unknown) => error);
    expect(errorShape(unknown)).toEqual({
      code: 'invalid_invitation', statusCode: 400, message: 'Pairing invitation is invalid',
    });
    expect(errorShape(wrongConfirmation)).toEqual(errorShape(unknown));
  });
});

describe('pairing route budget wiring', () => {
  it('does not spend the pairing attempt budget on /pair/begin', async () => {
    const auth = makeAuth();
    const app = fastify({ logger: false });
    registerPairingRoutes(app, { auth });
    await app.ready();
    try {
      // Begin is a loopback-only operator action whose address key would always
      // be the loopback address, so only completion draws on the attempt budget.
      for (let attempt = 0; attempt < 10; attempt += 1) {
        expect(auth.consumePairingAttempt(LOOPBACK)).toBe(true);
      }
      expect(auth.consumePairingAttempt(LOOPBACK)).toBe(false);
      const begin = await app.inject({
        method: 'POST', url: '/api/v1/pair/begin', remoteAddress: LOOPBACK,
        headers: { host: LOOPBACK_HOST }, payload: {},
      });
      expect(begin.statusCode).toBe(200);
      expect(begin.headers['cache-control']).toBe('no-store');
      // The same exhausted budget still refuses completion from that address.
      const complete = await app.inject({
        method: 'POST', url: '/api/v1/pair/complete', remoteAddress: LOOPBACK,
        headers: { host: LOOPBACK_HOST }, payload: WRONG_CODE,
      });
      expect(complete.statusCode).toBe(429);
      expect(complete.json()).toMatchObject({ code: 'rate_limited' });
    } finally {
      await app.close();
    }
  });
});

describe('FailureLockout', () => {
  it('expires the base lockout and doubles the next one', () => {
    let now = 0;
    const lockout = new FailureLockout(1, 100, 1_000, 10, () => now);
    expect(lockout.recordFailure('address')).toBe(100);
    expect(lockout.isLocked('address')).toBe(true);
    now = 99;
    expect(lockout.isLocked('address')).toBe(true);
    now = 100;
    expect(lockout.isLocked('address')).toBe(false);
    expect(lockout.recordFailure('address')).toBe(200);
    now = 299;
    expect(lockout.isLocked('address')).toBe(true);
    now = 300;
    expect(lockout.isLocked('address')).toBe(false);
  });

  it('caps the backoff and forgets idle addresses', () => {
    let now = 0;
    const lockout = new FailureLockout(1, 100, 250, 10, () => now);
    const { entries } = lockout as unknown as { entries: Map<string, unknown> };
    expect(lockout.recordFailure('address')).toBe(100);
    now = 100;
    expect(lockout.recordFailure('address')).toBe(200);
    now = 300;
    expect(lockout.recordFailure('address')).toBe(250);
    now = 300 + 250 + 1_000;
    expect(lockout.isLocked('address')).toBe(false);
    // Recording another key prunes the idle entry, so the next failure for this
    // address starts from a fresh counter instead of a retained one.
    lockout.recordFailure('other');
    expect(entries.has('address')).toBe(false);
    expect(lockout.recordFailure('address')).toBe(100);
  });

  it('evicts an expired address and keeps a live lockout when bounded', () => {
    let now = 0;
    const lockout = new FailureLockout(1, 1_000, 5_000, 2, () => now);
    lockout.recordFailure('live');
    lockout.recordFailure('live');
    now = 200;
    lockout.recordFailure('stale');
    now = 1_500;
    lockout.recordFailure('third');
    const { entries } = lockout as unknown as { entries: Map<string, unknown> };
    expect(lockout.isLocked('live')).toBe(true);
    expect(entries.has('stale')).toBe(false);
    expect(entries.size).toBe(2);
  });

  it('refreshes recency so the least recently failed address is evicted', () => {
    let now = 0;
    const lockout = new FailureLockout(1, 1_000, 5_000, 2, () => now);
    lockout.recordFailure('a');
    now = 10;
    lockout.recordFailure('b');
    now = 20;
    lockout.recordFailure('a');
    lockout.recordFailure('c');
    const { entries } = lockout as unknown as { entries: Map<string, unknown> };
    expect(entries.has('a')).toBe(true);
    expect(entries.has('b')).toBe(false);
    expect(entries.size).toBe(2);
  });
});

describe('constantTimeEqual', () => {
  it('compares secrets without throwing on mismatched lengths', () => {
    expect(constantTimeEqual('correct horse battery staple', 'correct horse battery staple')).toBe(true);
    expect(constantTimeEqual('', '')).toBe(true);
    expect(constantTimeEqual('secret', 'Secret')).toBe(false);
    expect(constantTimeEqual('short', 'a much longer candidate value')).toBe(false);
  });
});
