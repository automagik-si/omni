-- Durable cumulative budget counter on tenant_key_lineage.
--
-- Tracks mutating/action requests consumed against `tenant_key_lineage.budget`
-- so budget enforcement survives API restarts and is shared across API
-- processes via a single atomic conditional UPDATE (`budget_used < budget`).
--
-- Additive, idempotent, O(1) metadata-only ADD COLUMN with constant default
-- in PostgreSQL 11+ (no table rewrite).

ALTER TABLE "tenant_key_lineage"
  ADD COLUMN IF NOT EXISTS "budget_used" integer NOT NULL DEFAULT 0;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "tenant_key_lineage"
    ADD CONSTRAINT "tenant_key_lineage_budget_used_nonnegative_check" CHECK ("budget_used" >= 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
