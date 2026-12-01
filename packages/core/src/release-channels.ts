/**
 * Omni's release lane, read side: which Omni each update channel points at, and the sha256 and
 * download URL of every asset of each listed release, so Omni installs and updates without the
 * npm registry. The manifest is written by Omni's own release workflow (release.yml `omni-lane`,
 * scripts/release-channels.ts, omni-lane/README.md) and signed like the plugin lane: ed25519 over
 * the exact bytes of channels.json, detached, base64, key `omni-2026-10` (plugin-lane/keys.json).
 *
 * Only `releases/download` URLs are read, never api.github.com, whose anonymous limit is 60
 * requests an hour per IP. Every function here takes its `fetch`, so tests run no network.
 */

import { createPublicKey, verify as verifyBytes } from 'node:crypto';
import { z } from 'zod';

/** The signed manifest; its signature is the same URL with `.sig`. */
export const OMNI_RELEASE_CHANNELS_URL =
  'https://github.com/automagik-si/omni/releases/download/omni-lane/channels.json';

/** Omni's release-lane public keys (plugin-lane/keys.json), pinned here. */
export const OMNI_RELEASE_KEYS: readonly { keyId: string; publicKey: string }[] = [
  {
    keyId: 'omni-2026-10',
    publicKey:
      '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAa1ZDA6O54kba66SFR536+hIOGhiDZQZZRuvGKEkqh5w=\n-----END PUBLIC KEY-----\n',
  },
];

export const OMNI_RELEASE_PLATFORMS = ['linux-x64-glibc', 'linux-x64-musl', 'linux-arm64', 'darwin-arm64'] as const;
export type OmniReleasePlatform = (typeof OMNI_RELEASE_PLATFORMS)[number];
export type OmniReleaseChannel = 'latest' | 'next';

const VERSION = /^\d+\.\d{6}\.\d+$/;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;

const AssetSchema = z.object({
  name: z.string().min(1),
  url: z.string().url(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  size: z.number().int().positive(),
  bundle: z.string().url(),
  provenance: z.string().url(),
});
export type OmniReleaseAsset = z.infer<typeof AssetSchema>;

const ReleaseSchema = z.object({
  version: z.string().regex(VERSION),
  channel: z.enum(['stable', 'dev']),
  commit: z.string(),
  publishedAt: z.string(),
  package: AssetSchema,
  binaries: z.record(z.string(), AssetSchema),
});
export type OmniRelease = z.infer<typeof ReleaseSchema>;

const ChannelsSchema = z.object({
  schemaVersion: z.literal(1),
  publisher: z.literal('omni'),
  kind: z.literal('omni-channels'),
  keyId: z.string(),
  sequence: z.number().int().positive(),
  issuedAt: z.string(),
  repository: z.string(),
  channels: z.object({ latest: z.string().regex(VERSION).optional(), next: z.string().regex(VERSION).optional() }),
  releases: z.array(ReleaseSchema),
});
export type OmniReleaseChannels = z.infer<typeof ChannelsSchema>;

/**
 * `unreachable`: the lane could not be read (HTTP error, a published lane not there yet); callers
 * fall back quietly. `invalid`: it was read but does not verify or is not a release lane; callers
 * still fall back, but say so, since that is either a key rotation or tampering.
 */
export class ReleaseChannelsError extends Error {
  override name = 'ReleaseChannelsError';
  constructor(
    message: string,
    readonly kind: 'unreachable' | 'invalid' = 'invalid',
  ) {
    super(message);
  }
}

/** The manifest in `bytes` when `signature` is one of `keys`' over exactly those bytes. */
export function verifyReleaseChannels(
  bytes: Uint8Array,
  signature: string,
  keys: readonly { keyId: string; publicKey: string }[] = OMNI_RELEASE_KEYS,
): OmniReleaseChannels {
  // The signature first, over the exact bytes; only then is anything in them read.
  const signed = Buffer.from(signature.trim(), 'base64');
  const key = keys.find((entry) => {
    try {
      return verifyBytes(null, bytes, createPublicKey(entry.publicKey), signed);
    } catch {
      return false;
    }
  });
  if (!key) throw new ReleaseChannelsError('channels.json does not match its signature');
  let raw: { keyId?: unknown };
  try {
    raw = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    throw new ReleaseChannelsError('channels.json is not JSON');
  }
  if (raw?.keyId !== key.keyId)
    throw new ReleaseChannelsError(`channels.json names key ${String(raw?.keyId)}, not ${key.keyId}`);
  const parsed = ChannelsSchema.safeParse(raw);
  if (!parsed.success) throw new ReleaseChannelsError(`channels.json is not a release lane: ${parsed.error.message}`);
  return parsed.data;
}

export type ReleaseFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface FetchReleaseChannelsOptions {
  fetch?: ReleaseFetch;
  /** Defaults to OMNI_RELEASE_CHANNELS_URL (env OMNI_RELEASE_CHANNELS_URL overrides it for mirrors and tests). */
  url?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  keys?: readonly { keyId: string; publicKey: string }[];
}

/** The manifest URL to read: OMNI_RELEASE_CHANNELS_URL when it is https (or loopback http), else Omni's own. */
export function releaseChannelsUrl(env: Record<string, string | undefined> = process.env): string {
  const override = env.OMNI_RELEASE_CHANNELS_URL?.trim();
  if (override) {
    try {
      const url = new URL(override);
      const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
      if (url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) return url.href;
    } catch {
      // not a URL: Omni's own
    }
  }
  return OMNI_RELEASE_CHANNELS_URL;
}

async function readCapped(response: Response, limit: number): Promise<Uint8Array> {
  const length = Number(response.headers.get('content-length') ?? '0');
  if (length > limit) throw new ReleaseChannelsError('channels.json is larger than expected');
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > limit) throw new ReleaseChannelsError('channels.json is larger than expected');
  return bytes;
}

/** Downloads channels.json and its signature and returns the verified manifest; throws on any failure. */
export async function fetchReleaseChannels(options: FetchReleaseChannelsOptions = {}): Promise<OmniReleaseChannels> {
  const fetchImpl: ReleaseFetch = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const url = options.url ?? releaseChannelsUrl(options.env);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const get = async (target: string) => {
    const response = await fetchImpl(target, { signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
    if (!response.ok) throw new ReleaseChannelsError(`${target} answered HTTP ${response.status}`, 'unreachable');
    return readCapped(response, MAX_MANIFEST_BYTES);
  };
  const [bytes, signature] = await Promise.all([get(url), get(`${url}.sig`)]);
  return verifyReleaseChannels(bytes, Buffer.from(signature).toString('utf8'), options.keys);
}

/** The listed release of `version`, or null when the manifest does not list it. */
export function releaseOf(channels: OmniReleaseChannels, version: string): OmniRelease | null {
  return channels.releases.find((release) => release.version === version) ?? null;
}

/** The release a channel points at now, or null when the channel names none. */
export function channelRelease(channels: OmniReleaseChannels, channel: OmniReleaseChannel): OmniRelease | null {
  const version = channels.channels[channel];
  return version ? releaseOf(channels, version) : null;
}

/** Omni's version order (2.YYMMDD.N, each part a number): negative when a < b. */
export function compareOmniVersions(a: string, b: string): number {
  const pa = a.split(/[.+-]/).slice(0, 3).map(Number);
  const pb = b.split(/[.+-]/).slice(0, 3).map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}
