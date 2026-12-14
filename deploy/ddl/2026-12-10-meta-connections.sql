-- One Meta connection per Business Manager (src/lib/meta-connections.ts). PHASE 1: additive only,
-- safe to apply while the previous build still runs — it reads none of this. Apply explicitly:
--
--   ssh root@159.65.110.111 "sudo -u postgres psql -d meta -v ON_ERROR_STOP=1 -1 -f -" < deploy/ddl/2026-12-10-meta-connections.sql
--
-- Phase 2 (dropping the singleton's Meta columns and token_health) is in the comment above
-- `metaConnections` in src/db/schema.ts. Run it only once this build is the one deployed.

CREATE TABLE IF NOT EXISTS meta_connections (
  id text PRIMARY KEY,
  label text NOT NULL,
  bm_id text NOT NULL UNIQUE,
  app_id text NOT NULL UNIQUE,
  app_secret_enc text NOT NULL,
  token_enc text NOT NULL,
  api_version text NOT NULL DEFAULT 'v25.0',
  account_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  enabled boolean NOT NULL DEFAULT true,
  checked_at timestamptz,
  is_valid boolean,
  scopes jsonb,
  note text,
  tier text,
  synced_at timestamptz,
  sync_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE meta_connections OWNER TO meta;

ALTER TABLE accounts ADD COLUMN IF NOT EXISTS connection_id text;

-- The existing singleton becomes the first connection, health and all. Encrypted values copy
-- verbatim (same APP_ENCRYPTION_KEY). Skipped when incomplete — then add it in Settings instead.
INSERT INTO meta_connections (id, label, bm_id, app_id, app_secret_enc, token_enc, api_version,
                              account_ids, checked_at, is_valid, scopes, note, tier)
SELECT 'primary', 'DOT', c.business_id, c.app_id, c.app_secret_enc, c.system_user_token_enc,
       coalesce(c.api_version, 'v25.0'), coalesce(c.account_ids, '[]'::jsonb),
       t.checked_at, t.is_valid, t.scopes, t.note, t.tier
FROM meta_credentials c LEFT JOIN token_health t ON t.id = 'singleton'
WHERE c.id = 'singleton' AND c.system_user_token_enc IS NOT NULL
  AND c.app_secret_enc IS NOT NULL AND c.business_id <> '' AND c.app_id <> ''
ON CONFLICT DO NOTHING;

-- Every account the old token read is the primary connection's. CSV-imported accounts (an upload
-- in import_batches) stay unassigned: no token can read them.
UPDATE accounts SET connection_id = 'primary'
WHERE connection_id IS NULL
  AND EXISTS (SELECT 1 FROM meta_connections WHERE id = 'primary')
  AND id NOT IN (SELECT account_id FROM import_batches);
