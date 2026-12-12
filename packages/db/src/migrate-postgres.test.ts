import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { dropDatabaseOrThrow } from './backfill/pg-testing';
import type { Database } from './client';
import { applyMigrations } from './migrate';
import { assertPgTestTarget } from './pg-test-target';

const postgresUrl = process.env.OMNI_G1_POSTGRES_URL ?? '';
const psqlBin = process.env.OMNI_G1_PSQL_BIN ?? 'psql';
if (postgresUrl) assertPgTestTarget(postgresUrl);

// Opt-in like every *-postgres suite; scripts/pg-gate.ts sets the URL and fails if it skips.
const postgresTest = postgresUrl ? test : test.skip;

postgresTest(
  'concurrent migrations complete on a two-connection pool',
  async () => {
    const name = `migration_test_${crypto.randomUUID().replaceAll('-', '')}`;
    const admin = postgres(postgresUrl, { max: 1, onnotice: () => {} });
    const folder = mkdtempSync(join(process.cwd(), 'migration-test-'));
    let client: ReturnType<typeof postgres> | undefined;
    let locker: ReturnType<typeof postgres> | undefined;
    try {
      mkdirSync(join(folder, 'meta'));
      writeFileSync(
        join(folder, 'meta', '_journal.json'),
        JSON.stringify({ entries: [{ idx: 0, version: '7', when: 1, tag: '0000_test', breakpoints: true }] }),
      );
      writeFileSync(join(folder, '0000_test.sql'), 'CREATE TABLE migration_test (id integer);');
      await admin.unsafe(`CREATE DATABASE "${name}"`);
      const url = new URL(postgresUrl);
      url.pathname = `/${name}`;
      locker = postgres(url.toString(), { max: 1, onnotice: () => {} });
      client = postgres(url.toString(), { max: 2, onnotice: () => {} });
      const db = drizzle(client) as Database;
      await locker`SELECT pg_advisory_lock(772005770)`;
      const calls = Promise.all([
        applyMigrations(db, folder, { onlineDdlPreflight: false }),
        applyMigrations(db, folder, { onlineDdlPreflight: false }),
      ]);
      const deadline = Date.now() + 5000;
      let waiting = 0;
      while (Date.now() < deadline && waiting < 2) {
        const rows = await locker<{ count: string }[]>`
        SELECT count(*) AS count FROM pg_stat_activity WHERE datname = ${name} AND wait_event = 'advisory'
      `;
        waiting = Number(rows[0]?.count);
        if (waiting < 2) await Bun.sleep(50);
      }
      expect(waiting).toBe(2);
      await locker`SELECT pg_advisory_unlock(772005770)`;
      const result = await Promise.race([
        calls
          .then(() => 'completed')
          .catch((error: unknown) => {
            throw new Error(`migration failed: ${String(error)}`);
          }),
        Bun.sleep(3000).then(() => 'timed out'),
      ]);
      expect(result).toBe('completed');
      const rows = await client<{ count: string }[]>`SELECT count(*) AS count FROM drizzle.__drizzle_migrations`;
      expect(Number(rows[0]?.count)).toBe(1);
    } finally {
      if (locker) await locker.end({ timeout: 1 });
      if (client) await client.end({ timeout: 1 });
      await admin.end({ timeout: 1 });
      dropDatabaseOrThrow({ superUrl: postgresUrl, psqlBin }, name);
      rmSync(folder, { recursive: true, force: true });
    }
  },
  20000,
);

postgresTest(
  'a migration with its own BEGIN and COMMIT does not release the advisory lock',
  async () => {
    const name = `migration_test_${crypto.randomUUID().replaceAll('-', '')}`;
    const admin = postgres(postgresUrl, { max: 1, onnotice: () => {} });
    const folder = mkdtempSync(join(process.cwd(), 'migration-test-'));
    let client: ReturnType<typeof postgres> | undefined;
    try {
      mkdirSync(join(folder, 'meta'));
      writeFileSync(
        join(folder, 'meta', '_journal.json'),
        JSON.stringify({ entries: [{ idx: 0, version: '7', when: 1, tag: '0000_test', breakpoints: true }] }),
      );
      // Shaped like 0036: a legacy transaction wrapper, then a statement that must still run under the lock.
      writeFileSync(
        join(folder, '0000_test.sql'),
        [
          'BEGIN;',
          'CREATE TABLE migration_test (id integer);',
          'COMMIT;',
          'DO $$ BEGIN',
          "  IF NOT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = 772005770",
          '                 AND granted AND pid = pg_backend_pid()) THEN',
          "    RAISE EXCEPTION 'migration advisory lock released mid-run';",
          '  END IF;',
          'END $$;',
        ].join('\n'),
      );
      await admin.unsafe(`CREATE DATABASE "${name}"`);
      const url = new URL(postgresUrl);
      url.pathname = `/${name}`;
      client = postgres(url.toString(), { max: 2, onnotice: () => {} });
      await applyMigrations(drizzle(client) as Database, folder, { onlineDdlPreflight: false });
      const rows = await client<{ count: string }[]>`SELECT count(*) AS count FROM drizzle.__drizzle_migrations`;
      expect(Number(rows[0]?.count)).toBe(1);
    } finally {
      if (client) await client.end({ timeout: 1 });
      await admin.end({ timeout: 1 });
      dropDatabaseOrThrow({ superUrl: postgresUrl, psqlBin }, name);
      rmSync(folder, { recursive: true, force: true });
    }
  },
  20000,
);
