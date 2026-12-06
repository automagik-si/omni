import { createElement as h, Fragment, useEffect, useRef, useState } from 'react'
import { call, hostText, relativeShort, t } from './core.js'

const providers = [
  ['openai.api_key', 'OpenAI', () => t('Turns voice notes into text by default, and OpenAI voice and images when Omni is set to use them.')],
  ['elevenlabs.api_key', 'ElevenLabs', () => t('Omni’s default voice for spoken replies.')],
  ['gemini.api_key', 'Gemini', () => t('Reads images, videos and scanned PDFs, and runs Omni’s default reply filter.')],
  ['groq.api_key', 'Groq', () => t('Turns voice notes into text when Omni is set to use Groq.')],
  ['deepseek.api_key', 'DeepSeek', () => t('Reads images when Omni is set to use DeepSeek.')],
]

function statusLine({ status, at, name }) {
  switch (status) {
    case 'untouched': return t('Not saved here. Omni keeps its own setting.')
    case 'direct': return t('Typed key sent to Omni {when}.', { when: relativeShort(at) })
    case 'vault': return t('Follows Vault key {name}. Sent to Omni {when}.', { name, when: relativeShort(at) })
    case 'cleared': return t('Vault key {name} cannot be used now, so Omni’s copy was cleared.', { name })
    case 'pending-clear': return t('Vault key {name} cannot be used now. Omni’s copy is cleared if it stays that way.', { name })
    case 'link-changed': return t('This Omni link changed. Save again to send the key to it.')
    default: return t('Omni did not confirm. Try again.')
  }
}

function ModelKey({ row, provider, use, view, refresh }) {
  const [named, setNamed] = useState(row.name !== undefined)
  const [hasInput, setHasInput] = useState(false)
  const [issue, setIssue] = useState('')
  const [saved, setSaved] = useState(false)
  const [busy, setBusy] = useState(false)
  const input = useRef(null)
  const pending = useRef(false)
  const active = useRef(false)
  useEffect(() => {
    const field = input.current
    active.current = true
    return () => {
      active.current = false
      if (field) field.value = ''
    }
  }, [])

  const disabled = !view.revision || busy
  const unsupported = named && !view.vaultSupported
  const clear = () => {
    if (input.current) input.current.value = ''
    setHasInput(false)
    setIssue('')
    setSaved(false)
  }

  async function save() {
    const text = input.current?.value
    if (!text || disabled || unsupported || pending.current) return
    clear()
    pending.current = true
    setBusy(true)
    try {
      await call('omni-model-keys-save', { key: row.key, revision: view.revision, ...(named ? { vaultName: text } : { value: text }) })
      if (active.current) setSaved(true)
    } catch (error) {
      if (active.current) {
        // The team's call() may already have translated the host's template.
        const noKey = 'No usable Vault key named {name}.'
        setIssue(named && [noKey, t(noKey)].includes(error.message)
          ? t(noKey, { name: text })
          : hostText(error.message || 'Omni did not confirm. Try again.'))
      }
    } finally {
      await refresh()
      pending.current = false
      if (active.current) setBusy(false)
    }
  }

  return h('div', { className: 'oc-seg-opt oc-seg-static' },
    h('strong', null, provider),
    h('span', null, use()),
    h('p', { className: 'oc-fine' }, statusLine(row)),
    h('div', { className: 'oc-fix' },
      h('label', { className: 'oc-field' },
        h('span', null, named ? t('Vault key name') : t('Key')),
        h('input', {
          ref: input, type: named ? 'text' : 'password', autoComplete: 'off',
          spellCheck: named ? false : undefined, disabled: disabled || unsupported,
          onChange: event => setHasInput(event.target.value.length > 0),
          onKeyDown: event => { if (event.key === 'Enter') void save() },
        })),
      h('button', { type: 'button', className: 'oc-primary', disabled: disabled || unsupported || !hasInput, onClick: save }, t('Save'))),
    h('button', { type: 'button', className: 'oc-link', disabled, onClick: () => { clear(); setNamed(!named) } },
      named ? t('Type the key instead') : t('Use a Vault key name instead')),
    unsupported ? h('p', { className: 'oc-problem' }, t('Update Automagik to use Vault key names here.')) : null,
    issue ? h('p', { className: 'oc-problem', role: 'alert' }, issue) : null,
    saved ? h('p', { className: 'oc-fine', role: 'status' }, t('Saved.')) : null)
}

const hasName = row => typeof row.name === 'string' && row.name.length > 0
const hasTime = row => Number.isFinite(row.at)

function usableRow(row, key) {
  if (row === null || typeof row !== 'object' || row.key !== key || typeof row.status !== 'string') return false
  if (row.name !== undefined && !hasName(row)) return false
  if (row.at !== undefined && row.at !== null && !hasTime(row)) return false
  if (row.status === 'direct') return hasTime(row)
  if (row.status === 'vault') return hasTime(row) && hasName(row)
  if (row.status === 'cleared' || row.status === 'pending-clear') return hasName(row)
  return true
}

// The host's status answer, or null for anything else. The block is then absent, as it is
// when the read fails: an answer this page cannot read must never take the Channels page down.
function usableView(answer) {
  if (answer === null || typeof answer !== 'object') return null
  const { revision, readOnly, issue, vaultSupported, rows } = answer
  if (![revision, readOnly, issue].every(value => value === null || typeof value === 'string')) return null
  if (typeof vaultSupported !== 'boolean' || !Array.isArray(rows) || rows.length !== providers.length) return null
  return providers.every(([key], index) => usableRow(rows[index], key)) ? answer : null
}

function OwnerModelKeys() {
  const [view, setView] = useState(null)
  const active = useRef(false)
  const sequence = useRef(0)
  async function refresh() {
    if (!active.current) return
    const request = ++sequence.current
    let next = null
    try { next = await call('omni-model-keys') } catch {}
    if (active.current && request === sequence.current) setView(usableView(next))
  }
  useEffect(() => {
    active.current = true
    void refresh()
    return () => { active.current = false }
  }, [])

  if (!view) return null
  return h(Fragment, null,
    h('h2', { className: 'oc-section' }, t('Model keys')),
    h('p', { className: 'oc-fine' }, t('Keys Omni uses for voice notes, images and other media. A key you do not save here stays as Omni has it.')),
    view.readOnly || view.issue ? h('p', { className: 'oc-problem', role: 'status' },
      view.readOnly ? hostText(view.readOnly) : t(view.issue)) : null,
    h('div', { className: 'oc-cards' }, providers.map(([key, provider, use], index) =>
      h(ModelKey, { key, row: view.rows[index], provider, use, view, refresh }))))
}

export function ModelKeys() {
  const viewer = globalThis.__AUTOMAGIK_VIEW__
  const owner = viewer === undefined || (viewer?.version === 1 && viewer.role === 'owner')
  return owner ? h(OwnerModelKeys) : null
}
