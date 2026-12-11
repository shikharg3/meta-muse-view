-- Store every money figure in USD (src/lib/fx.ts). Additive only: safe to apply while the previous
-- build still runs — it reads none of this. Apply explicitly, BEFORE deploying the build:
--
--   ssh root@159.65.110.111 "sudo -u postgres psql -d meta -v ON_ERROR_STOP=1 -1 -f -" < deploy/ddl/2026-12-11-fx-usd.sql
--
-- After the deploy, the first refresh cycle converts the rows already stored for non-USD accounts
-- (`convertLegacyFx`, logged as "[sync] legacy USD conversion"). To run it by hand instead, stop
-- meta-sync and run `bun run src/sync/worker.ts --convert-fx`.

CREATE TABLE IF NOT EXISTS fx_rates (
  currency text NOT NULL,
  date date NOT NULL,
  usd_per_unit double precision NOT NULL,
  rate_date date NOT NULL,
  source text NOT NULL,
  fetched_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (currency, date)
);
ALTER TABLE fx_rates OWNER TO meta;

ALTER TABLE insights_daily
  ADD COLUMN IF NOT EXISTS source_currency text,
  ADD COLUMN IF NOT EXISTS fx_rate double precision,
  ADD COLUMN IF NOT EXISTS spend_local double precision;

ALTER TABLE insights_breakdown_daily
  ADD COLUMN IF NOT EXISTS source_currency text,
  ADD COLUMN IF NOT EXISTS fx_rate double precision,
  ADD COLUMN IF NOT EXISTS spend_local double precision;

ALTER TABLE import_batches
  ADD COLUMN IF NOT EXISTS currency text,
  ADD COLUMN IF NOT EXISTS spend_local double precision;
