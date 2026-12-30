/**
 * Extract platform timestamp from raw payload.
 * Returns null when no timestamp can be extracted (caller decides what to do).
 */
export function extractPlatformTimestamp(
  rawPayload: Record<string, unknown> | undefined,
  _fallback: number,
): Date | null {
  if (!rawPayload?.messageTimestamp) return null;

  const ts = rawPayload.messageTimestamp;
  let tsNum: number | null = null;

  if (typeof ts === 'number') {
    tsNum = ts;
  } else if (typeof ts === 'string') {
    tsNum = Number(ts);
  } else if (typeof ts === 'object' && ts !== null && 'low' in ts) {
    // Protobuf Long format: { low: number, high: number, unsigned: boolean }
    // Use unsigned right-shift (>>> 0) to treat both halves as uint32 before combining,
    // so timestamps after 2038 (where low bit 31 is set) reconstruct correctly.
    const lo = (ts as { low: number; high?: number }).low >>> 0;
    const hi = ((ts as { low: number; high?: number }).high ?? 0) >>> 0;
    tsNum = hi * 0x100000000 + lo;
  }

  if (!tsNum || Number.isNaN(tsNum)) return null;

  // WhatsApp timestamps are in seconds, convert to milliseconds
  return new Date(tsNum < 1e12 ? tsNum * 1000 : tsNum);
}
