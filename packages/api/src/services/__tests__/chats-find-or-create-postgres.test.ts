/** Concurrent chats.findOrCreate for the same chat must not raise a unique violation. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { type Database, chats, createDbHandle, instances } from '@omni/db';
import { pgRoleUrl, provisionMigratedDatabase } from '@omni/db/pg-migrated-template';
import { dropDatabaseOrThrow } from '@omni/db/pg-testing';
import { eq, sql } from 'drizzle-orm';
import { ChatService } from '../chats';

const superUrl = process.env.OMNI_G4_POSTGRES_URL ?? '';
const postgresDescribe = superUrl ? describe : describe.skip;
const psqlBin = process.env.OMNI_G4_PSQL_BIN ?? 'psql';

postgresDescribe('chats.findOrCreate under concurrent creation (real PostgreSQL)', () => {
  const dbName = `omni_chat_create_${crypto.randomUUID().replaceAll('-', '')}`;
  const previous = {
    OMNI_MULTITENANCY_ENABLED: process.env.OMNI_MULTITENANCY_ENABLED,
    OMNI_DB_ENFORCEMENT: process.env.OMNI_DB_ENFORCEMENT,
  };
  const closers: Array<() => Promise<void>> = [];
  let db: Database;
  let instanceId: string;

  beforeAll(async () => {
    process.env.OMNI_MULTITENANCY_ENABLED = 'false';
    process.env.OMNI_DB_ENFORCEMENT = 'false';
    provisionMigratedDatabase({ superUrl, psqlBin }, dbName);
    const admin = createDbHandle({ url: pgRoleUrl(superUrl, dbName) });
    closers.push(() => admin.close());
    db = admin.db;
    const [instance] = await db
      .insert(instances)
      .values({ name: crypto.randomUUID(), channel: 'whatsapp-baileys' })
      .returning();
    instanceId = instance!.id;
  }, 180_000);

  afterAll(async () => {
    try {
      for (const close of closers.reverse()) await close();
      dropDatabaseOrThrow({ superUrl, psqlBin }, dbName);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test('two lanes creating the same chat at once get one row and no error', async () => {
    // Separate pools, so the two inserts really race on the unique index.
    const services = [0, 1].map(() => {
      const handle = createDbHandle({ url: pgRoleUrl(superUrl, dbName) });
      closers.push(() => handle.close());
      return new ChatService(handle.db, null);
    });

    for (let round = 0; round < 20; round++) {
      const externalId = `${round}@s.whatsapp.net`;
      const results = await Promise.all(
        services.map((service) =>
          service.findOrCreate(instanceId, externalId, { channel: 'whatsapp-baileys', chatType: 'dm' }),
        ),
      );
      expect(results[0]!.chat.id).toBe(results[1]!.chat.id);
      expect(results.filter((r) => r.created).length).toBe(1);
      const rows = await db.select().from(chats).where(eq(chats.externalId, externalId));
      expect(rows.length).toBe(1);
    }
  });

  test('two addresses of one chat created at once get one row through the canonical id', async () => {
    const services = [0, 1].map(() => {
      const handle = createDbHandle({ url: pgRoleUrl(superUrl, dbName) });
      closers.push(() => handle.close());
      return new ChatService(handle.db, null);
    });

    for (let round = 0; round < 20; round++) {
      const canonicalId = `canon-${round}`;
      const addresses = [`9${round}00@lid`, `9${round}00@s.whatsapp.net`];
      const results = await Promise.all(
        services.map((service, i) =>
          service.findOrCreate(instanceId, addresses[i]!, { channel: 'whatsapp-baileys', chatType: 'dm', canonicalId }),
        ),
      );
      expect(results[0]!.chat.id).toBe(results[1]!.chat.id);
      const rows = await db.select().from(chats).where(eq(chats.canonicalId, canonicalId));
      expect(rows.length).toBe(1);
    }
  });
  test('a canonical conflict inside a transaction leaves the transaction usable', async () => {
    // A unique violation aborts the enclosing transaction, so catching it and
    // retrying cannot work there. ON CONFLICT DO NOTHING raises no violation.
    const handles = [0, 1].map(() => {
      const handle = createDbHandle({ url: pgRoleUrl(superUrl, dbName) });
      closers.push(() => handle.close());
      return handle.db;
    });

    for (let round = 0; round < 10; round++) {
      const canonicalId = `canon-tx-${round}`;
      const addresses = [`8${round}00@lid`, `8${round}00@s.whatsapp.net`];
      const results = await Promise.all(
        handles.map((handle, i) =>
          handle.transaction(async (tx) => {
            const service = new ChatService(tx as unknown as Database, null);
            const result = await service.findOrCreate(instanceId, addresses[i]!, {
              channel: 'whatsapp-baileys',
              chatType: 'dm',
              canonicalId,
            });
            await tx.execute(sql`select 1`);
            return result;
          }),
        ),
      );
      expect(results[0]!.chat.id).toBe(results[1]!.chat.id);
      const rows = await db.select().from(chats).where(eq(chats.canonicalId, canonicalId));
      expect(rows.length).toBe(1);
    }
  });
});
