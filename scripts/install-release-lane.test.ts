/**
 * install.sh installs Omni's CLI from its GitHub release (omni-lane/README.md): the signed
 * channel manifest names the package, whose sha256 and cosign bundle must verify before
 * `bun add -g <file>` runs. Here the lane is a loopback mirror signed with a test key (the
 * script under test is install.sh with only its pinned key swapped), cosign is a fixture, and
 * the package is a tiny one with no dependencies: no network, no npm.
 */

import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { OMNI_RELEASE_KEYS } from '../packages/core/src/release-channels';

// Each case runs the real installer and a real `bun add -g` of a local file.
setDefaultTimeout(60_000);
const ROOT = resolve(import.meta.dir, '..');
const INSTALL = readFileSync(join(ROOT, 'install.sh'), 'utf8');
const BUN = readFileSync(join(ROOT, '.bun-version'), 'utf8').trim();
const VERSION = '2.261201.20';
const work = mkdtempSync(join(tmpdir(), 'omni-install-lane-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const TEST_KEY = publicKey.export({ type: 'spki', format: 'pem' }).toString().trim();
const PINNED = /LANE_PUBLIC_KEY='(-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----)'/;

/** A package shaped like `npm pack` of packages/cli, without dependencies. */
function fakePackage(dir: string, body = VERSION): Buffer {
  const pkg = join(dir, 'package');
  mkdirSync(join(pkg, 'bin'), { recursive: true });
  writeFileSync(
    join(pkg, 'package.json'),
    JSON.stringify({ name: '@automagik/omni', version: VERSION, bin: { omni: './bin/omni' } }),
  );
  writeFileSync(join(pkg, 'bin', 'omni'), `#!/bin/sh\necho ${body}\n`, { mode: 0o755 });
  Bun.spawnSync(['tar', 'czf', join(dir, 'pkg.tgz'), '-C', dir, 'package']);
  return readFileSync(join(dir, 'pkg.tgz'));
}

function lane(base: string, pkg: Buffer, channel: 'latest' | 'next' = 'latest') {
  const url = `${base}/automagik-omni-${VERSION}.tgz`;
  const asset = {
    name: `automagik-omni-${VERSION}.tgz`,
    url,
    sha256: createHash('sha256').update(pkg).digest('hex'),
    size: pkg.byteLength,
    bundle: `${url}.bundle`,
    provenance: `${url}.provenance.json`,
  };
  const bytes = Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      publisher: 'omni',
      kind: 'omni-channels',
      keyId: 'omni-2026-10',
      sequence: 1,
      issuedAt: '2026-12-01T00:00:00Z',
      repository: 'https://github.com/automagik-si/omni',
      channels: { [channel]: VERSION },
      releases: [
        {
          version: VERSION,
          channel: 'stable',
          commit: 'f'.repeat(40),
          publishedAt: '2026-12-01T00:00:00Z',
          package: asset,
          binaries: {},
        },
      ],
    }),
  );
  return { bytes, signature: sign(null, bytes, privateKey).toString('base64') };
}

async function run(
  name: string,
  files: (base: string) => Record<string, Uint8Array | string>,
  { cosignExit = 0, env = {} }: { cosignExit?: number; env?: Record<string, string> } = {},
) {
  const dir = join(work, name);
  const home = join(dir, env.HOME_NAME ?? 'home');
  const bin = join(dir, 'bin');
  mkdirSync(join(home, '.bun', 'bin'), { recursive: true });
  mkdirSync(bin, { recursive: true });
  symlinkSync(process.execPath, join(bin, 'bun'));
  writeFileSync(join(bin, 'cosign'), `#!/bin/sh\necho "$@" >> "${dir}/cosign.log"\nexit ${cosignExit}\n`, {
    mode: 0o755,
  });
  const script = join(dir, 'install.sh');
  writeFileSync(script, INSTALL.replace(PINNED, `LANE_PUBLIC_KEY='${TEST_KEY}'`));
  let served: Record<string, Uint8Array | string> = {};
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request) => {
      const body = served[new URL(request.url).pathname];
      return body === undefined ? new Response('not found', { status: 404 }) : new Response(body);
    },
  });
  const base = `http://127.0.0.1:${server.port}`;
  served = files(base);
  // Async: the loopback lane is served from this process while the installer runs.
  const child = Bun.spawn(['/bin/bash', script, '--cli'], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      HOME: home,
      PATH: `${bin}:${join(home, '.bun', 'bin')}:/usr/bin:/bin`,
      BUN_INSTALL: join(home, '.bun'),
      NO_COLOR: '1',
      OMNI_RELEASE_CHANNELS_URL: `${base}/channels.json`,
      ...env,
    },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  server.stop(true);
  return { home, dir, code, output: stdout + stderr };
}

describe('install.sh from the release lane', () => {
  test('pins the same key as plugin-lane/keys.json and @omni/core', () => {
    const pinned = PINNED.exec(INSTALL)?.[1];
    const keys = JSON.parse(readFileSync(join(ROOT, 'plugin-lane', 'keys.json'), 'utf8')).keys;
    expect(`${pinned}\n`).toBe(keys[0].publicKey);
    expect(OMNI_RELEASE_KEYS[0]?.publicKey).toBe(keys[0].publicKey);
    expect(INSTALL).toContain('https://github.com/${REPO}/releases/download/omni-lane/channels.json');
    expect(INSTALL).not.toContain('https://api.github.com');
    expect(BUN).toBe('1.4.4');
  });

  test('downloads, verifies and installs the channel’s package with bun add -g, keeping the file', async () => {
    const pkg = fakePackage(join(work, 'ok-pkg'));
    const result = await run('ok', (base) => {
      const { bytes, signature } = lane(base, pkg);
      return {
        '/channels.json': bytes,
        '/channels.json.sig': signature,
        [`/automagik-omni-${VERSION}.tgz`]: pkg,
        [`/automagik-omni-${VERSION}.tgz.bundle`]: '{}',
      };
    });
    expect(result.output).toContain('cosign verify-blob: OK');
    expect(result.code).toBe(0);
    const kept = join(result.home, '.omni', 'releases', `automagik-omni-${VERSION}.tgz`);
    expect(readFileSync(kept).equals(pkg)).toBe(true);
    expect(readFileSync(`${kept}.sha256`, 'utf8')).toBe(
      `${createHash('sha256').update(pkg).digest('hex')}  automagik-omni-${VERSION}.tgz\n`,
    );
    const global = JSON.parse(readFileSync(join(result.home, '.bun', 'install', 'global', 'package.json'), 'utf8'));
    expect(global.dependencies['@automagik/omni']).toContain(kept);
    expect(result.output).toContain(`omni ${VERSION} installed (channel: latest)`);
    const cosign = readFileSync(join(result.dir, 'cosign.log'), 'utf8');
    expect(cosign).toContain('verify-blob');
    expect(cosign).toContain(`sign-attest\\.yml@refs/tags/v${VERSION.replaceAll('.', '\\.')}$`);
  });

  test('a package that does not match the signed sha256 is never installed', async () => {
    const pkg = fakePackage(join(work, 'tampered-pkg'));
    const result = await run('tampered', (base) => {
      const { bytes, signature } = lane(base, pkg);
      return {
        '/channels.json': bytes,
        '/channels.json.sig': signature,
        [`/automagik-omni-${VERSION}.tgz`]: Buffer.concat([pkg, Buffer.from('x')]),
      };
    });
    expect(result.code).toBe(4);
    expect(result.output).toContain('does not match the signed release lane');
    expect(existsSync(join(result.home, '.bun', 'install', 'global', 'package.json'))).toBe(false);
  });

  test('a manifest whose signature does not match stops the install', async () => {
    const pkg = fakePackage(join(work, 'forged-pkg'));
    const result = await run('forged', (base) => {
      const { bytes } = lane(base, pkg);
      return {
        '/channels.json': bytes,
        '/channels.json.sig': Buffer.alloc(64).toString('base64'),
        [`/automagik-omni-${VERSION}.tgz`]: pkg,
      };
    });
    expect(result.code).toBe(4);
    expect(result.output).toContain('does not match its signature');
  });

  test('a cosign bundle that does not verify stops the install', async () => {
    const pkg = fakePackage(join(work, 'cosign-pkg'));
    const result = await run(
      'cosign',
      (base) => {
        const { bytes, signature } = lane(base, pkg);
        return {
          '/channels.json': bytes,
          '/channels.json.sig': signature,
          [`/automagik-omni-${VERSION}.tgz`]: pkg,
          [`/automagik-omni-${VERSION}.tgz.bundle`]: '{}',
        };
      },
      { cosignExit: 1 },
    );
    expect(result.code).toBe(4);
    expect(result.output).toContain('cosign did not verify');
    expect(existsSync(join(result.home, '.bun', 'install', 'global', 'package.json'))).toBe(false);
  });

  test('OMNI_CHANNEL=next reads the next channel', async () => {
    const pkg = fakePackage(join(work, 'next-pkg'));
    const result = await run(
      'next',
      (base) => {
        const { bytes, signature } = lane(base, pkg, 'next');
        return {
          '/channels.json': bytes,
          '/channels.json.sig': signature,
          [`/automagik-omni-${VERSION}.tgz`]: pkg,
          [`/automagik-omni-${VERSION}.tgz.bundle`]: '{}',
        };
      },
      { env: { OMNI_CHANNEL: 'next' } },
    );
    expect(result.code).toBe(0);
    expect(result.output).toContain(`omni ${VERSION} installed (channel: next)`);
  });
  // The npm fallback points at a closed loopback port: no network; the warning shows the route taken.
  const NO_NPM = { BUN_CONFIG_REGISTRY: 'http://127.0.0.1:9/npm/' };

  test('a lane that cannot be reached falls back to the npm registry with a warning', async () => {
    const result = await run('lane-down', () => ({}), { env: NO_NPM });
    expect(result.output).toContain('installing @automagik/omni@latest from the npm registry instead');
    expect(result.code).not.toBe(4);
  });

  test('a lane that names no release on the channel yet falls back to npm, as before', async () => {
    const pkg = fakePackage(join(work, 'nochannel-pkg'));
    const result = await run(
      'no-channel',
      (base) => {
        const { bytes, signature } = lane(base, pkg, 'next');
        return { '/channels.json': bytes, '/channels.json.sig': signature };
      },
      { env: NO_NPM },
    );
    expect(result.output).toContain('names no latest release yet');
    expect(result.output).toContain('installing @automagik/omni@latest from the npm registry instead');
    expect(result.code).not.toBe(4);
  });

  test('a HOME with a space installs and keeps the file', async () => {
    const pkg = fakePackage(join(work, 'space-pkg'));
    const result = await run(
      'space',
      (base) => {
        const { bytes, signature } = lane(base, pkg);
        return {
          '/channels.json': bytes,
          '/channels.json.sig': signature,
          [`/automagik-omni-${VERSION}.tgz`]: pkg,
          [`/automagik-omni-${VERSION}.tgz.bundle`]: '{}',
        };
      },
      { env: { HOME_NAME: 'my home' } },
    );
    expect(result.code).toBe(0);
    expect(existsSync(join(result.home, '.omni', 'releases', `automagik-omni-${VERSION}.tgz`))).toBe(true);
  });
  // install-client.sh runs install.sh --cli from the dev branch first. A release that does not
  // verify (exit 4) stops it: it must not go on to install @automagik/omni from npm instead.
  for (const [status, stops] of [
    [4, true],
    [1, false],
  ] as const) {
    test(`install-client.sh ${stops ? 'stops' : 'falls back to npm'} when install.sh exits ${status}`, async () => {
      const dir = join(work, `client-${status}`);
      const home = join(dir, 'home');
      const bin = join(dir, 'bin');
      mkdirSync(join(home, '.bun', 'bin'), { recursive: true });
      mkdirSync(bin, { recursive: true });
      const fixture = (path: string, body: string) => writeFileSync(path, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
      const bunBody = `if [[ "$1" == --version ]]; then echo '${BUN}'; else echo "bun $*" >> "${dir}/bun.log"; fi`;
      fixture(join(bin, 'bun'), bunBody);
      fixture(join(home, '.bun', 'bin', 'bun'), bunBody);
      fixture(join(bin, 'curl'), `[[ "$*" == *omni/dev/install.sh* ]] || exit 91\necho 'exit ${status}'`);
      for (const cmd of ['git', 'omni']) fixture(join(bin, cmd), 'echo fixture');
      const child = Bun.spawn(['/bin/bash', join(ROOT, 'install-client.sh'), '--no-color'], {
        stdout: 'pipe',
        stderr: 'pipe',
        env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, NO_COLOR: '1' },
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      const bunLog = existsSync(join(dir, 'bun.log')) ? readFileSync(join(dir, 'bun.log'), 'utf8') : '';
      if (stops) {
        expect(code).toBe(1);
        expect(stdout + stderr).toContain('did not verify');
        expect(bunLog).not.toContain('add -g @automagik/omni');
      } else {
        expect(bunLog).toContain('add -g @automagik/omni@latest');
      }
    });
  }
});
