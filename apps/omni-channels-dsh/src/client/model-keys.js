import { createElement as h, Fragment, useEffect, useRef, useState } from 'react'
import { call, hostText, relativeShort, t } from './core.js'

const providers = [
  ['OpenAI', () => t('Turns voice notes into text by default, and OpenAI voice and images when Omni is set to use them.')],
  ['ElevenLabs', () => t('Omni’s default voice for spoken replies.')],
  ['Gemini', () => t('Reads images, videos and scanned PDFs, and runs Omni’s default reply filter.')],
  ['Groq', () => t('Turns voice notes into text when Omni is set to use Groq.')],
  ['DeepSeek', () => t('Reads images when Omni is set to use DeepSeek.')],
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

function OwnerModelKeys() {
  const [view, setView] = useState(null)
  const active = useRef(false)
  const sequence = useRef(0)
  async function refresh() {
    if (!active.current) return
    const request = ++sequence.current
    const next = await call('omni-model-keys').catch(() => null)
    if (active.current && request === sequence.current) setView(next)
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
    h('div', { className: 'oc-cards' }, providers.map(([provider, use], index) => {
      const row = view.rows[index]
      return h(ModelKey, { key: row.key, row, provider, use, view, refresh })
    })))
}

export function ModelKeys() {
  const viewer = globalThis.__AUTOMAGIK_VIEW__
  const owner = viewer === undefined || (viewer?.version === 1 && viewer.role === 'owner')
  return owner ? h(OwnerModelKeys) : null
}
