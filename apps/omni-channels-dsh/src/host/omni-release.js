// Which Omni this plugin installs on this computer (`omni install --sandbox`, omni-local.js and
// omni-terminal.js), and so which one a sandboxed Omni below this plugin's minimum moves to.
//
// Not this plugin's own version: that is the Omni release of the plugin's last change, which
// can be weeks old. A new Omni should be the newest release this plugin works with, that is
// at least its minimum (OMNI_MINIMUM, from `engines.omni`): the `latest` channel (Omni's stable
// releases), else `next` (any release, for a plugin from a dev market that needs more than
// stable has yet). Only an exact release version (<major>.<yymmdd>.<n>) is taken, so the
// command always names one version and the person sees which before anything runs. When
// nothing answers, or neither channel meets the minimum, it is this plugin's own version: an
// Omni release it was cut with.
//
// The channels come from Omni's signed release lane (omni-lane/README.md): channels.json on
// Omni's GitHub releases, ed25519-signed with the lane key pinned here, which also names the
// sha256 and URL of each release's package (automagik-omni-<v>.tgz, what `bun x --package`
// runs, omni-local.js). Only `releases/download` URLs are read, never api.github.com. When the
// lane cannot be read or does not verify, the npm registry's dist-tags answer as before, and
// the install falls back to `bun x @automagik/omni@<v>`.
import { createPublicKey, verify } from 'node:crypto'
import { z } from 'zod'
import { newer, OMNI_MINIMUM, PLUGIN_VERSION } from './version.js'

export const OMNI_PACKAGE = '@automagik/omni'
export const DEFAULT_REGISTRY = 'https://registry.npmjs.org/'
export const LANE_URL = 'https://github.com/automagik-si/omni/releases/download/omni-lane/channels.json'
// Omni's release-lane public key (plugin-lane/keys.json in the Omni repo, keyId omni-2026-10).
export const LANE_KEYS = [{
  keyId: 'omni-2026-10',
  publicKey: '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAa1ZDA6O54kba66SFR536+hIOGhiDZQZZRuvGKEkqh5w=\n-----END PUBLIC KEY-----\n',
}]
const RELEASE = /^\d+\.\d{6}\.\d+$/
const TIMEOUT_MS = 5000
const MAX_BYTES = 64 * 1024
const MAX_LANE_BYTES = 2 * 1024 * 1024
const CACHE_MS = 10 * 60_000

const release = z.string().max(64).regex(RELEASE).optional().catch(undefined)
const DistTags = z.object({ latest: release, next: release }).passthrough()
const PackageAsset = z.object({
  name: z.string().max(256),
  url: z.string().max(2048).regex(/^https:\/\//),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  size: z.number().int().positive(),
}).passthrough()
const Lane = z.object({
  schemaVersion: z.literal(1),
  publisher: z.literal('omni'),
  kind: z.literal('omni-channels'),
  keyId: z.string(),
  channels: DistTags,
  releases: z.array(z.object({ version: z.string().regex(RELEASE), package: PackageAsset }).passthrough()),
}).passthrough()

// The registry `bun x` resolves from: Bun's or npm's setting when it is an https URL, else npm's.
export function registryOf(env = process.env) {
  for (const value of [env.BUN_CONFIG_REGISTRY, env.NPM_CONFIG_REGISTRY, env.npm_config_registry]) {
    if (!value) continue
    try {
      const url = new URL(value)
      if (url.protocol === 'https:' && !url.username && !url.password) return url.href.endsWith('/') ? url.href : `${url.href}/`
    } catch {}
  }
  return DEFAULT_REGISTRY
}

// The lane to read: OMNI_RELEASE_CHANNELS_URL when it is https (or http on loopback), else Omni's.
export function laneUrlOf(env = process.env) {
  const value = env.OMNI_RELEASE_CHANNELS_URL?.trim()
  if (value) {
    try {
      const url = new URL(value)
      const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost'
      if (url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) return url.href
    } catch {}
  }
  return LANE_URL
}

// The lane in `bytes` when `signature` is one of `keys`' over exactly those bytes; else throws.
export function verifyLane(bytes, signature, keys = LANE_KEYS) {
  const raw = JSON.parse(Buffer.from(bytes).toString('utf8'))
  const key = keys.find(entry => entry.keyId === raw?.keyId)
  if (!key) throw new Error('the release lane is signed by an unknown key')
  let valid = false
  try {
    valid = verify(null, Buffer.from(bytes), createPublicKey(key.publicKey), Buffer.from(String(signature).trim(), 'base64'))
  } catch {}
  if (!valid) throw new Error('the release lane does not match its signature')
  return Lane.parse(raw)
}

// The release to install from a channel's versions: the first of `latest`, `next` that is at
// least `minimum`, else `fallback` (or `minimum`, when that is newer).
export function pickRelease(tags, { minimum = OMNI_MINIMUM, fallback = PLUGIN_VERSION } = {}) {
  const parsed = DistTags.safeParse(tags ?? {})
  for (const channel of ['latest', 'next']) {
    const version = parsed.success ? parsed.data[channel] : undefined
    if (version && !newer(minimum, version)) return { version, from: channel }
  }
  return { version: newer(minimum, fallback) ? minimum : fallback, from: 'plugin' }
}

async function readCapped(response, limit) {
  if (!response.ok) return null
  const bytes = Buffer.from(await response.arrayBuffer())
  return bytes.length > limit ? null : bytes
}

async function distTags(registry, fetchImpl, timeoutMs) {
  const response = await fetchImpl(`${registry}-/package/${OMNI_PACKAGE.replace('/', '%2f')}/dist-tags`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  })
  const bytes = await readCapped(response, MAX_BYTES)
  return bytes === null ? null : JSON.parse(bytes.toString('utf8'))
}

async function readLane(url, fetchImpl, timeoutMs, keys) {
  const get = async target => readCapped(await fetchImpl(target, { signal: AbortSignal.timeout(timeoutMs) }), MAX_LANE_BYTES)
  const [bytes, signature] = await Promise.all([get(url), get(`${url}.sig`)])
  if (bytes === null || signature === null) return null
  return verifyLane(bytes, signature.toString('utf8'), keys)
}

const cache = new Map()

// The Omni release a new sandbox gets: `{ version, from, package? }`, `from` naming where it
// came from (`latest`, `next` or `plugin`), and `package` the signed lane's entry for its
// release package (`{ name, url, sha256, size }`) when the lane lists that version.
// Remembered for a few minutes, so what the page shows before the person confirms is what
// then runs.
export async function installRelease({ fetchImpl = (...args) => fetch(...args), env = process.env, now = Date.now, timeoutMs = TIMEOUT_MS, keys = LANE_KEYS } = {}) {
  const laneUrl = laneUrlOf(env)
  const registry = registryOf(env)
  const key = `${laneUrl} ${registry}`
  const known = cache.get(key)
  if (known && now() - known.at < CACHE_MS) return known.release
  const lane = await readLane(laneUrl, fetchImpl, timeoutMs, keys).catch(() => null)
  if (lane !== null) {
    const picked = pickRelease(lane.channels)
    const listed = lane.releases.find(entry => entry.version === picked.version)
    const pkg = listed && listed.package.name === `automagik-omni-${picked.version}.tgz`
      ? { name: listed.package.name, url: listed.package.url, sha256: listed.package.sha256, size: listed.package.size }
      : null
    const answer = pkg ? { ...picked, package: pkg } : picked
    cache.set(key, { at: now(), release: answer })
    return answer
  }
  const tags = await distTags(registry, fetchImpl, timeoutMs).catch(() => null)
  const picked = pickRelease(tags)
  // Only an answer is remembered: a registry that did not answer is asked again next time.
  if (tags !== null) cache.set(key, { at: now(), release: picked })
  return picked
}

// For tests: forget what the lane and the registry said.
export const forgetReleases = () => cache.clear()
