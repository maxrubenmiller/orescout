#!/usr/bin/env bash
# Internal health probe for the public demo (deploy/vm). Run every 5 minutes by the systemd timer
# (orescout-probe.timer). From INSIDE the private network, bypassing Cloudflare's cache, it checks:
#   1. /api/v1/health reports checks.postgis = ok AND checks.tileserv = ok (HTTP 200 alone can hide
#      a tile outage)
#   2. a known legality tile decodes as a real vector tile with features (lib/mvt_check.py)
#   3. the root disk is below 85%
# On success it pings HEALTHCHECK_PING_URL (Healthchecks.io); on failure it pings .../fail. If the
# server dies entirely, the missing ping raises the alert.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ENV_FILE="${ENV_FILE:-$HERE/.env}"
set -a; # shellcheck disable=SC1090
. "$ENV_FILE"; set +a
export COMPOSE_FILE="${COMPOSE_FILE:-$HERE/docker-compose.prod.yml}"
dc() { docker compose --env-file "$ENV_FILE" "$@"; }
problems=()

health=$(dc exec -T caddy wget -qO- http://127.0.0.1/api/v1/health 2>/dev/null)
echo "$health" | grep -q '"postgis":"ok"' || problems+=("postgis not ok")
echo "$health" | grep -q '"tileserv":"ok"' || problems+=("tileserv not ok")

# Decoded, not byte-counted: an error page or an empty 200 is not a tile.
tile=$(dc exec -T caddy wget -qO- "http://127.0.0.1/tiles/$RELEASE_ID/tiles.legality_display_lowzoom/6/11/24.pbf" 2>/dev/null \
  | python3 "$HERE/lib/mvt_check.py" legality_display_lowzoom) || problems+=("known tile: $tile")

disk=$(df --output=pcent / | tail -1 | tr -dc '0-9')
[ "${disk:-100}" -lt 85 ] || problems+=("root disk ${disk}% full")

if [ ${#problems[@]} -eq 0 ]; then
  echo "ok: health, tile ${tile}, disk ${disk}%"
  [ -n "${HEALTHCHECK_PING_URL:-}" ] && curl -q -fsS -m 10 --retry 3 "$HEALTHCHECK_PING_URL" >/dev/null
  exit 0
fi
msg=$(IFS='; '; echo "${problems[*]}")
echo "FAIL: $msg" >&2
[ -n "${HEALTHCHECK_PING_URL:-}" ] && curl -q -fsS -m 10 --retry 3 --data-raw "$msg" "$HEALTHCHECK_PING_URL/fail" >/dev/null
exit 1
