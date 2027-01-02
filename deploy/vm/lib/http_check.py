#!/usr/bin/env python3
"""Check one HTTP response's status and its Cache-Control header, strictly.

Reads a `curl -D <file>` header dump (or stdin with "-"). Checks only the FINAL response block, so an
interim `100 Continue` or a followed redirect cannot confuse it. Requires exactly ONE Cache-Control
field whose value equals the expected value exactly (after trimming outer whitespace).

Why strict: caches combine repeated Cache-Control fields into one list (RFC 9111 §5.2), so a stray
"no-store" next to "public, max-age=..." silently disables caching. The launch gateway did exactly
that, and a presence-only grep passed it.

Usage:
  http_check.py HEADERS --status 200 --cache-control 'public, max-age=3600'
Exit 0 on a match. Exit 1 with "expected ... / got ..." on stdout otherwise. Prints no other header.
"""
import argparse
import sys


def final_block(text: str) -> list[str]:
    """Lines of the last response block (status line first), CRLF normalized."""
    blocks, current = [], []
    for raw in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        if raw.startswith("HTTP/"):
            if current:
                blocks.append(current)
            current = [raw]
        elif current:
            if raw.strip() == "":
                blocks.append(current)
                current = []
            else:
                current.append(raw)
    if current:
        blocks.append(current)
    return blocks[-1] if blocks else []


def parse(text: str) -> tuple[int | None, list[str]]:
    """(status, [every Cache-Control value, duplicates kept, in order])."""
    block = final_block(text)
    if not block:
        return None, []
    parts = block[0].split()
    status = int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else None
    values = []
    for line in block[1:]:
        name, sep, value = line.partition(":")
        if sep and name.strip().lower() == "cache-control":
            values.append(value.strip())
    return status, values


def check(text: str, want_status: int, want_cc: str) -> tuple[bool, str]:
    status, values = parse(text)
    problems = []
    if status != want_status:
        problems.append(f"status: expected {want_status} / got {status}")
    if len(values) != 1 or values[0] != want_cc:
        got = " + ".join(repr(v) for v in values) if values else "none"
        problems.append(f"Cache-Control: expected exactly one {want_cc!r} / got {got}")
    return (not problems), "; ".join(problems)


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("headers", help="curl -D dump, or - for stdin")
    ap.add_argument("--status", type=int, required=True)
    ap.add_argument("--cache-control", required=True)
    a = ap.parse_args(argv)
    text = sys.stdin.read() if a.headers == "-" else open(a.headers, encoding="latin-1").read()
    ok, msg = check(text, a.status, a.cache_control)
    if not ok:
        print(msg)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
