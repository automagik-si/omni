import http from 'node:http'
import https from 'node:https'
import { z } from 'zod'
import { isLoopback } from './omni-discover.js'

export const SLACK_CALLBACK_PATH = '/api/v2/slack/oauth/callback'
const MAX_TARGET = 8 * 1024
const MAX_HTML = 16 * 1024
const HEADERS = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
}

const opaque = max => z.string().min(1).max(max).regex(/^[^\p{Cc}]+$/u)
const CallbackFields = {
  state: opaque(512), code: opaque(512).optional(), error: opaque(128).optional(),
  error_description: opaque(512).optional(),
}
const CallbackQuery = z.strictObject(CallbackFields).refine(q => !(q.code && q.error) && (!q.error_description || Boolean(q.error)))

function parseQuery(raw) {
  const entries = new Map()
  try {
    for (const segment of raw.split('&')) {
      const at = segment.indexOf('=')
      if (at === -1) return null
      const key = decodeURIComponent(segment.slice(0, at).replace(/\+/g, ' '))
      const value = decodeURIComponent(segment.slice(at + 1).replace(/\+/g, ' '))
      if (!Object.hasOwn(CallbackFields, key) || entries.has(key)) return null
      entries.set(key, value)
    }
  } catch {
    return null
  }
  return CallbackQuery.safeParse(Object.fromEntries(entries)).data ?? null
}

function answer(res, status, title, message, headers = {}) {
  if (res.destroyed || res.writableEnded) return
  res.writeHead(status, { ...HEADERS, 'Content-Type': 'text/html; charset=utf-8', ...headers })
  res.end(title ? `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title><main><h1>${title}</h1><p>${message}</p></main></html>` : '')
}

const unavailable = res => answer(res, 502, 'Slack sign-in could not be forwarded', 'Return to Channels to check how the sign-in went.')

function safeLocation(location, nonce, publicOrigin) {
  if (typeof location !== 'string' || location.length > MAX_TARGET || !/^[A-Za-z0-9_-]{8,128}$/.test(nonce)) return null
  if (/[\s\\#\p{Cc}]/u.test(location)) return null
  const expectedQuery = `?slack=${nonce}`
  const at = location.indexOf('?')
  if (at === -1 || location.slice(at) !== expectedQuery) return null
  let path = location.slice(0, at)
  if (!path.startsWith('/')) {
    const authority = /^https:\/\/[^/]+/.exec(path)?.[0]
    if (!authority || !publicOrigin || URL.parse(authority)?.origin !== publicOrigin || /[@%]/.test(authority)) return null
    path = path.slice(authority.length) || '/'
  }
  if (path.includes('//')) return null
  try {
    const parts = path.split('/').map(part => decodeURIComponent(part))
    if (parts.some(part => part === '.' || part === '..' || /[/\\?#%\s\p{Cc}]/u.test(part))) return null
    if (parts.join('/').endsWith(SLACK_CALLBACK_PATH)) return null
  } catch {
    return null
  }
  return path + expectedQuery
}

function loopbackLookup(_hostname, options, callback) {
  if (options?.all) callback(null, [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }])
  else callback(null, '127.0.0.1', 4)
}

async function relayResponse(upstream, res, nonce, publicOrigin) {
  const { statusCode, headers } = upstream
  if (statusCode === 429) {
    upstream.destroy()
    return answer(res, 429, 'Too many Slack sign-in requests', 'Wait a moment, then check Channels or start again.')
  }
  if (statusCode === 302) {
    const locations = upstream.headersDistinct?.location
    const location = (!locations || locations.length === 1) && safeLocation(headers.location, nonce, publicOrigin)
    upstream.destroy()
    return location ? answer(res, 302, null, null, { Location: location }) : unavailable(res)
  }
  if ((statusCode !== 200 && statusCode !== 400) ||
    headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'text/html' ||
    (headers['content-encoding'] !== undefined && headers['content-encoding'] !== 'identity') ||
    Number(headers['content-length']) > MAX_HTML) {
    upstream.destroy()
    return unavailable(res)
  }

  const chunks = []
  let size = 0
  for await (const chunk of upstream) {
    size += chunk.length
    if (size > MAX_HTML) {
      upstream.destroy()
      return unavailable(res)
    }
    chunks.push(chunk)
  }
  if (statusCode === 400) return answer(res, 400, 'Slack sign-in failed', 'This link is incomplete, expired, or already used. Start again from Channels.')
  const title = /<title>([^<]*)<\/title>/i.exec(Buffer.concat(chunks).toString())?.[1]?.trim()
  if (title === 'Slack connected') return answer(res, 200, 'Slack connected', 'You can close this tab and return to Channels.')
  if (title === 'Slack sign-in did not complete') return answer(res, 200, 'Slack sign-in did not complete', 'Return to Channels for details.')
  return answer(res, 200, 'Slack sign-in finished', 'You can close this tab and return to Channels.')
}

export async function forwardSlackCallback(rt, req, res, { request, deadline = () => AbortSignal.timeout(45_000) } = {}) {
  const raw = req.url ?? ''
  if (Buffer.byteLength(raw) > MAX_TARGET) return answer(res, 414, 'Slack sign-in link is too long', 'Start again from Channels.')
  const at = raw.indexOf('?')
  if ((at < 0 ? raw : raw.slice(0, at)) !== SLACK_CALLBACK_PATH) return answer(res, 404, 'Page unavailable', 'Return to Channels.')
  if (req.method !== 'GET') return answer(res, 405, 'Method unavailable', 'Open your Slack sign-in link from a browser.', { Allow: 'GET' })
  const length = req.headers['content-length']
  const query = at < 0 ? null : parseQuery(raw.slice(at + 1))
  if ((length !== undefined && length !== '0') || req.headers['transfer-encoding'] !== undefined || !query) {
    return answer(res, 400, 'Slack sign-in link is invalid', 'Start again from Channels.')
  }
  try {
    const base = rt.omniBaseUrl()
    const target = base && URL.parse(base)
    // Pin the raw authority as well as the parsed one. WHATWG normalizes IP aliases.
    if (!target || !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\/?$/i.test(base) || !isLoopback(target)) {
      return answer(res, 404, 'Slack sign-in is unavailable here', 'Return to Channels.')
    }
    const targetId = await rt.omniTargetId()
    const nonce = query.state.split('.', 1)[0]
    const startedOn = rt.slackFlowTarget?.(nonce)
    if (!targetId || base !== rt.omniBaseUrl() || (startedOn && startedOn !== targetId)) {
      return answer(res, 404, 'Slack sign-in is unavailable here', 'Return to Channels.')
    }
    if (res.destroyed || res.writableEnded) return
    const params = new URLSearchParams({ state: query.state })
    if (query.code) params.set('code', query.code)
    if (query.error) params.set('error', query.error)
    const url = new URL(`${SLACK_CALLBACK_PATH}?${params}`, target)
    const publicOrigin = rt.slackPublicOrigin?.(targetId)
    const send = request ?? (url.protocol === 'https:' ? https.request : http.request)
    const upstreamReq = send(url, {
      method: 'GET', agent: false, headers: { Accept: 'text/html', 'Accept-Encoding': 'identity' },
      ...(url.hostname === 'localhost' ? { lookup: loopbackLookup } : {}),
    }, upstream => { void relayResponse(upstream, res, nonce, publicOrigin).catch(() => unavailable(res)) })
    const timeout = deadline()
    const expire = () => {
      answer(res, 504, 'Slack sign-in is taking longer than expected', 'Return to Channels to check how the sign-in went.')
      upstreamReq.destroy()
    }
    const stopDeadline = () => timeout.removeEventListener('abort', expire)
    timeout.addEventListener('abort', expire, { once: true })
    res.on('close', () => {
      stopDeadline()
      if (!res.writableEnded) upstreamReq.destroy()
    })
    res.on('finish', stopDeadline)
    upstreamReq.on('error', () => unavailable(res))
    upstreamReq.end()
  } catch {
    unavailable(res)
  }
}

export function install(rt) {
  rt.slackCallbackAvailable = false
  rt.ctx.inject?.(['webServer'], web => {
    if (!web.webServer) return
    web.effect(() => {
      const release = web.webServer.register({
        kind: 'exact', path: SLACK_CALLBACK_PATH,
        handler: (req, res) => forwardSlackCallback(rt, req, res),
      }, 'omni-channels: Slack OAuth callback')
      rt.slackCallbackAvailable = true
      return () => {
        rt.slackCallbackAvailable = false
        release()
      }
    }, 'omni-channels: Slack OAuth callback')
  })
}
