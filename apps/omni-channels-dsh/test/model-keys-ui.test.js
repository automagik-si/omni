import assert from 'node:assert/strict'
import { test } from 'node:test'
import { all, bundleClient, mount, ofType, react, settle, text } from './client-stand-in.js'
import { omni } from './omni-client.js'

const KEYS = ['openai.api_key', 'elevenlabs.api_key', 'gemini.api_key', 'groq.api_key', 'deepseek.api_key']
const MESSAGE = 'No usable Vault key named {name}.'
const TRANSLATED = '没有名为 {name} 的可用保险库密钥。'
const first = tree => all(tree, 'oc-mk-row')[0]
const field = tree => ofType(first(tree), 'input')[0]
const button = (tree, label) => ofType(first(tree), 'button').find(node => text(node) === label)

async function page(t, { preview = false, viewer, readIssue, status = {}, saveIssue, translate, answer = view => view, timers = {} } = {}) {
  const calls = []
  let reads = 0
  const view = { revision: 'fixture-revision', readOnly: null, issue: null, vaultSupported: true,
    rows: KEYS.map(key => ({ key, status: 'untouched' })), ...status }
  const tWord = (message, params) => translate && message === MESSAGE
    ? TRANSLATED.replace('{name}', params?.name ?? '{name}')
    : omni.t(message, params)
  const call = async (name, payload) => {
    switch (name) {
      case 'omni-model-keys':
        calls.push(name)
        if (readIssue) throw new Error('Status refused')
        return answer(view, ++reads)
      case 'omni-model-keys-save':
        calls.push([name, payload.key, payload.revision, Object.keys(payload).sort()])
        if (saveIssue) throw new Error(saveIssue)
        return { saved: true }
      default:
        return {}
    }
  }
  const ui = await bundleClient([
    "export { ChannelsPage } from './channels.js'",
    "export { omniStore } from './omni-store.js'",
  ], {
    team: { omni: { ...omni, call, t: tWord } },
    globals: { __AUTOMAGIK_VIEW__: viewer, URL, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval,
      document: { body: { dataset: {} }, addEventListener() {}, removeEventListener() {} }, ...timers },
  })
  if (!preview) ui.omniStore.set(state => ({ ...state, preview: false, source: { kind: 'live' }, channels: [], chats: [] }))
  const rendered = mount(() => react.createElement(ui.ChannelsPage, { actions: { selectPanel() {} } }), { refs: true })
  t.after(rendered.unmount)
  rendered.draw()
  await settle()
  const type = (value) => {
    const input = field(rendered.draw())
    input.props.ref.current.value = value
    input.props.onChange({ target: input.props.ref.current })
    return input.props.ref.current
  }
  return { ...rendered, calls, type }
}

test('the Channels page hides the section in preview, from non-owners, and on a failed status call', async (t) => {
  for (const options of [
    { preview: true },
    { viewer: { version: 1, role: 'member' } },
    { viewer: { version: 1, role: 'guest' } },
    { readIssue: true },
  ]) {
    const run = await page(t, options)
    assert.doesNotMatch(text(run.draw()), /Model keys/)
    assert.deepEqual(run.calls, options.readIssue ? ['omni-model-keys'] : [])
  }
})

test('a status answer that is not the five rows leaves the block out and the Channels page whole', async (t) => {
  const rows = () => KEYS.map(key => ({ key, status: 'untouched' }))
  const withFirst = row => [row, ...rows().slice(1)]
  const shell = { revision: 'fixture-revision', readOnly: null, issue: null, vaultSupported: true }
  for (const reply of [
    {}, null, undefined, 'rows', 0, [],
    shell, { ...shell, rows: null }, { ...shell, rows: 'openai.api_key' }, { ...shell, rows: {} }, { ...shell, rows: [] },
    { ...shell, rows: rows().slice(0, 4) },
    { ...shell, rows: [...rows(), { key: 'other.api_key', status: 'untouched' }] },
    { ...shell, rows: rows().reverse() },
    { ...shell, rows: withFirst(null) },
    { ...shell, rows: withFirst({ status: 'untouched' }) },
    { ...shell, rows: withFirst({ key: KEYS[0] }) },
    { ...shell, rows: withFirst({ key: KEYS[0], status: 'direct' }) },
    { ...shell, rows: withFirst({ key: KEYS[0], status: 'direct', at: 'now' }) },
    { ...shell, rows: withFirst({ key: KEYS[0], status: 'vault', at: 1 }) },
    { ...shell, rows: withFirst({ key: KEYS[0], status: 'cleared', name: 7 }) },
    { ...shell, rows: withFirst({ key: KEYS[0], status: 'pending-clear' }) },
    { ...shell, rows: rows(), issue: { message: 'refused' } },
    { ...shell, rows: rows(), readOnly: 7 },
    { ...shell, rows: rows(), revision: 7 },
    { ...shell, rows: rows(), vaultSupported: 'yes' },
    { rows: rows() },
  ]) {
    const run = await page(t, { answer: () => reply })
    const tree = run.draw()
    assert.deepEqual(ofType(tree, 'h2').map(text), ['Your channels'])
    assert.match(text(tree), /No channels yet\. Add one to start\./)
    assert.equal(ofType(tree, 'input').length, 0)
    assert.deepEqual(run.calls, ['omni-model-keys'])
  }
})

test('a status answer that stops being usable after a Save removes the block, not the page', async (t) => {
  const run = await page(t, { answer: (view, read) => read === 1 ? view : {} })
  assert.deepEqual(ofType(run.draw(), 'h2').map(text), ['Your channels', 'Model keys'])
  button(run.draw(), 'Set key').props.onClick()
  const input = run.type('SYNTH-OPENAI-UI')
  await button(run.draw(), 'Save').props.onClick()
  assert.equal(input.value, '')
  const tree = run.draw()
  assert.deepEqual(ofType(tree, 'h2').map(text), ['Your channels'])
  assert.equal(ofType(tree, 'input').length, 0)
  assert.deepEqual(run.calls, ['omni-model-keys',
    ['omni-model-keys-save', KEYS[0], 'fixture-revision', ['key', 'revision', 'value']], 'omni-model-keys'])
})

test('every row the host sends is drawn with its status pill and action', async (t) => {
  const at = Date.now()
  const name = 'MY_VOICE_KEY'
  const assertRows = async (rows, expected) => {
    const rendered = all((await page(t, { status: { rows } })).draw(), 'oc-mk-row')
    assert.equal(rendered.length, expected.length)
    rendered.forEach((row, index) => {
      const [status, label, action, tone, note] = expected[index]
      const [pill] = all(row, 'oc-mk-pill')
      assert.equal(pill.props['data-status'], status)
      assert.equal(pill.props['data-tone'], tone)
      assert.equal(text(pill), label)
      if (status === 'direct' || status === 'vault') assert.match(pill.props.title, /^Sent to Omni .+\.$/)
      else assert.equal(pill.props.title, undefined)
      assert.deepEqual(all(row, 'oc-mk-note').map(text), note ? [note] : [])
      assert.equal(text(all(row, 'oc-mk-act')[0]), action)
    })
  }
  await assertRows([
    { key: KEYS[0], status: 'direct', at },
    { key: KEYS[1], name, at, status: 'vault' },
    { key: KEYS[2], name, status: 'cleared' },
    { key: KEYS[3], name, status: 'pending-clear' },
    { key: KEYS[4], name, status: 'link-changed' },
  ], [
    ['direct', 'Saved · typed', 'Change', 'ok'],
    ['vault', 'Follows Vault key MY_VOICE_KEY', 'Change'],
    ['cleared', 'Omni’s copy cleared', 'Change', 'warn', 'Vault key MY_VOICE_KEY is unavailable.'],
    ['pending-clear', 'Follows Vault key MY_VOICE_KEY', 'Change', 'warn',
      'Vault key MY_VOICE_KEY cannot be used now. Omni’s copy is cleared if it stays that way.'],
    ['link-changed', 'Omni link changed', 'Change', 'warn', 'Save again to send the key to this Omni.'],
  ])
  await assertRows([
    { key: KEYS[0], status: 'unconfirmed', at: null },
    { key: KEYS[1], status: 'record-damaged' },
    { key: KEYS[2], status: 'unknown' },
    ...KEYS.slice(3).map(key => ({ key, status: 'untouched' })),
  ], [
    ...Array(3).fill(['unconfirmed', 'Save unconfirmed', 'Change']),
    ...Array(2).fill(['untouched', 'Omni’s own setting', 'Set key']),
  ])
})

test('the five rows follow Your channels and clear the field for Save, switch, close, and unmount', async (t) => {
  const run = await page(t, { viewer: { version: 1, role: 'owner' } })
  let tree = run.draw()
  const hidden = tree => all(tree, 'oc-mk-editor').map(editor => editor.props.hidden)
  assert.deepEqual(ofType(tree, 'h2').map(text), ['Your channels', 'Model keys'])
  assert.deepEqual(all(tree, 'oc-mk-row').map(row => text(ofType(row, 'strong')[0])),
    ['OpenAI', 'ElevenLabs', 'Gemini', 'Groq', 'DeepSeek'])
  assert.deepEqual(hidden(tree), Array(5).fill(true))
  assert.deepEqual(ofType(tree, 'input').map(input => input.props.type), Array(5).fill('password'))
  assert.equal(field(tree).props.autoComplete, 'off')
  button(tree, 'Set key').props.onClick()
  tree = run.draw()
  assert.deepEqual(hidden(tree), [false, true, true, true, true])
  assert.equal(button(tree, 'Close').props['aria-expanded'], true)
  const switchedInput = run.type('SYNTH-UNSAVED-UI')
  all(run.draw(), 'oc-mk-act')[1].props.onClick()
  tree = run.draw()
  assert.deepEqual(hidden(tree), [true, false, true, true, true])
  assert.equal(switchedInput.value, '')
  button(tree, 'Set key').props.onClick()
  const input = run.type('SYNTH-OPENAI-UI')
  await button(run.draw(), 'Save').props.onClick()
  assert.equal(input.value, '')
  tree = run.draw()
  assert.match(text(tree), /Saved\./)
  run.type('SYNTH-UNSAVED-UI')
  button(run.draw(), 'Use a Vault key name').props.onClick()
  assert.equal(input.value, '')
  tree = run.draw()
  assert.equal(field(tree).props.type, 'text')
  assert.equal(field(tree).props.spellCheck, false)
  assert.equal(field(tree).props.autoComplete, 'off')
  assert.equal(button(tree, 'Use a Vault key name').props['aria-checked'], true)
  run.type('MY_VOICE_KEY')
  await button(run.draw(), 'Save').props.onClick()
  assert.equal(input.value, '')
  run.type('DRAFT_VAULT_NAME')
  button(run.draw(), 'Close').props.onClick()
  assert.deepEqual(hidden(run.draw()), Array(5).fill(true))
  assert.equal(input.value, '')
  button(run.draw(), 'Set key').props.onClick()
  run.draw()
  assert.equal(field(run.draw()).props.type, 'password')
  run.type('SYNTH-UNSAVED-UI')
  run.unmount()
  assert.equal(input.value, '')
  assert.deepEqual(run.calls, [
    'omni-model-keys',
    ['omni-model-keys-save', KEYS[0], 'fixture-revision', ['key', 'revision', 'value']],
    'omni-model-keys',
    ['omni-model-keys-save', KEYS[0], 'fixture-revision', ['key', 'revision', 'vaultName']],
    'omni-model-keys',
  ])
  assert.doesNotMatch(text(tree), /restart|confirm/i)
})

test('read-only, limited and remote links keep status visible with disabled controls', async (t) => {
  for (const [state, line] of [
    ['readOnly', 'This host is read-only.'],
    ['issue', 'This Omni link cannot change Omni’s global settings.'],
    ['issue', 'Automagik only hands keys to an Omni on this computer.'],
  ]) {
    const run = await page(t, { status: { revision: null, [state]: line } })
    const tree = run.draw()
    assert.ok(text(tree).includes(line))
    assert.equal(all(tree, 'oc-mk-row').length, 5)
    assert.ok(ofType(tree, 'input').every(control => control.props.disabled))
    assert.equal(button(tree, 'Save').props.disabled, true)
    assert.ok(all(tree, 'oc-mk-act').every(control => control.props.disabled))
  }
})

test('an older host allows typed keys and shows the update line only in name mode', async (t) => {
  const run = await page(t, { status: { vaultSupported: false } })
  button(run.draw(), 'Set key').props.onClick()
  run.draw()
  assert.equal(field(run.draw()).props.disabled, false)
  button(run.draw(), 'Use a Vault key name').props.onClick()
  assert.equal(field(run.draw()).props.disabled, true)
  assert.match(text(run.draw()), /Update Automagik to use Vault key names here\./)
  button(run.draw(), 'Type the key').props.onClick()
  assert.equal(field(run.draw()).props.disabled, false)
})

test('a refused Vault name clears the field and gives the translated reason', async (t) => {
  const run = await page(t, { saveIssue: TRANSLATED, translate: true })
  button(run.draw(), 'Set key').props.onClick()
  run.draw()
  button(run.draw(), 'Use a Vault key name').props.onClick()
  const input = run.type('MISSING_KEY')
  await button(run.draw(), 'Save').props.onClick()
  assert.equal(input.value, '')
  assert.ok(text(run.draw()).includes('没有名为 MISSING_KEY 的可用保险库密钥。'))
  assert.equal(run.calls.filter(call => call === 'omni-model-keys').length, 2)
})

test('the panel refreshes row status while Channels stays open and stops on unmount', async (t) => {
  const scheduled = []
  const cleared = []
  let nextId = 1
  const timers = {
    setTimeout: (run, ms) => {
      const id = nextId++
      scheduled.push({ id, run, ms })
      return id
    },
    clearTimeout: id => { cleared.push(id) },
  }
  const baseRows = KEYS.slice(1).map(key => ({ key, status: 'untouched' }))
  const run = await page(t, {
    timers,
    answer: (view, read) => ({
      ...view,
      rows: [
        read === 1
          ? { key: KEYS[0], name: 'MY_VOICE_KEY', at: Date.now(), status: 'vault' }
          : { key: KEYS[0], name: 'MY_VOICE_KEY', status: 'cleared' },
        ...baseRows,
      ],
    }),
  })
  assert.equal(all(first(run.draw()), 'oc-mk-pill')[0].props['data-status'], 'vault')
  assert.equal(scheduled.length, 1)
  assert.equal(scheduled[0].ms, 15_000)
  await scheduled[0].run()
  await settle()
  const row = first(run.draw())
  assert.equal(all(row, 'oc-mk-pill')[0].props['data-status'], 'cleared')
  assert.deepEqual(all(row, 'oc-mk-note').map(text), ['Vault key MY_VOICE_KEY is unavailable.'])
  assert.equal(scheduled.length, 2)
  run.unmount()
  assert.ok(cleared.includes(scheduled[1].id))
})
