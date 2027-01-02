#!/usr/bin/env python3
"""Tile lists for warm.sh and tile_bench.sh (web-mercator z/x/y, one per line).

  tiles.py opening  [--zoom 6] [--lon -117] [--lat 39] [--width 1366] [--height 768]
      Tiles MapLibre requests for a 512-px vector source at that camera and viewport size.
  tiles.py block    --zooms 5,6,7 [--radius 2] [--lon -117] [--lat 39]
      A (2r+1)^2 block around the centre tile at each zoom.
  tiles.py region   --zooms 0-8 [--bbox W,S,E,N]
      Every tile intersecting the bounding box at each zoom.
  tiles.py controls
      A fixed set of 19 verification tiles as "source z/x/y" (both low-zoom legality sources).

Defaults match the app: opening view (-117, 39) at zoom 6 (web/src/components/MapView.tsx) and the
supported region's extent (public.supported_region, the 8 states).
"""
import argparse
import math
import sys

OPENING = (-117.0, 39.0, 6)
REGION_BBOX = (-124.704, 31.332, -102.042, 49.001)
LOWZOOM_SOURCES = ("legality_display_lowzoom", "legality_lowzoom")


def frac(lon: float, lat: float, z: int) -> tuple[float, float]:
    n = 2 ** z
    x = (lon + 180.0) / 360.0 * n
    y = (1.0 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2.0 * n
    return x, y


def clamp(v: int, z: int) -> int:
    return max(0, min(2 ** z - 1, v))


def opening(lon: float, lat: float, z: int, width: int, height: int) -> list[tuple[int, int, int]]:
    # At integer zoom z a 512-px vector tile spans 512 screen pixels.
    fx, fy = frac(lon, lat, z)
    hx, hy = width / 2 / 512, height / 2 / 512
    xs = range(clamp(math.floor(fx - hx), z), clamp(math.floor(fx + hx), z) + 1)
    ys = range(clamp(math.floor(fy - hy), z), clamp(math.floor(fy + hy), z) + 1)
    return [(z, x, y) for y in ys for x in xs]


def block(lon: float, lat: float, zooms: list[int], radius: int) -> list[tuple[int, int, int]]:
    out = []
    for z in zooms:
        fx, fy = frac(lon, lat, z)
        cx, cy = int(fx), int(fy)
        n = 2 ** z
        out += [(z, cx + dx, cy + dy) for dy in range(-radius, radius + 1) for dx in range(-radius, radius + 1)
                if 0 <= cx + dx < n and 0 <= cy + dy < n]
    return out


def region(bbox: tuple[float, float, float, float], zooms: list[int]) -> list[tuple[int, int, int]]:
    w, s, e, n = bbox
    out = []
    for z in zooms:
        x0, y0 = (int(v) for v in frac(w, n, z))
        x1, y1 = (int(v) for v in frac(e, s, z))
        out += [(z, x, y) for y in range(clamp(y0, z), clamp(y1, z) + 1) for x in range(clamp(x0, z), clamp(x1, z) + 1)]
    return out


def controls() -> list[tuple[str, tuple[int, int, int]]]:
    lon, lat, _ = OPENING
    out = []
    for src in LOWZOOM_SOURCES:
        for z in range(3, 9):
            fx, fy = frac(lon, lat, z)
            out.append((src, (z, int(fx), int(fy))))
        for z in (6, 7, 8):
            fx, fy = frac(lon, lat, z)
            out.append((src, (z, int(fx) + 1, int(fy))))
    fx, fy = frac(lon, lat, 2)
    out.append((LOWZOOM_SOURCES[0], (2, int(fx), int(fy))))
    return out


def zoom_list(spec: str) -> list[int]:
    if "-" in spec:
        a, b = spec.split("-")
        return list(range(int(a), int(b) + 1))
    return [int(v) for v in spec.split(",")]


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    o = sub.add_parser("opening")
    o.add_argument("--zoom", type=int, default=OPENING[2])
    b = sub.add_parser("block")
    b.add_argument("--zooms", required=True)
    b.add_argument("--radius", type=int, default=2)
    for p in (o, b):
        p.add_argument("--lon", type=float, default=OPENING[0])
        p.add_argument("--lat", type=float, default=OPENING[1])
    o.add_argument("--width", type=int, default=1366)
    o.add_argument("--height", type=int, default=768)
    r = sub.add_parser("region")
    r.add_argument("--zooms", required=True)
    r.add_argument("--bbox", default=",".join(str(v) for v in REGION_BBOX))
    sub.add_parser("controls")
    a = ap.parse_args(argv)
    if a.cmd == "opening":
        tiles = opening(a.lon, a.lat, a.zoom, a.width, a.height)
    elif a.cmd == "block":
        tiles = block(a.lon, a.lat, zoom_list(a.zooms), a.radius)
    elif a.cmd == "region":
        tiles = region(tuple(float(v) for v in a.bbox.split(",")), zoom_list(a.zooms))
    else:
        for src, (z, x, y) in controls():
            print(f"{src} {z}/{x}/{y}")
        return 0
    for z, x, y in tiles:
        print(f"{z}/{x}/{y}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
