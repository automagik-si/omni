-- media_content.cost_usd: convert the legacy rows from cents to USD (#1839 successor, F5 of #1834).
-- no-schema-change: data-only backfill; cost_usd stays numeric(15, 6).
-- Hand-written following the 0043/0044/0052 precedent; same data-only shape as 0098.
--
-- WHY. Until this release both writers of media_content (plugins/media-processor.ts
-- and services/batch-jobs.ts) stored String(Math.round(costCents)): whole CENTS
-- in a column named USD. The writers shipped with this migration store
-- formatCostUsdFromCents(costCents) = costCents / 100 with six decimals. Without
-- this statement the column would hold two units with nothing to tell them apart.
-- This supersedes the commented-out backfill in 0006_pr164_review_fixes.sql:
-- never run that one, it has no time bound and would divide the new USD rows too.
--
-- WHICH ROWS ARE LEGACY (all three conditions):
--   * created_at < now(): now() is the start of the boot migration transaction,
--     and applyMigrations() completes before the API starts its writers, so a
--     row from the new writers cannot predate it.
--   * cost_usd = trunc(cost_usd): the legacy writers always rounded to whole
--     cents, so a legacy value has no fraction. A fractional value is already USD
--     and is left alone.
--   * cost_usd <> 0 (NULL excluded): 0 and NULL mean the same in both units.
-- The rows are insert-only (no code path updates media_content.cost_usd), so a
-- converted row is never rewritten in cents afterwards by the new code.
--
-- RUNS ONCE. The drizzle journal applies it exactly once, under the advisory lock
-- of applyMigrations(). It is NOT safe to re-run by hand: a converted whole-dollar
-- value (legacy 100 → 1.00) still has no fraction and would be divided again.
--
-- PRECISION. Math.round lost every sub-cent cost (below 0.5 cent it stored 0);
-- those rows stay 0 and cannot be recovered. Converted values are exact (n/100).
--
-- ROLLOUT. Stop every replica still running the old writers before or while
-- this release boots (recreate, or let the rolling update finish). If an old
-- replica kept writing after the migration ran, its rows are whole cents with a
-- later created_at; convert them once the last old replica is gone, with
-- <T0> = when this migration ran and <T1> = when the last old replica stopped:
--   UPDATE media_content SET cost_usd = cost_usd / 100
--    WHERE cost_usd IS NOT NULL AND cost_usd <> 0 AND cost_usd = trunc(cost_usd)
--      AND created_at >= '<T0>' AND created_at < '<T1>';
-- (A new-writer row of exactly whole dollars in that window would also be
-- divided; per-media costs are far below $1, so check the window first.)
--
-- ROLLBACK. Reverting only the code brings back writers that store cents next to
-- USD rows. Revert code and data together: stop the new writers, then at <R> =
-- when the last new replica stopped, put every row back in cents:
--   UPDATE media_content SET cost_usd = cost_usd * 100
--    WHERE cost_usd IS NOT NULL AND cost_usd <> 0 AND created_at < '<R>';
-- The journal keeps 0101 marked as applied, so redeploying this release later
-- does not re-run it: run the 0101 UPDATE above by hand with now() replaced by
-- the redeploy instant, once, before the new writers start.

UPDATE "media_content" SET "cost_usd" = "cost_usd" / 100
WHERE "cost_usd" IS NOT NULL
  AND "cost_usd" <> 0
  AND "cost_usd" = trunc("cost_usd")
  AND "created_at" < now();
