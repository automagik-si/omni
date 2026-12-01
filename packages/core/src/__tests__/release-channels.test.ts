import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import {
  OMNI_RELEASE_CHANNELS_URL,
  OMNI_RELEASE_KEYS,
  channelRelease,
  compareOmniVersions,
  fetchReleaseChannels,
  releaseChannelsUrl,
  releaseOf,
  verifyReleaseChannels,
} from '../release-channels';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const KEYS = [{ keyId: 'omni-2026-10', publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString() }];
const asset = (name: string) => ({
  name,
  url: `https://github.com/automagik-si/omni/releases/download/v/${name}`,
  sha256: 'c'.repeat(64),
  size: 3,
  bundle: `https://github.com/automagik-si/omni/releases/download/v/${name}.bundle`,
  provenance: `https://github.com/automagik-si/omni/releases/download/v/${name}.provenance.json`,
});
const manifest = {
  schemaVersion: 1,
  publisher: 'omni',
  kind: 'omni-channels',
  keyId: 'omni-2026-10',
  sequence: 7,
  issuedAt: '2026-12-01T00:00:00Z',
  repository: 'https://github.com/automagik-si/omni',
  channels: { latest: '2.261201.20' },
  releases: [
    {
      version: '2.261201.20',
      channel: 'stable',
      commit: 'd'.repeat(40),
      publishedAt: '2026-12-01T00:00:00Z',
      package: asset('automagik-omni-2.261201.20.tgz'),
      binaries: { 'darwin-arm64': asset('omni-2.261201.20-darwin-arm64.tar.gz') },
    },
  ],
};
const bytes = Buffer.from(JSON.stringify(manifest, null, 2));
const signature = sign(null, bytes, privateKey).toString('base64');

describe('release-channels', () => {
  test('pins the plugin lane key and reads only releases/download', () => {
    expect(OMNI_RELEASE_KEYS.map((k) => k.keyId)).toEqual(['omni-2026-10']);
    expect(OMNI_RELEASE_CHANNELS_URL).toBe(
      'https://github.com/automagik-si/omni/releases/download/omni-lane/channels.json',
    );
  });

  test('verifies the exact bytes and finds a channel’s release', () => {
    const channels = verifyReleaseChannels(bytes, signature, KEYS);
    expect(channelRelease(channels, 'latest')?.package.name).toBe('automagik-omni-2.261201.20.tgz');
    expect(channelRelease(channels, 'next')).toBeNull();
    expect(releaseOf(channels, '2.261201.19')).toBeNull();
    expect(() =>
      verifyReleaseChannels(Buffer.from(bytes.toString().replace('2.261201.20', '2.261201.21')), signature, KEYS),
    ).toThrow(/signature/);
    expect(() => verifyReleaseChannels(bytes, signature)).toThrow(/signature/);
    // Signed by the right key but naming another: refused after the signature, before use.
    const renamed = Buffer.from(JSON.stringify({ ...manifest, keyId: 'other' }));
    expect(() => verifyReleaseChannels(renamed, sign(null, renamed, privateKey).toString('base64'), KEYS)).toThrow(
      /names key other/,
    );
    expect(() => verifyReleaseChannels(bytes, 'not base64!', KEYS)).toThrow(/signature/);
  });

  test('refuses a signed document that is not a release lane', () => {
    const other = Buffer.from(JSON.stringify({ ...manifest, kind: 'plugins' }));
    expect(() => verifyReleaseChannels(other, sign(null, other, privateKey).toString('base64'), KEYS)).toThrow(
      /not a release lane/,
    );
  });

  test('fetches the manifest and its .sig, and fails on an HTTP error', async () => {
    const urls: string[] = [];
    const fetch = async (url: string) => {
      urls.push(url);
      return new Response(url.endsWith('.sig') ? signature : bytes);
    };
    const channels = await fetchReleaseChannels({ fetch, keys: KEYS, env: {} });
    expect(channels.sequence).toBe(7);
    expect(urls).toEqual([OMNI_RELEASE_CHANNELS_URL, `${OMNI_RELEASE_CHANNELS_URL}.sig`]);
    const missing = await fetchReleaseChannels({
      fetch: async () => new Response('', { status: 404 }),
      keys: KEYS,
      env: {},
    }).catch((error) => error);
    expect(missing).toMatchObject({ kind: 'unreachable' });
    expect(String(missing)).toContain('404');
    const forged = await fetchReleaseChannels({
      fetch: async (url: string) => new Response(url.endsWith('.sig') ? Buffer.alloc(64).toString('base64') : bytes),
      keys: KEYS,
      env: {},
    }).catch((error) => error);
    expect(forged).toMatchObject({ kind: 'invalid' });
  });

  test('takes an https override for mirrors and tests, never plain http elsewhere', () => {
    expect(releaseChannelsUrl({})).toBe(OMNI_RELEASE_CHANNELS_URL);
    expect(releaseChannelsUrl({ OMNI_RELEASE_CHANNELS_URL: 'https://mirror.example/channels.json' })).toBe(
      'https://mirror.example/channels.json',
    );
    expect(releaseChannelsUrl({ OMNI_RELEASE_CHANNELS_URL: 'http://127.0.0.1:9/channels.json' })).toBe(
      'http://127.0.0.1:9/channels.json',
    );
    expect(releaseChannelsUrl({ OMNI_RELEASE_CHANNELS_URL: 'http://mirror.example/c.json' })).toBe(
      OMNI_RELEASE_CHANNELS_URL,
    );
  });

  test('orders Omni versions by number, not text', () => {
    expect(compareOmniVersions('2.261201.13', '2.261109.2')).toBeGreaterThan(0);
    expect(compareOmniVersions('2.261201.9', '2.261201.13')).toBeLessThan(0);
    expect(compareOmniVersions('2.261201.13+abc', '2.261201.13')).toBe(0);
  });
});
