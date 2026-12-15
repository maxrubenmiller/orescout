#!/usr/bin/env bash
# Bring an EXISTING database up to the current role/grant model (review SR-005/SR-037/SR-040).
# A fresh database gets all of this from db/*.sql on first boot plus the EF migrations; this is the
# one-time (and safe-to-repeat) path for a database created before those files changed.
#
# What it does, all idempotent:
#   1. re-runs db/01_init.sql: creates the orescout_app role if missing, revokes PUBLIC's access to
#      schema `public`, removes the old blanket tileserv_ro default grant on `tiles`, and grants
#      orescout_app what the API reads/writes (tiles.*, meta, supported_region, data_sources,
#      public.pins, the orescout_* functions)
#   2. applies db/03_tile_publication.sql: tileserv_ro may read exactly the allow-listed layers
#   3. if ORESCOUT_APP_DB_PASSWORD is set, sets orescout_app's password to it (otherwise the
#      local-dev default from 01_init.sql stays — fine on a laptop, never on a server)
#
# It does not create, drop or modify any table or row.
#
# Usage:  ./scripts/ops/apply_db_roles.sh
#   PSQL="psql postgresql://owner@host/db" ./scripts/ops/apply_db_roles.sh   # non-docker database
# Runs as the database owner/superuser (default: postgres in the compose container).
set -euo pipefail
cd "$(dirname "$0")/../.."

PSQL="${PSQL:-docker compose exec -T postgres psql -U postgres -d miningapp}"

run_file() {
  echo "[roles] applying $1"
  eval "$PSQL -v ON_ERROR_STOP=1 -q" < "$1" >/dev/null
}

run_file db/01_init.sql
run_file db/03_tile_publication.sql

if [ -n "${ORESCOUT_APP_DB_PASSWORD:-}" ]; then
  echo "[roles] setting orescout_app password from ORESCOUT_APP_DB_PASSWORD"
  # Sent on stdin (never on a command line, so it stays out of process listings) as a standard
  # SQL string literal: single quotes doubled; backslashes are literal (standard_conforming_strings).
  lit=$(printf '%s' "$ORESCOUT_APP_DB_PASSWORD" | sed "s/'/''/g")
  printf "ALTER ROLE orescout_app PASSWORD '%s';\n" "$lit" | eval "$PSQL -v ON_ERROR_STOP=1 -q" >/dev/null
fi

echo "[roles] done. Check with: ./scripts/test/tile_publication_check.sh"
