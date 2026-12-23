import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDbHandle, instances } from '@omni/db';
import { pgRoleUrl, provisionMigratedDatabase } from '@omni/db/pg-migrated-template';
import { dropDatabaseOrThrow } from '@omni/db/pg-testing';
import { InstanceService } from '../instances';

const superUrl = process.env.OMNI_G4_POSTGRES_URL ?? '';
const postgresDescribe = superUrl ? describe : describe.skip;
const psqlBin = process.env.OMNI_G4_PSQL_BIN ?? 'psql';

postgresDescribe('instance pagination', () => {
  const dbName = `omni_pagination_${crypto.randomUUID().replaceAll('-', '')}`;
  let close: () => Promise<void>;
  let service: InstanceService;

  beforeAll(async () => {
    provisionMigratedDatabase({ superUrl, psqlBin }, dbName);
    const handle = createDbHandle({ url: pgRoleUrl(superUrl, dbName), maxConnections: 2 });
    close = handle.close;
    service = new InstanceService(handle.db, null);
    await handle.db.insert(instances).values([
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        name: 'first',
        channel: 'discord',
        createdAt: new Date('2026-01-01T00:00:00Z'),
      },
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        name: 'second',
        channel: 'discord',
        createdAt: new Date('2026-01-02T00:00:00Z'),
      },
      {
        id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        name: 'third',
        channel: 'discord',
        createdAt: new Date('2026-01-02T00:00:00Z'),
      },
    ]);
  });

  afterAll(async () => {
    await close?.();
    dropDatabaseOrThrow({ superUrl, psqlBin }, dbName);
  });

  test('continues in creation order when UUID order differs', async () => {
    const first = await service.list({ limit: 1 });
    const second = await service.list({ limit: 1, cursor: first.cursor });
    const third = await service.list({ limit: 1, cursor: second.cursor });
    expect(first.items.map((item) => item.name)).toEqual(['first']);
    expect(second.items.map((item) => item.name)).toEqual(['second']);
    expect(third.items.map((item) => item.name)).toEqual(['third']);
  });
});
