#!/usr/bin/env bash
# Warm Cloudflare's cache with the zoomed-out legality tiles, then verify the cache works (deploy/vm).
#
#   ./deploy/vm/warm.sh [--region]   after every deploy, and from orescout-warm.timer (the default)
#   ./deploy/vm/warm.sh --opening    only steps 1-2 (the opening view and its surroundings)
#
# Serial on purpose: one request at a time never competes with visitors for more than one CPU.
# Order (visitors benefit within seconds):
#   1. the opening viewport: z6 at -117, 39, 1366x768 (web/src/components/MapView.tsx)
#   2. its surroundings: a 5x5 block at z5-7
#   3. --region: every z0-8 tile of the supported region (447 per source, 894 in all)
#   4. verification: 20 control tiles requested twice; the repeat must be a cache HIT
# Both low-zoom legality sources are warmed (the default view below z9). Tiles already requested in an
# earlier step are skipped.
#
# The share of tiles that were ALREADY cached when requested is printed: on a re-warm it measures how
# much Cloudflare kept since the last run (cache retention).
#
# Exit 1 if any tile is not HTTP 200, if a verification repeat is BYPASS, or if fewer than 18 of the 20
# repeats are HITs. Errors are never retried to improve the numbers.
# Reads PUBLIC_ORIGIN and RELEASE_ID from .env (ENV_FILE overrides). WARM_BASE overrides the origin;
# a non-https base (the local rehearsal has no Cloudflare) checks status codes only.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
set -a; # shellcheck disable=SC1090
. "${ENV_FILE:-$HERE/.env}"; set +a
: "${RELEASE_ID:?RELEASE_ID missing from .env}"
MODE=region
case "${1:-}" in
  ""|--region) MODE=region ;;
  --opening) MODE=opening ;;
  *) sed -n '2,22p' "$0"; exit 2 ;;
esac
BASE="${WARM_BASE:-${PUBLIC_ORIGIN:?PUBLIC_ORIGIN missing from .env}}"; BASE="${BASE%/}"
EDGE=1; case "$BASE" in https://*) ;; *) EDGE=0 ;; esac
tiles() { python3 "$HERE/lib/tiles.py" "$@"; }   # a function: the path may contain spaces
SOURCES="legality_display_lowzoom legality_lowzoom"
seen=$(mktemp); list=$(mktemp); trap 'rm -f "$seen" "$list"' EXIT
errors=0 total=0 cached=0 start=$SECONDS

# One GET: prints "<result> <cf-cache-status or -> <seconds>". <result> is the HTTP code, or
# "curl<N>" when the transfer itself failed (timeout, reset, truncated body): a broken download can
# still report HTTP 200, so curl's exit code is checked too. curl -q: ignore a personal ~/.curlrc.
fetch() {
  curl -q -s -o /dev/null -m 60 -D - -w 'WARMSTAT %{http_code} %{time_total} %{exitcode}\n' \
       "$BASE/tiles/$RELEASE_ID/tiles.$1/$2.pbf" 2>/dev/null | tr -d '\r' |
    awk 'tolower($1)=="cf-cache-status:"{c=$2} $1=="WARMSTAT"{print ($4=="0"?$2:"curl"$4), (c==""?"-":c), $3}'
}

# warm <label> <tiles.py arguments...>: warm both sources for every listed tile not yet requested.
warm() {
  local label="$1" n=0 hit=0 err=0 t0=$SECONDS zxy s code cache rest
  shift
  if ! tiles "$@" > "$list" || [ ! -s "$list" ]; then
    echo "  ✗ $label: could not build the tile list"; errors=$((errors+1)); return
  fi
  while read -r zxy; do
    for s in $SOURCES; do
      grep -qxF "$s $zxy" "$seen" && continue
      echo "$s $zxy" >> "$seen"
      read -r code cache rest <<< "$(fetch "$s" "$zxy")"
      n=$((n+1)); [ "$cache" = HIT ] && hit=$((hit+1))
      if [ "${code:-000}" != 200 ]; then err=$((err+1)); echo "  ✗ $s $zxy → HTTP ${code:-000}"; fi
    done
  done < "$list"
  total=$((total+n)); cached=$((cached+hit)); errors=$((errors+err))
  printf '  %-34s %4d requests, %4d already cached, %d errors, %ds\n' "$label" "$n" "$hit" "$err" $((SECONDS-t0))
}

echo "warm.sh --$MODE  base=$BASE  release=$RELEASE_ID  $( [ $EDGE = 1 ] || echo '(no edge: status checks only)')"
warm "1. opening viewport (z6)" opening
warm "2. surroundings (z5-7)" block --zooms 5,6,7 --radius 2
[ "$MODE" = region ] && warm "3. region (z0-8)" region --zooms 0-8
pct=0; [ "$total" -gt 0 ] && pct=$((100*cached/total))
echo "  already cached before this run: $cached of $total ($pct%)   [cache retention on a re-warm]"

echo "  4. verification (20 control tiles, requested twice)"
hits=0 vbad=0 checked=0
if ! { tiles controls; echo "claims_polygons 10/186/391"; } > "$list"; then
  echo "  ✗ could not build the control list"; errors=$((errors+1))
fi
while read -r s zxy; do
  [ -n "$s" ] || continue
  fetch "$s" "$zxy" >/dev/null
  read -r code cache secs <<< "$(fetch "$s" "$zxy")"
  checked=$((checked+1))
  printf '     %-26s %-12s %s %-7s %ss\n' "$s" "$zxy" "${code:-000}" "$cache" "$secs"
  [ "$cache" = HIT ] && hits=$((hits+1))
  if [ "${code:-000}" != 200 ] || { [ $EDGE = 1 ] && [ "$cache" = BYPASS ]; }; then vbad=$((vbad+1)); fi
done < "$list"
# Populated controls: the tile must decode as a real vector tile WITH features (an empty 200 or an
# error page passes a status check). Known populated at every release: the opening view's z6 tiles.
for ctl in "legality_display_lowzoom 6/11/24" "legality_lowzoom 6/11/24" "legality_display_lowzoom 6/12/24"; do
  set -- $ctl
  if out=$(curl -q -s -f -m 60 "$BASE/tiles/$RELEASE_ID/tiles.$1/$2.pbf" | python3 "$HERE/lib/mvt_check.py" "tiles.$1"); then
    echo "     populated control $1 $2: $out"
  else
    echo "  ✗ populated control $1 $2 is not a vector tile with features: ${out:-no data}"; vbad=$((vbad+1))
  fi
done
edge=$(curl -q -s -o /dev/null -D - "$BASE/tiles/$RELEASE_ID/tiles.legality_lowzoom/6/11/24.pbf" 2>/dev/null |
       tr -d '\r' | awk 'tolower($1)=="cf-ray:"{split($2,a,"-"); print a[2]}')
echo "  verification: $hits of $checked repeats were HITs, $vbad bad  (edge ${edge:-n/a}), total ${SECONDS}s"

if [ "$errors" -gt 0 ] || [ "$vbad" -gt 0 ] || [ "$checked" -ne 20 ] || { [ $EDGE = 1 ] && [ "$hits" -lt 18 ]; }; then
  echo "✗ warm.sh failed: $errors tile errors, $vbad bad verification responses, $hits/$checked HITs"
  exit 1
fi
echo "✓ warm.sh passed"
