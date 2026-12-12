/**
 * The chat summary (last_message_at / _preview / _from_me) is written once, inside
 * the message transaction, and only by a newer message. A late delivery (backlog,
 * redelivery, history sync) must not roll it back; on an equal timestamp the
 * outbound message wins. Real PostgreSQL, because the rule lives in the SQL CASE.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { type Database, chats, createDbHandle, instances } from '@omni/db';
import { pgRoleUrl, provisionMigratedDatabase } from '@omni/db/pg-migrated-template';
import { dropDatabaseOrThrow } from '@omni/db/pg-testing';
import { eq } from 'drizzle-orm';
import { MessageService } from '../messages';

const superUrl = process.env.OMNI_G4_POSTGRES_URL ?? '';
const postgresDescribe = superUrl ? describe : describe.skip;
const psqlBin = process.env.OMNI_G4_PSQL_BIN ?? 'psql';

const T0 = new Date('2026-12-01T12:00:00.000Z');
const at = (ms: number) => new Date(T0.getTime() + ms);

postgresDescribe('chat summary written by messages.create (real PostgreSQL)', () => {
  const dbName = `omni_chat_summary_${crypto.randomUUID().replaceAll('-', '')}`;
  const previous = {
    OMNI_MULTITENANCY_ENABLED: process.env.OMNI_MULTITENANCY_ENABLED,
    OMNI_DB_ENFORCEMENT: process.env.OMNI_DB_ENFORCEMENT,
  };
  let close: () => Promise<void> = async () => {};
  let db: Database;
  let service: MessageService;
  let instanceId: string;

  beforeAll(async () => {
    process.env.OMNI_MULTITENANCY_ENABLED = 'false';
    process.env.OMNI_DB_ENFORCEMENT = 'false';
    provisionMigratedDatabase({ superUrl, psqlBin }, dbName);
    const admin = createDbHandle({ url: pgRoleUrl(superUrl, dbName) });
    close = () => admin.close();
    db = admin.db;
    service = new MessageService(db, null);
    const [instance] = await db
      .insert(instances)
      .values({ name: crypto.randomUUID(), channel: 'whatsapp-baileys' })
      .returning();
    instanceId = instance!.id;
  }, 180_000);

  afterAll(async () => {
    try {
      await close();
      dropDatabaseOrThrow({ superUrl, psqlBin }, dbName);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  async function newChat(): Promise<string> {
    const [chat] = await db
      .insert(chats)
      .values({ instanceId, externalId: crypto.randomUUID(), channel: 'whatsapp-baileys', chatType: 'dm' })
      .returning();
    return chat!.id;
  }

  async function store(
    chatId: string,
    ts: Date,
    isFromMe: boolean,
    text: string,
    source: 'realtime' | 'sync' = 'realtime',
    isEdit = false,
  ) {
    await service.create({
      chatId,
      externalId: crypto.randomUUID(),
      source,
      messageType: 'text',
      textContent: text,
      platformTimestamp: ts,
      isFromMe,
      isEdit,
    });
  }

  async function summary(chatId: string) {
    const [row] = await db.select().from(chats).where(eq(chats.id, chatId));
    return {
      at: row!.lastMessageAt?.toISOString(),
      fromMe: row!.lastMessageFromMe,
      preview: row!.lastMessagePreview,
      count: row!.messageCount,
    };
  }

  test('a late inbound does not overwrite a newer reply', async () => {
    const chatId = await newChat();
    await store(chatId, at(0), false, 'question');
    await store(chatId, at(20_000), true, 'answer');
    // The same inbound redelivered, and an older inbound stored hours late.
    await store(chatId, at(0), false, 'question again');
    await store(chatId, at(-60_000), false, 'older');

    const s = await summary(chatId);
    expect(s.at).toBe(at(20_000).toISOString());
    expect(s.fromMe).toBe(true);
    expect(s.preview).toContain('answer');
    expect(s.count).toBe(4);
  });

  test('a newer inbound replaces the reply', async () => {
    const chatId = await newChat();
    await store(chatId, at(0), true, 'answer');
    await store(chatId, at(1), false, 'lead is back');

    const s = await summary(chatId);
    expect(s.at).toBe(at(1).toISOString());
    expect(s.fromMe).toBe(false);
  });

  test('on an equal timestamp the outbound message wins, in either arrival order', async () => {
    const inboundFirst = await newChat();
    await store(inboundFirst, at(0), false, 'in');
    await store(inboundFirst, at(0), true, 'out');

    const outboundFirst = await newChat();
    await store(outboundFirst, at(0), true, 'out');
    await store(outboundFirst, at(0), false, 'in');

    for (const chatId of [inboundFirst, outboundFirst]) {
      const s = await summary(chatId);
      expect(s.at).toBe(at(0).toISOString());
      expect(s.fromMe).toBe(true);
    }
  });

  test('history sync arriving backwards keeps the newest message', async () => {
    const chatId = await newChat();
    await store(chatId, at(5_000), false, 'newest', 'sync');
    await store(chatId, at(1_000), true, 'older', 'sync');

    const s = await summary(chatId);
    expect(s.at).toBe(at(5_000).toISOString());
    expect(s.fromMe).toBe(false);
  });

  test('a future timestamp reads as now, so a reply sent right after it wins', async () => {
    const chatId = await newChat();
    await store(chatId, new Date(Date.now() + 2 * 60_000), false, 'clock ahead');
    const clamped = await summary(chatId);
    expect(new Date(clamped.at!).getTime()).toBeLessThanOrEqual(Date.now());

    // Sent now, before the future-stamped inbound's own time.
    await store(chatId, new Date(), true, 'reply');
    const s = await summary(chatId);
    expect(s.fromMe).toBe(true);
    expect(s.preview).toContain('reply');
  });

  test('an edit stored as its own row does not move the summary', async () => {
    const chatId = await newChat();
    await store(chatId, at(0), false, 'question');
    await store(chatId, at(20_000), true, 'answer');
    // The contact edits the question after the reply; the edit event carries the edit time.
    await store(chatId, at(25_000), false, 'question, corrected', 'realtime', true);

    const s = await summary(chatId);
    expect(s.at).toBe(at(20_000).toISOString());
    expect(s.fromMe).toBe(true);
    expect(s.preview).toContain('answer');
    expect(s.count).toBe(3);
  });
});
