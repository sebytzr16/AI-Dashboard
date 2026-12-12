import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Constant-time comparison of two candidate secrets.
 *
 * Both inputs are hashed to a fixed 32-byte digest first, so mismatched lengths
 * cannot throw or short-circuit and the comparison time does not depend on the
 * supplied value.
 */
export function constantTimeEqual(left: string, right: string): boolean {
  const a = createHash('sha256').update(left, 'utf8').digest();
  const b = createHash('sha256').update(right, 'utf8').digest();
  return timingSafeEqual(a, b);
}
