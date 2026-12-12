const PROBE_CONCURRENCY = 16;
const PROBE_TIMEOUT_MS = 1_500;

function subnetOf(origin: string): { prefix: string; port: string } | null {
  const match = /^https:\/\/((\d{1,3})\.(\d{1,3})\.(\d{1,3}))\.(\d{1,3})(:\d{1,5})?$/.exec(origin);
  if (!match?.[1] || match.slice(2, 6).some((part) => Number(part) > 255 || String(Number(part)) !== part)) return null;
  const first = Number(match[2]);
  const second = Number(match[3]);
  if (first !== 10 && !(first === 172 && second >= 16 && second <= 31) && !(first === 192 && second === 168)) return null;
  return { prefix: match[1], port: match[6] ?? '' };
}

export function isTabletOrigin(origin: string): boolean {
  return subnetOf(origin) !== null;
}

export function sameTabletSubnet(first: string, second: string): boolean {
  const a = subnetOf(first);
  const b = subnetOf(second);
  return a !== null && b !== null && a.prefix === b.prefix && a.port === b.port;
}

export async function findTabletHost(
  lastOrigin: string,
  check: (origin: string, signal: AbortSignal) => Promise<boolean>,
  signal?: AbortSignal,
): Promise<string | null> {
  const subnet = subnetOf(lastOrigin);
  if (!subnet || signal?.aborted) return null;
  const scan = new AbortController();
  const cancellation = signal ? AbortSignal.any([signal, scan.signal]) : scan.signal;
  async function probe(origin: string): Promise<boolean> {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new DOMException('Probe timed out', 'TimeoutError')), PROBE_TIMEOUT_MS);
    const deadline = AbortSignal.any([cancellation, timeout.signal]);
    try {
      return !deadline.aborted && await check(origin, deadline) && !deadline.aborted;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  if (await probe(lastOrigin)) return lastOrigin;
  const candidates = Array.from({ length: 254 }, (_, index) => `https://${subnet.prefix}.${index + 1}${subnet.port}`)
    .filter((origin) => origin !== lastOrigin);
  let index = 0;
  let matched: string | null = null;
  await Promise.all(Array.from({ length: PROBE_CONCURRENCY }, async () => {
    while (!cancellation.aborted) {
      const origin = candidates[index++];
      if (!origin) return;
      if (await probe(origin)) {
        matched = origin;
        scan.abort();
      }
    }
  }));
  return signal?.aborted ? null : matched;
}
