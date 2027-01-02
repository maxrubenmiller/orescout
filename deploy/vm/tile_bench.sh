#!/usr/bin/env bash
# Opening-view tile benchmark (deploy/vm): N simulated visitors each request the default view's
# legality tiles (1366x768 at z6, both low-zoom sources: 24 tiles) at the same moment.
#
#   ./deploy/vm/tile_bench.sh --base http://172.30.10.3               # private gateway (origin time)
#   ./deploy/vm/tile_bench.sh --base https://orescout.dev --visitors 2 --warm-verified
#
# LOAD WARNING. Against a cold cache this is a real stress test: two visitors' worth produced 22 of 48
# HTTP 500s on 2027-01-02. So a public (non-private) base is refused unless --warm-verified says
# warm.sh has just passed; cold or capacity tests on production need the owner's explicit OK.
# Reads RELEASE_ID from .env (ENV_FILE overrides). Prints each tile, then status, cache and timing
# summaries. Exit 1 if any response is not HTTP 200.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
usage() { sed -n '2,12p' "$0"; exit 2; }
BASE="" VISITORS=1 ZOOM=6 WARM=0
while [ $# -gt 0 ]; do
  case "$1" in
    --base) BASE="${2%/}"; shift 2 ;;
    --visitors) VISITORS="${2:-}"; shift 2 ;;
    --zoom) ZOOM="${2:-}"; shift 2 ;;
    --warm-verified) WARM=1; shift ;;
    -h|--help) usage ;;
    *) echo "unknown argument: $1" >&2; usage ;;
  esac
done
[ -n "$BASE" ] || usage
case "$VISITORS" in ''|*[!0-9]*) usage ;; esac
case "$BASE" in
  http://127.0.0.1*|http://localhost*|http://172.30.*) ;;
  *) [ "$WARM" = 1 ] || { echo "✗ $BASE is public: run warm.sh first, then pass --warm-verified (see LOAD WARNING)" >&2; exit 2; } ;;
esac
set -a; # shellcheck disable=SC1090
. "${ENV_FILE:-$HERE/.env}"; set +a
: "${RELEASE_ID:?RELEASE_ID missing from .env}"

out=$(mktemp); trap 'rm -f "$out"' EXIT
tiles=$(python3 "$HERE/lib/tiles.py" opening --zoom "$ZOOM") || { echo "✗ could not build the tile list" >&2; exit 2; }
echo "tile_bench: base=$BASE visitors=$VISITORS zoom=$ZOOM release=$RELEASE_ID ($(echo "$tiles" | wc -l | tr -d ' ') tiles x 2 sources each)"
for v in $(seq 1 "$VISITORS"); do
  for t in $tiles; do
    for s in legality_display_lowzoom legality_lowzoom; do
      # A failed or truncated transfer reports "curl<N>" instead of its HTTP code (it can say 200).
      ( r=$(curl -q -s -o /dev/null -m 90 -D - -w 'BENCH %{http_code} %{time_starttransfer} %{time_total} %{exitcode}\n' \
              "$BASE/tiles/$RELEASE_ID/tiles.$s/$t.pbf" 2>/dev/null | tr -d '\r' |
            awk 'tolower($1)=="cf-cache-status:"{c=$2} $1=="BENCH"{print ($5=="0"?$2:"curl"$5), (c==""?"-":c), $3, $4}')
        echo "v$v $s $t ${r:-000 - 0 0}" >> "$out" ) &
    done
  done
done
wait
sort -k7 -n "$out" | awk '{printf "  %-3s %-25s %-10s %s %-6s first=%ss total=%ss\n", $1, $2, $3, $4, $5, $6, $7}'
expected=$(( VISITORS * $(echo "$tiles" | wc -l) * 2 ))
python3 - "$out" "$expected" <<'PY'
import sys, statistics
rows = [l.split() for l in open(sys.argv[1]) if l.strip()]
expected = int(sys.argv[2])
tot = sorted(float(r[6]) for r in rows)
codes, caches = {}, {}
for r in rows:
    codes[r[3]] = codes.get(r[3], 0) + 1
    caches[r[4]] = caches.get(r[4], 0) + 1
p90 = tot[max(0, int(round(0.9 * len(tot))) - 1)]
print(f"summary: n={len(rows)} status={codes} cache={caches} "
      f"median={statistics.median(tot):.2f}s p90={p90:.2f}s max={tot[-1]:.2f}s")
if len(rows) != expected:
    print(f"✗ expected {expected} responses, got {len(rows)}")
sys.exit(0 if set(codes) == {"200"} and len(rows) == expected else 1)
PY
