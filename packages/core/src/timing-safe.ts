import { timingSafeEqual } from 'node:crypto';

/**
 * Constant-time string comparison using UTF-8 byte buffers.
 */
export function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}
