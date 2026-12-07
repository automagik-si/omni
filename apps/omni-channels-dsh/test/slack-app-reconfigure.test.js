import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { install as installHooks } from '@automagik/bots-dsh/src/host/extend.js'
import { install } from '../src/host/omni-channel-actions.js'
import { install as installOmni } from '../src/host/omni.js'
import { bundleClient, mount, nodes, plain, react, settle, text } from './client-stand-in.js'
import { omni } from './omni-client.js'

const BASE = 'https://channels.example'
const PUBLIC_URL = 'server.public_url'
const CALLBACK = '/api/v2/slack/oauth/callback'
const FIELDS = {
  clientId: 'slack.app.client_id', clientSecret: 'slack.app.client_secret',
  signingSecret: 'slack.app.signing_secret', appToken: 'slack.app.app_token',
}
const KEYS = Object.values(FIELDS)
const DELETE_ORDER = [...KEYS].reverse()
const credentials = name => ({
  clientId: `fixture-id-${name}`, clientSecret: `fixture-secret-${name}`,
  signingSecret: `fixture-signing-${name}`, appToken: `xapp-fixture-${name}`,
})
const A = credentials('a'), B = credentials('b'), C = credentials('c'), ENV = credentials('env')
const START_NONCE = 'fixture-nonce'
const CHANGE = 'Change Slack app'
const RESET = 'Reset Slack app'
const FINISH = 'Finish reset'
const CHANGED = 'Slack setup changed. Check setup before trying again.'
const FORBIDDEN = 'This Omni link cannot change Omni’s global settings.'
const UPDATE = 'To change the Slack app from here, update Omni first.'
const PARTIAL = 'Slack setup was only partly reset. Finish the reset, or enter all four credentials of one Slack app.'
const FAILED = 'Slack app reset did not finish. Nothing was removed.'
const AMBIGUOUS_RESET = 'Slack setup may have been reset. Check setup before trying again.'
const AMBIGUOUS_SAVE = 'Slack settings may have been saved. Check setup before trying again.'
const WARNING = 'This changes the app used when approving in Slack. Existing channels keep their saved credentials. To move an OAuth channel to the new app, authorize it again for the same workspace and identity.'
const SIGN_IN = 'A Slack sign-in that is in progress may need to be started again.'
const REMOVAL = 'Removes the four Slack app credentials saved in Omni. Approving in Slack needs a Slack app set up again.'
const json = (body, status = 200) => new Response(JSON.stringify(body), { status })
const manifest = redirectUrl => 'https://api.slack.com/apps?' + new URLSearchParams({
  new_app: '1', manifest_json: JSON.stringify({ settings: { socket_mode_enabled: true }, oauth_config: { redirect_urls: [redirectUrl] } }),
})

function fakeOmni({ legacy = false, envFields = [] } = {}) {
  const rows = new Map(), calls = []
  const env = new Map(envFields.map(field => [FIELDS[field], ENV[field]]))
  const ownerKey = 'fixture-owner-key'
  const fixture = {
    rows, calls, link: { url: BASE, key: ownerKey }, scopes: ['settings:write'], readOnly: undefined,
    patchFailure: null, deleteFailure: null, beforeDelete: null, failRead: false, done: false,
  }
  let version = 0, nextId = 0, deleteAttempts = 0
  const write = (key, value) => rows.set(key, { id: rows.get(key)?.id ?? ++nextId, value, updatedAt: ++version })
  const value = key => rows.get(key)?.value || env.get(key)
  const app = () => {
    const missing = [PUBLIC_URL, ...KEYS].filter(key => !value(key))
    const redirectUrl = value(PUBLIC_URL) ? value(PUBLIC_URL) + CALLBACK : null
    const status = { configured: missing.length === 0, missing, redirectUrl, manifestUrl: redirectUrl && manifest(redirectUrl) }
    if (!legacy) {
      const ids = [...rows.keys()].sort().map(key => [key, rows.get(key).id, rows.get(key).updatedAt])
      status.settingsRevision = createHash('sha256').update(JSON.stringify(ids)).digest('base64url')
    }
    return status
  }
  write(PUBLIC_URL, BASE)
  for (const [field, key] of Object.entries(FIELDS)) write(key, A[field])

  const rt = {
    ctx: { effect: run => run() }, config: {}, omniLink: () => fixture.link,
    readOnly: () => fixture.readOnly,
  }
  installHooks(rt)
  installOmni(rt)
  rt.omniRequest = async (method, path, { body, key } = {}) => {
    calls.push({ method, path, keys: Object.keys(body?.settings ?? {}).sort() })
    if (method === 'GET' && path === '/slack/app') return fixture.failRead ? json({}, 500) : json(app())
    if (method === 'POST' && path === '/auth/validate') {
      return json({ data: { valid: true, scopes: key === ownerKey ? fixture.scopes : ['instances:write'] } })
    }
    if (method === 'PATCH' && path === '/settings') {
      if (fixture.patchFailure === 'before') return json({ private: A.clientSecret }, 500)
      for (const [setting, input] of Object.entries(body.settings)) write(setting, input)
      if (fixture.patchFailure === 'after') throw new Error(B.clientSecret)
      return json({ private: B.clientSecret })
    }
    if (method === 'DELETE' && path.startsWith('/settings/')) {
      const setting = path.slice('/settings/'.length)
      const index = ++deleteAttempts
      await fixture.beforeDelete?.(index)
      const failure = fixture.deleteFailure?.[index]
      if (failure === '500') return json({ private: A.clientSecret }, 500)
      if (failure === '404') return json({ private: A.clientSecret }, 404)
      if (failure === 'throw') throw new Error(A.clientSecret)
      const removed = rows.delete(setting)
      if (failure === 'deleted-then-throw') throw new Error(A.clientSecret)
      return removed ? json({ private: A.clientSecret }) : json({
        error: { code: 'NOT_FOUND', details: { resourceType: 'Setting', resourceId: setting } },
      }, 404)
    }
    if (method === 'POST' && path === '/slack/oauth/start') {
      return json({ authorizeUrl: 'https://slack.com/oauth/v2/authorize?' + new URLSearchParams({ client_id: value(FIELDS.clientId) }), nonce: START_NONCE })
    }
    if (method === 'GET' && path === `/slack/oauth/result/${START_NONCE}`) {
      return json(fixture.done ? { status: 'done', instanceId: '11111111-2222-4333-8444-555555555555' } : { status: 'pending' })
    }
    return json({}, 404)
  }
  install(rt)
  return Object.assign(fixture, {
    write, writes: () => calls.filter(({ method }) => method === 'DELETE' || method === 'PATCH'),
    deleted: () => calls.filter(({ method }) => method === 'DELETE').map(({ path }) => path.slice('/settings/'.length)),
    run: (name, body) => rt.omniChannelEndpoint(name, body),
  })
}

async function open(t, fixture) {
  let clock = Date.now(), nextTimer = 0
  class FakeDate extends Date { static now() { return clock } }
  const timers = new Map(), replies = [], logs = [], rpc = [], pages = []
  const output = (...args) => logs.push(args.map(String).join(' '))
  const { LiveConnectFlow } = await bundleClient(["export { LiveConnectFlow } from './channel-connect-live.js'"], {
    team: { omni: { ...omni, call: async (name, body) => {
      rpc.push(name)
      const result = await fixture.run(name, plain(body))
      replies.push([name, result])
      return result
    } } },
    globals: { console: { log: output, warn: output, error: output, info: output, debug: output }, URL, Date: FakeDate,
      window: { location: { origin: BASE, href: BASE }, open: () => null },
      setTimeout: (fn, delay) => { timers.set(++nextTimer, { fn, at: clock + delay }); return nextTimer },
      clearTimeout: id => timers.delete(id) },
  })
  let page = { type: 'slack' }
  const ui = mount(() => react.createElement(LiveConnectFlow, {
    state: { page }, omni: { showPage: next => { page = next; pages.push(plain(next)) } },
    Tile: () => null, PreviewChip: () => null,
  }))
  t.after(() => ui.unmount())
  ui.draw()
  await settle()
  const element = (tag, match) => nodes(ui.draw()).find(node => node.type === tag && match(node))
  const approval = element('button', node => node.props.role === 'radio' &&
    node.children.some(child => child?.type === 'strong' && text(child) === 'Approve in Slack'))
  assert.ok(approval)
  approval.props.onClick()
  await settle()
  return {
    draw: ui.draw, replies, logs, rpc, pages,
    button: label => element('button', node => text(node) === label),
    link: label => element('a', node => text(node) === label),
    input: field => element('input', node => node.props.name === field),
    checkbox: () => element('input', node => node.props.type === 'checkbox'),
    submit: () => element('form', () => true).props.onSubmit({ preventDefault() {} }),
    async tick() {
      const [id, { fn, at }] = timers.entries().next().value
      timers.delete(id)
      clock = at
      await fn()
    },
  }
}

function click(ui, label) {
  const control = ui.button(label)
  assert.ok(control, `Expected ${label}`)
  return control.props.onClick()
}

function fill(ui, inputs) {
  for (const [field, value] of Object.entries(inputs)) ui.input(field).props.onChange({ target: { value } })
}

const last = (ui, name) => ui.replies.findLast(([endpoint]) => endpoint === name)?.[1]
const armReset = (ui, label = RESET) => click(ui, label)
const confirmReset = (ui, label = RESET) => click(ui, label)
const noDraft = ui => assert.ok(Object.keys(FIELDS).every(field => ui.input(field)?.props.value === ''))
const shows = (ui, message) => assert.ok(text(ui.draw()).includes(message), `Expected ${message}`)

function assertSaved(fixture, app) {
  assert.ok(Object.entries(FIELDS).every(([field, key]) => fixture.rows.get(key)?.value === app[field]), 'All four settings belong to the same app')
}

function assertClean(fixture, ui) {
  assert.ok(KEYS.every(key => !fixture.rows.has(key)))
  assert.equal(fixture.rows.get(PUBLIC_URL).value, BASE)
  shows(ui, 'Set up your Slack app')
  assert.equal(ui.input('publicUrl').props.value, BASE)
  assert.equal(ui.link('Create Slack App')?.props.href, manifest(BASE + CALLBACK))
  noDraft(ui)
  assert.equal(ui.checkbox(), undefined)
  assert.equal(ui.button(FINISH), undefined)
  assert.equal(ui.button(RESET), undefined)
}

function assertPrivate(ui) {
  const tree = ui.draw()
  const visible = [text(tree), JSON.stringify(ui.replies), ...ui.logs,
    ...nodes(tree).flatMap(node => [node.props?.value, node.props?.href])].join('\n')
  for (const { clientSecret, signingSecret, appToken } of [A, B, C, ENV]) {
    assert.ok(![clientSecret, signingSecret, appToken].some(value => visible.includes(value)), 'No secret in DOM, RPC replies or console')
  }
}

test('configured owner can change, reset and set up a Slack app again', async t => {
  const fixture = fakeOmni()
  const ui = await open(t, fixture)
  shows(ui, 'How should Omni join your workspace?')
  click(ui, CHANGE)
  shows(ui, WARNING)
  shows(ui, SIGN_IN)
  noDraft(ui)
  assert.ok(Object.keys(FIELDS).every(field => ui.input(field).props.placeholder === undefined))
  assert.equal(ui.checkbox(), undefined)
  assert.equal(ui.link('Create Slack App')?.props.href, manifest(BASE + CALLBACK))
  assert.ok(ui.button('Back to join options'))
  await ui.submit()
  assert.ok(Object.keys(FIELDS).every(field => ui.input(field).props['aria-invalid']))
  assert.equal(fixture.writes().length, 0)
  const ids = KEYS.map(key => fixture.rows.get(key).id)
  fill(ui, B)
  await ui.submit()
  assert.deepEqual(fixture.writes(), [{ method: 'PATCH', path: '/settings', keys: [...KEYS].sort() }])
  assertSaved(fixture, B)
  assert.deepEqual(KEYS.map(key => fixture.rows.get(key).id), ids)
  assert.equal(fixture.rows.get(PUBLIC_URL).value, BASE)
  shows(ui, 'How should Omni join your workspace?')
  const started = await fixture.run('omni-slack-start', { mode: 'bot' })
  assert.ok(new URL(started.authorizeUrl).searchParams.get('client_id') === B.clientId)
  click(ui, CHANGE)
  armReset(ui)
  for (const line of [WARNING, SIGN_IN, REMOVAL, `The saved public URL stays: ${BASE}`, 'Nothing is revoked or uninstalled in Slack.']) shows(ui, line)
  click(ui, 'Cancel')
  assert.deepEqual(fixture.deleted(), [])
  armReset(ui)
  const confirm = ui.button(RESET).props.onClick
  await Promise.all([confirm(), confirm()])
  assert.equal(ui.rpc.filter(name => name === 'omni-slack-app-reset').length, 1)
  assert.deepEqual(fixture.deleted(), DELETE_ORDER)
  assertClean(fixture, ui)
  fill(ui, C)
  await ui.submit()
  assertSaved(fixture, C)
  assert.ok(ui.button(CHANGE))
  assertPrivate(ui)
})

test('ineligible and stale links cannot replace or reset a Slack app', async t => {
  const fixture = fakeOmni()
  const owner = await fixture.run('omni-slack-app')
  const change = { setupRevision: owner.setupRevision, step: 'credentials', replaceApp: true, publicUrl: BASE, ...B }
  const reset = { setupRevision: owner.setupRevision }
  const initialLink = fixture.link
  for (const state of [
    { scopes: ['instances:read', 'instances:write'] }, { scopes: ['settings:write'], readOnly: 'locked' },
    { readOnly: undefined, link: { ...initialLink, url: 'http://insecure.example' } },
  ]) {
    Object.assign(fixture, state)
    const ui = await open(t, fixture)
    assert.equal(ui.button(CHANGE), undefined)
    await assert.rejects(fixture.run('omni-slack-app-reset', reset), { message: FORBIDDEN })
    await assert.rejects(fixture.run('omni-slack-app-save', change), { message: FORBIDDEN })
  }
  fixture.link = initialLink
  fixture.write(FIELDS.appToken, A.appToken)
  await assert.rejects(fixture.run('omni-slack-app-reset', reset), { message: CHANGED })
  await assert.rejects(fixture.run('omni-slack-app-save', change), { message: CHANGED })
  const ui = await open(t, fixture)
  click(ui, CHANGE)
  fill(ui, B)
  fixture.link = { ...initialLink, key: 'fixture-limited-key' }
  await ui.submit()
  shows(ui, FORBIDDEN)
  noDraft(ui)
  await click(ui, 'Check Slack setup')
  assert.equal(ui.button(CHANGE), undefined)
  await assert.rejects(fixture.run('omni-slack-app-reset', reset), { message: FORBIDDEN })
  await assert.rejects(fixture.run('omni-slack-app-save', change), { message: FORBIDDEN })
  assert.deepEqual(fixture.writes(), [])
  assertPrivate(ui)
})

test('older Omni keeps its join options and asks the owner to update', async t => {
  const fixture = fakeOmni({ legacy: true })
  const ui = await open(t, fixture)
  const { setupRevision } = last(ui, 'omni-slack-app')
  shows(ui, 'How should Omni join your workspace?')
  shows(ui, UPDATE)
  assert.equal(ui.button(CHANGE), undefined)
  await assert.rejects(fixture.run('omni-slack-app-reset', { setupRevision }), { message: UPDATE })
  await assert.rejects(fixture.run('omni-slack-app-save', { setupRevision, step: 'credentials', replaceApp: true, publicUrl: BASE, ...B }), { message: UPDATE })
  assert.deepEqual(fixture.writes(), [])
})

for (const envFields of [Object.keys(FIELDS), ['clientId', 'signingSecret']]) {
  test(`reset leaves a notice for ${envFields.length} environment credentials`, async t => {
    const fixture = fakeOmni({ envFields })
    const ui = await open(t, fixture)
    click(ui, CHANGE)
    armReset(ui)
    await confirmReset(ui)
    assert.deepEqual(fixture.deleted(), DELETE_ORDER)
    const names = envFields.length === 4 ? 'Client ID, Client Secret, Signing Secret, App-Level Token' : 'Client ID, Signing Secret'
    shows(ui, `Omni still finds these credentials after the reset: ${names}.`)
    assert.equal(ui.button(RESET), undefined)
    assert.equal(ui.button(FINISH), undefined)
    noDraft(ui)
    if (envFields.length === 4) {
      click(ui, 'Back to join options')
      assert.ok(ui.button(CHANGE))
      click(ui, CHANGE)
      fill(ui, B)
      await ui.submit()
      assertSaved(fixture, B)
    } else {
      assert.equal(ui.checkbox()?.props.checked, true)
      fill(ui, { publicUrl: 'https://new.example' })
      await click(ui, 'Use this public URL')
      shows(ui, `Omni still finds these credentials after the reset: ${names}.`)
    }
    assertPrivate(ui)
  })
}

for (const [index, failure] of [[1, '500'], [2, 'deleted-then-throw'], [3, '500'], [4, '404']]) {
  test(`reset stops on ${failure} at DELETE ${index} and can be retried`, async t => {
    const fixture = fakeOmni()
    fixture.deleteFailure = { [index]: failure }
    const ui = await open(t, fixture)
    click(ui, CHANGE)
    armReset(ui)
    await confirmReset(ui)
    assert.deepEqual(fixture.deleted(), DELETE_ORDER.slice(0, index))
    assert.equal(last(ui, 'omni-slack-app-reset').resetComplete, false)
    if (index === 1) {
      shows(ui, FAILED)
      assertSaved(fixture, A)
      assert.equal(ui.button(FINISH), undefined)
    } else {
      shows(ui, PARTIAL)
      const names = index === 4 ? 'Client ID' : 'Client ID, Client Secret'
      shows(ui, `Omni still has these Slack app credentials: ${names}`)
      assert.equal(ui.checkbox()?.props.checked, true)
      assert.equal(ui.button(RESET), undefined)
    }
    const retry = index === 1 ? RESET : FINISH
    armReset(ui, retry)
    await confirmReset(ui, retry)
    assert.deepEqual(fixture.deleted().slice(index), DELETE_ORDER)
    assertClean(fixture, ui)
    assertPrivate(ui)
  })
}

test('an unreadable reset receipt scrubs drafts and the partial reset can be reopened', async t => {
  const fixture = fakeOmni()
  fixture.deleteFailure = { 2: 'throw' }
  fixture.beforeDelete = index => { if (index === 2) fixture.failRead = true }
  const ui = await open(t, fixture)
  click(ui, CHANGE)
  fill(ui, B)
  armReset(ui)
  await confirmReset(ui)
  shows(ui, AMBIGUOUS_RESET)
  noDraft(ui)
  assert.ok(ui.button('Check Slack setup'))
  click(ui, 'All channels')
  fixture.failRead = false
  const reopened = await open(t, fixture)
  assert.ok(reopened.button(FINISH))
  shows(reopened, 'Omni still has these Slack app credentials: Client ID, Client Secret, Signing Secret')
  assertPrivate(reopened)
})

for (const failure of ['before', 'after']) {
  test(`uncertain replacement retains one complete app when the reply fails ${failure} commit`, async t => {
    const fixture = fakeOmni()
    fixture.patchFailure = failure
    const ui = await open(t, fixture)
    click(ui, CHANGE)
    fill(ui, B)
    await ui.submit()
    shows(ui, AMBIGUOUS_SAVE)
    noDraft(ui)
    assertSaved(fixture, failure === 'before' ? A : B)
    await click(ui, 'Check Slack setup')
    assertSaved(fixture, failure === 'before' ? A : B)
    assertPrivate(ui)
  })
}

test('configured owners see no change control during or after sign-in', async t => {
  const fixture = fakeOmni()
  const ui = await open(t, fixture)
  assert.ok(ui.button(CHANGE))
  await click(ui, 'Connect with Slack')
  assert.equal(ui.button(CHANGE), undefined)
  await ui.tick()
  assert.equal(ui.button(CHANGE), undefined)
  fixture.done = true
  await ui.tick()
  assert.ok(ui.button('See its health'))
  assert.equal(ui.button(CHANGE), undefined)
  assertPrivate(ui)
})

test('a reset reply that arrives after Back cannot change the page or log secrets', async t => {
  const fixture = fakeOmni()
  const { promise: entered, resolve: enter } = Promise.withResolvers()
  const { promise: pending, resolve: finish } = Promise.withResolvers()
  fixture.beforeDelete = index => { if (index === 1) { enter(); return pending } }
  const ui = await open(t, fixture)
  click(ui, CHANGE)
  armReset(ui)
  const result = confirmReset(ui)
  await entered
  click(ui, 'All channels')
  const before = text(ui.draw())
  finish()
  await result
  assert.deepEqual(ui.pages, [{ type: null, step: 0 }])
  assert.equal(text(ui.draw()), before)
  assert.deepEqual(ui.logs, [])
  assertPrivate(ui)
})
