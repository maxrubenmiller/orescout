#!/usr/bin/env bash
# Tile publication gate. Read-only.
#
# pg_tileserv publishes every table tileserv_ro can SELECT, so the set of readable tables IS the
# public map surface. This asserts it equals the allow-list in db/03_tile_publication.sql — no more
# (a leftover tiles.*_new, a new table nobody reviewed) and no less (a swapped-in layer that lost
# its grant) — and that user data in `public` is unreachable by the tile server.
#
# Usage:  ./scripts/test/tile_publication_check.sh [tileserv_index_url]
#   The optional URL (default http://localhost:7800/index.json) is also checked if reachable.
#   env PSQL       psql command for the target DB (default: this repo's dev compose stack)
#   env INDEX_CMD  command that prints the target pg_tileserv index.json instead of curl-ing the URL
#                  (deploy/vm probes from inside the private network; no port is ever exposed)
#   env STRICT=1   an unreachable index is a FAILURE, not a skip (release gates use this)
set -uo pipefail
cd "$(dirname "$0")/../.."

PSQL="${PSQL:-docker compose exec -T postgres psql -U postgres -d miningapp}"
INDEX_URL="${1:-http://localhost:7800/index.json}"
ALLOW_FILE="db/03_tile_publication.sql"

pass=0; fail=0
ok()  { pass=$((pass+1)); echo "  ✓ $1"; }
bad() { fail=$((fail+1)); echo "  ✗ $1"; }
q() {
  local out
  out=$(eval "$PSQL -v ON_ERROR_STOP=1 -tAq -c \"\$1\"") || { echo "✗ psql failed: $1" >&2; exit 2; }
  printf '%s' "$out"
}

# The allow-list, read from the SQL file itself so there is only one copy of it.
allow=$(sed -n '/ARRAY\[/,/\];/p' "$ALLOW_FILE" | grep -o "'[a-z0-9_]*'" | tr -d "'" | sort)
[ -n "$allow" ] || { echo "✗ could not read the allow-list from $ALLOW_FILE" >&2; exit 2; }

echo "== A. tileserv_ro can read exactly the allow-listed tiles tables =="
readable=$(q "SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'tiles' AND c.relkind IN ('r','v','m','p','f')
                AND has_table_privilege('tileserv_ro', c.oid, 'SELECT') ORDER BY 1" | sort)
existing=$(q "SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'tiles' AND c.relkind IN ('r','v','m','p','f') ORDER BY 1" | sort)
[ -n "$existing" ] || bad "no tables in schema tiles at all (expected the published layers)"

extra=$(comm -23 <(printf '%s\n' "$readable") <(printf '%s\n' "$allow") | sed '/^$/d')
[ -z "$extra" ] && ok "no table outside the allow-list is readable" \
  || bad "readable but NOT allow-listed: $(echo $extra)"
missing=$(comm -13 <(printf '%s\n' "$readable") <(printf '%s\n' "$allow") | sed '/^$/d')
[ -z "$missing" ] && ok "every allow-listed layer is readable ($(echo "$allow" | wc -l | tr -d ' '))" \
  || bad "allow-listed but not readable (missing table or lost grant): $(echo $missing)"
default_acl=$(q "SELECT count(*) FROM pg_default_acl d JOIN pg_namespace n ON n.oid = d.defaclnamespace
                 WHERE n.nspname = 'tiles' AND d.defaclacl::text LIKE '%tileserv_ro=%'")
[ "$default_acl" = "0" ] && ok "no default privilege auto-publishes new tiles tables" \
  || bad "a default privilege still grants new tiles tables to tileserv_ro"
leftovers=$(printf '%s\n' "$existing" | grep -E '_(new|old)$' || true)
[ -z "$leftovers" ] || echo "  · note: unpublished build leftovers present: $(echo $leftovers)"

echo "== B. user data is unreachable by the tile server =="
[ "$(q "SELECT has_table_privilege('tileserv_ro', 'public.pins', 'SELECT')")" = "f" ] \
  && ok "tileserv_ro cannot read public.pins" || bad "tileserv_ro CAN read public.pins"
pub_tables=$(q "SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'public' AND c.relkind IN ('r','v','m','p','f')
                  AND has_table_privilege('tileserv_ro', c.oid, 'SELECT')
                  AND c.relname NOT IN ('spatial_ref_sys','geometry_columns','geography_columns')")
[ -z "$pub_tables" ] && ok "tileserv_ro reads no app table in public (PostGIS catalogs only)" \
  || bad "tileserv_ro can read public tables: $(echo $pub_tables)"
[ "$(q "SELECT count(*) FROM pg_namespace n, aclexplode(n.nspacl) a
         WHERE n.nspname = 'public' AND a.grantee = 0")" = "0" ] \
  && ok "PUBLIC has no privilege on schema public" || bad "PUBLIC still has a privilege on schema public"

echo "== C. pg_tileserv's published layer list (if reachable) =="
if [ -n "${INDEX_CMD:-}" ]; then
  idx=$(eval "$INDEX_CMD"); idx_rc=$?
else
  idx=$(curl -q -sf --max-time 5 "$INDEX_URL"); idx_rc=$?
fi
if [ "$idx_rc" -eq 0 ] && [ -n "$idx" ]; then
  layers=$(printf '%s' "$idx" | python3 -c 'import json,sys; print("\n".join(sorted(json.load(sys.stdin))))')
  expected=$(printf '%s\n' "$allow" | sed 's/^/tiles./')
  # Only allow-listed tables that exist can appear.
  expected=$(comm -12 <(printf '%s\n' "$expected") <(printf '%s\n' "$existing" | sed 's/^/tiles./'))
  [ "$layers" = "$expected" ] && ok "index.json lists exactly the allow-listed layers" \
    || bad "index.json layers differ: got [$(echo $layers)] want [$(echo $expected)]"
elif [ "${STRICT:-0}" = "1" ]; then
  bad "pg_tileserv index not reachable (${INDEX_CMD:-$INDEX_URL}) and STRICT=1"
else
  echo "  · skipped: $INDEX_URL not reachable"
fi

echo "== tile publication: $pass passed, $fail failed =="
[ "$fail" -eq 0 ]
