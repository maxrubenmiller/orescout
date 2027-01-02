#!/usr/bin/env bash
# Local rehearsal of the public-demo stack (deploy/vm), isolated from the dev stack and from any
# other compose project: its own project name, its own volume, absolute compose paths, throwaway
# random secrets, and the gateway on 127.0.0.1 only. cloudflared is never started here.
#
# Usage:
#   ./deploy/vm/rehearse.sh up    <seed-dir>   build images, init a NEW volume, seed it, start the stack
#   ./deploy/vm/rehearse.sh redeploy           rebuild api + gateway from this tree (APP_REVISION=HEAD)
#                                              and restart them: the "new app commit, same data" path
#   ./deploy/vm/rehearse.sh check              Tier-A, then verify_release.sh (the production checks),
#                                              then failure simulations that only ever run locally
#   ./deploy/vm/rehearse.sh rollback-drill <A> [--prune]
#                                              deploy commit A, then HEAD (B), roll back to A without
#                                              rebuilding, and prove both releases' images keep their
#                                              tags. --prune also runs `docker image prune -f`, which
#                                              is MACHINE-WIDE (all untagged images): opt-in only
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
REHEARSAL_SEED_DIR='$seed_dir'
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
# A failed or truncated transfer reports "curl<N>" (curl's exit code), never a bare HTTP status.
code() { local c rc; rc=0; c=$(curl -q -s -o /dev/null -w '%{http_code}' "$@") || rc=$?; [ "$rc" -eq 0 ] && echo "$c" || echo "curl$rc"; }
hdr()  { curl -q -s -D - -o /dev/null "$@" | tr -d '\r'; }
expect_code() { local want="$1" label="$2"; shift 2; local got; got=$(code "$@"); [ "$got" = "$want" ] && ok "$label → $got" || bad "$label → $got (want $want)"; }

load_env() {
  [ -f "$ENV_FILE" ] || die "no rehearsal env ($ENV_FILE): run '$0 up <seed-dir>' first"
  set -a; # shellcheck disable=SC1090
  . "$ENV_FILE"; set +a
}
wait_gateway() { for i in $(seq 1 60); do [ "$(code "$BASE/api/v1/meta")" = 200 ] && return 0; sleep 2; done; return 1; }
set_env() { # set_env KEY VALUE in the rehearsal env file
  python3 -c '
import sys
path, key, val = sys.argv[1:]
lines = open(path).read().splitlines()
out = [l for l in lines if not l.startswith(key + "=")] + [key + "=" + val]
open(path, "w").write("\n".join(out) + "\n")' "$ENV_FILE" "$1" "$2"
}

cmd_redeploy() {
  load_env
  [ -z "$(git -C "$REPO" status --porcelain -- src web deploy config)" ] \
    || echo "  ! uncommitted changes: the images will not match commit $(git -C "$REPO" rev-parse --short=12 HEAD)"
  set_env APP_REVISION "$(git -C "$REPO" rev-parse --short=12 HEAD)"
  load_env
  echo "Building api + gateway for APP_REVISION=$APP_REVISION RELEASE_ID=$RELEASE_ID…"
  dc build api caddy
  dc up -d api caddy
  wait_gateway || die "gateway did not come back"
  echo "✓ redeployed $APP_REVISION"
}

cmd_check() {
  load_env
  identity
  local rid="$RELEASE_ID" t c
  [ "$(dc exec -T postgres psql -U postgres -d miningapp -tAq -c "SELECT value FROM public.meta WHERE key='release_id'")" = "$rid" ] \
    || die "the rehearsal DB is not on release $rid: refusing to test the wrong target"
  [ -f "${REHEARSAL_SEED_DIR:-}/manifest.json" ] || die "REHEARSAL_SEED_DIR (manifest) not set in $ENV_FILE"
  cd "$REPO"

  echo; echo "== Tier-A (rules engine fixtures; rehearsal only) =="
  ./scripts/run-fixtures.sh > /tmp/orescout-rehearsal-fixtures.log 2>&1 \
    && ok "Tier-A: $(grep -Eo '[0-9]+ passed, [0-9]+ failed' /tmp/orescout-rehearsal-fixtures.log | tail -1 || echo pass)" \
    || bad "Tier-A failed (see /tmp/orescout-rehearsal-fixtures.log)"

  echo; echo "== verify_release.sh (the same checks production runs) =="
  if "$HERE/verify_release.sh" --project "$COMPOSE_PROJECT_NAME" --env-file "$ENV_FILE" \
       --manifest "$REHEARSAL_SEED_DIR/manifest.json" --base "$BASE" \
       --compose-files "$COMPOSE_FILE" --allow-port "127.0.0.1:$REHEARSAL_PORT" 2>&1 | sed 's/^/  /'; [ "${PIPESTATUS[0]}" -eq 0 ]; then
    ok "verify_release.sh passed"
  else
    bad "verify_release.sh reported failures (above)"
  fi

  echo; echo "== Client addresses (rate-limit buckets; rehearsal only) =="
  # From the host the peer is the docker gateway (untrusted): spoofed headers must not change the bucket.
  # 130 requests in parallel so they land inside one fixed one-minute window (limit 120).
  local i c429
  c429=$(seq 1 130 | xargs -P 16 -I{} curl -q -s -o /dev/null -w '%{http_code}\n' \
      -H "X-Forwarded-For: 198.51.100.{}" -H "CF-Connecting-IP: 203.0.113.{}" "$BASE/api/v1/entitlements" \
    | grep -c '^429$' || true)
  [ "$c429" -gt 0 ] && ok "spoofed X-Forwarded-For / CF-Connecting-IP share one bucket ($c429 of 130 limited)" || bad "spoofed headers escaped the limiter"
  # From cloudflared's address CF-Connecting-IP is believed. Exhaust visitor A's allowance, then
  # visitor B (same tunnel peer) must still get through.
  local net="${COMPOSE_PROJECT_NAME}_edge" a b
  a=$(docker run --rm --network "$net" --ip 172.30.10.2 --entrypoint sh caddy:2.10-alpine -c '
        for i in $(seq 1 130); do
          wget -q -O /dev/null --header "CF-Connecting-IP: 203.0.113.201" http://172.30.10.3/api/v1/entitlements 2>/dev/null &
          [ $((i % 16)) = 0 ] && wait
        done; wait
        wget -S -qO- --header "CF-Connecting-IP: 203.0.113.201" http://172.30.10.3/api/v1/entitlements 2>&1 | grep -m1 HTTP/' || true)
  b=$(docker run --rm --network "$net" --ip 172.30.10.2 --entrypoint wget caddy:2.10-alpine -S -qO- --header "CF-Connecting-IP: 203.0.113.202" http://172.30.10.3/api/v1/entitlements 2>&1 | grep -m1 HTTP/ || true)
  echo "$a" | grep -q 429 && ok "tunnel visitor A exhausted → 429" || bad "tunnel visitor A not limited: [$a]"
  echo "$b" | grep -q 200 && ok "tunnel visitor B unaffected → 200" || bad "tunnel visitor B: [$b]"

  echo; echo "== Degraded upstreams (rehearsal only) =="
  # Assessments are limited to 60/min per client and Tier-B just used 52 from this address.
  echo "  · waiting 61 s for a fresh rate-limit window"; sleep 61
  t=$(curl -q -s "$BASE/api/v1/geocode?q=Moab" | python3 -c 'import json,sys; print(json.load(sys.stdin)["error"]["code"])' 2>/dev/null || true)
  t2=$(curl -q -s "$BASE/api/v1/geocode?q=Elko" | python3 -c 'import json,sys; print(json.load(sys.stdin)["error"]["code"])' 2>/dev/null || true)
  [ "$t2" = "geocode_budget_exhausted" ] && ok "geocode budget (=1) exhausted → $t2 (first call: $t)" || bad "geocode budget: [$t] [$t2]"
  expect_code 200 "assessment still works with search exhausted" "$BASE/api/v1/assessment?lat=38.57&lng=-109.55"

  # BLM down: point the API's MLRS URL at nothing. The assessment must still succeed with a real
  # land-status verdict, claims explicitly NOT checked, and the claims-unavailable data gap.
  local ov; ov=$(mktemp); printf 'services:\n  api:\n    environment:\n      Mlrs__QueryUrl: http://127.0.0.1:9/query\n' > "$ov"
  COMPOSE_FILE="$COMPOSE_FILE:$ov" dc up -d api >/dev/null 2>&1
  wait_gateway
  local body; body=$(mktemp)
  # 4-decimal coordinates: the API may log a ~1 km area (2 decimals), never the exact point.
  c=$(curl -q -s -o "$body" -w '%{http_code}' "$BASE/api/v1/assessment?lat=40.8123&lng=-115.7634")
  t=$(python3 -c '
import json, sys
d = json.load(open(sys.argv[1]))
rules = d.get("rules") or []
statuses = {r.get("collectingStatus") for r in rules}
problems = []
if not rules or not statuses <= {"GREEN", "YELLOW", "RED"}: problems.append("verdicts %s" % sorted(map(str, statuses)))
if d.get("activeClaims") is not None: problems.append("activeClaims present (should be null = not checked)")
if not any("claims data temporarily unavailable" in g.lower() for g in d.get("dataGaps", [])): problems.append("no claims-unavailable data gap")
print("; ".join(problems) or "ok " + ",".join(sorted(statuses)))' "$body" 2>&1)
  [ "$c" = 200 ] && [ "${t%% *}" = "ok" ] && ok "BLM down → 200, verdict ${t#ok }, claims not checked, data gap shown" || bad "BLM down: HTTP $c, $t"
  rm -f "$body"
  # Keep this container's logs (the failure path) for the scan below: restoring recreates it.
  local blmlog; blmlog=$(mktemp); dc logs --no-color api > "$blmlog" 2>&1
  grep -q "MLRS claim check failed" "$blmlog" && ok "BLM failure was logged (and is scanned below)" || bad "no MLRS failure line in the BLM-down logs"
  dc up -d api >/dev/null 2>&1; rm -f "$ov"
  wait_gateway

  # Tile server down: health must report it, tiles must fail loudly, and the gateway's own error
  # must be no-store (Cloudflare must never cache an outage).
  dc stop pg_tileserv >/dev/null 2>&1
  t=$(curl -q -s "$BASE/api/v1/health" | python3 -c 'import json,sys; print(json.load(sys.stdin)["checks"]["tileserv"])' 2>/dev/null || true)
  [ "$t" = "down" ] && ok "tile server down → health checks.tileserv = down" || bad "tileserv down health: $t"
  local dtile="$BASE/tiles/$rid/tiles.legality_display_lowzoom/6/12/24.pbf"
  c=$(code "$dtile")
  case "$c" in 502|503) ok "tile server down → tile request fails loudly ($c)";; *) bad "tile server down → $c";; esac
  local dh dout drc; dh=$(mktemp); drc=0; curl -q -s -m 20 -D "$dh" -o /dev/null "$dtile" || drc=$?
  if [ "$drc" -ne 0 ]; then
    bad "gateway error: transfer failed (curl exit $drc)"
  elif dout=$(python3 "$HERE/lib/http_check.py" "$dh" --status "$c" --cache-control "no-store"); then
    ok "gateway error is no-store (exactly one Cache-Control)"
  else
    bad "gateway error: $dout"
  fi
  rm -f "$dh"
  dc start pg_tileserv >/dev/null 2>&1

  # Covers this whole run, upstream failures included (search terms, the coordinates used above).
  echo; echo "== Logs carry no secrets, search terms or precise coordinates =="
  t=$( { cat "$blmlog"; dc logs --no-color api caddy pg_tileserv 2>&1; } | grep -E -i "$ORESCOUT_API_KEY|rehearsal-invalid-key|apiKey=|Moab|Elko|40\.8123|115\.7634|109\.55|38\.57" | head -3 || true)
  rm -f "$blmlog"
  [ -z "$t" ] && ok "no API key, search text or exact coordinates in container logs" || bad "found in logs: $t"

  echo; echo "== Manual (browser) =="
  echo "  · stop pg_tileserv, load $BASE, confirm the overlay-failure banner shows, then start it again"

  echo; echo "== rehearsal: $pass passed, $fail failed =="
  [ "$fail" -eq 0 ]
}

# A -> B -> A without rebuilding. A must already use the APP_REVISION-RELEASE_ID web tag.
cmd_rollback_drill() {
  load_env
  local A B wt files_a
  local prune=0
  [ "${2:-}" = "--prune" ] && prune=1
  A=$(git -C "$REPO" rev-parse --short=12 "${1:?usage: rehearse.sh rollback-drill <commit A> [--prune]}") || die "unknown commit $1"
  B=$(git -C "$REPO" rev-parse --short=12 HEAD)
  [ "$A" != "$B" ] || die "commit A must differ from HEAD"
  [ -z "$(git -C "$REPO" status --porcelain -- src web deploy config)" ] || die "commit your changes first: B is built from this tree"
  git -C "$REPO" show "$A:deploy/vm/docker-compose.prod.yml" | grep -q 'orescout/web:${APP_REVISION' \
    || die "commit $A predates revision-tagged frontend images; pick a later commit"
  wt="$(mktemp -d)/rollback-A"
  git -C "$REPO" worktree add --detach "$wt" "$A" >/dev/null 2>&1 || die "could not check out $A"
  files_a="$wt/deploy/vm/docker-compose.prod.yml:$wt/deploy/vm/docker-compose.rehearsal.yml"

  live() { # prints "api-image web-image page-revision"
    local api web rev
    api=$(docker inspect -f '{{.Config.Image}}' "$(dc ps -q api)")
    web=$(docker inspect -f '{{.Config.Image}}' "$(dc ps -q caddy)")
    rev=$(curl -q -s "$BASE/" | sed -n 's/.*<meta name="orescout-revision" content="\([^"]*\)".*/\1/p' | head -1)
    echo "$api $web $rev"
  }
  expect_live() { # expect_live REV label
    local want="orescout/api:$1 orescout/web:$1-$RELEASE_ID $1" got; got=$(live)
    [ "$got" = "$want" ] && ok "$2: api, gateway and page all on $1" || bad "$2: got [$got], want [$want]"
  }

  echo "== 1. deploy A ($A), built from its own tree =="
  APP_REVISION=$A COMPOSE_FILE="$files_a" dc build api caddy >/tmp/orescout-rollback-build-A.log 2>&1 \
    || { git -C "$REPO" worktree remove --force "$wt"; die "build A failed (/tmp/orescout-rollback-build-A.log)"; }
  git -C "$REPO" worktree remove --force "$wt"
  APP_REVISION=$A dc up -d --no-build api caddy >/dev/null 2>&1; wait_gateway
  expect_live "$A" "A deployed"
  echo "== 2. deploy B ($B) =="
  APP_REVISION=$B dc build api caddy >/tmp/orescout-rollback-build-B.log 2>&1 || die "build B failed (/tmp/orescout-rollback-build-B.log)"
  APP_REVISION=$B dc up -d --no-build api caddy >/dev/null 2>&1; wait_gateway
  expect_live "$B" "B deployed"
  echo "== 3. roll back to A: only APP_REVISION changes, nothing is rebuilt =="
  APP_REVISION=$A dc up -d --no-build api caddy >/dev/null 2>&1; wait_gateway
  expect_live "$A" "rolled back"
  # `docker image prune` only removes UNTAGGED images, so a release whose images keep their tags is
  # safe from routine cleanup. The default drill proves the tags; --prune also runs the real thing.
  local img when="tagged (safe from docker image prune)"
  if [ "$prune" = 1 ]; then
    echo "== 4. routine cleanup (--prune: docker image prune -f, machine-wide) =="
    docker image prune -f >/dev/null; when="still present after docker image prune"
  else
    echo "== 4. both releases' images keep their tags (pass --prune to also run docker image prune) =="
  fi
  for img in "orescout/api:$A" "orescout/web:$A-$RELEASE_ID" "orescout/api:$B" "orescout/web:$B-$RELEASE_ID"; do
    docker image inspect "$img" >/dev/null 2>&1 && ok "$img $when" || bad "$img missing"
  done
  echo "== 5. back to B (the env file's APP_REVISION) =="
  set_env APP_REVISION "$B"
  APP_REVISION=$B dc up -d --no-build api caddy >/dev/null 2>&1; wait_gateway
  expect_live "$B" "restored B"
  echo; echo "== rollback drill: $pass passed, $fail failed =="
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
  redeploy) cmd_redeploy ;;
  check) cmd_check ;;
  rollback-drill) shift; cmd_rollback_drill "$@" ;;
  down) cmd_down ;;
  *) sed -n '2,20p' "$0"; exit 2 ;;
esac
