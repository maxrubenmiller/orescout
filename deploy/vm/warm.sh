#!/usr/bin/env bash
# Warm Cloudflare's cache with the opening view's tiles after a deploy (deploy/vm). Requests go
# through the PUBLIC URL so they land in the cache; with Smart Tiered Cache on, the upper tier then
# serves every Cloudflare location. Prints the cache status of each tile on a second pass.
# Usage: ./deploy/vm/warm.sh   (reads PUBLIC_ORIGIN and RELEASE_ID from .env)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
set -a; # shellcheck disable=SC1090
. "${ENV_FILE:-$HERE/.env}"; set +a
# Opening view: lon/lat centre and zoom must match web/src/components/MapView.tsx.
LON="${WARM_LON:--117}"; LAT="${WARM_LAT:-39}"; ZOOMS="${WARM_ZOOMS:-5 6 7}"
LAYERS="tiles.legality_display_lowzoom tiles.legality_lowzoom"
tiles_for() { python3 - "$1" "$LON" "$LAT" <<'PY'
import math, sys
z, lon, lat = int(sys.argv[1]), float(sys.argv[2]), float(sys.argv[3])
n = 2 ** z
x = int((lon + 180) / 360 * n)
y = int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n)
for dx in range(-2, 3):
    for dy in range(-2, 3):
        if 0 <= x + dx < n and 0 <= y + dy < n:
            print(f"{z}/{x+dx}/{y+dy}")
PY
}
for pass in warm verify; do
  hit=0; total=0
  for z in $ZOOMS; do for t in $(tiles_for "$z"); do for l in $LAYERS; do
    st=$(curl -q -s -o /dev/null -D - "$PUBLIC_ORIGIN/tiles/$RELEASE_ID/$l/$t.pbf" | tr -d '\r' | sed -n 's/^cf-cache-status: //Ip')
    total=$((total+1)); [ "$st" = "HIT" ] && hit=$((hit+1))
  done; done; done
  echo "$pass: $hit/$total tiles were cache HITs"
done
