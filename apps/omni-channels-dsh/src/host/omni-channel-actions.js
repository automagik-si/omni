// Changing Omni's channels from the Channels page, on the linked Omni: add one (WhatsApp by
// its QR code or a phone-number code, Telegram and Discord by a bot token, Slack through
// Slack's own sign-in as a bot or as the person, WhatsApp Business with its Meta details or
// through Kapso), reconnect, pause and resume it, and reply in a chat. Every call goes through this host with
// the linked key (rt.omniRequest, omni.js), so the key never reaches the page: the page gets
// the channel, the code to scan, the connection state and Omni's own words when it refuses.
// A token or access token the person types goes from the page to here once and is not
// returned. The webhook setup endpoint separately returns the shared verification token only
// to an unlocked global settings administrator, through a writable host.
//
// What the key may do is read from POST /auth/validate: without instances:write the page
// stays read-only for channels, without messages:send for replies. An Omni from before that
// route is tried, and a 403 says the key cannot.
import { createHmac, randomBytes } from 'node:crypto'
import { z } from 'zod'
import { answerSettingsOf } from './threads.js'
import { settingsSchemas } from './channel-settings.js'
import { answerersOf, readBounded } from './omni.js'
import { isLoopback } from './omni-discover.js'
import { SLACK_CALLBACK_PATH } from './slack-oauth-callback.js'
const Settings = settingsSchemas(z)

// The channel types the page adds here, with how each pairs. Slack's sign-in creates its
// channel on Omni's side (omni-slack-start), and WhatsApp Business is created and connected
// in one call (omni-wab-connect), so neither goes through omni-channel-create.
export const LIVE_TYPES = { 'whatsapp-baileys': 'qr', telegram: 'token', discord: 'token' }
export const ALL_TYPES = ['whatsapp-baileys', 'whatsapp-business', 'slack', 'telegram', 'discord']

// What Discord's invite gives the bot: view channels, send messages (also in threads), read
// history, embed links, attach files and add reactions. The scopes add slash commands.
export const DISCORD_PERMISSIONS = [1n << 10n, 1n << 11n, 1n << 38n, 1n << 16n, 1n << 14n, 1n << 15n, 1n << 6n].reduce((sum, bit) => sum | bit, 0n)

// A Discord bot token starts with its application id in base64; the invite needs that id.
export function discordInviteUrl(botToken) {
  const [head] = String(botToken ?? '').split('.')
  let id = ''
  try {
    id = Buffer.from(head.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
  } catch {
    return null
  }
  if (!/^\d{15,22}$/.test(id)) return null
  const query = new URLSearchParams({ client_id: id, scope: 'bot applications.commands', permissions: String(DISCORD_PERMISSIONS) })
  return `https://discord.com/oauth2/authorize?${query}`
}
export const FORBIDDEN_CHANGE = 'This device\'s key can\'t change channels; ask your Omni\'s owner.'
export const FORBIDDEN_SEND = 'This device\'s key can\'t send messages; ask your Omni\'s owner.'

const ABILITIES_TTL_MS = 60_000
// Cancelling pairing deletes only a channel this page created that has not connected yet.
// Explicit instance deletion is a separate action, available for existing channels too.
const PENDING_TTL_MS = 30 * 60_000

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const refused = message => Object.assign(new Error(message), { code: 'bot/refused' })

const redactToken = (value, submitted) => typeof value === 'string' && submitted ? value.replaceAll(submitted, '[REDACTED]') : value
// These operations return flat receipts. Keep only sanitized words and a fresh error;
// retaining a provider's error/cause/stack could retain the credential too.
async function tokenSafe(body, run) {
  const submitted = typeof body?.token === 'string' ? body.token.trim() : ''
  try {
    return Object.fromEntries(Object.entries(await run()).map(([key, value]) => [key, redactToken(value, submitted)]))
  } catch (error) {
    throw Object.assign(new Error(redactToken(error?.message ?? 'Could not reach your Omni. Try again in a moment.', submitted)), { code: error?.code ?? 'bot/refused' })
  }
}

const id = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
const token = z.string().trim().min(8).max(4096).regex(/^\S+$/)
const CreatePayload = z.object({
  type: z.enum(Object.keys(LIVE_TYPES)),
  name: z.string().trim().min(1).max(80),
  token: token.optional(),
})
const TelegramAttach = z.object({
  name: CreatePayload.shape.name,
  token: token.regex(/^\d{6,12}:[A-Za-z0-9_-]{30,}$/),
  source: z.string().trim().max(200).optional(),
  answerBot: z.string().min(1).max(200).optional(),
}).strict()
const TelegramBotId = z.union([z.number().int().positive(), z.string().regex(/^\d+$/)])
const ChannelPayload = z.object({ id })
const PhonePayload = z.object({ id, phone: z.string().trim().regex(/^\+?[\d\s().-]{8,24}$/) })
const ActPayload = z.object({ id, action: z.enum(['reconnect', 'pause', 'resume', 'token', 'delete']), token: token.optional() })
const SendPayload = z.object({ chatId: id, text: z.string().min(1).max(4000).refine(text => text.trim() !== '') })
const SlackStartPayload = z.strictObject({ mode: z.enum(['bot', 'user']) })
const SlackNonce = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/)
const SlackResultPayload = z.strictObject({ nonce: SlackNonce })
const SlackBotToken = z.string().trim().max(4096).regex(/^xoxb-[A-Za-z0-9-]+$/)
const SlackAppToken = z.string().trim().max(4096).regex(/^xapp-[A-Za-z0-9-]+$/)
const SlackTokenConnect = z.strictObject({ botToken: SlackBotToken, appToken: SlackAppToken })
const SlackTokenRepair = z.strictObject({ id, botToken: SlackBotToken, appToken: SlackAppToken.optional() })
const metaId = z.string().trim().regex(/^\d{5,25}$/)
const WabPayload = z.object({
  name: z.string().trim().min(1).max(80),
  accessToken: token,
  phoneNumberId: metaId,
  wabaId: metaId,
  // A Meta-compatible provider such as Kapso; all absent means Meta direct.
  apiBaseUrl: z.string().trim().max(500).regex(/^https:\/\/\S+$/).optional(),
  authMode: z.enum(['bearer', 'x-api-key']).optional(),
  webhookSecret: token.optional(),
  signatureMode: z.enum(['x-hub-signature-256', 'x-webhook-signature']).optional(),
})

// Kapso: the Omni keeps one Kapso project key; the page picks one of the project's numbers.
const KapsoKeyPayload = z.object({ apiKey: token })
const KapsoConnectPayload = z.object({ name: z.string().trim().min(1).max(80), phoneNumberId: metaId })
const KapsoTestPayload = z.object({ id, phone: z.string().trim().regex(/^\+?[\d\s().-]{8,24}$/) })
const KapsoNumbers = z.object({ data: z.object({
  items: z.array(z.object({ phoneNumberId: z.string().max(40), wabaId: z.string().max(40), displayPhoneNumber: z.string().max(64).nullable(), name: z.string().max(200).nullable() })).max(500),
  webhookUrl: z.string().url().max(2048).nullable(),
}) })
const KapsoLink = z.object({ data: z.object({ url: z.string().url().max(4096), expiresAt: z.string().max(64).nullable() }) })
const KapsoConnected = z.object({ data: z.object({ displayPhoneNumber: z.string().max(64).nullable() }).passthrough() })
export const KAPSO_TEST_TEXT = 'Omni test message: this WhatsApp Business number is connected.'
export const KAPSO_OUTDATED = 'This Omni can\'t connect through Kapso yet. Update Omni first.'

const Deleted = z.object({ success: z.literal(true) })
const Instance = z.object({ data: z.object({ id, name: z.string(), channel: z.string() }).passthrough() })
const SlackTokenInstance = z.object({ data: Instance.shape.data.pick({ id: true, channel: true }).extend({
  slackConnectionMethod: z.string().nullable(), slackAuthMode: z.string().nullable(),
}) })
const Status = z.object({ data: z.object({ state: z.string().max(40), isConnected: z.boolean().optional(), message: z.string().max(500).nullish(), profileName: z.string().max(200).nullish(), ownerIdentifier: z.string().max(200).nullish() }).passthrough() })
const Qr = z.object({ data: z.object({ qr: z.string().max(2048).nullable(), expiresAt: z.string().max(64).nullable() }).passthrough() })
const PhoneCode = z.object({ data: z.object({ code: z.string().min(4).max(16), expiresIn: z.number().optional() }).passthrough() })
const Chat = z.object({ data: z.object({ id, instanceId: id, externalId: z.string().min(1) }).passthrough() })
const Validate = z.object({ data: z.object({ scopes: z.array(z.string()) }).passthrough() })
const Supported = z.object({ items: z.array(z.object({ id: z.string(), loaded: z.boolean().optional() }).passthrough()) }).passthrough()
const PUBLIC_URL = 'server.public_url'
const SLACK_CREDENTIALS = {
  clientId: 'slack.app.client_id', clientSecret: 'slack.app.client_secret',
  signingSecret: 'slack.app.signing_secret', appToken: 'slack.app.app_token',
}
const SLACK_CLEAR_ORDER = [SLACK_CREDENTIALS.appToken, SLACK_CREDENTIALS.signingSecret, SLACK_CREDENTIALS.clientSecret, SLACK_CREDENTIALS.clientId]
const SlackKey = z.enum([PUBLIC_URL, ...Object.values(SLACK_CREDENTIALS)])
const SlackApp = z.object({
  configured: z.boolean(),
  missing: z.array(SlackKey).max(5).refine(keys => new Set(keys).size === keys.length),
  redirectUrl: z.string().nullable(),
  manifestUrl: z.string().nullable(),
  settingsRevision: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
}).refine(app => app.configured === (app.missing.length === 0) &&
  (app.missing.includes(PUBLIC_URL) ? app.redirectUrl === null && app.manifestUrl === null : app.redirectUrl !== null))
const LegacySlackApp = z.strictObject({ configured: z.boolean() })
const SlackStatusInput = z.strictObject({ pageOrigin: z.string().optional() })
const SlackSettingsAccess = z.object({ data: Validate.shape.data.extend({ valid: z.literal(true) }) })
const slackCredential = limit => z.string().trim().min(1).max(limit).regex(/^[^\s\p{Cc}]+$/u)
  .refine(value => !/^(?:[*•●]+|\.{3,}|…+|\[?(?:redacted|masked)\]?)$/iu.test(value))
const SlackFields = {
  setupRevision: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  publicUrl: z.string().trim().min(1).max(2048),
}
const SlackReset = z.strictObject({ setupRevision: SlackFields.setupRevision })
const SlackSettingMissing = z.object({ error: z.object({
  code: z.literal('NOT_FOUND'), details: z.object({ resourceType: z.literal('Setting'), resourceId: SlackKey }),
}) })
const SlackSave = z.discriminatedUnion('step', [
  z.strictObject({ step: z.literal('public-url'), ...SlackFields }),
  z.strictObject({
    step: z.literal('credentials'), ...SlackFields, replaceApp: z.boolean().optional(),
    clientId: slackCredential(255).optional(), clientSecret: slackCredential(4096).optional(),
    signingSecret: slackCredential(4096).optional(), appToken: z.string().trim().max(4096).regex(/^xapp-[A-Za-z0-9-]+$/).optional(),
  }),
])
const SlackManifest = z.object({
  settings: z.object({ socket_mode_enabled: z.literal(true) }),
  oauth_config: z.object({ redirect_urls: z.array(z.string()).length(1) }),
})
const SLACK_STATUS_ERROR = 'Could not read Slack setup from Omni. Check for updates and try again.'
const SLACK_SAVE_AMBIGUOUS = 'Slack settings may have been saved. Check setup before trying again.'
const SLACK_RESET_AMBIGUOUS = 'Slack setup may have been reset. Check setup before trying again.'
const SLACK_SETUP_CHANGED = 'Slack setup changed. Check setup before trying again.'
const SLACK_REPLACE_REQUIRED = 'Choose to replace the Slack app and enter all four credentials.'
const SLACK_UPDATE_OMNI = 'To change the Slack app from here, update Omni first.'
const SLACK_SAVE_FORBIDDEN = 'This Omni link cannot change Omni’s global settings.'
const SLACK_SAVE_BUSY = 'Slack setup is already being saved. Try again in a moment.'
const SLACK_PUBLIC_URL_ERROR = 'Enter an HTTPS public URL containing only the host and optional port.'
const SLACK_FIELD_ERRORS = {
  clientId: 'Enter the Slack Client ID.',
  clientSecret: 'Paste the Slack Client Secret.',
  signingSecret: 'Paste the Slack Signing Secret.',
  appToken: 'Paste an app-level token that starts with xapp-.',
}
const SLACK_OAUTH_ERRORS = new Map([
  ['SLACK_ACCESS_DENIED', 'Slack sign-in was cancelled. Start again when you’re ready.'],
  ['SLACK_OAUTH_EXCHANGE_FAILED', 'Slack could not verify the sign-in. Check the Slack app settings and try again.'],
  ['SLACK_USER_TOKEN_MISSING', 'Slack did not grant personal access. Check the app’s user scopes and try again.'],
  ['SLACK_ENTERPRISE_INSTALL_UNSUPPORTED', 'Choose a Slack workspace instead of installing for the entire organization.'],
  ['SLACK_INSTALL_FAILED', 'Omni could not save the Slack channel. Check Channels before trying again.'],
  ['SLACK_CONNECT_FAILED', 'Omni could not connect the Slack channel. Check Channels for the saved channel.'],
  ['SLACK_OAUTH_ERROR', 'Slack reported a sign-in error. Try again.'],
])
const SLACK_BOT_TOKEN_ERROR = 'Paste a bot token that starts with xoxb-.'
const SLACK_TOKENS_REFUSED = 'Slack did not accept these tokens. Check both tokens and that Socket Mode is on, then try again.'
const SLACK_TOKENS_IN_USE = 'This Slack app is already connected here as a bot. Open that channel in Channels, or delete it before connecting again.'
const SLACK_TOKENS_FAILED = 'Could not connect Slack. Check the tokens and try again.'
const SLACK_TOKENS_UNSURE = SLACK_OAUTH_ERRORS.get('SLACK_CONNECT_FAILED')
const SLACK_TOKENS_BUSY = 'Slack is already being connected. Try again in a moment.'
const SLACK_TOKENS_INSECURE = 'Send Slack tokens only to an Omni on this computer or over HTTPS.'
const SLACK_REPAIR_FAILED = 'Could not reconnect. Check both tokens and try again.'
const SLACK_RECEIPT_BYTES = 4096
const SLACK_INSTANCE_BYTES = 1024 * 1024

async function slackJson(response, max = SLACK_RECEIPT_BYTES) {
  try {
    const bytes = await readBounded(response, max)
    return bytes?.length ? JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) : null
  } catch {
    return null
  }
}

function parseSlackTokens(schema, body, fallback) {
  const input = schema.safeParse(body)
  if (input.success) return input.data
  const field = input.error.issues[0]?.path[0]
  throw invalid(field === 'botToken' ? SLACK_BOT_TOKEN_ERROR : field === 'appToken' ? SLACK_FIELD_ERRORS.appToken : fallback)
}

const slackForbidden = status => status === 401 || status === 403

const WebhookSetup = z.object({ data: z.object({
  callbackUrl: z.string().url().nullable(), verifyToken: z.string().max(8192).nullable(),
  appSecretConfigured: z.boolean(), state: z.enum(['ready', 'public_url_missing', 'public_url_invalid', 'verify_token_missing']),
}) })
const SlackStart = z.object({ authorizeUrl: z.string().max(4096), nonce: SlackNonce, expiresAt: z.iso.datetime().optional() })
const SlackResult = z.discriminatedUnion('status', [
  z.object({ status: z.literal('pending') }),
  z.object({ status: z.literal('done'), instanceId: id }),
  z.object({ status: z.literal('error'), code: z.string().max(80).optional() }),
])

function slackPublicBase(input, allowPrefix = false) {
  const raw = typeof input === 'string' ? input.trim() : ''
  if (!/^https:\/\/[^/]+(?:\/.*)?$/i.test(raw) || raw.length > 2048 || /[\s\\*?#\p{Cc}]/u.test(raw)) return null
  const url = URL.parse(raw)
  const [, authority, rawPath = ''] = /^https:\/\/([^/]+)(.*)$/i.exec(raw)
  if (!url || /[@%]/.test(authority)) return null
  const path = rawPath === '/' ? '' : rawPath
  if (!path) return url.origin
  if (!allowPrefix || path.endsWith(SLACK_CALLBACK_PATH)) return null
  try {
    const segments = path.slice(1).split('/').map(decodeURIComponent)
    if (segments.some(part => !part || part === '.' || part === '..' || /[/\\*?#%\s\p{Cc}]/u.test(part))) return null
  } catch {
    return null
  }
  return url.origin + url.pathname
}

function slackPublicSuggestion(input) {
  const base = slackPublicBase(input)
  if (!base) return null
  const { hostname } = new URL(base)
  return isLoopback(base) || /^(?:localhost\.|127\.|0\.0\.0\.0$|\[::\]$|\[::ffff:)/i.test(hostname) ? null : base
}

function slackManifestUrl(raw, redirectUrl) {
  if (!raw || raw.length > 32 * 1024 || /[\s\\#\p{Cc}]/u.test(raw)) return null
  if (!raw.startsWith('https://api.slack.com/apps?')) return null
  const url = URL.parse(raw)
  if (!url || url.searchParams.size !== 2 || url.searchParams.get('new_app') !== '1') return null
  try {
    const manifest = SlackManifest.safeParse(JSON.parse(url.searchParams.get('manifest_json')))
    return manifest.success && manifest.data.oauth_config.redirect_urls[0] === redirectUrl ? url.href : null
  } catch {
    return null
  }
}

function slackAppStatus(raw) {
  const parsed = SlackApp.safeParse(raw)
  if (!parsed.success) {
    const legacy = LegacySlackApp.safeParse(raw)
    if (!legacy.success) throw refused(SLACK_STATUS_ERROR)
    return { ...legacy.data, modern: false, missing: [], publicUrl: null, redirectUrl: null, manifestUrl: null, settingsRevision: null }
  }
  const { missing, configured, redirectUrl, manifestUrl } = parsed.data
  const settingsRevision = parsed.data.settingsRevision ?? null
  const publicUrl = redirectUrl?.endsWith(SLACK_CALLBACK_PATH) && !/[\s\p{Cc}]/u.test(redirectUrl)
    ? slackPublicBase(redirectUrl.slice(0, -SLACK_CALLBACK_PATH.length), true) : null
  if (!publicUrl && redirectUrl !== null) {
    return { modern: true, configured: false, missing: [...missing, PUBLIC_URL], publicUrl: null, redirectUrl: null, manifestUrl: null, settingsRevision }
  }
  return {
    modern: true, configured, missing, publicUrl, redirectUrl, settingsRevision,
    manifestUrl: publicUrl && slackManifestUrl(manifestUrl, redirectUrl),
  }
}

const parse = (schema, value, what) => {
  const parsed = schema.safeParse(value ?? {})
  if (!parsed.success) throw invalid(what)
  return parsed.data
}

// The API's own rule (services/api-keys.ts scopeAllows): "*", the scope itself, or its namespace.
export function scopeAllows(scopes, required) {
  const [namespace] = required.split(':')
  return scopes.includes('*') || scopes.includes(required) || scopes.includes(`${namespace}:*`)
}

// A WhatsApp owner is a JID; the page shows the number.
const phoneOf = owner => (typeof owner === 'string' ? owner.replace(/[:@].*$/, '').replace(/^(\d{6,})$/, '+$1') : '')

export function install(rt) {
  const pending = new Map()
  let abilities = null

  async function request(method, path, body) {
    let response
    try {
      response = await rt.omniRequest(method, path, body === undefined ? {} : { body })
    } catch {
      throw refused('Could not reach your Omni. Try again in a moment.')
    }
    if (response === null) throw refused('No Omni is linked here.')
    const json = await response.json().catch(() => null)
    return { status: response.status, ok: response.ok, json, message: typeof json?.error?.message === 'string' ? json.error.message : null }
  }
  // Omni's answer, or its own words for why not.
  async function must(method, path, body, forbidden = FORBIDDEN_CHANGE) {
    const reply = await request(method, path, body)
    if (reply.status === 401 || reply.status === 403) throw refused(forbidden)
    if (!reply.ok) throw refused(reply.message ?? `Omni answered ${reply.status}`)
    return reply.json
  }

  async function readAbilities() {
    if (abilities && Date.now() - abilities.at < ABILITIES_TTL_MS) return abilities.value
    const reply = await request('POST', '/auth/validate')
    const parsed = Validate.safeParse(reply.json)
    // An Omni that cannot say is tried; a refusal then says the key cannot.
    const value = reply.ok && parsed.success
      ? { changeChannels: scopeAllows(parsed.data.data.scopes, 'instances:write'), send: scopeAllows(parsed.data.data.scopes, 'messages:send') }
      : { changeChannels: true, send: true }
    abilities = { at: Date.now(), value }
    return value
  }

  const sweep = () => {
    for (const [channelId, at] of pending) if (Date.now() - at > PENDING_TTL_MS) pending.delete(channelId)
  }

  async function create(body) {
    return tokenSafe(body, () => createChannel(body))
  }

  async function createChannel(body) {
    const payload = parse(CreatePayload, body, 'Name the channel, and paste its token when it takes one')
    const kind = LIVE_TYPES[payload.type]
    if (kind === 'token' && !payload.token) throw invalid('Paste the bot token')
    const reply = await must('POST', '/instances', { name: payload.name, channel: payload.type, ...(kind === 'token' ? { token: payload.token } : {}) })
    const created = parse(Instance, reply, 'Omni did not return the new channel')
    sweep()
    pending.set(created.data.id, Date.now())
    const invite = payload.type === 'discord' ? discordInviteUrl(payload.token) : null
    return { id: created.data.id, type: created.data.channel, name: created.data.name, ...(invite ? { inviteUrl: invite } : {}) }
  }

  // RFC-0001: trusted wizard host only, after confirmation and the old listener's
  // off receipt. Deliberately absent from ENDPOINTS, tools and the page.
  rt.omniTelegramAttach = body => tokenSafe(body, async () => {
    const input = parse(TelegramAttach, body, 'Paste the bot token')
    if (rt.readOnly?.() !== undefined) throw refused(rt.readOnly())
    if (input.answerBot !== undefined) {
      await rt.load()
      if (rt.botOf(input.answerBot)?.kind !== 'omni') throw refused('Answer mode needs a channel bot.')
    }
    const made = await createChannel({ type: 'telegram', name: input.name, token: input.token })
    const status = parse(Status, await must('GET', `/instances/${made.id}/status`), 'Omni did not say how the channel is').data
    const reportedBot = TelegramBotId.safeParse(status.botId)
    const receipt = {
      channelId: made.id, channelName: made.name,
      connected: status.isConnected === true || status.state === 'connected', detail: status.profileName || null,
      ...(reportedBot.success ? { botId: reportedBot.data } : {}),
    }
    if (input.answerBot !== undefined) {
      const action = (name, value) => rt.extended.endpointOf(name).fn(value)
      const bot = rt.botOf(input.answerBot)
      if (bot?.kind !== 'omni') throw refused('Answer mode needs a channel bot.')
      const proposal = await action('propose_answer_bot', { name: bot.name, channelIds: [made.id] })
      await action('confirm_answer_bot', proposal)
      await rt.load()
      const settings = answerSettingsOf(rt.botOf(input.answerBot))
      const otherChannels = Object.entries(rt.state.omniOwnership?.channels ?? {}).some(([id, owner]) => id !== made.id && owner === input.answerBot)
      const answering = settings.enabled || !otherChannels
      if (answering && !settings.enabled) await action('omni-answer-settings', { ...settings, botId: input.answerBot, enabled: true })
      Object.assign(receipt, { answerBot: input.answerBot, answering, ...(!answering ? { reason: 'other-channels' } : {}) })
    }
    if (input.source !== undefined) rt.ctx.logger?.info?.('omni-channels: Telegram attached %s (source: %s)', made.id, redactToken(input.source.replace(/\s+/g, ' '), input.token))
    return receipt
  })

  // The channel types this Omni has loaded, of the ones the page can add; null when the Omni
  // cannot say, and the page then offers them all.
  async function types() {
    const reply = await request('GET', '/instances/supported-channels').catch(() => null)
    const parsed = Supported.safeParse(reply?.json)
    if (!reply?.ok || !parsed.success) return { types: null }
    const loaded = new Set(parsed.data.items.filter(item => item.loaded === true).map(item => item.id))
    return { types: ALL_TYPES.filter(type => loaded.has(type)) }
  }

  // Omni owns the settings and OAuth exchange. These calls stay on one URL/key snapshot.
  const slackFlows = new Map()
  const setupKey = randomBytes(32)
  const slackSaves = new Set()
  const slackTokenWrites = new Set()
  let confirmedOrigin = null
  const flowFor = (nonce) => {
    const entry = slackFlows.get(nonce)
    if (entry && entry.until > Date.now()) return entry
    slackFlows.delete(nonce)
    return null
  }
  rt.slackFlowTarget = nonce => flowFor(nonce)?.targetId
  rt.slackPublicOrigin = targetId => confirmedOrigin?.targetId === targetId ? confirmedOrigin.origin : null

  async function slackTarget(message) {
    try {
      const target = await rt.omniTarget()
      if (target) return target
    } catch {
      // Credential resolution can include details of the private link.
    }
    throw refused(message)
  }
  const currentSlackTargetId = () => rt.omniTargetId().catch(() => null)

  async function slackRequest(target, method, path, body) {
    try {
      const response = await rt.omniRequest(method, path, { ...target, body, redirect: 'manual' })
      if (response) return { ok: response.ok, status: response.status, json: await response.json() }
    } catch {
      // Return only fixed Slack-specific errors to the caller.
    }
    return { ok: false }
  }

  async function readSlackStatus(target) {
    const reply = await slackRequest(target, 'GET', '/slack/app')
    if (!reply.ok) throw refused(SLACK_STATUS_ERROR)
    return slackAppStatus(reply.json)
  }

  const writableHost = () => typeof rt.readOnly === 'function' && rt.readOnly() === undefined
  const secureSlackTarget = ({ url }) => {
    const base = URL.parse(url)
    if (!base || /[\s\\?#\p{Cc}]/u.test(url) || base.username || base.password) return false
    return base.protocol === 'https:' || (base.protocol === 'http:' && isLoopback(base))
  }
  async function canWriteSlackSettings(target) {
    if (!writableHost() || !secureSlackTarget(target)) return false
    const reply = await slackRequest(target, 'POST', '/auth/validate')
    const access = SlackSettingsAccess.safeParse(reply.json)
    return reply.ok && access.success && scopeAllows(access.data.data.scopes, 'settings:write')
  }

  const revisionOf = (app, targetId) => createHmac('sha256', setupKey)
    .update(JSON.stringify([targetId, app.redirectUrl, [...app.missing].sort(), app.settingsRevision])).digest('base64url')

  function slackView(app, target, targetId, canConfigure, pageOrigin) {
    confirmedOrigin = app.publicUrl ? { targetId, origin: new URL(app.publicUrl).origin } : null
    if (!canConfigure) {
      return {
        configured: app.configured, missing: [], redirectUrl: app.configured ? app.redirectUrl : null,
        manifestUrl: app.configured ? app.manifestUrl : null, canConfigure, suggestedPublicUrl: null, setupRevision: null, change: null,
      }
    }
    const local = isLoopback(target.url)
    const suggestion = local ? (rt.slackCallbackAvailable
      ? slackPublicSuggestion(process.env.AUTOMAGIK_PUBLIC_URL) ?? slackPublicSuggestion(pageOrigin) : null) : slackPublicSuggestion(target.url)
    return {
      configured: app.configured, missing: app.missing, redirectUrl: app.redirectUrl, manifestUrl: app.manifestUrl,
      canConfigure, suggestedPublicUrl: app.publicUrl ?? suggestion, setupRevision: revisionOf(app, targetId),
      change: app.settingsRevision ? 'available' : app.configured ? 'update-omni' : null,
    }
  }

  async function slackApp(body) {
    const { pageOrigin } = parse(SlackStatusInput, body, 'Could not read Slack setup.')
    const target = await slackTarget(SLACK_STATUS_ERROR)
    const targetId = await rt.omniTargetId(target)
    const app = await readSlackStatus(target)
    const allowed = app.modern && await canWriteSlackSettings(target)
    if (targetId !== await currentSlackTargetId()) throw refused(SLACK_STATUS_ERROR)
    return slackView(app, target, targetId, allowed && writableHost(), pageOrigin)
  }

  function slackSettings(input, app, publicUrl) {
    const settings = {}
    if (publicUrl !== app.publicUrl) settings[PUBLIC_URL] = publicUrl
    if (input.step === 'public-url') return settings
    const fields = Object.entries(SLACK_CREDENTIALS)
    const missing = fields.filter(([, key]) => app.missing.includes(key))
    const present = fields.filter(([, key]) => !app.missing.includes(key))
    if (input.clientId !== undefined && !app.missing.includes(SLACK_CREDENTIALS.clientId) && !input.replaceApp) {
      throw invalid(SLACK_REPLACE_REQUIRED)
    }
    for (const [field, key] of [...present, ...missing]) {
      const value = input[field]
      if (value === undefined && (input.replaceApp || app.missing.includes(key))) throw invalid(SLACK_FIELD_ERRORS[field])
      if (value !== undefined) settings[key] = value
    }
    return settings
  }

  async function slackAppSave(body) {
    const parsed = SlackSave.safeParse(body)
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path[0]
      throw invalid(field === 'publicUrl' ? SLACK_PUBLIC_URL_ERROR :
        Object.hasOwn(SLACK_FIELD_ERRORS, field) ? SLACK_FIELD_ERRORS[field] : 'Check the Slack app setup fields.')
    }
    const input = parsed.data
    const target = await slackTarget(SLACK_SAVE_FORBIDDEN)
    if (!writableHost() || !secureSlackTarget(target)) throw refused(SLACK_SAVE_FORBIDDEN)
    const targetId = await rt.omniTargetId(target)
    if (slackSaves.has(targetId)) throw refused(SLACK_SAVE_BUSY)
    slackSaves.add(targetId)
    try {
      const app = await readSlackStatus(target)
      if (!await canWriteSlackSettings(target)) throw refused(SLACK_SAVE_FORBIDDEN)
      if (!app.modern || input.setupRevision !== revisionOf(app, targetId)) throw invalid(SLACK_SETUP_CHANGED)
      if (app.configured && !app.settingsRevision) throw invalid(SLACK_UPDATE_OMNI)
      if (app.configured && input.step === 'credentials' && !input.replaceApp) throw invalid(SLACK_REPLACE_REQUIRED)
      const existing = slackPublicBase(input.publicUrl, true)
      const publicUrl = existing && existing === app.publicUrl ? existing : slackPublicBase(input.publicUrl)
      if (!publicUrl) throw invalid(SLACK_PUBLIC_URL_ERROR)
      const settings = slackSettings(input, app, publicUrl)
      if (targetId !== await currentSlackTargetId()) throw invalid(SLACK_SETUP_CHANGED)
      if (!writableHost()) throw refused(SLACK_SAVE_FORBIDDEN)
      const changed = Object.keys(settings).length > 0
      try {
        if (changed) {
          const reason = input.step === 'public-url' ? 'Configure Slack app public URL' : 'Configure Slack app credentials'
          const response = await rt.omniRequest('PATCH', '/settings', { ...target, body: { settings, reason }, redirect: 'manual' })
          void response?.body?.cancel().catch(() => {})
          if (!response?.ok) throw refused(SLACK_SAVE_AMBIGUOUS)
        }
        const fresh = await readSlackStatus(target)
        if (fresh.publicUrl !== publicUrl || (input.step === 'public-url' && !fresh.manifestUrl) || targetId !== await currentSlackTargetId()) {
          throw refused(SLACK_SAVE_AMBIGUOUS)
        }
        if (input.step === 'credentials' && app.configured && (!fresh.configured || fresh.settingsRevision === app.settingsRevision)) {
          throw refused(SLACK_SAVE_AMBIGUOUS)
        }
        return slackView(fresh, target, targetId, writableHost())
      } catch {
        throw refused(changed ? SLACK_SAVE_AMBIGUOUS : SLACK_STATUS_ERROR)
      }
    } finally {
      slackSaves.delete(targetId)
    }
  }

  async function clearSlackSetting(target, key) {
    try {
      const response = await rt.omniRequest('DELETE', `/settings/${key}`, { ...target, redirect: 'manual' })
      if (response?.status === 404) {
        const bytes = await readBounded(response, 4096)
        if (!bytes) return false
        const missing = SlackSettingMissing.safeParse(JSON.parse(bytes.toString('utf8')))
        return missing.success && missing.data.error.details.resourceId === key
      }
      void response?.body?.cancel().catch(() => {})
      return response?.ok === true
    } catch {
      return false
    }
  }

  async function slackAppReset(body) {
    const { setupRevision } = parse(SlackReset, body, 'Check the Slack app setup fields.')
    const target = await slackTarget(SLACK_SAVE_FORBIDDEN)
    if (!writableHost() || !secureSlackTarget(target)) throw refused(SLACK_SAVE_FORBIDDEN)
    const targetId = await rt.omniTargetId(target)
    if (slackSaves.has(targetId)) throw refused(SLACK_SAVE_BUSY)
    slackSaves.add(targetId)
    try {
      const app = await readSlackStatus(target)
      if (!await canWriteSlackSettings(target)) throw refused(SLACK_SAVE_FORBIDDEN)
      if (!app.modern || setupRevision !== revisionOf(app, targetId)) throw invalid(SLACK_SETUP_CHANGED)
      if (!app.settingsRevision) throw invalid(SLACK_UPDATE_OMNI)
      if (SLACK_CLEAR_ORDER.every(key => app.missing.includes(key))) throw invalid(SLACK_SETUP_CHANGED)
      if (targetId !== await currentSlackTargetId()) throw invalid(SLACK_SETUP_CHANGED)
      if (!writableHost()) throw refused(SLACK_SAVE_FORBIDDEN)

      let complete = true
      for (const key of SLACK_CLEAR_ORDER) {
        if (targetId !== await currentSlackTargetId() || !writableHost()) throw refused(SLACK_RESET_AMBIGUOUS)
        complete = await clearSlackSetting(target, key)
        if (!complete) break
      }
      if (targetId !== await currentSlackTargetId()) throw refused(SLACK_RESET_AMBIGUOUS)
      try {
        const fresh = await readSlackStatus(target)
        if (targetId !== await currentSlackTargetId() || fresh.publicUrl !== app.publicUrl) throw refused(SLACK_RESET_AMBIGUOUS)
        return { ...slackView(fresh, target, targetId, writableHost()), resetComplete: complete }
      } catch {
        throw refused(SLACK_RESET_AMBIGUOUS)
      }
    } finally {
      slackSaves.delete(targetId)
    }
  }

  async function slackStart(body) {
    const message = 'Could not start the Slack sign-in. Try again.'
    const { mode } = parse(SlackStartPayload, body, 'Pick how Omni joins Slack')
    if (rt.readOnly?.() !== undefined) throw refused(FORBIDDEN_CHANGE)
    const target = await slackTarget(message)
    const targetId = await rt.omniTargetId(target)
    const reply = await slackRequest(target, 'POST', '/slack/oauth/start', { mode, entry: 'cli' })
    if (reply.status === 401 || reply.status === 403) throw refused(FORBIDDEN_CHANGE)
    if (reply.status === 409 && reply.json?.error?.code === 'SLACK_APP_NOT_CONFIGURED') return { configured: false }
    const started = SlackStart.safeParse(reply.json)
    if (!reply.ok || !started.success || targetId !== await currentSlackTargetId()) throw refused(message)
    const { authorizeUrl, nonce } = started.data
    if (!/^https:\/\/slack\.com\/oauth\/v2\/authorize(?:\?|$)/.test(authorizeUrl) || /[\s\\#\p{Cc}]/u.test(authorizeUrl)) throw refused(message)
    const expiresAt = started.data.expiresAt ?? new Date(Date.now() + 300_000).toISOString()
    for (const known of slackFlows.keys()) flowFor(known)
    slackFlows.set(nonce, { targetId, until: Date.parse(expiresAt) + 60_000 })
    return { configured: true, authorizeUrl, nonce, expiresAt }
  }

  async function slackResult(body) {
    const message = 'Could not refresh the Slack sign-in. Retrying soon.'
    const { nonce } = parse(SlackResultPayload, body, 'Unknown Slack sign-in')
    const entry = flowFor(nonce)
    const target = await slackTarget(message)
    if (!entry || entry.targetId !== await rt.omniTargetId(target)) throw invalid('Unknown Slack sign-in')
    const reply = await slackRequest(target, 'GET', `/slack/oauth/result/${nonce}`)
    const result = SlackResult.safeParse(reply.json)
    if (!reply.ok || !result.success) throw refused(message)
    if (entry.targetId !== await currentSlackTargetId() || flowFor(nonce) !== entry) throw invalid('Unknown Slack sign-in')
    if (result.data.status !== 'pending') slackFlows.delete(nonce)
    if (result.data.status === 'done') return { status: 'done', id: result.data.instanceId }
    if (result.data.status === 'error') return { status: 'error', message: SLACK_OAUTH_ERRORS.get(result.data.code) ?? 'Slack did not finish the sign-in. Try again.' }
    return { status: 'pending' }
  }


  async function withSlackTokenTarget(fallback, run) {
    if (rt.readOnly?.() !== undefined) throw refused(FORBIDDEN_CHANGE)
    const target = await slackTarget(fallback)
    if (!secureSlackTarget(target)) throw refused(SLACK_TOKENS_INSECURE)
    const targetId = await rt.omniTargetId(target).catch(() => null)
    if (!targetId) throw refused(fallback)
    if (slackTokenWrites.has(targetId)) throw refused(SLACK_TOKENS_BUSY)
    slackTokenWrites.add(targetId)
    try {
      return await run(target, targetId)
    } finally {
      slackTokenWrites.delete(targetId)
    }
  }

  async function slackTokenRequest(target, method, path, options = {}) {
    try {
      return await rt.omniRequest(method, path, { ...target, ...options, redirect: 'manual' })
    } catch {
      return null
    }
  }

  async function connectSlackTokens(target, targetId, channelId, { botToken, appToken }, fallback) {
    if (targetId !== await currentSlackTargetId()) return fallback
    if (rt.readOnly?.() !== undefined) return FORBIDDEN_CHANGE
    const response = await slackTokenRequest(target, 'POST', `/instances/${channelId}/connect`, {
      body: { token: botToken, ...(appToken ? { slackAppToken: appToken } : {}) },
      signal: AbortSignal.timeout(45_000),
    })
    if (response?.ok) {
      void response?.body?.cancel().catch(() => {})
      return null
    }
    if (!response) return fallback
    const { status } = response
    if (slackForbidden(status)) return FORBIDDEN_CHANGE
    const code = (await slackJson(response))?.error?.code
    if (status === 409 && code === 'SLACK_APP_TOKEN_IN_USE') return SLACK_TOKENS_IN_USE
    if (fallback === SLACK_TOKENS_FAILED && ((status === 500 && code === 'CONNECTION_FAILED') || (status === 400 && code === 'INVALID_TOKEN'))) {
      return SLACK_TOKENS_REFUSED
    }
    return fallback
  }

  async function slackTokenConnect(body) {
    const input = parseSlackTokens(SlackTokenConnect, body, SLACK_TOKENS_FAILED)
    return withSlackTokenTarget(SLACK_TOKENS_FAILED, async (target, targetId) => {
      for (let attempt = 1; attempt <= 20; attempt++) {
        const name = attempt === 1 ? 'Slack' : `Slack ${attempt}`
        const response = await slackTokenRequest(target, 'POST', '/instances', { body: { name, channel: 'slack' } })
        if (!response || response.status === 502 || response.status === 504) throw refused(SLACK_TOKENS_UNSURE)
        if (slackForbidden(response.status)) throw refused(FORBIDDEN_CHANGE)
        if (!response.ok) {
          if (response.status === 409 && (await slackJson(response))?.error?.code === 'CONFLICT') continue
          throw refused(SLACK_TOKENS_FAILED)
        }
        const created = Instance.safeParse(await slackJson(response, SLACK_INSTANCE_BYTES))
        if (response.status !== 201 || !created.success || created.data.data.channel !== 'slack' || created.data.data.name !== name) {
          throw refused(SLACK_TOKENS_UNSURE)
        }
        const { id: channelId } = created.data.data
        const failure = await connectSlackTokens(target, targetId, channelId, input, SLACK_TOKENS_FAILED)
        if (failure === null) return { id: channelId, type: 'slack', name }
        const deleted = await slackTokenRequest(target, 'DELETE', `/instances/${channelId}`)
        const confirmed = deleted?.ok && Deleted.safeParse(await slackJson(deleted)).success
        throw refused(confirmed ? failure : SLACK_TOKENS_UNSURE)
      }
      throw refused(SLACK_TOKENS_FAILED)
    })
  }

  async function slackTokenRepair(body) {
    const input = parseSlackTokens(SlackTokenRepair, body, SLACK_REPAIR_FAILED)
    return withSlackTokenTarget(SLACK_REPAIR_FAILED, async (target, targetId) => {
      const response = await slackTokenRequest(target, 'GET', `/instances/${input.id}`)
      if (slackForbidden(response?.status)) throw refused(FORBIDDEN_CHANGE)
      if (!response?.ok) throw refused(SLACK_REPAIR_FAILED)
      const checked = SlackTokenInstance.safeParse(await slackJson(response, SLACK_INSTANCE_BYTES))
      if (!checked.success || checked.data.data.id !== input.id) throw refused(SLACK_REPAIR_FAILED)
      const instance = checked.data.data
      if (instance.channel !== 'slack' || instance.slackConnectionMethod === 'oauth' || instance.slackAuthMode === 'user') {
        throw invalid(SLACK_REPAIR_FAILED)
      }
      const failure = await connectSlackTokens(target, targetId, input.id, input, SLACK_REPAIR_FAILED)
      if (failure !== null) throw refused(failure)
      return { ok: true }
    })
  }

  // WhatsApp Business with the details from Meta's WhatsApp Manager: the channel is created
  // and connected here in one go, and removed again when Meta refuses the details.
  async function wabConnect(body) {
    const { name, ...connect } = parse(WabPayload, body, 'Fill in the access token, the phone number ID and the WhatsApp Business Account ID')
    const created = parse(Instance, await must('POST', '/instances', { name, channel: 'whatsapp-business' }), 'Omni did not return the new channel')
    const channelId = created.data.id
    try {
      await must('POST', `/instances/${channelId}/whatsapp-business/connect`, connect)
    } catch (error) {
      await request('DELETE', `/instances/${channelId}`).catch(() => {})
      throw error
    }
    return { id: channelId, type: 'whatsapp-business', name: created.data.name }
  }

  // Kapso: Omni makes every Kapso call itself (its /channels/whatsapp-business/kapso routes);
  // the key goes from the page to Omni once and is never read back. A channel is created only
  // for a picked number, and removed again when the connect fails.
  async function kapsoReply(method, path, body) {
    const reply = await request(method, path, body)
    if (reply.status === 401 || reply.status === 403) throw refused(FORBIDDEN_CHANGE)
    // An Omni from before these routes answers 404; the only 404 they give is an unknown number.
    if (reply.status === 404 && reply.json?.error?.code !== 'KAPSO_NUMBER_NOT_FOUND') throw refused(KAPSO_OUTDATED)
    return reply
  }
  async function kapsoNumbers() {
    const reply = await kapsoReply('GET', '/channels/whatsapp-business/kapso/numbers')
    const code = reply.json?.error?.code
    if (code === 'KAPSO_NOT_CONFIGURED') return { configured: false }
    if (code === 'KAPSO_KEY_REFUSED') return { configured: false, message: reply.message }
    if (!reply.ok) throw refused(reply.message ?? `Omni answered ${reply.status}`)
    const { items, webhookUrl } = parse(KapsoNumbers, reply.json, 'Omni did not return the Kapso numbers').data
    return { configured: true, numbers: items, publicAddress: webhookUrl !== null }
  }
  async function kapsoKey(body) {
    const { apiKey } = parse(KapsoKeyPayload, body, 'Paste the Kapso project API key')
    const reply = await kapsoReply('PUT', '/channels/whatsapp-business/kapso/key', { apiKey })
    if (!reply.ok) throw refused(reply.message ?? `Omni answered ${reply.status}`)
    return { saved: true }
  }
  async function kapsoSetupLink() {
    const reply = await kapsoReply('POST', '/channels/whatsapp-business/kapso/setup-link')
    if (!reply.ok) throw refused(reply.message ?? `Omni answered ${reply.status}`)
    const { url, expiresAt } = parse(KapsoLink, reply.json, 'Omni did not return a setup link').data
    if (new URL(url).protocol !== 'https:') throw refused('Omni sent a setup link that is not https')
    return { url, expiresAt }
  }
  async function kapsoConnect(body) {
    const { name, phoneNumberId } = parse(KapsoConnectPayload, body, 'Pick one of your Kapso numbers')
    const created = parse(Instance, await must('POST', '/instances', { name, channel: 'whatsapp-business' }), 'Omni did not return the new channel')
    const channelId = created.data.id
    let connected
    try {
      const reply = await kapsoReply('POST', `/instances/${channelId}/whatsapp-business/kapso/connect`, { phoneNumberId })
      if (!reply.ok) throw refused(reply.message ?? `Omni answered ${reply.status}`)
      connected = parse(KapsoConnected, reply.json, 'Omni did not confirm the connection')
    } catch (error) {
      await request('DELETE', `/instances/${channelId}`).catch(() => {})
      throw error
    }
    return { id: channelId, type: 'whatsapp-business', name: created.data.name, detail: connected.data.displayPhoneNumber }
  }
  // Sent only when the person presses the button, to the number they typed.
  async function kapsoTest(body) {
    const { id: channelId, phone } = parse(KapsoTestPayload, body, 'Type the phone number with its country code')
    await must('POST', '/messages/send', { instanceId: channelId, to: `+${phone.replace(/\D/g, '')}`, text: KAPSO_TEST_TEXT }, FORBIDDEN_SEND)
    return { sent: true }
  }

  // Where pairing stands: the connection state and, while WhatsApp waits for a scan, the code.
  async function webhookSetup() {
    const reply = await request('GET', '/channels/whatsapp-business/webhook-setup')
    if ([401, 403].includes(reply.status)) return { authorized: false }
    // Never reflect server error bodies: they might contain credential material.
    if (!reply.ok) throw refused('Could not load Meta webhook setup. Update Omni or ask an admin.')
    return { authorized: true, ...parse(WebhookSetup, reply.json, 'Invalid Meta webhook setup response').data }
  }

  async function pairing(body) {
    const { id: channelId } = parse(ChannelPayload, body, 'Unknown channel')
    const status = parse(Status, await must('GET', `/instances/${channelId}/status`), 'Omni did not say how the channel is')
    const { state, isConnected, message, profileName, ownerIdentifier } = status.data
    const connected = isConnected === true || state === 'connected'
    if (connected) pending.delete(channelId)
    let qr = null
    let expiresAt = null
    if (!connected) {
      const code = await request('GET', `/instances/${channelId}/qr`)
      const parsed = Qr.safeParse(code.json)
      if (code.ok && parsed.success) ({ qr, expiresAt } = parsed.data.data)
    }
    return { state, connected, qr, expiresAt, ...(message ? { message } : {}), detail: profileName || phoneOf(ownerIdentifier) || null }
  }

  async function phoneCode(body) {
    const payload = parse(PhonePayload, body, 'Type the phone number with its country code')
    const reply = parse(PhoneCode, await must('POST', `/instances/${payload.id}/pair`, { phoneNumber: `+${payload.phone.replace(/\D/g, '')}` }), 'Omni did not return a code')
    return { code: reply.data.code, expiresIn: reply.data.expiresIn ?? 60 }
  }

  async function cancel(body) {
    const { id: channelId } = parse(ChannelPayload, body, 'Unknown channel')
    sweep()
    if (!pending.has(channelId)) return { removed: false }
    pending.delete(channelId)
    await must('DELETE', `/instances/${channelId}`)
    return { removed: true }
  }

  async function act(body) {
    const payload = parse(ActPayload, body, 'Pick what to do with the channel')
    const path = `/instances/${payload.id}`
    if (payload.action === 'delete') {
      parse(Deleted, await must('DELETE', path), 'Omni did not confirm instance deletion')
      pending.delete(payload.id)
    } else if (payload.action === 'pause') await must('POST', `${path}/disconnect`)
    else if (payload.action === 'token') {
      if (!payload.token) throw invalid('Paste the new token')
      await must('POST', `${path}/connect`, { token: payload.token })
    } else await must('POST', `${path}/connect`, {})
    return { ok: true }
  }

  async function settings(body) {
    const { id: channelId } = parse(ChannelPayload.strict(), body, 'Unknown channel')
    const [channel, routes, listed] = await Promise.all([
      must('GET', `/instances/${channelId}`),
      // The channel's routes say which chats answer through an agent of their own; a route
      // read that fails is no route, never a settings page without its settings.
      request('GET', `/instances/${channelId}/routes`).then(reply => (reply.ok && Array.isArray(reply.json?.items) ? reply.json.items : []), () => []),
      agents().catch(() => ({ items: [] })),
    ])
    const instance = parse(Instance, channel, 'Omni did not return the channel')
    const names = new Map(listed.items.map(agent => [agent.id, agent.name]))
    // The channel's own assignment is the page's "Assigned agent" select; answerers says who
    // answers in fact, and where that was decided, so an inherited or routed agent is named.
    return { settings: parse(Settings.read, instance.data, 'Omni returned invalid settings'), answerers: answerersOf(instance.data, routes, names) }
  }
  async function saveSettings(body) {
    const payload = parse(z.object({ id, patch: Settings.patch }).strict(), body, 'Check the channel settings')
    const reply = await request('PATCH', `/instances/${payload.id}`, payload.patch)
    if (reply.status === 401 || reply.status === 403) throw refused(FORBIDDEN_CHANGE)
    if (!reply.ok) throw refused(reply.status === 400
      ? `Settings rejected (${Object.keys(payload.patch).join(', ')}). Check types, limits and JSON shapes; update Omni if fields are unsupported.`
      : reply.message ?? `Omni answered ${reply.status}`)
    return { ok: true }
  }
  async function agents() {
    return parse(z.object({ items: z.array(z.object({ id, name: z.string().max(255) })) }),
      await must('GET', '/agents?limit=200'), 'Omni did not return the agents')
  }
  async function wabRepair(body) {
    const payload = parse(z.object({ id, accessToken: token, phoneNumberId: metaId, wabaId: metaId,
      appId: metaId.optional(), businessId: metaId.optional() }).strict(), body, 'Re-enter the token and Meta identifiers')
    const { id: channelId, ...credentials } = payload
    // Never reuse wabConnect: its create/cleanup lifecycle must not own an existing channel.
    try {
      await must('POST', `/instances/${channelId}/whatsapp-business/connect`, credentials)
    } catch (error) {
      // A provider error can quote credentials. The server persists them before connecting.
      throw refused(error.message === FORBIDDEN_CHANGE ? FORBIDDEN_CHANGE : 'Could not reconnect. Credentials may have been saved; check the token and identifiers and retry.')
    }
    return { ok: true }
  }

  async function send(body) {
    const payload = parse(SendPayload, body, 'Type a message')
    const chat = parse(Chat, await must('GET', `/chats/${payload.chatId}`, undefined, FORBIDDEN_SEND), 'Omni does not know that chat')
    const reply = await must('POST', '/messages/send', { instanceId: chat.data.instanceId, to: chat.data.externalId, text: payload.text }, FORBIDDEN_SEND)
    // The channel's id for the message: the chat page knows Omni's row for it by it (#1773).
    const messageId = reply?.data?.messageId
    return { sent: true, ...(typeof messageId === 'string' && messageId !== '' ? { messageId } : {}) }
  }

  const ENDPOINTS = {
    'omni-channel-create': create, 'omni-channel-phone-code': phoneCode, 'omni-channel-cancel': cancel, 'omni-channel-act': act, 'omni-send': send,
    'omni-slack-app-save': slackAppSave, 'omni-slack-app-reset': slackAppReset, 'omni-slack-start': slackStart, 'omni-slack-result': slackResult,
    'omni-slack-token-connect': slackTokenConnect, 'omni-slack-token-repair': slackTokenRepair, 'omni-wab-connect': wabConnect,
    'omni-channel-settings-save': saveSettings, 'omni-wab-repair': wabRepair,
    'omni-kapso-key': kapsoKey, 'omni-kapso-setup-link': kapsoSetupLink, 'omni-kapso-connect': kapsoConnect, 'omni-kapso-test': kapsoTest,
    // Secret retrieval requires the team's writable-host gate as well as API authorization.
    'omni-wab-webhook-setup': webhookSetup,
  }
  const READS = { 'omni-channel-abilities': readAbilities, 'omni-channel-pairing': pairing, 'omni-channel-types': types, 'omni-slack-app': slackApp,
    'omni-channel-settings': settings, 'omni-channel-agents': agents, 'omni-kapso-numbers': kapsoNumbers }
  rt.omniChannelEndpoint = (endpoint, body) => {
    const run = READS[endpoint] ?? ENDPOINTS[endpoint]
    if (!run) throw invalid(`Unknown endpoint ${endpoint}`)
    return run(body)
  }
  // Reads answer any host that shows the page; the changes only a host that may change things.
  for (const name of Object.keys(READS)) {
    rt.ctx.effect(() => rt.hooks.endpoint(name, body => rt.omniChannelEndpoint(name, body), { read: true }), `omni-channels: ${name}`)
  }
  for (const name of Object.keys(ENDPOINTS)) {
    rt.ctx.effect(() => rt.hooks.endpoint(name, body => rt.omniChannelEndpoint(name, body)), `omni-channels: ${name}`)
  }
}
