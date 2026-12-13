/** Bounded sliding-window counter used for pairing and auth attempt rate limits. */
export class SlidingWindowLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxKeys = 1024,
    private readonly now: () => number = Date.now,
  ) {}

  /** Record an attempt. Returns false when this attempt exceeds the window. */
  consume(key: string): boolean {
    const now = this.now();
    const bucket = this.prune(key, now);
    if (bucket.length >= this.limit) return false;
    if (!this.hits.has(key)) this.ensureCapacity(now);
    bucket.push(now);
    // Refresh recency so eviction tracks activity, not first insertion.
    this.hits.delete(key);
    this.hits.set(key, bucket);
    return true;
  }

  /** Whether the key has already exhausted its window without recording a new hit. */
  isBlocked(key: string): boolean {
    return this.prune(key, this.now()).length >= this.limit;
  }

  private prune(key: string, now: number): number[] {
    const cutoff = now - this.windowMs;
    const bucket = this.hits.get(key);
    if (bucket === undefined) return [];
    const retained = bucket.filter((at) => at > cutoff);
    if (retained.length === 0) this.hits.delete(key);
    else this.hits.set(key, retained);
    return retained;
  }

  /** Drop expired buckets first, then the oldest live bucket, to keep memory bounded. */
  private ensureCapacity(now: number): void {
    if (this.hits.size < this.maxKeys) return;
    const cutoff = now - this.windowMs;
    for (const [key, bucket] of this.hits) {
      if (!bucket.some((at) => at > cutoff)) this.hits.delete(key);
    }
    while (this.hits.size >= this.maxKeys) {
      const oldest = this.hits.keys().next();
      if (oldest.done) break;
      this.hits.delete(oldest.value);
    }
  }
}

interface FailureEntry {
  failures: number;
  lockedUntil: number;
  lastFailureAt: number;
}

/**
 * Per-key lockout with bounded exponential backoff after repeated failures.
 *
 * Below the threshold failures are only counted; at the threshold the key is
 * locked for `baseLockoutMs`, doubling for each further failure up to
 * `maxLockoutMs`. The map is bounded by `maxKeys` and idle entries are dropped,
 * so a hostile stream of source addresses cannot grow memory without limit.
 */
export class FailureLockout {
  private readonly entries = new Map<string, FailureEntry>();

  constructor(
    private readonly threshold: number,
    private readonly baseLockoutMs: number,
    private readonly maxLockoutMs: number,
    private readonly maxKeys = 1024,
    private readonly now: () => number = Date.now,
  ) {}

  /** Whether the key is currently locked out. */
  isLocked(key: string): boolean {
    return this.remaining(key) > 0;
  }

  /** Remaining lockout in milliseconds, or 0 when the key may attempt again. */
  remaining(key: string): number {
    const entry = this.entries.get(key);
    if (entry === undefined) return 0;
    const now = this.now();
    return entry.lockedUntil > now ? entry.lockedUntil - now : 0;
  }

  /**
   * Record one failure. Returns the lockout remaining afterwards: 0 below the
   * threshold, otherwise the (possibly doubled) backoff for this key.
   */
  recordFailure(key: string): number {
    const now = this.now();
    this.prune(now);
    const entry = this.entries.get(key) ?? { failures: 0, lockedUntil: 0, lastFailureAt: now };
    entry.failures += 1;
    entry.lastFailureAt = now;
    if (entry.failures >= this.threshold) {
      const exponent = Math.min(entry.failures - this.threshold, 30);
      const duration = Math.min(this.baseLockoutMs * 2 ** exponent, this.maxLockoutMs);
      entry.lockedUntil = now + duration;
    }
    // Re-insert so map order follows activity: the most recently failed key is
    // last and is therefore not the first eviction candidate.
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.ensureCapacity(now);
    return this.remaining(key);
  }

  /** Clear a key after a successful attempt. */
  reset(key: string): void {
    this.entries.delete(key);
  }

  /** Forget entries that are no longer locked and have been idle for a full backoff window. */
  private prune(now: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.lockedUntil <= now && now - entry.lastFailureAt >= this.maxLockoutMs) {
        this.entries.delete(key);
      }
    }
  }

  /** Drop idle entries first, then the least recently failed, to keep memory bounded. */
  private ensureCapacity(now: number): void {
    if (this.entries.size <= this.maxKeys) return;
    this.prune(now);
    while (this.entries.size > this.maxKeys) {
      const victim = this.evictionCandidate(now);
      if (victim === undefined) break;
      this.entries.delete(victim);
    }
  }

  /**
   * Prefer an unlocked entry (oldest failure first); only when every entry is
   * locked drop the least recently failed, then the soonest-expiring one, so a
   * live lockout is never discarded while an idle key could go instead.
   */
  private evictionCandidate(now: number): string | undefined {
    let unlocked: string | undefined;
    let unlockedLast = Number.POSITIVE_INFINITY;
    let locked: string | undefined;
    let lockedLast = Number.POSITIVE_INFINITY;
    let lockedUntil = Number.POSITIVE_INFINITY;
    for (const [key, entry] of this.entries) {
      if (entry.lockedUntil > now) {
        if (entry.lastFailureAt < lockedLast ||
            (entry.lastFailureAt === lockedLast && entry.lockedUntil < lockedUntil)) {
          locked = key;
          lockedLast = entry.lastFailureAt;
          lockedUntil = entry.lockedUntil;
        }
      } else if (entry.lastFailureAt < unlockedLast) {
        unlocked = key;
        unlockedLast = entry.lastFailureAt;
      }
    }
    return unlocked ?? locked;
  }
}
