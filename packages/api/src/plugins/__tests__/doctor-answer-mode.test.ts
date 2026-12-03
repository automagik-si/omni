import { describe, expect, test } from 'bun:test';
import type { OutgoingMessage } from '@omni/channel-sdk';
import type { EventBus, GenericEventHandler, OmniEvent } from '@omni/core';
import type { Database } from '@omni/db';
import { createDoctorApprovalCallback } from '../../services/doctor-approval-callback';
import type { DoctorAnswerConfig } from '../../services/doctor-client';
import { buildDoctorAnswerDependencies, startDoctorAnswerMode } from '../doctor-answer-mode';

const instanceId = 'a117d1fa-734d-4dad-b245-95a00d0c9f97';
const chatId = '17308777721@lid';
const phone = '+15551234567';
const channel = 'whatsapp-baileys';
const config: DoctorAnswerConfig = {
  instanceId,
  identityUrl: 'https://identity.example.test/doctor/identity',
  bridgeToken: 'test-bridge-token',
  routerOrigin: 'https://doctor.example.test',
  routerToken: 'test-router-token',
  replyKey: 'a'.repeat(32),
};
const webIdentity = { issuer: 'https://id.example.test', subject: 'account-id', invite: 'invite-id' };
const webThread = JSON.stringify(Object.values(webIdentity));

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

function inbound(externalId: string, content: Record<string, unknown>): OmniEvent {
  return {
    type: 'message.received',
    id: crypto.randomUUID(),
    timestamp: Date.now(),
    payload: {
      externalId,
      chatId,
      from: chatId,
      content,
      rawPayload: { isFromMe: false, resolvedSenderPhone: phone },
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
  deny?: boolean;
  hasIdentity?: boolean;
  isConnected?: () => boolean;
};

async function harness(options: Options = {}) {
  const events = busHarness();
  const history = new Map<string, Array<Omit<RecordedTurn, 'replyToken' | 'turnId'> & { turnId?: string }>>([
    [webThread, [{ message: 'Previous web message', originChannel: 'web' }]],
  ]);
  const turns: RecordedTurn[] = [];
  const sent: OutgoingMessage[] = [];
  const claimed = new Set<string>();

  const request = (async (input: string, init: RequestInit) => {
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
  }) as typeof fetch;

  const services = {
    agentRunner: {
      getInstanceWithProvider: async () => ({
        id: instanceId,
        accessMode: 'blocklist',
        channel,
        isActive: true,
        inboundMaxAgeMinutes: 10,
      }),
    },
    access: { checkAccess: async () => ({ allowed: !options.deny }) },
    chats: { findByExternalIdSmart: async () => ({ id: 'persisted-whatsapp-chat' }) },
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
      values: ({ eventId }: { eventId: string }) => ({
        onConflictDoNothing: () => ({
          returning: async () => {
            if (claimed.has(eventId)) return [];
            claimed.add(eventId);
            return [{ eventId }];
          },
        }),
      }),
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
        sent.push(message);
        return { success: true, messageId: 'sent', timestamp: Date.now() };
      },
    }),
  });
  const stop = await startDoctorAnswerMode(events.bus, config, dependencies);
  const callback = createDoctorApprovalCallback(config, events.bus);
  return { ...events, turns, history, sent, stop, callback };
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

  test('honors instance access rules before dispatching', async () => {
    const h = await harness({ deny: true });
    await h.deliver(inbound('text-message', { type: 'text', text: 'hello' }));
    expect(h.turns).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
  });

  test('requires an existing verified identity before starting a Doctor turn', async () => {
    const h = await harness({ hasIdentity: false });
    await h.deliver(inbound('text-message', { type: 'text', text: 'hello' }));
    expect(h.turns).toHaveLength(0);
    expect(h.sent[0]?.content.text).toContain('Automagik ID');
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
});
