-- ============================================================================
-- OreScout — database bootstrap (docs/planning/PROJECT_PLAN.md §6.5 / §6.8 / §6.11)
--
-- Owns: extensions, schemas, the low-privilege pg_tileserv role, the API's
-- least-privilege application role, the `meta` table, and the `supported_region`
-- table used by the Stage-0 in-region gate.
--
-- Does NOT own `public.pins` — that table belongs to EF Core migrations (§6.11).
-- Does NOT own the spatial layers — `tiles.legality_polygons` is built by the ETL
-- unify step and `tiles.claims_polygons` by the nightly claims job.
--
-- Idempotent: safe to re-run.
-- ============================================================================

-- ---- Extensions ------------------------------------------------------------
CREATE EXTENSION IF NOT EXISTS postgis;

-- ---- Schemas ---------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS tiles;     -- tile-served layers ONLY (pg_tileserv sees this)
CREATE SCHEMA IF NOT EXISTS staging;   -- raw ETL loads; intermediate, never tile-served

-- ---- Roles -------------------------------------------------------------------
-- The passwords below are LOCAL-DEV defaults, like POSTGRES_PASSWORD in docker-compose.yml.
-- A real deployment changes them (ALTER ROLE ... PASSWORD, or scripts/ops/apply_db_roles.sh
-- with ORESCOUT_APP_DB_PASSWORD set).
DO $$
BEGIN
  -- pg_tileserv connects as this role.
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tileserv_ro') THEN
    CREATE ROLE tileserv_ro LOGIN PASSWORD 'tileserv';
  END IF;
  -- The API connects as this role (review SR-005): it reads reference data and owns no
  -- objects, so it cannot run DDL. EF migrations run separately as the owner (see README).
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'orescout_app') THEN
    CREATE ROLE orescout_app LOGIN PASSWORD 'orescout_app'
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END
$$;

-- ---- Schema access -----------------------------------------------------------
-- PUBLIC (every role, present and future) gets nothing on `public` by default (review SR-040);
-- the two login roles are granted USAGE explicitly. tileserv_ro needs it only because PostGIS
-- (geometry type, ST_* functions) lives in `public`. USAGE does not grant access to any table:
-- tileserv_ro holds no table privilege in `public`, so public.pins can never become a tile.
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO tileserv_ro, orescout_app;
GRANT USAGE ON SCHEMA tiles  TO tileserv_ro, orescout_app;

-- ---- Tile publication is opt-in (review SR-037/SR-014) -------------------------
-- tileserv_ro may read ONLY the layers listed in db/03_tile_publication.sql, which the ETL
-- re-applies after every build/swap. There is deliberately no default grant: a new table, or a
-- leftover tiles.*_new from a failed build, is not published until someone adds it to the list.
-- The REVOKE removes the blanket default grant older databases were created with.
ALTER DEFAULT PRIVILEGES IN SCHEMA tiles REVOKE SELECT ON TABLES FROM tileserv_ro;

-- ---- orescout_app: what the API reads and writes --------------------------------
-- tiles.*: the API reads tiles.legality_polygons. The ETL replaces tiles tables by rename, so the
-- grant must follow new tables: default privileges cover tables created by the ETL's role.
GRANT SELECT ON ALL TABLES IN SCHEMA tiles TO orescout_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA tiles GRANT SELECT ON TABLES TO orescout_app;

-- ---- meta: data-vintage surfaced via GET /api/v1/meta ----------------------
-- Populated by the ETL pipelines; read by the API. Key/value keeps it open-ended.
CREATE TABLE IF NOT EXISTS public.meta (
    key        text PRIMARY KEY,
    value      text,
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- Seed the known keys (values filled in by ETL; NULL = "not yet loaded").
INSERT INTO public.meta (key, value) VALUES
    ('padus_version', NULL),
    ('padus_date',    NULL),
    ('sma_date',      NULL),
    ('claims_as_of',  NULL)
ON CONFLICT (key) DO NOTHING;

-- ---- supported_region: the 8-state boundary (Stage-0 in-region gate, §6.4) --
-- Populated by the ETL from the 8-state subset of us-states.geojson. Until then
-- it is empty; orescout_in_region() treats an empty table as "gate disabled"
-- (returns true) so local dev works before the ETL has run — see 02_classifier.sql.
CREATE TABLE IF NOT EXISTS public.supported_region (
    state_code text PRIMARY KEY,
    geom       geometry(MultiPolygon, 4326) NOT NULL
);
CREATE INDEX IF NOT EXISTS supported_region_geom_idx
    ON public.supported_region USING GIST (geom);

-- ---- data_sources: per-source freshness registry (docs/DATA_REFRESH_PLAN.md) --
-- One row per data source: vintage, when we last refreshed it, how old is too old
-- (NULL = static source), and the last refresh-gate outcome. Written by the ETL
-- jobs (scripts/etl/refresh_lib.sh stamp_source); read by GET /api/v1/meta and
-- the UI freshness badges. Backfill for pre-registry DBs: scripts/etl/backfill_data_sources.sql.
CREATE TABLE IF NOT EXISTS public.data_sources (
    source_key       text PRIMARY KEY,
    role             text,          -- base | confirm_open | claims | reference (§6.13 vocabulary)
    vintage          text,
    refreshed_at     timestamptz,
    max_age_days     int,           -- NULL = static, never stale
    last_gate_status text,
    upstream_ref     text,
    upstream_watermark text,     -- last observed upstream version marker (check_upstream.sh)
    updated_at       timestamptz NOT NULL DEFAULT now()
);

-- ---- orescout_app grants on public objects ------------------------------------
-- Read-only reference tables (GET /meta, the Stage-0 gate, the freshness registry).
GRANT SELECT ON public.meta, public.supported_region, public.data_sources TO orescout_app;

-- public.pins is created by the EF migrations, which grant on it themselves. The block below
-- covers re-running this file against an existing database (scripts/ops/apply_db_roles.sh).
-- pins uses gen_random_uuid() keys, so there is no sequence to grant.
DO $$
BEGIN
  IF to_regclass('public.pins') IS NOT NULL THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.pins TO orescout_app;
  END IF;
END
$$;

-- The classifier functions (db/02_classifier.sql) are not for PUBLIC either; 02 grants them on
-- creation, and this covers re-runs against an existing database. No-op on a fresh one.
DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p
           JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'public' AND p.proname LIKE 'orescout\_%'
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO orescout_app', f);
  END LOOP;
END
$$;
