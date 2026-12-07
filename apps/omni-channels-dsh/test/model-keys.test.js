import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install, LINK_CHANGED, SCOPE_REQUIRED, SECRET_REQUIRED } from '../src/host/model-keys.js'

const KEY = 'openai.api_key'
const NAME = 'MODEL_KEY'
const VALUE = 'SYNTH-MODEL-KEY'
const TARGET = { url: 'http://127.0.0.1:28882', key: 'SYNTH-LINK-KEY' }
const targetId = target => createHash('sha256').update(`${target.url}\n${target.key}`).digest('hex')

function host(t) {
  const home = mkdtempSync(join(tmpdir(), 'model-keys-unit-'))
  const file = join(home, 'omni-model-keys.json')
  const calls = []
  const endpoints = new Map()
  const cleanups = []
  const data = { target: { ...TARGET }, updatedAt: 1, value: VALUE, locked: false, scopes: ['settings:write'], secret: true, available: true }
  let poll
  let timers = 0
  let stopped = false
  const handle = { unref() { stopped = false } }
  t.mock.method(globalThis, 'setInterval', (run, ms) => {
    assert.equal(ms, 5000)
    assert.equal(poll, undefined)
    timers++
    poll = run
    return handle
  })
  t.mock.method(globalThis, 'clearInterval', (timer) => {
    assert.equal(timer, handle)
    stopped = true
    poll = undefined
  })

  const rt = {
    home,
    ctx: { effect(run) { const cleanup = run(); if (typeof cleanup === 'function') cleanups.push(cleanup) } },
    hooks: { endpoint(name, run, options) { endpoints.set(name, { run, options }) } },
    readOnly: () => data.locked ? 'This host is read-only.' : undefined,
    omniTarget: async () => data.target,
    omniTargetId: async (target = data.target) => targetId(target),
    secretSourcesPresent: () => true,
    capabilitySecretAvailable: name => data.available && name === NAME,
    secretsView: () => [{ name: NAME, updatedAt: data.updatedAt }],
    secretValue: () => data.value,
    omniRequest: async (method, path, options) => {
      calls.push([method, path])
      assert.equal(options.redirect, 'manual')
      if (path === '/auth/validate') return Response.json({ data: { valid: true, scopes: data.scopes } })
      if (method === 'GET') {
        data.duringPreflight?.()
        return Response.json({ data: { isSecret: data.secret } })
      }
      return data.put ? await data.put(options.body.value) : new Response(null, { status: 204 })
    },
  }
  const dispose = async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  }
  t.after(async () => {
    await dispose()
    rmSync(home, { recursive: true, force: true })
  })
  install(rt)
  const read = endpoints.get('omni-model-keys')
  const save = endpoints.get('omni-model-keys-save')
  return {
    calls, data, dispose, file, home, read, save, poll: () => poll?.(),
    timers: () => timers, stopped: () => stopped,
    record: () => JSON.parse(readFileSync(file, 'utf8')),
    saveWith: async (fields) => save.run({ key: KEY, revision: (await read.run()).revision, ...fields }),
  }
}

test('the status only validates access and Save permits one strict input mode on the catalog', async (t) => {
  const run = host(t)
  assert.deepEqual(run.read.options, { read: true })
  assert.equal(run.save.options, undefined)
  const { revision, rows } = await run.read.run()
  assert.deepEqual(run.calls, [['POST', '/auth/validate']])
  assert.equal(rows.length, 5)
  const base = { key: KEY, revision }
  for (const input of [
    { ...base }, { ...base, value: '' }, { ...base, value: 'X'.repeat(4097) },
    { ...base, value: VALUE, vaultName: NAME }, { ...base, vaultName: 'wrong-name' },
    { ...base, key: 'deepseek.anthropic_url', value: VALUE }, { ...base, revision: 4, value: VALUE },
    { ...base, value: VALUE, extra: true },
  ]) {
    await assert.rejects(run.save.run(input), { code: 'bot/invalid' })
  }
  assert.equal(run.calls.length, 1)
  assert.equal(existsSync(run.file), false)
  assert.equal(run.timers(), 0)
})

test('queued saves commit in order through a private record and consume no PUT response body', async (t) => {
  const run = host(t)
  const { revision } = await run.read.run()
  let entered
  let finish
  const firstPut = new Promise(resolve => { entered = resolve })
  const wait = new Promise(resolve => { finish = resolve })
  let puts = 0
  let cancelled = 0
  run.data.put = async () => {
    if (++puts === 1) {
      entered()
      await wait
    }
    return {
      ok: true,
      body: { cancel: async () => { cancelled++ } },
      json: async () => assert.fail('PUT bodies stay unread'),
    }
  }
  const first = run.save.run({ key: KEY, revision, value: VALUE })
  await firstPut
  const second = run.save.run({ key: KEY, revision, vaultName: NAME })
  const results = Promise.all([first, second])
  try {
    assert.deepEqual(run.record(), { version: 1, keys: { [KEY]: { mode: 'direct', targetId: targetId(TARGET), at: null } } })
    assert.equal(statSync(run.file).mode & 0o777, 0o600)
    assert.deepEqual(readdirSync(run.home), ['omni-model-keys.json'])
    assert.equal(puts, 1)
  } finally {
    finish()
    await results
  }
  const entry = run.record().keys[KEY]
  assert.deepEqual(entry, {
    mode: 'vault', name: NAME, targetId: targetId(TARGET), at: entry.at,
    delivered: { kind: 'value', vaultUpdatedAt: 1 },
  })
  assert.equal(statSync(run.file).mode & 0o777, 0o600)
  assert.deepEqual(readdirSync(run.home), ['omni-model-keys.json'])
  assert.equal(cancelled, 2)
  assert.equal(run.timers(), 1)
  await run.dispose()
  assert.equal(run.stopped(), true)
  await run.poll()
  assert.equal(puts, 2)
})

test('a damaged record stays intact until explicit Save and stops all sends', async (t) => {
  const run = host(t)
  await run.saveWith({ vaultName: NAME })
  writeFileSync(run.file, '{ damaged record')
  run.calls.length = 0
  const status = await run.read.run()
  assert.ok(status.rows.every(row => row.status === 'record-damaged'))
  await run.poll()
  assert.equal(run.stopped(), true)
  assert.deepEqual(run.calls, [['POST', '/auth/validate']])
  assert.equal(readFileSync(run.file, 'utf8'), '{ damaged record')
  await assert.rejects(run.saveWith({ vaultName: 'UNKNOWN_KEY' }), { code: 'bot/refused' })
  assert.equal(readFileSync(run.file, 'utf8'), '{ damaged record')
  await run.saveWith({ value: VALUE })
  assert.equal(run.record().keys[KEY].mode, 'direct')
})

test('a scope or metadata refusal is persisted once, then retried after Vault changes', async (t) => {
  const run = host(t)
  const { revision } = await run.read.run()
  const save = () => run.save.run({ key: KEY, revision, vaultName: NAME })
  await save()
  run.data.updatedAt = 2
  run.data.scopes = []
  run.calls.length = 0
  await run.poll()
  assert.deepEqual(run.record().keys[KEY].lastRefusal, { code: 'scope', vaultUpdatedAt: 2, targetId: targetId(TARGET) })
  await run.poll()
  assert.deepEqual(run.calls, [['POST', '/auth/validate']])
  await assert.rejects(save(), { message: SCOPE_REQUIRED })
  run.data.updatedAt = 3
  run.data.scopes = ['settings:write']
  run.data.secret = false
  run.calls.length = 0
  await run.poll()
  assert.deepEqual(run.record().keys[KEY].lastRefusal, { code: 'secret', vaultUpdatedAt: 3, targetId: targetId(TARGET) })
  await run.poll()
  assert.deepEqual(run.calls, [['POST', '/auth/validate'], ['GET', `/settings/${KEY}`]])
  await assert.rejects(save(), { message: SECRET_REQUIRED })
  run.data.updatedAt = 4
  run.data.secret = true
  await run.poll()
  assert.equal(run.record().keys[KEY].lastRefusal, undefined)
  assert.equal(run.record().keys[KEY].delivered.vaultUpdatedAt, 4)
  assert.equal(run.calls.filter(([method]) => method === 'PUT').length, 1)
})

test('the preflight cannot authorize a later target or a host that became read-only', async (t) => {
  const run = host(t)
  run.data.duringPreflight = () => { run.data.target = { ...TARGET, key: 'SYNTH-REPLACEMENT-LINK' } }
  await assert.rejects(run.saveWith({ value: VALUE }), { message: LINK_CHANGED })
  run.data.duringPreflight = () => { run.data.locked = true }
  await assert.rejects(run.saveWith({ value: VALUE }), { message: 'This host is read-only.' })
  assert.equal(run.calls.filter(([method]) => method === 'PUT').length, 0)
})

test('a direct save that fails preflight keeps the Vault registration and an unconfirmed PUT blocks replay', async (t) => {
  const run = host(t)
  const { revision } = await run.read.run()
  await run.save.run({ key: KEY, revision, vaultName: NAME })
  const before = run.record()
  await assert.rejects(run.save.run({ key: KEY, revision: 'stale', value: VALUE }), { message: LINK_CHANGED })
  run.data.scopes = []
  await assert.rejects(run.save.run({ key: KEY, revision, value: VALUE }), { message: SCOPE_REQUIRED })
  run.data.scopes = ['settings:write']
  run.data.secret = false
  await assert.rejects(run.save.run({ key: KEY, revision, value: VALUE }), { message: SECRET_REQUIRED })
  run.data.secret = true
  assert.deepEqual(run.record(), before)
  assert.equal(run.stopped(), false)
  run.data.updatedAt = 2
  await run.poll()
  assert.equal(run.record().keys[KEY].delivered.vaultUpdatedAt, 2)
  run.data.put = async () => new Response(null, { status: 500 })
  await assert.rejects(run.save.run({ key: KEY, revision, value: VALUE }), { code: 'bot/refused' })
  assert.deepEqual(run.record().keys[KEY], { mode: 'direct', targetId: targetId(TARGET), at: null })
  assert.equal(run.stopped(), true)
})

test('a refused Vault delivery or clear is retried with bounded backoff when scope returns', async (t) => {
  let now = 1_000_000
  t.mock.method(Date, 'now', () => now)
  const run = host(t)
  await run.saveWith({ vaultName: NAME })
  run.data.updatedAt = 2
  run.data.scopes = []
  run.calls.length = 0
  await run.poll()
  assert.deepEqual(run.record().keys[KEY].lastRefusal, { code: 'scope', vaultUpdatedAt: 2, targetId: targetId(TARGET) })
  await run.poll()
  assert.deepEqual(run.calls, [['POST', '/auth/validate']])
  now += 30_000
  await run.poll()
  assert.equal(run.calls.length, 2)
  run.data.scopes = ['settings:write']
  now += 30_000
  await run.poll()
  assert.equal(run.calls.length, 2)
  now += 30_000
  await run.poll()
  assert.equal(run.record().keys[KEY].lastRefusal, undefined)
  assert.equal(run.record().keys[KEY].delivered.vaultUpdatedAt, 2)
  run.data.available = false
  run.data.scopes = []
  await run.poll()
  now += 30_000
  run.calls.length = 0
  await run.poll()
  assert.deepEqual(run.record().keys[KEY].lastRefusal, { code: 'scope', vaultUpdatedAt: null, targetId: targetId(TARGET) })
  await run.poll()
  assert.deepEqual(run.calls, [['POST', '/auth/validate']])
  run.data.scopes = ['settings:write']
  now += 30_000
  await run.poll()
  assert.equal(run.record().keys[KEY].lastRefusal, undefined)
  assert.deepEqual(run.record().keys[KEY].delivered, { kind: 'clear', vaultUpdatedAt: null })
})

test('a direct save reports link-changed after linking a different Omni', async (t) => {
  const run = host(t)
  await run.saveWith({ value: VALUE })
  assert.equal((await run.read.run()).rows[0].status, 'direct')
  run.data.target = { ...TARGET, key: 'SYNTH-OTHER-LINK' }
  assert.equal((await run.read.run()).rows[0].status, 'link-changed')
  run.data.target = { ...TARGET }
  assert.equal((await run.read.run()).rows[0].status, 'direct')
})
