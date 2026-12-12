import { isIP } from 'node:net';
import type { FastifyReply, FastifyRequest } from 'fastify';

/** Header schemes: WebSocket clients cannot set Authorization in browsers. */
export const WS_SUBPROTOCOL = 'aidash.v1';
export const WS_TOKEN_PREFIX = 'token.';

export function normalizeRemoteAddress(raw: string | undefined | null): string {
  if (raw === undefined || raw === null) return 'unknown';
  let address = raw.trim().toLowerCase();
  const zone = address.indexOf('%');
  if (zone >= 0) address = address.slice(0, zone);
  if (address.startsWith('::ffff:')) address = address.slice(7);
  return address === '' ? 'unknown' : address;
}

/** Direct socket loopback only: 127.0.0.0/8, ::1 and IPv4-mapped loopback. */
export function isLoopbackAddress(raw: string | undefined | null): boolean {
  const address = normalizeRemoteAddress(raw);
  return address === '::1' || (isIP(address) === 4 && address.startsWith('127.')) ||
    (raw !== undefined && raw !== null && /^::ffff:7f[\da-f]{2}:[\da-f]{1,4}$/i.test(raw));
}

export async function requireLoopback(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!isLoopbackAddress(request.socket.remoteAddress)) {
    await reply.code(403).send({ code: 'loopback_only', message: 'This operation is only available on the host' });
  }
}

export interface ParsedHost {
  hostname: string;
  protocol: 'http:' | 'https:';
  /** Effective port: explicit header port, else 80/443 by request scheme. */
  port: number;
}

const HOST_PATTERN = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(?::(\d{1,5}))?$/i;

export function parseHostHeader(host: string | undefined, https: boolean): ParsedHost | null {
  if (host === undefined) return null;
  const value = host.trim();
  if (value.length === 0 || value.length > 255) return null;
  const match = HOST_PATTERN.exec(value);
  if (match === null) return null;
  const literal = (match[1] ?? '').toLowerCase();
  let hostname = literal;
  if (literal.startsWith('[')) {
    if (isIP(literal.slice(1, -1)) !== 6) return null;
    hostname = new URL(`http://${literal}`).hostname.slice(1, -1);
  }
  const protocol = https ? 'https:' : 'http:';
  const explicit = match[2];
  if (explicit !== undefined) {
    const port = Number(explicit);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { hostname, port, protocol };
  }
  return { hostname, port: https ? 443 : 80, protocol };
}

export function normalizeOrigin(origin: string): string | null {
  if (origin.length > 255) return null;
  const match = /^(https?):\/\/([^\s]+)$/i.exec(origin);
  if (!match) return null;
  const host = parseHostHeader(match[2], match[1]?.toLowerCase() === 'https');
  return host && serializeOrigin(host);
}

/** Match scheme, hostname and effective port, including the default port. */
export function originMatchesHost(origin: string, host: ParsedHost): boolean {
  return normalizeOrigin(origin) === serializeOrigin(host);
}

export function serializeOrigin(host: ParsedHost): string {
  const port = host.port === (host.protocol === 'https:' ? 443 : 80) ? '' : `:${host.port}`;
  return `${host.protocol}//${formatUrlHost(host.hostname)}${port}`;
}

export function isLoopbackHostname(hostname: string): boolean {
  return hostname === 'localhost' || (isIP(hostname) !== 0 && isLoopbackAddress(hostname));
}

export type BearerResult =
  | { present: false }
  | { present: true; token: string | null };

/** Parse `Authorization: Bearer <token>`; malformed headers count as invalid tokens. */
export function readBearerToken(header: string | string[] | undefined): BearerResult {
  if (header === undefined) return { present: false };
  const value = Array.isArray(header) ? header[0] : header;
  if (value === undefined) return { present: true, token: null };
  const match = /^Bearer[ \t]+([A-Za-z0-9_-]{1,512})$/i.exec(value.trim());
  return { present: true, token: match?.[1] ?? null };
}

/**
 * WebSocket admission uses the negotiated subprotocol header instead of a
 * URL/query token: `Sec-WebSocket-Protocol: aidash.v1, token.<token>`.
 * Browsers can set this header through the WebSocket constructor, so no bearer
 * credential ever appears in a URL, access log or Referer.
 */
export function readUpgradeToken(header: string | string[] | undefined): BearerResult {
  if (header === undefined) return { present: false };
  const values = Array.isArray(header) ? header : [header];
  for (const value of values) {
    for (const raw of value.split(',')) {
      const part = raw.trim();
      if (!part.startsWith(WS_TOKEN_PREFIX)) continue;
      const token = part.slice(WS_TOKEN_PREFIX.length);
      return { present: true, token: /^[A-Za-z0-9_-]{1,512}$/.test(token) ? token : null };
    }
  }
  return { present: false };
}

export function offersWebSocketProtocol(header: string | string[] | undefined): boolean {
  if (header === undefined) return false;
  const values = Array.isArray(header) ? header : [header];
  return values.some((value) => value.split(',').some((part) => part.trim() === WS_SUBPROTOCOL));
}

/** Format a LAN address for a URL host component, bracketing IPv6 literals. */
export function formatUrlHost(address: string): string {
  return address.includes(':') ? `[${address}]` : address;
}
