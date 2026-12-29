#!/usr/bin/env bun
/**
 * Repairs WhatsApp messages that a history sync stored as received although the account sent them (#1901).
 *
 *   DATABASE_URL=... bun packages/db/scripts/repair-history-direction.ts                       counts, changes nothing
 *   DATABASE_URL=... bun packages/db/scripts/repair-history-direction.ts --apply --keep FILE   repairs
 *   DATABASE_URL=... bun packages/db/scripts/repair-history-direction.ts --undo FILE           brings the old values back
 *
 * WhatsApp's own record of the direction is still in `raw_payload.key.fromMe`, so nothing is guessed. Repaired are
 * `messages.is_from_me` and its sender (the account, no longer the contact), `omni_events.direction`, and
 * `chats.last_message_from_me` where the repaired message is the one the chat shows last. Everything else stays,
 * `raw_payload` and `updated_at` included.
 *
 * FILE must not exist yet. It gets the old values before they change. It holds ids and phone numbers, no texts:
 * only its owner can read it; delete it when the repair stands.
 *
 * Run it after the Omni that writes to this database has the fix for new messages. Use a login that sees every
 * tenant: where row security hides rows it refuses, because the count would be wrong.
 */
import { closeSync, fsyncSync, openSync, readFileSync, writeSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { type SQL, and, asc, eq, gt, inArray, isNotNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { type Database, chats, createDbHandle, instances, messages, omniEvents } from '../src';

const BATCH = 500;

const Sender = z.object({
  senderPlatformUserId: z.string().nullable(),
  senderPersonId: z.string().uuid().nullable(),
  senderPlatformIdentityId: z.string().uuid().nullable(),
});
const Kept = z.discriminatedUnion('table', [
  z.object({ table: z.literal('messages'), id: z.string().uuid(), old: Sender, newSender: z.string().nullable() }),
  z.object({ table: z.literal('omni_events'), id: z.string().uuid() }),
  z.object({
    table: z.literal('chats'),
    id: z.string().uuid(),
    old: z.boolean().nullable(),
    lastMessageAt: z.coerce.date(),
  }),
]);
type Kept = z.infer<typeof Kept>;
type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

const wrongMessage = and(
  eq(messages.isFromMe, false),
  sql`${messages.rawPayload}->'key'->>'fromMe' = 'true'`,
  eq(chats.channel, 'whatsapp-baileys'),
);
const wrongEvent = and(
  eq(omniEvents.eventType, 'message.received'),
  eq(omniEvents.channel, 'whatsapp-baileys'),
  eq(omniEvents.direction, 'inbound'),
  sql`${omniEvents.rawPayload}->'key'->>'fromMe' = 'true'`,
);
/** The chat shows a message of that second as its last one, and `mine` holds for every message of that second. */
const shownLast = (mine: SQL) =>
  and(
    sql`${chats.lastMessageFromMe} IS NOT TRUE`,
    isNotNull(chats.lastMessageAt),
    sql`(SELECT bool_and(${mine}) FROM ${messages}
         WHERE ${messages.chatId} = ${chats.id} AND ${messages.platformTimestamp} = ${chats.lastMessageAt})`,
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
                .where(and(eq(messages.isFromMe, false), sql`${messages.rawPayload}->'key'->>'fromMe' = 'true'`)),
            ),
            shownLast(sql`${messages.isFromMe} OR coalesce(${messages.rawPayload}->'key'->>'fromMe' = 'true', false)`),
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
      senderPersonId: messages.senderPersonId,
      senderPlatformIdentityId: messages.senderPlatformIdentityId,
      newSender: sql<string | null>`split_part(split_part(${instances.ownerIdentifier}, '@', 1), ':', 1)`,
    })
    .from(messages)
    .innerJoin(chats, eq(chats.id, messages.chatId))
    .leftJoin(instances, eq(instances.id, chats.instanceId))
    .where(and(gt(messages.id, after), wrongMessage))
    .orderBy(asc(messages.id))
    .limit(BATCH)
    .for('update', { of: messages });
  if (rows.length === 0) return { last: null, messages: 0, chats: 0 };

  keep(rows.map(({ id, chatId: _, newSender, ...old }) => ({ table: 'messages', id, old, newSender })));
  for (const newSender of new Set(rows.map((row) => row.newSender))) {
    const ids = rows.filter((row) => row.newSender === newSender).map((row) => row.id);
    await tx
      .update(messages)
      .set({ isFromMe: true, senderPlatformUserId: newSender, senderPersonId: null, senderPlatformIdentityId: null })
      .where(inArray(messages.id, ids));
  }

  const shown = await tx
    .select({ id: chats.id, old: chats.lastMessageFromMe, lastMessageAt: chats.lastMessageAt })
    .from(chats)
    .where(and(inArray(chats.id, [...new Set(rows.map((row) => row.chatId))]), shownLast(sql`${messages.isFromMe}`)))
    .for('update');
  const kept = shown.flatMap(({ id, old, lastMessageAt }) =>
    lastMessageAt ? [{ table: 'chats' as const, id, old, lastMessageAt }] : [],
  );
  if (kept.length > 0) {
    keep(kept);
    const ids = kept.map((chat) => chat.id);
    await tx.update(chats).set({ lastMessageFromMe: true }).where(inArray(chats.id, ids));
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
    .for('update');
  if (rows.length === 0) return { last: null, events: 0 };
  keep(rows.map(({ id }) => ({ table: 'omni_events', id })));
  const ids = rows.map((row) => row.id);
  await tx.update(omniEvents).set({ direction: 'outbound' }).where(inArray(omniEvents.id, ids));
  return { last: rows.at(-1)?.id ?? null, events: rows.length };
}

async function apply(db: Database, file: string) {
  const handle = openSync(file, 'wx', 0o600);
  const keep = (rows: Kept[]) => {
    writeSync(handle, rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
    fsyncSync(handle);
  };
  const done = { messages: 0, events: 0, chats: 0 };
  const start = '00000000-0000-0000-0000-000000000000';
  try {
    for (let after: string | null = start; after; ) {
      const from: string = after;
      const batch = await db.transaction((tx) => repairMessages(tx, from, keep));
      done.messages += batch.messages;
      done.chats += batch.chats;
      after = batch.last;
    }
    for (let after: string | null = start; after; ) {
      const from: string = after;
      const batch = await db.transaction((tx) => repairEvents(tx, from, keep));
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
function putBack(tx: Tx, row: Kept) {
  if (row.table === 'messages')
    return tx
      .update(messages)
      .set({ isFromMe: false, ...row.old })
      .where(
        and(
          eq(messages.id, row.id),
          eq(messages.isFromMe, true),
          sql`${messages.senderPlatformUserId} IS NOT DISTINCT FROM ${row.newSender}`,
          sql`${messages.senderPersonId} IS NULL`,
          sql`${messages.senderPlatformIdentityId} IS NULL`,
        ),
      )
      .returning({ id: messages.id });
  if (row.table === 'chats')
    return tx
      .update(chats)
      .set({ lastMessageFromMe: row.old })
      .where(and(eq(chats.id, row.id), eq(chats.lastMessageFromMe, true), eq(chats.lastMessageAt, row.lastMessageAt)))
      .returning({ id: chats.id });
  return tx
    .update(omniEvents)
    .set({ direction: 'inbound' })
    .where(and(eq(omniEvents.id, row.id), eq(omniEvents.direction, 'outbound')))
    .returning({ id: omniEvents.id });
}

async function undo(db: Database, file: string) {
  // The whole file is read and checked before the first change.
  const rows = readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => Kept.parse(JSON.parse(line)));
  const back = await db.transaction(async (tx) => {
    let n = 0;
    for (const row of rows) n += (await putBack(tx, row)).length;
    return n;
  });
  console.log(`Brought back: ${back}`);
  console.log(`  left alone, changed since: ${rows.length - back}`);
}

async function main() {
  const { values } = parseArgs({
    options: { apply: { type: 'boolean' }, keep: { type: 'string' }, undo: { type: 'string' } },
    strict: true,
  });
  if (values.apply ? !values.keep || values.undo : values.keep)
    throw new Error(
      'Use no flag to count, --apply --keep FILE to repair, or --undo FILE to bring the old values back.',
    );
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('Set DATABASE_URL to the database you mean. There is no default.');

  const { db, close } = createDbHandle({ url, maxConnections: 1 });
  try {
    const [hidden] = await db.execute<{ hidden: boolean }>(
      sql`SELECT row_security_active('messages') OR row_security_active('omni_events') OR row_security_active('chats') AS hidden`,
    );
    if (hidden?.hidden !== false)
      throw new Error(
        'This login does not see every message: row security is on for it. Use the owner of the database.',
      );
    if (values.apply && values.keep) await apply(db, values.keep);
    else if (values.undo) await undo(db, values.undo);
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
