-- One live owner per channel connection: the lease a process must hold before
-- it opens an instance's socket or poller (WhatsApp, Discord, Telegram, Slack).
--
-- A row exists while the connection should be up somewhere:
--   * holder_id set      a process holds it until expires_at, and renews it;
--   * holder_id NULL     a process shut down cleanly: anyone may take it now;
--   * no row             never connected, or disconnected on request.
--
--   * fence           a new, higher number on every acquisition (its own
--                     sequence, so it is never reused). Session-key writes name
--                     the fence they were made under and are refused once it
--                     moved. It is UNIQUE for a second reason: PostgreSQL then
--                     treats it as a key column, so the UPDATE that takes a
--                     lease over waits for key writes in flight (they hold FOR
--                     KEY SHARE), while a renewal, which leaves it alone, does
--                     not wait for them.
--   * connection_key  set when several instances share one platform connection
--                     (Slack: one socket per app token). One holder per key.
--   * expires_at      written from, and compared with, now() of this database
--                     only: no process clock takes part.
--
-- instance_id has no foreign key on purpose. The lease commits on its own
-- connection, and an instance can be connected by the same request transaction
-- that creates it, before its row is visible to anyone else.
--
-- No tenant data: ids, times and a process name. Like plugin_storage and
-- instance_connections it is outside the RLS tables, so one process renews the
-- leases of every tenant's instances in one statement.
--
-- Hand-written following the 0043/0044/0052 precedent (additive, idempotent).

CREATE TABLE IF NOT EXISTS "instance_connection_leases" (
  "instance_id" uuid PRIMARY KEY NOT NULL,
  "connection_key" varchar(100),
  "fence" bigserial NOT NULL,
  "holder_id" uuid,
  "holder_name" varchar(255),
  "holder_started_at" timestamp with time zone,
  "holder_shared" boolean DEFAULT false NOT NULL,
  "acquired_at" timestamp with time zone DEFAULT now() NOT NULL,
  "renewed_at" timestamp with time zone DEFAULT now() NOT NULL,
  "expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "instance_connection_leases_fence_uq" ON "instance_connection_leases" USING btree ("fence");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "instance_connection_leases_key_idx" ON "instance_connection_leases" USING btree ("connection_key") WHERE "instance_connection_leases"."connection_key" IS NOT NULL;
