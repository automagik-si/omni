import { describe, expect, test } from 'bun:test';
import type { OutgoingMessage } from '@omni/channel-sdk';
import type { EventBus, GenericEventHandler, OmniEvent } from '@omni/core';
import { getLogBuffer } from '@omni/core';
import type { Database } from '@omni/db';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { createApp } from '../../app';
import { createDoctorApprovalCallback, doctorReplyToken } from '../../services/doctor-approval-callback';
import { type DoctorAnswerConfig, DoctorClient, readDoctorAnswerConfig } from '../../services/doctor-client';
import { buildDoctorAnswerDependencies, startDoctorAnswerMode } from '../doctor-answer-mode';

const instanceId = 'a117d1fa-734d-4dad-b245-95a00d0c9f97';
const chatId = '17308777721@lid';
const phone = '+15551234567';
const channel = 'whatsapp-baileys';
const config: DoctorAnswerConfig = {
  instanceId,
  identityUrl: 'https://identity.example.test/doctor/identity',
  bridgeToken: 'b'.repeat(32),
  routerOrigin: 'https://doctor.example.test',
  routerToken: 'r'.repeat(32),
  replyKey: 'a'.repeat(32),
};
const webIdentity = { issuer: 'https://id.example.test', subject: 'account-id', invite: 'invite-id' };
const webThread = JSON.stringify(Object.values(webIdentity));

function withDoctorConfig<T>(run: () => T, overrides: Record<string, string> = {}): T {
  const values = {
    OMNI_DOCTOR_INSTANCE_ID: config.instanceId,
    OMNI_DOCTOR_IDENTITY_URL: config.identityUrl,
    OMNI_DOCTOR_BRIDGE_TOKEN: config.bridgeToken,
    OMNI_DOCTOR_ROUTER_ORIGIN: config.routerOrigin,
    OMNI_DOCTOR_ROUTER_TOKEN: config.routerToken,
    OMNI_DOCTOR_REPLY_KEY: config.replyKey,
    ...overrides,
  };
  const previous = Object.keys(values).map((key) => [key, process.env[key]] as const);
  try {
    Object.assign(process.env, values);
    return run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const readConfig = (overrides?: Record<string, string>) => withDoctorConfig(readDoctorAnswerConfig, overrides);

function busHarness() {
  const subscriptions = new Map<string, GenericEventHandler>();
  const events: OmniEvent[] = [];
  const bus = {
    subscribePattern: async (pattern, handler) => {
      subscriptions.set(pattern, handler);
      return {
        id: pattern,
        pattern,
        unsubscribe: async () => {
          subscriptions.delete(pattern);
        },
      };
    },
    publishGeneric: async (type, payload, metadata) => {
      const event = {
        type,
        payload,
        metadata: { correlationId: 'callback', ...metadata },
        timestamp: Date.now(),
        id: crypto.randomUUID(),
      };
      events.push(event);
      return { id: event.id, sequence: events.length, stream: 'SYSTEM' };
    },
  } satisfies Pick<EventBus, 'subscribePattern' | 'publishGeneric'>;
  return {
    bus: bus as EventBus,
    events,
    subscriptions,
    async deliver(event: OmniEvent) {
      const subject = `${event.type}.${event.metadata.channelType}.${event.metadata.instanceId}`;
      const handler = subscriptions.get(subject);
      if (!handler) throw new Error('No subscription for the published event');
      await handler(event as Parameters<GenericEventHandler>[0]);
    },
  };
}

function inbound(externalId: string, content: Record<string, unknown>, resolvePhone = true): OmniEvent {
  return {
    type: 'message.received',
    id: crypto.randomUUID(),
    timestamp: Date.now(),
    payload: {
      externalId,
      chatId,
      from: chatId,
      content,
      rawPayload: { isFromMe: false, resolvedSenderPhone: resolvePhone ? phone : undefined },
    },
    metadata: {
      instanceId,
      channelType: channel,
      ingestMode: 'realtime',
      source: `channel:${channel}`,
      correlationId: externalId,
    },
  };
}

function makeStream(frames: [string, unknown][]) {
  const encoded = new TextEncoder().encode(
    [...frames, ['done', {}]]
      .map(([event, data]) => `event: ${event}\r\ndata: ${JSON.stringify(data)}\r\n\r\n`)
      .join(''),
  );
  return new Response(
    new ReadableStream({
      start(controller) {
        for (let offset = 0; offset < encoded.length; offset += 13) {
          controller.enqueue(encoded.slice(offset, offset + 13));
        }
        controller.close();
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

interface RecordedTurn {
  turnId: string;
  message: string;
  originChannel: string;
  replyToken: string;
}

type Options = {
  frames?: [string, unknown][];
  transcription?: string;
  accessMode?: 'allowlist' | 'blocklist';
  rules?: Record<string, 'allow' | 'deny'>;
  hasIdentity?: boolean;
  isConnected?: () => boolean;
  sendOutcome?: () => 'not-delivered' | 'accepted-with-error' | undefined;
};

async function harness(options: Options = {}) {
  const events = busHarness();
  const history = new Map<string, Array<Omit<RecordedTurn, 'replyToken' | 'turnId'> & { turnId?: string }>>([
    [webThread, [{ message: 'Previous web message', originChannel: 'web' }]],
  ]);
  const turns: RecordedTurn[] = [];
  const sent: OutgoingMessage[] = [];
  const claimed = new Set<string>();
  const checked: string[] = [];
  const accessMode = options.accessMode ?? 'blocklist';

  const request = async (input: string, init: RequestInit) => {
    expect(init.redirect).toBe('error');
    const url = new URL(input);
    const headers = new Headers(init.headers);
    if (url.href === config.identityUrl) {
      expect(headers.get('authorization')).toBe(`Bearer ${config.bridgeToken}`);
      expect(JSON.parse(String(init.body))).toEqual({ phone });
      return options.hasIdentity === false ? new Response(null, { status: 404 }) : Response.json(webIdentity);
    }

    expect(url.origin).toBe(config.routerOrigin);
    expect(headers.get('authorization')).toBe(`Bearer ${config.routerToken}`);
    const thread = JSON.stringify(['issuer', 'subject', 'invite'].map((key) => headers.get(`x-doctor-${key}`)));
    const messages = history.get(thread);
    if (!messages) throw new Error('WhatsApp opened a different Doctor thread');
    if (url.pathname === '/v1/doctor/message') {
      const turn: RecordedTurn = JSON.parse(String(init.body));
      turns.push(turn);
      if (!messages.some((message) => message.turnId === turn.turnId)) messages.push(turn);
      return Response.json({ turnId: turn.turnId });
    }
    expect(url.pathname).toBe('/v1/doctor/stream');
    expect(url.searchParams.get('turn')).toBe(turns.at(-1)?.turnId ?? null);
    return makeStream(options.frames ?? [['text', { text: 'Continue from the web conversation.' }]]);
  };

  const services = {
    agentRunner: {
      getInstanceWithProvider: async () => ({
        id: instanceId,
        accessMode,
        channel,
        isActive: true,
        inboundMaxAgeMinutes: 10,
      }),
    },
    access: {
      checkAccess: async (_instance: unknown, sender: string) => {
        checked.push(sender);
        const ruleType = options.rules?.[sender];
        return {
          allowed: ruleType ? ruleType === 'allow' : accessMode === 'blocklist',
          rule: ruleType && { ruleType },
        };
      },
    },
    chats: {
      findByExternalIdSmart: async () => ({ id: 'persisted-whatsapp-chat' }),
      findLidMapping: async () => undefined,
    },
    messages: {
      getByExternalId: async (recordId: string, externalId: string) => {
        expect(recordId).toBe('persisted-whatsapp-chat');
        expect(externalId).toBe('audio-message');
        return {
          transcription: options.transcription ?? 'Existing transcription from the media processor',
          mediaLocalPath: null,
        };
      },
    },
  } as unknown as Parameters<typeof buildDoctorAnswerDependencies>[0];

  const db = {
    insert: () => ({
      values: ({ eventId, handler }: { eventId: string; handler: string }) => ({
        onConflictDoNothing: () => ({
          returning: async () => {
            const key = JSON.stringify([eventId, handler]);
            if (claimed.has(key)) return [];
            claimed.add(key);
            return [{ eventId }];
          },
        }),
      }),
    }),
    delete: () => ({
      where: async (condition: SQL) => {
        const { params } = new PgDialect().sqlToQuery(condition);
        expect(claimed.delete(JSON.stringify(params))).toBe(true);
      },
    }),
  } as unknown as Database;
  const dependencies = buildDoctorAnswerDependencies(services, db, config, {
    request,
    resolvePlugin: async () => ({
      getStatus: async () => ({
        state: options.isConnected?.() === false ? 'disconnected' : 'connected',
        since: new Date(),
      }),
      sendMessage: async (id, message) => {
        expect(id).toBe(instanceId);
        const outcome = options.sendOutcome?.();
        if (outcome !== 'not-delivered') sent.push(message);
        if (outcome)
          return { success: false, platformAccepted: outcome === 'accepted-with-error', timestamp: Date.now() };
        return { success: true, messageId: 'sent', timestamp: Date.now() };
      },
    }),
  });
  const stop = await startDoctorAnswerMode(events.bus, config, dependencies);
  const callback = createDoctorApprovalCallback(config, events.bus);
  return { ...events, turns, history, sent, checked, stop, callback };
}

describe('Doctor WhatsApp answer mode', () => {
  test('dispatches text and persisted audio transcription to the already open web thread', async () => {
    const h = await harness();
    await h.deliver(inbound('text-message', { type: 'text', text: 'First WhatsApp message' }));
    await h.deliver(inbound('audio-message', { type: 'audio', isVoiceNote: true }));
    expect(h.history.get(webThread)?.map(({ message, originChannel }) => [message, originChannel])).toEqual([
      ['Previous web message', 'web'],
      ['First WhatsApp message', 'whatsapp'],
      ['Existing transcription from the media processor', 'whatsapp'],
    ]);
    expect(h.turns[0]?.turnId).not.toBe(h.turns[1]?.turnId);
    expect(h.sent.map(({ to }) => to)).toEqual([chatId, chatId]);
    await h.stop();
    expect(h.subscriptions.size).toBe(0);
  });

  test('uses the same web turn and sends just once on an inbound redelivery', async () => {
    const h = await harness();
    const event = inbound('text-message', { type: 'text', text: 'Continue the conversation' });
    await h.deliver(event);
    await h.deliver({ ...event, id: crypto.randomUUID() });
    expect(h.turns).toHaveLength(2);
    expect(h.turns[1]?.turnId).toBe(h.turns[0]?.turnId);
    expect(h.history.get(webThread)).toHaveLength(2);
    expect(h.sent).toHaveLength(1);
  });

  test('sends a safe fallback on failed transcription and stays out of the Doctor thread', async () => {
    const h = await harness({ transcription: '[error] provider credentials and stack trace' });
    await h.deliver(inbound('audio-message', { type: 'audio' }));
    expect(h.turns).toHaveLength(0);
    expect(h.sent).toEqual([
      {
        to: chatId,
        content: {
          type: 'text',
          text: 'Não consegui transcrever o áudio. Pode reenviá-lo ou mandar uma mensagem de texto?',
        },
      },
    ]);
  });

  test('ignores group, from-me, and history events', async () => {
    const h = await harness();
    const event = inbound('text-message', { type: 'text', text: 'hello' });
    await h.deliver({ ...event, payload: { ...(event.payload as object), chatId: '123@g.us' } });
    await h.deliver({ ...event, payload: { ...(event.payload as object), rawPayload: { isFromMe: true } } });
    await h.deliver({ ...event, metadata: { ...event.metadata, ingestMode: 'history-sync' } });
    expect(h.turns).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
  });

  test.each([[true], [false]])('enforces a LID blocklist deny with phone resolved = %s', async (resolvePhone) => {
    const h = await harness({ rules: { [chatId]: 'deny', [phone.slice(1)]: 'allow' } });
    await h.deliver(inbound('text-message', { type: 'text', text: 'hello' }, resolvePhone));
    expect(h.checked).toEqual(resolvePhone ? [chatId, phone.slice(1)] : [chatId]);
    expect(h.turns).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
  });

  test.each(['blocklist', 'allowlist'] as const)('honors a phone deny despite a LID allow in %s mode', async (mode) => {
    const h = await harness({ accessMode: mode, rules: { [chatId]: 'allow', [phone.slice(1)]: 'deny' } });
    await h.deliver(inbound('text-message', { type: 'text', text: 'hello' }));
    expect(h.turns).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
  });

  test.each([chatId, phone.slice(1)])('accepts an allowlist rule for %s', async (sender) => {
    const h = await harness({ accessMode: 'allowlist', rules: { [sender]: 'allow' } });
    await h.deliver(inbound('text-message', { type: 'text', text: 'hello' }));
    expect(h.checked).toEqual([chatId, phone.slice(1)]);
    expect(h.turns).toHaveLength(1);
    expect(h.sent).toHaveLength(1);
  });

  test('requires an existing verified identity before starting a Doctor turn', async () => {
    const h = await harness({ hasIdentity: false });
    await h.deliver(inbound('text-message', { type: 'text', text: 'hello' }));
    expect(h.turns).toHaveLength(0);
    expect(h.sent[0]?.content.text).toContain('Automagik ID');
  });

  test('logs a sanitized category when the inbound handler throws', async () => {
    const privateText = 'private test payload';
    const h = await harness({
      sendOutcome: () => {
        throw new Error(privateText);
      },
    });
    const logEntries: unknown[] = [];
    const unsubscribe = getLogBuffer().subscribe((entry) => logEntries.push(entry), {
      modules: ['doctor-answer-mode'],
    });
    try {
      await expect(h.deliver(inbound('text-message', { type: 'text', text: 'hello' }))).rejects.toThrow(
        'Doctor answer mode could not process the message',
      );
      expect(logEntries).toEqual([expect.objectContaining({ code: 'inbound_processing_failed' })]);
      expect(JSON.stringify(logEntries)).not.toContain(privateText);
    } finally {
      unsubscribe();
    }
  });

  test('sends only a canonical text link for a pending rich approval', async () => {
    const h = await harness({
      frames: [
        ['text', { text: 'https://spoof.example.test/ap/approval_1' }],
        [
          'card',
          {
            root: 'approval',
            elements: {
              approval: { type: 'ApprovalCard', props: { approvalId: 'approval_1', buttons: ['confirm'] } },
            },
          },
        ],
      ],
    });
    await h.deliver(inbound('text-message', { type: 'text', text: 'Request a change' }));
    expect(h.sent).toEqual([
      {
        to: chatId,
        content: { type: 'text', text: 'Revise e confirme a solicitação:\nhttps://arca.automagik.si/ap/approval_1' },
      },
    ]);
  });

  test.each([
    { approvalId: '../bad' },
    { approvalId: 'approval_1', apUrl: 'https://arca.automagik.si.spoof.example.test/ap/approval_1' },
  ])('fails closed on hostile approval data %j', async (props) => {
    const h = await harness({ frames: [['approval', props]] });
    await h.deliver(inbound('text-message', { type: 'text', text: 'Request a change' }));
    expect(h.sent).toEqual([
      {
        to: chatId,
        content: { type: 'text', text: 'Não consegui abrir a aprovação. Tente novamente pelo chat na web.' },
      },
    ]);
  });

  test('a confirmation still reaches the originating chat after six minutes and repeated callbacks', async () => {
    let connected = true;
    const h = await harness({
      frames: [['approval', { approvalId: 'approval_1' }]],
      isConnected: () => connected,
    });
    const event = inbound('text-message', { type: 'text', text: 'Request a change' });
    await h.deliver(event);
    const headers = { authorization: `Bearer ${config.bridgeToken}`, 'content-type': 'application/json' };
    const body = { approvalId: 'approval_1', outcome: 'approved', replyToken: h.turns[0]?.replyToken };
    const request = (values: object, authorization = headers.authorization) =>
      h.callback.request('/doctor/approval-completed', {
        method: 'POST',
        headers: { ...headers, authorization },
        body: JSON.stringify(values),
      });

    expect((await request(body, 'Bearer invalid')).status).toBe(401);
    expect((await request({ ...body, approvalId: 'a/b' })).status).toBe(400);
    expect((await request({ ...body, replyToken: `${body.replyToken}a` })).status).toBe(403);
    expect((await request({ ...body, chatId: '999@lid' })).status).toBe(400);
    expect(h.events).toHaveLength(0);

    const settledAt = event.timestamp + 6 * 60_000;
    const realNow = Date.now;
    try {
      Date.now = () => settledAt;
      expect((await request(body)).status).toBe(202);
      expect((await request(body)).status).toBe(202);
      expect(h.events).toHaveLength(2);
      connected = false;
      const [firstDelivery] = h.events;
      if (!firstDelivery) throw new Error('Callback did not publish the completion');
      await expect(h.deliver(firstDelivery)).rejects.toThrow('Doctor approval confirmation could not be delivered');
      connected = true;

      for (const completion of h.events) {
        expect(completion.timestamp - event.timestamp).toBeGreaterThan(5 * 60_000);
        await h.deliver(completion);
      }
    } finally {
      Date.now = realNow;
    }
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]).toEqual({ to: chatId, content: { type: 'text', text: 'Aprovação confirmada.' } });
    expect(h.turns).toHaveLength(1);
  });

  test.each(['not-delivered', 'accepted-with-error'] as const)(
    'handles an approval send that returned %s',
    async (outcome) => {
      let attempts = 0;
      const h = await harness({ sendOutcome: () => (++attempts === 1 ? outcome : undefined) });
      const replyToken = doctorReplyToken(config.replyKey, { instanceId, chatId, turnId: 'a'.repeat(64) });
      const result = await h.callback.request('/doctor/approval-completed', {
        method: 'POST',
        headers: { authorization: `Bearer ${config.bridgeToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ approvalId: 'approval_1', outcome: 'approved', replyToken }),
      });
      expect(result.status).toBe(202);
      const [completion] = h.events;
      if (!completion) throw new Error('Callback did not publish the completion');

      await expect(h.deliver(completion)).rejects.toThrow('Doctor approval confirmation could not be delivered');
      expect(h.sent).toHaveLength(outcome === 'not-delivered' ? 0 : 1);
      await h.deliver(completion);
      await h.deliver(completion);

      expect(attempts).toBe(outcome === 'not-delivered' ? 2 : 1);
      expect(h.sent).toEqual([{ to: chatId, content: { type: 'text', text: 'Aprovação confirmada.' } }]);
    },
  );
});

describe('Doctor approval callback safeguards', () => {
  test.each(['bridgeToken', 'replyKey'] as const)('rejects empty or short %s for direct callers', (key) => {
    for (const value of ['', 'short']) {
      expect(() => createDoctorApprovalCallback({ ...config, [key]: value }, busHarness().bus)).toThrow();
    }
  });

  test.each([[true], [false]])('rejects a 5 MiB body with content-length present = %s', async (withLength) => {
    const { bus, events } = busHarness();
    const callback = createDoctorApprovalCallback(config, bus);
    const body = JSON.stringify({ padding: 'x'.repeat(5 * 1024 * 1024) });
    const headers = new Headers({ authorization: `Bearer ${config.bridgeToken}`, 'content-type': 'application/json' });
    if (withLength) headers.set('content-length', String(body.length));
    const result = await callback.request('/doctor/approval-completed', { method: 'POST', headers, body });
    expect(result.status).toBe(413);
    expect(events).toHaveLength(0);
  });

  test('rejects an oversized streamed body before the app reads the whole request', async () => {
    const { bus, events } = busHarness();
    const { app } = withDoctorConfig(() => createApp(undefined as never, bus));
    const chunk = new Uint8Array(2048);
    let chunks = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (++chunks < 10) controller.enqueue(chunk);
        else controller.close();
      },
    });
    const result = await app.request('/api/v2/doctor/approval-completed', {
      method: 'POST',
      headers: { authorization: `Bearer ${config.bridgeToken}` },
      body,
    });
    expect(result.status).toBe(413);
    expect(chunks).toBeLessThan(10);
    expect(events).toHaveLength(0);
  });

  test('rate limits repeated authenticated callbacks', async () => {
    const { bus, events } = busHarness();
    const callback = createDoctorApprovalCallback(config, bus);
    const replyToken = doctorReplyToken(config.replyKey, { instanceId, chatId, turnId: 'a'.repeat(64) });
    const body = JSON.stringify({ approvalId: 'approval_1', outcome: 'approved', replyToken });
    const request = () =>
      callback.request(
        '/doctor/approval-completed',
        { method: 'POST', headers: { authorization: `Bearer ${config.bridgeToken}` }, body },
        { remoteAddr: '192.0.2.1' },
      );
    for (let index = 0; index < 60; index++) expect((await request()).status).toBe(202);
    expect((await request()).status).toBe(429);
    expect(events).toHaveLength(60);
  });
});

describe('Doctor client safeguards', () => {
  test.each(['OMNI_DOCTOR_BRIDGE_TOKEN', 'OMNI_DOCTOR_REPLY_KEY', 'OMNI_DOCTOR_ROUTER_TOKEN'])(
    'requires a 32-character credential for %s',
    (key) => {
      expect(readConfig()).toEqual(config);
      for (const value of ['', 'x'.repeat(31)]) expect(() => readConfig({ [key]: value })).toThrow();
    },
  );

  test.each([
    'https://identity.example.test/doctor/identi\tty',
    'https://identity.example.test/doctor/identity\x7f',
    'https://identity.example.test/doctor/./identity',
    'https://identity.example.test:443/doctor/identity',
    'https://127.0.0.1/identity',
    'https://10.0.0.1/identity',
    'https://[::1]/identity',
  ])('rejects an invalid identity URL %j', (value) => {
    expect(() => readConfig({ OMNI_DOCTOR_IDENTITY_URL: value })).toThrow();
  });

  const input = { phone, turnId: 'turn', message: 'Hello', replyToken: 'reply-token' };

  test.each(['identity', 'turn'])(
    'rejects an oversized %s response before requesting the next endpoint',
    async (step) => {
      let requests = 0;
      const request = async () => {
        requests++;
        if (step === 'turn' && requests === 1) return Response.json(webIdentity);
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(JSON.stringify({ ...webIdentity, turnId: input.turnId })));
              controller.enqueue(new Uint8Array(64 * 1024).fill(32));
              controller.close();
            },
          }),
        );
      };
      await expect(new DoctorClient(config, request).answer(input)).rejects.toThrow('Doctor JSON response exceeded');
      expect(requests).toBe(step === 'identity' ? 1 : 2);
    },
  );

  test('rejects a non-canonical issuer before forwarding identity headers', async () => {
    let requests = 0;
    const request = async () => {
      requests++;
      return Response.json({ ...webIdentity, issuer: 'https://id.example.test\n' });
    };
    await expect(new DoctorClient(config, request).answer(input)).rejects.toThrow();
    expect(requests).toBe(1);
  });

  test('encodes a turn ID as one query value and rejects empty IDs before requesting', async () => {
    const turnId = 'turn&other=#é';
    const urls: string[] = [];
    const request = async (url: string) => {
      urls.push(url);
      if (urls.length === 1) return Response.json(webIdentity);
      if (urls.length === 2) return Response.json({ turnId });
      return makeStream([['text', { text: 'Done' }]]);
    };
    const client = new DoctorClient(config, request);
    await expect(client.answer({ ...input, turnId: '' })).rejects.toThrow();
    expect(urls).toHaveLength(0);
    expect(await client.answer({ ...input, turnId })).toBe('Done');
    expect(urls[2]).toBe(`${config.routerOrigin}/v1/doctor/stream?turn=turn%26other%3D%23%C3%A9`);
  });
});
