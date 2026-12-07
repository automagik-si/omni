import assert from 'node:assert/strict'
import { test } from 'node:test'
import { omni } from './omni-client.js'
import { bundleClient, mount, nodes, plain, react, settle, text } from './client-stand-in.js'

const BASE = 'https://channels.example'
const REDIRECT = BASE + '/api/v2/slack/oauth/callback'
const MANIFEST = 'https://api.slack.com/apps?new_app=1&manifest_json=%7B%7D'
const AUTHORIZE = 'https://slack.com/oauth/v2/authorize?state=fixture'
const CREDENTIALS = { clientId: 'fixture-client', clientSecret: 'fixture-secret', signingSecret: 'fixture-signing', appToken: 'xapp-fixture' }
const KEYS = ['slack.app.client_id', 'slack.app.client_secret', 'slack.app.signing_secret', 'slack.app.app_token']
const setup = (changes = {}) => ({
  configured: false, canConfigure: true, missing: ['server.public_url', ...KEYS],
  redirectUrl: null, manifestUrl: null, suggestedPublicUrl: BASE, setupRevision: 'fixture-revision', ...changes,
})
const prepared = setup({ missing: KEYS, redirectUrl: REDIRECT, manifestUrl: MANIFEST, setupRevision: 'prepared-revision' })
const configured = { ...prepared, configured: true, missing: [], change: 'available' }

let answer, clock = 10_000
const calls = [], opened = [], timers = new Map()
let next = 0
class FakeDate extends Date { static now() { return clock } }
const window = { location: { origin: BASE, href: BASE + '/launch?token=fixture' },
  open: (...args) => { opened.push(args); return null } }
const { LiveConnectFlow, SlackAppSetup } = await bundleClient([
  "export { LiveConnectFlow } from './channel-connect-live.js'",
  "export { SlackAppSetup } from './slack-app-setup.js'",
], {
  team: { omni: { ...omni, call: async (name, body) => {
    calls.push([name, plain(body)])
    return name === 'omni-channel-types' ? { types: ['slack'] } : answer(name, body)
  } } },
  globals: { window, URL, Date: FakeDate,
    setTimeout: (fn, delay) => { timers.set(++next, { fn, due: clock + delay }); return next },
    clearTimeout: id => timers.delete(id) },
})

function view(t, initial = { page: { type: 'slack' } }, actions = {}) {
  calls.length = opened.length = 0
  timers.clear()
  clock = 10_000
  let state = initial
  const ui = mount(() => react.createElement(LiveConnectFlow, {
    state, omni: actions, Tile: () => null, PreviewChip: () => null,
  }))
  t.after(() => ui.unmount())
  return Object.assign(ui, { state: fresh => { state = fresh; return ui.draw() } })
}
const el = (ui, tag, match) => nodes(ui.draw()).find(node => node.type === tag && match(node))
const button = (ui, label) => el(ui, 'button', node => text(node).startsWith(label))
const radio = (ui, label) => el(ui, 'button', node => node.props.role === 'radio' &&
  node.children.some(child => child?.type === 'strong' && text(child) === label))
const approve = ui => {
  const choice = radio(ui, 'Approve in Slack')
  assert.ok(choice)
  choice.props.onClick()
}
const link = (ui, label) => el(ui, 'a', node => text(node) === label)
const value = (ui, name) => el(ui, 'input', node => node.props.name === name)
const field = (ui, name, input) => value(ui, name).props.onChange({ target: { value: input } })
const submit = ui => el(ui, 'form', () => true).props.onSubmit({ preventDefault() {} })
const fill = (ui, values) => { for (const [name, input] of Object.entries(values)) field(ui, name, input) }
const draw = async ui => { ui.draw(); await settle(); return ui.draw() }
const tick = async () => {
  const [id, timer] = timers.entries().next().value
  timers.delete(id)
  clock = timer.due
  await timer.fn()
}

test('Slack waits for the setup read and retries failures before permitting an install', async (t) => {
  let finish
  answer = () => new Promise((_, reject) => { finish = reject })
  const ui = view(t)
  approve(ui)
  assert.match(text(ui.draw()), /Checking Slack setup/)
  assert.equal(button(ui, 'Connect with Slack'), undefined)
  finish(new Error('private status failure'))
  assert.match(text(await draw(ui)), /Could not read Slack setup/)
  answer = () => ({ configured: true })
  await button(ui, 'Retry').props.onClick()
  assert.ok(button(ui, 'Connect with Slack'))
  assert.deepEqual(calls.filter(([name]) => name === 'omni-slack-app').map(([, body]) => body), [{ pageOrigin: BASE }, { pageOrigin: BASE }])
})

test('Slack prepares an origin before showing the manifest, hides it for edits, and activates in place', async (t) => {
  answer = name => name === 'omni-slack-app' ? setup() : name === 'omni-slack-app-save' ? prepared : null
  const ui = view(t)
  approve(ui)
  await draw(ui)
  assert.equal(calls.filter(([name]) => name === 'omni-slack-app-save').length, 0)
  assert.equal(el(ui, 'input', node => node.props.readOnly).props.value, REDIRECT)
  assert.equal(link(ui, 'Create Slack App'), undefined)
  await button(ui, 'Use this public URL').props.onClick()
  assert.deepEqual(calls.at(-1), ['omni-slack-app-save', { step: 'public-url', setupRevision: 'fixture-revision', publicUrl: BASE }])
  assert.equal(link(ui, 'Create Slack App').props.href, MANIFEST)
  assert.equal(link(ui, 'Create Slack App').props.rel, 'noopener noreferrer')
  field(ui, 'publicUrl', 'https://second.example')
  assert.equal(link(ui, 'Create Slack App'), undefined)
  assert.equal(el(ui, 'input', node => node.props.readOnly).props.value, 'https://second.example/api/v2/slack/oauth/callback')
  fill(ui, CREDENTIALS)
  answer = name => name === 'omni-slack-app-save' ? { configured: true } : undefined
  await submit(ui)
  assert.deepEqual(calls.at(-1), ['omni-slack-app-save', { step: 'credentials', setupRevision: 'prepared-revision',
    publicUrl: 'https://second.example', ...CREDENTIALS }])
  assert.ok(button(ui, 'Connect with Slack'))
  assert.equal(value(ui, 'clientSecret'), undefined)
})

test('Slack keeps good fields on validation errors and clears secrets after an ambiguous save', async (t) => {
  answer = () => prepared
  const ui = view(t)
  approve(ui)
  await draw(ui)
  fill(ui, { ...CREDENTIALS, appToken: 'typo' })
  await submit(ui)
  assert.match(text(ui.draw()), /starts with xapp-/)
  assert.equal(value(ui, 'clientSecret').props.value, CREDENTIALS.clientSecret)
  assert.ok(calls.every(([name]) => name !== 'omni-slack-app-save'))
  field(ui, 'appToken', CREDENTIALS.appToken)
  answer = () => { throw Object.assign(new Error('private validation'), { code: 'bot/invalid' }) }
  await submit(ui)
  assert.equal(value(ui, 'clientSecret').props.value, CREDENTIALS.clientSecret)
  answer = () => { throw Object.assign(new Error('private failed write'), { code: 'bot/refused' }) }
  await submit(ui)
  assert.match(text(ui.draw()), /Slack settings may have been saved/)
  assert.doesNotMatch(text(ui.draw()), /private failed write/)
  assert.equal(value(ui, 'clientSecret').props.value, '')
  assert.equal(value(ui, 'appToken').props.disabled, true)
  answer = () => prepared
  await button(ui, 'Check Slack setup').props.onClick()
  assert.equal(value(ui, 'appToken').props.disabled, false)
  assert.equal(value(ui, 'signingSecret').props.value, '')
})

test('a partial Slack setup shows replacement before a submit and requires all credentials', async (t) => {
  answer = () => ({ ...prepared, missing: KEYS.slice(1) })
  const ui = view(t)
  approve(ui)
  await draw(ui)
  assert.equal(value(ui, 'clientId').props.placeholder, 'Already set. Leave blank to keep it.')
  link(ui, 'Create Slack App').props.onClick()
  assert.match(text(ui.draw()), /Enter all four credentials/)
  await submit(ui)
  assert.ok(calls.every(([name]) => name !== 'omni-slack-app-save'))
  fill(ui, CREDENTIALS)
  answer = () => ({ configured: true })
  await submit(ui)
  assert.equal(calls.at(-1)[1].replaceApp, true)
})

test('Slack refuses read-only installs before requesting Slack status', async (t) => {
  answer = () => ({ configured: false })
  const ui = view(t, { page: { type: 'slack' }, source: { kind: 'live', origin: BASE }, abilities: { changeChannels: false } })
  await draw(ui)
  assert.match(text(ui.draw()), /key can't change channels/)
  assert.equal(radio(ui, 'Approve in Slack'), undefined)
  assert.equal(radio(ui, 'Paste the tokens'), undefined)
  assert.equal(value(ui, 'clientSecret'), undefined)
  assert.equal(link(ui, 'Create Slack App'), undefined)
  answer = () => ({ configured: true })
  ui.state({ page: { type: 'slack' }, source: { kind: 'live', origin: 'https://readonly.example' }, abilities: { changeChannels: false } })
  await draw(ui)
  assert.match(text(ui.draw()), /key can't change channels/)
  assert.equal(button(ui, 'Connect with Slack'), undefined)
  assert.equal(radio(ui, 'Approve in Slack'), undefined)
  assert.equal(radio(ui, 'Paste the tokens'), undefined)
  assert.ok(calls.every(([name]) => name === 'omni-channel-types'))
})

test('Slack rereads setup when start reports the app is now incomplete', async (t) => {
  let reads = 0
  answer = name => name === 'omni-slack-app' && ++reads === 1 ? { configured: true } : name === 'omni-slack-start' ? { configured: false } : prepared
  const ui = view(t)
  approve(ui)
  await draw(ui)
  await button(ui, 'Connect with Slack').props.onClick()
  assert.ok(link(ui, 'Create Slack App'))
  assert.equal(opened.length, 0)
})

for (const mode of ['bot', 'user']) test('Slack polling proceeds with the popup blocked in ' + mode + ' mode', async (t) => {
  const health = []
  answer = name => name === 'omni-slack-app' ? { configured: true } : name === 'omni-slack-start'
    ? { configured: true, authorizeUrl: AUTHORIZE, nonce: 'fixture-nonce', expiresAt: new Date(clock + 300_000).toISOString() }
    : { status: 'done', id: 'fixture-instance' }
  const ui = view(t, undefined, { finishConnect: (...args) => health.push(args) })
  approve(ui)
  await draw(ui)
  if (mode === 'user') button(ui, 'As yourself').props.onClick()
  await button(ui, 'Connect with Slack').props.onClick()
  assert.deepEqual(calls.at(-1), ['omni-slack-start', { mode }])
  assert.deepEqual(opened, [[AUTHORIZE, '_blank', 'noopener,noreferrer']])
  const fallback = link(ui, 'Open Slack again')
  assert.deepEqual([fallback.props.target, fallback.props.rel, fallback.props.href], ['_blank', 'noopener noreferrer', AUTHORIZE])
  await tick()
  button(ui, 'See its health').props.onClick()
  assert.deepEqual(health, [['slack', 'Slack', 'fixture-instance']])
  assert.equal(timers.size, 0)
})

test('Slack performs a final poll at expiry and leaves a start action when still pending', async (t) => {
  const expiry = 12_500
  answer = name => {
    if (name === 'omni-slack-app') return { configured: true }
    if (name === 'omni-slack-start') return { configured: true, authorizeUrl: AUTHORIZE, nonce: 'fixture-nonce', expiresAt: new Date(expiry).toISOString() }
    return { status: 'pending' }
  }
  const ui = view(t)
  approve(ui)
  await draw(ui)
  await button(ui, 'Connect with Slack').props.onClick()
  assert.ok(link(ui, 'Open Slack again'))
  await tick()
  await tick()
  assert.equal(clock, expiry)
  assert.match(text(ui.draw()), /timed out/)
  assert.ok(button(ui, 'Connect with Slack'))
  assert.equal(timers.size, 0)
  assert.equal(calls.filter(([name]) => name === 'omni-slack-result').length, 2)
})

test('starting over ignores an outstanding poll response', async (t) => {
  let finish
  answer = name => {
    if (name === 'omni-slack-app') return { configured: true }
    if (name === 'omni-slack-start') return { configured: true, authorizeUrl: AUTHORIZE, nonce: 'fixture-nonce' }
    return new Promise(resolve => { finish = resolve })
  }
  const ui = view(t)
  approve(ui)
  await draw(ui)
  await button(ui, 'Connect with Slack').props.onClick()
  assert.ok(link(ui, 'Open Slack again'))
  const outstanding = tick()
  button(ui, 'Start over').props.onClick()
  finish({ status: 'done', id: 'stale-instance' })
  await outstanding
  assert.ok(button(ui, 'Connect with Slack'))
  assert.equal(button(ui, 'See its health'), undefined)
  assert.equal(timers.size, 0)
})

test('Slack ignores a late start after Back and mounts a fresh form on a different Omni', async (t) => {
  const first = { page: { type: 'slack' }, source: { kind: 'live', origin: BASE } }
  let complete
  answer = name => name === 'omni-slack-app' ? { configured: true } : new Promise(resolve => { complete = resolve })
  const pages = []
  const ui = view(t, first, { showPage: page => pages.push(plain(page)) })
  approve(ui)
  await draw(ui)
  const waiting = button(ui, 'Connect with Slack').props.onClick()
  button(ui, 'All channels').props.onClick()
  complete({ configured: true, authorizeUrl: AUTHORIZE, nonce: 'fixture-nonce' })
  await waiting
  assert.deepEqual(pages, [{ type: null, step: 0 }])
  assert.equal(opened.length, 0)
  answer = () => prepared
  ui.state({ ...first, source: { kind: 'live', origin: 'https://different.example' } })
  approve(ui)
  await draw(ui)
  assert.equal(value(ui, 'clientSecret').props.value, '')
})

test('Slack hides entered secrets after Back and resets them when the linked Omni changes', async (t) => {
  answer = () => prepared
  let ui
  const first = { page: { type: 'slack' }, source: { kind: 'live', origin: BASE } }
  ui = view(t, first, { showPage: page => ui.state({ ...first, page }) })
  approve(ui)
  await draw(ui)
  fill(ui, CREDENTIALS)
  button(ui, 'All channels').props.onClick()
  assert.equal(value(ui, 'clientSecret'), undefined)
  ui.state({ ...first, source: { kind: 'live', origin: 'https://another.example' } })
  approve(ui)
  await draw(ui)
  assert.equal(value(ui, 'clientSecret').props.value, '')
  fill(ui, CREDENTIALS)
  ui.state({ ...first, source: { kind: 'live', origin: 'https://third.example' } })
  approve(ui)
  await draw(ui)
  assert.equal(value(ui, 'clientSecret').props.value, '')
  assert.equal(value(ui, 'appToken').props.value, '')
})

test('Slack only exposes Change Slack app for a capable owner with a revision', async t => {
  for (const [overrides, canChange] of [
    [{ canConfigure: false }, false], [{ setupRevision: null }, false],
    [{ change: 'update-omni' }, false], [{ change: null }, false], [{}, true],
  ]) {
    answer = () => ({ ...configured, ...overrides })
    const ui = view(t)
    approve(ui)
    await draw(ui)
    assert.equal(Boolean(button(ui, 'Change Slack app')), canChange)
    assert.equal(text(ui.draw()).includes('To change the Slack app from here, update Omni first.'), overrides.change === 'update-omni')
  }
})

test('Slack change clears drafts on Back, stays after URL save, and leaves after credential save', async t => {
  answer = () => configured
  const ui = view(t)
  approve(ui)
  await draw(ui)
  button(ui, 'Change Slack app').props.onClick()
  fill(ui, CREDENTIALS)
  button(ui, 'Back to join options').props.onClick()
  assert.ok(button(ui, 'Connect with Slack'))
  button(ui, 'Change Slack app').props.onClick()
  assert.equal(value(ui, 'clientSecret').props.value, '')
  const nextUrl = 'https://second.example'
  answer = () => ({ ...configured, redirectUrl: nextUrl + '/api/v2/slack/oauth/callback', setupRevision: 'new-revision' })
  field(ui, 'publicUrl', nextUrl)
  await button(ui, 'Use this public URL').props.onClick()
  assert.deepEqual(calls.at(-1), ['omni-slack-app-save', { step: 'public-url', setupRevision: configured.setupRevision, publicUrl: nextUrl }])
  assert.ok(button(ui, 'Back to join options'))
  fill(ui, CREDENTIALS)
  await submit(ui)
  assert.equal(calls.at(-1)[1].replaceApp, true)
  assert.ok(button(ui, 'Connect with Slack'))
  assert.equal(value(ui, 'clientSecret'), undefined)
})

test('Slack reset only submits once and disarms on Cancel or a new revision', async t => {
  calls.length = 0
  let app = configured
  const ui = mount(() => react.createElement(SlackAppSetup, {
    app, change: true, active: () => true, onStatus: fresh => { app = fresh }, onLeave() {}, Problem: () => null, Spinner: () => null,
  }))
  t.after(ui.unmount)
  button(ui, 'Reset Slack app').props.onClick()
  assert.ok(button(ui, 'Cancel'))
  button(ui, 'Cancel').props.onClick()
  assert.equal(button(ui, 'Cancel'), undefined)
  button(ui, 'Reset Slack app').props.onClick()
  app = { ...app, setupRevision: 'new-revision' }
  await draw(ui)
  assert.equal(button(ui, 'Cancel'), undefined)
  assert.equal(calls.length, 0)
  answer = () => ({ ...prepared, change: 'available', resetComplete: true })
  button(ui, 'Reset Slack app').props.onClick()
  const confirm = button(ui, 'Reset Slack app').props.onClick
  await Promise.all([confirm(), confirm()])
  assert.deepEqual(calls, [['omni-slack-app-reset', { setupRevision: 'new-revision' }]])
  assert.equal(button(ui, 'Reset Slack app'), undefined)
})

test('Slack displays remaining credential names and hides Finish reset when they persist after a completed reset', async t => {
  const partial = { ...prepared, change: 'available', missing: KEYS.slice(1) }
  answer = () => partial
  const ui = view(t)
  approve(ui)
  await draw(ui)
  assert.ok(button(ui, 'Finish reset'))
  assert.match(text(ui.draw()), /Omni still has these Slack app credentials: Client ID/)
  button(ui, 'Finish reset').props.onClick()
  answer = () => ({ ...partial, resetComplete: true })
  await button(ui, 'Finish reset').props.onClick()
  assert.equal(button(ui, 'Finish reset'), undefined)
  assert.match(text(ui.draw()), /Omni still finds these credentials after the reset: Client ID/)
  assert.equal(value(ui, 'clientId').props.placeholder, '1234567890.1234567890')
})

test('an interrupted Slack reset with a new revision and all credentials still present has an uncertain result', async t => {
  answer = () => configured
  const ui = view(t)
  approve(ui)
  await draw(ui)
  button(ui, 'Change Slack app').props.onClick()
  button(ui, 'Reset Slack app').props.onClick()
  answer = () => ({ ...configured, setupRevision: 'new-revision', resetComplete: false })
  await button(ui, 'Reset Slack app').props.onClick()
  assert.match(text(ui.draw()), /Slack setup may have been reset/)
  assert.ok(button(ui, 'Reset Slack app'))
})

for (const [code, message] of [
  ['bot/refused', 'This Omni link cannot change Omni’s global settings.'],
  ['bot/read-only', 'private read-only detail'],
  ['bot/refused', 'private transport detail'],
]) test(`Slack change scrubs credentials and forces a recheck after ${message}`, async t => {
  answer = () => configured
  const ui = view(t)
  approve(ui)
  await draw(ui)
  button(ui, 'Change Slack app').props.onClick()
  fill(ui, CREDENTIALS)
  answer = () => { throw Object.assign(new Error(message), { code }) }
  await submit(ui)
  const output = text(ui.draw())
  const line = message.includes('transport') ? 'Slack settings may have been saved. Check setup before trying again.'
    : 'This Omni link cannot change Omni’s global settings.'
  assert.ok(output.includes(line))
  assert.equal(output.includes('private'), false)
  assert.equal(value(ui, 'clientSecret').props.value, '')
  answer = () => ({ ...configured, canConfigure: false, setupRevision: null, change: null })
  await button(ui, 'Check Slack setup').props.onClick()
  assert.equal(button(ui, 'Change Slack app'), undefined)
  assert.equal(button(ui, 'Reset Slack app'), undefined)
})

test('Slack setup blocks switching to tokens while a save is pending and allows it when idle', async t => {
  let failSave
  answer = name => name === 'omni-slack-app' ? prepared : new Promise((_, reject) => { failSave = reject })
  const ui = view(t)
  approve(ui)
  await draw(ui)
  fill(ui, CREDENTIALS)
  const pending = submit(ui)
  const tokenRadio = radio(ui, 'Paste the tokens')
  const tokenLink = el(ui, 'button', node => node.props.className === 'oc-link' && text(node) === 'Paste the tokens')
  assert.equal(tokenRadio.props.disabled, true)
  assert.equal(tokenLink.props.disabled, true)
  tokenRadio.props.onClick()
  tokenLink.props.onClick()
  assert.ok(value(ui, 'clientSecret'))
  failSave(Object.assign(new Error('save timeout'), { code: 'bot/refused' }))
  await pending
  assert.match(text(ui.draw()), /Slack settings may have been saved/)
  assert.ok(button(ui, 'Check Slack setup'))
  assert.equal(radio(ui, 'Paste the tokens').props.disabled, false)
  radio(ui, 'Paste the tokens').props.onClick()
  assert.match(text(ui.draw()), /Paste your Slack tokens/)
})
