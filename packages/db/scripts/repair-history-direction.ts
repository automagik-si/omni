#!/usr/bin/env bun
/**
 * Repairs WhatsApp messages that a history sync stored as received although the account sent them (#1901).
 *
 *   export DATABASE_URL=...
 *   bun packages/db/scripts/repair-history-direction.ts --database HOST:PORT/NAME                       counts only
 *   bun packages/db/scripts/repair-history-direction.ts --database HOST:PORT/NAME --apply --keep FILE   repairs
 *   bun packages/db/scripts/repair-history-direction.ts --database HOST:PORT/NAME --undo FILE           goes back
 *
 * `--database` must name the database that DATABASE_URL points to, because Bun also takes the address from a `.env`
 * in the current folder.
 *
 * WhatsApp's own record of the direction is still in `raw_payload.key.fromMe`, so nothing is guessed. Repaired are
 * `messages.is_from_me` and its sender, `omni_events.direction`, and `chats.last_message_from_me` where the chat's last
 * message, and every newer one, is the account's. Everything else stays, `raw_payload` and `updated_at` included.
 *
 * The new sender is the one in WhatsApp's record, which has it in groups. Elsewhere it is empty, as in every message
 * sent through Omni: another account may have been connected then, so today's number would be a guess.
 *
 * FILE must not exist yet. It gets the old values before they change. It holds ids, phone numbers and
 * senders' names, no texts: only its owner can read it; delete it when the repair stands. Undo only the file of the
 * last repair, and undo the file of a stopped repair before another one runs.
 *
 * Run it after the Omni that writes to this database has the fix for new messages. Use a login that sees every
 * tenant: where row security hides rows it refuses, because the count would be wrong.
 */
import { closeSync, fsyncSync, openSync, readFileSync, writeSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { type SQLWrapper, and, asc, eq, gt, gte, inArray, isNotNull, lt, notInArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { type Database, chats, createDbHandle, messages, omniEvents, persons, platformIdentities } from '../src';

/** Rows per transaction, so that a running Omni never waits long. The locks let it go on adding messages. */
const BATCH = 500;

const Sender = z.object({
  senderPlatformUserId: z.string().nullable(),
  senderDisplayName: z.string().nullable(),
  senderPersonId: z.string().uuid().nullable(),
  senderPlatformIdentityId: z.string().uuid().nullable(),
});
const Kept = z.discriminatedUnion('table', [
  z.object({
    table: z.literal('messages'),
    id: z.string().uuid(),
    old: Sender,
    newSender: z.string().nullable(),
    newName: z.string().nullable(),
  }),
  z.object({ table: z.literal('omni_events'), id: z.string().uuid() }),
  z.object({
    table: z.literal('chats'),
    id: z.string().uuid(),
    old: z.boolean().nullable(),
    lastMessageAt: z.coerce.date(),
    /** The account's messages from the last second on that were stored rightly before: they say nothing new to an undo. */
    alreadyMine: z.array(z.string().uuid()),
  }),
]);
type Kept = z.infer<typeof Kept>;
type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

/** WhatsApp's own record says that the account sent it. Only a real `true` counts, as where Omni receives messages. */
const sentByAccount = (rawPayload: SQLWrapper) => sql`${rawPayload}->'key'->'fromMe' = 'true'::jsonb`;

const wrongMessage = and(
  eq(messages.isFromMe, false),
  sentByAccount(messages.rawPayload),
  eq(chats.channel, 'whatsapp-baileys'),
);
const wrongEvent = and(
  eq(omniEvents.eventType, 'message.received'),
  eq(omniEvents.channel, 'whatsapp-baileys'),
  eq(omniEvents.direction, 'inbound'),
  sentByAccount(omniEvents.rawPayload),
);
/** The account's name as WhatsApp put it in the message; without one, the stored name was the contact's. */
const ownName = sql<string | null>`left(${messages.rawPayload}->>'pushName', 255)`;
/** The account as WhatsApp put it in the message, in the form Omni stores: without device and domain. */
const ownSender = sql<
  string | null
>`nullif(left(split_part(split_part(${messages.rawPayload}->'key'->>'participant', '@', 1), ':', 1), 255), '')`;
/**
 * WhatsApp's record says "sent by the account" for the message the chat shows last and for every newer one. Old history
 * could move a chat back in time, so a contact may be waiting behind it. The account's edit of an older message is
 * stored as a row of its own, without that record: it answers nobody, so such a chat stays as it is. Nor does a message
 * that was deleted.
 */
const shownLast = and(
  sql`${chats.lastMessageFromMe} IS NOT TRUE`,
  isNotNull(chats.lastMessageAt),
  sql`(SELECT bool_and(coalesce(${sentByAccount(messages.rawPayload)}, false) AND ${messages.deletedAt} IS NULL)
       FROM ${messages}
       WHERE ${messages.chatId} = ${chats.id} AND ${messages.platformTimestamp} >= ${chats.lastMessageAt})`,
);

const tally = sql<number>`count(*)`.mapWith(Number);

async function count(db: Database) {
  return db.transaction(
    async (tx) => {
      const [m] = await tx
        .select({
          n: tally,
          oldest: sql<string>`min(${messages.platformTimestamp})::date::text`,
          newest: sql<string>`max(${messages.platformTimestamp})::date::text`,
        })
        .from(messages)
        .innerJoin(chats, eq(chats.id, messages.chatId))
        .where(wrongMessage);
      const [e] = await tx.select({ n: tally }).from(omniEvents).where(wrongEvent);
      const [c] = await tx
        .select({ n: tally })
        .from(chats)
        .where(
          and(
            eq(chats.channel, 'whatsapp-baileys'),
            inArray(
              chats.id,
              tx
                .select({ id: messages.chatId })
                .from(messages)
                .where(and(eq(messages.isFromMe, false), sentByAccount(messages.rawPayload))),
            ),
            shownLast,
          ),
        );
      console.log('Sent by the account, but stored as received:');
      console.log(`  messages: ${m?.n ?? 0}${m?.n ? ` (from ${m.oldest} to ${m.newest})` : ''}`);
      console.log(`  journal entries: ${e?.n ?? 0}`);
      console.log(`  chats whose last message shows the wrong side: ${c?.n ?? 0}`);
      console.log('Nothing was changed.');
    },
    { accessMode: 'read only', isolationLevel: 'repeatable read' },
  );
}

/** Repairs one batch of messages with their chats. Old values reach the disk before the commit. */
async function repairMessages(tx: Tx, after: string, keep: (rows: Kept[]) => void) {
  const rows = await tx
    .select({
      id: messages.id,
      chatId: messages.chatId,
      senderPlatformUserId: messages.senderPlatformUserId,
      senderDisplayName: messages.senderDisplayName,
      senderPersonId: messages.senderPersonId,
      senderPlatformIdentityId: messages.senderPlatformIdentityId,
      newName: ownName,
      newSender: ownSender,
    })
    .from(messages)
    .innerJoin(chats, eq(chats.id, messages.chatId))
    .where(and(gt(messages.id, after), wrongMessage))
    .orderBy(asc(messages.id))
    .limit(BATCH)
    .for('no key update', { of: messages });
  if (rows.length === 0) return { last: null, messages: 0, chats: 0 };

  keep(
    rows.map(({ id, chatId: _, newSender, newName, ...old }) => ({ table: 'messages', id, old, newSender, newName })),
  );
  const ids = rows.map((row) => row.id);
  await tx
    .update(messages)
    .set({
      isFromMe: true,
      senderPlatformUserId: ownSender,
      senderDisplayName: ownName,
      senderPersonId: null,
      senderPlatformIdentityId: null,
    })
    .where(inArray(messages.id, ids));

  // Locked first, looked at after: a message that Omni was still storing in one of these chats counts too.
  const inThese = inArray(chats.id, [...new Set(rows.map((row) => row.chatId))]);
  await tx.select({ id: chats.id }).from(chats).where(inThese).orderBy(asc(chats.id)).for('no key update');
  const shown = await tx
    .select({ id: chats.id, old: chats.lastMessageFromMe, lastMessageAt: chats.lastMessageAt })
    .from(chats)
    .where(and(inThese, shownLast));
  const mine = await tx
    .select({ id: messages.id, chatId: messages.chatId })
    .from(messages)
    .innerJoin(chats, eq(chats.id, messages.chatId))
    .where(
      and(
        inArray(
          chats.id,
          shown.map((chat) => chat.id),
        ),
        gte(messages.platformTimestamp, chats.lastMessageAt),
        eq(messages.isFromMe, true),
        notInArray(messages.id, ids),
        // Omni moves a chat to a new message first and turns its side a moment later; such a message is not one of these.
        lt(messages.createdAt, sql`now() - interval '1 minute'`),
      ),
    );
  const kept = shown.flatMap(({ id, old, lastMessageAt }) => {
    const alreadyMine = mine.filter((message) => message.chatId === id).map((message) => message.id);
    return lastMessageAt ? [{ table: 'chats' as const, id, old, lastMessageAt, alreadyMine }] : [];
  });
  if (kept.length > 0) {
    keep(kept);
    const shownIds = kept.map((chat) => chat.id);
    await tx.update(chats).set({ lastMessageFromMe: true }).where(inArray(chats.id, shownIds));
  }
  return { last: rows.at(-1)?.id ?? null, messages: rows.length, chats: kept.length };
}

async function repairEvents(tx: Tx, after: string, keep: (rows: Kept[]) => void) {
  const rows = await tx
    .select({ id: omniEvents.id })
    .from(omniEvents)
    .where(and(gt(omniEvents.id, after), wrongEvent))
    .orderBy(asc(omniEvents.id))
    .limit(BATCH)
    .for('no key update');
  if (rows.length === 0) return { last: null, events: 0 };
  keep(rows.map(({ id }) => ({ table: 'omni_events', id })));
  const ids = rows.map((row) => row.id);
  await tx.update(omniEvents).set({ direction: 'outbound' }).where(inArray(omniEvents.id, ids));
  return { last: rows.at(-1)?.id ?? null, events: rows.length };
}

/** One batch. When it and a running Omni wait for each other, PostgreSQL ends one of the two; the batch starts again. */
async function inBatch<T>(db: Database, work: (tx: Tx) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.transaction(work);
    } catch (error) {
      const { code, cause } = error as { code?: string; cause?: { code?: string } };
      if ((code ?? cause?.code) !== '40P01' || attempt === 10) throw error;
    }
  }
}

async function apply(db: Database, file: string) {
  const handle = openSync(file, 'wx', 0o600);
  const keep = (rows: Kept[]) => {
    const bytes = Buffer.from(rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
    // One write may take only a part, for example on a full disk; the next one then throws, before the commit.
    for (let at = 0; at < bytes.length; ) {
      const written = writeSync(handle, bytes, at);
      if (written <= 0) throw new Error(`Could not write the old values to ${file}.`);
      at += written;
    }
    fsyncSync(handle);
  };
  const done = { messages: 0, events: 0, chats: 0 };
  const start = '00000000-0000-0000-0000-000000000000';
  try {
    for (let after: string | null = start; after; ) {
      const from: string = after;
      const batch = await inBatch(db, (tx) => repairMessages(tx, from, keep));
      done.messages += batch.messages;
      done.chats += batch.chats;
      after = batch.last;
    }
    for (let after: string | null = start; after; ) {
      const from: string = after;
      const batch = await inBatch(db, (tx) => repairEvents(tx, from, keep));
      done.events += batch.events;
      after = batch.last;
    }
  } finally {
    closeSync(handle);
    console.log('Repaired:');
    console.log(`  messages: ${done.messages}`);
    console.log(`  journal entries: ${done.events}`);
    console.log(`  chats: ${done.chats}`);
    console.log(`The old values are in ${file}. Bring them back with --undo.`);
  }
}

/** Puts one kept row back, unless something else changed it after the repair. */
async function putBack(tx: Tx, row: Kept) {
  if (row.table === 'messages')
    return tx
      .update(messages)
      .set({
        isFromMe: false,
        senderPlatformUserId: row.old.senderPlatformUserId,
        senderDisplayName: row.old.senderDisplayName,
        // A person or identity can be deleted since; the rest of the message still comes back.
        senderPersonId: sql`(SELECT id FROM ${persons} WHERE id = ${row.old.senderPersonId})`,
        senderPlatformIdentityId: sql`(SELECT id FROM ${platformIdentities} WHERE id = ${row.old.senderPlatformIdentityId})`,
      })
      .where(
        and(
          eq(messages.id, row.id),
          eq(messages.isFromMe, true),
          sql`${messages.senderPlatformUserId} IS NOT DISTINCT FROM ${row.newSender}`,
          sql`${messages.senderDisplayName} IS NOT DISTINCT FROM ${row.newName}`,
          sql`${messages.senderPersonId} IS NULL`,
          sql`${messages.senderPlatformIdentityId} IS NULL`,
        ),
      )
      .returning({ person: messages.senderPersonId, identity: messages.senderPlatformIdentityId });
  if (row.table === 'chats') {
    // Locked first, looked at after, as in the repair. The account may have written again in the same second.
    await tx.select({ id: chats.id }).from(chats).where(eq(chats.id, row.id)).for('no key update');
    return tx
      .update(chats)
      .set({ lastMessageFromMe: row.old })
      .where(
        and(
          eq(chats.id, row.id),
          eq(chats.lastMessageFromMe, true),
          // The file has milliseconds, the database microseconds.
          sql`date_trunc('milliseconds', ${chats.lastMessageAt}) = ${row.lastMessageAt.toISOString()}::timestamptz`,
          sql`NOT EXISTS (SELECT 1 FROM ${messages} WHERE ${messages.chatId} = ${chats.id}
              AND ${messages.platformTimestamp} >= ${chats.lastMessageAt} AND ${messages.isFromMe}
              AND ${notInArray(messages.id, row.alreadyMine)})`,
        ),
      )
      .returning({ id: chats.id });
  }
  return tx
    .update(omniEvents)
    .set({ direction: 'inbound' })
    .where(and(eq(omniEvents.id, row.id), eq(omniEvents.direction, 'outbound')))
    .returning({ id: omniEvents.id });
}

async function undo(db: Database, file: string) {
  // The whole file is read and checked before the first change. Only a stopped repair leaves a last line without its
  // end, and what that line stood for was never changed.
  const lines = readFileSync(file, 'utf8').split('\n').slice(0, -1);
  // A batch that started again kept its rows twice; the later line holds what the repair really replaced.
  const kept = lines.map((line) => Kept.parse(JSON.parse(line)));
  const latest = [...new Map(kept.map((row) => [`${row.table} ${row.id}`, row])).values()];
  // The chats come last, because what they show depends on their messages.
  const rows = [...latest.filter((row) => row.table !== 'chats'), ...latest.filter((row) => row.table === 'chats')];
  if (rows.length === 0) throw new Error(`${file} holds no old values.`);
  const back = { rows: 0, senderGone: 0 };
  // Stopped halfway, it can simply run again: what is back already is left alone.
  for (let from = 0; from < rows.length; from += BATCH) {
    const batch = await inBatch(db, async (tx) => {
      const done = { rows: 0, senderGone: 0 };
      for (const row of rows.slice(from, from + BATCH)) {
        const [result] = await putBack(tx, row);
        if (!result) continue;
        done.rows++;
        if (row.table !== 'messages' || !('person' in result)) continue;
        const { senderPersonId, senderPlatformIdentityId } = row.old;
        if (result.person !== senderPersonId || result.identity !== senderPlatformIdentityId) done.senderGone++;
      }
      return done;
    });
    back.rows += batch.rows;
    back.senderGone += batch.senderGone;
  }
  console.log(`Brought back: ${back.rows}`);
  console.log(`  without their old sender, deleted since: ${back.senderGone}`);
  console.log(`  left alone, not repaired or changed since: ${rows.length - back.rows}`);
}

/**
 * HOST:PORT/NAME of the address. An address without one of them is refused, because the driver would fill it in from
 * elsewhere; a malformed one too, and it is not shown, because its password can sit anywhere in it. After NAME only
 * `sslmode` may follow: the driver hands everything else to the server, where `database` or `user` replace what the
 * address names. It also looks for the host behind the first "@", so there may be only one.
 */
function targetOf(address: string): string {
  const url = URL.canParse(address) ? new URL(address) : null;
  const target = url ? `${url.host}${url.pathname}` : '';
  if (
    !url ||
    !/^postgres(ql)?:$/.test(url.protocol) ||
    !/^(\[[\da-f:.]+\]|[\w.-]+):\d+\/[\w.-]+$/i.test(target) ||
    [...url.searchParams.keys()].some((key) => key !== 'sslmode') ||
    address.split('@').length > 2
  )
    throw new Error(
      'DATABASE_URL must look like postgres://USER:PASSWORD@HOST:PORT/NAME, with nothing behind it but ?sslmode=.',
    );
  return target;
}

async function main() {
  const { values } = parseArgs({
    options: {
      database: { type: 'string' },
      apply: { type: 'boolean' },
      keep: { type: 'string' },
      undo: { type: 'string' },
    },
    strict: true,
  });
  const { apply: repair = false, keep: keepFile, undo: undoFile } = values;
  const files = [keepFile, undoFile].filter((file) => file !== undefined);
  if (files.includes('') || (repair ? !keepFile || undoFile : keepFile))
    throw new Error(
      'Use no flag to count, --apply --keep FILE to repair, or --undo FILE to bring the old values back.',
    );
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('Set DATABASE_URL to the database you mean. There is no default.');
  const target = targetOf(url);
  if (values.database !== target)
    throw new Error(`DATABASE_URL points to ${target}. If you mean that one, add --database ${target}`);

  const { db, close } = createDbHandle({ url, maxConnections: 1 });
  try {
    const [hidden] = await db.execute<{ hidden: boolean }>(
      sql`SELECT bool_or(row_security_active(name)) AS hidden
          FROM unnest(ARRAY['messages', 'omni_events', 'chats', 'persons', 'platform_identities']) AS name`,
    );
    if (hidden?.hidden !== false)
      throw new Error(
        'This login does not see every row: row security is on for it. Use a login that bypasses row security.',
      );
    if (repair && keepFile) await apply(db, keepFile);
    else if (undoFile) await undo(db, undoFile);
    else await count(db);
  } finally {
    await close();
  }
}

main().catch((error: unknown) => {
  // The driver's own message: Drizzle's wrapper around it repeats the values of the query.
  const reason = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  console.error(reason instanceof Error ? reason.message : String(reason));
  process.exit(1);
});
