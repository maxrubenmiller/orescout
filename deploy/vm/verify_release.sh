#!/usr/bin/env bash
# Production-safe release verification for the public demo (deploy/vm). Read-only and
# non-disruptive: it stops nothing, restarts nothing and writes nothing. Run it after seeding and
# starting the internal services and BEFORE starting cloudflared; run it again after any deploy or
# rollback. rehearse.sh runs the same script, then adds failure simulations that stay local.
#
# Every target is named explicitly; there are no defaults, so it can never fall back to the
# development stack:
#
#   ./deploy/vm/verify_release.sh \
#       --project  orescout-prod                  # compose project under test
#       --env-file /opt/orescout/deploy/vm/.env   # its .env (APP_REVISION, RELEASE_ID, keys)
#       --manifest ~/seed/<release-id>/manifest.json
#       --base     http://172.30.10.3             # the gateway on the private edge network
#      [--compose-files /abs/a.yml:/abs/b.yml]    # default: docker-compose.prod.yml beside this script
#      [--allow-port 127.0.0.1:8088]              # rehearsal only: the one published port allowed
#
# On the server, the host reaches the gateway's fixed address (172.30.10.3) directly, so nothing is
# published even briefly. Exit 0 only when every check passed. Needs: docker, curl, python3.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"

usage() { sed -n '2,20p' "$0"; exit 2; }
die() { echo "✗ $*" >&2; exit 2; }
PROJECT="" ENV_FILE="" MANIFEST="" BASE="" FILES="$HERE/docker-compose.prod.yml" ALLOW_PORT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --project) PROJECT="${2:-}"; shift 2 ;;
    --env-file) ENV_FILE="${2:-}"; shift 2 ;;
    --manifest) MANIFEST="${2:-}"; shift 2 ;;
    --base) BASE="${2%/}"; shift 2 ;;
    --compose-files) FILES="${2:-}"; shift 2 ;;
    --allow-port) ALLOW_PORT="${2:-}"; shift 2 ;;
    -h|--help) usage ;;
    *) echo "unknown argument: $1" >&2; usage ;;
  esac
done
[ -n "$PROJECT" ] && [ -n "$ENV_FILE" ] && [ -n "$MANIFEST" ] && [ -n "$BASE" ] || usage
[ -f "$ENV_FILE" ] || die "env file not found: $ENV_FILE"
[ -f "$MANIFEST" ] || die "manifest not found: $MANIFEST"
command -v python3 >/dev/null || die "python3 is required"
abspath() { echo "$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"; }
ENV_FILE=$(abspath "$ENV_FILE"); MANIFEST=$(abspath "$MANIFEST")   # sub-checks run from the repo root

set -a; # shellcheck disable=SC1090
. "$ENV_FILE"; set +a
[ -z "${COMPOSE_PROJECT_NAME:-}" ] || [ "$COMPOSE_PROJECT_NAME" = "$PROJECT" ] \
  || die "--project $PROJECT but $ENV_FILE says COMPOSE_PROJECT_NAME=$COMPOSE_PROJECT_NAME"
export COMPOSE_PROJECT_NAME="$PROJECT" COMPOSE_FILE="$FILES"
: "${APP_REVISION:?APP_REVISION missing from $ENV_FILE}" "${RELEASE_ID:?RELEASE_ID missing from $ENV_FILE}"
: "${ORESCOUT_API_KEY:?ORESCOUT_API_KEY missing from $ENV_FILE}"
dc() { docker compose --env-file "$ENV_FILE" "$@"; }
# Every psql goes to THIS project's postgres container (never `docker compose` defaults).
PSQL="docker compose --env-file $ENV_FILE exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d miningapp"
q() { $PSQL -tAq -c "$1" </dev/null; }

pass=0; fail=0
ok()  { pass=$((pass+1)); echo "  ✓ $1"; }
bad() { fail=$((fail+1)); echo "  ✗ $1"; }
# curl -q first: a personal ~/.curlrc with --retry would re-send and concatenate bodies.
# A failed or truncated transfer reports "curl<N>" (curl's exit code), never a bare HTTP status.
code() { local c rc; rc=0; c=$(curl -q -s -o /dev/null -m 20 -w '%{http_code}' "$@") || rc=$?; [ "$rc" -eq 0 ] && echo "$c" || echo "curl$rc"; }
hdr()  { curl -q -s -m 20 -D - -o /dev/null "$@" | tr -d '\r'; }
expect_code() { local want="$1" label="$2"; shift 2; local got; got=$(code "$@"); [ "$got" = "$want" ] && ok "$label → $got" || bad "$label → $got (want $want)"; }
# One GET: its status and its single Cache-Control value, checked together (lib/http_check.py).
# Strict on purpose: a second, contradicting Cache-Control line must fail, not hide behind a grep.
cache_check() { local label="$1" status="$2" want="$3" url="$4" h out
  local rc; h=$(mktemp); rc=0; curl -q -s -m 20 -D "$h" -o /dev/null "$url" || rc=$?
  if [ "$rc" -ne 0 ]; then
    bad "$label: transfer failed (curl exit $rc)"
  elif out=$(python3 "$HERE/lib/http_check.py" "$h" --status "$status" --cache-control "$want"); then
    ok "$label → $status, Cache-Control: $want"
  else
    bad "$label: $out"
  fi
  rm -f "$h"; }
json() { python3 -c "import json,sys; d=json.load(sys.stdin); print($1)" 2>/dev/null; }
step() { echo; echo "== $1 =="; }

# ---- 0. Target identity: refuse to test anything but the named project and release ----------
step "Target"
echo "  project=$PROJECT  base=$BASE  APP_REVISION=$APP_REVISION  RELEASE_ID=$RELEASE_ID"
echo "  compose files=$COMPOSE_FILE"
pg_cid=$(dc ps -q postgres 2>/dev/null)
[ -n "$pg_cid" ] || die "no running postgres container in compose project '$PROJECT'"
[ "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$pg_cid")" = "$PROJECT" ] \
  || die "postgres container does not belong to project '$PROJECT'"
db_rid=$(q "SELECT value FROM public.meta WHERE key='release_id'") || die "cannot query the project's database"
[ "$db_rid" = "$RELEASE_ID" ] || die "database is on release '${db_rid:-<none>}', .env says '$RELEASE_ID': wrong target"
[ "$(python3 -c "import json; print(json.load(open('$MANIFEST'))['release_id'])")" = "$RELEASE_ID" ] \
  || die "manifest is for a different release than $RELEASE_ID"
ok "database release_id = $RELEASE_ID (project $PROJECT)"

for svc in api caddy pg_tileserv; do
  cid=$(dc ps -q "$svc" 2>/dev/null)
  [ -n "$cid" ] && [ "$(docker inspect -f '{{.State.Running}}' "$cid")" = "true" ] && ok "$svc running" || bad "$svc not running"
done
img_api=$(docker inspect -f '{{.Config.Image}}' "$(dc ps -q api)" 2>/dev/null)
img_web=$(docker inspect -f '{{.Config.Image}}' "$(dc ps -q caddy)" 2>/dev/null)
[ "$img_api" = "orescout/api:$APP_REVISION" ] && ok "api image $img_api" || bad "api image is '$img_api', want orescout/api:$APP_REVISION"
[ "$img_web" = "orescout/web:$APP_REVISION-$RELEASE_ID" ] && ok "gateway image $img_web" || bad "gateway image is '$img_web', want orescout/web:$APP_REVISION-$RELEASE_ID"
page_rev=$(curl -q -s -m 20 "$BASE/" | sed -n 's/.*<meta name="orescout-revision" content="\([^"]*\)".*/\1/p' | head -1)
[ "$page_rev" = "$APP_REVISION" ] && ok "page revision = $page_rev" || bad "page revision is '${page_rev:-<none>}', want $APP_REVISION"
meta_rid=$(curl -q -s -m 20 "$BASE/api/v1/meta" | json 'd.get("releaseId")')
[ "$meta_rid" = "$RELEASE_ID" ] && ok "/meta releaseId = $meta_rid" || bad "/meta releaseId is '${meta_rid:-<none>}'"

# ---- 1. Seed agrees with its manifest --------------------------------------------------------
step "Seed vs manifest"
# Validate first (lib/manifest_counts.py): a malformed manifest must fail, never yield zero checks.
if expected=$(python3 "$HERE/lib/manifest_counts.py" "$MANIFEST" "$RELEASE_ID" "$REPO/db/03_tile_publication.sql"); then
  want_n=$(printf '%s\n' "$expected" | grep -c .)
  checked=0
  while IFS=$'\t' read -r table want; do
    [ -n "$table" ] || continue
    checked=$((checked+1))
    got=$(q "SELECT count(*) FROM $table")
    [ "$got" = "$want" ] && ok "$table: $got rows" || bad "$table: ${got:-?} rows, manifest says $want"
  done <<< "$expected"
  [ "$checked" -eq "$want_n" ] && [ "$checked" -ge 12 ] && ok "all $checked manifest tables checked" || bad "only $checked of $want_n manifest tables checked"
else
  bad "manifest failed validation (above): table counts not checked"
fi
claims_db=$(q "SELECT value FROM public.meta WHERE key='claims_as_of'")
claims_mf=$(python3 -c "import json; print(json.load(open('$MANIFEST'))['meta'].get('claims_as_of') or '')")
[ -n "$claims_db" ] && [ "$claims_db" = "$claims_mf" ] && ok "claims snapshot date = $claims_db" || bad "claims_as_of: db '$claims_db', manifest '$claims_mf'"

# ---- 2. Health ---------------------------------------------------------------------------------
step "Health"
h=$(curl -q -s -m 20 "$BASE/api/v1/health")
[ "$(printf '%s' "$h" | json 'd["checks"]["postgis"]')" = "ok" ] && ok "postgis ok" || bad "postgis: $h"
[ "$(printf '%s' "$h" | json 'd["checks"]["tileserv"]')" = "ok" ] && ok "pg_tileserv ok" || bad "tileserv: $h"

# ---- 3. Verdicts and data agreement -------------------------------------------------------------
step "Verdicts (Tier-B golden coordinates through the gateway)"
# Tier-B: 52 representative assessments; each must match its pinned verdict AND the baked tiles.
log=$(mktemp)
if (cd "$REPO" && PSQL="$PSQL" ORESCOUT_API_KEY=none ./scripts/run-tier-b.sh "$BASE/api/v1") >"$log" 2>&1; then
  ok "Tier-B: $(grep -Eo '[0-9]+ passed, [0-9]+ failed' "$log" | tail -1 || echo pass)"
else
  bad "Tier-B failed (log: $log)"; tail -5 "$log" | sed 's/^/      /'
fi
if (cd "$REPO" && PSQL="$PSQL" ./scripts/test/display_sync_check.sh) >"$log.d" 2>&1; then ok "display sync"; else bad "display sync (log: $log.d)"; fi
if (cd "$REPO" && PSQL="$PSQL" INDEX_CMD="docker compose --env-file $ENV_FILE exec -T caddy wget -qO- http://pg_tileserv:7800/index.json" STRICT=1 \
      ./scripts/test/tile_publication_check.sh) >"$log.t" 2>&1; then
  ok "tile publication (strict, internal catalog included)"
else
  bad "tile publication (log: $log.t)"
fi

# ---- 4. Tiles --------------------------------------------------------------------------------
step "Tiles"
tile="$BASE/tiles/$RELEASE_ID/tiles.legality_display_lowzoom/6/11/24.pbf"
t=$(curl -q -s -m 20 "$tile" | python3 "$HERE/lib/mvt_check.py" legality_display_lowzoom) && ok "known tile is a real vector tile ($t)" || bad "known tile: $t"
# Browsers keep static tiles a day, Cloudflare (s-maxage) 30 days: the release id is in the URL.
cache_check "static tile" 200 "public, max-age=86400, s-maxage=2592000" "$tile"
cache_check "claims tile" 200 "public, max-age=3600" "$BASE/tiles/$RELEASE_ID/tiles.claims_polygons/10/186/391.pbf"
oob="$BASE/tiles/$RELEASE_ID/tiles.legality_display_lowzoom/6/999/24.pbf"
cache_check "tile outside the z6 grid (pg_tileserv bounds check)" 400 "no-store" "$oob"
cache_check "other release id (never cached)" 404 "no-store" "$BASE/tiles/r00000000-00000000/tiles.legality_display_lowzoom/6/11/24.pbf"
expect_code 404 "catalog /tiles/index.json" "$BASE/tiles/index.json"
expect_code 404 "catalog via release prefix" "$BASE/tiles/$RELEASE_ID/index.json"
expect_code 404 "other release id" "$BASE/tiles/r00000000-00000000/tiles.legality_display_lowzoom/6/11/24.pbf"
expect_code 404 "unlisted layer" "$BASE/tiles/$RELEASE_ID/tiles.pins/6/11/24.pbf"
expect_code 404 "zoom 15" "$BASE/tiles/$RELEASE_ID/tiles.legality_display/15/5000/12000.pbf"
expect_code 404 "query string" "$tile?filter=x"

# ---- 5. Pins and the API surface ------------------------------------------------------------
step "Pins and API surface"
id=00000000-0000-0000-0000-000000000001
expect_code 404 "GET /api/v1/pins" "$BASE/api/v1/pins"
expect_code 404 "POST /api/v1/pins" -X POST -H 'Content-Type: application/json' -d '{"lat":39.5,"lng":-117,"title":"x"}' "$BASE/api/v1/pins"
expect_code 404 "PUT /api/v1/pins/{id}" -X PUT -H 'Content-Type: application/json' -d '{}' "$BASE/api/v1/pins/$id"
expect_code 404 "DELETE /api/v1/pins/{id}" -X DELETE "$BASE/api/v1/pins/$id"
expect_code 404 "GET /api/v1/pins/{id}/export" "$BASE/api/v1/pins/$id/export?format=gpx"
t=$(dc exec -T -e K="$ORESCOUT_API_KEY" caddy sh -c 'wget -S -qO- --header "X-Api-Key: $K" http://api:8080/api/v1/pins 2>&1 | grep -m1 "HTTP/"' </dev/null || true)
echo "$t" | grep -q 404 && ok "API pins with the VALID key, from inside → 404 (off in the API too)" || bad "API pins with valid key: $t"
t=$(dc exec -T caddy sh -c 'wget -S -qO- http://api:8080/api/v1/meta 2>&1 | grep -m1 "HTTP/"' </dev/null || true)
echo "$t" | grep -q 401 && ok "API without a key, from inside → 401" || bad "API without key: $t"
expect_code 200 "GET /api/v1/meta with no browser key" "$BASE/api/v1/meta"
expect_code 404 "POST /api/v1/assessment" -X POST "$BASE/api/v1/assessment?lat=39&lng=-117"
expect_code 404 "unlisted API path" "$BASE/api/v1/openapi/v1.json"
cache_check "API response" 200 "no-store" "$BASE/api/v1/meta"

# ---- 6. Web app --------------------------------------------------------------------------------
step "Web app"
expect_code 200 "GET /" "$BASE/"
curl -q -s -m 20 "$BASE/" | grep -q 'name="robots" content="noindex' && ok "noindex meta tag" || bad "noindex meta tag missing"
hdr "$BASE/" | grep -qi '^x-robots-tag: noindex' && ok "X-Robots-Tag header" || bad "X-Robots-Tag header missing"
cache_check "HTML (revalidated)" 200 "no-cache" "$BASE/"

# ---- 7. Nothing published on the host ---------------------------------------------------------
step "Port isolation"
ports=$(docker ps --filter "label=com.docker.compose.project=$PROJECT" --format '{{.Names}} {{.Ports}}' | grep -- '->' || true)
if [ -z "$ports" ]; then
  ok "no container of $PROJECT publishes a host port"
elif [ -n "$ALLOW_PORT" ] && [ "$(echo "$ports" | wc -l | tr -d ' ')" = "1" ] && echo "$ports" | grep -q "caddy.*$ALLOW_PORT->80/tcp" && ! echo "$ports" | grep -q ','; then
  ok "only published port: $ALLOW_PORT (allowed, rehearsal)"
else
  bad "published ports: $ports"
fi
t=$(docker compose --env-file "$ENV_FILE" -f "$HERE/docker-compose.prod.yml" config --format json | python3 -c 'import json,sys; s=json.load(sys.stdin)["services"]; print(sum(len(v.get("ports",[])) for v in s.values()))')
[ "$t" = "0" ] && ok "production compose file publishes no ports" || bad "production compose file publishes $t port(s)"
cf=$(dc ps -q cloudflared 2>/dev/null)
[ -n "$cf" ] && echo "  · note: cloudflared is running (the site is public)" || echo "  · note: cloudflared is not running (the site is not public yet)"

[ "$fail" -eq 0 ] && rm -f "$log" "$log.d" "$log.t"
echo; echo "== verify_release: $pass passed, $fail failed =="
[ "$fail" -eq 0 ]
