import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { type Database, createDbHandle, globalSettings } from '@omni/db';
import { pgRoleUrl, provisionMigratedDatabase } from '@omni/db/pg-migrated-template';
import { dropDatabaseOrThrow } from '@omni/db/pg-testing';
import { eq } from 'drizzle-orm';
import { SLACK_APP_SETTINGS } from '../../constants/slack-app';
import { SettingsService } from '../settings';

const superUrl = process.env.OMNI_G4_POSTGRES_URL ?? '';
const postgresDescribe = superUrl.length > 0 ? describe : describe.skip;
const psqlBin = process.env.OMNI_G4_PSQL_BIN ?? 'psql';

postgresDescribe('Slack settings replacement (real PostgreSQL)', () => {
  const dbName = `omni_settings_replace_${crypto.randomUUID().replaceAll('-', '')}`;
  let close: () => Promise<void>;
  let db: Database;
  let service: SettingsService;

  beforeAll(() => {
    provisionMigratedDatabase({ superUrl, psqlBin }, dbName);
    const handle = createDbHandle({ url: pgRoleUrl(superUrl, dbName), maxConnections: 2 });
    close = handle.close;
    db = handle.db;
    service = new SettingsService(db);
  });

  afterAll(async () => {
    await close?.().catch(() => undefined);
    dropDatabaseOrThrow({ superUrl, psqlBin }, dbName);
  });

  test('a failure on the third key rolls back the earlier values and their history', async () => {
    const keys = [SLACK_APP_SETTINGS.clientId.key, SLACK_APP_SETTINGS.clientSecret.key] as const;
    const before = crypto.randomUUID();
    const replacement = crypto.randomUUID();
    for (const key of keys) {
      await service.setValue(key, crypto.randomUUID());
      await service.setValue(key, before);
    }
    const historyCounts = await Promise.all(keys.map(async (key) => (await service.getHistory(key))?.length));
    expect(historyCounts).toEqual([1, 1]);

    await expect(
      service.setMany({ [keys[0]]: replacement, [keys[1]]: replacement, ['k'.repeat(256)]: 'invalid length' }),
    ).rejects.toThrow();

    for (const [index, key] of keys.entries()) {
      expect((await service.getByKey(key)).value === before).toBe(true);
      expect((await service.getHistory(key))?.length).toBe(historyCounts[index]);
    }
  });

  test('recreating a deleted Slack secret restores its secret flag and category', async () => {
    const { key } = SLACK_APP_SETTINGS.appToken;
    await service.setValue(key, crypto.randomUUID());
    await service.delete(key);
    await service.setValue(key, crypto.randomUUID());

    const [row] = await db
      .select({ isSecret: globalSettings.isSecret, category: globalSettings.category })
      .from(globalSettings)
      .where(eq(globalSettings.key, key));
    expect(row).toEqual({ isSecret: true, category: 'slack' });
  });
});
