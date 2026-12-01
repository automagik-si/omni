/**
 * Omni's own package, from its GitHub release instead of the npm registry.
 *
 * Each release carries `automagik-omni-<v>.tgz`, the same `npm pack` npm published, and the
 * signed release lane (`@omni/core/release-channels`) lists its sha256 and URL. This module reads
 * the lane, downloads the package into a folder, checks its sha256 against the signed manifest
 * and only then gives its path: what `bun add -g <file>` (omni update, install.sh) and the
 * sandbox runtime (`omni install --sandbox`) install. A package already in the folder is reused
 * when it still matches the digest recorded beside it, so nothing is downloaded twice.
 *
 * `null` means "not on the lane" (an older release, or the lane could not be read): callers keep
 * the npm route they had, so nothing that works today stops. A download that does not match the
 * signed digest is an error, never a fallback.
 */

import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  type OmniRelease,
  type OmniReleaseChannel,
  type OmniReleaseChannels,
  ReleaseChannelsError,
  type ReleaseFetch,
  channelRelease,
  fetchReleaseChannels,
  releaseOf,
} from '@omni/core/release-channels';

const MAX_PACKAGE_BYTES = 256 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
const VERSION = /^\d+\.\d{6}\.\d+$/;

export class ReleasePackageError extends Error {
  override name = 'ReleasePackageError';
}

export interface ReleaseAssetDeps {
  fetch?: ReleaseFetch;
  env?: Record<string, string | undefined>;
  /** A manifest already read (one read per command). */
  channels?: OmniReleaseChannels;
}

const releasePackageName = (version: string) => `automagik-omni-${version}.tgz`;

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/**
 * The verified lane, or null when it cannot be read or does not verify (callers fall back).
 * `problem` says why a lane that was read was refused (a key rotation, or tampering), so the
 * caller can say so; an unreachable lane has none.
 */
async function readReleaseLane(
  deps: ReleaseAssetDeps = {},
): Promise<{ channels: OmniReleaseChannels | null; problem: string | null }> {
  if (deps.channels) return { channels: deps.channels, problem: null };
  try {
    return { channels: await fetchReleaseChannels({ fetch: deps.fetch, env: deps.env ?? process.env }), problem: null };
  } catch (error) {
    const invalid = error instanceof ReleaseChannelsError && error.kind === 'invalid';
    return { channels: null, problem: invalid ? error.message : null };
  }
}

async function readReleaseChannels(deps: ReleaseAssetDeps = {}): Promise<OmniReleaseChannels | null> {
  return (await readReleaseLane(deps)).channels;
}

/**
 * The release a channel points at now on the lane (and the lane it came from, so the package is
 * taken from the same read), or null when the lane says nothing; `problem` as in readReleaseLane.
 */
export async function channelReleaseOf(
  channel: OmniReleaseChannel,
  deps: ReleaseAssetDeps = {},
): Promise<{ release: OmniRelease | null; channels: OmniReleaseChannels | null; problem: string | null }> {
  const { channels, problem } = await readReleaseLane(deps);
  return { release: channels ? channelRelease(channels, channel) : null, channels, problem };
}

/** A package already in `dir` whose bytes still match the digest written beside it. */
function keptPackage(dir: string, version: string): { path: string; sha256: string } | null {
  const path = join(dir, releasePackageName(version));
  try {
    const recorded = readFileSync(`${path}.sha256`, 'utf8').trim().split(/\s+/)[0] ?? '';
    if (!/^[0-9a-f]{64}$/.test(recorded) || !existsSync(path)) return null;
    return sha256(readFileSync(path)) === recorded ? { path, sha256: recorded } : null;
  } catch {
    return null;
  }
}

/**
 * The verified package of `version` in `dir`: kept, or downloaded from the release lane. Null
 * when the lane does not list `version` or cannot be read. Throws when a download does not match.
 */
export async function ensureReleasePackage(
  version: string,
  dir: string,
  deps: ReleaseAssetDeps = {},
): Promise<{ path: string; sha256: string; downloaded: boolean } | null> {
  if (!VERSION.test(version)) return null;
  const kept = keptPackage(dir, version);
  if (kept) return { ...kept, downloaded: false };
  const channels = await readReleaseChannels(deps);
  const release = channels ? releaseOf(channels, version) : null;
  if (!release) return null;
  const asset = release.package;
  if (asset.name !== releasePackageName(version)) {
    throw new ReleasePackageError(`The release lane names ${asset.name} for ${version}`);
  }
  const fetchImpl: ReleaseFetch = deps.fetch ?? ((url, init) => globalThis.fetch(url, init));
  let bytes: Uint8Array;
  try {
    const response = await fetchImpl(asset.url, {
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      redirect: 'follow',
    });
    if (!response.ok) throw new ReleasePackageError(`${asset.url} answered HTTP ${response.status}`);
    const length = Number(response.headers.get('content-length') ?? '0');
    if (length > MAX_PACKAGE_BYTES || (length > 0 && length !== asset.size)) {
      throw new ReleasePackageError(`${asset.name} is ${length} bytes; the release lane says ${asset.size}`);
    }
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    if (error instanceof ReleasePackageError) throw error;
    throw new ReleasePackageError(
      `Could not download ${asset.url}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (bytes.byteLength > MAX_PACKAGE_BYTES || bytes.byteLength !== asset.size) {
    throw new ReleasePackageError(`${asset.name} is ${bytes.byteLength} bytes; the release lane says ${asset.size}`);
  }
  const actual = sha256(bytes);
  if (actual !== asset.sha256) {
    throw new ReleasePackageError(
      `${asset.name} does not match the signed release lane (sha256 ${actual}); nothing was installed`,
    );
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, asset.name);
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, bytes, { mode: 0o600 });
  renameSync(temp, path);
  writeFileSync(`${path}.sha256`, `${actual}  ${asset.name}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return { path, sha256: actual, downloaded: true };
}

/** Removes kept packages in `dir` other than the versions in `keep`. Never throws. */
export function pruneReleasePackages(dir: string, keep: readonly string[]): void {
  const wanted = new Set(keep.flatMap((v) => [releasePackageName(v), `${releasePackageName(v)}.sha256`]));
  try {
    for (const name of readdirSync(dir)) {
      if (/^automagik-omni-\d+\.\d{6}\.\d+\.tgz(?:\.sha256)?$/.test(name) && !wanted.has(name)) {
        rmSync(join(dir, name), { force: true });
      }
    }
  } catch {
    // nothing to prune
  }
}
