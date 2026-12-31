import { Database as SQLite } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { type Database, type MessageSource, chats } from '@omni/db';
import { type SQL, getTableColumns, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { MessageService } from '../messages';

// Execute the service's actual summary expressions against disposable rows.
// PostgreSQL coverage lives in message-count-accuracy-postgres.test.ts.
function fixture(channel = 'whatsapp-baileys') {
  const sqlite = new SQLite(':memory:');
  sqlite.exec(
    'create table chats (id text, channel text, last_message_at text, last_message_preview text, last_message_from_me integer, message_count integer, updated_at text)',
  );
  sqlite.query("insert into chats values ('chat', ?, null, null, null, 0, null)").run(channel);
  const db = {
    transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(db as unknown as Database),
    insert: () => ({ values: (row: unknown) => ({ returning: async () => [row] }) }),
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: async (condition: SQL) => {
          const columns = getTableColumns(chats);
          const assignments = Object.entries(values).map(
            ([key, value]) => sql`${sql.identifier(columns[key as keyof typeof columns].name)} = ${value}`,
          );
          const query = new PgDialect().sqlToQuery(
            sql`update ${chats} set ${sql.join(assignments, sql`, `)} where ${condition}`,
          );
          const params = query.params.map((value) => (value instanceof Date ? value.toISOString() : value));
          sqlite.query(query.sql).run(...(params as (string | number | null)[]));
        },
      }),
    }),
  };
  let id = 0;
  return {
    sqlite,
    create: (source: MessageSource, at: string, text: string, isFromMe = false) =>
      new MessageService(db as unknown as Database, null).create({
        chatId: 'chat',
        externalId: String(++id),
        source,
        messageType: 'text',
        textContent: text,
        platformTimestamp: new Date(at),
        isFromMe,
      }),
    summary: () =>
      sqlite
        .query(
          'select last_message_at as at, last_message_preview as preview, last_message_from_me as mine, message_count as count from chats',
        )
        .get(),
  };
}

describe('history message chat summaries', () => {
  test('backward history preserves the newer summary and increments every message count; live behavior stays unchanged', async () => {
    const f = fixture();
    try {
      await f.create('realtime', '2026-02-01', 'newest');
      // A live message writes its direction in a second step (`updateLastMessage`).
      f.sqlite.exec('update chats set last_message_from_me = 0');
      await f.create('sync', '2026-01-15', 'older', true);
      await f.create('sync', '2026-01-01', 'oldest');
      expect(f.summary()).toEqual({ at: '2026-02-01T00:00:00.000Z', preview: 'newest', mine: 0, count: 3 });
      await f.create('sync', '2026-02-01', 'equal timestamp');
      expect(f.summary()).toEqual({ at: '2026-02-01T00:00:00.000Z', preview: 'newest', mine: 0, count: 4 });
      await f.create('realtime', '2026-01-20', 'live arrival');
      expect(f.summary()).toEqual({ at: '2026-01-20T00:00:00.000Z', preview: 'live arrival', mine: 0, count: 5 });
    } finally {
      f.sqlite.close();
    }
  });
  test('of a sent and a received message in the same second the received one shows, in whatever order they come', async () => {
    for (const order of [
      [true, false],
      [false, true],
    ]) {
      const f = fixture();
      try {
        for (const mine of order) await f.create('sync', '2026-01-01', mine ? 'sent' : 'received', mine);
        expect(f.summary()).toEqual({ at: '2026-01-01T00:00:00.000Z', preview: 'received', mine: 0, count: 2 });
      } finally {
        f.sqlite.close();
      }
    }
  });
  // Omni stamps what it sends with milliseconds; an older version's sync job left the direction of a chat unknown.
  test.each([
    ['2026-01-01T00:00:00.350Z', 1, 'received'],
    ['2026-01-01T00:00:00.000Z', null, 'received'],
    ['2026-01-01T00:00:01.000Z', 1, 'before'],
    ['2026-01-01T00:00:00.350Z', 0, 'before'],
  ])(
    'a received message of second 0 against a last message at %s with direction %p: %s shows',
    async (at, mine, shows) => {
      const f = fixture();
      try {
        f.sqlite
          .query("update chats set last_message_at = ?, last_message_preview = 'before', last_message_from_me = ?")
          .run(at, mine);
        await f.create('sync', '2026-01-01', 'received');
        expect(f.summary()).toMatchObject({ preview: shows, mine: shows === 'received' ? 0 : mine });
      } finally {
        f.sqlite.close();
      }
    },
  );
  test.each([
    ['discord', '2026-01-01T00:00:00.000Z', 1],
    ['discord', '2026-01-01T00:00:00.000Z', null],
    ['whatsapp-baileys', '2025-12-31T23:59:59.900Z', 1],
    ['whatsapp-business', '2026-01-01T00:00:00.500Z', null],
  ])('on %s a time with milliseconds says which message is newer (%s, direction %p)', async (channel, at, mine) => {
    const f = fixture(channel);
    try {
      f.sqlite
        .query("update chats set last_message_at = ?, last_message_preview = 'newer', last_message_from_me = ?")
        .run('2026-01-01T00:00:00.850Z', mine);
      await f.create('sync', at, 'older');
      expect(f.summary()).toEqual({ at: '2026-01-01T00:00:00.850Z', preview: 'newer', mine, count: 1 });
    } finally {
      f.sqlite.close();
    }
  });
  test('history initializes an empty summary and advances time, text and direction for a newer message', async () => {
    const f = fixture();
    try {
      await f.create('sync', '2026-01-01', 'first');
      expect(f.summary()).toEqual({ at: '2026-01-01T00:00:00.000Z', preview: 'first', mine: 0, count: 1 });
      await f.create('sync', '2026-02-01', 'later', true);
      expect(f.summary()).toEqual({ at: '2026-02-01T00:00:00.000Z', preview: 'later', mine: 1, count: 2 });
    } finally {
      f.sqlite.close();
    }
  });
});
