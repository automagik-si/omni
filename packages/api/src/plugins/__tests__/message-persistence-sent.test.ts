import { describe, expect, test } from 'bun:test';
import type { EventBus, MessageSentPayload } from '@omni/core';
import { CURRENT_ENVELOPE_VERSION } from '@omni/core';
import { currentTenantScope } from '../../tenancy/tenant-scope';
import { buildSentMessageContentFields, setupMessagePersistence } from '../message-persistence';

describe('message-persistence sent content mapping', () => {
  test('maps outbound media caption and metadata for DB persistence', () => {
    const payload: MessageSentPayload = {
      externalId: 'MEDIA-ID-1',
      chatId: '5511999999999@s.whatsapp.net',
      to: '5511999999999@s.whatsapp.net',
      content: {
        type: 'image',
        caption: 'caption test',
        mimeType: 'image/png',
        filename: 'test.png',
        isVoiceNote: false,
      },
      rawPayload: {
        isFromMe: true,
        mediaSource: 'base64',
        filename: 'test.png',
      },
    };

    expect(buildSentMessageContentFields(payload)).toEqual({
      textContent: 'caption test',
      hasMedia: true,
      mediaMimeType: 'image/png',
      mediaUrl: undefined,
      mediaLocalPath: undefined,
      mediaMetadata: {
        caption: 'caption test',
        filename: 'test.png',
        source: 'base64',
      },
      rawPayload: {
        isFromMe: true,
        mediaSource: 'base64',
        filename: 'test.png',
      },
    });
  });

  test('keeps plain outbound text as non-media', () => {
    const payload: MessageSentPayload = {
      externalId: 'TEXT-ID-1',
      chatId: '5511999999999@s.whatsapp.net',
      to: '5511999999999@s.whatsapp.net',
      content: {
        type: 'text',
        text: 'hello',
      },
    };

    expect(buildSentMessageContentFields(payload)).toEqual({
      textContent: 'hello',
      hasMedia: false,
      mediaMimeType: undefined,
      mediaUrl: undefined,
      mediaLocalPath: undefined,
      mediaMetadata: undefined,
      rawPayload: undefined,
    });
  });

  test('systemNotice marks the stored rawPayload so replay skips it as an answer (#912)', () => {
    const payload: MessageSentPayload = {
      externalId: 'ACK-ID-1',
      chatId: '5511999999999@s.whatsapp.net',
      to: '5511999999999@s.whatsapp.net',
      content: { type: 'text', text: 'Um momento, já te respondo!' },
      systemNotice: true,
    };

    expect(buildSentMessageContentFields(payload).rawPayload).toEqual({ omniSystemNotice: true });
  });

  test('systemNotice merges into an existing rawPayload without dropping keys', () => {
    const payload: MessageSentPayload = {
      externalId: 'ACK-ID-2',
      chatId: '5511999999999@s.whatsapp.net',
      to: '5511999999999@s.whatsapp.net',
      content: { type: 'text', text: 'Pode mandar de novo?' },
      rawPayload: { isFromMe: true },
      systemNotice: true,
    };

    expect(buildSentMessageContentFields(payload).rawPayload).toEqual({ isFromMe: true, omniSystemNotice: true });
  });

  test('absent systemNotice leaves rawPayload untouched', () => {
    const payload: MessageSentPayload = {
      externalId: 'TEXT-ID-2',
      chatId: '5511999999999@s.whatsapp.net',
      to: '5511999999999@s.whatsapp.net',
      content: { type: 'text', text: 'a real reply' },
      rawPayload: { isFromMe: true },
    };

    expect(buildSentMessageContentFields(payload).rawPayload).toEqual({ isFromMe: true });
  });
});

const INSTANCE_ID = 'instance-sent-1';
const TENANT_ID = '11111111-1111-4111-8111-1111111111aa';
const LID_CHAT_ID = '123456789012345@lid';
const PHONE_JID = '5511999990001@s.whatsapp.net';
const EXISTING_LID_CHAT_ID = 'chat-lid-existing';
const EXISTING_PHONE_CHAT_ID = 'chat-phone-existing';
const CREATED_CHAT_ID = 'chat-created-new';

function captureBus() {
  const handlers = new Map<string, (event: unknown) => Promise<void>>();
  const bus = {
    subscribe: async (type: string, handler: (event: never) => Promise<void>) => {
      handlers.set(type, handler as unknown as (event: unknown) => Promise<void>);
    },
    publish: async () => undefined,
  } as unknown as EventBus;
  const fire = (type: string, event: unknown): Promise<void> => {
    const handler = handlers.get(type);
    if (!handler) throw new Error(`no handler for ${type}`);
    return handler(event);
  };
  return { bus, fire };
}

function fakeDb(stamped: string[] = []) {
  return {
    transaction: async <T>(cb: (tx: unknown) => Promise<T>): Promise<T> =>
      cb({
        execute: async (q: unknown) => {
          const text = JSON.stringify(q);
          const match = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i.exec(text);
          if (match) stamped.push(match[0]);
          return [] as unknown;
        },
      }),
  } as never;
}

async function drain(): Promise<void> {
  for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

interface RecordedCalls {
  getByExternalId: Array<{ instanceId: string; externalId: string }>;
  findByExternalIdSmart: Array<{ instanceId: string; externalId: string }>;
  findOrCreateChat: Array<{ instanceId: string; externalId: string; defaults: Record<string, unknown> }>;
  upsertLidMapping: Array<{
    instanceId: string;
    lidId: string;
    phoneId: string;
    tenantId: string | null;
    tx: unknown;
  }>;
  findOrCreateMessage: Array<{
    chatId: string;
    externalId: string;
    tenantId: string | null;
    tx: unknown;
  }>;
  updateLastMessage: Array<{ chatId: string }>;
}

function createFakeServices(options: {
  existingLidChat?: { id: string; externalId: string } | null;
  existingPhoneChat?: { id: string; externalId: string } | null;
  db?: unknown;
}) {
  const calls: RecordedCalls = {
    getByExternalId: [],
    findByExternalIdSmart: [],
    findOrCreateChat: [],
    upsertLidMapping: [],
    findOrCreateMessage: [],
    updateLastMessage: [],
  };

  const services = {
    db: options.db ?? fakeDb(),
    chats: {
      getByExternalId: async (instanceId: string, externalId: string) => {
        calls.getByExternalId.push({ instanceId, externalId });
        return options.existingLidChat?.externalId === externalId ? options.existingLidChat : null;
      },
      findByExternalIdSmart: async (instanceId: string, externalId: string) => {
        calls.findByExternalIdSmart.push({ instanceId, externalId });
        if (options.existingPhoneChat && externalId === options.existingPhoneChat.externalId) {
          return options.existingPhoneChat;
        }
        return null;
      },
      findOrCreate: async (instanceId: string, externalId: string, defaults: Record<string, unknown>) => {
        calls.findOrCreateChat.push({ instanceId, externalId, defaults });
        return { chat: { id: CREATED_CHAT_ID, externalId }, created: true };
      },
      upsertLidMapping: async (instanceId: string, lidId: string, phoneId: string) => {
        const scope = currentTenantScope();
        calls.upsertLidMapping.push({
          instanceId,
          lidId,
          phoneId,
          tenantId: scope?.tenantId ?? null,
          tx: scope?.tx ?? null,
        });
      },
      updateLastMessage: async (chatId: string) => {
        calls.updateLastMessage.push({ chatId });
      },
    },
    messages: {
      findStoredInInstanceChat: async () => null,
      findOrCreate: async (chatId: string, externalId: string) => {
        const scope = currentTenantScope();
        calls.findOrCreateMessage.push({
          chatId,
          externalId,
          tenantId: scope?.tenantId ?? null,
          tx: scope?.tx ?? null,
        });
        return { message: { id: 'msg-sent-1' }, created: true };
      },
    },
    consumerOffsets: {
      updateOffset: async () => undefined,
    },
  } as never;

  return { services, calls };
}

function sentEvent(payloadOverrides: Partial<MessageSentPayload>, metadataOverrides: Record<string, unknown> = {}) {
  return {
    id: 'event-sent-1',
    timestamp: 1_700_000_000_000,
    payload: {
      externalId: 'SENT-EXT-1',
      chatId: LID_CHAT_ID,
      to: PHONE_JID,
      content: { type: 'text', text: 'outbound reply' },
      ...payloadOverrides,
    },
    metadata: {
      instanceId: INSTANCE_ID,
      channelType: 'whatsapp',
      ...metadataOverrides,
    },
  };
}

describe('message-persistence message.sent LID chat resolution', () => {
  test('reuses existing phone-keyed chat and upserts LID mapping when chatId is @lid and to is a phone JID', async () => {
    const stamped: string[] = [];
    const { services, calls } = createFakeServices({
      db: fakeDb(stamped),
      existingPhoneChat: { id: EXISTING_PHONE_CHAT_ID, externalId: PHONE_JID },
    });
    const { bus, fire } = captureBus();
    await setupMessagePersistence(bus, services);

    await fire(
      'message.sent',
      sentEvent(
        { chatId: LID_CHAT_ID, to: PHONE_JID },
        { envelopeVersion: CURRENT_ENVELOPE_VERSION, tenantId: TENANT_ID },
      ),
    );
    await drain();

    expect(calls.findByExternalIdSmart).toEqual([{ instanceId: INSTANCE_ID, externalId: PHONE_JID }]);
    expect(calls.findOrCreateChat).toEqual([]);
    expect(calls.findOrCreateMessage).toHaveLength(1);
    expect(calls.findOrCreateMessage[0]?.chatId).toBe(EXISTING_PHONE_CHAT_ID);
    // The chat summary is written by messages.create, in the message transaction, never by a separate call.
    expect(calls.updateLastMessage).toEqual([]);

    expect(calls.upsertLidMapping).toHaveLength(1);
    expect(calls.upsertLidMapping[0]?.instanceId).toBe(INSTANCE_ID);
    expect(calls.upsertLidMapping[0]?.lidId).toBe(LID_CHAT_ID);
    expect(calls.upsertLidMapping[0]?.phoneId).toBe(PHONE_JID);
    expect(calls.upsertLidMapping[0]?.tenantId).toBe(TENANT_ID);
    expect(calls.upsertLidMapping[0]?.tx).not.toBe(calls.findOrCreateMessage[0]?.tx);
    expect(stamped.every((t) => t === TENANT_ID)).toBe(true);
  });

  test('keeps an existing @lid chat when chatId is @lid, to is a phone JID and both chats exist', async () => {
    const { services, calls } = createFakeServices({
      existingLidChat: { id: EXISTING_LID_CHAT_ID, externalId: LID_CHAT_ID },
      existingPhoneChat: { id: EXISTING_PHONE_CHAT_ID, externalId: PHONE_JID },
    });
    const { bus, fire } = captureBus();
    await setupMessagePersistence(bus, services);

    await fire('message.sent', sentEvent({ chatId: LID_CHAT_ID, to: PHONE_JID }));
    await drain();

    expect(calls.findOrCreateMessage[0]?.chatId).toBe(EXISTING_LID_CHAT_ID);
    expect(calls.getByExternalId).toEqual([{ instanceId: INSTANCE_ID, externalId: LID_CHAT_ID }]);
    expect(calls.findByExternalIdSmart).toEqual([]);
    expect(calls.findOrCreateChat).toEqual([]);
    expect(calls.upsertLidMapping).toEqual([]);
    // The chat summary is written by messages.create, in the message transaction, never by a separate call.
    expect(calls.updateLastMessage).toEqual([]);
  });

  test('falls back to chats.findOrCreate when chatId is @lid and to is a phone JID but no phone chat exists', async () => {
    const { services, calls } = createFakeServices({ existingPhoneChat: null });
    const { bus, fire } = captureBus();
    await setupMessagePersistence(bus, services);

    await fire('message.sent', sentEvent({ chatId: LID_CHAT_ID, to: PHONE_JID }));
    await drain();

    expect(calls.findByExternalIdSmart).toEqual([{ instanceId: INSTANCE_ID, externalId: PHONE_JID }]);
    expect(calls.findOrCreateChat).toHaveLength(1);
    expect(calls.findOrCreateChat[0]?.instanceId).toBe(INSTANCE_ID);
    expect(calls.findOrCreateChat[0]?.externalId).toBe(LID_CHAT_ID);
    expect(calls.findOrCreateChat[0]?.defaults).toMatchObject({ chatType: 'dm', channel: 'whatsapp' });
    expect(calls.upsertLidMapping).toEqual([]);
    expect(calls.findOrCreateMessage[0]?.chatId).toBe(CREATED_CHAT_ID);
  });

  test('preserves direct chats.findOrCreate when chatId is not a @lid', async () => {
    const { services, calls } = createFakeServices({
      existingPhoneChat: { id: EXISTING_PHONE_CHAT_ID, externalId: PHONE_JID },
    });
    const { bus, fire } = captureBus();
    await setupMessagePersistence(bus, services);

    await fire('message.sent', sentEvent({ chatId: PHONE_JID, to: PHONE_JID }));
    await drain();

    expect(calls.findByExternalIdSmart).toEqual([]);
    expect(calls.upsertLidMapping).toEqual([]);
    expect(calls.findOrCreateChat).toEqual([
      {
        instanceId: INSTANCE_ID,
        externalId: PHONE_JID,
        defaults: { chatType: 'dm', channel: 'whatsapp' },
      },
    ]);
    expect(calls.findOrCreateMessage[0]?.chatId).toBe(CREATED_CHAT_ID);
  });

  for (const [label, toValue] of [
    ['missing', undefined],
    ['@lid', LID_CHAT_ID],
    ['@g.us', '120363000000000000@g.us'],
    ['bare @s.whatsapp.net', '@s.whatsapp.net'],
  ] as const) {
    test(`preserves direct chats.findOrCreate when chatId is @lid and to is ${label}`, async () => {
      const { services, calls } = createFakeServices({
        existingPhoneChat: { id: EXISTING_PHONE_CHAT_ID, externalId: PHONE_JID },
      });
      const { bus, fire } = captureBus();
      await setupMessagePersistence(bus, services);

      await fire('message.sent', sentEvent({ chatId: LID_CHAT_ID, to: toValue }));
      await drain();

      expect(calls.findByExternalIdSmart).toEqual([]);
      expect(calls.upsertLidMapping).toEqual([]);
      expect(calls.findOrCreateChat).toEqual([
        {
          instanceId: INSTANCE_ID,
          externalId: LID_CHAT_ID,
          defaults: { chatType: 'dm', channel: 'whatsapp' },
        },
      ]);
      expect(calls.findOrCreateMessage[0]?.chatId).toBe(CREATED_CHAT_ID);
    });
  }
});
