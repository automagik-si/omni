/**
 * Migration 0101 (#1839 successor, F5): legacy media_content.cost_usd rows held
 * whole cents; the new writers store USD. Through the real boot migrator, 0101
 * must convert exactly the legacy rows, once, and never a USD row — in the
 * legacy world (no row security) and under tenancy enforcement (FORCE RLS,
 * migrator = omni_ddl). The runbook SQL (packages/db/docs/media-cost-usd-0101-runbook.md)
 * is exercised as written.
 *
 * The migrated test template replays SQL through psql and keeps no drizzle
 * journal, so each world boots a minimal migrations folder: first with only
 * 0100 ("the previous release"), then with 0101 appended ("this release").
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { dropDatabaseOrThrow } from './backfill/pg-testing';
import { type Database, createDbHandle } from './client';
import { applyMigrations } from './migrate';
import { pgRoleUrl, provisionMigratedDatabase } from './pg-migrated-template';
import {
  DEFAULT_ROLE_NAMES,
  applyTenantRlsEnforcement,
  readEnforcementState,
  tablePolicyStatements,
} from './tenancy-rls';
import { applyTenancyRoles } from './tenancy-roles';

const superUrl = process.env.OMNI_G3_POSTGRES_URL ?? '';
const psqlBin = process.env.OMNI_G3_PSQL_BIN ?? 'psql';
const postgresDescribe = superUrl ? describe : describe.skip;
const drizzleDir = join(import.meta.dir, '..', 'drizzle');
const BACKFILL_TAG = '0101_media_content_cost_usd_from_cents';
const PREVIOUS_TAG = '0100_zenvia_connector_reopen';
const PAST = '2026-04-20T12:00:00Z';
const FUTURE = '2999-01-01T00:00:00Z';

type JournalEntry = { idx: number; version: string; when: number; tag: string; breakpoints: boolean };
const journal = JSON.parse(readFileSync(join(drizzleDir, 'meta', '_journal.json'), 'utf8')) as {
  entries: JournalEntry[];
};
function entry(tag: string): JournalEntry {
  const found = journal.entries.find((candidate) => candidate.tag === tag);
  if (!found) throw new Error(`journal entry ${tag} missing`);
  return found;
}

/**
 * Test-only migration appended after 0101 in the same batch: it fails the batch
 * if 0101 left a tenant context behind for the migrations that follow it.
 */
const LEAK_PROBE: JournalEntry = {
  idx: 102,
  version: '7',
  when: entry(BACKFILL_TAG).when + 100_000_000,
  tag: '0102_tenant_context_probe',
  breakpoints: true,
};
const LEAK_PROBE_SQL = `DO $probe$
BEGIN
  IF coalesce(current_setting('app.tenant_id', true), '') <> '' THEN
    RAISE EXCEPTION 'app.tenant_id leaked past 0101: %', current_setting('app.tenant_id', true);
  END IF;
END
$probe$;`;

/** A migrations folder holding exactly the given tags, copied from the real chain. */
function migrationsFolder(): {
  use(tags: string[], options?: { leakProbe?: boolean }): void;
  path: string;
  remove(): void;
} {
  const path = mkdtempSync(join(tmpdir(), 'omni-0101-'));
  mkdirSync(join(path, 'meta'));
  return {
    path,
    use(tags, options = {}) {
      for (const tag of tags) copyFileSync(join(drizzleDir, `${tag}.sql`), join(path, `${tag}.sql`));
      const entries = tags.map(entry);
      if (options.leakProbe) {
        writeFileSync(join(path, `${LEAK_PROBE.tag}.sql`), LEAK_PROBE_SQL);
        entries.push(LEAK_PROBE);
      }
      writeFileSync(
        join(path, 'meta', '_journal.json'),
        JSON.stringify({ version: '7', dialect: 'postgresql', entries }),
      );
    },
    remove() {
      rmSync(path, { recursive: true, force: true });
    },
  };
}

/**
 * Insert one row as the given handle (superuser here); returns its id. The
 * BEFORE INSERT ownership trigger derives tenant_id from the parents and drops a
 * caller-supplied value, so an owner is assigned afterwards, as the tenancy
 * backfill does.
 */
async function seed(db: Database, costUsd: string | null, createdAt: string, tenantId: string | null = null) {
  const rows = await db.execute<{ id: string }>(sql`
    INSERT INTO media_content (processing_type, content, provider, cost_usd, created_at)
    VALUES ('transcription', 'fixture', 'groq', ${costUsd}, ${createdAt}::timestamptz)
    RETURNING id`);
  const id = rows[0]?.id;
  if (!id) throw new Error('media_content fixture missing');
  if (tenantId) await db.execute(sql`UPDATE media_content SET tenant_id = ${tenantId} WHERE id = ${id}`);
  return id;
}

async function cost(db: Database, id: string): Promise<string | null> {
  const rows = await db.execute<{ cost_usd: string | null }>(sql`SELECT cost_usd FROM media_content WHERE id = ${id}`);
  return rows[0]?.cost_usd ?? null;
}

postgresDescribe('Migration 0101 in the legacy world (no row security)', () => {
  const database = `omni_0101_legacy_${randomUUID().replaceAll('-', '')}`;
  const folder = migrationsFolder();
  let close: (() => Promise<void>) | undefined;
  let db: Database;

  const boot = () => applyMigrations(db, folder.path, { onlineDdlPreflight: false });

  beforeAll(async () => {
    provisionMigratedDatabase({ superUrl, psqlBin }, database);
    const handle = createDbHandle({ url: pgRoleUrl(superUrl, database), maxConnections: 4 });
    close = handle.close;
    db = handle.db;
    folder.use([PREVIOUS_TAG]);
    await boot();
  }, 180_000);
  afterAll(async () => {
    folder.remove();
    await close?.();
    dropDatabaseOrThrow({ superUrl, psqlBin }, database);
  });

  test('legacy cents become USD exactly once; USD, zero, null and later rows are untouched', async () => {
    const legacyOneCent = await seed(db, '1', PAST); // String(Math.round(0.6)) from the old writer
    const legacyWholeDollars = await seed(db, '250', PAST);
    const legacyZero = await seed(db, '0', PAST); // sub-cent cost the old writer rounded to 0
    const legacyNull = await seed(db, null, PAST);
    const alreadyUsd = await seed(db, '0.012000', PAST); // formatCostUsdFromCents(1.2)
    const afterCutoff = await seed(db, '3', FUTURE); // stamped after the migration transaction started

    folder.use([PREVIOUS_TAG, BACKFILL_TAG]);
    await boot();

    expect(await cost(db, legacyOneCent)).toBe('0.010000');
    expect(await cost(db, legacyWholeDollars)).toBe('2.500000');
    expect(await cost(db, legacyZero)).toBe('0.000000');
    expect(await cost(db, legacyNull)).toBeNull();
    expect(await cost(db, alreadyUsd)).toBe('0.012000');
    expect(await cost(db, afterCutoff)).toBe('3.000000');

    // Second boot: 0101 is in the journal and never divides again.
    await boot();
    expect(await cost(db, legacyOneCent)).toBe('0.010000');
    expect(await cost(db, legacyWholeDollars)).toBe('2.500000');
    expect(await cost(db, alreadyUsd)).toBe('0.012000');
  });

  test('runbook rollback then redeploy brings every row back to the right USD value', async () => {
    const legacy = await seed(db, '0.070000', PAST); // a legacy 7 cents 0101 already converted
    const newWriter = await seed(db, '0.000270', PAST); // formatCostUsdFromCents(0.027)
    const newWriterLarger = await seed(db, '0.012000', PAST);

    // Rollback step 2, R = now().
    await db.execute(sql`
      UPDATE media_content SET cost_usd = cost_usd * 100
       WHERE cost_usd IS NOT NULL AND cost_usd <> 0 AND created_at < now()`);
    expect(await cost(db, legacy)).toBe('7.000000');
    expect(await cost(db, newWriter)).toBe('0.027000');
    // The old release writes cents again.
    const oldWriterDuringRollback = await seed(db, '4', new Date().toISOString());

    // Redeploy, D = now(), every writer stopped: no trunc filter.
    await db.execute(sql`
      UPDATE media_content SET cost_usd = cost_usd / 100
       WHERE cost_usd IS NOT NULL AND cost_usd <> 0 AND created_at < now()`);
    expect(await cost(db, legacy)).toBe('0.070000');
    expect(await cost(db, newWriter)).toBe('0.000270');
    expect(await cost(db, newWriterLarger)).toBe('0.012000');
    expect(await cost(db, oldWriterDuringRollback)).toBe('0.040000');
  });

  test('runbook sweep converts old-replica cents in [T0 - 1 minute, T1) only', async () => {
    const t0 = new Date(Date.now() - 10 * 60_000);
    const t1 = new Date(Date.now() - 60_000);
    const at = (offsetMs: number) => new Date(t0.getTime() + offsetMs).toISOString();
    const inFlightBeforeT0 = await seed(db, '9', at(-20_000));
    const oldReplica = await seed(db, '42', at(60_000));
    const newWriter = await seed(db, '0.004000', at(60_000));
    const beforeWindow = await seed(db, '5', at(-5 * 60_000));
    const afterT1 = await seed(db, '6', new Date(t1.getTime() + 1_000).toISOString());

    await db.execute(sql`
      UPDATE media_content SET cost_usd = cost_usd / 100
       WHERE cost_usd IS NOT NULL AND cost_usd <> 0 AND cost_usd = trunc(cost_usd)
         AND created_at >= ${t0.toISOString()}::timestamptz - interval '1 minute'
         AND created_at < ${t1.toISOString()}::timestamptz`);
    expect(await cost(db, inFlightBeforeT0)).toBe('0.090000');
    expect(await cost(db, oldReplica)).toBe('0.420000');
    expect(await cost(db, newWriter)).toBe('0.004000');
    expect(await cost(db, beforeWindow)).toBe('5.000000');
    expect(await cost(db, afterT1)).toBe('6.000000');
  });
});

postgresDescribe('Migration 0101 under tenancy enforcement (FORCE RLS, migrator = omni_ddl)', () => {
  const database = `omni_0101_enforced_${randomUUID().replaceAll('-', '')}`;
  const folder = migrationsFolder();
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const closers: (() => Promise<void>)[] = [];
  let owner: Database;
  let ddl: Database;
  const ids: Record<string, string> = {};

  function open(role?: { name: string; password: string }): Database {
    const handle = createDbHandle({ url: pgRoleUrl(superUrl, database, role), maxConnections: 4 });
    closers.push(handle.close);
    return handle.db;
  }

  beforeAll(async () => {
    provisionMigratedDatabase({ superUrl, psqlBin }, database);
    owner = open();
    // Previous release booted while the deployment was still legacy.
    folder.use([PREVIOUS_TAG]);
    await applyMigrations(owner, folder.path, { onlineDdlPreflight: false });
    for (const [id, slug] of [
      [tenantA, 'tenant-a'],
      [tenantB, 'tenant-b'],
    ] as const) {
      await owner.execute(sql`
        INSERT INTO tenants (id, slug, display_name, max_key_ttl_seconds, max_key_rate_limit, max_key_budget)
        VALUES (${id}, ${`${slug}-${id}`}, ${slug}, 86400, 100, 100)`);
    }
    ids.legacyA = await seed(owner, '250', PAST, tenantA);
    ids.legacyB = await seed(owner, '1', PAST, tenantB);
    ids.usdA = await seed(owner, '0.012000', PAST, tenantA);
    ids.zeroB = await seed(owner, '0', PAST, tenantB);
    ids.afterCutoffA = await seed(owner, '3', FUTURE, tenantA);
    ids.unowned = await seed(owner, '300', PAST); // no tenant: unreachable for omni_ddl under FORCE

    await applyTenantRlsEnforcement(owner);
    const passwords = { ddl: randomUUID(), runtime: randomUUID(), authPlane: randomUUID() };
    await applyTenancyRoles(owner, passwords, DEFAULT_ROLE_NAMES, database);
    ddl = open({ name: DEFAULT_ROLE_NAMES.ddl, password: passwords.ddl });
  }, 180_000);
  afterAll(async () => {
    folder.remove();
    for (const close of closers.reverse()) await close();
    dropDatabaseOrThrow({ superUrl, psqlBin }, database);
  });

  test('row security without an UPDATE policy fails the boot instead of recording 0101 unconverted', async () => {
    const policies = await owner.execute<{ polname: string }>(sql`
      SELECT polname FROM pg_catalog.pg_policy WHERE polrelid = 'media_content'::regclass AND polcmd = 'w'`);
    expect(policies).toHaveLength(1);
    const updatePolicy = policies[0]?.polname ?? '';
    await owner.execute(sql.raw(`DROP POLICY "${updatePolicy}" ON media_content`));
    try {
      folder.use([PREVIOUS_TAG, BACKFILL_TAG]);
      const failed = await applyMigrations(ddl, folder.path, { onlineDdlPreflight: false }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(String((failed as { cause?: unknown } | null)?.cause ?? failed)).toContain('has no UPDATE policy');
      const journalRows = await owner.execute<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`,
      );
      expect(journalRows[0]?.n).toBe(1);
      expect(await cost(owner, ids.legacyA ?? '')).toBe('250.000000');
    } finally {
      for (const statement of tablePolicyStatements('media_content')) await owner.execute(sql.raw(statement));
    }
  });

  test('omni_ddl boots 0101 under FORCE RLS and converts every tenant once', async () => {
    expect((await readEnforcementState(owner)).state).toBe('enforced');
    const owners = await owner.execute<{ owned: number }>(
      sql`SELECT count(*)::int AS owned FROM media_content WHERE tenant_id IS NOT NULL`,
    );
    expect(owners[0]?.owned).toBe(5);
    // The migrator identity really is bound by row security: no context, no rows.
    const refused = await Promise.resolve()
      .then(() => ddl.execute(sql`SELECT count(*) FROM media_content`))
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(String((refused as { cause?: unknown } | null)?.cause)).toContain('app.tenant_id is not set');

    // 0101 plus a probe migration in the same batch: no tenant context leaks.
    folder.use([PREVIOUS_TAG, BACKFILL_TAG], { leakProbe: true });
    await applyMigrations(ddl, folder.path, { onlineDdlPreflight: false });

    expect(await cost(owner, ids.legacyA ?? '')).toBe('2.500000');
    expect(await cost(owner, ids.legacyB ?? '')).toBe('0.010000');
    expect(await cost(owner, ids.usdA ?? '')).toBe('0.012000');
    expect(await cost(owner, ids.zeroB ?? '')).toBe('0.000000');
    expect(await cost(owner, ids.afterCutoffA ?? '')).toBe('3.000000');
    // Unreachable for omni_ddl: left for the runbook step below.
    expect(await cost(owner, ids.unowned ?? '')).toBe('300.000000');

    // Second boot as omni_ddl: recorded in the journal, nothing divides again.
    await applyMigrations(ddl, folder.path, { onlineDdlPreflight: false });
    expect(await cost(owner, ids.legacyA ?? '')).toBe('2.500000');
    expect(await cost(owner, ids.legacyB ?? '')).toBe('0.010000');

    // Runbook "Rows without a tenant under enforcement", as a superuser, T0 = now().
    await owner.execute(sql`
      UPDATE media_content SET cost_usd = cost_usd / 100
       WHERE tenant_id IS NULL AND cost_usd IS NOT NULL AND cost_usd <> 0
         AND cost_usd = trunc(cost_usd) AND created_at < now()`);
    expect(await cost(owner, ids.unowned ?? '')).toBe('3.000000');
    expect(await cost(owner, ids.legacyA ?? '')).toBe('2.500000');
  });
});

postgresDescribe('Migration 0101 with row security installed and a migrator that bypasses it', () => {
  const database = `omni_0101_bypass_${randomUUID().replaceAll('-', '')}`;
  const folder = migrationsFolder();
  const tenantA = randomUUID();
  let close: (() => Promise<void>) | undefined;
  let owner: Database;

  beforeAll(async () => {
    provisionMigratedDatabase({ superUrl, psqlBin }, database);
    const handle = createDbHandle({ url: pgRoleUrl(superUrl, database), maxConnections: 4 });
    close = handle.close;
    owner = handle.db;
    folder.use([PREVIOUS_TAG]);
    await applyMigrations(owner, folder.path, { onlineDdlPreflight: false });
  }, 180_000);
  afterAll(async () => {
    folder.remove();
    await close?.();
    dropDatabaseOrThrow({ superUrl, psqlBin }, database);
  });

  test('a superuser migrator converts owned and unowned rows in one pass', async () => {
    await owner.execute(sql`
      INSERT INTO tenants (id, slug, display_name, max_key_ttl_seconds, max_key_rate_limit, max_key_budget)
      VALUES (${tenantA}, ${`tenant-a-${tenantA}`}, 'tenant-a', 86400, 100, 100)`);
    const owned = await seed(owner, '250', PAST, tenantA);
    const unowned = await seed(owner, '300', PAST);
    const usd = await seed(owner, '0.004000', PAST);
    // Enforcement installed WITHOUT the role split: the boot still migrates as the superuser.
    await applyTenantRlsEnforcement(owner);
    expect((await readEnforcementState(owner)).state).toBe('enforced');

    folder.use([PREVIOUS_TAG, BACKFILL_TAG], { leakProbe: true });
    await applyMigrations(owner, folder.path, { onlineDdlPreflight: false });

    expect(await cost(owner, owned)).toBe('2.500000');
    expect(await cost(owner, unowned)).toBe('3.000000');
    expect(await cost(owner, usd)).toBe('0.004000');
  });
});
