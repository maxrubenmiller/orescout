#!/usr/bin/env bash
# Local rehearsal of the public-demo stack (deploy/vm), isolated from the dev stack and from any
# other compose project: its own project name, its own volume, absolute compose paths, throwaway
# random secrets, and the gateway on 127.0.0.1 only. cloudflared is never started here.
#
# Usage:
#   ./deploy/vm/rehearse.sh up    <seed-dir>   build images, init a NEW volume, seed it, start the stack
#   ./deploy/vm/rehearse.sh check              run the release gates against the rehearsal stack
#   ./deploy/vm/rehearse.sh down               stop it and DELETE the rehearsal volume (asks first)
#
# env REHEARSAL_PORT (default 8088). The throwaway env file lives outside the repo:
#   ${TMPDIR:-/tmp}/orescout-rehearsal.env
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
export COMPOSE_PROJECT_NAME=orescout-hosting
export COMPOSE_FILE="$HERE/docker-compose.prod.yml:$HERE/docker-compose.rehearsal.yml"
export REHEARSAL_PORT="${REHEARSAL_PORT:-8088}"
export ENV_FILE="${TMPDIR:-/tmp}/orescout-rehearsal.env"
BASE="http://127.0.0.1:$REHEARSAL_PORT"
# Every curl here passes -q first: a personal ~/.curlrc with --retry would re-send on 503/429 and
# concatenate the bodies, hiding exactly the behaviour these checks look for.
die() { echo "✗ $*" >&2; exit 1; }
dc() { docker compose --env-file "$ENV_FILE" "$@"; }

identity() {
  local rid
  rid=$(dc exec -T postgres psql -U postgres -d miningapp -tAq -c "SELECT value FROM public.meta WHERE key='release_id'" 2>/dev/null || true)
  echo "TARGET: compose project=$COMPOSE_PROJECT_NAME  gateway=$BASE  db release_id=${rid:-<none>}"
  echo "        files=$COMPOSE_FILE"
}

write_env() {
  local seed_dir="$1" rid
  rid=$(sed -n 's/^RELEASE_ID=//p' "$seed_dir/release.env")
  [ -n "$rid" ] || die "no RELEASE_ID in $seed_dir/release.env"
  umask 077
  cat > "$ENV_FILE" <<EOF
# THROWAWAY rehearsal values (random, local only). Not real secrets; never reuse them.
COMPOSE_PROJECT_NAME=$COMPOSE_PROJECT_NAME
PUBLIC_ORIGIN=$BASE
APP_REVISION=$(git -C "$REPO" rev-parse --short=12 HEAD)
RELEASE_ID=$rid
POSTGRES_PASSWORD=$(openssl rand -hex 24)
ORESCOUT_APP_DB_PASSWORD=$(openssl rand -hex 24)
TILESERV_DB_PASSWORD=$(openssl rand -hex 24)
ORESCOUT_API_KEY=$(openssl rand -hex 24)
ORESCOUT_GEOAPIFY_API_KEY=rehearsal-invalid-key
TUNNEL_TOKEN=unused-in-rehearsal
GEOCODE_DAILY_BUDGET=1
VITE_ESRI_API_KEY=${REHEARSAL_ESRI_API_KEY:-}
EOF
}

cmd_up() {
  local seed_dir="${1:?usage: rehearse.sh up <seed-dir>}"
  seed_dir="$(cd "$seed_dir" && pwd)"
  if docker volume inspect "${COMPOSE_PROJECT_NAME}_pgdata" >/dev/null 2>&1; then
    die "rehearsal volume exists. Run '$0 down' first: a rehearsal always seeds a NEW volume."
  fi
  write_env "$seed_dir"
  echo "Building images (api, caddy)…"
  dc build api caddy
  dc up -d postgres
  ENV_FILE="$ENV_FILE" COMPOSE_FILE="$COMPOSE_FILE" "$HERE/seed.sh" "$seed_dir"
  dc up -d pg_tileserv api caddy
  for i in $(seq 1 60); do curl -q -fsS "$BASE/api/v1/health" >/dev/null 2>&1 && break; sleep 2; done
  identity
  echo "✓ rehearsal stack up at $BASE (cloudflared not started)"
}

# ---- checks -------------------------------------------------------------------------------------
pass=0; fail=0
ok()  { pass=$((pass+1)); echo "  ✓ $1"; }
bad() { fail=$((fail+1)); echo "  ✗ $1"; }
code() { curl -q -s -o /dev/null -w '%{http_code}' "$@"; }
hdr()  { curl -q -s -D - -o /dev/null "$@" | tr -d '\r'; }
expect_code() { local want="$1" label="$2"; shift 2; local got; got=$(code "$@"); [ "$got" = "$want" ] && ok "$label → $got" || bad "$label → $got (want $want)"; }

cmd_check() {
  [ -f "$ENV_FILE" ] || die "no rehearsal env ($ENV_FILE): run '$0 up <seed-dir>' first"
  set -a; # shellcheck disable=SC1090
  . "$ENV_FILE"; set +a
  identity
  local rid="$RELEASE_ID" t
  [ "$(dc exec -T postgres psql -U postgres -d miningapp -tAq -c "SELECT value FROM public.meta WHERE key='release_id'")" = "$rid" ] \
    || die "the rehearsal DB is not on release $rid: refusing to test the wrong target"
  cd "$REPO"
  local PSQL_T="docker compose --env-file $ENV_FILE exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d miningapp"

  echo; echo "== Rules engine and data gates (against the rehearsal DB) =="
  ./scripts/run-fixtures.sh > /tmp/orescout-rehearsal-fixtures.log 2>&1 \
    && ok "Tier-A fixtures: $(grep -o '[0-9]* passed, [0-9]* failed' /tmp/orescout-rehearsal-fixtures.log | tail -1)" \
    || bad "Tier-A fixtures (see /tmp/orescout-rehearsal-fixtures.log)"
  ORESCOUT_API_KEY=none ./scripts/run-tier-b.sh "$BASE/api/v1" > /tmp/orescout-rehearsal-tierb.log 2>&1 \
    && ok "Tier-B golden coordinates via the gateway: $(grep -o 'Tier-B: .*' /tmp/orescout-rehearsal-tierb.log)" \
    || bad "Tier-B (see /tmp/orescout-rehearsal-tierb.log)"
  PSQL="$PSQL_T" ./scripts/test/display_sync_check.sh > /tmp/orescout-rehearsal-dsync.log 2>&1 \
    && ok "display sync check" || bad "display sync check (see /tmp/orescout-rehearsal-dsync.log)"
  PSQL="docker compose --env-file $ENV_FILE exec -T postgres psql -U postgres -d miningapp" \
  INDEX_CMD="docker compose --env-file $ENV_FILE exec -T caddy wget -qO- http://pg_tileserv:7800/index.json" STRICT=1 \
    ./scripts/test/tile_publication_check.sh > /tmp/orescout-rehearsal-tilepub.log 2>&1 \
    && ok "tile publication check incl. internal catalog probe" || bad "tile publication (see /tmp/orescout-rehearsal-tilepub.log)"

  echo; echo "== Gateway: web app =="
  expect_code 200 "GET /" "$BASE/"
  curl -q -s "$BASE/" | grep -q 'name="robots" content="noindex' && ok "noindex meta tag" || bad "noindex meta tag missing"
  hdr "$BASE/" | grep -qi '^x-robots-tag: noindex' && ok "X-Robots-Tag header" || bad "X-Robots-Tag header missing"
  hdr "$BASE/" | grep -qi '^cache-control: no-cache' && ok "HTML revalidated (no-cache)" || bad "HTML cache header"

  echo; echo "== Gateway: API surface =="
  local id=00000000-0000-0000-0000-000000000001
  expect_code 404 "GET /api/v1/pins" "$BASE/api/v1/pins"
  expect_code 404 "POST /api/v1/pins" -X POST -H 'Content-Type: application/json' -d '{"lat":39.5,"lng":-117,"title":"x"}' "$BASE/api/v1/pins"
  expect_code 404 "PUT /api/v1/pins/{id}" -X PUT -H 'Content-Type: application/json' -d '{}' "$BASE/api/v1/pins/$id"
  expect_code 404 "DELETE /api/v1/pins/{id}" -X DELETE "$BASE/api/v1/pins/$id"
  expect_code 404 "GET /api/v1/pins/{id}/export" "$BASE/api/v1/pins/$id/export?format=gpx"
  expect_code 200 "GET /api/v1/meta with no browser key" "$BASE/api/v1/meta"
  expect_code 200 "GET /api/v1/meta with a wrong browser key" -H 'X-Api-Key: wrong' "$BASE/api/v1/meta"
  expect_code 404 "POST /api/v1/assessment (method not allowed through)" -X POST "$BASE/api/v1/assessment?lat=39&lng=-117"
  expect_code 404 "GET /api/v1/openapi (unlisted path)" "$BASE/api/v1/openapi/v1.json"
  hdr "$BASE/api/v1/meta" | grep -qi '^cache-control: no-store' && ok "API responses no-store" || bad "API no-store header missing"
  curl -q -s "$BASE/api/v1/meta" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d.get("releaseId")=="'"$rid"'" else 1)' \
    && ok "/meta releaseId = $rid" || bad "/meta releaseId wrong"
  curl -q -s "$BASE/api/v1/health" | python3 -c 'import json,sys; c=json.load(sys.stdin)["checks"]; sys.exit(0 if c["postgis"]=="ok" and c["tileserv"]=="ok" else 1)' \
    && ok "health: postgis ok, tileserv ok" || bad "health checks not ok"

  echo; echo "== Internal network (no ports exposed) =="
  t=$(dc exec -T caddy sh -c 'wget -S -qO- http://api:8080/api/v1/meta 2>&1 | grep -m1 "HTTP/"' || true)
  echo "$t" | grep -q 401 && ok "API without a key from inside → 401" || bad "API without key from inside: $t"
  t=$(dc exec -T -e K="$ORESCOUT_API_KEY" caddy sh -c 'wget -S -qO- --header "X-Api-Key: $K" http://api:8080/api/v1/pins 2>&1 | grep -m1 "HTTP/"' || true)
  echo "$t" | grep -q 404 && ok "API pins with a VALID key from inside → 404" || bad "API pins with valid key: $t"
  t=$(docker compose --env-file "$ENV_FILE" config --format json | python3 -c "import json,sys; s=json.load(sys.stdin)['services']; print(' '.join(k + ':' + str(p.get('published')) for k,v in s.items() for p in v.get('ports',[])))")
  [ "$t" = "caddy:$REHEARSAL_PORT" ] && ok "only published port: caddy on 127.0.0.1 (rehearsal override)" || bad "published ports: $t"
  t=$(docker compose --env-file "$ENV_FILE" -f "$HERE/docker-compose.prod.yml" config --format json | python3 -c 'import json,sys; s=json.load(sys.stdin)["services"]; print(sum(len(v.get("ports",[])) for v in s.values()))')
  [ "$t" = "0" ] && ok "production file publishes no ports" || bad "production file publishes $t port(s)"

  echo; echo "== Gateway: tiles =="
  local tile="$BASE/tiles/$rid/tiles.legality_display_lowzoom/6/11/24.pbf"
  expect_code 200 "allow-listed tile, active release" "$tile"
  hdr "$tile" | grep -qi '^cache-control: public, max-age=86400' && ok "tile Cache-Control public, max-age=86400" || bad "tile cache header: $(hdr "$tile" | grep -i '^cache-control')"
  hdr "$BASE/tiles/$rid/tiles.claims_polygons/10/186/391.pbf" | grep -qi '^cache-control: public, max-age=3600' && ok "claims tile max-age=3600" || bad "claims tile cache header"
  expect_code 404 "catalog /tiles/index.json" "$BASE/tiles/index.json"
  expect_code 404 "catalog via release prefix" "$BASE/tiles/$rid/index.json"
  expect_code 404 "other release id" "$BASE/tiles/r00000000-00000000/tiles.legality_display_lowzoom/6/11/24.pbf"
  expect_code 404 "unlisted layer" "$BASE/tiles/$rid/tiles.pins/6/11/24.pbf"
  expect_code 404 "zoom 15" "$BASE/tiles/$rid/tiles.legality_display/15/5000/12000.pbf"
  expect_code 404 "query string" "$tile?properties=verdict"

  echo; echo "== Client addresses (rate-limit buckets) =="
  # From the host the peer is the docker gateway (untrusted): spoofed headers must not change the bucket.
  # 130 requests in parallel so they land inside one fixed one-minute window (limit 120).
  local i c429
  c429=$(seq 1 130 | xargs -P 16 -I{} curl -q -s -o /dev/null -w '%{http_code}\n' \
      -H "X-Forwarded-For: 198.51.100.{}" -H "CF-Connecting-IP: 203.0.113.{}" "$BASE/api/v1/entitlements" \
    | grep -c '^429$' || true)
  [ "$c429" -gt 0 ] && ok "spoofed X-Forwarded-For / CF-Connecting-IP share one bucket ($c429 of 130 limited)" || bad "spoofed headers escaped the limiter"
  # From cloudflared's address, CF-Connecting-IP is believed: two visitors get separate buckets.
  local net="${COMPOSE_PROJECT_NAME}_edge" a b
  a=$(docker run --rm --network "$net" --ip 172.30.10.2 --entrypoint wget caddy:2.10-alpine -S -qO- --header "CF-Connecting-IP: 203.0.113.201" http://172.30.10.3/api/v1/entitlements 2>&1 | grep -m1 HTTP/ || true)
  b=$(docker run --rm --network "$net" --ip 172.30.10.2 --entrypoint wget caddy:2.10-alpine -S -qO- --header "CF-Connecting-IP: 203.0.113.202" http://172.30.10.3/api/v1/entitlements 2>&1 | grep -m1 HTTP/ || true)
  echo "$a" | grep -q 200 && echo "$b" | grep -q 200 && ok "visitors behind the tunnel get their own buckets (host bucket exhausted, these pass)" || bad "tunnel visitors: [$a] [$b]"

  echo; echo "== Degraded upstreams =="
  t=$(curl -q -s "$BASE/api/v1/geocode?q=Moab" | python3 -c 'import json,sys; print(json.load(sys.stdin)["error"]["code"])' 2>/dev/null || true)
  t2=$(curl -q -s "$BASE/api/v1/geocode?q=Elko" | python3 -c 'import json,sys; print(json.load(sys.stdin)["error"]["code"])' 2>/dev/null || true)
  [ "$t2" = "geocode_budget_exhausted" ] && ok "geocode budget (=1) exhausted → $t2 (first call: $t)" || bad "geocode budget: [$t] [$t2]"
  expect_code 200 "assessment still works with search exhausted" "$BASE/api/v1/assessment?lat=38.57&lng=-109.55"
  # BLM down: point the API's MLRS URL at nothing for one request.
  local ov; ov=$(mktemp); printf 'services:\n  api:\n    environment:\n      Mlrs__QueryUrl: http://127.0.0.1:9/query\n' > "$ov"
  COMPOSE_FILE="$COMPOSE_FILE:$ov" dc up -d api >/dev/null 2>&1
  for i in $(seq 1 30); do code "$BASE/api/v1/meta" | grep -q 200 && break; sleep 2; done
  t=$(curl -q -s "$BASE/api/v1/assessment?lat=40.81&lng=-115.76" | python3 -c 'import json,sys; d=json.load(sys.stdin); print("unchecked" if d.get("activeClaims") is None else "checked")' 2>/dev/null || true)
  [ "$t" = "unchecked" ] && ok "BLM down → verdict served, claims marked not checked" || bad "BLM down: $t"
  dc up -d api >/dev/null 2>&1; rm -f "$ov"
  for i in $(seq 1 30); do code "$BASE/api/v1/meta" | grep -q 200 && break; sleep 2; done
  # Tile server down: health must report it (HTTP 200 alone hides it) and tiles must fail loudly.
  dc stop pg_tileserv >/dev/null 2>&1
  t=$(curl -q -s "$BASE/api/v1/health" | python3 -c 'import json,sys; print(json.load(sys.stdin)["checks"]["tileserv"])' 2>/dev/null || true)
  [ "$t" = "down" ] && ok "tile server down → health checks.tileserv = down" || bad "tileserv down health: $t"
  c=$(code "$BASE/tiles/$rid/tiles.legality_display_lowzoom/6/12/24.pbf")
  case "$c" in *502*|*503*) ok "tile server down → tile request fails loudly ($c)";; *) bad "tile server down → $c";; esac
  dc start pg_tileserv >/dev/null 2>&1

  echo; echo "== rehearsal: $pass passed, $fail failed =="
  [ "$fail" -eq 0 ]
}

cmd_down() {
  read -r -p "Stop the rehearsal stack and DELETE its volume (${COMPOSE_PROJECT_NAME}_pgdata)? [y/N] " a
  [ "$a" = "y" ] || { echo "aborted"; exit 1; }
  dc down -v --remove-orphans
  rm -f "$ENV_FILE"
}

case "${1:-}" in
  up) shift; cmd_up "$@" ;;
  check) cmd_check ;;
  down) cmd_down ;;
  *) sed -n '2,13p' "$0"; exit 2 ;;
esac
