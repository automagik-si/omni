# Runbook: `media_content.cost_usd` from cents to USD (migration 0101)

Migration `0101_media_content_cost_usd_from_cents.sql` converts the rows that the
old writers stored in whole **cents** (`String(Math.round(costCents))`, since
v2.260418.1) into **USD**, the unit the current writers store
(`formatCostUsdFromCents`). The migration header explains which rows count as
legacy. This runbook covers what the migration cannot do by itself.

All SQL below is manual and runs **once**. Under tenancy enforcement
(`FORCE ROW LEVEL SECURITY` on `media_content`), run it as a role that is not
bound by row security, such as the operator's superuser provisioning connection.
`omni_ddl` and `omni_runtime` are bound by it, and the statements would raise
without `app.tenant_id`. Run the `SELECT` first and check the row count before
running the `UPDATE`.

Instants used below:

| Name | Meaning |
|------|---------|
| `T0` | When 0101 ran: the first boot of the release that carries it (boot log line `Running database migrations`), or the pre-apply run below (CLI log line `Running migrations`). |
| `T1` | When the last replica running an old writer stopped. |
| `R`  | When the last replica running the new writers stopped, during a rollback. |
| `D`  | During a redeploy after a rollback: when the conversion runs, with every writer stopped. |

## Duration

0101 is one `UPDATE` over `media_content` (per tenant under enforcement, which
uses `media_content_tenant_idx`). It runs inside the 60 s boot migration budget.
On a very large table, apply the migrations before the rollout with the same
`applyMigrations()` (same advisory lock), so the boot finds 0101 already applied:

```sh
cd packages/db && DATABASE_URL=<url> bun run src/migrate.ts
```

`<url>` is the migrating identity: the usual `DATABASE_URL`, or under tenancy
enforcement the DDL identity (or a superuser). Pre-applying while the old
release still serves traffic makes the old-replica sweep below mandatory, with
`T0` = the pre-apply time.

## Rollout

Stop every replica running the old writers before, or while, the new release
boots (a recreate strategy, or a rolling update that has finished). Once no old
writer is left, there is nothing else to do.

If an old replica kept writing after `T0`, its rows hold whole cents with a
`created_at` at or after `T0`. An old-writer transaction that started just
before `T0` and committed after 0101 also escapes, with a `created_at` slightly
before `T0`. So the sweep starts one minute before `T0`:

```sql
SELECT count(*) FROM media_content
 WHERE cost_usd IS NOT NULL AND cost_usd <> 0 AND cost_usd = trunc(cost_usd)
   AND created_at >= timestamptz '<T0>' - interval '1 minute' AND created_at < '<T1>';

UPDATE media_content SET cost_usd = cost_usd / 100
 WHERE cost_usd IS NOT NULL AND cost_usd <> 0 AND cost_usd = trunc(cost_usd)
   AND created_at >= timestamptz '<T0>' - interval '1 minute' AND created_at < '<T1>';
```

A whole-number value inside the window may also be a new-writer row of exactly
whole dollars, or, in the minute before `T0`, a legacy row of 100 cents or more
that 0101 already converted. Per-media costs are far below $1, so the `SELECT`
should show only small integers. Inspect any value of 1 or more before running
the `UPDATE`.

## Rollback

Reverting only the code brings back writers that store cents next to rows
already in USD. Revert code and data together:

0. If old replicas wrote after `T0`, finish the rollout sweep first. Otherwise
   step 2 multiplies their cents again and they end up 10,000× too high.
1. Stop every replica running the new writers. Record `R`.
2. Put every row written before `R` back in cents:

   ```sql
   UPDATE media_content SET cost_usd = cost_usd * 100
    WHERE cost_usd IS NOT NULL AND cost_usd <> 0 AND created_at < '<R>';
   ```

3. Start the old release. Its writers store cents, the column's unit again.

The drizzle journal keeps 0101 marked as applied. The old release ignores it.
The next deploy of this release does **not** run 0101 again.

## Redeploy after a rollback

After a full rollback every non-zero row is in cents: the rows converted by
0101, the rows the new writers stored (multiplied back in step 2), and the rows
the old writers stored after `R`. So the redeploy divides **all** of them, with
no `trunc` filter. A filter would skip the fractional cents from step 2 and
leave them 100× too high.

Stop the old release, so no writer runs, then convert, then boot this release:

```sql
UPDATE media_content SET cost_usd = cost_usd / 100
 WHERE cost_usd IS NOT NULL AND cost_usd <> 0 AND created_at < '<D>';
```

With no writer running, `now()` is a valid `D`.

## Rows without a tenant under enforcement

When row security applies to the migrator (`omni_ddl` under `FORCE ROW LEVEL
SECURITY`), 0101 converts tenant by tenant and cannot reach rows whose
`tenant_id` is NULL. Enforcement expects none, but its apply script does not
verify that. After the boot, as a superuser:

```sql
SELECT count(*) FROM media_content
 WHERE tenant_id IS NULL AND cost_usd IS NOT NULL AND cost_usd <> 0
   AND cost_usd = trunc(cost_usd) AND created_at < '<T0>';

UPDATE media_content SET cost_usd = cost_usd / 100
 WHERE tenant_id IS NULL AND cost_usd IS NOT NULL AND cost_usd <> 0
   AND cost_usd = trunc(cost_usd) AND created_at < '<T0>';
```

When the migrator bypasses row security (legacy world, superuser, BYPASSRLS),
0101 already converted these rows. Skip this step.

## Precision

The old writers rounded to whole cents, so every cost below half a cent was
stored as `0`. Those rows stay `0`, and the lost value cannot be recovered.
Converted values are exact (`n / 100`).
