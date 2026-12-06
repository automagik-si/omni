import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { forwardSlackCallback, install, SLACK_CALLBACK_PATH } from '../src/host/slack-oauth-callback.js'

const STATE = 'fixture_nonce.fixture-signature'
const GOOD = SLACK_CALLBACK_PATH + '?state=' + STATE
const HTML = { 'content-type': 'text/html; charset=utf-8' }

function fixture(options = {}) {
  const res = Object.assign(new EventEmitter(), {
    writeHead(status, headers) { this.status = status; this.headers = headers },
    end(body) { this.body = body; this.writableEnded = true; this.emit('finish') },
  })
  const rt = {
    omniBaseUrl: () => options.base === undefined ? 'http://localhost:8882' : options.base,
    omniTargetId: async () => options.targetId === undefined ? 'fixture-link' : options.targetId,
    slackFlowTarget: nonce => nonce === 'fixture_nonce' ? options.startedOn : undefined,
    slackPublicOrigin: () => options.publicOrigin,
  }
  const req = Object.assign(new EventEmitter(), { method: 'GET', headers: {}, url: GOOD }, options.req)
  const calls = []
  let upstream
  const client = Object.assign(new EventEmitter(), {
    destroy() { this.destroyed = true; upstream?.destroy() },
    end() { this.ended = true },
  })
  const request = (url, opts, receive) => {
    calls.push({ url, opts })
    if (!options.hang) queueMicrotask(() => {
      upstream = Object.assign(Readable.from((options.chunks ?? ['<title>Slack connected</title>']).map(value => Buffer.from(value))), {
        statusCode: options.status ?? 200, headers: options.headers ?? HTML, headersDistinct: options.headersDistinct,
      })
      receive(upstream)
    })
    return client
  }
  const clock = new AbortController()
  const forward = () => forwardSlackCallback(rt, req, res, { request, deadline: () => clock.signal })
  return {
    req, res, rt, client, calls, forward, expire: () => clock.abort(),
    async run() { const settled = once(res, 'finish'); await forward(); await settled; return res },
  }
}

test('the relay registers one exact handler for the web service lifetime', async () => {
  let addService
  const rt = { ctx: { inject: (names, callback) => { assert.deepEqual(names, ['webServer']); addService = callback } } }
  install({ ctx: {} })
  install(rt)
  assert.equal(rt.slackCallbackAvailable, false)
  addService({})
  let registered, released = 0, dispose
  addService({
    effect: run => { dispose = run() },
    webServer: { register: (route) => { registered = route; return () => released++ } },
  })
  assert.equal(rt.slackCallbackAvailable, true)
  assert.equal(registered.kind, 'exact')
  assert.equal(registered.path, SLACK_CALLBACK_PATH)
  assert.equal(registered.resource, undefined)
  const { req, res } = fixture({ req: { method: 'HEAD' } })
  await registered.handler(req, res)
  assert.equal(res.status, 405)
  assert.equal(res.headers.Allow, 'GET')
  dispose()
  assert.equal(released, 1)
  assert.equal(rt.slackCallbackAvailable, false)
})

test('the relay rejects aliases, non-GET methods, bodies, and invalid query strings before opening a connection', async () => {
  for (const [request, status] of [
    [{ method: 'POST' }, 405], [{ method: 'OPTIONS' }, 405],
    [{ url: 'http://localhost' + GOOD }, 404], [{ url: GOOD.replace('/oauth/', '/oauth/../oauth/') }, 404],
    [{ url: GOOD.replace('callback', '%63allback') }, 404],
    [{ headers: { 'content-length': '1' } }, 400], [{ headers: { 'transfer-encoding': 'chunked' } }, 400],
    [{ url: GOOD + '&code=' + 'a'.repeat(8192) }, 414], [{ url: SLACK_CALLBACK_PATH }, 400],
    ...['&state=again', '&%73tate=again', '&code=%ZZ', '&code=%C3%28', '&code=%00', '&code=', '&foo=1',
      '&__proto__=a', '&code=1&error=denied', '&code', '&error_description=alone', '&code=' + 'a'.repeat(513)].map(query => [{ url: GOOD + query }, 400]),
  ]) {
    const h = fixture({ req: request })
    assert.equal((await h.run()).status, status, JSON.stringify(request).slice(0, 150))
    assert.equal(h.calls.length, 0)
  }
})

test('only the linked root loopback target receives the decoded query with fresh headers', async () => {
  for (const base of ['http://127.0.0.1:8182', 'http://[::1]:8183', 'https://localhost:8443']) {
    const headers = { cookie: 'fixture-cookie', authorization: 'Bearer fixture', 'x-api-key': 'fixture-key', host: 'public.example',
      'x-forwarded-for': '198.51.100.1', origin: 'https://public.example', 'content-length': '0' }
    const req = { headers, url: GOOD + '&error=access_denied&error_description=hidden+details' }
    const h = fixture({ base, req })
    assert.equal((await h.run()).status, 200)
    const [{ url, opts }] = h.calls
    assert.equal(url.origin, base)
    assert.equal(url.pathname, SLACK_CALLBACK_PATH)
    assert.deepEqual(Object.fromEntries(url.searchParams), { state: STATE, error: 'access_denied' })
    assert.equal(opts.method, 'GET')
    assert.equal(opts.agent, false)
    assert.deepEqual(opts.headers, { Accept: 'text/html', 'Accept-Encoding': 'identity' })
    if (url.hostname === 'localhost') {
      opts.lookup('localhost', { all: true }, (error, addresses) => {
        assert.equal(error, null)
        assert.deepEqual(addresses, [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }])
      })
      opts.lookup('localhost', {}, (error, address, family) => assert.deepEqual([error, address, family], [null, '127.0.0.1', 4]))
    }
  }
  const approved = fixture({ req: { url: GOOD + '&code=a%2Bb+c%26d' } })
  await approved.run()
  assert.equal(approved.calls[0].url.searchParams.get('code'), 'a+b c&d')

  for (const options of [
    ...[null, 'http://localhost.example', 'http://127.1', 'http://192.0.2.1:8882', 'http://localhost:8882/mount',
      'http://user@localhost:8882', 'http://localhost?query=1', 'ftp://localhost'].map(base => ({ base })),
    { targetId: null }, { targetId: 'new-link', startedOn: 'old-link' },
  ]) {
    const h = fixture(options)
    assert.equal((await h.run()).status, 404)
    assert.equal(h.calls.length, 0)
  }
})

test('only safe same-origin OAuth redirects carry the original nonce and all other headers are dropped', async () => {
  const back = '/channels?slack=fixture_nonce'
  for (const [location, publicOrigin, expected] of [
    [back, undefined, back], ['https://public.example' + back, 'https://public.example', back],
    ['https://public.example' + back, null, null], ['https://foreign.example' + back, 'https://public.example', null],
    ['//foreign.example' + back, null, null], ['/channels?slack=different_nonce', null, null],
    [back + '&other=1', null, null], [back + '#x', null, null], ['/channels%2F..' + back, null, null],
    [SLACK_CALLBACK_PATH + '?slack=fixture_nonce', null, null],
  ]) {
    const h = fixture({ status: 302, headers: { location, 'set-cookie': ['fixture-cookie'] }, publicOrigin })
    const res = await h.run()
    assert.equal(res.status, expected ? 302 : 502, location)
    assert.equal(res.headers.Location, expected ?? undefined)
    assert.equal(res.headers['set-cookie'], undefined)
    assert.equal(h.calls.length, 1)
  }
  const duplicate = fixture({ status: 302, headers: { location: back }, headersDistinct: { location: [back, back] } })
  assert.equal((await duplicate.run()).status, 502)
})

test('HTML is rendered from fixed copy and JSON 429 is preserved', async () => {
  for (const [status, headers, html, expected, copy] of [
    [200, HTML, '<title>Slack connected</title><script>private</script>', 200, 'Slack connected'],
    [200, HTML, '<title>Slack sign-in did not complete</title>', 200, 'Slack sign-in did not complete'],
    [200, HTML, '<title>Updated copy</title><img src=x onerror=private>', 200, 'Slack sign-in finished'],
    [400, HTML, '<title>New failure</title>', 400, 'Slack sign-in failed'],
    [429, { 'content-type': 'application/json' }, '{"private":true}', 429, 'Too many Slack sign-in requests'],
    [200, { 'content-type': 'application/json' }, '{}', 502, 'could not be forwarded'],
    [200, { ...HTML, 'content-encoding': 'gzip' }, 'private', 502, 'could not be forwarded'],
    [200, { ...HTML, 'content-length': '16385' }, 'private', 502, 'could not be forwarded'],
    [200, HTML, 'x'.repeat(16385), 502, 'could not be forwarded'],
  ]) {
    const res = await fixture({ status, headers: { ...headers, 'set-cookie': ['private'] }, chunks: [html] }).run()
    assert.equal(res.status, expected)
    assert.ok(res.body.includes(copy))
    assert.doesNotMatch(res.body, /private|<script|<style|<img/)
    assert.equal(res.headers['set-cookie'], undefined)
    assert.equal(res.headers['Cache-Control'], 'no-store')
    assert.equal(res.headers['Referrer-Policy'], 'no-referrer')
    assert.equal(res.headers['X-Content-Type-Options'], 'nosniff')
    assert.match(res.headers['Content-Security-Policy'], /sandbox; default-src 'none'/)
  }
})

test('only downstream disconnect or the relay deadline aborts an outstanding exchange', async () => {
  const closed = fixture({ hang: true })
  await closed.forward()
  closed.req.emit('close')
  assert.equal(closed.client.destroyed, undefined)
  closed.res.destroyed = true
  closed.res.emit('close')
  assert.equal(closed.client.destroyed, true)
  const slow = fixture({ hang: true })
  const finished = once(slow.res, 'finish')
  await slow.forward()
  slow.expire()
  await finished
  assert.equal(slow.res.status, 504)
  assert.equal(slow.client.destroyed, true)
})
