import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FORBIDDEN_CHANGE, FORBIDDEN_SEND, install, scopeAllows } from '../src/host/omni-channel-actions.js'
import { install as installOmni } from '../src/host/omni.js'
import { install as installHooks } from '@automagik/bots-dsh/src/host/extend.js'

const KEY = 'omni_sk_linked_secret'
const CHANNEL = '11111111-2222-4333-8444-555555555555'
const CHAT = '66666666-7777-4888-8999-aaaaaaaaaaaa'

// A host linked to an Omni whose answers come from `routes`: `"METHOD /path": (body) => [status, json]`.
// Every call is kept, with the key the host sent, so a test can read what reached omni.
function host(routes, extra = {}) {
  const calls = []
  const rt = {
    ctx: { effect: run => run() },
    omniRequest: async (method, path, { body, redirect, url, key = KEY } = {}) => {
      calls.push({ method, path, body, key, ...(redirect && { redirect, url }) })
      const route = routes[`${method} ${path}`]
      const [status, json] = route ? route(body) : [404, { error: { code: 'NOT_FOUND', message: `no route ${method} ${path}` } }]
      return new Response(JSON.stringify(json), { status })
    },
  }
  installHooks(rt)
  if (extra.omniLink) {
    const request = rt.omniRequest
    Object.assign(rt, extra, { config: {} })
    installOmni(rt)
    rt.omniRequest = request
  }
  install(rt)
  return { rt, calls, run: (endpoint, body) => rt.omniChannelEndpoint(endpoint, body) }
}

const created = body => [201, { data: { id: CHANNEL, name: body.name, channel: body.channel, isActive: true } }]

const PUBLIC_URL = 'server.public_url'
const CREDENTIAL_KEYS = ['slack.app.client_id', 'slack.app.client_secret', 'slack.app.signing_secret', 'slack.app.app_token']
const SLACK_VALUES = { clientId: 'fixture-id', clientSecret: 'fixture-client-secret', signingSecret: 'fixture-signing-secret', appToken: 'xapp-fixture-token' }
const SLACK_ROWS = Object.fromEntries(CREDENTIAL_KEYS.map((key, index) => [key, Object.values(SLACK_VALUES)[index]]))
const RESET_ORDER = [...CREDENTIAL_KEYS].reverse()
const RESET_AMBIGUOUS = 'Slack setup may have been reset. Check setup before trying again.'
const UPDATE_OMNI = 'To change the Slack app from here, update Omni first.'
const PUBLIC = 'https://channels.example:8443'
const CALLBACK = '/api/v2/slack/oauth/callback'
const manifestFor = redirect => 'https://api.slack.com/apps?' + new URLSearchParams({
  new_app: '1', manifest_json: JSON.stringify({ settings: { socket_mode_enabled: true }, oauth_config: { redirect_urls: [redirect] } }),
})

function slackHost(configure = () => {}) {
  const fixture = {
    link: { url: 'http://127.0.0.1:8882', key: KEY },
    store: {}, scopes: ['settings:write'], allowed: true, readonly: undefined, patchStatus: 200,
    capable: false, generation: 1, env: {},
  }
  configure(fixture)
  const routes = {
    'GET /slack/app': () => {
      fixture.onStatus?.()
      if (fixture.legacy) return [200, { configured: true }]
      const missing = [PUBLIC_URL, ...CREDENTIAL_KEYS].filter(key => !fixture.store[key] && !fixture.env[key])
      const redirectUrl = fixture.store[PUBLIC_URL] ? fixture.store[PUBLIC_URL] + CALLBACK : null
      return [200, { configured: missing.length === 0, missing, redirectUrl,
        manifestUrl: redirectUrl && (fixture.manifest ?? manifestFor(redirectUrl)), private: 'ignored',
        ...(fixture.capable && { settingsRevision: String(fixture.generation).padStart(43, '0') }) }]
    },
    'POST /auth/validate': () => {
      fixture.onValidate?.()
      return [200, { data: { valid: fixture.allowed, scopes: fixture.scopes } }]
    },
    'PATCH /settings': ({ settings }) => {
      if (fixture.patchStatus === 200) {
        Object.assign(fixture.store, settings)
        if (!fixture.freezeRevision) fixture.generation++
      } else fixture.onFailedPatch?.(settings)
      return [fixture.patchStatus, { items: Object.values(settings), error: { message: Object.values(settings).join(' ') } }]
    },
  }
  for (const key of CREDENTIAL_KEYS) routes[`DELETE /settings/${key}`] = () => {
    const injected = fixture.onDelete?.(key)
    if (injected) return injected
    if (!Object.hasOwn(fixture.store, key)) return [404, { error: { code: 'NOT_FOUND', details: { resourceType: 'Setting', resourceId: key } } }]
    delete fixture.store[key]
    fixture.generation++
    return [200, { success: true, private: SLACK_VALUES.clientSecret }]
  }
  return Object.assign(fixture, host(routes, { omniLink: () => fixture.link, readOnly: () => fixture.readonly }))
}

const configuredSlackHost = (configure = () => {}) => slackHost(fixture => {
  fixture.capable = true
  fixture.store = { [PUBLIC_URL]: PUBLIC, ...SLACK_ROWS }
  configure(fixture)
})
const slackWrites = fixture => fixture.calls.filter(call => call.method === 'PATCH' || call.method === 'DELETE')
const deletedSettings = fixture => fixture.calls.filter(call => call.method === 'DELETE').map(call => call.path.slice('/settings/'.length))

test('Slack setup authorizes an owner through the linked key and writes only the supplied settings', async () => {
  for (const scope of ['settings:write', 'settings:*', '*']) {
    const h = slackHost(h => { h.scopes = [scope] })
    assert.equal(h.rt.extended.endpointOf('omni-slack-app').read, true)
    assert.equal(h.rt.extended.endpointOf('omni-slack-app-save').read, false)
    const status = await h.run('omni-slack-app', { pageOrigin: 'null' })
    assert.equal(status.canConfigure, true)
    assert.equal(status.redirectUrl, null)
    const receipt = await h.run('omni-slack-app-save', {
      step: 'credentials', setupRevision: status.setupRevision, publicUrl: PUBLIC + '/', ...SLACK_VALUES,
    })
    assert.equal(receipt.configured, true)
    assert.match(receipt.setupRevision, /^[A-Za-z0-9_-]{43}$/)
    assert.equal(receipt.canConfigure, true)
    assert.equal(receipt.change, 'update-omni')
    for (const secret of Object.values(SLACK_VALUES)) assert.ok(!JSON.stringify(receipt).includes(secret))
    const patches = h.calls.filter(call => call.method === 'PATCH')
    assert.deepEqual(patches.map(patch => patch.body.settings),
      [{ [PUBLIC_URL]: PUBLIC, ...Object.fromEntries(CREDENTIAL_KEYS.map((key, i) => [key, Object.values(SLACK_VALUES)[i]])) }])
    assert.ok(h.calls.every(call => call.redirect === 'manual' && call.key === KEY))
    assert.equal(h.calls.filter(call => call.path === '/auth/validate').length, 2)
    assert.ok(h.calls.every(call => call.path !== '/settings' || call.method === 'PATCH'))
  }
})

test('Slack setup prepares the public origin before the manifest and reuses a stored prefix on completion', async () => {
  const h = slackHost()
  const status = await h.run('omni-slack-app')
  for (const publicUrl of [PUBLIC + '/prefix', PUBLIC + CALLBACK, 'http://channels.example', PUBLIC + '?hidden=1']) {
    await assert.rejects(h.run('omni-slack-app-save', { step: 'public-url', setupRevision: status.setupRevision, publicUrl }), { code: 'bot/invalid' })
  }
  await assert.rejects(h.run('omni-slack-app-save', {
    step: 'credentials', setupRevision: status.setupRevision, publicUrl: PUBLIC + '/prefix', ...SLACK_VALUES,
  }), { code: 'bot/invalid' })
  assert.ok(h.calls.every(call => call.method !== 'PATCH'))
  const prepared = await h.run('omni-slack-app-save', { step: 'public-url', setupRevision: status.setupRevision, publicUrl: PUBLIC })
  assert.equal(prepared.redirectUrl, PUBLIC + CALLBACK)
  assert.equal(prepared.manifestUrl, manifestFor(prepared.redirectUrl))
  assert.deepEqual(h.calls.find(call => call.method === 'PATCH').body.settings, { [PUBLIC_URL]: PUBLIC })
  h.store[PUBLIC_URL] += '/prefix'
  h.store[CREDENTIAL_KEYS[1]] = 'already-present'
  const legacy = await h.run('omni-slack-app')
  assert.equal(legacy.redirectUrl, h.store[PUBLIC_URL] + CALLBACK)
  const { clientSecret: _kept, ...supplied } = SLACK_VALUES
  const receipt = await h.run('omni-slack-app-save', { step: 'credentials', setupRevision: legacy.setupRevision, publicUrl: h.store[PUBLIC_URL], ...supplied })
  assert.equal(receipt.configured, true)
  const settings = h.calls.filter(call => call.method === 'PATCH').at(-1).body.settings
  assert.equal(Object.hasOwn(settings, PUBLIC_URL), false)
  assert.equal(Object.hasOwn(settings, CREDENTIAL_KEYS[1]), false)
})

test('Slack setup discards unsafe links and lets owners repair an unsafe stored address', async () => {
  const h = slackHost(h => { h.store[PUBLIC_URL] = 'https://user:secret@channels.example' })
  const repair = await h.run('omni-slack-app')
  assert.equal(repair.canConfigure, true)
  assert.equal(repair.redirectUrl, null)
  assert.equal(repair.manifestUrl, null)
  h.store[PUBLIC_URL] = PUBLIC
  for (const manifest of [manifestFor('https://different.example/callback'), 'https://api.slack.com.evil.example/apps?new_app=1', manifestFor(PUBLIC + CALLBACK) + '&new_app=1']) {
    h.manifest = manifest
    const status = await h.run('omni-slack-app')
    assert.equal(status.redirectUrl, PUBLIC + CALLBACK)
    assert.equal(status.manifestUrl, null)
  }
})

test('Slack setup can activate by saving just the public origin when all credentials already exist', async () => {
  const h = slackHost(h => {
    for (const [index, key] of CREDENTIAL_KEYS.entries()) h.store[key] = Object.values(SLACK_VALUES)[index]
  })
  const status = await h.run('omni-slack-app')
  assert.deepEqual(status.missing, [PUBLIC_URL])
  const receipt = await h.run('omni-slack-app-save', { step: 'public-url', setupRevision: status.setupRevision, publicUrl: PUBLIC })
  assert.equal(receipt.configured, true)
  assert.equal(receipt.manifestUrl, manifestFor(PUBLIC + CALLBACK))
  assert.deepEqual(h.calls.find(call => call.method === 'PATCH').body.settings, { [PUBLIC_URL]: PUBLIC })
})

test('Slack setup refuses changed links, read-only hosts, channel-only credentials, and remote HTTP without writing', async () => {
  const h = slackHost()
  const status = await h.run('omni-slack-app')
  const payload = { step: 'credentials', setupRevision: status.setupRevision, publicUrl: PUBLIC, ...SLACK_VALUES }
  h.readonly = 'Read-only'
  const validations = () => h.calls.filter(call => call.path === '/auth/validate').length
  assert.equal((await h.run('omni-slack-app')).canConfigure, false)
  assert.equal(validations(), 1)
  await assert.rejects(h.run('omni-slack-app-save', payload), { code: 'bot/refused' })
  h.readonly = undefined
  h.scopes = ['instances:write']
  assert.equal((await h.run('omni-slack-app')).canConfigure, false)
  await assert.rejects(h.run('omni-slack-app-save', payload), { code: 'bot/refused' })
  h.scopes = ['settings:write']
  h.onValidate = () => { h.link = { ...h.link, key: 'fixture-other-key' } }
  await assert.rejects(h.run('omni-slack-app-save', payload), /setup changed/)
  h.link = { ...h.link, url: 'http://channels.example' }
  assert.equal((await h.run('omni-slack-app')).canConfigure, false)
  await assert.rejects(h.run('omni-slack-app-save', payload), { code: 'bot/refused' })
  assert.ok(h.calls.every(call => call.method !== 'PATCH'))
})

test('Slack replacement keeps missing credentials last and exposes only a fixed ambiguous result after a partial write', async () => {
  const h = slackHost(h => {
    h.store[PUBLIC_URL] = PUBLIC
    h.store[CREDENTIAL_KEYS[0]] = 'previous-id'
    h.store[CREDENTIAL_KEYS[2]] = 'previous-signing-secret'
    h.patchStatus = 500
    h.onFailedPatch = settings => { h.store[CREDENTIAL_KEYS[0]] = settings[CREDENTIAL_KEYS[0]] }
  })
  const { setupRevision } = await h.run('omni-slack-app')
  const payload = { step: 'credentials', setupRevision, publicUrl: PUBLIC, ...SLACK_VALUES }
  await assert.rejects(h.run('omni-slack-app-save', payload), /replace the Slack app/)
  await assert.rejects(h.run('omni-slack-app-save', { ...payload, appToken: '***', replaceApp: true }), { code: 'bot/invalid' })
  const results = await Promise.allSettled([
    h.run('omni-slack-app-save', { ...payload, replaceApp: true }),
    h.run('omni-slack-app-save', { ...payload, replaceApp: true }),
  ])
  assert.ok(results.every(result => result.status === 'rejected'))
  const diagnostics = results.map(result => String(result.reason.stack))
  assert.ok(diagnostics.some(message => message.includes('may have been saved')))
  assert.ok(diagnostics.some(message => message.includes('already being saved')))
  for (const secret of Object.values(SLACK_VALUES)) assert.ok(diagnostics.every(message => !message.includes(secret)))
  const writes = h.calls.filter(call => call.method === 'PATCH')
  assert.equal(writes.length, 1)
  assert.deepEqual(Object.keys(writes[0].body.settings), [CREDENTIAL_KEYS[0], CREDENTIAL_KEYS[2], CREDENTIAL_KEYS[1], CREDENTIAL_KEYS[3]])
  assert.equal((await h.run('omni-slack-app')).configured, false)
})

test('configured Slack status validates eligible owners and checks that the link stayed put', async () => {
  for (const scope of ['*', 'settings:*', 'settings:write']) {
    const h = configuredSlackHost(h => { h.scopes = [scope] })
    const status = await h.run('omni-slack-app')
    assert.equal(status.canConfigure, true)
    assert.equal(status.change, 'available')
    assert.match(status.setupRevision, /^[A-Za-z0-9_-]{43}$/)
    assert.equal(h.calls.filter(call => call.path === '/auth/validate').length, 1)
  }
  for (const [deny, validates] of [
    [h => { h.readonly = 'locked' }, 0],
    [h => { h.scopes = ['instances:write'] }, 1],
    [h => { h.link.url = 'http://channels.example' }, 0],
    [h => { h.legacy = true }, 0],
  ]) {
    const h = configuredSlackHost(deny)
    const status = await h.run('omni-slack-app')
    assert.equal(status.canConfigure, false)
    assert.equal(status.setupRevision, null)
    assert.equal(status.change, null)
    assert.equal(h.calls.filter(call => call.path === '/auth/validate').length, validates)
  }
  const h = configuredSlackHost()
  h.onValidate = () => { h.link = { ...h.link, key: 'other-fixture-key' } }
  await assert.rejects(h.run('omni-slack-app'), { message: 'Could not read Slack setup from Omni. Check for updates and try again.' })
})

test('configured Slack save requires full replacement and observes its new revision', async () => {
  const h = configuredSlackHost()
  const { setupRevision } = await h.run('omni-slack-app')
  const payload = { step: 'credentials', setupRevision, publicUrl: PUBLIC, ...SLACK_VALUES }
  await assert.rejects(h.run('omni-slack-app-save', payload), { message: 'Choose to replace the Slack app and enter all four credentials.' })
  for (const clientSecret of [undefined, '********']) {
    await assert.rejects(h.run('omni-slack-app-save', { ...payload, clientSecret, replaceApp: true }), { message: 'Paste the Slack Client Secret.' })
  }
  assert.equal(slackWrites(h).length, 0)
  const fresh = await h.run('omni-slack-app-save', { ...payload, replaceApp: true })
  assert.equal(fresh.configured, true)
  assert.notEqual(fresh.setupRevision, setupRevision)
  assert.deepEqual(slackWrites(h).map(call => [call.method, Object.keys(call.body.settings)]), [['PATCH', CREDENTIAL_KEYS]])

  h.freezeRevision = true
  await assert.rejects(h.run('omni-slack-app-save', { ...payload, setupRevision: fresh.setupRevision, replaceApp: true }), {
    message: 'Slack settings may have been saved. Check setup before trying again.',
  })
  h.freezeRevision = false
  const nextUrl = 'https://second.example'
  const urlReceipt = await h.run('omni-slack-app-save', { step: 'public-url', setupRevision: fresh.setupRevision, publicUrl: nextUrl })
  assert.equal(urlReceipt.configured, true)
  assert.notEqual(urlReceipt.setupRevision, fresh.setupRevision)
  assert.deepEqual(slackWrites(h).at(-1).body.settings, { [PUBLIC_URL]: nextUrl })

  const old = configuredSlackHost(h => { h.capable = false })
  const oldStatus = await old.run('omni-slack-app')
  await assert.rejects(old.run('omni-slack-app-save', { ...payload, replaceApp: true, setupRevision: oldStatus.setupRevision }), { message: UPDATE_OMNI })
  assert.equal(slackWrites(old).length, 0)
})

test('Slack reset visits all four rows in order, accepts only typed misses, and preserves the URL', async () => {
  for (const typed of [true, false]) {
    const h = configuredSlackHost(h => {
      delete h.store[CREDENTIAL_KEYS[2]]
      h.env[CREDENTIAL_KEYS[2]] = SLACK_VALUES.signingSecret
      if (!typed) h.onDelete = key => key === CREDENTIAL_KEYS[2] ? [404, { error: { message: SLACK_VALUES.signingSecret } }] : undefined
    })
    const { setupRevision } = await h.run('omni-slack-app')
    assert.equal(h.rt.extended.endpointOf('omni-slack-app-reset').read, false)
    const reply = await h.run('omni-slack-app-reset', { setupRevision })
    assert.deepEqual(deletedSettings(h), typed ? RESET_ORDER : RESET_ORDER.slice(0, 2))
    assert.equal(reply.resetComplete, typed)
    assert.equal(reply.redirectUrl, PUBLIC + CALLBACK)
    for (const secret of Object.values(SLACK_VALUES)) assert.equal(JSON.stringify(reply).includes(secret), false)
    assert.ok(slackWrites(h).every(call => call.redirect === 'manual' && call.key === KEY))
  }
})

test('Slack reset refuses ineligible calls before any deletion', async () => {
  for (const [change, message] of [
    [h => { h.readonly = 'locked' }, /cannot change Omni/],
    [h => { h.scopes = ['instances:write'] }, /cannot change Omni/],
    [h => { h.onValidate = () => { h.link = { ...h.link, key: 'other-fixture-key' } } }, /setup changed/],
    [h => { h.link.url = 'http://channels.example' }, /cannot change Omni/],
    [h => { h.generation++ }, /setup changed/],
  ]) {
    const h = configuredSlackHost()
    const { setupRevision } = await h.run('omni-slack-app')
    change(h)
    await assert.rejects(h.run('omni-slack-app-reset', { setupRevision }), message)
    assert.equal(slackWrites(h).length, 0)
  }
  for (const [configure, message] of [
    [h => { h.capable = false }, UPDATE_OMNI],
    [h => { h.store = { [PUBLIC_URL]: PUBLIC } }, 'Slack setup changed. Check setup before trying again.'],
  ]) {
    const h = configuredSlackHost(configure)
    const { setupRevision } = await h.run('omni-slack-app')
    await assert.rejects(h.run('omni-slack-app-reset', { setupRevision }), { message })
    await assert.rejects(h.run('omni-slack-app-reset', { setupRevision, clientSecret: SLACK_VALUES.clientSecret }), {
      message: 'Check the Slack app setup fields.',
    })
    assert.equal(slackWrites(h).length, 0)
  }
})

test('a link that cannot write settings hears that whatever revision it sends', async () => {
  const forbidden = { code: 'bot/refused', message: 'This Omni link cannot change Omni’s global settings.' }
  const changed = { code: 'bot/invalid', message: 'Slack setup changed. Check setup before trying again.' }
  const both = revision => [
    ['omni-slack-app-reset', { setupRevision: revision }],
    ['omni-slack-app-save', { step: 'credentials', replaceApp: true, setupRevision: revision, publicUrl: PUBLIC, ...SLACK_VALUES }],
  ]
  for (const [stale, forged] of [
    [h => { h.generation++ }, false],
    [h => { h.link = { ...h.link, key: 'fixture-limited-key' } }, false],
    [() => {}, true],
  ]) {
    const h = configuredSlackHost()
    const { setupRevision } = await h.run('omni-slack-app')
    const sent = forged ? 'A'.repeat(43) : setupRevision
    const rows = structuredClone(h.store)
    stale(h)
    h.scopes = ['instances:read', 'instances:write', 'chats:read']
    for (const [endpoint, body] of both(sent)) await assert.rejects(h.run(endpoint, body), forbidden)
    h.scopes = ['settings:write']
    for (const [endpoint, body] of both(sent)) await assert.rejects(h.run(endpoint, body), changed)
    assert.equal(slackWrites(h).length, 0)
    assert.deepEqual(h.store, rows)
  }

  const down = configuredSlackHost()
  const owner = await down.run('omni-slack-app')
  down.onStatus = () => { throw new Error('offline') }
  down.allowed = false
  for (const [endpoint, body] of both(owner.setupRevision)) {
    await assert.rejects(down.run(endpoint, body), {
      code: 'bot/refused', message: 'Could not read Slack setup from Omni. Check for updates and try again.',
    })
  }
  assert.equal(slackWrites(down).length, 0)
})

test('Slack reset stops when the target or write access changes between deletes', async () => {
  for (const move of [h => { h.link = { ...h.link, key: 'other-fixture-key' } }, h => { h.readonly = 'locked' }]) {
    const h = configuredSlackHost()
    const { setupRevision } = await h.run('omni-slack-app')
    h.onDelete = () => { move(h) }
    await assert.rejects(h.run('omni-slack-app-reset', { setupRevision }), { message: RESET_AMBIGUOUS })
    assert.deepEqual(deletedSettings(h), RESET_ORDER.slice(0, 1))
    assert.equal(h.calls.at(-1).method, 'DELETE')
  }
})

test('Slack reset and save hold the same lock', async () => {
  const h = configuredSlackHost()
  const { setupRevision } = await h.run('omni-slack-app')
  const results = await Promise.allSettled([
    h.run('omni-slack-app-reset', { setupRevision }),
    h.run('omni-slack-app-save', { step: 'credentials', setupRevision, replaceApp: true, publicUrl: PUBLIC, ...SLACK_VALUES }),
  ])
  assert.deepEqual(results.map(result => result.status).sort(), ['fulfilled', 'rejected'])
  const message = results.find(result => result.status === 'rejected').reason.message
  assert.equal(message, 'Slack setup is already being saved. Try again in a moment.')
  for (const secret of Object.values(SLACK_VALUES)) assert.equal(message.includes(secret), false)
})

test('scopes allow what the API allows: "*", the scope, or its namespace', () => {
  assert.equal(scopeAllows(['*'], 'instances:write'), true)
  assert.equal(scopeAllows(['instances:*'], 'instances:write'), true)
  assert.equal(scopeAllows(['instances:write'], 'instances:write'), true)
  assert.equal(scopeAllows(['instances:read', 'messages:*'], 'instances:write'), false)
})

test('what the key may change comes from /auth/validate; an Omni that cannot say is tried', async () => {
  const scoped = host({ 'POST /auth/validate': () => [200, { data: { valid: true, scopes: ['instances:read', 'messages:*'] } }] })
  assert.deepEqual(await scoped.run('omni-channel-abilities'), { changeChannels: false, send: true })
  const old = host({})
  assert.deepEqual(await old.run('omni-channel-abilities'), { changeChannels: true, send: true })
})

test('adding WhatsApp creates the channel, then shows the real code until omni says connected', async () => {
  let scans = 0
  const { run, calls } = host({
    'POST /instances': created,
    [`GET /instances/${CHANNEL}/status`]: () => (scans++ < 1 ? [200, { data: { state: 'qr', isConnected: false } }] : [200, { data: { state: 'connected', isConnected: true, profileName: 'Felipe', ownerIdentifier: '5511999999999@s.whatsapp.net' } }]),
    [`GET /instances/${CHANNEL}/qr`]: () => [200, { data: { qr: '2@real-baileys-qr,abc,def', expiresAt: '2026-10-23T20:00:00.000Z' } }],
  })
  assert.deepEqual(await run('omni-channel-create', { type: 'whatsapp-baileys', name: 'Sales' }), { id: CHANNEL, type: 'whatsapp-baileys', name: 'Sales' })
  assert.deepEqual(calls[0].body, { name: 'Sales', channel: 'whatsapp-baileys' })
  const waiting = await run('omni-channel-pairing', { id: CHANNEL })
  assert.equal(waiting.connected, false)
  assert.equal(waiting.qr, '2@real-baileys-qr,abc,def')
  const done = await run('omni-channel-pairing', { id: CHANNEL })
  assert.equal(done.connected, true)
  assert.equal(done.qr, null)
  assert.equal(done.detail, 'Felipe')
  // A connected channel is no longer this flow's to delete.
  assert.deepEqual(await run('omni-channel-cancel', { id: CHANNEL }), { removed: false })
  assert.equal(calls.some(call => call.method === 'DELETE'), false)
})

test('a phone number gets the code omni asks WhatsApp for', async () => {
  const { run, calls } = host({ [`POST /instances/${CHANNEL}/pair`]: () => [200, { data: { code: 'K7QX-4M2P', expiresIn: 60 } }] })
  assert.deepEqual(await run('omni-channel-phone-code', { id: CHANNEL, phone: '+55 11 91234-5678' }), { code: 'K7QX-4M2P', expiresIn: 60 })
  assert.deepEqual(calls[0].body, { phoneNumber: '+5511912345678' })
  await assert.rejects(run('omni-channel-phone-code', { id: CHANNEL, phone: 'call me' }), { code: 'bot/invalid' })
})

test('a token channel is created with its token; a missing token is refused before omni', async () => {
  const { run, calls } = host({ 'POST /instances': created })
  await assert.rejects(run('omni-channel-create', { type: 'telegram', name: 'Helper' }), { code: 'bot/invalid' })
  assert.equal(calls.length, 0)
  await run('omni-channel-create', { type: 'telegram', name: 'Helper', token: '123456:ABC-def_ghi' })
  assert.deepEqual(calls[0].body, { name: 'Helper', channel: 'telegram', token: '123456:ABC-def_ghi' })
  // Types the page cannot pair are not created here.
  await assert.rejects(run('omni-channel-create', { type: 'slack', name: 'Slack', token: 'xoxb-1234567890' }), { code: 'bot/invalid' })
})

test('create redacts every occurrence of the submitted token from API errors before returning to the page', async () => {
  const token = `824600000:${'a'.repeat(35)}`
  const { run } = host({ 'POST /instances': () => [500, { error: { message: `Refused ${token}; retry ${token}` } }] })
  await assert.rejects(run('omni-channel-create', { type: 'telegram', name: 'Helper', token: ` ${token} ` }), error => {
    assert.equal(error.code, 'bot/refused')
    assert.equal(error.message, 'Refused [REDACTED]; retry [REDACTED]')
    assert.equal(String(error.stack).includes(token), false)
    assert.equal(error.cause, undefined)
    return true
  })
})

test('create never echoes the token even when Omni puts it in receipt text', async () => {
  const token = `824600000:${'b'.repeat(35)}`
  const { run } = host({ 'POST /instances': () => [201, { data: { id: CHANNEL, channel: 'telegram', name: token, token } }] })
  assert.deepEqual(await run('omni-channel-create', { type: 'telegram', name: 'Helper', token }), { id: CHANNEL, type: 'telegram', name: '[REDACTED]' })
})

test('cancelling deletes only a channel this flow created and that has not connected', async () => {
  const { run, calls } = host({ 'POST /instances': created, [`DELETE /instances/${CHANNEL}`]: () => [200, { success: true }] })
  const other = '99999999-2222-4333-8444-555555555555'
  assert.deepEqual(await run('omni-channel-cancel', { id: other }), { removed: false })
  await run('omni-channel-create', { type: 'whatsapp-baileys', name: 'Sales' })
  assert.deepEqual(await run('omni-channel-cancel', { id: CHANNEL }), { removed: true })
  assert.deepEqual(calls.filter(call => call.method === 'DELETE').map(call => call.path), [`/instances/${CHANNEL}`])
  // Once is enough.
  assert.deepEqual(await run('omni-channel-cancel', { id: CHANNEL }), { removed: false })
})

test('reconnect, resume, pause and a new token call omni\'s own routes', async () => {
  const ok = () => [200, { data: { status: 'connecting' } }]
  const { run, calls } = host({ [`POST /instances/${CHANNEL}/connect`]: ok, [`POST /instances/${CHANNEL}/disconnect`]: () => [200, { success: true }] })
  for (const action of ['reconnect', 'resume', 'pause']) await run('omni-channel-act', { id: CHANNEL, action })
  await run('omni-channel-act', { id: CHANNEL, action: 'token', token: '123456:NEW-token' })
  assert.deepEqual(calls.map(call => [call.method, call.path, call.body]), [
    ['POST', `/instances/${CHANNEL}/connect`, {}],
    ['POST', `/instances/${CHANNEL}/connect`, {}],
    ['POST', `/instances/${CHANNEL}/disconnect`, undefined],
    ['POST', `/instances/${CHANNEL}/connect`, { token: '123456:NEW-token' }],
  ])
  await assert.rejects(run('omni-channel-act', { id: CHANNEL, action: 'unknown' }), { code: 'bot/invalid' })
})

test('explicit delete uses the standard write endpoint for an existing instance, not pending cancellation', async () => {
  const { run, calls, rt } = host({ [`DELETE /instances/${CHANNEL}`]: () => [200, { success: true }] })
  assert.deepEqual(await run('omni-channel-cancel', { id: CHANNEL }), { removed: false })
  assert.deepEqual(await run('omni-channel-act', { id: CHANNEL, action: 'delete' }), { ok: true })
  assert.deepEqual(calls.map(({ method, path, body }) => [method, path, body]), [['DELETE', `/instances/${CHANNEL}`, undefined]])
  // The same registration as pause/create: not a read and no custom permission bypass.
  assert.equal(rt.extended.endpointOf('omni-channel-act').read, false)
  assert.equal(rt.extended.endpointOf('omni-channel-cancel').read, false)
  assert.equal(rt.extended.endpointOf('omni-channel-abilities').read, true)
  await assert.rejects(run('omni-channel-act', { id: '../bad', action: 'delete' }), { code: 'bot/invalid' })
  assert.equal(calls.length, 1)
})

test('delete propagates API failures and the existing permission model', async () => {
  const malformed = host({ [`DELETE /instances/${CHANNEL}`]: () => [200, { success: false }] })
  await assert.rejects(malformed.run('omni-channel-act', { id: CHANNEL, action: 'delete' }), { code: 'bot/invalid', message: 'Omni did not confirm instance deletion' })
  const unreachable = host({ [`DELETE /instances/${CHANNEL}`]: () => { throw new Error('Offline') } })
  await assert.rejects(unreachable.run('omni-channel-act', { id: CHANNEL, action: 'delete' }), { code: 'bot/refused', message: 'Could not reach your Omni. Try again in a moment.' })
  for (const status of [401, 403, 404, 500]) {
    const { run } = host({ [`DELETE /instances/${CHANNEL}`]: () => [status, { error: { message: 'Try again later' } }] })
    await assert.rejects(run('omni-channel-act', { id: CHANNEL, action: 'delete' }), {
      code: 'bot/refused', message: status === 401 || status === 403 ? FORBIDDEN_CHANGE : 'Try again later',
    })
  }
})

test('a reply goes to the chat\'s own instance and address; refusals say why', async () => {
  const { run, calls } = host({
    [`GET /chats/${CHAT}`]: () => [200, { data: { id: CHAT, instanceId: CHANNEL, externalId: '5511988887777@s.whatsapp.net' } }],
    'POST /messages/send': () => [200, { data: { messageId: 'x' } }],
  })
  // The channel's id for the message comes back: the chat page knows Omni's row for it by it (#1773).
  assert.deepEqual(await run('omni-send', { chatId: CHAT, text: 'Oi!' }), { sent: true, messageId: 'x' })
  assert.deepEqual(calls[1].body, { instanceId: CHANNEL, to: '5511988887777@s.whatsapp.net', text: 'Oi!' })
  await assert.rejects(run('omni-send', { chatId: CHAT, text: '   ' }), { code: 'bot/invalid' })

  const denied = host({ [`GET /chats/${CHAT}`]: () => [200, { data: { id: CHAT, instanceId: CHANNEL, externalId: 'x' } }], 'POST /messages/send': () => [403, { error: { code: 'FORBIDDEN' } }] })
  await assert.rejects(denied.run('omni-send', { chatId: CHAT, text: 'Oi!' }), { code: 'bot/refused', message: FORBIDDEN_SEND })
  const scoped = host({ 'POST /instances': () => [403, { error: { code: 'FORBIDDEN' } }] })
  await assert.rejects(scoped.run('omni-channel-create', { type: 'whatsapp-baileys', name: 'Sales' }), { code: 'bot/refused', message: FORBIDDEN_CHANGE })
  const taken = host({ 'POST /instances': () => [409, { error: { code: 'CONFLICT', message: 'An instance named Sales exists' } }] })
  await assert.rejects(taken.run('omni-channel-create', { type: 'whatsapp-baileys', name: 'Sales' }), { message: 'An instance named Sales exists' })
})

test('settings whitelist reads and PATCH only validated dirty fields on the same id', async () => {
  const { run, calls } = host({
    [`GET /instances/${CHANNEL}`]: () => [200, { data: { id: CHANNEL, name: 'Existing', channel: 'whatsapp-business', processAudio: false, metaAppId: '12345678', agentId: null, agentProviderId: null, metaAccessToken: 'must-not-return', unknown: 'ignored' } }],
    // The channel's own agent is empty; a route assigns one of its chats an agent, so the
    // page can say who answers instead of "No agent".
    [`GET /instances/${CHANNEL}/routes`]: () => [200, { items: [{ id: CHAT, scope: 'chat', chatId: CHAT, agentId: CHAT, isActive: true }] }],
    [`PATCH /instances/${CHANNEL}`]: () => [200, { data: { metaAccessToken: 'must-not-return' } }],
    'GET /agents?limit=200': () => [200, { items: [{ id: CHAT, name: 'Helper', apiKey: 'must-not-return' }] }],
  })
  assert.deepEqual(await run('omni-channel-settings', { id: CHANNEL }), {
    settings: { processAudio: false, metaAppId: '12345678', agentId: null, agentProviderId: null },
    answerers: { source: 'route', agents: [{ id: CHAT, name: 'Helper' }] },
  })
  const patch = { processAudio: false, inboundMaxAgeMinutes: 0, triggerReactions: [], sessionReset: null, agentId: CHAT }
  assert.deepEqual(await run('omni-channel-settings-save', { id: CHANNEL, patch }), { ok: true })
  assert.deepEqual(calls.find(call => call.method === 'PATCH'), { method: 'PATCH', path: `/instances/${CHANNEL}`, body: patch, key: KEY })
  assert.deepEqual(await run('omni-channel-agents'), { items: [{ id: CHAT, name: 'Helper' }] })
  for (const patch of [{ surprise: 1 }, { agentProviderId: CHAT }, { metaAccessToken: 'secret' }, { processAudio: null }, { agentId: 'wrong' }]) {
    await assert.rejects(run('omni-channel-settings-save', { id: CHANNEL, patch }), { code: 'bot/invalid' })
  }
  // One read of each: the channel, its routes and the agents, then the patch and the agents again.
  assert.deepEqual(calls.map(call => `${call.method} ${call.path}`), [
    `GET /instances/${CHANNEL}`, `GET /instances/${CHANNEL}/routes`, 'GET /agents?limit=200',
    `PATCH /instances/${CHANNEL}`, 'GET /agents?limit=200',
  ])
})

test('Business repair uses the existing id without creating or deleting even on failure', async () => {
  const fields = { id: CHANNEL, accessToken: 'fixture-reentered-token', phoneNumberId: '12345678', wabaId: '23456789', appId: '34567890' }
  for (const status of [200, 500, 403]) {
    const { run, calls } = host({ [`POST /instances/${CHANNEL}/whatsapp-business/connect`]: () => [status, { error: { message: fields.accessToken }, data: { token: fields.accessToken } }] })
    if (status === 200) assert.deepEqual(await run('omni-wab-repair', fields), { ok: true })
    else await assert.rejects(run('omni-wab-repair', fields), error => !error.message.includes(fields.accessToken) && (status !== 403 || error.message === FORBIDDEN_CHANGE))
    const { id: ignored, ...expected } = fields
    assert.deepEqual(calls, [{ method: 'POST', path: `/instances/${CHANNEL}/whatsapp-business/connect`, body: expected, key: KEY }])
    await assert.rejects(run('omni-wab-repair', { ...fields, accessToken: '' }), { code: 'bot/invalid' })
    assert.equal(calls.length, 1)
  }
})

test('settings preserve permission refusals and explain unsupported or invalid API fields', async () => {
  for (const status of [401, 403, 400, 404]) {
    const { run } = host({ [`PATCH /instances/${CHANNEL}`]: () => [status, { error: { message: 'Check the settings' } }] })
    await assert.rejects(run('omni-channel-settings-save', { id: CHANNEL, patch: { processAudio: false } }), error =>
      status === 400 ? /processAudio.*types.*update Omni/.test(error.message) : error.message === (status === 404 ? 'Check the settings' : FORBIDDEN_CHANGE))
  }
})

test('nothing the page gets back carries the key', async () => {
  const { run } = host({
    'POST /auth/validate': () => [200, { data: { scopes: ['*'], keyPrefix: 'omni_sk_1234…' } }],
    'POST /instances': created,
    [`GET /instances/${CHANNEL}/status`]: () => [200, { data: { state: 'qr' } }],
    [`GET /instances/${CHANNEL}/qr`]: () => [200, { data: { qr: 'code', expiresAt: null } }],
  })
  const replies = [
    await run('omni-channel-abilities'),
    await run('omni-channel-create', { type: 'whatsapp-baileys', name: 'Sales' }),
    await run('omni-channel-pairing', { id: CHANNEL }),
  ]
  assert.equal(JSON.stringify(replies).includes(KEY), false)
  assert.equal(JSON.stringify(replies).includes('omni_sk_'), false)
})

// -------------------------------------------------------------------------
// Kapso (#1676): Omni makes the Kapso calls; the host only relays the page's clicks.

const KAPSO_KEY = 'fixture-kapso-project-key'
const PNID = '106540352242922'
const KAPSO_NUMBERS = { data: { items: [{ phoneNumberId: PNID, wabaId: '102290129340398', displayPhoneNumber: '+1 555-000-0000', name: 'Fixture Store' }], webhookUrl: 'https://omni.example.com/api/v2/channels/whatsapp-business/webhook' } }

test('Kapso numbers: the list, whether Omni has a public address, and when a key is still needed', async () => {
  const listed = host({ 'GET /channels/whatsapp-business/kapso/numbers': () => [200, KAPSO_NUMBERS] })
  assert.deepEqual(await listed.run('omni-kapso-numbers'), { configured: true, numbers: KAPSO_NUMBERS.data.items, publicAddress: true })
  const noAddress = host({ 'GET /channels/whatsapp-business/kapso/numbers': () => [200, { data: { items: [], webhookUrl: null } }] })
  assert.equal((await noAddress.run('omni-kapso-numbers')).publicAddress, false)
  const noKey = host({ 'GET /channels/whatsapp-business/kapso/numbers': () => [409, { error: { code: 'KAPSO_NOT_CONFIGURED', message: 'no key' } }] })
  assert.deepEqual(await noKey.run('omni-kapso-numbers'), { configured: false })
  const badKey = host({ 'GET /channels/whatsapp-business/kapso/numbers': () => [502, { error: { code: 'KAPSO_KEY_REFUSED', message: 'Kapso refused to list its numbers: Invalid API key.' } }] })
  assert.deepEqual(await badKey.run('omni-kapso-numbers'), { configured: false, message: 'Kapso refused to list its numbers: Invalid API key.' })
  const multi = host({ 'GET /channels/whatsapp-business/kapso/numbers': () => [409, { error: { code: 'KAPSO_NOT_AVAILABLE', message: 'Connecting through Kapso is not available with multitenancy.' } }] })
  await assert.rejects(multi.run('omni-kapso-numbers'), { message: 'Connecting through Kapso is not available with multitenancy.' })
  await assert.rejects(host({}).run('omni-kapso-numbers'), { message: "This Omni can't connect through Kapso yet. Update Omni first." })
})

test('the Kapso key goes to Omni once and is never returned', async () => {
  const { run, calls } = host({ 'PUT /channels/whatsapp-business/kapso/key': () => [200, { data: { saved: true } }] })
  const reply = await run('omni-kapso-key', { apiKey: KAPSO_KEY })
  assert.deepEqual(reply, { saved: true })
  assert.deepEqual(calls, [{ method: 'PUT', path: '/channels/whatsapp-business/kapso/key', body: { apiKey: KAPSO_KEY }, key: KEY }])
  const refusedKey = host({ 'PUT /channels/whatsapp-business/kapso/key': () => [502, { error: { code: 'KAPSO_KEY_REFUSED', message: 'Kapso refused to list its numbers: Invalid API key.' } }] })
  await assert.rejects(refusedKey.run('omni-kapso-key', { apiKey: KAPSO_KEY }), error => error.message === 'Kapso refused to list its numbers: Invalid API key.' && !error.message.includes(KAPSO_KEY))
  await assert.rejects(run('omni-kapso-key', { apiKey: 'short' }), { code: 'bot/invalid' })
})

test('a Kapso setup link is made by Omni and only an https link is opened', async () => {
  const link = { url: 'https://app.kapso.ai/whatsapp/setup/abc', expiresAt: '2026-12-12T00:00:00Z' }
  assert.deepEqual(await host({ 'POST /channels/whatsapp-business/kapso/setup-link': () => [200, { data: link }] }).run('omni-kapso-setup-link'), link)
  const plain = host({ 'POST /channels/whatsapp-business/kapso/setup-link': () => [200, { data: { url: 'http://app.kapso.ai/x', expiresAt: null } }] })
  await assert.rejects(plain.run('omni-kapso-setup-link'), { message: 'Omni sent a setup link that is not https' })
})

test('connecting a Kapso number creates the channel, connects it, and removes it again when Omni refuses', async () => {
  const ok = host({
    'POST /instances': created,
    [`POST /instances/${CHANNEL}/whatsapp-business/kapso/connect`]: () => [200, { data: { instanceId: CHANNEL, status: 'connected', displayPhoneNumber: '+1 555-000-0000', qualityRating: 'GREEN', webhookUrl: 'https://omni.example.com/x' } }],
  })
  assert.deepEqual(await ok.run('omni-kapso-connect', { name: 'WhatsApp Business', phoneNumberId: PNID }), { id: CHANNEL, type: 'whatsapp-business', name: 'WhatsApp Business', detail: '+1 555-000-0000' })
  assert.deepEqual(ok.calls.map(call => `${call.method} ${call.path}`), ['POST /instances', `POST /instances/${CHANNEL}/whatsapp-business/kapso/connect`])
  assert.deepEqual(ok.calls[1].body, { phoneNumberId: PNID })

  const refusedConnect = host({
    'POST /instances': created,
    [`POST /instances/${CHANNEL}/whatsapp-business/kapso/connect`]: () => [502, { error: { code: 'KAPSO_ERROR', message: 'Kapso refused to create the number webhook: Url is not reachable.' } }],
    [`DELETE /instances/${CHANNEL}`]: () => [200, { success: true }],
  })
  await assert.rejects(refusedConnect.run('omni-kapso-connect', { name: 'WhatsApp Business', phoneNumberId: PNID }), { message: 'Kapso refused to create the number webhook: Url is not reachable.' })
  assert.equal(refusedConnect.calls.at(-1).method, 'DELETE')
})

test('the Kapso test message goes only to the typed number, through Omni', async () => {
  const { run, calls } = host({ 'POST /messages/send': () => [200, { data: { id: 'm1' } }] })
  assert.deepEqual(await run('omni-kapso-test', { id: CHANNEL, phone: '+1 (555) 000-0001' }), { sent: true })
  assert.deepEqual(calls[0].body, { instanceId: CHANNEL, to: '+15550000001', text: 'Omni test message: this WhatsApp Business number is connected.' })
  await assert.rejects(run('omni-kapso-test', { id: CHANNEL, phone: '12' }), { code: 'bot/invalid' })
})

const SLACK_TOKEN_CONNECT = 'omni-slack-token-connect'
const SLACK_TOKEN_REPAIR = 'omni-slack-token-repair'
const SLACK_TOKENS = { botToken: 'xoxb-synthetic-unit-bot', appToken: 'xapp-synthetic-unit-app' }
const TOKEN_INSTANCE = { data: { id: CHANNEL, channel: 'slack', slackConnectionMethod: null, slackAuthMode: null } }
const SLACK_CONNECT_PATH = `/instances/${CHANNEL}/connect`

test('Slack token actions validate their inputs and only send credentials on connect', async () => {
  const { rt, run, calls } = host({
    'POST /instances': created,
    [`GET /instances/${CHANNEL}`]: () => [200, TOKEN_INSTANCE],
    [`POST ${SLACK_CONNECT_PATH}`]: () => [200, { private: SLACK_TOKENS }],
  }, { omniLink: () => ({ url: PUBLIC, key: KEY }) })
  for (const [endpoint, input] of [
    [SLACK_TOKEN_CONNECT, { ...SLACK_TOKENS, force: true }],
    [SLACK_TOKEN_CONNECT, { ...SLACK_TOKENS, botToken: 'xoxb-' + 'a'.repeat(4096) }],
    [SLACK_TOKEN_CONNECT, { ...SLACK_TOKENS, appToken: 'xoxb-invalid-app' }],
    [SLACK_TOKEN_REPAIR, { ...SLACK_TOKENS, id: 'bad-id' }],
  ]) await assert.rejects(run(endpoint, input), { code: 'bot/invalid' })
  assert.deepEqual(calls, [])
  assert.equal(rt.extended.endpointOf(SLACK_TOKEN_CONNECT).read, false)
  assert.equal(rt.extended.endpointOf(SLACK_TOKEN_REPAIR).read, false)
  assert.deepEqual(await run(SLACK_TOKEN_CONNECT, SLACK_TOKENS), { id: CHANNEL, name: 'Slack', type: 'slack' })
  assert.deepEqual(await run(SLACK_TOKEN_REPAIR, { id: CHANNEL, botToken: SLACK_TOKENS.botToken }), { ok: true })
  assert.deepEqual(calls.map(({ method, path }) => [method, path]), [
    ['POST', '/instances'], ['POST', SLACK_CONNECT_PATH], ['GET', `/instances/${CHANNEL}`], ['POST', SLACK_CONNECT_PATH],
  ])
  assert.deepEqual(calls[0].body, { name: 'Slack', channel: 'slack' })
  assert.ok(calls[1].body.token === SLACK_TOKENS.botToken && calls[1].body.slackAppToken === SLACK_TOKENS.appToken)
  assert.ok(calls[3].body.token === SLACK_TOKENS.botToken && !Object.hasOwn(calls[3].body, 'slackAppToken'))
  assert.ok(calls.every(call => call.redirect === 'manual' && call.url === PUBLIC))
})

test('Slack token actions use fixed refusal lines and clean up only a new instance', async () => {
  const failed = 'Could not connect Slack. Check the tokens and try again.'
  const repairFailed = 'Could not reconnect. Check both tokens and try again.'
  const refused = 'Slack did not accept these tokens. Check both tokens and that Socket Mode is on, then try again.'
  const inUse = 'This Slack app is already connected here as a bot. Open that channel in Channels, or delete it before connecting again.'
  for (const [status, code, connectLine, repairLine] of [
    [403, 'FORBIDDEN', FORBIDDEN_CHANGE, FORBIDDEN_CHANGE],
    [409, 'SLACK_APP_TOKEN_IN_USE', inUse, inUse],
    [500, 'CONNECTION_FAILED', refused, repairFailed],
    [502, 'BAD_GATEWAY', failed, repairFailed],
  ]) {
    const { run, calls } = host({
      'POST /instances': created,
      [`GET /instances/${CHANNEL}`]: () => [200, TOKEN_INSTANCE],
      [`POST ${SLACK_CONNECT_PATH}`]: () => [status, { error: { code, message: Object.values(SLACK_TOKENS).join(' ') } }],
      [`DELETE /instances/${CHANNEL}`]: () => [200, { success: true }],
    }, { omniLink: () => ({ url: PUBLIC, key: KEY }) })
    await assert.rejects(run(SLACK_TOKEN_CONNECT, SLACK_TOKENS), { message: connectLine })
    await assert.rejects(run(SLACK_TOKEN_REPAIR, { id: CHANNEL, ...SLACK_TOKENS }), { message: repairLine })
    assert.deepEqual(calls.map(call => call.method), ['POST', 'POST', 'DELETE', 'GET', 'POST'])
    assert.equal(calls[2].path, `/instances/${CHANNEL}`)
    assert.equal(calls[2].redirect, 'manual')
  }
})
