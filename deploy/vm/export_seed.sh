#!/usr/bin/env bash
# Export the data seed for the public demo (deploy/vm). Runs on the LAPTOP, read-only against the
# local dev database. Writes, under backups/seed/<release-id>/ (gitignored):
#   seed.dump      pg_dump custom format: the allow-listed serving tables in `tiles` (definition,
#                  rows, constraints, indexes) plus the rows of public.meta, public.supported_region
#                  and public.data_sources. One dump = one consistent snapshot.
#   manifest.json  git SHA, release id, source dates, per-table row counts, dump checksum.
#   release.env    RELEASE_ID=... for deploy/vm/.env.
#
# NEVER included: public.pins (user data), staging.*, temporary *_new/*_old tables, EF history,
# roles, ownership or grants (the server initialises those from db/*.sql).
#
# Usage:  ./deploy/vm/export_seed.sh [outroot]
#   env PG_CONTAINER   dev Postgres container (default orescout-postgres)
set -euo pipefail
cd "$(dirname "$0")/../.."

PG_CONTAINER="${PG_CONTAINER:-orescout-postgres}"
OUTROOT="${1:-backups/seed}"
die() { echo "✗ $*" >&2; exit 1; }
psqlq() { docker exec -i "$PG_CONTAINER" psql -U postgres -d miningapp -v ON_ERROR_STOP=1 -tAq -c "$1"; }
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

# Serving tables = exactly the tile publication allow-list (db/03_tile_publication.sql). The API's
# own tile reads (tiles.legality_polygons) are a subset of it.
TABLES=$(sed -n '/ARRAY\[/,/\];/p' db/03_tile_publication.sql | grep -o "'[a-z0-9_]*'" | tr -d "'")
[ -n "$TABLES" ] || die "could not read the allow-list from db/03_tile_publication.sql"
META_TABLES="meta supported_region data_sources"

docker inspect "$PG_CONTAINER" >/dev/null 2>&1 || die "container $PG_CONTAINER is not running"
[ -z "$(git status --porcelain -- src web db deploy)" ] \
  || die "uncommitted changes under src/ web/ db/ deploy/: export from a clean, committed tree"

# ---- Refuse to export a database that is mid-rebuild ----------------------------------------------
no_refresh_lock() {
  for l in "${TMPDIR:-/tmp}"/orescout_refresh_*.lock; do
    [ -e "$l" ] && die "an ETL refresh is ${1:-running} (lock $l). Export when it has finished."
  done
  return 0
}
no_refresh_lock
leftovers=$(psqlq "SELECT string_agg(relname, ' ') FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
                   WHERE n.nspname='tiles' AND (relname LIKE '%\_new' OR relname LIKE '%\_old')")
[ -z "$leftovers" ] || die "temporary tables present in tiles (a rebuild in progress or interrupted): $leftovers"
gens=$(psqlq "SELECT COALESCE((SELECT value FROM public.meta WHERE key='legality_generation'),'')
              || '|' || COALESCE((SELECT value FROM public.meta WHERE key='legality_display_generation'),'')")
[ "${gens%%|*}" != "" ] && [ "${gens%%|*}" = "${gens##*|}" ] \
  || die "legality and display generations disagree or are unset ($gens): run display_sync_check.sh"
regions=$(psqlq "SELECT count(*) FROM public.supported_region")
[ "$regions" -gt 0 ] || die "public.supported_region is empty: the in-region gate would be disabled"
for t in $TABLES; do
  [ "$(psqlq "SELECT to_regclass('tiles.$t') IS NOT NULL")" = "t" ] || die "tiles.$t does not exist"
done

# ---- Dump ------------------------------------------------------------------------------------------
GIT_SHA=$(git rev-parse --short=12 HEAD)
TMP="$OUTROOT/.export-$$"
mkdir -p "$TMP"
trap 'rm -rf "$TMP"' EXIT

# The dump is one consistent snapshot, but the manifest's counts and metadata are read with
# separate queries. Read them BEFORE and AFTER the dump: if anything changed in between (a refresh
# started), the manifest might not describe the dump, so abort instead of publishing it.
fingerprint() {
  local c=""
  for t in $TABLES; do c+="\"tiles.$t\": $(psqlq "SELECT count(*) FROM tiles.$t"), "; done
  for t in $META_TABLES; do c+="\"public.$t\": $(psqlq "SELECT count(*) FROM public.$t"), "; done
  printf '%s\n%s\n' "{${c%, }}" "$(psqlq "SELECT json_object_agg(key, value ORDER BY key) FROM public.meta")"
}
echo "Recording row counts and metadata before the dump…"
before=$(fingerprint)

targs=""; for t in $TABLES; do targs+=" -t tiles.$t"; done
for t in $META_TABLES; do targs+=" -t public.$t"; done
echo "Dumping $(echo $TABLES | wc -w | tr -d ' ') serving tables + metadata from $PG_CONTAINER (this takes a while)…"
# shellcheck disable=SC2086
docker exec "$PG_CONTAINER" pg_dump -U postgres -d miningapp -Fc -Z 6 --no-owner --no-acl $targs > "$TMP/seed.dump"
DUMP_SHA=$(sha256 "$TMP/seed.dump")
RELEASE_ID="r${GIT_SHA:0:8}-${DUMP_SHA:0:8}"

echo "Re-checking row counts and metadata after the dump…"
no_refresh_lock "running now (it started during the export)"
after=$(fingerprint)
[ "$before" = "$after" ] \
  || die "row counts or public.meta changed while dumping (a refresh started?): the manifest would not match the dump. Nothing was published; export again when the database is quiet."
counts=$(printf '%s\n' "$after" | sed -n 1p)
metajson=$(printf '%s\n' "$after" | sed -n 2p)

OUT="$OUTROOT/$RELEASE_ID"
mkdir -p "$OUT"
mv "$TMP/seed.dump" "$OUT/seed.dump"
# JSON fragments are passed as arguments and parsed as JSON (never pasted into Python source).
python3 - "$OUT/manifest.json" "$RELEASE_ID" "$GIT_SHA" "$DUMP_SHA" "$(wc -c < "$OUT/seed.dump" | tr -d ' ')" "$counts" "$metajson" <<'PY'
import json, sys, datetime
out, rid, sha, dsha, size, counts, meta = sys.argv[1:8]
json.dump({
  "release_id": rid,
  "git_sha": sha,
  "exported_at": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
  "dump": {"file": "seed.dump", "sha256": dsha, "bytes": int(size)},
  "tables": json.loads(counts),
  "meta": json.loads(meta),
}, open(out, "w"), indent=2)
PY
echo "RELEASE_ID=$RELEASE_ID" > "$OUT/release.env"

echo "✓ seed exported: $OUT"
echo "  release id : $RELEASE_ID"
echo "  dump       : $(du -h "$OUT/seed.dump" | cut -f1)  sha256 ${DUMP_SHA:0:16}…"
echo "  claims as of: $(python3 -c "import json;print(json.load(open('$OUT/manifest.json'))['meta'].get('claims_as_of'))")"
