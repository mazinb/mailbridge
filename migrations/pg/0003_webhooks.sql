-- 0003_webhooks.sql — T13 per-user webhooks (RECON.md §3).
-- Mirrors src/db.ts WEBHOOKS_SCHEMA (sqlite shapes) with recon pg conventions
-- per docs/RECON-DB-MAPPING.md: TEXT ids/PKs, TIMESTAMPTZ timestamps, JSONB for
-- json columns (events / mailbox scope / AEAD parts of the whsec secret),
-- BOOLEAN flags, FK ON DELETE CASCADE, named index webhooks_user_user_id_idx
-- (matches the runtime DDL in src/recon/webhooks.ts; both are IF NOT EXISTS).
-- secret_enc holds {ciphertext, iv, tag} — AES-256-GCM parts, MAILBRIDGE_SECRETS_KEY.

CREATE TABLE IF NOT EXISTS webhooks_user (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  events_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  mailbox_ids_json JSONB, -- NULL = every mailbox owned by the user
  secret_enc JSONB NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL,
  deleted_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS webhooks_user_user_id_idx ON webhooks_user(user_id);
