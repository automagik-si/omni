/**
 * #1901: messages the account sent stay "sent" when they arrive through WhatsApp history sync.
 *
 * Drives the REAL WhatsApp plugin into the REAL persistence consumers over a disposable PostgreSQL, then asks
 * the readers of the stored direction: chat list filters, chat stats and the event journal.
 *
 * Set `OMNI_G4_POSTGRES_URL` to a DISPOSABLE superuser URL; `scripts/pg-gate.ts` does that for you.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { EventBus } from '@omni/core';
import { type Database, chats, createDbHandle, instances, messages, omniEvents } from '@omni/db';
import { pgRoleUrl, provisionMigratedDatabase } from '@omni/db/pg-migrated-template';
import { dropDatabaseOrThrow } from '@omni/db/pg-testing';
import { eq } from 'drizzle-orm';
import { setupEventPersistence } from '../plugins/event-persistence';
import { setupMessagePersistence } from '../plugins/message-persistence';
import { type Services, createServices } from '../services';

const superUrl = process.env.OMNI_G4_POSTGRES_URL ?? '';
const maybe = superUrl ? describe : describe.skip;
const psqlBin = process.env.OMNI_G4_PSQL_BIN ?? 'psql';

const CONTACT = '5511900001234@s.whatsapp.net';
const OWNER = '5511900000000';
const START = 1_765_000_000;

type Handler = (event: unknown) => Promise<void>;
type Emitted = { instanceId: string; isHistorySync?: boolean } & Record<string, unknown>;

maybe('direction of WhatsApp history (real PostgreSQL)', () => {
  const database = `omni_history_direction_${crypto.randomUUID().replaceAll('-', '')}`;
  const handlers: Handler[] = [];
  let close: () => Promise<void> = async () => {};
  let db: Database;
  let services: Services;
  let instanceId: string;
  let processHistory: (message: unknown) => Promise<void>;

  beforeAll(async () => {
    provisionMigratedDatabase({ superUrl, psqlBin }, database);
    const handle = createDbHandle({ url: pgRoleUrl(superUrl, database) });
    close = handle.close;
    db = handle.db;
    const [instance] = await db
      .insert(instances)
      .values({ name: 'history-direction', channel: 'whatsapp-baileys' })
      .returning();
    if (!instance) throw new Error('missing instance fixture');
    instanceId = instance.id;

    const bus = {
      subscribe: async (type: string, handler: Handler) => {
        if (type === 'message.received') handlers.push(handler);
      },
      subscribePattern: async () => undefined,
      publish: async () => undefined,
    } as unknown as EventBus;
    services = createServices(db, null);
    await setupMessagePersistence(bus, services);
    await setupEventPersistence(bus, db);

    // The API does not depend on the plugin's package; load its source as whatsapp-self.test.ts does.
    const { WhatsAppPlugin } = (await import(
      new URL('../../../channel-whatsapp/src/plugin.ts', import.meta.url).href
    )) as { WhatsAppPlugin: new () => { initialize(context: never): Promise<void> } };
    const plugin = new WhatsAppPlugin();
    const noop = () => {};
    const logger = { debug: noop, info: noop, warn: noop, error: noop };
    await plugin.initialize({
      eventBus: bus,
      logger: { ...logger, child: () => logger },
      storage: {},
      config: {},
      db: {},
    } as never);
    const internals = plugin as unknown as {
      sockets: Map<string, unknown>;
      emitMessageReceived: (message: Emitted) => Promise<void>;
      processHistoryMessage: (instanceId: string, message: unknown) => Promise<void>;
    };
    internals.sockets.set(instanceId, { user: { id: `${OWNER}:7@s.whatsapp.net` } });
    internals.emitMessageReceived = async ({ instanceId: line, isHistorySync, ...payload }) => {
      const id = crypto.randomUUID();
      const event = {
        id,
        type: 'message.received',
        timestamp: Date.now(),
        payload,
        metadata: {
          correlationId: id,
          instanceId: line,
          channelType: 'whatsapp-baileys',
          ingestMode: isHistorySync ? 'history-sync' : 'realtime',
        },
      };
      for (const handler of handlers) await handler(event);
    };
    processHistory = (message) => internals.processHistoryMessage(instanceId, message);
  }, 180_000);

  afterAll(async () => {
    await close();
    dropDatabaseOrThrow({ superUrl, psqlBin }, database);
  });

  /** The last-message update is not awaited by the consumer: wait until the chat row is quiet. */
  async function settledChat(remoteJid: string) {
    let before = '';
    for (;;) {
      await Bun.sleep(100);
      const [chat] = await db.select().from(chats).where(eq(chats.externalId, remoteJid));
      if (chat && String(chat.updatedAt.toISOString()) === before) return chat;
      before = chat?.updatedAt.toISOString() ?? '';
    }
  }

  const send = (remoteJid: string, id: string, fromMe: boolean, seconds: number) =>
    processHistory({
      key: { remoteJid, id, fromMe },
      messageTimestamp: START + seconds,
      message: { conversation: id },
      pushName: fromMe ? 'Account Owner' : 'Contact',
    });

  test('sent and received messages are stored, journaled and counted by their direction', async () => {
    await send(CONTACT, 'received', false, 10);
    await send(CONTACT, 'sent', true, 20);
    const chat = await settledChat(CONTACT);

    const rows = await db.select().from(messages).where(eq(messages.chatId, chat.id));
    expect(Object.fromEntries(rows.map((r) => [r.externalId, [r.isFromMe, r.senderPlatformUserId]]))).toEqual({
      received: [false, '5511900001234'],
      sent: [true, `${OWNER}:7`],
    });
    const events = await db.select().from(omniEvents).where(eq(omniEvents.chatId, CONTACT));
    expect(Object.fromEntries(events.map((e) => [e.externalId, e.direction]))).toEqual({
      received: 'inbound',
      sent: 'outbound',
    });
    const coverage = await services.messages.getChatCoverage(chat.id);
    expect(coverage.lastInbound).toEqual(new Date((START + 10) * 1000));
    expect(coverage.lastOutbound).toEqual(new Date((START + 20) * 1000));
    // The owner's own name must not end up on the contact.
    expect(chat.name).not.toBe('Account Owner');
  });

  test('the chat list text is the one a live message gives: a name only in groups, never "You"', async () => {
    const direct = '5511900005681@s.whatsapp.net';
    const group = '120363000000000002@g.us';
    await send(direct, 'question', false, 100);
    expect((await settledChat(direct)).lastMessagePreview).toBe('question');
    await send(group, 'hello', false, 100);
    expect((await settledChat(group)).lastMessagePreview).toBe('Contact: hello');
    await send(group, 'hi', true, 200);
    expect((await settledChat(group)).lastMessagePreview).toBe('hi');
  });

  test('older history does not change the last message of a chat', async () => {
    const remoteJid = '5511900005678@s.whatsapp.net';
    await send(remoteJid, 'newest, sent', true, 100);
    await settledChat(remoteJid);
    await send(remoteJid, 'older, received', false, 50);
    const chat = await settledChat(remoteJid);

    expect(chat.lastMessageAt).toEqual(new Date((START + 100) * 1000));
    expect(chat.lastMessagePreview).toBe('newest, sent');
    expect(chat.lastMessageFromMe).toBe(true);
    // An answered chat does not ask for attention.
    const waiting = await services.chats.list({ instanceId, attentionOnly: true });
    expect(waiting.items.map((c) => c.externalId)).not.toContain(remoteJid);
  });

  test('a received message is never hidden by a sent one of the same second', async () => {
    const remoteJid = '5511900005679@s.whatsapp.net';
    for (const [chatJid, order] of [
      [remoteJid, [true, false]],
      ['5511900005691@s.whatsapp.net', [false, true]],
    ] as const) {
      for (const mine of order) {
        await send(chatJid, mine ? 'sent' : 'received', mine, 100);
        await settledChat(chatJid);
      }
      const chat = await settledChat(chatJid);
      expect(chat.lastMessagePreview).toContain('received');
      expect(chat.lastMessageFromMe).toBe(false);
    }
    const waiting = await services.chats.list({ instanceId, attentionOnly: true });
    expect(waiting.items.map((c) => c.externalId)).toContain(remoteJid);
  });

  test('a received message from history is not hidden by an answer that Omni sent in the same second', async () => {
    const remoteJid = '5511900005692@s.whatsapp.net';
    await send(remoteJid, 'first', false, 50);
    const { id } = await settledChat(remoteJid);
    await services.chats.updateLastMessage(id, 'sent by Omni', new Date((START + 100) * 1000 + 350), true);
    await send(remoteJid, 'received', false, 100);
    const chat = await settledChat(remoteJid);
    expect([chat.lastMessagePreview, chat.lastMessageFromMe]).toEqual(['received', false]);
  });

  test('a sync job moves the direction of the last message together with its time and text', async () => {
    const { chat } = await services.chats.findOrCreate(instanceId, '5511900005680@s.whatsapp.net', {
      chatType: 'dm',
      channel: 'whatsapp-baileys',
    });
    const store = (externalId: string, isFromMe: boolean, seconds: number) =>
      services.messages.create({
        chatId: chat.id,
        externalId,
        source: 'sync',
        messageType: 'text',
        textContent: externalId,
        platformTimestamp: new Date((START + seconds) * 1000),
        isFromMe,
      });
    await store('question', false, 100);
    await store('answer', true, 200);
    await store('older question', false, 50);
    const after = await services.chats.getById(chat.id);
    expect(after.lastMessagePreview).toBe('answer');
    expect(after.lastMessageFromMe).toBe(true);
  });
});
