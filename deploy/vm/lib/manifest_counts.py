#!/usr/bin/env python3
"""Validate a seed manifest and print the row counts a seeded database must have (deploy/vm).

Used by seed.sh and verify_release.sh before their row-count loops, so a malformed manifest fails
loudly instead of silently producing zero checks.

    manifest_counts.py <manifest.json> <release-id> <db/03_tile_publication.sql>

Requires: valid JSON; release_id == <release-id>; a "tables" object containing EVERY serving table
of the tile publication allow-list (tiles.<name>) plus public.meta, public.supported_region and
public.data_sources, each a non-negative integer; a "meta" object. Prints "<table>\t<count>" per
required table (public.meta + 1 when the export had no release_id row: seed.sh stamps it) and exits
0; prints the problems to stderr and exits 1 otherwise.
"""
import json
import re
import sys

META_TABLES = ("public.meta", "public.supported_region", "public.data_sources")


def allow_list(sql_path):
    sql = open(sql_path).read()
    m = re.search(r"ARRAY\[(.*?)\];", sql, re.S)
    if not m:
        raise ValueError(f"no published ARRAY[...] in {sql_path}")
    names = re.findall(r"'([a-z0-9_]+)'", m.group(1))
    if not names:
        raise ValueError(f"empty allow-list in {sql_path}")
    return [f"tiles.{n}" for n in names]


def main(argv):
    if len(argv) != 4:
        print(__doc__.strip().splitlines()[2].strip(), file=sys.stderr)
        return 2
    path, release_id, sql_path = argv[1:]
    problems = []
    try:
        m = json.load(open(path))
    except (OSError, ValueError) as e:
        print(f"manifest unreadable or not JSON: {e}", file=sys.stderr)
        return 1
    try:
        required = allow_list(sql_path) + list(META_TABLES)
    except (OSError, ValueError) as e:
        print(f"cannot read the allow-list: {e}", file=sys.stderr)
        return 1
    if not isinstance(m, dict):
        print("manifest is not a JSON object", file=sys.stderr)
        return 1
    if m.get("release_id") != release_id:
        problems.append(f"release_id is {m.get('release_id')!r}, expected {release_id!r}")
    tables = m.get("tables")
    meta = m.get("meta")
    if not isinstance(tables, dict):
        problems.append("'tables' missing or not an object")
        tables = {}
    if not isinstance(meta, dict):
        problems.append("'meta' missing or not an object")
        meta = {}
    for t in required:
        v = tables.get(t)
        if t not in tables:
            problems.append(f"{t}: missing from manifest")
        elif isinstance(v, bool) or not isinstance(v, int) or v < 0:
            problems.append(f"{t}: count {v!r} is not a non-negative integer")
    if problems:
        print("manifest invalid:\n  " + "\n  ".join(problems), file=sys.stderr)
        return 1
    for t in required:
        n = tables[t] + (1 if t == "public.meta" and "release_id" not in meta else 0)
        print(f"{t}\t{n}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
