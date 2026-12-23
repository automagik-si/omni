import assert from 'node:assert/strict'
import { test } from 'node:test'
import { boot, CHAT, ELSEWHERE, GROUP, homeFor, INSTANCE, OTHER_INSTANCE, until, watchedOmni, flush, saved } from './thread-fixture.js'

async function bench(t) {
  const omni = watchedOmni(t, { instanceIds: [INSTANCE, OTHER_INSTANCE] })
  const fetchOmni = globalThis.fetch
  globalThis.fetch = (address, init) => String(address).includes('/openapi.json') ? Promise.resolve(new Response(JSON.stringify({ paths: { '/automations': { post: { summary: 'Create automation' } }, '/instances/{id}/disconnect': { post: { summary: 'Disconnect' } } } }), { status: 200 })) : fetchOmni(address, init)
  const home = homeFor(t, omni)
  const presets = new Map()
  const run = await boot(t, home, { services: { permissionPresets: { catalog: () => ({ options: [{ value: 'read-only' }], defaultPreset: 'read-only' }), current: session => presets.get(session.id) ?? 'read-only', set: (session, preset) => presets.set(session.id, preset) } } })
  await flush()
  const tool = (name, args, sessionId = 'm1') => run.ctx.registeredTools.get(name).execute(args, { agent: { id: sessionId } })
  const propose = (name = 'Service', channelIds = [OTHER_INSTANCE]) => tool('propose_answer_bot', { name, channelIds }).then(JSON.parse)
  return { ...run, omni, home, tool, propose }
}

test('SC2 tool proposals do not create or move anything; owner confirmation commits once and survives restart', async t => {
  const b = await bench(t)
  const initial = Object.keys(b.team.state.bots)
  const proposal = await b.propose()
  assert.deepEqual(Object.keys(b.team.state.bots), initial)
  assert.equal(b.channels.channelOwner(OTHER_INSTANCE), 'm1')
  assert.equal(b.ctx.registeredTools.has('confirm_answer_bot'), false)
  await assert.rejects(b.call('confirm_answer_bot', { ...proposal, confirmed: true }), /unrecognized|Unrecognized/)
  const { botId } = await b.call('confirm_answer_bot', proposal)
  assert.equal(b.team.botOf(botId).kind, 'omni')
  assert.equal(b.channels.eventsBotId(), 'm1')
  assert.equal(b.channels.channelOwner(INSTANCE), 'm1')
  assert.equal(b.channels.channelOwner(OTHER_INSTANCE), botId)
  await assert.rejects(b.call('confirm_answer_bot', proposal), /already answered/)
  assert.equal(saved(b.home).omniOwnership.channels[OTHER_INSTANCE], botId)
  await b.stop()
  const again = await boot(t, b.home)
  assert.equal(again.channels.channelOwner(OTHER_INSTANCE), botId)
  assert.equal(again.channels.channelOwner(INSTANCE), 'm1')
})

test('SC2 cancellation, stale proposals and a failed save leave no bot or channel move', async t => {
  const b = await bench(t)
  const cancelled = await b.propose('Cancelled')
  await b.call('cancel_answer_bot', cancelled)
  await assert.rejects(b.call('confirm_answer_bot', cancelled), /already answered/)
  const stale = await b.propose('Stale')
  const accepted = await b.propose('Accepted')
  const { botId } = await b.call('confirm_answer_bot', accepted)
  await assert.rejects(b.call('confirm_answer_bot', stale), /ownership changed/)
  const failed = await b.propose('Failed', [INSTANCE])
  const before = Object.keys(b.team.state.bots)
  const originalSave = b.team.save
  b.team.save = async () => { throw new Error('disk full') }
  try { await assert.rejects(b.call('confirm_answer_bot', failed), /disk full/) } finally { b.team.save = originalSave }
  assert.deepEqual(Object.keys(b.team.state.bots), before)
  assert.equal(b.channels.channelOwner(INSTANCE), 'm1')
  assert.equal(b.channels.channelOwner(OTHER_INSTANCE), botId)
  assert.equal(b.team.state.omniBotProposals[failed.proposalId].status, 'pending')
})

test('SC1 channels route automations and threads to their owner; default reads but cannot mutate handed-over chats', async t => {
  const b = await bench(t)
  const { botId } = await b.call('confirm_answer_bot', await b.propose())
  for (const [actor, channel, chat] of [['m1', INSTANCE, CHAT], [botId, OTHER_INSTANCE, ELSEWHERE]]) {
    assert.match(await b.tool('save_automation', { sources: `chat:${chat}`, trigger: 'message', worker: 'me', react: false }, actor), /^Saved /)
    const sub = b.view().subscriptions.find(item => item.ownerBotId === actor)
    assert.equal(sub.sources[0].channelId, channel)
    const run = await b.channels.fireSubscription(sub, { instanceId: channel, chatId: chat, text: 'hello' })
    assert.equal(run.botId, actor)
    const made = await b.channels.threads.add(channel, chat)
    assert.equal(made.thread.ownerBotId, actor)
    assert.equal(b.view().omniThreads.find(item => item.id === made.thread.id).ownerBotId, actor)
  }
  assert.equal(b.channels.canChannel('m1', OTHER_INSTANCE, 'read'), true)
  assert.equal(b.channels.canChannel('m1', OTHER_INSTANCE, 'write'), false)
  assert.equal(b.channels.canChannel('m1', OTHER_INSTANCE, 'automate'), false)
  for (const [tool, args] of [['omni_send', { chat: ELSEWHERE, text: 'wrong' }], ['omni_react', { chat: ELSEWHERE, message: '6a1b2c3d-5555-4a5b-8c6d-7e8f9a0b1c05', emoji: '👍' }], ['omni_delete', { chat: ELSEWHERE, message: '6a1b2c3d-5555-4a5b-8c6d-7e8f9a0b1c05' }]]) {
    assert.match(await b.tool(tool, args), /no authority/)
  }
  assert.match(await b.tool('omni_messages', { chat: ELSEWHERE }), /200/)
  assert.match(await b.tool('save_automation', { sources: `channel:${OTHER_INSTANCE}`, trigger: 'message' }), /only channels you own/)
  assert.match(await b.tool('create_thread', { chats: [{ channelId: INSTANCE, chatId: GROUP }], title: 'Wrong', notes: '' }, botId), /only on channels you own/)
  assert.match(await b.tool('omni_send', { chat: CHAT, text: 'wrong' }, botId), /no authority/)
  assert.equal(b.omni.sent.length, 0)
})

test('SC1 raw-call quiet writes, encoded paths, global changes and pending approvals cannot bypass ownership', async t => {
  const b = await bench(t)
  assert.match(await b.tool('omni_send', { chat: ELSEWHERE, text: 'pending' }), /confirmation_required/)
  const pending = b.team.state.omniConsents.m1.at(-1)
  const { botId } = await b.call('confirm_answer_bot', await b.propose())
  await assert.rejects(b.call('omni-consent-answer', { id: pending.id, answer: 'once' }), /no authority/)
  for (const args of [
    { method: 'POST', path: '/messages/send', body: JSON.stringify({ instanceId: OTHER_INSTANCE, to: 'x@g.us', text: 'wrong' }) },
    { method: 'POST', path: `/instances/${OTHER_INSTANCE}/connect` },
    { method: 'POST', path: '/automations', body: JSON.stringify({ instanceId: OTHER_INSTANCE }) },
  ]) assert.match(await b.tool('omni_call', args), /belongs to another bot|cannot be scoped/)
  assert.match(await b.channels.omniRawOwnership('m1', 'POST', `/instances/%2e%2e/instances/${OTHER_INSTANCE}/connect`, {}), /another bot/)
  assert.match(await b.channels.omniRawOwnership(botId, 'POST', `/instances/${INSTANCE}/connect`, {}), /another bot/)
  assert.equal(b.omni.sent.length, 0)
})

test('SC1 a channel id names the same channel however it is written', async t => {
  const b = await bench(t)
  const { botId } = await b.call('confirm_answer_bot', await b.propose())
  const spellings = [OTHER_INSTANCE.toUpperCase(), OTHER_INSTANCE.replaceAll('-', ''), `{${OTHER_INSTANCE}}`]
  for (const id of [OTHER_INSTANCE, ...spellings]) {
    assert.equal(b.channels.channelOwner(id), botId, id)
    assert.equal(b.channels.canChannel('m1', id, 'write'), false, id)
    assert.equal(b.channels.canChannel(botId, id, 'write'), true, id)
    assert.match(await b.tool('omni_call', { method: 'POST', path: '/messages/send', body: JSON.stringify({ instanceId: id, to: 'x@g.us', text: 'wrong' }) }), /belongs to another bot/, id)
    assert.match(await b.channels.omniRawOwnership('m1', 'POST', `/instances/${encodeURIComponent(id)}/connect`, {}), /another bot/, id)
    assert.equal(await b.channels.omniRawOwnership(botId, 'POST', `/instances/${encodeURIComponent(id)}/connect`, {}), undefined, id)
    assert.match(b.channels.omniOwnershipRefusal('m1', { type: 'channel', id }, 'send'), /no authority/, id)
    const disconnect = { method: 'POST', path: `/instances/${encodeURIComponent(id)}/disconnect` }
    assert.match(await b.tool('omni_call', disconnect), /belongs to another bot/, id)
    assert.match(await b.tool('omni_call', disconnect, botId), /confirmation_required/, id)
  }
  assert.equal(b.omni.sent.length, 0)
})

test('#1966 a confirmed channel bot takes another folder and a fresh conversation, as any bot of the team', async t => {
  const b = await bench(t)
  const { botId } = await b.call('confirm_answer_bot', await b.propose())
  assert.equal(b.team.botOf(botId).sessionPinned, undefined)
  assert.equal(saved(b.home).bots[botId].sessionPinned, undefined)
  await b.team.updateBot(botId, { workDir: import.meta.dirname })
  assert.equal(b.team.botOf(botId).workDir, import.meta.dirname)
  // A change between model families asks for this, and the pin refused it. The move itself is the team's.
  assert.deepEqual(await b.team.startFresh(botId), { id: botId })
})

test('#1966 a channel bot confirmed before is let go at the next start; a bot its own host pinned is not', async t => {
  const b = await bench(t)
  const { botId } = await b.call('confirm_answer_bot', await b.propose())
  const { botId: main } = await b.call('confirm_answer_bot', await b.propose('Omni', [INSTANCE]))
  assert.equal(main, 'm1')
  for (const id of [botId, 'm1']) b.team.state.bots[id].sessionPinned = true
  for (const proposal of Object.values(b.team.state.omniBotProposals)) delete proposal.released
  await b.team.save()
  await b.stop()
  const again = await boot(t, b.home)
  await until(() => saved(b.home).bots[botId].sessionPinned === undefined)
  assert.equal(again.team.botOf(botId).sessionPinned, undefined)
  assert.equal(again.team.botOf('m1').sessionPinned, true)
})

test('#1966 a disk that fills right after the bot is saved leaves the bot and its channel, let go at the next start', async t => {
  const b = await bench(t)
  const proposal = await b.propose()
  const save = b.team.save
  let created = false
  const create = b.channels.createBot
  b.channels.createBot = async (...args) => {
    const bot = await create(...args)
    created = true
    return bot
  }
  b.channels.save = async () => { if (created) throw new Error('disk full'); return save() }
  const { botId } = await b.call('confirm_answer_bot', proposal)
  assert.equal(b.channels.channelOwner(OTHER_INSTANCE), botId)
  assert.equal(saved(b.home).bots[botId].sessionPinned, true)
  await b.stop()
  const again = await boot(t, b.home)
  await until(() => saved(b.home).bots[botId].sessionPinned === undefined)
  assert.equal(again.channels.channelOwner(OTHER_INSTANCE), botId)
})

test('#1966 a bot its host keeps in place later stays so when another is confirmed, and after a restart', async t => {
  const b = await bench(t)
  const { botId } = await b.call('confirm_answer_bot', await b.propose())
  await b.team.keepAdoptedSession(botId)
  assert.equal(b.team.botOf(botId).sessionPinned, true)
  const { botId: other } = await b.call('confirm_answer_bot', await b.propose('Other', [INSTANCE]))
  assert.equal(b.team.botOf(other).sessionPinned, undefined)
  assert.equal(b.team.botOf(botId).sessionPinned, true)
  await b.stop()
  const again = await boot(t, b.home)
  await flush()
  assert.equal(await again.channels.pauseStrandedThreads(), false)
  assert.equal(again.team.botOf(botId).sessionPinned, true)
})

test('SC2 transfers reject split multi-channel threads and support handing a channel to an existing dedicated bot', async t => {
  const b = await bench(t)
  const result = await b.channels.threads.create([{ channelId: INSTANCE, chatId: CHAT }, { channelId: OTHER_INSTANCE, chatId: ELSEWHERE }], 'Together', '')
  assert.equal(result.ok, true)
  const partial = await b.propose()
  await assert.rejects(b.call('confirm_answer_bot', partial), /split thread/)
  assert.equal(Object.keys(b.team.state.bots).length, 1)
  const { botId } = await b.call('confirm_answer_bot', await b.propose('Together owner', [INSTANCE, OTHER_INSTANCE]))
  assert.equal(result.thread.ownerBotId, botId)
  assert.equal(b.channels.channelOwner(INSTANCE), botId)
  await b.channels.threads.remove(result.thread.id)
  const back = await b.propose('Omni', [INSTANCE])
  const returned = await b.call('confirm_answer_bot', back)
  assert.equal(returned.botId, 'm1')
  assert.equal(b.channels.channelOwner(INSTANCE), 'm1')
  assert.equal(Object.keys(b.team.state.bots).length, 2)
})

test('SC1 a run waiting for its session cannot dispatch after the channel changes owner', async t => {
  const b = await bench(t)
  assert.match(await b.tool('save_automation', { sources: `channel:${OTHER_INSTANCE}`, trigger: 'message', worker: 'me', react: false }), /^Saved /)
  const sub = b.team.state.subscriptions[b.view().subscriptions[0].id]
  const proposal = await b.propose()
  const create = b.channels.createSession
  let release, entered
  const started = new Promise(resolve => { entered = resolve })
  const barrier = new Promise(resolve => { release = resolve })
  let first = true
  b.channels.createSession = async (...args) => {
    if (first) { first = false; entered(); await barrier }
    return create(...args)
  }
  const pending = b.channels.fireSubscription(sub, { instanceId: OTHER_INSTANCE, chatId: ELSEWHERE, text: 'waiting' })
  await started
  const { botId } = await b.call('confirm_answer_bot', proposal)
  release()
  const result = await pending
  assert.equal(result.status, 'failed')
  assert.match(result.summary, /ownership changed/)
  assert.equal(b.agentOf(result.sessionId).calls.length, 0)
  assert.equal(b.channels.channelOwner(OTHER_INSTANCE), botId)
})

test('SC1 queued events are cancelled at hand-over and the old automation record cannot dispatch', async t => {
  const b = await bench(t)
  assert.match(await b.tool('save_automation', { sources: `chat:${ELSEWHERE}`, trigger: 'message', worker: 'thread', react: false }), /^Saved /)
  const sub = b.team.state.subscriptions[b.view().subscriptions[0].id]
  const thread = b.channels.threads.byChat(ELSEWHERE)
  await b.channels.subscriptionEndpoint('automation-set-on', { id: sub.id, on: false })
  const queued = await b.channels.standingRuns.enqueue({ kind: 'thread', id: thread.id }, sub, { instanceId: OTHER_INSTANCE, chatId: ELSEWHERE, text: 'queued' })
  assert.equal(queued.status, 'queued')
  const { botId } = await b.call('confirm_answer_bot', await b.propose())
  assert.equal(queued.status, 'failed')
  assert.match(queued.summary, /ownership changed/)
  await assert.rejects(b.channels.fireSubscription(sub, { instanceId: OTHER_INSTANCE, chatId: ELSEWHERE }), /ownership changed/)
  assert.equal(thread.ownerBotId, botId)
  assert.equal(b.agentOf(thread.sessionId).calls.length, 0)
})


test('default bot global raw write still runs after owner confirmation following a hand-over', async t => {
  const b = await bench(t)
  await b.call('confirm_answer_bot', await b.propose())
  const fetchOmni = globalThis.fetch
  const writes = []
  globalThis.fetch = (address, init) => {
    if (new URL(address).pathname.endsWith('/automations') && init?.method === 'POST') {
      writes.push(JSON.parse(init.body))
      return Promise.resolve(new Response(JSON.stringify({ data: { id: 'global-created' } }), { status: 201 }))
    }
    return fetchOmni(address, init)
  }
  assert.match(await b.tool('omni_call', { method: 'POST', path: '/automations', body: JSON.stringify({ name: 'Global operation' }) }), /confirmation_required/)
  assert.deepEqual(writes, [])
  const pending = b.team.state.omniConsents.m1.at(-1)
  const answered = await b.call('omni-consent-answer', { id: pending.id, answer: 'once' })
  assert.equal(answered.status, 'confirmed')
  assert.deepEqual(writes, [{ name: 'Global operation' }])
})

test('default bot global raw write targeting a handed-over channel stays refused', async t => {
  const b = await bench(t)
  await b.call('confirm_answer_bot', await b.propose())
  assert.match(await b.tool('omni_call', { method: 'POST', path: '/automations', body: JSON.stringify({ instanceId: OTHER_INSTANCE }) }), /belongs to another bot/)
  assert.equal(b.team.state.omniConsents?.m1?.length ?? 0, 0)
})

test('dedicated bot global raw write stays refused after a hand-over', async t => {
  const b = await bench(t)
  const { botId } = await b.call('confirm_answer_bot', await b.propose())
  assert.match(await b.tool('omni_call', { method: 'POST', path: '/automations', body: JSON.stringify({ name: 'Global operation' }) }, botId), /cannot be scoped/)
  assert.equal(b.team.state.omniConsents?.[botId]?.length ?? 0, 0)
})

// #1967: access rules on Omni, by id: one on each channel, one global, and answers no check can read.
const RULE = '7b1c2d3e-1111-4a5b-8c6d-7e8f9a0b1c11'
const OWNED_RULE = '7b1c2d3e-2222-4a5b-8c6d-7e8f9a0b1c12'
const GLOBAL_RULE = '7b1c2d3e-3333-4a5b-8c6d-7e8f9a0b1c13'
const RULES = {
  [RULE]: { data: { id: RULE, instanceId: INSTANCE } },
  [OWNED_RULE]: { data: { id: OWNED_RULE, instanceId: OTHER_INSTANCE } },
  [GLOBAL_RULE]: { data: { id: GLOBAL_RULE, instanceId: null } },
}
// A bench whose OTHER_INSTANCE is handed to `botId`; `writes` holds each rule write Omni gets.
async function rulesBench(t, rules = RULES) {
  const b = await bench(t)
  const { botId } = await b.call('confirm_answer_bot', await b.propose())
  const fetchOmni = globalThis.fetch
  const writes = []
  const reads = []
  globalThis.fetch = (address, init) => {
    const url = new URL(address)
    const path = url.pathname.replace(/^\/api\/v2/, '')
    if (!path.startsWith('/access/rules')) return fetchOmni(address, init)
    const answer = (status, body) => Promise.resolve(new Response(JSON.stringify(body), { status }))
    if ((init?.method ?? 'GET') === 'GET') {
      reads.push({ origin: url.origin, path })
      const rule = rules[path.split('/')[3]]
      return rule ? answer(200, rule) : answer(404, { error: { code: 'NOT_FOUND', message: 'AccessRule not found' } })
    }
    writes.push({ origin: url.origin, call: `${init.method} ${path}`, body: init.body === undefined ? undefined : JSON.parse(init.body) })
    return answer(200, { data: { id: OWNED_RULE } })
  }
  const rule = (actor, method, id, body) => b.tool('omni_call', { method, path: `/access/rules${id ? `/${id}` : ''}`, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, actor)
  const pending = actor => (b.team.state.omniConsents?.[actor] ?? []).filter(entry => entry.status === 'pending')
  const confirm = actor => b.call('omni-consent-answer', { id: pending(actor).at(-1).id, answer: 'once' })
  return { ...b, botId, writes, reads, rule, pending, confirm }
}

test('#1967 a dedicated bot creates, changes and deletes the access rules of its own channel, each on a card', async t => {
  const b = await rulesBench(t)
  const made = { instanceId: OTHER_INSTANCE, ruleType: 'allow', phonePattern: '+5511900000000' }
  for (const [method, id, body] of [
    ['POST', '', made], ['PATCH', OWNED_RULE, { reason: 'customer' }],
    ['PATCH', OWNED_RULE, { instanceId: OTHER_INSTANCE, enabled: false }], ['DELETE', OWNED_RULE, undefined],
  ]) {
    const before = b.writes.length
    assert.match(await b.rule(b.botId, method, id, body), /confirmation_required/)
    assert.equal(b.writes.length, before)
    const { action, call } = b.pending(b.botId).at(-1)
    assert.equal(action, method === 'DELETE' ? 'delete' : 'change')
    assert.equal(call.args.method, method)
    assert.equal((await b.confirm(b.botId)).status, 'confirmed')
    const { call: sent, body: sentBody } = b.writes.at(-1)
    assert.deepEqual([b.writes.length, sent, sentBody], [before + 1, `${method} /access/rules${id ? `/${id}` : ''}`, body])
  }
})

test('#1967 a dedicated bot cannot touch global rules, another channel\'s rules, or move a rule off its channel', async t => {
  const b = await rulesBench(t)
  for (const [method, id, body, why] of [
    ['POST', '', { ruleType: 'allow', phonePattern: '*' }, /cannot be scoped/],
    ['POST', '', { instanceId: null, ruleType: 'allow', phonePattern: '*' }, /cannot be scoped/],
    ['POST', '', { instanceId: [OTHER_INSTANCE], ruleType: 'allow', phonePattern: '*' }, /cannot be scoped/],
    ['POST', '', { instanceId: '', ruleType: 'allow', phonePattern: '*' }, /another bot/],
    ['POST', '', { instanceId: INSTANCE, ruleType: 'allow', phonePattern: '*' }, /another bot/],
    ['PATCH', RULE, { enabled: false }, /another bot/],
    ['PATCH', RULE, { instanceId: OTHER_INSTANCE }, /another bot/],
    ['PATCH', GLOBAL_RULE, { enabled: false }, /cannot be scoped/],
    ['PATCH', GLOBAL_RULE, { instanceId: OTHER_INSTANCE }, /cannot be scoped/],
    ['PATCH', OWNED_RULE, { instanceId: null }, /cannot be scoped/],
    ['PATCH', OWNED_RULE, { instanceId: INSTANCE }, /another bot/],
    ['DELETE', RULE, undefined, /another bot/],
    ['DELETE', GLOBAL_RULE, undefined, /cannot be scoped/],
    ['DELETE', GLOBAL_RULE, { instanceId: OTHER_INSTANCE }, /cannot be scoped/],
  ]) assert.match(await b.rule(b.botId, method, id, body), why, `${method} ${id} ${JSON.stringify(body)}`)
  // The query never stands in for the body's channel, which is the one Omni reads.
  assert.match(await b.tool('omni_call', { method: 'POST', path: '/access/rules', query: JSON.stringify({ instanceId: OTHER_INSTANCE }), body: JSON.stringify({ ruleType: 'allow', phonePattern: '*' }) }, b.botId), /cannot be scoped/)
  // The last of two instanceId fields is the one both checked and sent.
  assert.match(await b.tool('omni_call', { method: 'POST', path: '/access/rules', body: `{"instanceId":"${OTHER_INSTANCE}","instanceId":null,"ruleType":"allow","phonePattern":"*"}` }, b.botId), /cannot be scoped/)
  assert.deepEqual([b.writes, b.pending(b.botId)], [[], []])
})

test('#1967 a rule that cannot be read, answers another shape, or is named by an odd path is refused', async t => {
  const odd = { noInstance: { data: { id: 'noInstance' } }, number: { data: { id: 'number', instanceId: 7 } }, other: RULES[OWNED_RULE], bare: { id: 'bare', instanceId: OTHER_INSTANCE } }
  const b = await rulesBench(t, { ...RULES, ...odd })
  for (const id of ['missing', ...Object.keys(odd)]) {
    for (const actor of [b.botId, 'm1']) assert.match(await b.rule(actor, 'DELETE', id), /Could not resolve/, `${actor} ${id}`)
  }
  const encoded = `%37${OWNED_RULE.slice(1)}`
  for (const path of [encoded, `${RULE}%2F..%2F${OWNED_RULE}`, `${OWNED_RULE}%3Fx`, `${OWNED_RULE}%23x`, `%2F${OWNED_RULE}`]) assert.match(await b.rule(b.botId, 'DELETE', path), /Could not resolve/, path)
  assert.match(await b.rule(b.botId, 'DELETE', `${OWNED_RULE}/`), /not an omni API operation/)
  assert.match(await b.channels.omniRawOwnership(b.botId, 'DELETE', `/access/rules/${OWNED_RULE}/`), /cannot be scoped/)
  assert.match(await b.channels.omniRawOwnership(b.botId, 'POST', '/access/rules/', { instanceId: OTHER_INSTANCE }), /cannot be scoped/)
  assert.match(await b.channels.omniRawOwnership(b.botId, 'POST', '/access', { instanceId: OTHER_INSTANCE }), /cannot be scoped/)
  assert.deepEqual([b.writes, b.pending(b.botId)], [[], []])
})

test('#1967 the default bot keeps global rules and its own channels\' rules, never a handed-over channel\'s', async t => {
  const b = await rulesBench(t)
  for (const [method, id, body] of [
    ['POST', '', { ruleType: 'deny', phonePattern: '*' }], ['PATCH', GLOBAL_RULE, { enabled: false }],
    ['PATCH', RULE, { enabled: false }], ['DELETE', GLOBAL_RULE, undefined],
  ]) {
    assert.match(await b.rule('m1', method, id, body), /confirmation_required/)
    await b.confirm('m1')
  }
  assert.equal(b.writes.length, 4)
  for (const [method, id, body] of [
    ['POST', '', { instanceId: OTHER_INSTANCE, ruleType: 'deny', phonePattern: '*' }], ['PATCH', OWNED_RULE, { enabled: false }],
    ['PATCH', GLOBAL_RULE, { instanceId: OTHER_INSTANCE }], ['DELETE', OWNED_RULE, undefined],
  ]) assert.match(await b.rule('m1', method, id, body), /another bot/)
  assert.equal(b.writes.length, 4)
})

test('#1967 a confirmed card checks the rule again: a rule moved meanwhile is not changed', async t => {
  const rules = structuredClone(RULES)
  const b = await rulesBench(t, rules)
  assert.match(await b.rule(b.botId, 'DELETE', OWNED_RULE), /confirmation_required/)
  rules[OWNED_RULE].data.instanceId = null
  await b.confirm(b.botId)
  assert.deepEqual(b.writes, [])
})

test('#1967 the rule is read and changed on the same Omni when the link changes in between', async t => {
  const b = await rulesBench(t)
  assert.match(await b.rule(b.botId, 'DELETE', OWNED_RULE), /confirmation_required/)
  const link = b.channels.omniLink()
  // Another Omni after every rule read from here on.
  const before = b.reads.length
  b.channels.omniLink = () => ({ ...link, url: `https://omni${b.reads.length - before}.example.com` })
  await b.confirm(b.botId)
  assert.equal(b.writes.length, 1)
  assert.equal(b.writes[0].origin, b.reads.at(-1).origin)
})
