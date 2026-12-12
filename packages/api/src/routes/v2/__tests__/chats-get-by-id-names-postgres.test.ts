/**
 * GET /chats/:id names a chat as GET /chats names it, against real PostgreSQL.
 *
 * WhatsApp stores a DM first seen by its LID under that raw id (`69003213045769@lid`).
 * The list fills such a name at read time from the chat's participants (`enrichDmNames`)
 * and a nameless group's from omni_groups (`enrichGroupNames`); the single-chat read
 * answered the stored row as is, so a client that opened a chat by id showed the LID
 * where the list showed the contact. Both reads now name the chat the same way, and
 * neither changes the stored row.
 *
 * Set `OMNI_G4_POSTGRES_URL` to a DISPOSABLE superuser URL; the gate does that.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { type Database, chatParticipants, chats, createDbHandle, instances } from '@omni/db';
import { pgRoleUrl, provisionMigratedDatabase } from '@omni/db/pg-migrated-template';
import { dropDatabaseOrThrow } from '@omni/db/pg-testing';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { errorHandler } from '../../../middleware/error';
import { ChatService } from '../../../services/chats';
import type { AppVariables } from '../../../types';
import { chatsRoutes } from '../chats';

const superUrl = process.env.OMNI_G4_POSTGRES_URL ?? '';
const postgresDescribe = superUrl.length > 0 ? describe : describe.skip;
const psqlBin = process.env.OMNI_G4_PSQL_BIN ?? 'psql';

const OWNER = 'Owner Name';
const CHANNEL = 'whatsapp-baileys' as const;
const CONTACT_LID = '69003213045769@lid';

postgresDescribe('GET /chats/:id names a chat as GET /chats does (real PostgreSQL)', () => {
  const dbName = `omni_chat_by_id_${crypto.randomUUID().replaceAll('-', '')}`;
  let db: Database;
  let closeDb: () => Promise<void>;
  let chatService: ChatService;
  let instanceId: string;
  const ids = { lid: '', phone: '', named: '', group: '' };

  async function addChat(key: keyof typeof ids, chatType: 'dm' | 'group', externalId: string, name: string | null) {
    const [row] = await db
      .insert(chats)
      .values({ instanceId, externalId, chatType, channel: CHANNEL, name })
      .returning();
    if (!row) throw new Error('chat insert returned nothing');
    ids[key] = row.id;
  }

  async function storedName(key: keyof typeof ids): Promise<string | null> {
    const [row] = await db.select({ name: chats.name }).from(chats).where(eq(chats.id, ids[key]));
    return row?.name ?? null;
  }

  function app(instanceIds: string[] | null = null) {
    const hono = new Hono<{ Variables: AppVariables }>();
    hono.onError(errorHandler);
    hono.use('*', async (c, next) => {
      c.set('services', {
        instances: {
          getById: async (id: string) => (await db.select().from(instances).where(eq(instances.id, id)))[0],
        },
        chats: chatService,
      } as never);
      c.set('apiKey', { id: 'k', name: 'k', scopes: ['*'], instanceIds, expiresAt: null } as never);
      await next();
    });
    hono.route('/chats', chatsRoutes);
    return hono;
  }

  async function search(query: string, instanceIds: string[] | null = null) {
    const res = await app(instanceIds).request(`/chats?excludeChatTypes=channel,broadcast&${query}`);
    expect(res.status).toBe(200);
    const { items, meta } = (await res.json()) as {
      items: Array<{ id: string }>;
      meta: { hasMore: boolean };
    };
    return { ids: items.map((chat) => chat.id), hasMore: meta.hasMore };
  }

  async function listedName(key: keyof typeof ids): Promise<string | null> {
    const res = await app().request(`/chats?instanceId=${instanceId}&limit=100`);
    expect(res.status).toBe(200);
    const { items } = (await res.json()) as { items: Array<{ id: string; name: string | null }> };
    return items.find((chat) => chat.id === ids[key])?.name ?? null;
  }

  async function nameById(key: keyof typeof ids): Promise<string | null> {
    const res = await app().request(`/chats/${ids[key]}`);
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: { name: string | null } }).data.name;
  }

  beforeAll(async () => {
    provisionMigratedDatabase({ superUrl, psqlBin }, dbName);
    const handle = createDbHandle({ url: pgRoleUrl(superUrl, dbName), maxConnections: 3 });
    db = handle.db;
    closeDb = () => handle.close().catch(() => undefined);
    chatService = new ChatService(db, null);

    const [instance] = await db
      .insert(instances)
      .values({
        name: 'pessoal-whatsapp',
        channel: CHANNEL,
        profileName: OWNER,
        ownerIdentifier: '5511900000008:45@s.whatsapp.net',
      })
      .returning();
    if (!instance) throw new Error('instance insert returned nothing');
    instanceId = instance.id;

    // A DM stored under the contact's raw LID; the contact's participant row carries the name.
    await addChat('lid', 'dm', CONTACT_LID, CONTACT_LID);
    await db.insert(chatParticipants).values([
      { chatId: ids.lid, platformUserId: '5511900000008', displayName: OWNER },
      { chatId: ids.lid, platformUserId: '69003213045769', displayName: 'Guga Alves' },
    ]);
    await addChat('phone', 'dm', '5511900000001@s.whatsapp.net', null);
    await addChat('named', 'dm', '5511900000002@s.whatsapp.net', 'Stored Contact');
    await db.insert(chatParticipants).values([
      { chatId: ids.phone, platformUserId: '5511900000001', displayName: 'Mira', lastSeenAt: new Date() },
      { chatId: ids.phone, platformUserId: '90001@lid', displayName: 'Older Alias' },
      { chatId: ids.named, platformUserId: '5511900000002', displayName: 'Mira' },
    ]);
    // A newer non-match must not consume the page before search resolves DM names.
    await db.update(chats).set({ lastMessageAt: new Date() }).where(eq(chats.id, ids.named));
    await db
      .update(chats)
      .set({ lastMessageAt: new Date(0) })
      .where(eq(chats.id, ids.phone));

    const [other] = await db.insert(instances).values({ name: 'second', channel: CHANNEL }).returning();
    if (!other) throw new Error('second instance insert returned nothing');
    const [otherChat] = await db
      .insert(chats)
      .values({ instanceId: other.id, externalId: CONTACT_LID, chatType: 'dm', channel: CHANNEL })
      .returning();
    if (!otherChat) throw new Error('second chat insert returned nothing');
    await db
      .insert(chatParticipants)
      .values({ chatId: otherChat.id, platformUserId: '69003213045769', displayName: 'Guga Alves' });

    // A nameless group with no synced metadata.
    await addChat('group', 'group', '120363000000000001@g.us', null);
  }, 180_000);

  afterAll(async () => {
    if (closeDb) await closeDb();
    dropDatabaseOrThrow({ superUrl, psqlBin }, dbName);
  });

  test("a DM stored under a raw LID is answered with its contact's name, as the list names it", async () => {
    expect(await listedName('lid')).toBe('Guga Alves');
    expect(await nameById('lid')).toBe('Guga Alves');
  });

  for (const filter of ['', '&chatType=dm']) {
    for (const [key, name, first, prefix] of [
      ['lid', 'Guga Alves', 'Guga', 'guG'],
      ['phone', 'Mira', 'Mira', 'miR'],
    ] as const) {
      test(`search finds the listed ${key} DM by first name and prefix ${filter || 'without type'}`, async () => {
        expect(await listedName(key)).toBe(name);
        for (const term of [first, prefix]) {
          expect(await search(`instanceId=${instanceId}&search=${term}&limit=1${filter}`)).toEqual({
            ids: [ids[key]],
            hasMore: false,
          });
        }
      });
    }
  }

  test('name matches obey key scope even without an explicit instance filter', async () => {
    expect((await search('search=Guga', [instanceId])).ids).toEqual([ids.lid]);
    expect((await search('search=Guga', [])).ids).toEqual([]);
  });

  test('only the displayed participant matches and existing stored and address matches still work', async () => {
    expect((await search('search=Owner')).ids).toEqual([]);
    expect((await search('search=Older')).ids).toEqual([]);
    expect((await search('search=Stored')).ids).toEqual([ids.named]);
    expect((await search(`instanceId=${instanceId}&search=690032`)).ids).toEqual([ids.lid]);
    expect((await search('search=Mira&chatType=group')).ids).toEqual([]);
  });

  test('a nameless group is named by id as the list names it', async () => {
    const listed = await listedName('group');
    expect(listed).toStartWith('Group ');
    expect(await nameById('group')).toBe(listed);
  });

  test('reading by id leaves the stored row as it was', async () => {
    await nameById('lid');
    await nameById('group');
    expect(await storedName('lid')).toBe(CONTACT_LID);
    expect(await storedName('group')).toBeNull();
  });
});
