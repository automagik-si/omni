import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { KEY_ID, readKeys, signLane } from './plugin-lane';
import {
  type Channels,
  MAX_RELEASES,
  PLATFORMS,
  binaryAssetName,
  manifest,
  packageAssetName,
  releaseEntry,
  verifyChannels,
} from './release-channels';

const REPO = 'https://github.com/automagik-si/omni';
const COMMIT = 'b'.repeat(40);
const ISSUED = '2026-12-01T12:00:00Z';

const hex = (seed: string) => seed.repeat(64).slice(0, 64);

/** What `gh api repos/automagik-si/omni/releases/tags/v<version>` answers, trimmed. */
function githubRelease(version: string, { prerelease = false, seed = 'a', drop = '' } = {}) {
  const names = [packageAssetName(version), ...PLATFORMS.map((p) => binaryAssetName(version, p))];
  const assets = names
    .flatMap((name) => [name, `${name}.bundle`, `${name}.provenance.json`])
    .filter((name) => name !== drop)
    .map((name, index) => ({
      name,
      size: 1000 + index,
      digest: `sha256:${hex(seed)}`,
      browser_download_url: `https://github.com/automagik-si/omni/releases/download/v${version}/${name}`,
    }));
  return { tag_name: `v${version}`, draft: false, prerelease, published_at: '2026-12-01T11:00:00Z', assets };
}

const stable = (version: string, seed = 'a') =>
  releaseEntry(githubRelease(version, { seed }), { channel: 'stable', commit: COMMIT, repository: REPO });
const dev = (version: string) =>
  releaseEntry(githubRelease(version, { prerelease: true }), { channel: 'dev', commit: COMMIT, repository: REPO });

describe('release-channels', () => {
  test('lists the package and every binary of a release, with digests and releases/download URLs', () => {
    const entry = stable('2.261201.13');
    expect(entry.package).toEqual({
      name: 'automagik-omni-2.261201.13.tgz',
      url: `${REPO}/releases/download/v2.261201.13/automagik-omni-2.261201.13.tgz`,
      sha256: hex('a'),
      size: 1000,
      bundle: `${REPO}/releases/download/v2.261201.13/automagik-omni-2.261201.13.tgz.bundle`,
      provenance: `${REPO}/releases/download/v2.261201.13/automagik-omni-2.261201.13.tgz.provenance.json`,
    });
    expect(Object.keys(entry.binaries)).toEqual([...PLATFORMS]);
    expect(entry.binaries['linux-x64-glibc'].url).toBe(
      `${REPO}/releases/download/v2.261201.13/omni-2.261201.13-linux-x64-glibc.tar.gz`,
    );
    for (const asset of [entry.package, ...Object.values(entry.binaries)])
      expect(asset.url).not.toContain('api.github.com');
  });

  test('refuses a release without the package, a signature bundle, a digest, or of the other channel', () => {
    for (const drop of [
      'automagik-omni-2.261201.13.tgz',
      'automagik-omni-2.261201.13.tgz.bundle',
      'omni-2.261201.13-darwin-arm64.tar.gz.provenance.json',
    ]) {
      expect(() =>
        releaseEntry(githubRelease('2.261201.13', { drop }), { channel: 'stable', commit: COMMIT, repository: REPO }),
      ).toThrow(/has no asset/);
    }
    const undigested = githubRelease('2.261201.13');
    (undigested.assets[0] as { digest: string | null }).digest = null;
    expect(() => releaseEntry(undigested, { channel: 'stable', commit: COMMIT, repository: REPO })).toThrow(/sha256/);
    expect(() =>
      releaseEntry(githubRelease('2.261201.13', { prerelease: true }), {
        channel: 'stable',
        commit: COMMIT,
        repository: REPO,
      }),
    ).toThrow(/prerelease/);
    expect(() =>
      releaseEntry(
        { ...githubRelease('2.261201.13'), draft: true },
        { channel: 'stable', commit: COMMIT, repository: REPO },
      ),
    ).toThrow(/not published/);
  });

  test('stable moves latest and next forward, dev only next, and neither moves back', () => {
    const first = manifest(stable('2.261201.13'), { issuedAt: ISSUED, repository: REPO });
    expect(first.channels).toEqual({ latest: '2.261201.13', next: '2.261201.13' });
    expect(first).toMatchObject({
      schemaVersion: 1,
      publisher: 'omni',
      kind: 'omni-channels',
      keyId: KEY_ID,
      sequence: 1,
    });

    const withDev = manifest(dev('2.261202.4'), { issuedAt: ISSUED, repository: REPO, previous: first });
    expect(withDev.channels).toEqual({ latest: '2.261201.13', next: '2.261202.4' });
    expect(withDev.sequence).toBe(2);
    expect(withDev.releases.map((r) => r.version)).toEqual(['2.261202.4', '2.261201.13']);

    const olderStable = manifest(stable('2.261201.9'), { issuedAt: ISSUED, repository: REPO, previous: withDev });
    expect(olderStable.channels).toEqual({ latest: '2.261201.13', next: '2.261202.4' });
    expect(olderStable.releases.map((r) => r.version)).toEqual(['2.261202.4', '2.261201.13', '2.261201.9']);

    const newerStable = manifest(stable('2.261203.2'), { issuedAt: ISSUED, repository: REPO, previous: olderStable });
    expect(newerStable.channels).toEqual({ latest: '2.261203.2', next: '2.261203.2' });
  });

  test('a re-run lists the release once, and never with other bytes', () => {
    const first = manifest(stable('2.261201.13'), { issuedAt: ISSUED, repository: REPO });
    const again = manifest(stable('2.261201.13'), { issuedAt: ISSUED, repository: REPO, previous: first });
    expect(again.releases).toHaveLength(1);
    expect(again.sequence).toBe(2);
    expect(() => manifest(stable('2.261201.13', 'c'), { issuedAt: ISSUED, repository: REPO, previous: first })).toThrow(
      /never change/,
    );
  });

  test(`keeps the newest ${MAX_RELEASES} releases and whatever a channel names`, () => {
    let channels: Channels | null = manifest(stable('2.261101.1'), { issuedAt: ISSUED, repository: REPO });
    for (let n = 1; n <= MAX_RELEASES + 5; n++) {
      channels = manifest(dev(`2.261102.${n}`), { issuedAt: ISSUED, repository: REPO, previous: channels });
    }
    expect(channels.releases).toHaveLength(MAX_RELEASES + 1);
    expect(channels.channels.latest).toBe('2.261101.1');
    expect(channels.releases.at(-1)?.version).toBe('2.261101.1');
    expect(channels.releases[0]?.version).toBe(`2.261102.${MAX_RELEASES + 5}`);
  });

  test('is signed like the plugin lane, over its exact bytes', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const keys = [{ keyId: KEY_ID, publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString() }];
    const bytes = Buffer.from(
      JSON.stringify(manifest(stable('2.261201.13'), { issuedAt: ISSUED, repository: REPO }), null, 2),
    );
    const signature = signLane(bytes, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
    expect(verifyChannels(bytes, signature, keys).channels.latest).toBe('2.261201.13');
    const edited = Buffer.from(bytes.toString('utf8').replace('2.261201.13', '2.261201.14'));
    expect(() => verifyChannels(edited, signature, keys)).toThrow(/signature/);
    // Not signed by Omni's published key.
    expect(() => verifyChannels(bytes, signature, readKeys())).toThrow(/signature/);
    expect(() => verifyChannels(Buffer.from(JSON.stringify({ keyId: 'other' })), signature, keys)).toThrow(/no key/);
  });
});
