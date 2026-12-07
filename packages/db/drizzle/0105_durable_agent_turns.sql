-- Durable agent turns: the agent dispatcher's recovery log and leader lease.
--
--   * agent_turn_journal: one row per debounced inbound batch of one chat. The
--     dispatcher writes it before NATS acks the message and closes it with an
--     outcome; a new leader replays every row that is not done.
--   * dispatcher_leases: the lease that lets one process consume inbound
--     messages at a time (the old and the new process of a deploy never answer
--     one chat at once).
--
-- Hand-written following the 0043/0044/0052 precedent (additive, idempotent).

CREATE TABLE IF NOT EXISTS "agent_turn_journal" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "instance_id" text NOT NULL,
  "chat_key" text NOT NULL,
  "state" varchar(16) DEFAULT 'open' NOT NULL,
  "messages" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "delivery" jsonb,
  "chunks_sent" integer DEFAULT 0 NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "outcome" varchar(100),
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "agent_turn_journal_state_check" CHECK (state IN ('open', 'sealed', 'replied', 'done'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "agent_turn_journal_open_chat_uq" ON "agent_turn_journal" USING btree ("chat_key") WHERE "agent_turn_journal"."state" = 'open';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_turn_journal_unfinished_idx" ON "agent_turn_journal" USING btree ("created_at") WHERE "agent_turn_journal"."state" <> 'done';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_turn_journal_done_idx" ON "agent_turn_journal" USING btree ("updated_at") WHERE "agent_turn_journal"."state" = 'done';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "dispatcher_leases" (
  "name" varchar(100) PRIMARY KEY NOT NULL,
  "owner" varchar(100) NOT NULL,
  "lease_until" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
