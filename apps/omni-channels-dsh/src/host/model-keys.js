import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, open, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { scopeAllows } from './omni-channel-actions.js'
import { isLoopback } from './omni-discover.js'
import { cleanOmniUrl } from './omni-link.js'

const KEY = z.enum(['openai.api_key', 'elevenlabs.api_key', 'gemini.api_key', 'groq.api_key', 'deepseek.api_key'])
const NAME = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/)
const Save = z.union([
  z.strictObject({ key: KEY, revision: z.string(), value: z.string().min(1).max(4096) }),
  z.strictObject({ key: KEY, revision: z.string(), vaultName: NAME }),
])
const Access = z.object({ data: z.object({ valid: z.literal(true), scopes: z.array(z.string()) }) })
const Secret = z.object({ data: z.object({ isSecret: z.literal(true) }) })
const Timestamp = z.number().nonnegative()
const TargetId = z.string().regex(/^[a-f0-9]{64}$/)
const VaultRow = z.object({ name: NAME, updatedAt: Timestamp, held: z.boolean().optional(), unavailable: z.boolean().optional() })
const LastRefusal = z.strictObject({
  code: z.enum(['scope', 'secret']),
  vaultUpdatedAt: Timestamp.nullable(),
  targetId: TargetId,
})
const Entry = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('direct'), targetId: TargetId.optional(), at: Timestamp.nullable() }),
  z.strictObject({
    mode: z.literal('vault'), name: NAME, targetId: TargetId, at: Timestamp,
    delivered: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('value'), vaultUpdatedAt: Timestamp }),
      z.strictObject({ kind: z.literal('clear'), vaultUpdatedAt: z.null() }),
    ]),
    lastRefusal: LastRefusal.optional(),
  }),
])
const Record = z.strictObject({ version: z.literal(1), keys: z.partialRecord(KEY, Entry) })
const PROCESS_KEY = randomBytes(32)
const POLL_MS = 5000
const GRACE_MS = 30_000
const RETRY_BASE_MS = GRACE_MS
const RETRY_MAX_MS = 15 * 60_000

export const LOCAL_ONLY = 'Automagik only hands keys to an Omni on this computer.'
export const SECRET_REQUIRED = 'Omni does not keep this setting as a secret, so nothing was sent.'
export const LINK_CHANGED = 'Omni changed while this page was open. Check the keys and save again.'
export const NO_VAULT_KEY = 'No usable Vault key named {name}.'
export const BAD_VAULT_NAME = 'Vault key names start with A–Z and use up to 64 characters from A–Z, 0–9, or _.'
export const VAULT_UNSUPPORTED = 'Update Automagik to use Vault key names here.'
export const VAULT_OFF = 'Vault is off. Your keys are kept but cannot be used until you turn Vault on.'
export const SCOPE_REQUIRED = 'This Omni link cannot change Omni’s global settings.'
export const DID_NOT_CONFIRM = 'Omni did not confirm. Try again.'
const READ_ONLY = 'This host is read-only.'

const hmac = value => createHmac('sha256', PROCESS_KEY).update(value).digest('base64url')
const revisionOf = targetId => hmac(JSON.stringify([targetId, 'model-keys']))
const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
class ModelKeyRefusal extends Error {
  code = 'bot/refused'
}
const refused = message => new ModelKeyRefusal(message)
const failureOf = (message, refusal) => Object.assign(refused(message), { refusal })
const emptyRecord = () => ({ version: 1, keys: {} })

function vaultSupported(rt) {
  return ['secretValue', 'secretsView', 'capabilitySecretAvailable', 'secretSourcesPresent']
    .every(method => typeof rt[method] === 'function')
}

function vaultValue(rt, name) {
  if (!vaultSupported(rt)) return { issue: VAULT_UNSUPPORTED }
  if (rt.secretSourcesPresent() !== true) return { issue: VAULT_OFF }
  if (rt.capabilitySecretAvailable(name) !== true || rt.hasRefSecret?.(name) === true) return { issue: NO_VAULT_KEY }
  const row = VaultRow.safeParse(rt.secretsView().find(row => row?.name === name))
  if (!row.success || row.data.held || row.data.unavailable) return { issue: NO_VAULT_KEY }
  const value = rt.secretValue(name)
  if (typeof value !== 'string' || value.length === 0) return { issue: NO_VAULT_KEY }
  return { value, updatedAt: row.data.updatedAt }
}

export function install(rt) {
  const file = join(rt.home, 'omni-model-keys.json')
  const seen = new Map()
  const notUsableSince = new Map()
  const retryAfter = new Map()
  let tail = Promise.resolve()
  let timer
  let ticking = false
  let disposed = false

  // The chain contains only release signals. A typed value stays in its own handler
  // while that handler waits for the previous operation to release the lock.
  function reserve() {
    const ready = tail
    let release
    tail = new Promise(resolve => { release = resolve })
    return { ready, release }
  }

  function readRecord() {
    try {
      return Record.parse(JSON.parse(readFileSync(file, 'utf8')))
    } catch (error) {
      return error.code === 'ENOENT' ? emptyRecord() : null
    }
  }

  async function store(record, key, entry) {
    const next = { version: 1, keys: { ...record.keys, [key]: entry } }
    await mkdir(rt.home, { recursive: true })
    const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
    const handle = await open(temp, 'wx', 0o600)
    try {
      try {
        await handle.writeFile(`${JSON.stringify(next, null, 2)}\n`)
      } finally {
        await handle.close()
      }
      await rename(temp, file)
    } finally {
      await unlink(temp).catch(() => {})
    }
    record.keys = next.keys
    armPoll(record)
  }

  function armPoll(record) {
    const needed = !disposed && record && Object.values(record.keys).some(entry => entry.mode === 'vault')
    if (needed && timer === undefined) {
      timer = setInterval(tick, POLL_MS)
      timer.unref()
    } else if (!needed && timer !== undefined) {
      clearInterval(timer)
      timer = undefined
    }
  }

  const readOnlyReason = () => typeof rt.readOnly === 'function' ? rt.readOnly() : READ_ONLY
  const requireWritable = () => {
    const reason = readOnlyReason()
    if (reason !== undefined) throw refused(reason)
    if (disposed) throw refused(DID_NOT_CONFIRM)
  }

  function requireLocal(target) {
    if (!target) throw refused(DID_NOT_CONFIRM)
    if (!cleanOmniUrl(target.url) || !isLoopback(target.url)) throw refused(LOCAL_ONLY)
  }

  async function request(target, method, path, body) {
    try {
      return await rt.omniRequest(method, path, { ...target, body, redirect: 'manual' })
    } catch {
      throw refused(DID_NOT_CONFIRM)
    }
  }

  function discard(response) {
    void response?.body?.cancel().catch(() => {})
  }

  async function requireScope(target) {
    const response = await request(target, 'POST', '/auth/validate')
    if (!response?.ok) {
      discard(response)
      if (response?.status !== 401 && response?.status !== 403) throw refused(DID_NOT_CONFIRM)
    }
    const access = Access.safeParse(response.ok ? await response.json().catch(() => null) : null)
    if (!access.success || !scopeAllows(access.data.data.scopes, 'settings:write')) {
      throw failureOf(SCOPE_REQUIRED, 'scope')
    }
  }

  async function requireSecret(target, key) {
    const response = await request(target, 'GET', `/settings/${key}`)
    if (response?.status !== 200) {
      discard(response)
      if (response?.status !== 404) throw refused(DID_NOT_CONFIRM)
    }
    const secret = Secret.safeParse(response.status === 200 ? await response.json().catch(() => null) : null)
    if (!secret.success) throw failureOf(SECRET_REQUIRED, 'secret')
  }

  async function putKey(target, targetId, key, value) {
    if (targetId !== await rt.omniTargetId()) throw refused(LINK_CHANGED)
    requireWritable()
    const response = await request(target, 'PUT', `/settings/${key}`, { value, reason: 'Model key saved from Automagik' })
    const confirmed = response?.ok === true
    discard(response)
    if (!confirmed) throw refused(DID_NOT_CONFIRM)
  }

  function publicRow(key, record, targetId) {
    if (record === null) return { key, status: 'record-damaged' }
    const entry = record.keys[key]
    if (!entry) return { key, status: 'untouched' }
    if (entry.mode === 'direct') {
      if (entry.targetId !== undefined && entry.targetId !== targetId) return { key, status: 'link-changed' }
      return { key, status: entry.at === null ? 'unconfirmed' : 'direct', at: entry.at }
    }
    const { name, at } = entry
    if (entry.targetId !== targetId) return { key, name, status: 'link-changed' }
    if (entry.delivered.kind === 'clear') return { key, name, status: 'cleared' }
    if (notUsableSince.has(key)) return { key, name, status: 'pending-clear' }
    return { key, name, at, status: 'vault' }
  }

  async function status() {
    const readOnly = readOnlyReason() ?? null
    let issue = null
    let targetId = null
    try {
      // Even a remote or read-only link has status for its existing records.
      const target = await rt.omniTarget()
      targetId = await rt.omniTargetId(target)
      if (!readOnly) {
        requireLocal(target)
        await requireScope(target)
        if (targetId !== await rt.omniTargetId()) issue = LINK_CHANGED
      }
    } catch (error) {
      issue = error instanceof ModelKeyRefusal ? error.message : DID_NOT_CONFIRM
    }
    if (!readOnly && !issue && targetId !== null) {
      for (const [key, retry] of retryAfter) {
        if (retry.code === 'scope' && retry.targetId === targetId) retryAfter.delete(key)
      }
    }
    const record = readRecord()
    return {
      revision: readOnly || issue || targetId === null ? null : revisionOf(targetId),
      readOnly, issue, vaultSupported: vaultSupported(rt),
      rows: KEY.options.map(key => publicRow(key, record, targetId)),
    }
  }

  async function save(body) {
    const parsed = Save.safeParse(body)
    if (!parsed.success) {
      throw invalid(body?.vaultName !== undefined && !NAME.safeParse(body.vaultName).success ? BAD_VAULT_NAME : DID_NOT_CONFIRM)
    }
    const { key, revision } = parsed.data
    const direct = 'value' in parsed.data
    const { ready, release } = reserve()
    await ready
    try {
      if (disposed) throw refused(DID_NOT_CONFIRM)
      requireWritable()
      const target = await rt.omniTarget()
      requireLocal(target)
      await requireScope(target)
      const targetId = await rt.omniTargetId(target)
      if (revision !== revisionOf(targetId)) throw refused(LINK_CHANGED)
      await requireSecret(target, key)
      const record = readRecord() ?? emptyRecord()
      if (direct) {
        if (targetId !== await rt.omniTargetId()) throw refused(LINK_CHANGED)
        requireWritable()
        await store(record, key, { mode: 'direct', targetId, at: null })
        seen.delete(key)
        notUsableSince.delete(key)
        retryAfter.delete(key)
        await putKey(target, targetId, key, parsed.data.value)
        await store(record, key, { mode: 'direct', targetId, at: Date.now() })
      } else {
        const name = parsed.data.vaultName
        const vault = vaultValue(rt, name)
        if (vault.issue) throw refused(vault.issue)
        await putKey(target, targetId, key, vault.value)
        await store(record, key, {
          mode: 'vault', name, targetId, delivered: { kind: 'value', vaultUpdatedAt: vault.updatedAt }, at: Date.now(),
        })
        seen.set(key, hmac(vault.value))
        notUsableSince.delete(key)
        retryAfter.delete(key)
      }
      return { saved: true }
    } catch (error) {
      // Files, credential resolution and other dependencies may put private details in errors.
      if (error instanceof ModelKeyRefusal) throw error
      throw refused(DID_NOT_CONFIRM)
    } finally {
      release()
    }
  }

  async function follow(record, key, entry) {
    const target = await rt.omniTarget()
    const targetId = await rt.omniTargetId(target)
    if (targetId !== entry.targetId) {
      notUsableSince.delete(key)
      retryAfter.delete(key)
      return
    }
    requireLocal(target)
    const vault = vaultValue(rt, entry.name)
    if (vault.issue === VAULT_UNSUPPORTED) return
    let delivered
    let digest
    let value = ''
    if (vault.issue) {
      const now = Date.now()
      const since = notUsableSince.get(key) ?? now
      notUsableSince.set(key, since)
      if (entry.delivered.kind === 'clear' || now - since < GRACE_MS) return
      delivered = { kind: 'clear', vaultUpdatedAt: null }
    } else {
      notUsableSince.delete(key)
      value = vault.value
      digest = hmac(value)
      const previous = seen.get(key)
      const changed = entry.delivered.kind === 'clear' || entry.delivered.vaultUpdatedAt !== vault.updatedAt ||
        (previous !== undefined && previous !== digest)
      if (!changed) {
        // After restart the persisted timestamp is the baseline. Seed the in-memory
        // comparison so changes that share a timestamp are visible on later ticks.
        seen.set(key, digest)
        retryAfter.delete(key)
        return
      }
      delivered = { kind: 'value', vaultUpdatedAt: vault.updatedAt }
    }
    const { vaultUpdatedAt } = delivered
    const last = entry.lastRefusal
    const sameRefusal = last?.vaultUpdatedAt === vaultUpdatedAt && last.targetId === targetId
    const retry = retryAfter.get(key)
    if (sameRefusal && retry !== undefined && Date.now() < retry.at) return
    try {
      await requireScope(target)
      await requireSecret(target, key)
      await putKey(target, targetId, key, value)
    } catch (error) {
      if (error.refusal === 'scope' || error.refusal === 'secret') {
        const sameCode = sameRefusal && last.code === error.refusal
        const delay = sameCode && retry !== undefined ? Math.min(retry.delay * 2, RETRY_MAX_MS) : RETRY_BASE_MS
        retryAfter.set(key, { code: error.refusal, targetId, at: Date.now() + delay, delay })
        if (!sameCode) {
          await store(record, key, { ...entry, lastRefusal: { code: error.refusal, vaultUpdatedAt, targetId } })
        }
      }
      return
    }
    await store(record, key, { mode: 'vault', name: entry.name, targetId, delivered, at: Date.now() })
    retryAfter.delete(key)
    if (digest === undefined) seen.delete(key)
    else seen.set(key, digest)
  }

  async function tick() {
    if (disposed || ticking) return
    ticking = true
    const { ready, release } = reserve()
    await ready
    try {
      if (disposed) return
      const record = readRecord()
      armPoll(record)
      for (const [key, entry] of Object.entries(record?.keys ?? {})) {
        if (disposed) break
        if (entry.mode === 'vault') await follow(record, key, entry).catch(() => {})
      }
    } finally {
      ticking = false
      release()
    }
  }

  rt.ctx.effect(() => rt.hooks.endpoint('omni-model-keys', status, { read: true }), 'omni-channels: omni-model-keys')
  rt.ctx.effect(() => rt.hooks.endpoint('omni-model-keys-save', save), 'omni-channels: omni-model-keys-save')
  rt.ctx.effect(() => {
    armPoll(readRecord())
    return () => {
      disposed = true
      armPoll(null)
      return tail
    }
  }, 'omni-channels: model keys poll')
}
