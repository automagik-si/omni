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
  const named = superUrl ? `${new URL(url).host}/${database}` : '';
  const folder = mkdtempSync(join(tmpdir(), 'omni-repair-'));
  let db: Database;
  let close: () => Promise<void> = async () => {};
  let keep: string;

  function run(args: string[], { databaseUrl = url, name = named, maxFileKiB = 0 } = {}) {
    const { DATABASE_URL: _, ...env } = process.env;
    const cmd = [process.execPath, script, '--database', name, ...args];
    const result = Bun.spawnSync({
      // A file size limit stands in for a full disk.
      cmd: maxFileKiB ? ['bash', '-c', `ulimit -f ${maxFileKiB}; "$@"`, 'bash', ...cmd] : cmd,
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
    // Old history moved this chat back in time: the contact wrote later and waits for an answer.
    const behind = await chat('5511900008888@s.whatsapp.net', 'whatsapp-baileys', 30);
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
      senderDisplayName: 'Contact',
      isFromMe,
      rawPayload: {
        // In a group WhatsApp names the account that sent it, which may no longer be the one connected today.
        key: {
          id: externalId,
          fromMe,
          ...(externalId === 'sent-wrong-older' ? { participant: '5511900007777:3@s.whatsapp.net' } : {}),
        },
        ...(externalId === 'sent-wrong' ? { pushName: 'Me' } : {}),
      },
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
      row(behind, 'sent-wrong-behind', 30, true, false),
      row(behind, 'question', 90, false, false),
      row(other, 'other-channel', 30, true, false),
      { ...row(answered, 'no-record', 5, true, false), rawPayload: null },
    ]);
    const event = (externalId: string, fromMe: boolean, direction: 'inbound' | 'outbound') => ({
      externalId,
      channel: 'whatsapp-baileys' as 'whatsapp-baileys' | 'telegram',
      instanceId: line.id,
      eventType: 'message.received' as 'message.received' | 'reaction.received',
      direction,
      rawPayload: { key: { id: externalId, fromMe } },
    });
    await db
      .insert(omniEvents)
      .values([
        event('received', false, 'inbound'),
        event('sent-right', true, 'outbound'),
        event('sent-wrong', true, 'inbound'),
        { ...event('other-channel', true, 'inbound'), channel: 'telegram' },
        { ...event('other-type', true, 'inbound'), eventType: 'reaction.received' },
      ]);
  });

  test('without a flag it only counts: nothing changes, and no text, name or number is shown', async () => {
    const before = await snapshot();
    const result = run([]);
    expect(result.err).toBe('');
    expect(result.code).toBe(0);
    expect(result.out).toContain('messages: 4');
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
    expect(changed('messages').sort()).toEqual([
      'sent-wrong',
      'sent-wrong-behind',
      'sent-wrong-older',
      'sent-wrong-tied',
    ]);
    expect(changed('events')).toEqual(['sent-wrong']);
    expect(await message('sent-wrong')).toMatchObject({
      isFromMe: true,
      senderPlatformUserId: null,
      senderPersonId: null,
      senderDisplayName: 'Me',
      textContent: 'secret sent-wrong',
    });
    // Without WhatsApp's own name in the message, the stored one was the contact's.
    expect(await message('sent-wrong-older')).toMatchObject({
      isFromMe: true,
      senderPlatformUserId: '5511900007777',
      senderDisplayName: null,
    });
    expect(Object.fromEntries(after.chats.map((c) => [c.externalId, c.lastMessageFromMe]))).toEqual({
      [`${CONTACT}@s.whatsapp.net`]: true,
      '5511900005678@s.whatsapp.net': false,
      '5511900009999@s.whatsapp.net': false,
      '5511900008888@s.whatsapp.net': false,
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
    expect(result.out).toContain('left alone, not repaired or changed since: 2');
    expect(await message('sent-wrong')).toMatchObject({ isFromMe: true, senderPlatformUserId: 'changed' });
    expect(await message('sent-wrong-older')).toMatchObject({ isFromMe: false, senderPlatformUserId: CONTACT });
  });

  test('--undo keeps the side of a chat where the account wrote again in the same second', async () => {
    run(['--apply', '--keep', keep]);
    const [chat] = await db
      .select()
      .from(chats)
      .where(eq(chats.externalId, `${CONTACT}@s.whatsapp.net`));
    if (!chat) throw new Error('missing chat fixture');
    await db.insert(messages).values({
      chatId: chat.id,
      externalId: 'answer',
      source: 'realtime',
      messageType: 'text',
      platformTimestamp: at(30),
      isFromMe: true,
    });
    const result = run(['--undo', keep]);
    expect(result.err).toBe('');
    expect(result.out).toContain('left alone, not repaired or changed since: 1');
    expect(await message('sent-wrong')).toMatchObject({ isFromMe: false });
    expect((await db.select().from(chats).where(eq(chats.id, chat.id)))[0]).toMatchObject({ lastMessageFromMe: true });
  });

  test('a chat stays as it is when a rightly stored message of the account shares the last second', async () => {
    await db
      .update(messages)
      .set({ platformTimestamp: at(30) })
      .where(eq(messages.externalId, 'sent-right'));
    const before = await snapshot();
    expect(run([]).out).toContain('chats whose last message shows the wrong side: 0');
    expect(run(['--apply', '--keep', keep]).out).toContain('chats: 0');
    expect(run(['--undo', keep]).code).toBe(0);
    expect(await snapshot()).toEqual(before);
  });

  test.each([
    ['later', 600],
    ['in the same second', 30],
  ])('--undo keeps the side of a chat when Omni was just storing an answer sent %s', async (_, seconds) => {
    const chat = (
      await db
        .select()
        .from(chats)
        .where(eq(chats.externalId, `${CONTACT}@s.whatsapp.net`))
    )[0];
    if (!chat) throw new Error('missing chat fixture');
    // Omni stores the message with the chat's time first, and the chat's side a moment later, however long that takes.
    await db.insert(messages).values({
      chatId: chat.id,
      externalId: 'just-sent',
      source: 'realtime',
      messageType: 'text',
      platformTimestamp: at(seconds),
      isFromMe: true,
      createdAt: at(seconds),
      rawPayload: { key: { fromMe: true } },
    });
    await db
      .update(chats)
      .set({ lastMessageAt: at(seconds) })
      .where(eq(chats.id, chat.id));
    expect(run(['--apply', '--keep', keep]).code).toBe(0);
    await db.update(chats).set({ lastMessageFromMe: true }).where(eq(chats.id, chat.id));
    expect(run(['--undo', keep]).code).toBe(0);
    expect((await db.select().from(chats).where(eq(chats.id, chat.id)))[0]).toMatchObject({ lastMessageFromMe: true });
  });

  test('--undo is exact when the time of a chat has microseconds', async () => {
    await db.execute(sql`UPDATE chats SET last_message_at = last_message_at - interval '0.000123 seconds'`);
    const before = await snapshot();
    expect(run(['--apply', '--keep', keep]).out).toContain('chats: 1');
    expect(run(['--undo', keep]).code).toBe(0);
    expect(await snapshot()).toEqual(before);
  });

  test('--undo leaves a chat alone whose time moved by less than a millisecond', async () => {
    run(['--apply', '--keep', keep]);
    await db.execute(sql`UPDATE chats SET last_message_at = last_message_at + interval '0.000123 seconds'`);
    expect(run(['--undo', keep]).out).toContain('left alone, not repaired or changed since: 1');
  });

  test('a deleted answer does not hide a contact who waits', async () => {
    await db
      .update(messages)
      .set({ status: 'deleted', deletedAt: at(31) })
      .where(eq(messages.externalId, 'sent-wrong'));
    expect(run([]).out).toContain('chats whose last message shows the wrong side: 0');
    expect(run(['--apply', '--keep', keep]).code).toBe(0);
    expect(await message('sent-wrong')).toMatchObject({ isFromMe: true });
    expect((await db.select().from(chats)).filter((chat) => chat.lastMessageFromMe)).toEqual([]);
  });

  test('only a real true in the record counts, not the word "true"', async () => {
    for (const table of [messages, omniEvents])
      await db
        .update(table)
        .set({ rawPayload: sql`jsonb_set(raw_payload, '{key,fromMe}', '"true"')` })
        .where(sql`raw_payload->'key'->>'fromMe' = 'true'`);
    const before = await snapshot();
    expect(run([]).out).toMatch(/messages: 0\n {2}journal entries: 0\n.*wrong side: 0\n/);
    expect(run(['--apply', '--keep', keep]).code).toBe(0);
    expect(await snapshot()).toEqual(before);
  });

  async function manyMessages() {
    const [chat] = await db.select().from(chats).where(eq(chats.externalId, 'elsewhere'));
    if (!chat) throw new Error('missing chat fixture');
    await db.update(chats).set({ channel: 'whatsapp-baileys' }).where(eq(chats.id, chat.id));
    await db.insert(messages).values(
      Array.from({ length: 1200 }, (_, i) => ({
        // They come before every other message, so the first two batches hold nothing else.
        id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        chatId: chat.id,
        externalId: `many-${i}`,
        source: 'sync' as const,
        messageType: 'text' as const,
        platformTimestamp: at(i),
        rawPayload: { key: { fromMe: true } },
      })),
    );
    await db.insert(omniEvents).values(
      Array.from({ length: 1200 }, (_, i) => ({
        externalId: `many-${i}`,
        channel: 'whatsapp-baileys' as const,
        eventType: 'message.received' as const,
        direction: 'inbound' as const,
        rawPayload: { key: { fromMe: true } },
      })),
    );
  }

  test('more rows than one batch are all repaired and all come back', async () => {
    await manyMessages();
    const before = await snapshot();
    expect(run([]).out).toContain('messages: 1205');
    expect(run(['--apply', '--keep', keep]).out).toContain('messages: 1205');
    expect(run([]).out).toMatch(/messages: 0\n {2}journal entries: 0\n/);
    run(['--undo', keep]);
    expect(await snapshot()).toEqual(before);
  });

  test('a full disk stops the repair before anything is changed without its old value', async () => {
    await manyMessages();
    const before = await snapshot();
    // Enough for the first batch, not for the second: the file ends in the middle of a line.
    expect(run(['--apply', '--keep', keep], { maxFileKiB: 200 }).code).not.toBe(0);
    const repaired = (await snapshot()).messages.filter((m) => m.isFromMe).length;
    expect(repaired).toBeGreaterThan(1);
    expect(readFileSync(keep, 'utf8').endsWith('\n')).toBe(false);
    const undone = run(['--undo', keep]);
    expect(undone.err).toBe('');
    expect(undone.code).toBe(0);
    expect(await snapshot()).toEqual(before);
  });

  test('--undo brings the rest back when a person was deleted meanwhile', async () => {
    run(['--apply', '--keep', keep]);
    await db.delete(persons);
    const result = run(['--undo', keep]);
    expect(result.err).toBe('');
    expect(result.out).toContain('without their old sender, deleted since: 4');
    expect(await message('sent-wrong')).toMatchObject({
      isFromMe: false,
      senderPlatformUserId: CONTACT,
      senderPersonId: null,
    });
  });

  test.each([
    ['later', 600],
    ['in the same second', 30],
  ])('a contact who writes %s, at the very moment the repair looks at the chat, still waits', async (_, seconds) => {
    const externalId = `${CONTACT}@s.whatsapp.net`;
    const chat = (await db.select().from(chats).where(eq(chats.externalId, externalId)))[0];
    if (!chat) throw new Error('missing chat fixture');
    let command: ReturnType<typeof Bun.spawn> | undefined;
    // Omni stores the message and moves the chat's time in one transaction; the repair arrives before it commits.
    await db.transaction(async (tx) => {
      await tx.insert(messages).values({
        chatId: chat.id,
        externalId: 'just-now',
        source: 'realtime',
        messageType: 'text',
        platformTimestamp: at(seconds),
      });
      await tx
        .update(chats)
        .set({ lastMessageAt: at(seconds), lastMessageFromMe: false })
        .where(eq(chats.id, chat.id));
      command = Bun.spawn({
        cmd: [process.execPath, script, '--database', named, '--apply', '--keep', keep],
        cwd: folder,
        env: { ...process.env, DATABASE_URL: url },
      });
      for (let waits = false; !waits; await Bun.sleep(20)) {
        if (command.exitCode !== null) throw new Error('the repair did not wait for the message');
        const [row] = await db.execute<{ waits: boolean }>(
          sql`SELECT count(*) > 0 AS waits FROM pg_stat_activity WHERE datname = ${database} AND wait_event_type = 'Lock'`,
        );
        waits = row?.waits === true;
      }
    });
    expect(await command?.exited).toBe(0);
    const after = (await db.select().from(chats).where(eq(chats.id, chat.id)))[0];
    expect(after).toMatchObject({ lastMessageAt: at(seconds), lastMessageFromMe: false });
    expect(await message('sent-wrong')).toMatchObject({ isFromMe: true });
    expect(await message('just-now')).toMatchObject({ isFromMe: false });
  });

  test("the account's edit of an older message does not hide a contact who waits", async () => {
    const chat = (
      await db
        .select()
        .from(chats)
        .where(eq(chats.externalId, `${CONTACT}@s.whatsapp.net`))
    )[0];
    if (!chat) throw new Error('missing chat fixture');
    const row = { chatId: chat.id, source: 'realtime' as const, messageType: 'text' as const };
    await db.insert(messages).values([
      { ...row, externalId: 'question', platformTimestamp: at(600), rawPayload: { key: { fromMe: false } } },
      // How Omni stores a live edit: a row of its own that moves the chat's time, but not its side.
      {
        ...row,
        externalId: 'sent-wrong-edit-1',
        platformTimestamp: at(700),
        isFromMe: true,
        rawPayload: { editedMessageId: 'sent-wrong', isFromMe: true },
      },
    ]);
    await db
      .update(chats)
      .set({ lastMessageAt: at(700) })
      .where(eq(chats.id, chat.id));

    expect(run([]).out).toContain('chats whose last message shows the wrong side: 0');
    expect(run(['--apply', '--keep', keep]).code).toBe(0);
    expect(await message('sent-wrong')).toMatchObject({ isFromMe: true });
    expect((await db.select().from(chats).where(eq(chats.id, chat.id)))[0]).toMatchObject({ lastMessageFromMe: false });
  });

  test('when it and Omni wait for each other, it tries again, and --undo is still exact', async () => {
    const before = await snapshot();
    const chat = before.chats.find((row) => row.externalId === `${CONTACT}@s.whatsapp.net`);
    const target = await message('sent-wrong');
    if (!chat || !target) throw new Error('missing fixtures');
    let command: ReturnType<typeof Bun.spawn> | undefined;
    await db.transaction(async (tx) => {
      // PostgreSQL ends the one that notices first: here always the repair.
      await tx.execute(sql`SET LOCAL deadlock_timeout = '20s'`);
      await tx.update(chats).set({ name: 'changed by Omni' }).where(eq(chats.id, chat.id));
      command = Bun.spawn({
        cmd: [process.execPath, script, '--database', named, '--apply', '--keep', keep],
        cwd: folder,
        env: { ...process.env, DATABASE_URL: url },
      });
      for (let waits = false; !waits; await Bun.sleep(20)) {
        if (command.exitCode !== null) throw new Error('the repair did not wait for the chat');
        const [row] = await db.execute<{ waits: boolean }>(
          sql`SELECT count(*) > 0 AS waits FROM pg_stat_activity WHERE datname = ${database} AND wait_event_type = 'Lock'`,
        );
        waits = row?.waits === true;
      }
      await tx.update(messages).set({ senderDisplayName: 'New name' }).where(eq(messages.id, target.id));
    });
    expect(await command?.exited).toBe(0);
    expect(await message('sent-wrong')).toMatchObject({ isFromMe: true });
    // The file holds the first try too, with the name from before Omni's change.
    expect(run(['--undo', keep]).code).toBe(0);
    expect((await snapshot()).messages).toEqual(
      before.messages.map((row) => (row.id === target.id ? { ...row, senderDisplayName: 'New name' } : row)),
    );
  }, 40_000);

  test('it refuses, and changes nothing, when it cannot keep the old values or does not know the database', async () => {
    const before = await snapshot();
    writeFileSync(keep, 'an earlier repair\n');
    const refused = [
      run(['--apply']),
      run(['--apply', '--keep', keep]),
      run(['--keep', keep]),
      run(['--apply', '--undo', keep]),
      run(['--undo', keep]),
      run(['--undo', '']),
      run(['--apply', '--keep', `${keep}.new`, '--undo', '']),
      run(['--keep', '']),
      run(['--aply']),
    ];
    for (const result of refused) expect(result.code).not.toBe(0);
    // Without an address it must not fall back to a default database.
    const nowhere = run([], { databaseUrl: '' });
    expect(nowhere.code).not.toBe(0);
    expect(nowhere.err).toContain('DATABASE_URL');
    // Bun reads a .env in the current folder: the address counts only when the person names the same database.
    writeFileSync(join(folder, '.env'), `DATABASE_URL=${url}\n`);
    const unnamed = run(['--apply', '--keep', `${keep}.new`], { databaseUrl: '', name: 'localhost:5432/mine' });
    rmSync(join(folder, '.env'));
    expect(unnamed.code).not.toBe(0);
    expect(unnamed.err).toContain(named);
    expect(unnamed.err).not.toContain(new URL(url).password || 'no password in the test address');
    expect(readFileSync(keep, 'utf8')).toBe('an earlier repair\n');
    expect(await snapshot()).toEqual(before);
  });

  test('an incomplete or malformed address is refused before connecting, and never shown', () => {
    for (const databaseUrl of [
      'bob:hunter2@h.invalid/x',
      'postgres://bob:123/hunter2@host.invalid/x',
      'https://bob:hunter2@host.invalid:5432/x',
      'postgres://bob:hunter2@host.invalid/x',
      'postgres://bob:hunter2@host.invalid:5432',
      'postgres://bob:hunter2@host.invalid:5432/',
      'postgres://bob:hunter2@host.invalid:none/x',
      // The driver would go to another database, login, schema or computer than the address seems to name.
      'postgres://bob:hunter2@host.invalid:5432/x?database=other',
      'postgres://bob:hunter2@host.invalid:5432/x?sslmode=disable&user=other',
      'postgres://bob:hunter2@host.invalid:5432/x?host=other.invalid',
      'postgres://bob:hunter2@host.invalid:5432/x?options=-csearch_path%3Dother',
      'postgres://bob:hunter2@other.invalid,x@host.invalid:5432/x',
    ]) {
      const result = run([], { databaseUrl, name: 'host.invalid:5432/x' });
      expect(result.code).not.toBe(0);
      expect(result.err).toContain('postgres://USER:PASSWORD@HOST:PORT/NAME');
      expect(result.out + result.err).not.toMatch(/hunter2|bob/);
    }
  });

  test('an address may ask for or against encryption', () => {
    expect(run([], { databaseUrl: `${url}?sslmode=disable` }).out).toContain('messages: 4');
  });

  test.each(['messages', 'persons'])('it refuses a login that row security hides %s from', async (table) => {
    const password = crypto.randomUUID();
    await db.execute(sql.raw(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}'`));
    await db.execute(sql.raw(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO "${role}"`));
    await db.execute(sql.raw(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`));
    try {
      const result = run([], { databaseUrl: pgRoleUrl(superUrl, database, { name: role, password }) });
      expect(result.code).not.toBe(0);
      expect(result.err).toContain('row security');
      expect(result.out).not.toContain('messages: 0');
    } finally {
      await db.execute(sql.raw(`ALTER TABLE ${table} DISABLE ROW LEVEL SECURITY`));
      await db.execute(sql.raw(`DROP OWNED BY "${role}"`));
      await db.execute(sql.raw(`DROP ROLE "${role}"`));
    }
  });
});
