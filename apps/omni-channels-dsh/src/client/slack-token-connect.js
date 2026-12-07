import { createElement as h, Fragment, useRef, useState } from 'react'
import { call, t } from './core.js'
import { rich } from './omni-update.js'

const BOT_ERROR = 'Paste a bot token that starts with xoxb-.'
const APP_ERROR = 'Paste an app-level token that starts with xapp-.'
const CONNECT_FAILED = 'Could not connect Slack. Check the tokens and try again.'
const REPAIR_FAILED = 'Could not reconnect. Check both tokens and try again.'
const COMMON_ERRORS = [
  BOT_ERROR, APP_ERROR,
  'This device\'s key can\'t change channels; ask your Omni\'s owner.',
  'This Slack app is already connected here as a bot. Open that channel in Channels, or delete it before connecting again.',
  'Slack is already being connected. Try again in a moment.',
  'Send Slack tokens only to an Omni on this computer or over HTTPS.',
]
const CONNECT_ERRORS = [...COMMON_ERRORS, CONNECT_FAILED,
  'Slack did not accept these tokens. Check both tokens and that Socket Mode is on, then try again.',
  'Omni could not connect the Slack channel. Check Channels for the saved channel.',
]
const REPAIR_ERRORS = [...COMMON_ERRORS, REPAIR_FAILED]

function tokenProblem(error, keys, fallback) {
  if (error?.code === 'bot/read-only') return t('This window only reads the team; open the team where it runs to act.')
  const message = error?.message
  return t(keys.find(key => message === key || message === t(key)) ?? fallback)
}

export const slackTokenRepairProblem = error => tokenProblem(error, REPAIR_ERRORS, REPAIR_FAILED)

const validBotToken = value => value.length <= 4096 && /^xoxb-[A-Za-z0-9-]+$/.test(value)
const validAppToken = value => value.length <= 4096 && /^xapp-[A-Za-z0-9-]+$/.test(value)

function SlackTokenFields({ draft, errors, disabled, repair, onChange, Problem }) {
  const fields = [
    ['botToken', repair ? 'New bot token' : 'Bot token', undefined],
    ['appToken', repair ? 'New app-level token' : 'App-Level Token', repair ? t('Already set. Leave blank to keep it.') : undefined],
  ]
  return fields.map(([name, label, placeholder]) => h('label', { key: name, className: 'oc-field' },
    h('span', null, t(label)),
    h('input', { name, type: 'password', autoComplete: 'off', value: draft[name] ?? '', placeholder, disabled,
      'aria-invalid': Boolean(errors[name]), onChange: event => onChange(name, event.target.value) }),
    h(Problem, { text: errors[name] && t(errors[name]) })))
}

function useSlackTokens(repair) {
  const [draft, setDraft] = useState({})
  const [errors, setErrors] = useState({})
  return {
    draft, errors,
    onChange(name, value) {
      setDraft(previous => ({ ...previous, [name]: value }))
      setErrors(previous => ({ ...previous, [name]: null }))
    },
    validated() {
      const botToken = (draft.botToken ?? '').trim()
      const appToken = (draft.appToken ?? '').trim()
      const botError = validBotToken(botToken) ? null : BOT_ERROR
      const appError = (repair && !appToken) || validAppToken(appToken) ? null : APP_ERROR
      setErrors({ botToken: botError, appToken: appError })
      if (botError || appError) return null
      setDraft({})
      return { botToken, appToken }
    },
  }
}

export function SlackTokenConnect({ active, Problem, Spinner, onBusy, onConnected }) {
  const fields = useSlackTokens(false)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState(null)
  const submitting = useRef(false)
  const submit = async event => {
    event.preventDefault()
    if (submitting.current || !active()) return
    setProblem(null)
    const input = fields.validated()
    if (!input) return
    submitting.current = true
    setBusy(true)
    onBusy(true)
    try {
      const made = await call('omni-slack-token-connect', input)
      if (active()) onConnected(made)
    } catch (error) {
      if (active()) setProblem(tokenProblem(error, CONNECT_ERRORS, CONNECT_FAILED))
    } finally {
      if (active()) {
        submitting.current = false
        setBusy(false)
        onBusy(false)
      }
    }
  }
  return h(Fragment, null,
    h('h2', null, t('Connect your Slack app')),
    h('ol', { className: 'oc-numbered' },
      h('li', null, rich('Open your app in {slack}', { slack: h('a', { href: 'https://api.slack.com/apps', target: '_blank', rel: 'noopener noreferrer' }, t('Slack’s app settings')) })),
      h('li', null, t('Under Socket Mode, turn Socket Mode on')),
      h('li', null, t('Under OAuth & Permissions, install the app to your workspace and copy the Bot User OAuth Token')),
      h('li', null, t('Under Basic Information, in App-Level Tokens, copy a token with connections:write and authorizations:read'))),
    h('p', { className: 'oc-fine' }, t('Both tokens come from the same Slack app.')),
    h('p', { className: 'oc-fine' }, t('The tokens stay with your Omni. This page never shows them again.')),
    h('form', { className: 'oc-field', onSubmit: submit },
      h(SlackTokenFields, { ...fields, disabled: busy, Problem }),
      h('div', { className: 'oc-row' },
        h('button', { type: 'submit', className: 'oc-primary', disabled: busy }, t('Connect')),
        busy ? h(Spinner, { text: t('Connecting…') }) : null),
      h(Problem, { text: problem })))
}

const FieldProblem = ({ text }) => text ? h('p', { className: 'oc-problem', role: 'alert' }, text) : null

export function SlackTokenFix({ channel, omni }) {
  const fields = useSlackTokens(true)
  const busy = Boolean(channel.busy)
  return h('form', { className: 'oc-field', onSubmit: event => {
    event.preventDefault()
    if (busy) return
    const input = fields.validated()
    if (input) return omni.fixSlackTokens(channel.id, input.botToken, input.appToken)
  } },
  h(SlackTokenFields, { ...fields, disabled: busy, repair: true, Problem: FieldProblem }),
  h('div', { className: 'oc-row' },
    h('button', { type: 'submit', className: 'oc-primary', disabled: busy }, t('Update tokens and reconnect'))))
}
