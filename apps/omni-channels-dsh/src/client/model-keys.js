import { createElement as h, useEffect, useRef, useState } from 'react'
import { call, hostText, icons, relativeShort, t } from './core.js'
import { POLL_MS } from './omni-store.js'
import { rich } from './omni-update.js'

const { ChevronRightIcon } = icons

const providers = [
  ['openai.api_key', 'OpenAI', () => t('Default voice transcription. Optional voice and image features.')],
  ['elevenlabs.api_key', 'ElevenLabs', () => t('Default voice for spoken replies.')],
  ['gemini.api_key', 'Gemini', () => t('Reads images, videos, and scanned PDFs. Default reply filter.')],
  ['groq.api_key', 'Groq', () => t('Voice transcription when Omni is set to use Groq.')],
  ['deepseek.api_key', 'DeepSeek', () => t('Reads images when Omni is set to use DeepSeek.')],
]

function keyStatus({ status, at, name }) {
  const sent = () => t('Sent to Omni {when}.', { when: relativeShort(at) })
  const vaultName = () => ({ name: h('code', null, name) })
  switch (status) {
    case 'untouched': return { status, label: t('Omni’s own setting') }
    case 'direct': return { status, label: t('Saved · typed'), tone: 'ok', title: sent() }
    case 'vault': return { status, label: rich('Follows Vault key {name}', vaultName()), title: sent() }
    case 'cleared': return { status, label: t('Omni’s copy cleared'), tone: 'warn',
      note: rich('Vault key {name} is unavailable.', vaultName()) }
    case 'pending-clear': return { status, label: rich('Follows Vault key {name}', vaultName()), tone: 'warn',
      note: t('Vault key {name} cannot be used now. Omni’s copy is cleared if it stays that way.', { name }) }
    case 'link-changed': return { status, label: t('Omni link changed'), tone: 'warn',
      note: t('Save again to send the key to this Omni.') }
    default: return { status: 'unconfirmed', label: t('Save unconfirmed') }
  }
}

function ModelKey({ row, provider, use, view, refresh, open, onToggle }) {
  const [picked, setPicked] = useState(null)
  const named = picked ?? (row.name !== undefined)
  const [hasInput, setHasInput] = useState(false)
  const [issue, setIssue] = useState('')
  const [saved, setSaved] = useState(false)
  const [busy, setBusy] = useState(false)
  const input = useRef(null)
  const group = useRef(null)
  const pending = useRef(false)
  const active = useRef(false)
  const shown = useRef(open)
  const focusAfterSave = useRef(false)
  shown.current = open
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
  useEffect(() => {
    clear()
    setPicked(null)
    if (open) group.current?.querySelector?.('[aria-checked=true]')?.focus()
  }, [open])
  useEffect(() => {
    if (!busy && focusAfterSave.current) {
      focusAfterSave.current = false
      if (shown.current) input.current?.focus?.()
    }
  }, [busy])

  function pickMode(next) {
    clear()
    setPicked(next)
  }

  function moveMode(event) {
    if (disabled || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
    event.preventDefault()
    pickMode(!named)
    group.current?.querySelector?.('[aria-checked=false]')?.focus()
  }

  async function save() {
    const text = input.current?.value
    if (!text || disabled || unsupported || pending.current) return
    clear()
    pending.current = true
    setBusy(true)
    try {
      await call('omni-model-keys-save', { key: row.key, revision: view.revision, ...(named ? { vaultName: text } : { value: text }) })
      if (active.current && shown.current) setSaved(true)
    } catch (error) {
      if (active.current && shown.current) {
        // The team's call() may already have translated the host's template.
        const noKey = 'No usable Vault key named {name}.'
        const unconfirmed = 'Omni did not confirm. Try again.'
        const message = error.message || unconfirmed
        if (named && [noKey, t(noKey)].includes(message)) setIssue(t(noKey, { name: text }))
        else if (!named && [unconfirmed, t(unconfirmed)].includes(message)) setIssue(t('Omni did not confirm. Re-enter the key and try again.'))
        else setIssue(hostText(message))
      }
    } finally {
      await refresh()
      pending.current = false
      if (active.current) {
        focusAfterSave.current = shown.current
        setBusy(false)
      }
    }
  }

  const id = `oc-mk-${row.key}`
  const pill = keyStatus(row)
  const action = open ? t('Close') : row.status === 'untouched' ? t('Set key') : t('Change')
  const describedBy = [named && !unsupported ? `${id}-hint` : null, issue ? `${id}-issue` : null].filter(Boolean).join(' ')
  return h('div', { className: 'oc-mk-row' },
    h('div', { className: 'oc-mk-top' },
      h('div', { className: 'oc-mk-who' }, h('strong', { id: `${id}-name` }, provider), h('span', null, use())),
      h('span', { className: 'oc-pill oc-mk-pill', 'data-status': pill.status, 'data-tone': pill.tone, title: pill.title }, pill.label),
      h('button', { type: 'button', className: 'oc-secondary oc-mk-act', 'aria-expanded': open, 'aria-controls': `${id}-editor`,
        'aria-label': `${action} · ${provider}`, disabled: busy || (!view.revision && !open), onClick: onToggle }, action)),
    pill.note ? h('p', { className: 'oc-problem oc-mk-note' }, pill.note) : null,
    h('div', { className: 'oc-mk-editor', id: `${id}-editor`, role: 'group', 'aria-labelledby': `${id}-name`, hidden: !open },
      h('div', { ref: group, className: 'oc-seg oc-seg-slim', role: 'radiogroup', 'aria-label': `${t('Key source')} · ${provider}`,
        onKeyDown: moveMode },
        [false, true].map(mode => h('button', { key: String(mode), type: 'button', className: 'oc-seg-opt', role: 'radio',
          'aria-checked': named === mode, tabIndex: named === mode ? 0 : -1, disabled,
          onClick: () => { if (named !== mode) pickMode(mode) } },
        h('strong', null, mode ? t('Use a Vault key name') : t('Type the key'))))),
      h('label', { className: 'oc-field' },
        h('span', null, named ? t('Vault key name') : t('{provider} API key', { provider })),
        h('input', {
          ref: input, className: 'oc-mono', type: named ? 'text' : 'password', autoComplete: 'off',
          spellCheck: false, autoCapitalize: 'off', disabled: disabled || unsupported,
          placeholder: named ? row.name : row.key === 'openai.api_key' ? 'sk-proj-…' : undefined,
          'aria-describedby': describedBy || undefined, 'aria-invalid': issue ? true : undefined,
          onChange: event => {
            setHasInput(event.target.value.length > 0)
            setIssue('')
            setSaved(false)
          },
          onKeyDown: event => { if (event.key === 'Enter') void save() },
        })),
      named && !unsupported ? h('p', { className: 'oc-fine', id: `${id}-hint` }, t('Start with A–Z. Use up to 64 characters from A–Z, 0–9, or _.')) : null,
      unsupported ? h('p', { className: 'oc-problem' }, t('Update Automagik to use Vault key names here.')) : null,
      issue ? h('p', { className: 'oc-problem', id: `${id}-issue`, 'data-kind': 'error', role: 'alert' }, issue) : null,
      h('div', { className: 'oc-row' },
        h('button', { type: 'button', className: 'oc-primary', disabled: disabled || unsupported || !hasInput, onClick: save }, t('Save')),
        saved ? h('p', { className: 'oc-fine', role: 'status' }, t('Saved.')) : null)))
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
  const [openKey, setOpenKey] = useState(null)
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
    let timer = 0
    const schedule = () => {
      if (active.current) timer = setTimeout(tick, POLL_MS)
    }
    const tick = async () => {
      if (typeof document === 'undefined' || !document.hidden) await refresh()
      schedule()
    }
    void refresh().then(schedule)
    return () => {
      active.current = false
      clearTimeout(timer)
    }
  }, [])

  if (!view) return null
  return h('div', { className: 'oc-mk' },
    h('div', { className: 'oc-mk-head' },
      h('div', null,
        h('h2', { className: 'oc-section' }, t('Model keys')),
        h('p', null, t('Keys Omni uses for voice, images, and other media.'))),
      h('details', { className: 'oc-help' },
        h('summary', null, h(ChevronRightIcon), t('How keys work')),
        h('p', { className: 'oc-fine' }, t('A typed key goes straight to Omni. A Vault key name follows the latest value of an existing secret.')))),
    view.readOnly || view.issue ? h('p', { className: 'oc-problem', role: 'status', 'data-kind': view.readOnly ? 'neutral' : undefined },
      view.readOnly ? hostText(view.readOnly) : t(view.issue)) : null,
    h('div', { className: 'oc-mk-list' }, providers.map(([key, provider, use], index) => {
      const open = openKey === key
      return h(ModelKey, { key, row: view.rows[index], provider, use, view, refresh, open,
        onToggle: () => setOpenKey(open ? null : key) })
    })))
}

export function ModelKeys() {
  const viewer = globalThis.__AUTOMAGIK_VIEW__
  const owner = viewer === undefined || (viewer?.version === 1 && viewer.role === 'owner')
  return owner ? h(OwnerModelKeys) : null
}
