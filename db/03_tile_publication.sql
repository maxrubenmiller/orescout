-- ============================================================================
-- OreScout — tile publication allow-list (review SR-037 / SR-014 / SR-040)
--
-- pg_tileserv publishes every table its role (tileserv_ro) can SELECT. This file is the ONE
-- place that decides which tables that is. It grants SELECT on each listed table that exists and
-- revokes it from every other table in `tiles`, so:
--   * a new layer is published only after it is added to the list below, and
--   * a leftover tiles.*_new / *_old from a failed or interrupted build is never published.
--
-- Run by: the postgres entrypoint on first boot (no tiles tables yet, so a no-op), every
-- atomic_swap and in-place build in scripts/etl (refresh_lib.sh: publish_tiles), and
-- scripts/ops/apply_db_roles.sh. Idempotent and transaction-safe: it is executed INSIDE the
-- atomic_swap transaction so a swapped-in table is never visible without its grant.
-- No BEGIN/COMMIT here for that reason.
--
-- The list must match the tile sources the frontend loads (web/src/map/style.ts).
-- scripts/test/tile_publication_check.sh verifies the live grants against it.
-- ============================================================================

DO $$
DECLARE
  published text[] := ARRAY[
    'legality_display',            -- legality fill (display partition)
    'legality_display_lowzoom',    -- legality fill, low zoom
    'legality_polygons',           -- legality outline (also the verdict source)
    'legality_lowzoom',            -- legality outline, low zoom
    'claims_polygons',
    'waterways',
    'mrds',
    'prospectivity',
    'access'
  ];
  t record;
BEGIN
  FOR t IN SELECT c.relname FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'tiles' AND c.relkind IN ('r', 'v', 'm', 'p', 'f')
  LOOP
    IF t.relname = ANY (published) THEN
      EXECUTE format('GRANT SELECT ON tiles.%I TO tileserv_ro', t.relname);
    ELSE
      EXECUTE format('REVOKE ALL ON tiles.%I FROM tileserv_ro', t.relname);
    END IF;
  END LOOP;
END
$$;
