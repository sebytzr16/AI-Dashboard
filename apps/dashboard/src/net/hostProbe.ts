/** Read-only liveness endpoint. The probe never sends a device credential. */
export const HEALTH_PATH = '/api/v1/health';
/** Header the host puts on its liveness answer so a probe can tell it apart from any listener. */
export const HEALTH_SERVICE_HEADER = 'X-AIDash-Service';
export const HEALTH_SERVICE_ID = 'aidash';
/** One probe may not occupy the scanner longer than this. */
export const PROBE_TIMEOUT_MS = 300;
/** Probes in flight at the same time while sweeping the /24. */
export const PROBE_CONCURRENCY = 32;
/** Non-sensitive last address, shown by the offline start page. Never a token. */
export const LAST_HOST_STORAGE_KEY = 'aidash.lastHost';

export interface HostProbeOptions {
  fetchImpl?: typeof fetch;
  /** Aborts the whole search, e.g. when the offline page unmounts. */
  signal?: AbortSignal;
}

const LOOPBACKHOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** Ranked probe addresses: the last known origin first, then its /24 siblings. */
export function probeAddresses(lastOrigin: string): string[] {
  let url: URL;
  try {
    url = new URL(lastOrigin);
  } catch {
    return [];
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return [];

  const addresses = [url.origin];
  const match = IPV4.exec(url.hostname);
  if (!match || LOOPBACKHOSTS.has(url.hostname.toLowerCase())) return addresses;
  const octets = match.slice(1).map(Number);
  if (octets.some((octet) => octet > 255)) return addresses;
  // Only a private LAN is worth sweeping; a routable address would fan the probes
  // out onto the internet. Loopback already returned above.
  const first = octets[0];
  const second = octets[1];
  const isPrivate = first === 10 ||
    (first === 172 && second !== undefined && second >= 16 && second <= 31) ||
    (first === 192 && second === 168);
  if (!isPrivate) return addresses;

  const prefix = `${octets[0]}.${octets[1]}.${octets[2]}`;
  const self = octets[3];
  // An origin without an explicit port was served on this protocol's default port;
  // probing its siblings on the app port would never find the same host.
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  for (let host = 1; host <= 254; host += 1) {
    if (host === self) continue;
    const address = `${url.protocol}//${prefix}.${host}:${port}`;
    if (!addresses.includes(address)) addresses.push(address);
  }
  return addresses;
}

/** One GET /api/v1/health with a hard timeout. No credentials, no cached answer. */
async function probeOrigin(origin: string, fetchImpl: typeof fetch, outer: AbortSignal): Promise<boolean> {
  if (outer.aborted) return false;
  const controller = new AbortController();
  const abort = () => controller.abort();
  outer.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, PROBE_TIMEOUT_MS);
  try {
    const response = await fetchImpl(`${origin}${HEALTH_PATH}`, {
      method: 'GET',
      cache: 'no-store',
      credentials: 'omit',
      // CORS, not no-cors: an opaque answer cannot prove which service answered,
      // so a router, captive portal or unrelated 404 on the port must not match.
      mode: 'cors',
      // A redirect could carry the probe off the LAN; a redirected answer never
      // proves the host is at this candidate, so fail the probe instead.
      redirect: 'error',
      signal: controller.signal,
    });
    if (!response.ok) return false;
    return response.headers.get(HEALTH_SERVICE_HEADER) === HEALTH_SERVICE_ID;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    outer.removeEventListener('abort', abort);
  }
}

/**
 * Tries the last known host first, then sweeps its /24 on the known port with at
 * most PROBE_CONCURRENCY probes in flight, stopping at the first reachable host.
 */
export async function findHost(lastOrigin: string, options: HostProbeOptions = {}): Promise<string | null> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const outer = new AbortController();
  if (options.signal?.aborted) return null;
  const abort = () => outer.abort();
  options.signal?.addEventListener('abort', abort, { once: true });

  try {
    const candidates = probeAddresses(lastOrigin);
    const last = candidates[0];
    if (!last) return null;
    if (await probeOrigin(last, fetchImpl, outer.signal)) return last;

    const rest = candidates.slice(1);
    let next = 0;
    let found: string | null = null;
    const workers = Array.from({ length: Math.min(PROBE_CONCURRENCY, rest.length) }, async () => {
      while (found === null && !outer.signal.aborted) {
        const index = next;
        next += 1;
        const origin = rest[index];
        if (origin === undefined) return;
        if (await probeOrigin(origin, fetchImpl, outer.signal)) {
          if (found === null) {
            found = origin;
            // Stop every in-flight probe and every worker that wakes up next.
            outer.abort();
          }
          return;
        }
      }
    });
    await Promise.all(workers);
    return found;
  } finally {
    options.signal?.removeEventListener('abort', abort);
    outer.abort();
  }
}

/** Remembered only to label the offline page; the address is not sensitive. */
export function rememberHost(origin: string): void {
  try {
    window.localStorage.setItem(LAST_HOST_STORAGE_KEY, origin);
  } catch {
    // Storage can be disabled; the offline page falls back to the current origin.
  }
}

export function readLastHost(): string | null {
  try {
    const value = window.localStorage.getItem(LAST_HOST_STORAGE_KEY);
    return value && /^https?:\/\/[^\s]+$/.test(value) ? value : null;
  } catch {
    return null;
  }
}

/** Address for display: scheme-less host and port. */
export function hostAddressLabel(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}
