/**
 * Real-PostgreSQL proof for the `platform_identities` contacts cursor (omni-F7).
 *
 * `listIdentitiesByInstance` orders by (created_at DESC, id DESC) and seeks with a
 * row comparison on the exact microsecond `created_at` PostgreSQL stores. The
 * fixture mixes equal timestamps (ties broken by id) with timestamps that differ
 * only below the millisecond — the rows a JS `Date` (millisecond) cursor skips —
 * and walks every page size from 1 to the full set: each walk must return every
 * row exactly once, in order. A legacy ISO cursor still works, and malformed or
 * non-UUID cursors are rejected before reaching SQL.
 *
 * Opt-in on OMNI_G4_POSTGRES_URL like the other G4 suites; `make test-pg-gate`
 * discovers this `*-postgres.test.ts` file and never lets it skip.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ValidationError } from '@omni/core';
import type { Database } from '@omni/db';
import { instances } from '@omni/db';
import { sql } from 'drizzle-orm';
import { PersonService, decodeIdentityCursor } from '../services/persons';
import { createMigratedTestDatabase } from './fixtures/pg-clone';

const superUrl = process.env.OMNI_G4_POSTGRES_URL ?? '';
const postgresDescribe = superUrl ? describe : describe.skip;
const psqlBin = process.env.OMNI_G4_PSQL_BIN ?? 'psql';

/** Sub-millisecond and equal timestamps; ids chosen so ties need the id tie-break. */
const FIXTURE: Array<{ id: string; createdAt: string }> = [
  { id: 'aaaaaaaa-0000-4000-8000-000000000003', createdAt: '2026-11-20 12:00:00.123456+00' },
  { id: 'aaaaaaaa-0000-4000-8000-000000000002', createdAt: '2026-11-20 12:00:00.123456+00' },
  { id: 'aaaaaaaa-0000-4000-8000-000000000001', createdAt: '2026-11-20 12:00:00.123456+00' },
  { id: 'aaaaaaaa-0000-4000-8000-000000000009', createdAt: '2026-11-20 12:00:00.123400+00' },
  { id: 'aaaaaaaa-0000-4000-8000-000000000008', createdAt: '2026-11-20 12:00:00.123001+00' },
  { id: 'aaaaaaaa-0000-4000-8000-000000000007', createdAt: '2026-11-20 12:00:00.123000+00' },
  { id: 'aaaaaaaa-0000-4000-8000-000000000006', createdAt: '2026-11-20 12:00:00.122999+00' },
  { id: 'aaaaaaaa-0000-4000-8000-000000000005', createdAt: '2026-11-20 11:59:59.000001+00' },
  { id: 'aaaaaaaa-0000-4000-8000-000000000004', createdAt: '2026-11-20 11:59:59.000001+00' },
];

postgresDescribe('listIdentitiesByInstance cursor (real PostgreSQL)', () => {
  const clone = createMigratedTestDatabase({ superUrl, psqlBin });
  let db: Database;
  let instanceId: string;
  let service: PersonService;

  beforeAll(async () => {
    db = clone.setup();
    const [instance] = await db
      .insert(instances)
      .values({ name: `contacts-cursor-${Date.now()}`, channel: 'whatsapp-baileys' as const })
      .returning();
    if (!instance) throw new Error('instance insert failed');
    instanceId = instance.id;
    for (const [index, row] of FIXTURE.entries()) {
      await db.execute(sql`
        INSERT INTO platform_identities (id, channel, instance_id, platform_user_id, platform_username, created_at)
        VALUES (${row.id}::uuid, 'whatsapp-baileys', ${instanceId}::uuid, ${`user-${index}`}, ${`User ${index}`}, ${row.createdAt}::timestamptz)
      `);
    }
    service = new PersonService(db, null);
  }, 60_000); // a cold migrated-template clone can exceed the 5 s default when run alone

  afterAll(() => clone.teardown());

  test('every page size walks all rows exactly once in (created_at DESC, id DESC) order', async () => {
    const expected = FIXTURE.map((row) => row.id); // fixture is already in the expected order
    for (let limit = 1; limit <= FIXTURE.length; limit += 1) {
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await service.listIdentitiesByInstance(instanceId, { limit, cursor });
        seen.push(...page.items.map((item) => item.id));
        expect(page.hasMore).toBe(page.cursor !== undefined);
        cursor = page.cursor;
        pages += 1;
        expect(pages).toBeLessThanOrEqual(FIXTURE.length + 1);
      } while (cursor);
      expect({ limit, seen }).toEqual({ limit, seen: expected });
    }
  });

  test('the cursor carries the microsecond created_at PostgreSQL stores', async () => {
    const page = await service.listIdentitiesByInstance(instanceId, { limit: 4 });
    expect(decodeIdentityCursor(page.cursor as string)).toEqual({
      kind: 'composite',
      createdAt: '2026-11-20T12:00:00.123400Z',
      id: 'aaaaaaaa-0000-4000-8000-000000000009',
    });
  });

  test('a legacy ISO cursor continues strictly before that instant', async () => {
    const page = await service.listIdentitiesByInstance(instanceId, { limit: 50, cursor: '2026-11-20T12:00:00.123Z' });
    expect(page.items.map((item) => item.id)).toEqual([
      'aaaaaaaa-0000-4000-8000-000000000006',
      'aaaaaaaa-0000-4000-8000-000000000005',
      'aaaaaaaa-0000-4000-8000-000000000004',
    ]);
  });

  test('legacy ISO cursors at the edge of the accepted offsets are served, not 500', async () => {
    for (const cursor of ['2026-11-20T12:00:00+15:59', '2026-11-20T12:00:00-15:59', '0001-01-01T00:00:00+15:59']) {
      const page = await service.listIdentitiesByInstance(instanceId, { limit: 50, cursor });
      expect(Array.isArray(page.items)).toBe(true);
    }
  });

  test('a legacy ISO cursor keeps sub-millisecond precision (PostgreSQL parses the text)', async () => {
    const page = await service.listIdentitiesByInstance(instanceId, {
      limit: 50,
      cursor: '2026-11-20T12:00:00.123001Z',
    });
    expect(page.items.map((item) => item.id)).toEqual([
      'aaaaaaaa-0000-4000-8000-000000000007',
      'aaaaaaaa-0000-4000-8000-000000000006',
      'aaaaaaaa-0000-4000-8000-000000000005',
      'aaaaaaaa-0000-4000-8000-000000000004',
    ]);
  });

  test('malformed and non-UUID cursors are ValidationError, never a database error', async () => {
    const nonUuid = Buffer.from(
      JSON.stringify({ src: 'identities', createdAt: '2026-11-20T12:00:00.123456Z', id: 'not-a-uuid' }),
    ).toString('base64url');
    const yearZero = Buffer.from(
      JSON.stringify({
        src: 'identities',
        createdAt: '0000-01-01T00:00:00Z',
        id: 'aaaaaaaa-0000-4000-8000-000000000001',
      }),
    ).toString('base64url');
    const longFraction = `2026-11-20T12:00:00.${'1'.repeat(200)}Z`;
    const compositeLongFraction = Buffer.from(
      JSON.stringify({ src: 'identities', createdAt: longFraction, id: 'aaaaaaaa-0000-4000-8000-000000000001' }),
    ).toString('base64url');
    // Accepted by zod's datetime() but refused by PostgreSQL's timestamptz input.
    const outOfRange = [
      '2026-11-20T12:00:00+16:00',
      '2026-11-20T12:00:00-20:00',
      '2026-11-20T12:00:00-23:59',
      '2026-11-20T12:00:00+99:99',
      longFraction,
      compositeLongFraction,
    ];
    for (const cursor of [nonUuid, yearZero, '0000-01-01T00:00:00Z', 'garbage', '2026-11-20 12:00', ...outOfRange]) {
      await expect(service.listIdentitiesByInstance(instanceId, { limit: 2, cursor })).rejects.toBeInstanceOf(
        ValidationError,
      );
    }
  });
});
