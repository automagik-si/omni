/** Connection ownership reaches the plugins that `loadChannelPlugins` hands out. See fixtures/loaded-plugins.ts. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { pgRoleUrl, provisionMigratedDatabase } from '@omni/db/pg-migrated-template';
import { dropDatabaseOrThrow } from '@omni/db/pg-testing';

const superUrl = process.env.OMNI_G4_POSTGRES_URL ?? '';
const postgresDescribe = superUrl ? describe : describe.skip;
const psqlBin = process.env.OMNI_G4_PSQL_BIN ?? 'psql';

postgresDescribe('loading plugins with connection ownership (real PostgreSQL)', () => {
  const dbName = `omni_loading_${randomBytes(12).toString('hex')}`;
  beforeAll(() => {
    provisionMigratedDatabase({ superUrl, psqlBin }, dbName);
  }, 180_000);
  afterAll(() => dropDatabaseOrThrow({ superUrl, psqlBin }, dbName));

  test('bundled plugins and plugins found on disk', async () => {
    const child = Bun.spawn(['bun', 'test', join(import.meta.dir, 'fixtures/loaded-plugins.ts')], {
      env: { ...process.env, LOADED_PLUGINS_DB_URL: pgRoleUrl(superUrl, dbName) },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [output, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(output);
    expect(output).toContain('2 pass');
    expect(output).toContain('0 fail');
  }, 60_000);
});
