#!/usr/bin/env python3
"""Check that stdin is a real Mapbox Vector Tile with at least one feature (deploy/vm).

Used by verify_release.sh, rehearse.sh and probe.sh instead of a byte count: an HTML error page or
an empty 200 is not a tile. Decodes just enough protobuf to read each layer's name and feature
count (Tile.layers = field 3; Layer.name = field 1, Layer.features = field 2). Standard library only.

Exit 0 and print "layer:features ..." when at least one layer has features; exit 1 otherwise.
Optional argv[1]: a layer name that must be present (pg_tileserv names a layer after its table).
"""
import gzip
import sys


def varint(buf, i):
    shift = result = 0
    while True:
        if i >= len(buf):
            raise ValueError("truncated varint")
        b = buf[i]
        i += 1
        result |= (b & 0x7F) << shift
        if not b & 0x80:
            return result, i
        shift += 7
        if shift > 63:
            raise ValueError("varint too long")


def fields(buf):
    """Yield (field_number, wire_type, value) for one protobuf message."""
    i = 0
    while i < len(buf):
        key, i = varint(buf, i)
        num, wt = key >> 3, key & 7
        if wt == 0:
            val, i = varint(buf, i)
        elif wt == 1:
            val, i = buf[i:i + 8], i + 8
        elif wt == 2:
            n, i = varint(buf, i)
            if i + n > len(buf):
                raise ValueError("truncated field")
            val, i = buf[i:i + n], i + n
        elif wt == 5:
            val, i = buf[i:i + 4], i + 4
        else:
            raise ValueError(f"unsupported wire type {wt}")
        yield num, wt, val


def main():
    data = sys.stdin.buffer.read()
    if data[:2] == b"\x1f\x8b":
        data = gzip.decompress(data)
    want = sys.argv[1] if len(sys.argv) > 1 else None
    try:
        layers = []
        for num, wt, val in fields(data):
            if num == 3 and wt == 2:
                name, feats = "", 0
                for lnum, lwt, lval in fields(val):
                    if lnum == 1 and lwt == 2:
                        name = lval.decode("utf-8", "replace")
                    elif lnum == 2 and lwt == 2:
                        feats += 1
                layers.append((name, feats))
    except ValueError as e:
        print(f"not a vector tile ({len(data)} bytes): {e}")
        return 1
    summary = " ".join(f"{n}:{c}" for n, c in layers) or "no layers"
    if not any(c > 0 for _, c in layers):
        print(f"vector tile has no features ({len(data)} bytes; {summary})")
        return 1
    if want and not any(n == want or n.endswith("." + want) for n, _ in layers):
        print(f"layer {want} missing ({summary})")
        return 1
    print(summary)
    return 0


if __name__ == "__main__":
    sys.exit(main())
