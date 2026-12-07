import { createElement as h, Fragment, useRef, useState } from 'react'
import { call, t } from './core.js'
import { rich } from './omni-update.js'
import { SLACK_APP_TOKEN_ERROR, SLACK_BOT_TOKEN_ERROR, slackTokenConnectProblem } from './problem-words.js'
import { Help, SLACK_APPS, SlackAppSettingsLink } from './slack-app-setup.js'

const validBotToken = value => value.length <= 4096 && /^xoxb-[A-Za-z0-9-]+$/.test(value)
const validAppToken = value => value.length <= 4096 && /^xapp-[A-Za-z0-9-]+$/.test(value)
const APP_LEVEL_TOKENS = 'Basic Information → App-Level Tokens'

function BotTokenHelp() {
  return h(Help, { title: t('Where do I find it?') },
    h('ol', { className: 'oc-numbered' },
      h('li', null, h('span', null, rich('Open your app in {slack}.', {
        slack: h('a', { href: SLACK_APPS, target: '_blank', rel: 'noopener noreferrer' }, t('Slack’s app settings')),
      }))),
      h('li', null, h('span', null, rich('Under {place}, add Omni’s {scopes} and install the app to your workspace.', {
        place: h('strong', null, 'OAuth & Permissions'), scopes: h('strong', null, 'Bot Token Scopes'),
      }))),
      h('li', null, h('span', null, rich('Copy {token} from {place} (or {other}).', {
        token: h('strong', null, 'Bot User OAuth Token'), place: h('strong', null, 'OAuth & Permissions → OAuth Tokens'),
        other: h('strong', null, 'Settings → Install App'),
      })))),
    h('p', { className: 'oc-help-note' }, t('It only appears after Bot Token Scopes are added and the app is installed.')))
}

function AppTokenHelp() {
  return h(Help, { title: t('Where do I find it?') },
    h('ol', { className: 'oc-numbered' },
      h('li', null, h('span', null, rich('Under {place}, turn Socket Mode on.', { place: h('strong', null, 'Socket Mode') }))),
      h('li', null, h('span', null, rich('Under {place}, click {action}.', {
        place: h('strong', null, APP_LEVEL_TOKENS), action: h('strong', null, 'Generate Token and Scopes'),
      }))),
      h('li', null, h('span', null, rich('Add {write} and {read}, generate, and copy the {prefix} token.', {
        write: h('code', null, 'connections:write'), read: h('code', null, 'authorizations:read'), prefix: h('code', null, 'xapp-'),
      })))))
}

function SlackTokenFields({ draft, errors, disabled, repair, help, onChange, Problem }) {
  const fields = [
    ['botToken', repair ? t('New Bot User OAuth Token') : t('Bot User OAuth Token'), 'xoxb-…',
      t('OAuth & Permissions → OAuth Tokens, or Settings → Install App'), BotTokenHelp],
    ['appToken', repair ? t('New App-Level Token') : t('App-Level Token'), repair ? t('Already set. Leave blank to keep it.') : 'xapp-…',
      h(Fragment, null, APP_LEVEL_TOKENS, ' · ', h('code', null, 'connections:write'), ', ', h('code', null, 'authorizations:read')), AppTokenHelp],
  ]
  return fields.map(([name, label, placeholder, path, TokenHelp]) => h(Fragment, { key: name },
    h('label', { className: 'oc-field' },
      h('span', null, label),
      h('input', { className: 'oc-mono', name, type: 'password', autoComplete: 'off', value: draft[name] ?? '', placeholder, disabled,
        'aria-invalid': Boolean(errors[name]), onChange: event => onChange(name, event.target.value) }),
      h(Problem, { text: errors[name] && t(errors[name]) }),
      help ? h('p', { className: 'oc-fine' }, path) : null),
    help ? h(TokenHelp) : null))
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
      const botError = validBotToken(botToken) ? null : SLACK_BOT_TOKEN_ERROR
      const appError = (repair && !appToken) || validAppToken(appToken) ? null : SLACK_APP_TOKEN_ERROR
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
      if (active()) setProblem(slackTokenConnectProblem(error))
    } finally {
      if (active()) {
        submitting.current = false
        setBusy(false)
        onBusy(false)
      }
    }
  }
  return h(Fragment, null,
    h('div', { className: 'oc-pane-head' }, h('h2', null, t('Paste your Slack tokens')), h(SlackAppSettingsLink)),
    h('p', { className: 'oc-fine' }, t('Turn Socket Mode on first. Both tokens come from the same Slack app.')),
    h('form', { className: 'oc-field oc-stack', onSubmit: submit },
      h(SlackTokenFields, { ...fields, disabled: busy, help: true, Problem }),
      h('div', { className: 'oc-row' },
        h('button', { type: 'submit', className: 'oc-primary', disabled: busy }, t('Connect')),
        h('p', { className: 'oc-fine' }, t('Stored on your Omni; never shown again.')),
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
