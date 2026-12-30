/**
 * The history repair (packages/db/scripts/repair-history-direction.ts, #1901) and its undo, while Omni writes.
 *
 * Omni's REAL message consumer works on the same chats and the same messages: live messages both ways, answers sent
 * through Omni, edits of messages under repair, and a history sync. Nothing may be lost, turned round or refused.
 *
 * Set `OMNI_G4_POSTGRES_URL` to a DISPOSABLE superuser URL; `scripts/pg-gate.ts` does that for you.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EventBus } from '@omni/core';
import { type Database, chats, createDbHandle, instances, messages } from '@omni/db';
import { pgRoleUrl, provisionMigratedDatabase } from '@omni/db/pg-migrated-template';
import { dropDatabaseOrThrow } from '@omni/db/pg-testing';
import { sql } from 'drizzle-orm';
import { setupMessagePersistence } from '../plugins/message-persistence';
import { type Services, createServices } from '../services';

const superUrl = process.env.OMNI_G4_POSTGRES_URL ?? '';
const maybe = superUrl ? describe : describe.skip;
const psqlBin = process.env.OMNI_G4_PSQL_BIN ?? 'psql';
const script = new URL('../../../db/scripts/repair-history-direction.ts', import.meta.url).pathname;

/** Busy chats get everything; in a quiet one the contact writes once, during the repair, and then waits. */
const BUSY = 20;
const QUIET = 40;
const CHATS = BUSY + QUIET;
const OLD = 24_000;
const START = 1_765_000_000;
const jid = (chat: number) => `55119${String(chat).padStart(8, '0')}@s.whatsapp.net`;

type Handler = (event: unknown) => Promise<void>;

maybe('history repair while Omni writes (real PostgreSQL)', () => {
  const database = `omni_repair_race_${crypto.randomUUID().replaceAll('-', '')}`;
  const url = superUrl ? pgRoleUrl(superUrl, database) : '';
  const folder = mkdtempSync(join(tmpdir(), 'omni-repair-race-'));
  const handlers = new Map<string, Handler>();
  let db: Database;
  let services: Services;
  let close: () => Promise<void> = async () => {};
  let instanceId: string;
  /** What Omni was told while the command ran: by message, its direction; by old message, its new text. */
  const told = new Map<string, boolean>();
  const edited = new Map<string, string>();
  /** The quiet chats whose contact wrote and waits. */
  const waiting = new Set<string>();
  let serial = 0;

  beforeAll(async () => {
    provisionMigratedDatabase({ superUrl, psqlBin }, database);
    const handle = createDbHandle({ url, maxConnections: 10 });
    db = handle.db;
    close = handle.close;
    const [line] = await db
      .insert(instances)
      .values({ name: 'race', channel: 'whatsapp-baileys', ownerIdentifier: '5511900000000@s.whatsapp.net' })
      .returning();
    if (!line) throw new Error('missing instance fixture');
    instanceId = line.id;
    await db.insert(chats).values(
      Array.from({ length: CHATS }, (_, chat) => ({
        instanceId,
        externalId: jid(chat),
        canonicalId: jid(chat),
        channel: 'whatsapp-baileys' as const,
        chatType: 'dm' as const,
        lastMessageAt: new Date((START + OLD) * 1000),
        lastMessageFromMe: false,
      })),
    );
    // Every second old message was sent by the account and stored as received.
    await db.execute(sql`
      INSERT INTO messages (chat_id, external_id, source, message_type, text_content, platform_timestamp,
                            sender_platform_user_id, is_from_me, raw_payload)
      SELECT c.id, 'old-' || n, 'sync', 'text', 'old ' || n, to_timestamp(${START}::int + n),
             'contact', false, jsonb_build_object('key', jsonb_build_object('fromMe', n % 2 = 0))
      FROM generate_series(1, ${OLD}::int) n
      JOIN (SELECT id, row_number() OVER (ORDER BY external_id) - 1 AS i FROM chats) c ON c.i = ((n + 1) / 2) % ${CHATS}::int`);
    // Every chat shows a message of the account as the contact's.
    await db.execute(sql`
      UPDATE chats SET last_message_at = (SELECT max(platform_timestamp) FROM messages WHERE chat_id = chats.id)`);

    services = createServices(db, null);
    await setupMessagePersistence(
      {
        subscribe: async (type: string, handler: Handler) => {
          handlers.set(type, handler);
        },
        subscribePattern: async () => undefined,
        publish: async () => undefined,
      } as unknown as EventBus,
      services,
    );
  }, 180_000);

  afterAll(async () => {
    await close();
    dropDatabaseOrThrow({ superUrl, psqlBin }, database);
    rmSync(folder, { recursive: true, force: true });
  });

  const fire = (type: string, payload: Record<string, unknown>, ingestMode = 'realtime') =>
    (handlers.get(type) as Handler)({
      id: crypto.randomUUID(),
      type,
      timestamp: (START + OLD + serial) * 1000,
      payload,
      metadata: { correlationId: 'race', instanceId, channelType: 'whatsapp-baileys', ingestMode },
    });

  /** One step of one writer: the kinds take turns, on every chat. */
  async function write() {
    const n = ++serial;
    const quiet = BUSY + n / 6;
    if (Number.isInteger(quiet) && quiet < CHATS) {
      waiting.add(jid(quiet));
      await receive(`told-${n}`, jid(quiet), false, START + OLD + n);
      // Then the account edits an older message there, which answers nobody.
      const target = `old-${2 * quiet}`;
      const text = `edited ${n}`;
      await fire('message.received', {
        externalId: `${target}-edit-${n}`,
        chatId: jid(quiet),
        from: '5511900000000',
        content: { type: 'edit', text },
        rawPayload: { editedMessageId: target, isFromMe: true, messageTimestamp: START + OLD + n + 1 },
      });
      told.set(`${target}-edit-${n}`, true);
      edited.set(target, text);
      return;
    }
    const chatId = jid(n % BUSY);
    const id = `told-${n}`;
    const kind = Math.floor(n / BUSY) % 5;
    if (kind === 0) {
      const target = `old-${1001 + ((n * 7919) % (OLD - 1000))}`;
      const row = await db.query.messages.findFirst({ where: (m, { eq }) => eq(m.externalId, target) });
      if (!row) throw new Error(`missing ${target}`);
      await services.messages.recordEdit(row.id, `edited ${n}`, new Date());
      edited.set(target, `edited ${n}`);
      return;
    }
    if (kind === 1) {
      await fire('message.sent', { externalId: id, chatId, to: chatId, content: { type: 'text', text: id } });
      told.set(id, true);
      return;
    }
    const isFromMe = kind === 2 || (kind === 4 && n % 3 === 0);
    // A history sync brings messages from before the live ones, backwards.
    const history = kind === 4;
    await receive(id, chatId, isFromMe, history ? START + OLD - n : START + OLD + n, history);
  }

  async function receive(id: string, chatId: string, isFromMe: boolean, messageTimestamp: number, history = false) {
    await fire(
      'message.received',
      {
        externalId: id,
        chatId,
        from: isFromMe ? '5511900000000' : chatId,
        content: { type: 'text', text: id },
        rawPayload: { isFromMe, key: { id, remoteJid: chatId, fromMe: isFromMe }, messageTimestamp },
      },
      history ? 'history-sync' : 'realtime',
    );
    told.set(id, isFromMe);
  }

  /** Runs the command while four writers write; returns what it said and how many writes fell into its run. */
  async function runWhileWriting(...args: string[]) {
    const target = `${new URL(url).host}/${database}`;
    const command = Bun.spawn({
      cmd: [process.execPath, script, '--database', target, ...args],
      cwd: folder,
      env: { ...process.env, DATABASE_URL: url },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const before = serial;
    let running = true;
    const writers = Array.from({ length: 4 }, async () => {
      while (running) await write();
    });
    const code = await command.exited;
    running = false;
    await Promise.all(writers);
    const said = {
      code,
      out: await new Response(command.stdout).text(),
      err: await new Response(command.stderr).text(),
    };
    // The chat's last message is updated after the event is done.
    await Bun.sleep(2000);
    return { ...said, writes: serial - before };
  }

  async function checkWhatOmniWasTold() {
    const rows = await db.select().from(messages);
    const byId = new Map(rows.map((row) => [row.externalId, row]));
    expect(rows).toHaveLength(OLD + told.size);
    const wrong = [...told].filter(([id, isFromMe]) => byId.get(id)?.isFromMe !== isFromMe).map(([id]) => id);
    expect(wrong).toEqual([]);
    const lostEdits = [...edited].filter(([id, text]) => byId.get(id)?.textContent !== text).map(([id]) => id);
    expect(lostEdits).toEqual([]);
    return rows;
  }

  /** Nobody who waits for an answer is hidden; every other chat shows the side of its last message. */
  async function checkChatSides(rows: Awaited<ReturnType<typeof checkWhatOmniWasTold>>) {
    for (const chat of await db.select().from(chats)) {
      const shown = rows.filter(
        (row) => row.chatId === chat.id && row.platformTimestamp.getTime() === chat.lastMessageAt?.getTime(),
      );
      if (waiting.has(chat.externalId))
        expect([chat.externalId, chat.lastMessageFromMe]).toEqual([chat.externalId, false]);
      else if (shown.length > 0) expect(shown.map((row) => row.isFromMe)).toContain(chat.lastMessageFromMe ?? false);
    }
  }

  test('the repair, and then its undo, leave everything Omni writes meanwhile as it is', async () => {
    const keep = join(folder, 'old-values.jsonl');
    const applied = await runWhileWriting('--apply', '--keep', keep);
    expect(applied.err).toBe('');
    expect(applied.code).toBe(0);
    expect(applied.out).toContain(`messages: ${OLD / 2}`);
    expect(applied.writes).toBeGreaterThan(100);

    const repaired = await checkWhatOmniWasTold();
    const turned = repaired.filter(
      (row) => /^old-\d+$/.test(row.externalId) && row.isFromMe !== (Number(row.externalId.slice(4)) % 2 === 0),
    );
    expect(turned).toEqual([]);
    await checkChatSides(repaired);

    const undone = await runWhileWriting('--undo', keep);
    expect(undone.err).toBe('');
    expect(undone.code).toBe(0);
    expect(undone.writes).toBeGreaterThan(100);
    const rows = await checkWhatOmniWasTold();
    await checkChatSides(rows);
    const back = rows.filter((row) => /^old-\d+$/.test(row.externalId));
    expect(back.filter((row) => row.isFromMe || row.senderPlatformUserId !== 'contact')).toEqual([]);
  }, 120_000);
});
