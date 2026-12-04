// Omni from its own GitHub release, not npm: the signed release lane (omni-release.js) picks the
// version and names its package; omni-local.js downloads it into the sandbox home, checks it
// against the lane's sha256, and runs that release's CLI from it (`bun x --package`). Everything
// here is faked: a test key signs the lane, and fetch and spawn answer from memory.
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { ensurePackage, install, installArgs, installCommand, packagePath } from '../src/host/omni-local.js'
import { forgetReleases, installRelease, LANE_KEYS, LANE_URL, laneUrlOf, verifyLane } from '../src/host/omni-release.js'

const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const KEYS = [{ keyId: 'omni-2026-10', publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString() }]
const VERSION = '2.999999.1'
const PACKAGE = Buffer.from('the npm pack of Omni 2.999999.1')
const SHA = createHash('sha256').update(PACKAGE).digest('hex')
const PKG_URL = `https://github.com/automagik-si/omni/releases/download/v${VERSION}/automagik-omni-${VERSION}.tgz`

function tempDir(t, name) {
  const dir = mkdtempSync(join(tmpdir(), name))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function signedLane(channels = { latest: VERSION, next: VERSION }) {
  const bytes = Buffer.from(JSON.stringify({
    schemaVersion: 1,
    publisher: 'omni',
    kind: 'omni-channels',
    keyId: 'omni-2026-10',
    sequence: 1,
    issuedAt: '2026-12-01T00:00:00Z',
    repository: 'https://github.com/automagik-si/omni',
    channels,
    releases: [{
      version: VERSION,
      channel: 'stable',
      commit: 'a'.repeat(40),
      publishedAt: '2026-12-01T00:00:00Z',
      package: { name: `automagik-omni-${VERSION}.tgz`, url: PKG_URL, sha256: SHA, size: PACKAGE.length, bundle: `${PKG_URL}.bundle`, provenance: `${PKG_URL}.provenance.json` },
      binaries: {},
    }],
  }))
  return { bytes, signature: sign(null, bytes, privateKey).toString('base64') }
}

function laneFetch({ lane = signedLane(), body = PACKAGE } = {}) {
  const asked = []
  const fetchImpl = async (url) => {
    asked.push(String(url))
    if (String(url) === LANE_URL) return new Response(lane.bytes)
    if (String(url) === `${LANE_URL}.sig`) return new Response(lane.signature)
    if (String(url) === PKG_URL) return new Response(body)
    if (String(url).startsWith('https://registry.npmjs.org/')) return new Response(JSON.stringify({ latest: '2.999998.1' }))
    return new Response('', { status: 404 })
  }
  return { fetchImpl, asked }
}

test('pins the same key as Omni’s plugin-lane/keys.json and reads only releases/download', () => {
  const keys = JSON.parse(readFileSync(new URL('../../../plugin-lane/keys.json', import.meta.url), 'utf8')).keys
  assert.deepEqual(LANE_KEYS, keys)
  assert.equal(LANE_URL, 'https://github.com/automagik-si/omni/releases/download/omni-lane/channels.json')
  assert.equal(laneUrlOf({}), LANE_URL)
  assert.equal(laneUrlOf({ OMNI_RELEASE_CHANNELS_URL: 'https://mirror.example/c.json' }), 'https://mirror.example/c.json')
  assert.equal(laneUrlOf({ OMNI_RELEASE_CHANNELS_URL: 'http://mirror.example/c.json' }), LANE_URL)
})

test('a lane that verifies decides the release and names its package; npm is not asked', async () => {
  forgetReleases()
  const { fetchImpl, asked } = laneFetch()
  const picked = await installRelease({ fetchImpl, env: {}, keys: KEYS })
  assert.deepEqual(picked, { version: VERSION, from: 'latest', package: { name: `automagik-omni-${VERSION}.tgz`, url: PKG_URL, sha256: SHA, size: PACKAGE.length } })
  assert.deepEqual(asked, [LANE_URL, `${LANE_URL}.sig`])
  forgetReleases()
})

test('a lane whose signature does not match is ignored for npm’s dist-tags', async () => {
  forgetReleases()
  const lane = { ...signedLane(), signature: Buffer.alloc(64).toString('base64') }
  const { fetchImpl } = laneFetch({ lane })
  const picked = await installRelease({ fetchImpl, env: {}, keys: KEYS })
  assert.equal(picked.package, undefined)
  assert.deepEqual(picked, { version: '2.999998.1', from: 'latest' })
  assert.throws(() => verifyLane(lane.bytes, lane.signature, KEYS), /signature/)
  assert.throws(() => verifyLane(signedLane().bytes, signedLane().signature), /signature/)
  forgetReleases()
})

test('the package is checked against the lane’s sha256 before it is kept, and reused after', async (t) => {
  const home = tempDir(t, 'omni-release-pkg-')
  const release = { version: VERSION, package: { name: `automagik-omni-${VERSION}.tgz`, url: PKG_URL, sha256: SHA, size: PACKAGE.length } }
  const { fetchImpl, asked } = laneFetch()
  const path = await ensurePackage(release, { env: {}, home, fetchImpl })
  assert.equal(path, packagePath(VERSION, { env: {}, home }))
  assert.equal(path, join(home, '.omni', 'sandbox', 'releases', `automagik-omni-${VERSION}.tgz`))
  assert.ok(readFileSync(path).equals(PACKAGE))
  assert.equal(readFileSync(`${path}.sha256`, 'utf8'), `${SHA}  automagik-omni-${VERSION}.tgz\n`)
  await ensurePackage(release, { env: {}, home, fetchImpl })
  assert.deepEqual(asked, [PKG_URL])

  const other = tempDir(t, 'omni-release-tampered-')
  await assert.rejects(ensurePackage(release, { env: {}, home: other, fetchImpl: laneFetch({ body: Buffer.from('tampered') }).fetchImpl }), /does not match/)
  assert.equal(existsSync(packagePath(VERSION, { env: {}, home: other })), false)
})

test('with a package, the release’s CLI runs from it and installs the runtime from it', () => {
  const pkg = '/home/me/.omni/sandbox/releases/automagik-omni-2.999999.1.tgz'
  assert.deepEqual(installArgs(VERSION, { atLogin: true, pkg }), ['x', '--bun', '--package', pkg, 'omni', 'install', '--sandbox', '--package', pkg, '--at-login', '--json'])
  assert.equal(installCommand(VERSION, { atLogin: false, pkg }), `bun x --bun --package ${pkg} omni install --sandbox --package ${pkg}`)
  // A home with a space is quoted, so the command typed into the terminal still runs.
  assert.equal(installCommand(VERSION, { atLogin: false, pkg: '/Users/A B/x.tgz' }), "bun x --bun --package '/Users/A B/x.tgz' omni install --sandbox --package '/Users/A B/x.tgz'")
  // Without one: the npm route, unchanged.
  assert.equal(installCommand('1.2.3', { atLogin: false }), 'bun x --bun @automagik/omni@1.2.3 install --sandbox')
})

test('running Omni here from the lane: the package is downloaded first, then its CLI runs', { timeout: 30_000 }, async (t) => {
  forgetReleases()
  const home = tempDir(t, 'omni-release-run-')
  const bun = join(home, '.bun', 'bin', 'bun')
  mkdirSync(dirname(bun), { recursive: true })
  writeFileSync(bun, "#!/bin/sh\nprintf '%s\\n' '1.4.4'\n")
  chmodSync(bun, 0o755)
  const sandbox = join(home, '.omni', 'sandbox')
  mkdirSync(join(sandbox, 'config'), { recursive: true })
  writeFileSync(join(sandbox, 'config', 'config.json'), JSON.stringify({ apiUrl: 'http://127.0.0.1:18882', apiKey: 'omni_sk_x' }), { mode: 0o600 })
  const calls = []
  const spawn = (command, args) => {
    calls.push({ command, args })
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => {}
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from(`${JSON.stringify({ ok: false, error: 'stop here' })}\n`))
      child.emit('close', 1, null)
    })
    return child
  }
  const { fetchImpl } = laneFetch()
  const rt = { home: join(home, 'plugin'), config: {}, ctx: { effect: run => run() }, hooks: { endpoint: () => () => {} } }
  // The lane's key is a test key here; installRelease takes it from the module, so read the lane with it first.
  await installRelease({ fetchImpl, env: { PATH: '' }, keys: KEYS })
  install(rt, { env: { PATH: '' }, home, platform: 'linux', spawn, fetch: fetchImpl, atLoginUsable: async () => false })
  const asked = await rt.omniLocalEndpoint('omni-local-install', {})
  assert.equal(asked.version, VERSION)
  await rt.omniLocalEndpoint('omni-local-install', { confirm: true })
  await rt.omniLocalJob()
  const pkg = join(sandbox, 'releases', `automagik-omni-${VERSION}.tgz`)
  assert.ok(readFileSync(pkg).equals(PACKAGE))
  assert.deepEqual(calls.map(call => call.args), [['x', '--bun', '--package', pkg, 'omni', 'install', '--sandbox', '--package', pkg, '--json']])
  forgetReleases()
})
