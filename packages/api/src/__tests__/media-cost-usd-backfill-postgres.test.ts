import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Database } from '@omni/db';
import { applyMigrations } from '@omni/db';
import { formatCostUsdFromCents } from '@omni/media-processing';
import { sql } from 'drizzle-orm';
import { createMigratedTestDatabase } from './fixtures/pg-clone';

/**
 * Migration 0101 (#1839 successor, F5): legacy media_content.cost_usd rows held
 * whole cents; the new writers store USD. Through the real boot migrator, 0101
 * must convert exactly the legacy rows, once, and never a USD row.
 *
 * The migrated test template replays SQL through psql and keeps no drizzle
 * journal, so the suite boots a minimal migrations folder: first with only 0100
 * ("the previous release"), then with 0101 appended ("this release").
 */
const superUrl = process.env.OMNI_G4_POSTGRES_URL ?? '';
const psqlBin = process.env.OMNI_G4_PSQL_BIN ?? 'psql';
const postgresDescribe = superUrl ? describe : describe.skip;
const drizzleDir = new URL('../../../db/drizzle', import.meta.url).pathname;
const BACKFILL_TAG = '0101_media_content_cost_usd_from_cents';
const PREVIOUS_TAG = '0100_zenvia_connector_reopen';

type JournalEntry = { idx: number; version: string; when: number; tag: string; breakpoints: boolean };
const journal = JSON.parse(readFileSync(join(drizzleDir, 'meta', '_journal.json'), 'utf8')) as {
  entries: JournalEntry[];
};
function entry(tag: string): JournalEntry {
  const found = journal.entries.find((candidate) => candidate.tag === tag);
  if (!found) throw new Error(`journal entry ${tag} missing`);
  return found;
}

postgresDescribe('Migration 0101 converts legacy media_content.cost_usd from cents to USD', () => {
  const clone = createMigratedTestDatabase({ superUrl, psqlBin });
  let db: Database;
  let folder: string;

  /** Write a migrations folder holding exactly `tags`, copied from the real chain. */
  function useMigrations(tags: string[]): void {
    for (const tag of tags) copyFileSync(join(drizzleDir, `${tag}.sql`), join(folder, `${tag}.sql`));
    writeFileSync(
      join(folder, 'meta', '_journal.json'),
      JSON.stringify({ version: '7', dialect: 'postgresql', entries: tags.map(entry) }),
    );
  }

  async function boot(): Promise<void> {
    await applyMigrations(db, folder, { onlineDdlPreflight: false });
  }

  beforeAll(async () => {
    db = clone.setup();
    folder = mkdtempSync(join(tmpdir(), 'omni-0101-'));
    mkdirSync(join(folder, 'meta'));
    // Previous release: its last migration is recorded in drizzle's journal.
    useMigrations([PREVIOUS_TAG]);
    await boot();
  });
  afterAll(async () => {
    rmSync(folder, { recursive: true, force: true });
    await clone.teardown();
  });

  /** Insert one row with an explicit created_at; returns its id. */
  async function seed(costUsd: string | null, createdAt: string): Promise<string> {
    const rows = await db.execute<{ id: string }>(sql`
      INSERT INTO media_content (processing_type, content, provider, cost_usd, created_at)
      VALUES ('transcription', 'fixture', 'groq', ${costUsd}, ${createdAt}::timestamptz)
      RETURNING id`);
    const id = rows[0]?.id;
    if (!id) throw new Error('media_content fixture missing');
    return id;
  }

  async function cost(id: string): Promise<string | null> {
    const rows = await db.execute<{ cost_usd: string | null }>(
      sql`SELECT cost_usd FROM media_content WHERE id = ${id}`,
    );
    return rows[0]?.cost_usd ?? null;
  }

  test('legacy cents become USD exactly once; USD, zero, null and later rows are untouched; rollback restores cents', async () => {
    const past = '2026-04-20T12:00:00Z';
    const legacyOneCent = await seed('1', past); // String(Math.round(0.6)) from the old writer
    const legacyWholeDollars = await seed('250', past);
    const legacyZero = await seed('0', past); // sub-cent cost the old writer rounded to 0
    const legacyNull = await seed(null, past);
    const alreadyUsd = await seed(formatCostUsdFromCents(1.2), past); // "0.012000"
    // Whole cents stamped after the migration transaction started: outside 0101's cutoff.
    const afterCutoff = await seed('3', '2999-01-01T00:00:00Z');

    // This release boots: the migrator applies 0101.
    useMigrations([PREVIOUS_TAG, BACKFILL_TAG]);
    await boot();

    expect(await cost(legacyOneCent)).toBe('0.010000');
    expect(await cost(legacyWholeDollars)).toBe('2.500000');
    expect(await cost(legacyZero)).toBe('0.000000');
    expect(await cost(legacyNull)).toBeNull();
    expect(await cost(alreadyUsd)).toBe('0.012000');
    expect(await cost(afterCutoff)).toBe('3.000000');

    // A new-writer row and a second boot: 0101 is in the journal and never divides again.
    const newWriter = await seed(formatCostUsdFromCents(0.6), new Date().toISOString()); // "0.006000"
    await boot();
    expect(await cost(legacyOneCent)).toBe('0.010000');
    expect(await cost(legacyWholeDollars)).toBe('2.500000');
    expect(await cost(alreadyUsd)).toBe('0.012000');
    expect(await cost(newWriter)).toBe('0.006000');

    // ROLLBACK block of 0101 with <R> = now(): every row before R is back in cents.
    await db.execute(sql`
      UPDATE media_content SET cost_usd = cost_usd * 100
       WHERE cost_usd IS NOT NULL AND cost_usd <> 0 AND created_at < now()`);
    expect(await cost(legacyOneCent)).toBe('1.000000');
    expect(await cost(legacyWholeDollars)).toBe('250.000000');
    expect(await cost(alreadyUsd)).toBe('1.200000');
    expect(await cost(newWriter)).toBe('0.600000');
    expect(await cost(afterCutoff)).toBe('3.000000');
  });
});
