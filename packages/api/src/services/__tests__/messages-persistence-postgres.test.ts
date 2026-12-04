import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { EventBus, OmniEvent, TypedOmniEvent } from '@omni/core';
import { type Database, chats, instances, messages } from '@omni/db';
import { eq, sql } from 'drizzle-orm';
import { createMigratedTestDatabase } from '../../__tests__/fixtures/pg-clone';
import { setupMessagePersistence } from '../../plugins/message-persistence';
import type { Services } from '../../services';
import { ChatService } from '../chats';
import { MessageService } from '../messages';

const superUrl = process.env.OMNI_G1_POSTGRES_URL ?? '';
const postgresDescribe = superUrl ? describe : describe.skip;
const psqlBin = process.env.OMNI_G1_PSQL_BIN ?? 'psql';
const at = new Date('2026-01-01T00:00:00Z');

postgresDescribe('message persistence replay and concurrency', () => {
  const clone = createMigratedTestDatabase({ superUrl, psqlBin });
  let db: Database;
  let service: MessageService;
  let chatService: ChatService;
  let instanceId: string;
  let receive: (event: OmniEvent) => Promise<void>;

  beforeAll(async () => {
    db = clone.setup();
    service = new MessageService(db, null);
    chatService = new ChatService(db, null);
    const [instance] = await db
      .insert(instances)
      .values({ name: crypto.randomUUID(), channel: 'internal' })
      .returning();
    instanceId = instance!.id;
    const handlers = new Map<string, (event: OmniEvent) => Promise<void>>();
    await setupMessagePersistence(
      {
        subscribe: async (type: string, handler: (event: OmniEvent) => Promise<void>) => {
          handlers.set(type, handler);
        },
      } as unknown as EventBus,
      {
        db,
        messages: service,
        chats: chatService,
        instances: { updateLastMessageAt: async () => undefined },
        consumerOffsets: { updateOffset: async () => undefined },
      } as unknown as Services,
    );
    receive = handlers.get('message.received')!;
  }, 180_000);

  afterAll(() => clone.teardown());

  async function seed(text = 'original') {
    const [chat] = await db
      .insert(chats)
      .values({ instanceId, externalId: crypto.randomUUID(), channel: 'internal', chatType: 'dm' })
      .returning();
    const message = await service.create({
      chatId: chat!.id,
      externalId: crypto.randomUUID(),
      source: 'realtime',
      messageType: 'text',
      textContent: text,
      platformTimestamp: at,
      senderPlatformUserId: 'actor-1',
    });
    return { chat: chat!, message };
  }

  function event(
    chatId: string,
    externalId: string,
    rawPayload: Record<string, unknown> = {},
  ): TypedOmniEvent<'message.received'> {
    return {
      id: crypto.randomUUID(),
      type: 'message.received',
      timestamp: at.getTime() + 1_000,
      metadata: { instanceId, channelType: 'internal' },
      payload: {
        chatId,
        externalId,
        from: 'actor-1',
        content: { type: 'text', text: 'corrected' },
        rawPayload,
      },
    } as TypedOmniEvent<'message.received'>;
  }

  test('concurrent reaction add and remove preserve both independent changes', async () => {
    const { message } = await seed();
    await service.addReaction(message.id, { emoji: '+', platformUserId: 'actor-1' });
    let unlock = () => {};
    const release = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    let locked = () => {};
    const ready = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const blocker = db.transaction(async (tx) => {
      await tx.select().from(messages).where(eq(messages.id, message.id)).for('update');
      locked();
      await release;
    });
    await ready;
    const writes = Promise.all([
      service.addReaction(message.id, { emoji: '*', platformUserId: 'actor-2' }),
      service.removeReaction(message.id, 'actor-1', '+'),
    ]);
    try {
      // Both operations must reach the database before releasing the row lock.
      const deadline = Date.now() + 5_000;
      let waiting = 0;
      while (waiting < 2 && Date.now() < deadline) {
        const rows = await db.execute<{ waiting: number }>(sql`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()
        `);
        waiting = rows[0]!.waiting;
        if (waiting < 2) await Bun.sleep(10);
      }
      expect(waiting).toBe(2);
    } finally {
      unlock();
      await blocker;
      await writes;
    }
    const stored = await service.getById(message.id);
    expect(stored.reactions?.map((reaction) => [reaction.platformUserId, reaction.emoji])).toEqual([['actor-2', '*']]);
    expect(stored.reactionCounts).toEqual({ '*': 1 });
  }, 15_000);

  test('a redelivered live edit keeps one history entry even after another mutation', async () => {
    const { chat, message } = await seed();
    const edit = event(chat.externalId, crypto.randomUUID(), {
      editedMessageId: message.externalId,
      editedAt: at.getTime(),
    });
    edit.payload.content = { type: 'edit', text: 'corrected' };
    await receive(edit);
    await service.addReaction(message.id, { emoji: '+', platformUserId: 'actor-2' }, crypto.randomUUID());
    await receive(edit);
    const stored = await service.getById(message.id);
    expect(stored.editCount).toBe(1);
    expect(stored.editHistory).toHaveLength(1);
    expect(stored.textContent).toBe('corrected');
  });

  test('a redelivered stable-id edit keeps one history entry', async () => {
    const { chat, message } = await seed();
    const edit = event(chat.externalId, message.externalId, { isEdited: true, editDate: at.getTime() });
    await receive(edit);
    await receive(edit);
    expect((await service.getById(message.id)).editCount).toBe(1);
  });

  test('a redelivered history message counts its participant once', async () => {
    const { chat } = await seed();
    const received = event(chat.externalId, crypto.randomUUID(), { messageTimestamp: at.getTime() / 1_000 });
    received.metadata.ingestMode = 'history-sync';
    await receive(received);
    await receive(received);
    const participant = await chatService.findParticipant(chat.id, 'actor-1');
    expect(participant?.messageCount).toBe(1);
  });

  test('a failed participant write rolls back the message so redelivery can count it', async () => {
    const { chat } = await seed();
    const received = event(chat.externalId, crypto.randomUUID());
    await db.execute(sql`
      CREATE FUNCTION reject_activity() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.message_count > OLD.message_count THEN RAISE EXCEPTION 'activity unavailable'; END IF;
        RETURN NEW;
      END $$
    `);
    await db.execute(sql`
      CREATE TRIGGER reject_activity BEFORE UPDATE ON chat_participants
      FOR EACH ROW EXECUTE FUNCTION reject_activity()
    `);
    try {
      await expect(receive(received)).rejects.toThrow();
      expect(await service.getByExternalId(chat.id, received.payload.externalId)).toBeNull();
    } finally {
      await db.execute(sql`DROP TRIGGER reject_activity ON chat_participants`);
      await db.execute(sql`DROP FUNCTION reject_activity()`);
    }
    await receive(received);
    expect((await chatService.findParticipant(chat.id, 'actor-1'))?.messageCount).toBe(1);
    expect(await service.getByExternalId(chat.id, received.payload.externalId)).not.toBeNull();
  });
});
