-- RFC-0008. Additive install-local exchange ledger. Keep replay hashes
-- independent of key and instance lifetimes, including hard deletion.
CREATE TABLE IF NOT EXISTS "instance_connections" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "replay_hash" varchar(64) NOT NULL UNIQUE,
  "instance_id" uuid UNIQUE REFERENCES "instances"("id") ON DELETE SET NULL,
  "key_id" uuid UNIQUE REFERENCES "api_keys"("id") ON DELETE SET NULL,
  "binding_hash" varchar(64) NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "expires_at" timestamp with time zone NOT NULL
);
