-- media_content.cost_usd: convert the legacy rows from cents to USD (#1839 successor, F5 of #1834).
-- no-schema-change: data-only backfill; cost_usd stays numeric(15, 6).
-- Hand-written following the 0043/0044/0052 precedent; data-only like 0098.
--
-- WHY. Since v2.260418.1 both writers of media_content (plugins/media-processor.ts,
-- services/batch-jobs.ts) stored String(Math.round(costCents)): whole CENTS in a
-- column named USD. The writers shipped with this migration store
-- formatCostUsdFromCents(costCents) = costCents / 100 with six decimals.
-- Earlier history of the same column:
--   * v2.260303.1 .. v2.260418.1: costCents / 100, already USD (fractional).
--   * before v2.260303.1 (dev-only era, see 0006): raw costCents, fractional
--     after v2.20260216.1-dev. Those fractional rows cannot be told apart from
--     USD and are left as they are.
-- This supersedes the commented-out backfill in 0006_pr164_review_fixes.sql:
-- never run that one, it has no time bound and would divide USD rows too.
--
-- WHICH ROWS ARE LEGACY (all of):
--   * created_at < now(): now() is the start of the boot migration transaction,
--     and applyMigrations() completes before the API starts its writers.
--   * cost_usd = trunc(cost_usd): the legacy writers always rounded to whole
--     cents; a fractional value is already USD. Edge: a pre-v2.260418.1 USD
--     value of exactly whole dollars is divided too (per-media costs are far
--     below $1).
--   * cost_usd <> 0, NOT NULL: 0 and NULL mean the same in both units.
-- Rows are insert-only (no code path updates cost_usd), so nothing rewrites a
-- converted row in cents afterwards.
--
-- ROW SECURITY. In the legacy world media_content has no row security and one
-- UPDATE converts every row. Under tenancy enforcement (FORCE ROW LEVEL
-- SECURITY, migrator = omni_ddl, NOBYPASSRLS) a statement without app.tenant_id
-- raises, so the conversion runs tenant by tenant with app.tenant_id set
-- transaction-locally, then clears it. Rows without tenant_id are unreachable
-- there; enforcement requires there are none.
--
-- RUNS ONCE through the drizzle journal, under the advisory lock of
-- applyMigrations(). Never re-run it by hand: a converted whole-dollar value
-- would be divided again. Precision: Math.round stored 0 for costs below half a
-- cent; those rows stay 0 and cannot be recovered.
--
-- Rollout, the sweep for old replicas, rollback and redeploy:
-- packages/db/docs/media-cost-usd-0101-runbook.md

DO $omni$
DECLARE
  owner_tenant uuid;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class
    WHERE oid = 'media_content'::regclass AND relrowsecurity
  ) THEN
    UPDATE "media_content" SET "cost_usd" = "cost_usd" / 100
    WHERE "cost_usd" IS NOT NULL
      AND "cost_usd" <> 0
      AND "cost_usd" = trunc("cost_usd")
      AND "created_at" < now();
  ELSE
    FOR owner_tenant IN SELECT "id" FROM "tenants" LOOP
      PERFORM set_config('app.tenant_id', owner_tenant::text, true);
      UPDATE "media_content" SET "cost_usd" = "cost_usd" / 100
      WHERE "tenant_id" = owner_tenant
        AND "cost_usd" IS NOT NULL
        AND "cost_usd" <> 0
        AND "cost_usd" = trunc("cost_usd")
        AND "created_at" < now();
    END LOOP;
    PERFORM set_config('app.tenant_id', '', true);
  END IF;
END
$omni$;
