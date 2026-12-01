#!/usr/bin/env bun
/**
 * Omni's release lane: which Omni each update channel points at, and where each of its assets is,
 * without npm. Every release (stable and dev) updates one signed manifest on the rolling
 * `omni-lane` release:
 *
 *   https://github.com/automagik-si/omni/releases/download/omni-lane/channels.json
 *   https://github.com/automagik-si/omni/releases/download/omni-lane/channels.json.sig
 *
 * Consumers (install.sh, `omni update`, the server's update check, `omni install --sandbox`, the
 * channels plugin) read only these `releases/download` URLs, never api.github.com, whose
 * anonymous limit is 60 requests an hour.
 *
 * It is signed like the plugin lane (scripts/plugin-lane.ts): ed25519 over the exact bytes of
 * channels.json, detached, base64, with the same key (`omni-2026-10`, plugin-lane/keys.json, its
 * private half the PLUGIN_LANE_KEY Actions secret). `channels.latest` is the newest stable
 * release, `channels.next` the newest release of any channel. `releases` lists the newest
 * releases first (at most MAX_RELEASES, always including the ones the channels name), each with
 * the sha256 and URL of every asset: the `npm pack` tarball (`package`) and the four compiled
 * binaries. A release's bytes never change once listed: a re-run that finds other digests fails.
 *
 *   bun scripts/release-channels.ts manifest <release.json> <stable|dev> <commit> <issuedAt> [<previous.json> <previous.sig>]
 *       print channels.json for the GitHub release in release.json (gh api …/releases/tags/v<v>)
 *   bun scripts/release-channels.ts sign <channels.json>      print its signature (the key in PLUGIN_LANE_KEY, PEM)
 *   bun scripts/release-channels.ts verify <channels.json> <channels.json.sig>   check it against plugin-lane/keys.json
 */
import { createPublicKey, verify as verifyBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { KEY_ID, readKeys, sequenceOf, signLane } from './plugin-lane';

export const OMNI_LANE_RELEASE = 'omni-lane';
export const CHANNELS_FILE = 'channels.json';
export const SCHEMA_VERSION = 1;
export const KIND = 'omni-channels';
/** How many releases the manifest keeps, newest first (plus whatever a channel still names). */
export const MAX_RELEASES = 100;
export const PLATFORMS = ['linux-x64-glibc', 'linux-x64-musl', 'linux-arm64', 'darwin-arm64'] as const;
export type Platform = (typeof PLATFORMS)[number];

const VERSION = /^2\.\d{6}\.\d+$/;
const SHA256 = /^[0-9a-f]{64}$/;

const AssetSchema = z
  .object({
    name: z.string().min(1),
    url: z.string().url(),
    sha256: z.string().regex(SHA256),
    size: z.number().int().positive(),
    /** cosign keyless bundle (identity: sign-attest.yml@refs/tags/v<version>). */
    bundle: z.string().url(),
    /** GitHub-native build provenance (Sigstore bundle). */
    provenance: z.string().url(),
  })
  .strict();
export type ChannelAsset = z.infer<typeof AssetSchema>;

const ReleaseSchema = z
  .object({
    version: z.string().regex(VERSION),
    channel: z.enum(['stable', 'dev']),
    commit: z.string().regex(/^[0-9a-f]{40}$/),
    publishedAt: z.string().datetime(),
    /** `npm pack` of packages/cli: what `bun add -g <file>` and the sandbox runtime install. */
    package: AssetSchema,
    binaries: z
      .object(Object.fromEntries(PLATFORMS.map((p) => [p, AssetSchema])) as Record<Platform, typeof AssetSchema>)
      .strict(),
  })
  .strict();
export type ChannelRelease = z.infer<typeof ReleaseSchema>;

export const ChannelsSchema = z
  .object({
    schemaVersion: z.literal(SCHEMA_VERSION),
    publisher: z.literal('omni'),
    kind: z.literal(KIND),
    keyId: z.string().min(1),
    /** Monotonic across issues: a consumer refuses a manifest older than the last it took. */
    sequence: z.number().int().positive(),
    issuedAt: z.string().datetime(),
    repository: z.string().url(),
    channels: z
      .object({ latest: z.string().regex(VERSION).optional(), next: z.string().regex(VERSION).optional() })
      .strict(),
    releases: z.array(ReleaseSchema),
  })
  .strict()
  .superRefine((manifest, ctx) => {
    const versions = new Set(manifest.releases.map((r) => r.version));
    if (versions.size !== manifest.releases.length)
      ctx.addIssue({ code: 'custom', message: 'a release is listed twice' });
    for (const channel of ['latest', 'next'] as const) {
      const version = manifest.channels[channel];
      if (version && !versions.has(version))
        ctx.addIssue({ code: 'custom', message: `channel ${channel} names ${version}, which is not listed` });
    }
    const latest = manifest.channels.latest && manifest.releases.find((r) => r.version === manifest.channels.latest);
    if (latest && latest.channel !== 'stable') ctx.addIssue({ code: 'custom', message: 'latest names a dev release' });
  });
export type Channels = z.infer<typeof ChannelsSchema>;

/** The GitHub release fields this reads (gh api repos/<repo>/releases/tags/v<version>). */
const GitHubReleaseSchema = z.object({
  tag_name: z.string(),
  draft: z.boolean(),
  prerelease: z.boolean(),
  published_at: z.string().datetime().nullable(),
  assets: z.array(
    z.object({
      name: z.string(),
      size: z.number().int(),
      digest: z.string().nullable().optional(),
      browser_download_url: z.string().url(),
    }),
  ),
});

export const packageAssetName = (version: string) => `automagik-omni-${version}.tgz`;
export const binaryAssetName = (version: string, platform: Platform) => `omni-${version}-${platform}.tar.gz`;

/** Newer by Omni's order (2.YYMMDD.N), the order the plugin lane signs. */
export const isNewer = (a: string, b: string | undefined) => !b || sequenceOf(a) > sequenceOf(b);

function assetOf(release: z.infer<typeof GitHubReleaseSchema>, name: string, downloads: string): ChannelAsset {
  const byName = new Map(release.assets.map((asset) => [asset.name, asset]));
  const asset = byName.get(name);
  if (!asset) throw new Error(`${release.tag_name} has no asset ${name}`);
  for (const suffix of ['.bundle', '.provenance.json']) {
    if (!byName.has(`${name}${suffix}`)) throw new Error(`${release.tag_name} has no asset ${name}${suffix}`);
  }
  const digest = /^sha256:([0-9a-f]{64})$/.exec(asset.digest ?? '');
  if (!digest) throw new Error(`${name} carries no sha256 digest`);
  const url = `${downloads}${name}`;
  // GitHub may still answer with the repository's old name; the path must be this asset's.
  if (!asset.browser_download_url.endsWith(`/releases/download/${release.tag_name}/${name}`))
    throw new Error(`${name} downloads from ${asset.browser_download_url}, not ${url}`);
  return {
    name,
    url,
    sha256: digest[1] as string,
    size: asset.size,
    bundle: `${url}.bundle`,
    provenance: `${url}.provenance.json`,
  };
}

/** The manifest entry for one published GitHub release. */
export function releaseEntry(
  json: unknown,
  { channel, commit, repository }: { channel: 'stable' | 'dev'; commit: string; repository: string },
): ChannelRelease {
  const release = GitHubReleaseSchema.parse(json);
  const version = release.tag_name.replace(/^v/, '');
  if (!VERSION.test(version) || release.tag_name !== `v${version}`)
    throw new Error(`not an Omni release tag: ${release.tag_name}`);
  if (release.draft || !release.published_at) throw new Error(`${release.tag_name} is not published`);
  if (release.prerelease !== (channel === 'dev'))
    throw new Error(
      `${release.tag_name} is ${release.prerelease ? 'a prerelease' : 'a release'}, not a ${channel} one`,
    );
  const downloads = `${repository}/releases/download/${release.tag_name}/`;
  return ReleaseSchema.parse({
    version,
    channel,
    commit,
    publishedAt: release.published_at,
    package: assetOf(release, packageAssetName(version), downloads),
    binaries: Object.fromEntries(PLATFORMS.map((p) => [p, assetOf(release, binaryAssetName(version, p), downloads)])),
  });
}

/**
 * channels.json after `entry` is published: stable moves `latest` and `next` forward, dev only
 * `next`; neither moves a channel back (a re-run of an older release only lists it again).
 */
export function manifest(
  entry: ChannelRelease,
  { issuedAt, repository, previous }: { issuedAt: string; repository: string; previous?: Channels | null },
): Channels {
  const kept = previous?.releases ?? [];
  const before = kept.find((r) => r.version === entry.version);
  if (before && JSON.stringify(before) !== JSON.stringify({ ...entry, publishedAt: before.publishedAt })) {
    throw new Error(`${entry.version} is already listed with other assets or commit; a release's bytes never change`);
  }
  const channels = { ...(previous?.channels ?? {}) };
  if (entry.channel === 'stable' && isNewer(entry.version, channels.latest)) channels.latest = entry.version;
  if (isNewer(entry.version, channels.next)) channels.next = entry.version;
  const all = [before ?? entry, ...kept.filter((r) => r.version !== entry.version)].sort(
    (a, b) => sequenceOf(b.version) - sequenceOf(a.version),
  );
  const named = new Set([channels.latest, channels.next].filter(Boolean));
  const releases = all.filter((r, index) => index < MAX_RELEASES || named.has(r.version));
  return ChannelsSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    publisher: 'omni',
    kind: KIND,
    keyId: KEY_ID,
    sequence: (previous?.sequence ?? 0) + 1,
    issuedAt,
    repository,
    channels,
    releases,
  });
}

/** The manifest in `bytes` when `signature` is one of `keys`' over exactly them. */
export function verifyChannels(
  bytes: Buffer,
  signature: string,
  keys: { keyId: string; publicKey: string }[],
): Channels {
  const raw = JSON.parse(bytes.toString('utf8')) as { keyId?: unknown };
  const key = keys.find((entry) => entry.keyId === raw.keyId);
  if (!key) throw new Error(`channels: no key ${String(raw.keyId)}`);
  if (!verifyBytes(null, bytes, createPublicKey(key.publicKey), Buffer.from(signature.trim(), 'base64')))
    throw new Error('channels: the signature does not match');
  return ChannelsSchema.parse(raw);
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  const repository = `https://github.com/${process.env.GITHUB_REPOSITORY || 'automagik-si/omni'}`;
  if (command === 'manifest' && (args.length === 4 || args.length === 6)) {
    const [releaseFile, channel, commit, issuedAt, previousFile, previousSig] = args as string[];
    if (channel !== 'stable' && channel !== 'dev') throw new Error(`channel must be stable or dev, not ${channel}`);
    const previous =
      previousFile && previousSig
        ? verifyChannels(readFileSync(previousFile), readFileSync(previousSig, 'utf8'), readKeys())
        : null;
    const entry = releaseEntry(JSON.parse(readFileSync(releaseFile as string, 'utf8')), {
      channel,
      commit: commit as string,
      repository,
    });
    console.log(JSON.stringify(manifest(entry, { issuedAt: issuedAt as string, repository, previous }), null, 2));
  } else if (command === 'sign' && args.length === 1) {
    const key = process.env.PLUGIN_LANE_KEY;
    if (!key) throw new Error('PLUGIN_LANE_KEY is not set');
    console.log(signLane(readFileSync(args[0] as string), key));
  } else if (command === 'verify' && args.length === 2) {
    const channels = verifyChannels(
      readFileSync(args[0] as string),
      readFileSync(args[1] as string, 'utf8'),
      readKeys(),
    );
    console.log(
      `channels (sequence ${channels.sequence}): latest ${channels.channels.latest ?? '-'}, next ${channels.channels.next ?? '-'}, signed by ${channels.keyId}`,
    );
  } else {
    console.error(
      'usage: bun scripts/release-channels.ts manifest <release.json> <stable|dev> <commit> <issuedAt> [<previous.json> <previous.sig>] | sign <channels.json> | verify <channels.json> <sig>',
    );
    process.exit(2);
  }
}
