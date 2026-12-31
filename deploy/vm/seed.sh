#!/usr/bin/env bash
# Seed a FRESHLY INITIALISED database for the public demo (deploy/vm). Runs on the server (and in the
# local rehearsal). Order:
#   1. verify the dump against its manifest (checksum, release id)
#   2. refuse a database that already holds serving tables (never reseed a live volume in place)
#   3. set the orescout_app and tileserv_ro passwords from .env (01_init.sql created them with
#      placeholders; nothing that uses them is running yet)
#   4. EF migrations as the database owner (the API image's migrations bundle)
#   5. restore the serving tables (definitions, rows, indexes), then replace the three metadata
#      tables' rows in one transaction and stamp public.meta.release_id
#   6. reapply grants (db/03_tile_publication.sql), ANALYZE
#   7. verify: row counts = manifest, every table has a spatial index, supported_region populated,
#      legality/display generations agree, release_id set
#
# Usage:  ./deploy/vm/seed.sh <seed-dir containing seed.dump + manifest.json>
#   env ENV_FILE      default deploy/vm/.env
#   env COMPOSE_FILE  default deploy/vm/docker-compose.prod.yml (absolute paths, ':'-separated)
# Prints no secret. Aborts on the first error.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
SEED_DIR="${1:?usage: seed.sh <seed-dir>}"
SEED_DIR="$(cd "$SEED_DIR" && pwd)"
ENV_FILE="${ENV_FILE:-$HERE/.env}"
export COMPOSE_FILE="${COMPOSE_FILE:-$HERE/docker-compose.prod.yml}"

die() { echo "✗ $*" >&2; exit 1; }
step() { echo; echo "== $* =="; }
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

[ -f "$ENV_FILE" ] || die "env file not found: $ENV_FILE"
set -a; # shellcheck disable=SC1090
. "$ENV_FILE"; set +a
for v in POSTGRES_PASSWORD ORESCOUT_APP_DB_PASSWORD TILESERV_DB_PASSWORD RELEASE_ID APP_REVISION; do
  [ -n "${!v:-}" ] || die "$v is not set in $ENV_FILE"
done
dc() { docker compose --env-file "$ENV_FILE" "$@"; }
psql_owner() { dc exec -T postgres psql -U postgres -d miningapp -v ON_ERROR_STOP=1 "$@"; }
# </dev/null: docker exec would otherwise swallow the stdin of any loop q() runs inside.
q() { psql_owner -tAq -c "$1" </dev/null; }

echo "target: project=${COMPOSE_PROJECT_NAME:-?}  files=$COMPOSE_FILE  release=$RELEASE_ID"

# ---- 1. manifest ---------------------------------------------------------------------------------
step "1. verify seed"
M="$SEED_DIR/manifest.json"; D="$SEED_DIR/seed.dump"
[ -f "$M" ] && [ -f "$D" ] || die "$SEED_DIR must contain manifest.json and seed.dump"
mfield() { python3 -c "import json,sys; d=json.load(open('$M')); print(eval(sys.argv[1]))" "$1"; }
[ "$(mfield 'd["release_id"]')" = "$RELEASE_ID" ] \
  || die "RELEASE_ID in .env ($RELEASE_ID) does not match the manifest ($(mfield 'd["release_id"]'))"
[ "$(sha256 "$D")" = "$(mfield 'd["dump"]["sha256"]')" ] || die "seed.dump checksum does not match the manifest"
python3 "$HERE/lib/manifest_counts.py" "$M" "$RELEASE_ID" "$HERE/../../db/03_tile_publication.sql" >/dev/null \
  || die "manifest failed validation (above)"
echo "  ✓ checksum and release id match"

# ---- 2. fresh target only ------------------------------------------------------------------------
step "2. target must be freshly initialised"
dc ps --status running postgres </dev/null | grep -q postgres || die "postgres is not running (docker compose up -d postgres first)"
# First boot: the entrypoint runs db/*.sql on a socket-only server, so a socket connection succeeds
# mid-init. Postgres listens on TCP only once init has finished, so wait for that (as CI does).
ready=0
for i in $(seq 1 150); do
  if dc exec -T postgres pg_isready -h 127.0.0.1 -U postgres -d miningapp </dev/null >/dev/null 2>&1; then ready=1; break; fi
  sleep 2
done
[ "$ready" = 1 ] || die "postgres did not finish initialising within 5 minutes (dc logs postgres)"
existing=$(q "SELECT count(*) FROM pg_tables WHERE schemaname='tiles'")
[ "$existing" = "0" ] || die "tiles already has $existing table(s). Never reseed a live volume: seed a NEW volume."
[ "$(q "SELECT to_regprocedure('orescout_rank(text)') IS NOT NULL")" = "t" ] \
  || die "classifier functions missing: was the volume initialised from db/*.sql?"
echo "  ✓ empty tiles schema, classifier present"

# ---- 3. role passwords ---------------------------------------------------------------------------
step "3. set role passwords"
# Passed as environment variables into psql's \getenv: never on a command line, never echoed.
APP_PW="$ORESCOUT_APP_DB_PASSWORD" TS_PW="$TILESERV_DB_PASSWORD" \
  dc exec -T -e APP_PW -e TS_PW postgres psql -U postgres -d miningapp -v ON_ERROR_STOP=1 -q <<'SQL'
\getenv app_pw APP_PW
\getenv ts_pw TS_PW
ALTER ROLE orescout_app PASSWORD :'app_pw';
ALTER ROLE tileserv_ro PASSWORD :'ts_pw';
SQL
echo "  ✓ orescout_app and tileserv_ro passwords set"

# ---- 4. migrations -------------------------------------------------------------------------------
step "4. EF migrations (as owner)"
# Development environment only so the API's startup guard (which forbids the owner account) lets
# the migrations bundle build its host; the connection string comes from the environment.
export ConnectionStrings__Postgres="Host=postgres;Port=5432;Database=miningapp;Username=postgres;Password=$POSTGRES_PASSWORD"
dc run --rm --no-deps -T -e ASPNETCORE_ENVIRONMENT=Development -e ConnectionStrings__Postgres \
  --entrypoint /app/efbundle api
unset ConnectionStrings__Postgres
echo "  ✓ migrations applied"

# ---- 5. restore ----------------------------------------------------------------------------------
step "5. restore serving tables + metadata"
dc exec -T postgres pg_restore -U postgres -d miningapp --no-owner --no-acl --exit-on-error -n tiles < "$D"
echo "  ✓ tiles restored"
{
  echo "TRUNCATE public.meta, public.supported_region, public.data_sources;"
  dc exec -T postgres pg_restore --data-only -n public -f - < "$D"
  echo "INSERT INTO public.meta (key, value) VALUES ('release_id', '$RELEASE_ID')"
  echo "  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;"
} | psql_owner -q --single-transaction
echo "  ✓ metadata replaced, release_id stamped"

# ---- 6. grants + statistics ----------------------------------------------------------------------
step "6. grants + ANALYZE"
psql_owner -q -f /docker-entrypoint-initdb.d/03_tile_publication.sql
psql_owner -q -c "GRANT SELECT ON ALL TABLES IN SCHEMA tiles TO orescout_app;" -c "ANALYZE;"
echo "  ✓ tile grants reapplied, statistics updated"

# ---- 7. verify -----------------------------------------------------------------------------------
step "7. verify"
fail=0
# public.meta gains exactly one row here (release_id, stamped in step 5) unless the export had it.
# Validate first (lib/manifest_counts.py): a malformed manifest must fail, never yield zero checks.
expected=$(python3 "$HERE/lib/manifest_counts.py" "$M" "$RELEASE_ID" "$HERE/../../db/03_tile_publication.sql") \
  || die "manifest failed validation (above)"
want_n=$(printf '%s\n' "$expected" | grep -c .)
checked=0
while IFS=$'\t' read -r table want; do
  [ -n "$table" ] || continue
  checked=$((checked+1))
  got=$(q "SELECT count(*) FROM $table")
  if [ "$got" = "$want" ]; then echo "  ✓ $table: $got rows"; else echo "  ✗ $table: $got rows, manifest says $want"; fail=1; fi
done <<< "$expected"
if [ "$checked" -eq "$want_n" ] && [ "$checked" -ge 12 ]; then echo "  ✓ all $checked manifest tables checked"; else echo "  ✗ only $checked of $want_n manifest tables checked"; fail=1; fi
nogist=$(q "SELECT string_agg(t.tablename, ' ') FROM pg_tables t WHERE t.schemaname='tiles'
            AND NOT EXISTS (SELECT 1 FROM pg_indexes i WHERE i.schemaname='tiles' AND i.tablename=t.tablename
                            AND i.indexdef ILIKE '%USING gist%')")
if [ -z "$nogist" ]; then echo "  ✓ every serving table has a spatial index"; else echo "  ✗ no spatial index: $nogist"; fail=1; fi
[ "$(q "SELECT count(*) FROM public.supported_region")" -gt 0 ] && echo "  ✓ supported_region populated" \
  || { echo "  ✗ supported_region empty"; fail=1; }
gens=$(q "SELECT (SELECT value FROM public.meta WHERE key='legality_generation') = (SELECT value FROM public.meta WHERE key='legality_display_generation')")
[ "$gens" = "t" ] && echo "  ✓ legality and display generations agree" || { echo "  ✗ generations disagree"; fail=1; }
[ "$(q "SELECT value FROM public.meta WHERE key='release_id'")" = "$RELEASE_ID" ] && echo "  ✓ release_id = $RELEASE_ID" \
  || { echo "  ✗ release_id not stamped"; fail=1; }
[ "$(q "SELECT count(*) FROM public.pins")" = "0" ] && echo "  ✓ public.pins exists and is empty" \
  || { echo "  ✗ public.pins is not empty"; fail=1; }

[ "$fail" -eq 0 ] || die "seed verification failed: do not start the public stack"
echo; echo "✓ seed complete for release $RELEASE_ID"
