/**
 * Loopback check for a socket peer address (omni-F9, `/_internal/health`).
 *
 * The contract admits exactly three ranges: `127.0.0.0/8`, `::1`, and the
 * IPv4-mapped loopback range `::ffff:127.0.0.0/104`. A peer address can reach us
 * in more than one spelling of the same range (`::ffff:127.0.0.1`,
 * `::ffff:7f00:1`, `0:0:0:0:0:ffff:7f00:1`, upper case, zero-padded groups,
 * `0:0:0:0:0:0:0:1`, …), so the address is parsed into its 16 bytes and the
 * ranges are tested on bytes — never on string prefixes.
 *
 * Deliberately NOT loopback: IPv4-compatible `::127.0.0.1` (deprecated, not in
 * the contract), IPv4-translated `::ffff:0:127.0.0.1`, NAT64 `64:ff9b::…`, the
 * unspecified address `::`, and anything with a zone id (`::1%lo0`) or a
 * non-canonical IPv4 literal (`127.1`, `0177.0.0.1`, `127.0.0.01`).
 */

const IPV4_OCTET = /^(0|[1-9]\d{0,2})$/;
const HEX_GROUP = /^[0-9a-f]{1,4}$/;

function parseIpv4(text: string): number[] | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!IPV4_OCTET.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return octets;
}

/** Parse the groups on one side of `::` into 16-bit words (a trailing dotted quad counts as two). */
function parseIpv6Words(side: string, allowIpv4Tail: boolean): number[] | null {
  if (side === '') return [];
  const groups = side.split(':');
  const words: number[] = [];
  for (const [index, group] of groups.entries()) {
    const isLast = index === groups.length - 1;
    if (isLast && allowIpv4Tail && group.includes('.')) {
      const octets = parseIpv4(group);
      if (!octets) return null;
      words.push(
        ((octets[0] as number) << 8) | (octets[1] as number),
        ((octets[2] as number) << 8) | (octets[3] as number),
      );
      continue;
    }
    if (!HEX_GROUP.test(group)) return null;
    words.push(Number.parseInt(group, 16));
  }
  return words;
}

/**
 * Parse an IP literal into 16 bytes; a dotted-quad IPv4 address becomes its
 * IPv4-mapped IPv6 form (`::ffff:a.b.c.d`). Returns null for anything that is not
 * a plain, canonical-enough literal.
 */
export function ipToBytes(raw: string): Uint8Array | null {
  const text = raw.trim().toLowerCase();
  if (text === '' || text.length > 45 || text.includes('%')) return null;

  const ipv4 = parseIpv4(text);
  if (ipv4) {
    return Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, ...ipv4]);
  }
  if (!text.includes(':')) return null;

  const halves = text.split('::');
  if (halves.length > 2) return null;
  let words: number[];
  if (halves.length === 2) {
    const head = parseIpv6Words(halves[0] as string, false);
    const tail = parseIpv6Words(halves[1] as string, true);
    if (!head || !tail) return null;
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null;
    words = [...head, ...new Array<number>(missing).fill(0), ...tail];
  } else {
    const all = parseIpv6Words(text, true);
    if (!all || all.length !== 8) return null;
    words = all;
  }

  const bytes = new Uint8Array(16);
  for (const [index, word] of words.entries()) {
    bytes[index * 2] = word >> 8;
    bytes[index * 2 + 1] = word & 0xff;
  }
  return bytes;
}

/** True for `127.0.0.0/8`, `::1`, and `::ffff:127.0.0.0/104`, in any textual form. */
export function isLoopbackAddress(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const bytes = ipToBytes(raw);
  if (!bytes) return false;

  const firstTenZero = bytes.subarray(0, 10).every((byte) => byte === 0);
  // IPv4 (normalized to mapped) or IPv4-mapped IPv6: ::ffff:127.x.y.z
  if (firstTenZero && bytes[10] === 0xff && bytes[11] === 0xff) {
    return bytes[12] === 127;
  }
  // ::1
  return bytes.subarray(0, 15).every((byte) => byte === 0) && bytes[15] === 1;
}
