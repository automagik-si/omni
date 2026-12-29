/**
 * Runs the real `scripts/repair-history-direction.ts` on a disposable PostgreSQL with invented messages (#1901).
 *
 * Set `OMNI_G4_POSTGRES_URL` to a DISPOSABLE superuser URL; `scripts/pg-gate.ts` does that for you.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asc, eq, sql } from 'drizzle-orm';
import { dropDatabaseOrThrow } from './backfill/pg-testing';
import { type Database, createDbHandle } from './client';
import { pgRoleUrl, provisionMigratedDatabase } from './pg-migrated-template';
import { chats, instances, messages, omniEvents, persons } from './schema';

const superUrl = process.env.OMNI_G4_POSTGRES_URL ?? '';
const maybe = superUrl ? describe : describe.skip;
const psqlBin = process.env.OMNI_G4_PSQL_BIN ?? 'psql';
const script = new URL('../scripts/repair-history-direction.ts', import.meta.url).pathname;

const CONTACT = '5511900001234';
const at = (seconds: number) => new Date((1_765_000_000 + seconds) * 1000);

maybe('repair of history stored in the wrong direction (real PostgreSQL)', () => {
  const database = `omni_repair_direction_${crypto.randomUUID().replaceAll('-', '')}`;
  const role = `repair_${crypto.randomUUID().replaceAll('-', '')}`;
  const url = superUrl ? pgRoleUrl(superUrl, database) : '';
  const folder = mkdtempSync(join(tmpdir(), 'omni-repair-'));
  let db: Database;
  let close: () => Promise<void> = async () => {};
  let keep: string;

  function run(args: string[], databaseUrl = url) {
    const { DATABASE_URL: _, ...env } = process.env;
    const result = Bun.spawnSync({
      cmd: [process.execPath, script, ...args],
      cwd: folder,
      env: databaseUrl ? { ...env, DATABASE_URL: databaseUrl } : env,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
  }

  const snapshot = async () => ({
    messages: await db.select().from(messages).orderBy(asc(messages.id)),
    events: await db.select().from(omniEvents).orderBy(asc(omniEvents.id)),
    chats: await db.select().from(chats).orderBy(asc(chats.id)),
  });
  const message = async (externalId: string) =>
    (await db.select().from(messages).where(eq(messages.externalId, externalId)))[0];

  beforeAll(async () => {
    provisionMigratedDatabase({ superUrl, psqlBin }, database);
    const handle = createDbHandle({ url, maxConnections: 2 });
    db = handle.db;
    close = handle.close;
  }, 180_000);

  afterAll(async () => {
    await db.execute(sql.raw(`DROP OWNED BY "${role}"`)).catch(() => undefined);
    await db.execute(sql.raw(`DROP ROLE IF EXISTS "${role}"`));
    await close();
    dropDatabaseOrThrow({ superUrl, psqlBin }, database);
    rmSync(folder, { recursive: true, force: true });
  });

  beforeEach(async () => {
    keep = join(folder, `${crypto.randomUUID()}.jsonl`);
    for (const table of [messages, omniEvents, chats, instances, persons]) await db.delete(table);
    const [line] = await db
      .insert(instances)
      .values({ name: 'line', channel: 'whatsapp-baileys', ownerIdentifier: '5511900000000:7@s.whatsapp.net' })
      .returning();
    const [person] = await db.insert(persons).values({ displayName: 'Contact' }).returning();
    if (!line || !person) throw new Error('missing fixtures');
    const chat = async (externalId: string, channel: 'whatsapp-baileys' | 'telegram', last: number) => {
      const [row] = await db
        .insert(chats)
        .values({
          instanceId: line.id,
          externalId,
          channel,
          chatType: 'dm',
          lastMessageAt: at(last),
          lastMessageFromMe: false,
        })
        .returning();
      if (!row) throw new Error('missing chat fixture');
      return row.id;
    };
    const answered = await chat(`${CONTACT}@s.whatsapp.net`, 'whatsapp-baileys', 30);
    const waiting = await chat('5511900005678@s.whatsapp.net', 'whatsapp-baileys', 40);
    const tied = await chat('5511900009999@s.whatsapp.net', 'whatsapp-baileys', 50);
    const other = await chat('elsewhere', 'telegram', 30);
    const row = (chatId: string, externalId: string, seconds: number, fromMe: boolean, isFromMe: boolean) => ({
      chatId,
      externalId,
      source: 'sync' as const,
      messageType: 'text' as const,
      textContent: `secret ${externalId}`,
      platformTimestamp: at(seconds),
      senderPersonId: person.id,
      senderPlatformUserId: CONTACT,
      isFromMe,
      rawPayload: { key: { id: externalId, fromMe } },
    });
    await db.insert(messages).values([
      row(answered, 'received', 10, false, false),
      row(answered, 'sent-right', 20, true, true),
      row(answered, 'sent-wrong', 30, true, false),
      row(waiting, 'sent-wrong-older', 20, true, false),
      row(waiting, 'received-last', 40, false, false),
      // Both sides wrote in the last second: which one was last is unknown, so the chat must stay as it is.
      row(tied, 'sent-wrong-tied', 50, true, false),
      row(tied, 'received-tied', 50, false, false),
      row(other, 'other-channel', 30, true, false),
      { ...row(answered, 'no-record', 5, true, false), rawPayload: null },
    ]);
    const event = (externalId: string, fromMe: boolean, direction: 'inbound' | 'outbound') => ({
      externalId,
      channel: 'whatsapp-baileys' as const,
      instanceId: line.id,
      eventType: 'message.received' as const,
      direction,
      rawPayload: { key: { id: externalId, fromMe } },
    });
    await db
      .insert(omniEvents)
      .values([
        event('received', false, 'inbound'),
        event('sent-right', true, 'outbound'),
        event('sent-wrong', true, 'inbound'),
      ]);
  });

  test('without a flag it only counts: nothing changes, and no text, name or number is shown', async () => {
    const before = await snapshot();
    const result = run([]);
    expect(result.err).toBe('');
    expect(result.code).toBe(0);
    expect(result.out).toContain('messages: 3');
    expect(result.out).toContain('journal entries: 1');
    expect(result.out).toContain('chats whose last message shows the wrong side: 1');
    expect(result.out).toContain('Nothing was changed');
    expect(result.out).not.toMatch(/secret|Contact|55119/);
    expect(await snapshot()).toEqual(before);
  });

  test('--apply repairs exactly the wrong rows, and --undo brings every old value back', async () => {
    const before = await snapshot();
    const applied = run(['--apply', '--keep', keep]);
    expect(applied.err).toBe('');
    expect(applied.code).toBe(0);
    expect(statSync(keep).mode & 0o777).toBe(0o600);
    expect(readFileSync(keep, 'utf8')).not.toContain('secret');

    const after = await snapshot();
    const changed = (table: 'messages' | 'events') =>
      after[table].filter((row, i) => !Bun.deepEquals(row, before[table][i])).map((row) => row.externalId);
    expect(changed('messages').sort()).toEqual(['sent-wrong', 'sent-wrong-older', 'sent-wrong-tied']);
    expect(changed('events')).toEqual(['sent-wrong']);
    expect(await message('sent-wrong')).toMatchObject({
      isFromMe: true,
      senderPlatformUserId: '5511900000000',
      senderPersonId: null,
      textContent: 'secret sent-wrong',
    });
    expect(Object.fromEntries(after.chats.map((c) => [c.externalId, c.lastMessageFromMe]))).toEqual({
      [`${CONTACT}@s.whatsapp.net`]: true,
      '5511900005678@s.whatsapp.net': false,
      '5511900009999@s.whatsapp.net': false,
      elsewhere: false,
    });
    expect(run([]).out).toContain('messages: 0');

    const undone = run(['--undo', keep]);
    expect(undone.err).toBe('');
    expect(undone.code).toBe(0);
    expect(await snapshot()).toEqual(before);
  });

  test('--undo leaves alone what changed after the repair', async () => {
    run(['--apply', '--keep', keep]);
    await db.update(messages).set({ senderPlatformUserId: 'changed' }).where(eq(messages.externalId, 'sent-wrong'));
    await db
      .update(chats)
      .set({ lastMessageAt: at(500) })
      .where(eq(chats.externalId, `${CONTACT}@s.whatsapp.net`));
    const result = run(['--undo', keep]);
    expect(result.code).toBe(0);
    expect(result.out).toContain('left alone, changed since: 2');
    expect(await message('sent-wrong')).toMatchObject({ isFromMe: true, senderPlatformUserId: 'changed' });
    expect(await message('sent-wrong-older')).toMatchObject({ isFromMe: false, senderPlatformUserId: CONTACT });
  });

  test('more messages than one batch are all repaired and all come back', async () => {
    const [chat] = await db.select().from(chats).where(eq(chats.externalId, 'elsewhere'));
    if (!chat) throw new Error('missing chat fixture');
    await db.update(chats).set({ channel: 'whatsapp-baileys' }).where(eq(chats.id, chat.id));
    await db.insert(messages).values(
      Array.from({ length: 1200 }, (_, i) => ({
        chatId: chat.id,
        externalId: `many-${i}`,
        source: 'sync' as const,
        messageType: 'text' as const,
        platformTimestamp: at(i),
        rawPayload: { key: { fromMe: true } },
      })),
    );
    const before = await snapshot();
    expect(run([]).out).toContain('messages: 1204');
    expect(run(['--apply', '--keep', keep]).out).toContain('messages: 1204');
    expect(run([]).out).toContain('messages: 0');
    run(['--undo', keep]);
    expect(await snapshot()).toEqual(before);
  });

  test('it refuses, and changes nothing, when it cannot keep the old values or does not know the database', async () => {
    const before = await snapshot();
    writeFileSync(keep, 'an earlier repair\n');
    const refused = [
      run(['--apply']),
      run(['--apply', '--keep', keep]),
      run(['--keep', keep]),
      run(['--apply', '--undo', keep]),
      run(['--undo', keep]),
      run(['--aply']),
    ];
    for (const result of refused) expect(result.code).not.toBe(0);
    // Without an address it must not fall back to a default database.
    const nowhere = run([], '');
    expect(nowhere.code).not.toBe(0);
    expect(nowhere.err).toContain('DATABASE_URL');
    expect(readFileSync(keep, 'utf8')).toBe('an earlier repair\n');
    expect(await snapshot()).toEqual(before);
  });

  test('it refuses to count for a login that row security hides messages from', async () => {
    const password = crypto.randomUUID();
    await db.execute(sql.raw(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}'`));
    await db.execute(sql.raw(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO "${role}"`));
    await db.execute(sql`ALTER TABLE messages ENABLE ROW LEVEL SECURITY`);
    try {
      const result = run([], pgRoleUrl(superUrl, database, { name: role, password }));
      expect(result.code).not.toBe(0);
      expect(result.err).toContain('row security');
      expect(result.out).not.toContain('messages: 0');
    } finally {
      await db.execute(sql`ALTER TABLE messages DISABLE ROW LEVEL SECURITY`);
    }
  });
});
