import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OmniReleaseChannels } from '@omni/core/release-channels';
import { ReleasePackageError, ensureReleasePackage, pruneReleasePackages } from '../release-assets';

const root = mkdtempSync(join(tmpdir(), 'omni-release-assets-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const PACKAGE = Buffer.from('the npm pack of 2.261201.20');
const sha = createHash('sha256').update(PACKAGE).digest('hex');
const URL_ = 'https://github.com/automagik-si/omni/releases/download/v2.261201.20/automagik-omni-2.261201.20.tgz';
const asset = {
  name: 'automagik-omni-2.261201.20.tgz',
  url: URL_,
  sha256: sha,
  size: PACKAGE.byteLength,
  bundle: `${URL_}.bundle`,
  provenance: `${URL_}.provenance.json`,
};
const channels: OmniReleaseChannels = {
  schemaVersion: 1,
  publisher: 'omni',
  kind: 'omni-channels',
  keyId: 'omni-2026-10',
  sequence: 1,
  issuedAt: '2026-12-01T00:00:00Z',
  repository: 'https://github.com/automagik-si/omni',
  channels: { latest: '2.261201.20' },
  releases: [
    {
      version: '2.261201.20',
      channel: 'stable',
      commit: 'e'.repeat(40),
      publishedAt: '2026-12-01T00:00:00Z',
      package: asset,
      binaries: {},
    },
  ],
};

describe('release assets', () => {
  test('downloads the package, checks it against the signed sha256, and reuses it after', async () => {
    const dir = join(root, 'ok');
    const fetched: string[] = [];
    const fetch = async (url: string) => {
      fetched.push(url);
      return new Response(PACKAGE);
    };
    const first = await ensureReleasePackage('2.261201.20', dir, { channels, fetch });
    expect(first).toEqual({ path: join(dir, asset.name), sha256: sha, downloaded: true });
    expect(readFileSync(join(dir, asset.name)).equals(PACKAGE)).toBe(true);
    expect(readFileSync(join(dir, `${asset.name}.sha256`), 'utf8')).toBe(`${sha}  ${asset.name}\n`);
    expect(fetched).toEqual([URL_]);
    const again = await ensureReleasePackage('2.261201.20', dir, { channels, fetch });
    expect(again?.downloaded).toBe(false);
    expect(fetched).toEqual([URL_]);
  });

  test('a download that does not match the signed digest is an error and leaves nothing', async () => {
    const dir = join(root, 'tampered');
    const fetch = async () => new Response(Buffer.from('the npm pack of 2.261201.2X'));
    await expect(ensureReleasePackage('2.261201.20', dir, { channels, fetch })).rejects.toBeInstanceOf(
      ReleasePackageError,
    );
    expect(existsSync(join(dir, asset.name))).toBe(false);
  });

  test('a kept file that no longer matches its digest is downloaded again', async () => {
    const dir = join(root, 'stale');
    await ensureReleasePackage('2.261201.20', dir, { channels, fetch: async () => new Response(PACKAGE) });
    writeFileSync(join(dir, asset.name), 'edited');
    const result = await ensureReleasePackage('2.261201.20', dir, {
      channels,
      fetch: async () => new Response(PACKAGE),
    });
    expect(result?.downloaded).toBe(true);
  });

  test('a version the lane does not list is null (callers keep the npm route)', async () => {
    const fetch = async () => {
      throw new Error('must not download');
    };
    expect(await ensureReleasePackage('2.261109.2', join(root, 'old'), { channels, fetch })).toBeNull();
    expect(await ensureReleasePackage('latest', join(root, 'old'), { channels, fetch })).toBeNull();
  });

  test('prune keeps only the named versions', async () => {
    const dir = join(root, 'prune');
    await ensureReleasePackage('2.261201.20', dir, { channels, fetch: async () => new Response(PACKAGE) });
    writeFileSync(join(dir, 'automagik-omni-2.261101.1.tgz'), 'old');
    writeFileSync(join(dir, 'automagik-omni-2.261101.1.tgz.sha256'), 'old');
    writeFileSync(join(dir, 'notes.txt'), 'kept');
    pruneReleasePackages(dir, ['2.261201.20']);
    expect(existsSync(join(dir, 'automagik-omni-2.261101.1.tgz'))).toBe(false);
    expect(existsSync(join(dir, asset.name))).toBe(true);
    expect(existsSync(join(dir, 'notes.txt'))).toBe(true);
  });
});
