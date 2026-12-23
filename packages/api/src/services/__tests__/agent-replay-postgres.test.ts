import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { EventBus } from '@omni/core';
import { type Database, instances } from '@omni/db';
import { eq } from 'drizzle-orm';
import { createMigratedTestDatabase } from '../../__tests__/fixtures/pg-clone';
import { AgentReplayService } from '../agent-replay';

const superUrl = process.env.OMNI_G1_POSTGRES_URL ?? '';
const postgresDescribe = superUrl ? describe : describe.skip;
const psqlBin = process.env.OMNI_G1_PSQL_BIN ?? 'psql';

postgresDescribe('agent replay lastSeenAt', () => {
  const clone = createMigratedTestDatabase({ superUrl, psqlBin });
  let db: Database;
  let service: AgentReplayService;

  beforeAll(() => {
    db = clone.setup();
    service = new AgentReplayService(db, {} as EventBus);
  }, 180_000);

  afterAll(() => clone.teardown());

  async function instanceSeenAt(lastSeenAt: Date | null): Promise<string> {
    const [row] = await db
      .insert(instances)
      .values({ name: crypto.randomUUID(), channel: 'internal', lastSeenAt })
      .returning();
    return row!.id;
  }

  async function lastSeen(id: string): Promise<Date | null> {
    const [row] = await db.select({ lastSeenAt: instances.lastSeenAt }).from(instances).where(eq(instances.id, id));
    return row?.lastSeenAt ?? null;
  }

  test('an older timestamp does not move lastSeenAt backward', async () => {
    // A disconnect during the reconnect settle wait already moved lastSeenAt past the connect time.
    const disconnectedAt = new Date('2026-01-01T10:03:00Z');
    const id = await instanceSeenAt(disconnectedAt);
    await service.updateLastSeenAt(id, new Date('2026-01-01T10:00:00Z'));
    expect((await lastSeen(id))?.getTime()).toBe(disconnectedAt.getTime());
  });

  test('a newer timestamp moves lastSeenAt forward', async () => {
    const id = await instanceSeenAt(new Date('2026-01-01T10:00:00Z'));
    const later = new Date('2026-01-01T11:00:00Z');
    await service.updateLastSeenAt(id, later);
    expect((await lastSeen(id))?.getTime()).toBe(later.getTime());
  });

  test('a first timestamp is stored', async () => {
    const id = await instanceSeenAt(null);
    const at = new Date('2026-01-01T12:00:00Z');
    await service.updateLastSeenAt(id, at);
    expect((await lastSeen(id))?.getTime()).toBe(at.getTime());
  });
});
