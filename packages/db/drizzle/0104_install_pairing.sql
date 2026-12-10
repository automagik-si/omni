-- Install-wide OAuth device-code pairing state (RFC-0008, issue #1916).
--
-- Singleton table (`id = 'default'`) holding the install's pending device
-- authorization and active paired grant (rotating single-use refresh token,
-- short-lived access token, discovered endpoints, and optional display name).
-- Stored in its own table rather than `global_settings` so rotating tokens are
-- never copied into `setting_change_history` or exposed by `/api/v2/settings`.
--
-- Hand-written following the 0043/0044/0052 precedent (additive, idempotent).
-- No explicit BEGIN/COMMIT — the boot migrator executes this file on a pooled
-- postgres-js connection, which rejects raw transaction control.

CREATE TABLE IF NOT EXISTS "install_pairing" (
  "id" varchar(32) PRIMARY KEY DEFAULT 'default' NOT NULL CHECK ("id" = 'default'),
  "status" varchar(32) DEFAULT 'unpaired' NOT NULL,
  "issuer_url" text,
  "client_id" varchar(255),
  "resource" text,
  "device_authorization_endpoint" text,
  "token_endpoint" text,
  "revocation_endpoint" text,
  "device_code" text,
  "user_code" varchar(64),
  "verification_uri" text,
  "verification_uri_complete" text,
  "device_expires_at" timestamp with time zone,
  "poll_interval_seconds" integer,
  "last_poll_at" timestamp with time zone,
  "grant_id" varchar(255),
  "account_name" varchar(255),
  "access_token" text,
  "access_token_expires_at" timestamp with time zone,
  "refresh_token" text,
  "paired_at" timestamp with time zone,
  "last_refresh_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
