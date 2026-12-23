// Omni's hands on the platform: the Bot that operates Omni (a Main Bot or an Omni Bot) finds any omni API operation in the API's own
// OpenAPI description (omni_endpoints) and calls it with this host's key (omni_call). Every
// call is drawn in the chat as a card (src/client/omni-live.js), so the user watches each
// read and each change happen. The browser reads through `omni-get`, GET operations only,
// for the live parts of those cards and of the canvases Omni draws.
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { z } from 'zod'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { EVENT_RUN_REFUSAL, isThreadSession, noteOmniStop, omniActorOf, operatesHere, operatesOmni } from './grants.js'
import { output } from './output.js'
import { SOURCE_ROUTES } from './omni-routes.js'
import { THREAD_TOOLS } from './threads.js'
import * as toolSeries from './tool-series.js'

const SPEC_TTL_MS = 10 * 60_000
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']
const FOUND_MAX = 12
const DETAILED = 3
const RESULT_MAX = 14_000
const SCHEMA_DEPTH = 3
const CARD_BODY_MAX = 12_000

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })

// Omni operates the platform through its tools and has no computer. With an omni to operate,
// the Sessions of a Bot that operates it lose DSH's computer tools and the team's start_task
// (grants.js): that work belongs to a Bot that has a computer, which the user picks.
export const COMPUTER_TOOLS = ['bash', 'read', 'write', 'edit', 'glob', 'grep', 'subagent', 'subagent_fork', 'workflow', 'job_kill', 'job_list', 'job_output', 'todo_write', 'working_directory']
const COMPUTER_REFUSAL = 'Omni has no computer: it works only through its own tools. Tell the user what the work needs, so they can give it to a Bot that has one.'

// Chat keys (POST /keys/children…) answer with key text, which must never reach a model: the
// host mints and revokes them itself, so omni_call refuses them before any request and
// omni_endpoints never lists them.
const KEY_ROUTE = /^\/keys\/children(\/|$)/
export const KEY_ROUTE_REFUSAL = 'Chat keys are not an operation for a Bot: this app mints and revokes them itself, and their answers carry key text.'

// A chat backfill starts only from the user's Start on its card (backfill.js), never from a
// model's call, even one the user confirms on a card.
const BACKFILL_START = /^\/chats\/[^/]+\/backfill\/?$/
export const BACKFILL_START_REFUSAL = 'A chat backfill starts only from the user\'s Start on its card: put one before them with propose_backfill.'

// A path as fetch and omni would route it: percent-decoded, slashes collapsed, dot segments resolved.
function routedForms(path) {
  let decoded = String(path ?? '')
  try { decoded = decodeURIComponent(decoded) } catch { /* malformed: test it as written */ }
  const collapsed = decoded.replace(/\/{2,}/g, '/')
  let resolved = collapsed
  try { resolved = new URL(collapsed, 'http://omni.invalid').pathname } catch { /* test it as collapsed */ }
  return [collapsed, resolved]
}

/** Whether a path, as fetch and omni would route it (percent-decoded, slashes collapsed, dot segments resolved), is a chat-key route. */
export function isKeyRoute(path) {
  return routedForms(path).some(form => KEY_ROUTE.test(form))
}

/** Whether a call starts a chat backfill, its path read as isKeyRoute reads one. */
export function startsBackfill(method, path) {
  return String(method ?? '').toUpperCase() === 'POST' && routedForms(path).some(form => BACKFILL_START.test(form))
}

// "/instances/{id}/qr" → /^\/instances\/[^/]+\/qr$/
const patternOf = path => new RegExp(`^${path.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\\?\{[^}]+\\?\}/g, '[^/]+')}$`)

// Each documented operation, with what the model needs to call it.
export function operationsOf(spec) {
  const ops = []
  for (const [path, item] of Object.entries(spec?.paths ?? {})) {
    for (const [method, op] of Object.entries(item ?? {})) {
      if (!METHODS.includes(method.toUpperCase()) || typeof op !== 'object') continue
      const body = op.requestBody?.content?.['application/json']?.schema
      ops.push({
        method: method.toUpperCase(), path, pattern: patternOf(path), summary: op.summary ?? op.operationId ?? '', tag: op.tags?.[0] ?? '',
        id: op.operationId ?? '', description: String(op.description ?? '').slice(0, 300),
        params: (op.parameters ?? []).map(param => ({ name: param.name, in: param.in, required: param.required === true, type: shapeOf(param.schema, 1), description: param.description ?? param.schema?.description ?? '' })),
        body: body ? shapeOf(body, 0) : null,
      })
    }
  }
  return ops
}

// A compact, readable type for a JSON schema: {name: string, kind?: "a" | "b", tags: string[]}.
export function shapeOf(schema, depth = 0) {
  if (!schema || typeof schema !== 'object') return 'any'
  if (schema.enum) return schema.enum.map(value => JSON.stringify(value)).join(' | ')
  const variants = schema.anyOf ?? schema.oneOf
  if (variants) return variants.map(variant => shapeOf(variant, depth)).join(' | ')
  if (schema.allOf) return schema.allOf.map(part => shapeOf(part, depth)).join(' & ')
  if (schema.type === 'array') return `${shapeOf(schema.items, depth)}[]`
  if (schema.type === 'object' || schema.properties) {
    if (depth >= SCHEMA_DEPTH || !schema.properties) return 'object'
    const required = new Set(schema.required ?? [])
    return `{${Object.entries(schema.properties).map(([name, value]) => `${name}${required.has(name) ? '' : '?'}: ${shapeOf(value, depth + 1)}`).join(', ')}}`
  }
  return schema.format ? `${schema.type ?? 'any'}(${schema.format})` : schema.type ?? 'any'
}

// Operations ranked by how many of the words they carry, best first.
export function search(ops, text) {
  const words = String(text ?? '').toLowerCase().split(/[^a-z0-9{}]+/).filter(word => word.length > 1)
  if (words.length === 0) return ops
  const scored = ops.map((op) => {
    // Parameter names count too: "unread chats" finds the list that takes unreadOnly.
    const hay = `${op.method} ${op.path} ${op.summary} ${op.tag} ${op.id} ${op.query ?? ''}`.toLowerCase()
    const score = words.reduce((sum, word) => sum + (hay.includes(word) ? (op.path.toLowerCase().includes(word) ? 2 : 1) : 0), 0)
    return { op, score }
  })
  return scored.filter(entry => entry.score > 0).sort((a, b) => b.score - a.score).map(entry => entry.op)
}

export const findOperation = (ops, method, path) => ops.find(op => op.method === method && op.pattern.test(path))

// The omni_call writes that run without asking: reads sent as POST, the user's own chat
// housekeeping, sending to themselves or to a group, connecting and syncing a channel, and
// generating media. Every other write, any DELETE included, asks the user first, Main Bot or
// not (grants.js), on a card with the whole call. That takes in automations, routes, agents,
// providers and webhook sources too: each can make Omni message someone, or post their
// messages somewhere, later and with no card of its own.
const QUIET_WRITES = [
  /^POST \/(access\/check|auth\/validate|events\/search|batch-jobs\/estimate|messages\/media\/download|messages\/read|messages\/send-self|messages\/send\/presence|chats\/sync-names)$/,
  /^POST \/events\/schemas\/[^/]+\/validate$/,
  /^POST \/instances\/[^/]+\/(connect|check-number|sync|sync\/profile)$/,
  /^POST \/chats\/[^/]+\/(archive|unarchive|hide|unhide|mute|unmute|pin|unpin|read|label)$/,
  /^POST \/messages\/[^/]+\/(read|star)$/,
  /^POST \/media\/(tts|stt|vision|imagine|music|film)$/,
]
export const SENDS = /^\/messages\/send(\/(media|contact|location|sticker|tts|forward|poll|embed))?$/
// Where many people read one shared room, not a person's inbox: a WhatsApp group or channel.
const SHARED_ROOM = /@(g\.us|newsletter)$/

const nonEmptyText = value => typeof value === 'string' && value.length > 0

/** Whether a normalized omni_call can post to a shared room or show custom presence text. */
export function postsToRoom(method, path, body) {
  if (method !== 'POST') return false
  if (SENDS.test(path)) {
    const to = body?.to
    return typeof to === 'string' && SHARED_ROOM.test(to)
  }
  if (path !== '/messages/send/presence' || body?.hold === true) return false
  if (body?.type !== 'typing' && body?.type !== 'recording') return false
  const { status, loadingMessages } = body
  return nonEmptyText(status) || (Array.isArray(loadingMessages) && loadingMessages.length > 0
    && Array.from(loadingMessages).every(nonEmptyText))
}

/** What an omni_call is when it asks first (send, delete, disconnect, change); null when it runs quietly. */
export function sensitiveCall(method, path, body) {
  if (method === 'GET') return null
  if (method === 'POST' && SENDS.test(path)) return SHARED_ROOM.test(String(body?.to ?? '')) ? null : 'send'
  const route = `${method} ${path}`
  if (QUIET_WRITES.some(pattern => pattern.test(route))) return null
  if (method === 'DELETE' || /\/(delete|edit)-channel$|\/groups\/[^/]+\/leave$|\/participants/.test(path)) return 'delete'
  if (/^\/instances\/[^/]+\/(disconnect|logout|restart)$|\/whatsapp-business\/connection$/.test(path)) return 'disconnect'
  if (/^\/instances\/[^/]+$/.test(path) && body?.isActive === false) return 'disconnect'
  if (/send|scheduled-messages|\/replay$|\/retry$|\/execute$|\/trigger$|\/say$/.test(path)) return 'send'
  return 'change'
}

// "/instances/{id}/self/chats" → "instances · self · chats", for a route with no summary.
const pathWords = path => path.split('/').filter(part => part && !part.startsWith('{')).map(part => part.replace(/[-_]/g, ' ')).join(' · ')

// The documented operations, then the routes omni's source declares that its OpenAPI
// description leaves out (chats, sending, …), with their path parameters and body schema.
export function withSourceRoutes(ops, routes = SOURCE_ROUTES) {
  const known = new Set(ops.map(op => `${op.method} ${op.path}`))
  const extra = routes.filter(route => !known.has(`${route.method} ${route.path}`)).map(route => ({
    method: route.method, path: route.path, pattern: patternOf(route.path), summary: route.summary || pathWords(route.path), tag: route.tag, id: '', description: '',
    params: [...route.path.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({ name, in: 'path', required: true, type: 'string', description: '' })),
    body: route.body ?? null, query: route.query ?? null, undocumented: true,
  }))
  return [...ops, ...extra]
}

// Large answers keep their shape: lists lose their tail (and say so) until the text fits.
export function fitted(value, max = RESULT_MAX) {
  let text = JSON.stringify(value)
  if (text === undefined || text.length <= max) return text ?? 'null'
  const lists = []
  const visit = (node) => {
    if (Array.isArray(node)) lists.push(node)
    if (node && typeof node === 'object') for (const child of Object.values(node)) visit(child)
  }
  const copy = structuredClone(value)
  visit(copy)
  lists.sort((a, b) => b.length - a.length)
  for (let round = 0; round < 12 && text.length > max && lists.some(list => list.length > 1); round += 1) {
    for (const list of lists) if (list.length > 1) list.splice(Math.ceil(list.length / 2))
    text = JSON.stringify({ ...copy, _cut: 'Lists were shortened to fit; page with limit/cursor for the rest.' })
  }
  return text.length <= max ? text : `${text.slice(0, max)}…`
}

export function install(rt) {
  const { ctx, state } = rt
  let spec = null

  const operating = sessionId => operatesHere(rt, sessionId)
  // `trimmed`: the agents this list was trimmed from.
  const trimFrom = (agent, names, trimmed, what) => {
    if (trimmed.has(agent) || typeof agent.ctx?.tools?.restrict !== 'function') return
    // DSH accepts future inherited names too. A preset or inclusion can add them later.
    try {
      agent.ctx.tools.restrict({ deny: names })
      trimmed.add(agent)
    } catch (error) {
      rt.warn('ds-bot: the %s stay in the Main Bot session %s: %s', what, agent.session?.id, error)
      return
    }
  }
  const trimmedComputer = new WeakSet()
  const trimComputer = (agent) => {
    if (agent === undefined || !operating(agent.session?.id)) return
    trimFrom(agent, [...COMPUTER_TOOLS, 'start_task'], trimmedComputer, 'computer tools')
  }
  // A chat thread's tools are for its own Session only (thread-tools.js): the Omni Bot's
  // Sessions never list them, whether or not an Omni is named yet.
  const trimmedThread = new WeakSet()
  const trimThreadTools = (agent) => {
    if (agent === undefined || !operatesOmni(rt, rt.selfOf(agent.session?.id))) return
    trimFrom(agent, THREAD_TOOLS, trimmedThread, 'chat thread tools')
  }
  ctx.on('agent/created', async ({ agent }) => {
    try {
      await rt.load()
      trimComputer(agent)
      trimThreadTools(agent)
    } catch (error) {
      rt.warn('ds-bot: trimming the Main Bot tools failed: %s', error)
    }
  })
  // Each tool taken away here leaves that Session's tool series; once none of its first
  // request is left, the next step starts a new series (tool-series.js).
  toolSeries.install(rt)
  // A Session resolved before this plugin knew it was the Main Bot's still refuses them.
  // A refused call also trims the list, in case the tools were not up when the Session began.
  ctx.tools.guard((exec) => {
    if (!COMPUTER_TOOLS.includes(exec.name) || !operating(exec.agent?.id)) return undefined
    trimComputer(exec.agent)
    return COMPUTER_REFUSAL
  })

  async function operations() {
    if (spec && Date.now() - spec.at < SPEC_TTL_MS) return spec.ops
    const response = await rt.omniRequest('GET', '/openapi.json')
    if (response === null) throw invalid('Omni is not connected here: connect one on the Channels page (pair by code).')
    if (!response.ok) throw invalid(`omni answered ${response.status} for its API description`)
    spec = { at: Date.now(), ops: withSourceRoutes(operationsOf(await response.json())).filter(op => !isKeyRoute(op.path)) }
    return spec.ops
  }

  // A Main Bot or an Omni Bot operates omni, and a chat thread as the Omni Bot. In a Session
  // that handles an automation's event, whose text came from other people, it only reads; a
  // thread's automation turns ask first instead (standing-runs.js).
  async function allowed(exec, method, tool) {
    await rt.load()
    const answerRefusal = rt.answerToolRefusal?.(exec)
    if (answerRefusal) return answerRefusal
    const id = exec.agent?.id
    const self = omniActorOf(rt, id)
    if (!operatesOmni(rt, self)) return 'Only an Omni Bot or a Main Bot operates omni. Ask one in its chat.'
    const eventRun = !isThreadSession(rt, id) && (state.subscriptionRuns ?? []).some(run => run.sessionId === id)
    if (eventRun && method !== 'GET') {
      noteOmniStop(rt, id, { why: 'rule', tool, callId: exec.callId, text: EVENT_RUN_REFUSAL }, exec.agent)
      return EVENT_RUN_REFUSAL
    }
    return null
  }

  async function call(method, path, body, bot, target) {
    if (bot !== undefined && method !== 'GET') {
      // The check's reads and the write go to one Omni, even when the link changes in between.
      target ??= await omniTarget()
      const before = state.omniOwnership
      const ownership = await rawOwnership(bot, method, path, body, undefined, target)
      if (ownership || before !== state.omniOwnership) throw invalid(ownership ?? 'Channel ownership changed while this call waited.')
    }
    const response = await rt.omniRequest(method, path, {
      ...(body === undefined ? {} : { body }),
      ...(target ? { url: target.url, key: target.key } : {}),
    })
    if (response === null) throw invalid('Omni is not connected here.')
    const text = await response.text()
    let data = text
    try { data = text ? JSON.parse(text) : null } catch { /* not JSON: keep the text */ }
    return { status: response.status, ok: response.ok, data }
  }

  // Snapshot the active Omni target ({ url, key }) and its hashed identity so connector
  // classification, caching and execution stay bound to the same link without storing keys.
  async function omniTarget() {
    if (typeof rt.omniTarget === 'function') {
      const target = await rt.omniTarget()
      return target?.url && target?.key ? { url: target.url, key: target.key } : null
    }
    const link = rt.omniLink?.()
    return link?.url && link?.key ? { url: link.url, key: link.key } : null
  }
  async function targetIdOf(target) {
    if (!target) return null
    if (typeof rt.omniTargetId === 'function') return await rt.omniTargetId(target)
    return createHash('sha256').update(`${target.url}\n${target.key}`).digest('hex')
  }

  // The connector catalog says whether an action only reads (#1603), so a read that arrives
  // as a POST does not ask the user for permission to change Omni. Only an explicit "read"
  // counts: a "write", an action without the field, an unknown provider or action, and a
  // failed catalog read all keep the "change" card. The catalog is kept ten minutes; another
  // Omni (a new link or key) is another cache.
  const CONNECTOR_ACTION = /^\/connectors\/([^/]+)\/actions\/([^/]+)$/
  const CATALOG_TTL_MS = 10 * 60_000
  let catalog = null
  async function connectorCatalog(target, targetId) {
    if (catalog !== null && catalog.targetId === targetId && Date.now() - catalog.at < CATALOG_TTL_MS) return catalog
    const reply = await call('GET', '/connectors/providers', undefined, undefined, target)
    const list = reply.ok && Array.isArray(reply.data?.data) ? reply.data.data : null
    if (list === null) throw invalid(`omni answered ${reply.status} for its connector catalog`)
    const providers = new Map()
    for (const provider of list) {
      if (typeof provider?.id !== 'string') continue
      const actions = new Map()
      for (const action of Array.isArray(provider.actions) ? provider.actions : []) {
        // A kind this app does not know stays unknown, and an unknown action asks.
        if (typeof action?.key === 'string' && (action.access === 'read' || action.access === 'write')) actions.set(action.key, action.access)
      }
      providers.set(provider.id, actions)
    }
    catalog = { at: Date.now(), targetId, providers, byConnector: new Map() }
    return catalog
  }
  async function connectorProvider(channel, connectorId, target) {
    if (channel.byConnector.has(connectorId)) return channel.byConnector.get(connectorId)
    const reply = await call('GET', `/connectors/${encodeURIComponent(connectorId)}`, undefined, undefined, target)
    const provider = reply.ok && typeof reply.data?.data?.provider === 'string' ? reply.data.data.provider : null
    if (provider === null) return null
    channel.byConnector.set(connectorId, provider)
    return provider
  }
  // 'read', 'write' or undefined when the catalog cannot say: an unknown route, provider or
  // action, or a read that failed. Undefined is what every caller must treat as a write.
  async function connectorActionAccess(method, path, target, targetId) {
    if (method !== 'POST') return undefined
    const match = CONNECTOR_ACTION.exec(path)
    if (match === null) return undefined
    if (!target || !targetId) return undefined
    try {
      const channel = await connectorCatalog(target, targetId)
      const provider = await connectorProvider(channel, decodeURIComponent(match[1]), target)
      if (provider === null) return undefined
      return channel.providers.get(provider)?.get(decodeURIComponent(match[2]))
    } catch {
      return undefined
    }
  }
  // What an omni_call asks the user about: sensitiveCall's answer, except a connector action
  // the catalog declares a read on the active Omni. A stricter answer (send, delete,
  // disconnect) stays as it is.
  async function classifyCall(method, path, body) {
    const act = sensitiveCall(method, path, body)
    if (act !== 'change' || method !== 'POST' || !CONNECTOR_ACTION.test(path)) return { act, target: undefined }
    const target = await omniTarget()
    const targetId = await targetIdOf(target)
    if (!target || !targetId) return { act, target: undefined }
    if (await connectorActionAccess(method, path, target, targetId) !== 'read') return { act, target: undefined }
    // If the active Omni (URL or key) changed between classification and send, keep the card.
    if (await targetIdOf(await omniTarget()) !== targetId) return { act, target: undefined }
    return { act: null, target }
  }
  async function sensitiveCallOf(method, path, body) {
    return (await classifyCall(method, path, body)).act
  }
  // For another host module (thread-tools.js), which asks the same question of a thread's call.
  rt.omniCallSensitivity = (method, path, body) => sensitiveCallOf(
    String(method ?? 'GET').toUpperCase(),
    String(path ?? '').trim().replace(/^\/api\/v2(?=\/)/, ''),
    body,
  )

  // RFC-0001: raw calls cannot bypass channel ownership, including quiet writes
  // and a card approved after a hand-over. The default bot keeps global management;
  // dedicated bots may write only within their owned channels.
  const ChannelReply = z.object({ data: z.object({ instanceId: z.string().min(1) }).passthrough() })
  const MessageReply = z.object({ data: z.object({ chatId: z.string().min(1) }).passthrough() })
  const RuleReply = z.object({ data: z.object({ id: z.string(), instanceId: z.string().min(1).nullable() }).passthrough() })
  const decoded = (text) => {
    try { return decodeURIComponent(text) } catch { throw invalid('Invalid API path encoding.') }
  }
  const canonical = path => new URL(decoded(path).replace(/\/{2,}/g, '/'), 'http://omni.invalid').pathname
  async function rawOwnership(botId, method, path, body, query, target) {
    if (method === 'GET' || !Object.keys(state.omniOwnership?.channels ?? {}).length) return undefined
    const route = canonical(path)
    const channels = new Set()
    const channel = /^\/instances\/([^/]+)/.exec(route)?.[1]
    // The URL parser encodes braces again, so the id is decoded once more.
    if (channel) channels.add(decoded(channel))
    for (const value of [body?.instanceId, body?.channelId && route.startsWith('/instances') ? body.channelId : undefined, query?.instanceId]) if (typeof value === 'string') channels.add(value)
    let chatId = /^\/chats\/([^/]+)/.exec(route)?.[1] ?? body?.chatId ?? query?.chatId
    const messageId = /^\/messages\/([^/]+)/.exec(route)?.[1]
    if (messageId && !['send', 'read', 'media', 'delete-channel', 'edit-channel', 'send-self'].includes(messageId)) {
      const reply = await call('GET', `/messages/${encodeURIComponent(messageId)}`, undefined, undefined, target)
      if (!reply.ok) return 'Could not resolve the channel for this call.'
      const parsed = MessageReply.safeParse(reply.data)
      if (!parsed.success) return 'Could not resolve the channel for this call.'
      chatId = parsed.data.data.chatId
    }
    if (chatId) {
      const reply = await call('GET', `/chats/${encodeURIComponent(chatId)}`, undefined, undefined, target)
      const parsed = ChannelReply.safeParse(reply.data)
      if (!reply.ok || !parsed.success) return 'Could not resolve the channel for this call.'
      channels.add(parsed.data.data.instanceId)
    }
    // An access rule belongs to the channel Omni stores on it, or to all of them (null, a global
    // rule). It is read by the very id the call sends, so a path that spells it otherwise is
    // refused, and a change may not take the rule off its channel (#1967).
    let ruleScoped = method === 'POST' && route === '/access/rules' && nonEmptyText(body?.instanceId)
    const ruleId = /^\/access\/rules\/([^/]+)/.exec(route)?.[1]
    if (ruleId) {
      if (path.split('?')[0] !== route) return 'Could not resolve the channel for this call.'
      const reply = await call('GET', `/access/rules/${encodeURIComponent(ruleId)}`, undefined, undefined, target)
      const parsed = RuleReply.safeParse(reply.data)
      if (!reply.ok || !parsed.success || parsed.data.data.id !== ruleId) return 'Could not resolve the channel for this call.'
      const { instanceId } = parsed.data.data
      if (instanceId !== null) channels.add(instanceId)
      ruleScoped = route === `/access/rules/${ruleId}` && instanceId !== null && (body?.instanceId === undefined || nonEmptyText(body.instanceId))
    }
    // A caller-supplied instance on a global operation does not make it scoped.
    const scoped = ruleScoped || /^\/(instances\/[^/]+|chats\/[^/]+|messages\/(send(?:\/|$)|delete-channel$|edit-channel$|[^/]+\/))/.test(route)
    if (![...channels].every(id => rt.canChannel(botId, id, 'write'))) return 'This channel belongs to another bot; this bot may only read it.'
    if ((!scoped || channels.size === 0) && botId !== rt.eventsBotId()) return 'This call cannot be scoped to an owned channel. Use a channel-scoped operation.'
    return undefined
  }
  rt.omniRawOwnership = rawOwnership

  const parse = (text, what) => {
    if (text === undefined || text === null || text === '') return undefined
    if (typeof text === 'object') return text
    try { return JSON.parse(text) } catch { throw invalid(`${what} must be JSON`) }
  }

  ctx.tools.register(defineTool({
    name: 'omni_endpoints',
    description: 'Omni and Main Bots only. Finds omni API operations (channels/instances, chats, messages, automations, agents, providers, routes, keys, events, settings…) by words. Returns METHOD /path — summary; the best matches also list their parameters and JSON body.',
    parameters: { search: { type: 'string', required: true, description: 'Words for what you want to do, e.g. "connect whatsapp qr" or "send message"' } },
    output,
    async execute(args, exec) {
      const refusal = await allowed(exec, 'GET', 'omni_endpoints')
      if (refusal) return refusal
      try {
        const found = search(await operations(), args.search).slice(0, FOUND_MAX)
        if (found.length === 0) return `Nothing matches "${args.search}". Try other words.`
        return found.map((op, index) => {
          const head = `${op.method} ${op.path} — ${op.summary}${op.tag ? ` [${op.tag}]` : ''}`
          if (index >= DETAILED) return head
          const params = op.params.map(param => `  ${param.in} ${param.name}${param.required ? '' : '?'}: ${param.type}${param.description ? ` — ${param.description.slice(0, 120)}` : ''}`)
          return [head, ...(op.description && op.description !== op.summary ? [`  ${op.description}`] : []), ...params, ...(op.query ? [`  query: ${op.query}`] : []), ...(op.body ? [`  body: ${op.body}`] : [])].join('\n')
        }).join('\n')
      } catch (error) {
        return error.message
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'omni_call',
    description: 'Omni and Main Bots only. Calls one omni API operation within your owned channels, on the user\'s behalf. The default bot only reads channels handed to another bot. The user sees every call as a card in the chat (a QR code to scan, a channel, a table), so do not repeat its data in text. Find the operation with omni_endpoints first.',
    parameters: {
      method: { type: 'string', required: true, enum: METHODS, description: 'HTTP method' },
      path: { type: 'string', required: true, description: 'API path under /api/v2 with ids filled in, e.g. /instances/<id>/connect' },
      query: { type: 'string', description: 'Query parameters as JSON, e.g. {"limit": 20}' },
      body: { type: 'string', description: 'JSON request body' },
    },
    output,
    async execute(args, exec) {
      const answerRefusal = rt.answerToolRefusal?.({ ...exec, name: 'omni_call' })
      if (answerRefusal) return answerRefusal
      const method = String(args.method ?? '').toUpperCase()
      const refusal = await allowed(exec, method, 'omni_call')
      if (refusal) return refusal
      try {
        if (!METHODS.includes(method)) throw invalid(`method must be one of ${METHODS.join(', ')}`)
        const path = String(args.path ?? '').trim().replace(/^\/api\/v2(?=\/)/, '')
        if (!/^\/[A-Za-z0-9/_\-.~%:@]*$/.test(path)) throw invalid('path must be an API path such as /instances/<id>, without the host or a query string')
        if (isKeyRoute(path)) throw invalid(KEY_ROUTE_REFUSAL)
        if (startsBackfill(method, path)) throw invalid(BACKFILL_START_REFUSAL)
        const op = findOperation(await operations(), method, path)
        if (!op) throw invalid(`${method} ${path} is not an omni API operation. Find it with omni_endpoints.`)
        const query = parse(args.query, 'query')
        const body = parse(args.body, 'body')
        const botId = omniActorOf(rt, exec.agent?.id)
        const ownership = await rawOwnership(botId, method, path, body, query)
        if (ownership) return fitted({ status: 403, error: ownership })
        const { act, target } = await classifyCall(method, path, body)
        if (act !== null) {
          // The card shows the whole call, or nothing runs.
          const shown = body === undefined ? undefined : JSON.stringify(body, null, 2)
          if (shown !== undefined && shown.length > CARD_BODY_MAX) return fitted({ status: 0, error: `This call's body is too long to show the user on a card (${shown.length} characters, at most ${CARD_BODY_MAX}). Split it into smaller calls.` })
          const channelId = body?.instanceId ?? /^\/instances\/([^/]+)/.exec(decoded(path))?.[1]
          const channel = channelId ? (await channelOf(channelId)).name : undefined
          const asked = await rt.omniPermit(exec, {
            action: act, force: 'confirm',
            resource: { type: 'call', id: `${method} ${path}`, name: op.summary || `${method} ${path}`, ...(channelId ? { channelId } : {}) },
            call: { tool: 'omni_call', args: { method, path, query, body, bot: botId } },
            preview: {
              method, path, ...(channel ? { channel } : {}),
              ...(typeof body?.to === 'string' ? { to: body.to } : {}), ...(typeof body?.text === 'string' ? { text: body.text } : {}),
              ...(query && typeof query === 'object' && Object.keys(query).length > 0 ? { query: JSON.stringify(query) } : {}),
              ...(body !== undefined ? { body: shown } : {}),
            },
          })
          if (asked) return asked
        }
        return await runCall({ method, path, query, body, bot: botId }, op, target)
      } catch (error) {
        return fitted({ status: 0, error: error.message })
      }
    },
  }))
  async function runCall({ method, path, query, body, bot }, op, target) {
    const ownership = await rawOwnership(bot, method, path, body, query, target)
    if (ownership) return fitted({ status: 403, error: ownership })
    // A confirmed card runs here too: it never reaches a chat-key route either.
    if (isKeyRoute(path)) return fitted({ status: 0, error: KEY_ROUTE_REFUSAL })
    if (startsBackfill(method, path)) return fitted({ status: 0, error: BACKFILL_START_REFUSAL })
    const qs = query && typeof query === 'object' ? new URLSearchParams(Object.entries(query).filter(([, value]) => value !== undefined && value !== null).map(([key, value]) => [key, typeof value === 'object' ? JSON.stringify(value) : String(value)])).toString() : ''
    const result = await call(method, `${path}${qs ? `?${qs}` : ''}`, body, bot, target)
    return fitted({ status: result.status, operation: op?.summary ?? `${method} ${path}`, data: result.data })
  }
  rt.omniExecutor('omni_call', args => runCall(args, findOperation(spec?.ops ?? [], args.method, args.path)))

  // The everyday reads and the one change people ask for most, as tools of their own: one
  // call each, and the chat draws each as its card.
  const ok = response => response.status >= 200 && response.status < 300
  const phone = owner => (typeof owner === 'string' ? owner.replace(/[:@].*$/, '').replace(/^(\d{6,})$/, '+$1') : undefined)
  async function channels() {
    const list = await call('GET', '/instances?limit=100')
    if (!ok(list)) throw invalid(`omni answered ${list.status} listing channels`)
    const items = list.data?.items ?? []
    const statuses = await Promise.all(items.map(item => call('GET', `/instances/${encodeURIComponent(item.id)}/status`).then(reply => (ok(reply) ? reply.data?.data : null), () => null)))
    return items.map((item, index) => {
      const live = statuses[index]
      const state = item.isActive === false ? 'paused' : live?.isConnected || live?.state === 'connected' ? 'connected' : live?.state ?? 'unknown'
      return { id: item.id, name: item.name, channel: item.channel, state, profile: live?.profileName ?? item.profileName ?? undefined, phone: phone(live?.ownerIdentifier ?? item.ownerIdentifier), active: item.isActive !== false }
    })
  }
  // A channel by id, or by its name as the user says it.
  async function channelId(ref) {
    const value = String(ref ?? '').trim()
    if (/^[0-9a-f-]{36}$/i.test(value)) return value
    const found = (await channels()).filter(item => item.name.toLowerCase() === value.toLowerCase())
    if (found.length !== 1) throw invalid(`No channel named "${value}". omni_channels lists them.`)
    return found[0].id
  }
  const tool = (definition, execute, method = 'GET') => ctx.tools.register(defineTool({
    ...definition,
    output,
    async execute(args, exec) {
      const refusal = await allowed(exec, method, definition.name)
      if (refusal) return refusal
      try {
        return await execute(args, exec)
      } catch (error) {
        return fitted({ status: 0, error: error.message })
      }
    },
  }))

  tool({
    name: 'omni_channels',
    description: 'Omni and Main Bots only. Every omni channel with its live connection state (connected, connecting, paused…), profile and number, in one call. The user sees them as live cards.',
    parameters: {},
  }, async () => fitted({ status: 200, operation: 'Channels', data: { items: await channels() } }))

  // The reads behind omni_chats and omni_messages, shared with canvases (Query("omni_chats", …)).
  async function chats(args = {}) {
    const query = new URLSearchParams({ sort: 'activity', limit: String(Math.min(100, Math.max(1, Number(args.limit) || 20))) })
    if (args.channel) query.set('instanceId', await channelId(args.channel))
    if (args.search) query.set('search', String(args.search))
    if (args.unread_only === true || args.unread_only === 'true') query.set('unreadOnly', 'true')
    const result = await call('GET', `/chats?${query}`)
    if (!ok(result)) throw invalid(`omni answered ${result.status} listing chats`)
    const items = (result.data?.items ?? []).map(chat => ({
      id: chat.id, name: chat.name, type: chat.isGroup ? 'group' : chat.chatType, channelId: chat.instanceId, unread: chat.unreadCount ?? 0, avatarUrl: chat.avatarUrl ?? undefined,
      lastMessageAt: chat.lastMessageAt, preview: chat.lastMessagePreview ? String(chat.lastMessagePreview).slice(0, 120) : undefined,
    }))
    return { items, more: result.data?.meta?.hasMore === true }
  }
  async function messages(args = {}) {
    const id = String(args.chat ?? '').trim()
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw invalid('chat must be a chat id from omni_chats')
    const limit = Math.min(50, Math.max(1, Number(args.limit) || 20))
    const [chat, list] = await Promise.all([call('GET', `/chats/${id}`), call('GET', `/chats/${id}/messages?limit=${limit}`)])
    if (!ok(chat)) throw invalid(`omni answered ${chat.status} for that chat`)
    const items = (list.data?.items ?? []).map(message => ({
      id: message.id, from: message.isFromMe ? 'you' : message.senderDisplayName ?? 'them', at: message.platformTimestamp ?? message.createdAt,
      text: String(message.textContent || message.transcription || (message.hasMedia ? `[${message.messageType ?? 'media'}]` : '')).slice(0, 500),
      ...(message.hasMedia ? { media: message.messageType ?? 'media' } : {}),
    })).sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0))
    return { chat: { id, name: chat.data?.data?.name, channel: chat.data?.data?.channel }, items }
  }
  // One documented GET, with its query given apart or in the path.
  async function get(args = {}) {
    const [bare, inline = ''] = String(args.path ?? '').trim().split('?')
    if (!/^\/[A-Za-z0-9/_\-.~%:@]*$/.test(bare)) throw invalid('Not an API path')
    if (!findOperation(await operations(), 'GET', bare)) throw invalid(`GET ${bare} is not an omni API operation`)
    const query = new URLSearchParams(inline)
    for (const [key, value] of Object.entries(args.query && typeof args.query === 'object' ? args.query : {})) if (value !== undefined && value !== null) query.set(key, typeof value === 'object' ? JSON.stringify(value) : String(value))
    const qs = query.toString()
    return call('GET', `${bare}${qs ? `?${qs}` : ''}`)
  }

  // What any Bot reaches on Omni, checked against its permissions (grants.js): the chats it
  // can name, then per chat what it reads, sends, reacts, opens and deletes.
  const uuid = (value, what) => {
    const id = String(value ?? '').trim()
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw invalid(`${what} must be an id from omni_${what === 'chat' ? 'chats' : 'messages'}`)
    return id
  }
  // A channel's owner number and name, for ten minutes; a failed read is not kept.
  const channelCache = new Map()
  async function channelOf(instanceId) {
    const kept = channelCache.get(instanceId)
    if (kept && Date.now() - kept.at < SPEC_TTL_MS) return kept
    const reply = await call('GET', `/instances/${encodeURIComponent(instanceId)}`)
    if (!ok(reply)) return { owner: '', name: undefined }
    const found = { owner: String(reply.data?.data?.ownerIdentifier ?? ''), name: reply.data?.data?.name ?? undefined, at: Date.now() }
    channelCache.set(instanceId, found)
    return found
  }
  const digits = value => String(value ?? '').replace(/[:@].*$/, '').replace(/\D/g, '')
  // Rooms many people read: what is posted there reaches no one's private inbox. A direct
  // chat, a broadcast list (it lands in each person's chat) and anything unknown are a person.
  const ROOMS = new Set(['group', 'channel', 'thread', 'forum', 'voice', 'community', 'announcement', 'stage'])
  // A chat as a permission's resource: the user's own chat, a person ('chat'), or a group.
  async function chatResource(chatId) {
    const reply = await call('GET', `/chats/${chatId}`)
    if (!ok(reply)) throw invalid(`omni answered ${reply.status} for that chat`)
    const chat = reply.data?.data ?? {}
    const channel = await channelOf(chat.instanceId)
    const owner = digits(channel.owner)
    const self = chat.chatType === 'dm' && owner !== '' && digits(chat.externalId) === owner
    const type = self ? 'self' : ROOMS.has(chat.chatType) ? 'group' : 'chat'
    return {
      chat,
      resource: { type, id: chat.id, name: chat.name || chat.externalId || 'a chat', channelId: chat.instanceId, ...(channel.name ? { channelName: channel.name } : {}) },
    }
  }
  async function messageIn(chat, messageId) {
    const reply = await call('GET', `/messages/${messageId}`)
    const message = reply.data?.data
    if (!ok(reply) || message?.chatId !== chat.id) throw invalid('That message is not in this chat')
    return message
  }
  const snippet = message => String(message.textContent || message.transcription || (message.hasMedia ? `[${message.messageType ?? 'media'}]` : '')).slice(0, 300)

  // Each action: what it needs to know before asking, and what it does once allowed. The
  // card shows `preview`; allowing it runs `run` with the same arguments.
  const ACTS = {
    omni_messages: {
      action: 'read',
      prepare: async args => ({ chat: uuid(args.chat, 'chat'), ...(args.limit !== undefined ? { limit: args.limit } : {}) }),
      run: async args => fitted({ status: 200, operation: 'Messages', data: await messages(args) }),
    },
    omni_send: {
      action: 'send',
      prepare: async (args) => {
        const text = String(args.text ?? '')
        if (text.trim() === '') throw invalid('text is empty')
        if (text.length > 4000) throw invalid('text is longer than 4000 characters')
        return { chat: uuid(args.chat, 'chat'), text }
      },
      preview: args => ({ text: args.text }),
      run: async (args) => {
        const { chat } = await chatResource(args.chat)
        const result = await call('POST', '/messages/send', { instanceId: chat.instanceId, to: chat.externalId, text: args.text }, args.bot)
        return fitted({ status: result.status, operation: 'Send message', data: result.data })
      },
    },
    omni_react: {
      action: 'react',
      prepare: async (args) => {
        const emoji = String(args.emoji ?? '').trim()
        if (emoji === '' || emoji.length > 16) throw invalid('emoji must be one emoji')
        return { chat: uuid(args.chat, 'chat'), message: uuid(args.message, 'message'), emoji }
      },
      preview: (args, message) => ({ emoji: args.emoji, text: snippet(message) }),
      run: async (args) => {
        const { chat } = await chatResource(args.chat)
        await messageIn(chat, args.message)
        const result = await call('POST', '/messages/send/reaction', { instanceId: chat.instanceId, to: chat.externalId, messageId: args.message, emoji: args.emoji }, args.bot)
        return fitted({ status: result.status, operation: 'React', data: result.data })
      },
    },
    omni_media: {
      action: 'media',
      prepare: async args => ({ chat: uuid(args.chat, 'chat'), message: uuid(args.message, 'message') }),
      preview: (_args, message) => ({ text: snippet(message) }),
      run: async (args) => {
        const { chat } = await chatResource(args.chat)
        const message = await messageIn(chat, args.message)
        if (!message.hasMedia) throw invalid('That message has no media')
        // The same download as the chat view's (omni.js), refusing a path outside /media.
        const media = await rt.omniMediaFile(message.id)
        if (!media.ok) throw invalid(media.reason)
        const { response, path: where } = media
        // Each Bot's files apart, under its own id.
        const dir = join(rt.home, 'media', String(args.bot ?? 'bot').replace(/[^\w-]/g, '_'))
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        const file = join(dir, `${message.id}-${basename(where)}`)
        writeFileSync(file, Buffer.from(await response.arrayBuffer()), { mode: 0o600 })
        return fitted({ status: 200, operation: 'Media', data: { path: file, type: message.messageType, mimeType: media.stored.mediaMimeType ?? null, text: message.transcription || undefined } })
      },
    },
    omni_delete: {
      action: 'delete',
      prepare: async args => ({ chat: uuid(args.chat, 'chat'), message: uuid(args.message, 'message') }),
      preview: (_args, message) => ({ text: snippet(message) }),
      run: async (args) => {
        const { chat } = await chatResource(args.chat)
        const message = await messageIn(chat, args.message)
        const result = await call('POST', '/messages/delete-channel', { instanceId: chat.instanceId, channelId: chat.externalId, messageId: message.externalId, fromMe: message.isFromMe === true }, args.bot)
        return fitted({ status: result.status, operation: 'Delete message', data: result.data })
      },
    },
  }
  const act = (definition) => {
    const spec = ACTS[definition.name]
    const runOwned = async args => {
      const { resource } = await chatResource(args.chat)
      const ownership = rt.omniOwnershipRefusal?.(args.bot, resource, spec.action)
      if (ownership) return fitted({ status: 403, error: ownership })
      return spec.run(args)
    }
    rt.omniExecutor(definition.name, runOwned)
    ctx.tools.register(defineTool({
      ...definition,
      output,
      async execute(raw, exec) {
        try {
          await rt.load()
          const answerRefusal = rt.answerToolRefusal?.({ ...exec, name: definition.name })
          if (answerRefusal) return answerRefusal
          const args = { ...await spec.prepare(raw ?? {}), bot: omniActorOf(rt, exec.agent?.id) }
          const { chat, resource } = await chatResource(args.chat)
          const message = args.message ? await messageIn(chat, args.message) : undefined
          const asked = await rt.omniPermit(exec, { action: spec.action, resource, call: { tool: definition.name, args }, preview: spec.preview?.(args, message) ?? {} })
          if (asked) return asked
          return await runOwned(args)
        } catch (error) {
          return fitted({ status: 0, error: error.message })
        }
      },
    }))
  }

  ctx.tools.register(defineTool({
    name: 'omni_chats',
    description: 'Chats and groups on omni, most recent first: on one channel or all, by name, or only unread ones. Gives the chat ids the other omni tools take. An Omni Bot or a Main Bot also sees each chat\'s last message.',
    parameters: {
      channel: { type: 'string', description: 'Channel id or exact name; all channels when left out' },
      search: { type: 'string', description: 'Part of a chat or group name' },
      unread_only: { type: 'boolean', description: 'Only chats with unread messages' },
      limit: { type: 'number', description: 'How many, 1-100 (default 20)' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const answerRefusal = rt.answerToolRefusal?.({ ...exec, name: 'omni_chats' })
      if (answerRefusal) return answerRefusal
      const self = omniActorOf(rt, exec.agent?.id)
      if (rt.botOf(self) === undefined) return 'Only Bots on the team use Omni.'
      try {
        const data = await chats(args)
        // What was said in a chat is for the Bots allowed to read it.
        if (!operatesOmni(rt, self)) for (const item of data.items) delete item.preview
        return fitted({ status: 200, operation: 'Chats', data })
      } catch (error) {
        return fitted({ status: 0, error: error.message })
      }
    },
  }))
  const asking = 'Without permission for that chat, the user is asked on a card first and your turn ends; the answer comes back as a note.'
  act({
    name: 'omni_messages',
    description: `The latest messages of one chat (id from omni_chats), oldest first, each with its id. The user sees the chat as a live card. ${asking}`,
    parameters: {
      chat: { type: 'string', required: true, description: 'Chat id from omni_chats' },
      limit: { type: 'number', description: 'How many messages, 1-50 (default 20)' },
    },
  })
  act({
    name: 'omni_send',
    description: `Sends a text message to one chat or group, as the user. Sending to a person (not a group) always asks the user to confirm the exact text first. ${asking}`,
    parameters: {
      chat: { type: 'string', required: true, description: 'Chat id from omni_chats' },
      text: { type: 'string', required: true, description: 'The message, exactly as it should arrive' },
    },
  })
  act({
    name: 'omni_react',
    description: `Reacts to one message with an emoji. ${asking}`,
    parameters: {
      chat: { type: 'string', required: true, description: 'Chat id from omni_chats' },
      message: { type: 'string', required: true, description: 'Message id from omni_messages' },
      emoji: { type: 'string', required: true, description: 'One emoji' },
    },
  })
  act({
    name: 'omni_media',
    description: `Saves one message's media (photo, audio, video, document) to a file and returns its path, to read or look at. ${asking}`,
    parameters: {
      chat: { type: 'string', required: true, description: 'Chat id from omni_chats' },
      message: { type: 'string', required: true, description: 'Message id from omni_messages, one with media' },
    },
  })
  act({
    name: 'omni_delete',
    description: 'Deletes one message for everyone. The user always confirms first, on a card showing the message.',
    parameters: {
      chat: { type: 'string', required: true, description: 'Chat id from omni_chats' },
      message: { type: 'string', required: true, description: 'Message id from omni_messages' },
    },
  })

  tool({
    name: 'omni_connect',
    description: 'Omni and Main Bots only. Starts connecting a channel (WhatsApp shows a QR code to scan). The user sees the live QR code, which turns into Connected once scanned; do not read it back.',
    parameters: { channel: { type: 'string', required: true, description: 'Channel id or exact name' } },
  }, async (args, exec) => {
    const id = await channelId(args.channel)
    const result = await call('POST', `/instances/${id}/connect`, {}, omniActorOf(rt, exec.agent?.id))
    return fitted({ status: result.status, operation: 'Connect channel', channelId: id, data: result.data })
  }, 'POST')

  // A canvas reads through the same tools Omni has, under the same names and arguments.
  const READS = {
    omni_channels: async () => ({ items: await channels() }),
    omni_chats: chats,
    omni_messages: messages,
    omni_get: async (args) => {
      const result = await get(args)
      if (!ok(result)) throw invalid(result.data?.error?.message ?? `omni answered ${result.status}`)
      return result.data
    },
  }
  rt.omniRead = async (name, args) => {
    const read = Object.hasOwn(READS, name) ? READS[name] : undefined
    if (read === undefined) throw invalid(`A canvas cannot read with ${name}`)
    return read(args && typeof args === 'object' ? args : {})
  }
  // The browser's live reads: one documented GET operation per request.
  rt.omniGet = path => get({ path })
  ctx.effect(() => rt.hooks.endpoint('omni-get', body => rt.omniGet(body?.path), { read: true }), 'ds-bot: omni-get')
  ctx.effect(() => rt.hooks.endpoint('omni-read', body => rt.omniRead(String(body?.tool ?? ''), body?.args), { read: true }), 'ds-bot: omni-read')
}
