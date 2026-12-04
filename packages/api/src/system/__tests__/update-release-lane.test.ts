/**
 * The server's update check reads Omni's signed release lane (omni-lane/channels.json) before the
 * npm registry: a lane that verifies decides, one that does not (or cannot be read) leaves the
 * registry's answer, and OMNI_UPDATE_REGISTRY keeps the registry alone.
 */

import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSystemUpdater, readUpdateConfig } from '../update';

const LANE = 'https://github.com/automagik-si/omni/releases/download/omni-lane/channels.json';
const REGISTRY = 'https://registry.npmjs.org/-/package/%40automagik%2Fomni/dist-tags';
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const KEYS = [{ keyId: 'omni-2026-10', publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString() }];

const asset = (name: string) => ({
  name,
  url: `https://github.com/automagik-si/omni/releases/download/v2/${name}`,
  sha256: 'a'.repeat(64),
  size: 10,
  bundle: `https://github.com/automagik-si/omni/releases/download/v2/${name}.bundle`,
  provenance: `https://github.com/automagik-si/omni/releases/download/v2/${name}.provenance.json`,
});
const release = (version: string, channel: 'stable' | 'dev') => ({
  version,
  channel,
  commit: 'b'.repeat(40),
  publishedAt: '2026-12-01T00:00:00Z',
  package: asset(`automagik-omni-${version}.tgz`),
  binaries: { 'linux-x64-glibc': asset(`omni-${version}-linux-x64-glibc.tar.gz`) },
});
const channelsBytes = Buffer.from(
  JSON.stringify({
    schemaVersion: 1,
    publisher: 'omni',
    kind: 'omni-channels',
    keyId: 'omni-2026-10',
    sequence: 3,
    issuedAt: '2026-12-01T00:00:00Z',
    repository: 'https://github.com/automagik-si/omni',
    channels: { latest: '2.261201.20', next: '2.261202.4' },
    releases: [release('2.261202.4', 'dev'), release('2.261201.20', 'stable')],
  }),
);
const signature = sign(null, channelsBytes, privateKey).toString('base64');

function updater(env: Record<string, string>, answers: Record<string, () => Response>) {
  const fetched: string[] = [];
  const subject = createSystemUpdater({
    version: '2.261201.13',
    login: null,
    eventBus: null,
    owner: null,
    requests: null,
    env: { OMNI_UPDATE_STATE_DIR: mkdtempSync(join(tmpdir(), 'omni-update-lane-')), ...env },
    releaseKeys: KEYS,
    fetch: async (url) => {
      fetched.push(url);
      const answer = answers[url];
      if (!answer) throw new Error(`unexpected ${url}`);
      return answer();
    },
  });
  return { subject, fetched };
}

const lane = {
  [LANE]: () => new Response(channelsBytes),
  [`${LANE}.sig`]: () => new Response(signature),
};
const registry = { [REGISTRY]: () => new Response(JSON.stringify({ latest: '2.261109.2', next: '2.261109.1' })) };

describe('update check from the release lane', () => {
  test('a lane that verifies names the channel’s version, and npm is never asked', async () => {
    const { subject, fetched } = updater({}, { ...lane, ...registry });
    expect(await subject.status()).toMatchObject({ channel: 'latest', latest: '2.261201.20', updateAvailable: true });
    expect(fetched).toEqual([LANE, `${LANE}.sig`]);
    const next = updater({ OMNI_UPDATE_CHANNEL: 'next' }, { ...lane, ...registry });
    expect((await next.subject.status()).latest).toBe('2.261202.4');
  });

  test('a lane whose signature does not match is ignored for the registry', async () => {
    const forged = { ...lane, [`${LANE}.sig`]: () => new Response(Buffer.alloc(64).toString('base64')) };
    const { subject, fetched } = updater({}, { ...forged, ...registry });
    expect((await subject.status()).latest).toBe('2.261109.2');
    expect(fetched).toEqual([LANE, `${LANE}.sig`, REGISTRY]);
  });

  test('an unreachable lane falls back to the registry', async () => {
    const { subject } = updater(
      {},
      {
        [LANE]: () => new Response('', { status: 404 }),
        [`${LANE}.sig`]: () => new Response('', { status: 404 }),
        ...registry,
      },
    );
    expect((await subject.status()).latest).toBe('2.261109.2');
  });

  test('OMNI_UPDATE_REGISTRY keeps that registry alone; OMNI_RELEASE_CHANNELS_URL moves the lane', async () => {
    expect(readUpdateConfig('2.261201.13', { OMNI_UPDATE_REGISTRY: 'https://mirror.example' }).lane).toBeNull();
    expect(readUpdateConfig('2.261201.13', {}).lane).toBe(LANE);
    expect(readUpdateConfig('2.261201.13', { OMNI_RELEASE_CHANNELS_URL: 'https://mirror.example/c.json' }).lane).toBe(
      'https://mirror.example/c.json',
    );
    // Not https: Omni's own lane.
    expect(readUpdateConfig('2.261201.13', { OMNI_RELEASE_CHANNELS_URL: 'http://evil.example/c.json' }).lane).toBe(
      LANE,
    );
  });
});
