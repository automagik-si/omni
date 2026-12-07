import { createElement as h, Fragment, useEffect, useRef, useState } from 'react'
import { call, icons, t } from './core.js'
import { rich } from './omni-update.js'

const { ChevronRightIcon } = icons
export const SLACK_APPS = 'https://api.slack.com/apps'
const CALLBACK = '/api/v2/slack/oauth/callback'
const URL_ERROR = 'Enter an HTTPS public URL containing only the host and optional port.'
const CHANGED = 'Slack setup changed. Check setup before trying again.'
const AMBIGUOUS = 'Slack settings may have been saved. Check setup before trying again.'
const RESET_AMBIGUOUS = 'Slack setup may have been reset. Check setup before trying again.'
const CHECK_FAILED = 'Could not read Slack setup from Omni. Check for updates and try again.'
const FORBIDDEN = 'This Omni link cannot change Omni’s global settings.'
const UPDATE_OMNI = 'To change the Slack app from here, update Omni first.'
const APP_CREDENTIALS = 'Basic Information → App Credentials'
const APP_LEVEL_TOKENS = 'Basic Information → App-Level Tokens'
const FIELDS = {
  clientId: ['slack.app.client_id', 'Client ID', 'Enter the Slack Client ID.', '1234567890.1234567890', APP_CREDENTIALS],
  clientSecret: ['slack.app.client_secret', 'Client Secret', 'Paste the Slack Client Secret.', 'a1b2c3d4e5f6…', APP_CREDENTIALS],
  signingSecret: ['slack.app.signing_secret', 'Signing Secret', 'Paste the Slack Signing Secret.', '9f8e7d6c5b4a…', APP_CREDENTIALS],
  appToken: ['slack.app.app_token', 'App-Level Token', 'Paste an app-level token that starts with xapp-.', 'xapp-…', APP_LEVEL_TOKENS],
}

const BEFORE_SAVE = [
  URL_ERROR, CHECK_FAILED,
  'Check the Slack app setup fields.',
  'Choose to replace the Slack app and enter all four credentials.',
  FORBIDDEN, UPDATE_OMNI,
  'Slack setup is already being saved. Try again in a moment.',
  ...Object.values(FIELDS).map(([, , message]) => message),
]
const matches = (message, key) => message === key || message === t(key)
const presentFields = app => Object.values(FIELDS).filter(([key]) => !app.missing.includes(key))
const presentKeys = app => presentFields(app).map(([key]) => key).sort().join(',')
const resetResult = (app, priorRevision) => ({ complete: app.resetComplete, present: presentKeys(app), unchanged: app.setupRevision === priorRevision })

export function SlackAppSettingsLink() {
  return h('a', { className: 'oc-ext', href: SLACK_APPS, target: '_blank', rel: 'noopener noreferrer' }, t('Slack app settings'))
}

export function Help({ title, children }) {
  return h('details', { className: 'oc-help' },
    h('summary', null, h(ChevronRightIcon), title), children)
}

export function slackStatusInput() {
  const origin = typeof window === 'undefined' ? undefined : window?.location?.origin
  return typeof origin === 'string' && origin.startsWith('https://') ? { pageOrigin: origin } : {}
}

function confirmedBase(app) {
  return app.redirectUrl?.slice(0, -CALLBACK.length) ?? ''
}

function originInput(text, confirmed) {
  const value = text.trim()
  if (confirmed && value === confirmed) return value
  if (!/^https:\/\/[^/\s@%*?#\\\p{Cc}]+\/?$/iu.test(value) || value.length > 2048) return null
  return URL.parse(value)?.origin ?? null
}

function validCredential(field, value) {
  if (field === 'appToken') return value.length <= 4096 && /^xapp-[A-Za-z0-9-]+$/.test(value)
  const max = field === 'clientId' ? 255 : 4096
  return value.length <= max && /^[^\s\p{Cc}]+$/u.test(value) && !/^(?:[*•●]+|\.{3,}|…+|\[?(?:redacted|masked)\]?)$/iu.test(value)
}

export function SlackAppSetup({ app, onStatus, active, Problem, Spinner, change = false, onLeave, onTokens, onBusy }) {
  const confirmed = confirmedBase(app)
  const present = presentFields(app)
  const partial = !app.configured && present.length > 0
  const [publicUrl, setPublicUrl] = useState(() => confirmed || app.suggestedPublicUrl || '')
  const [values, setValues] = useState({})
  const [errors, setErrors] = useState({})
  const [replaceApp, setReplaceApp] = useState(() => typeof app.resetComplete === 'boolean' && partial)
  const [problem, setProblem] = useState(null)
  const [checkNeeded, setCheckNeeded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [armed, setArmed] = useState(false)
  const [lastReset, setLastReset] = useState(() => typeof app.resetComplete === 'boolean' ? resetResult(app) : null)
  const busy = useRef(false)
  const missing = key => app.missing.includes(key)
  const capable = app.change === 'available'
  const names = present.map(([, label]) => t(label)).join(', ')
  const envHeld = lastReset?.complete === true && present.length > 0 && lastReset.present === presentKeys(app)
  const replacing = change || replaceApp
  const normalized = originInput(publicUrl, confirmed)
  const dirty = !confirmed || normalized !== confirmed
  const callback = dirty ? (normalized ? normalized + CALLBACK : null) : app.redirectUrl
  useEffect(() => { setArmed(false) }, [app.setupRevision])

  const adopt = (fresh) => {
    setPublicUrl(confirmedBase(fresh) || fresh.suggestedPublicUrl || '')
    setValues({})
    setErrors({})
    setCheckNeeded(false)
    onStatus(fresh)
  }
  const perform = async (action) => {
    if (busy.current || !active()) return
    busy.current = true
    setSaving(true)
    onBusy?.(true)
    setProblem(null)
    try {
      await action()
    } finally {
      busy.current = false
      if (active()) {
        setSaving(false)
        onBusy?.(false)
      }
    }
  }
  const recheck = () => perform(async () => {
    try {
      const fresh = await call('omni-slack-app', slackStatusInput())
      if (active()) adopt(fresh)
    } catch {
      if (active()) setProblem(t(CHECK_FAILED))
    }
  })
  const showError = (error, resetting) => {
    if (!active()) return
    setArmed(false)
    const changed = matches(error?.message, CHANGED)
    const forbidden = (change || resetting) && (error?.code === 'bot/read-only' || matches(error?.message, FORBIDDEN))
    const known = BEFORE_SAVE.find(key => matches(error?.message, key))
    if (!changed && !forbidden && (known || error?.code === 'bot/invalid' || error?.code === 'bot/read-only')) {
      setProblem(t(known ?? 'Check the Slack app setup fields.'))
      return
    }
    setValues({})
    if (changed) setReplaceApp(false)
    setCheckNeeded(true)
    setProblem(t(changed ? CHANGED : forbidden ? FORBIDDEN : resetting ? RESET_AMBIGUOUS : AMBIGUOUS))
  }
  const submit = (step) => {
    const payload = { step, setupRevision: app.setupRevision, publicUrl: normalized }
    const found = normalized ? {} : { publicUrl: URL_ERROR }
    if (step === 'credentials') {
      if (replacing) payload.replaceApp = true
      for (const [name, [key, , message]] of Object.entries(FIELDS)) {
        const value = values[name]?.trim() ?? ''
        if (validCredential(name, value)) payload[name] = value
        else if (value || missing(key) || replacing) found[name] = message
      }
    }
    setErrors(found)
    if (checkNeeded || Object.keys(found).length) return
    return perform(async () => {
      try {
        const fresh = await call('omni-slack-app-save', payload)
        if (!active()) return
        setArmed(false)
        adopt(fresh)
        if (change && step === 'credentials') onLeave()
      } catch (error) {
        showError(error, false)
      }
    })
  }
  const reset = () => perform(async () => {
    try {
      const fresh = await call('omni-slack-app-reset', { setupRevision: app.setupRevision })
      if (!active()) return
      setArmed(false)
      setLastReset(resetResult(fresh, app.setupRevision))
      setReplaceApp(!fresh.configured && presentFields(fresh).length > 0)
      adopt(fresh)
    } catch (error) {
      showError(error, true)
    }
  })
  const allCredentialsPresent = present.length === Object.keys(FIELDS).length
  const resetLabel = allCredentialsPresent ? t('Reset Slack app') : t('Finish reset')
  let resetNotice = null
  if (envHeld) {
    resetNotice = t('Omni still finds these credentials after the reset: {names}. If Omni’s environment sets SLACK_CLIENT_ID, SLACK_CLIENT_SECRET, SLACK_SIGNING_SECRET or SLACK_APP_TOKEN, remove them where Omni runs. Or enter all four credentials of the Slack app to use.', { names })
  } else if (lastReset?.complete === false && present.length > 0) {
    if (!allCredentialsPresent) resetNotice = t('Slack setup was only partly reset. Finish the reset, or enter all four credentials of one Slack app.')
    else resetNotice = lastReset.unchanged ? t('Slack app reset did not finish. Nothing was removed.') : t(RESET_AMBIGUOUS)
  }

  const urlInput = h('input', { className: 'oc-mono', type: 'text', inputMode: 'url', name: 'publicUrl', value: publicUrl,
    placeholder: 'https://omni.example.com', disabled: saving || checkNeeded, 'aria-label': change ? t('Omni public URL') : undefined,
    'aria-invalid': Boolean(errors.publicUrl), onChange: event => { setPublicUrl(event.target.value); setErrors({ ...errors, publicUrl: null }) } })
  const urlProblem = h(Problem, { text: errors.publicUrl && t(errors.publicUrl) })
  const urlAction = dirty
    ? h('button', { type: 'button', className: 'oc-secondary', disabled: saving || checkNeeded, onClick: () => submit('public-url') }, t('Use this public URL'))
    : app.manifestUrl && !checkNeeded && !saving ? h('a', { className: change ? 'oc-secondary' : 'oc-secondary oc-ext',
      href: app.manifestUrl, target: '_blank', rel: 'noopener noreferrer', onClick: () => { if (partial) setReplaceApp(true) } }, t('Create Slack App')) : null
  const urlFields = change
    ? h('div', { className: 'oc-field' }, h('span', null, t('Omni public URL')),
      h('div', { className: 'oc-url-row' }, urlInput, urlAction), urlProblem,
      callback ? h('p', { className: 'oc-fine' }, rich('Redirect: {url}', { url: h('code', null, callback) })) : null)
    : h(Fragment, null,
      h('label', { className: 'oc-field' }, h('span', null, t('Omni public URL')), urlInput, urlProblem,
        h('p', { className: 'oc-fine' }, t('Also used by other Omni integrations.'))),
      callback ? h('label', { className: 'oc-field' },
        h('span', null, dirty ? t('Slack redirect URL preview') : t('Slack redirect URL')),
        h('input', { className: 'oc-mono', type: 'text', readOnly: true, value: callback, onFocus: event => event.target.select() })) : null,
      h('div', { className: 'oc-row' }, urlAction), h('div', { className: 'oc-divider' }))
  const setupForm = h(change ? 'div' : Fragment, change ? { className: armed ? 'oc-stack oc-muted' : 'oc-stack' } : null,
    h('div', { className: 'oc-pane-head' }, h('h2', null, change ? t('Change Slack app') : t('Set up your Slack app')), h(SlackAppSettingsLink)),
    change ? h('p', { className: 'oc-fine' }, t('New approvals use this app. Existing channels keep their credentials.')) : null,
    urlFields,
    partial && !change ? h('div', null,
      h('label', null, h('input', { type: 'checkbox', checked: replaceApp, disabled: saving || checkNeeded, onChange: event => {
        setReplaceApp(event.target.checked)
        if (!event.target.checked && !missing(FIELDS.clientId[0])) setValues({ ...values, clientId: '' })
      } }), ' ', t('Replace the Slack app'))) : null,
    replacing ? h('p', { className: 'oc-fine' }, t('Enter all four credentials from the same Slack app.')) : null,
    h('form', { className: 'oc-field oc-stack', onSubmit: event => { event.preventDefault(); return submit('credentials') } },
      Object.entries(FIELDS).map(([name, [key, label, , example, path]]) => h('label', { key, className: 'oc-field' },
        h('span', null, t(label)),
        h('input', { className: 'oc-mono', name, type: name === 'clientId' ? 'text' : 'password', value: values[name] ?? '', autoComplete: 'off',
          disabled: saving || checkNeeded, 'aria-invalid': Boolean(errors[name]),
          placeholder: !missing(key) && !replacing ? t('Already set. Leave blank to keep it.') : example,
          onChange: event => {
            const value = event.target.value
            if (name === 'clientId' && !missing(key) && value.trim()) setReplaceApp(true)
            setValues({ ...values, [name]: value })
            setErrors({ ...errors, [name]: null })
          } }),
        h(Problem, { text: errors[name] && t(errors[name]) }),
        h('p', { className: 'oc-fine' }, path))),
      h(Help, { title: t('Where do I find these in Slack?') },
        h('ol', { className: 'oc-numbered' },
          h('li', null, h('span', null, rich('Save your public URL, then click {create} (pre-fills the manifest) or open {slack}.', {
            create: h('strong', null, t('Create Slack App')),
            slack: h('a', { href: SLACK_APPS, target: '_blank', rel: 'noopener noreferrer' }, t('Slack’s app settings')),
          }))),
          h('li', null, h('span', null, rich('Under {place}, turn Socket Mode on.', { place: h('strong', null, 'Socket Mode') }))),
          h('li', null, h('span', null, rich('Under {place}, copy {id}, {secret}, and {signing}.', {
            place: h('strong', null, APP_CREDENTIALS), id: h('strong', null, 'Client ID'),
            secret: h('strong', null, 'Client Secret'), signing: h('strong', null, 'Signing Secret'),
          }))),
          h('li', null, h('span', null, rich('Under {place}, generate a token with {write} and {read}.', {
            place: h('strong', null, APP_LEVEL_TOKENS), write: h('code', null, 'connections:write'), read: h('code', null, 'authorizations:read'),
          }))))),
      h('div', { className: 'oc-row' },
        checkNeeded ? h('button', { type: 'button', className: 'oc-secondary', disabled: saving, onClick: recheck }, t('Check Slack setup'))
          : h('button', { type: 'submit', className: 'oc-primary', disabled: saving }, t('Save and continue')),
        change ? h('button', { type: 'button', className: 'oc-link', disabled: saving, onClick: () => { setValues({}); onLeave() } }, t('Back to join options'))
          : h('p', { className: 'oc-fine' }, rich('No public address? {link}', {
            link: h('button', { type: 'button', className: 'oc-link', disabled: saving, onClick: () => { if (!busy.current) onTokens?.() } }, t('Paste the tokens')),
          }))),
      saving ? h(Spinner, { text: t('Checking Slack setup…') }) : null))
  const removal = t('This removes four saved credentials from Omni. Set up a Slack app again to use Approve in Slack.')
  return h(Fragment, null,
    setupForm,
    capable && present.length > 0 && !envHeld ? h('section', { className: 'oc-danger oc-danger-stack', 'aria-label': resetLabel },
      h('strong', null, armed ? t('Reset the Slack app on this Omni?') : resetLabel),
      h('p', null, armed || allCredentialsPresent ? removal : t('Omni still has these Slack app credentials: {names}', { names })),
      armed ? h(Fragment, null,
        h('p', null, t('Existing channels keep their saved credentials.')),
        h('p', null, t('You may need to restart a Slack approval in progress.')),
        confirmed ? h('p', null, t('The public URL stays {url}.', { url: confirmed })) : null,
        h('p', null, t('The Slack app stays installed.'))) : null,
      h('div', { className: 'oc-row' }, armed ? h(Fragment, null,
        h('button', { type: 'button', className: 'oc-secondary', disabled: saving || checkNeeded, onClick: () => setArmed(false) }, t('Cancel')),
        h('button', { type: 'button', className: 'oc-danger-go oc-danger-armed', disabled: saving || checkNeeded, onClick: reset }, saving ? t('Resetting Slack app…') : resetLabel))
        : h('button', { type: 'button', className: 'oc-danger-go', disabled: saving || checkNeeded, onClick: () => setArmed(true) }, resetLabel))) : null,
    h(Problem, { text: resetNotice }),
    h(Problem, { text: problem }))
}
