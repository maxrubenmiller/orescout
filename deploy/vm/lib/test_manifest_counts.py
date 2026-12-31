"""Regression tests for manifest_counts.py (run: python3 -m unittest discover -s deploy/vm/lib)."""
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "manifest_counts.py")
SQL = os.path.join(HERE, "..", "..", "..", "db", "03_tile_publication.sql")
SERVING = ["legality_display", "legality_display_lowzoom", "legality_polygons", "legality_lowzoom",
           "claims_polygons", "waterways", "mrds", "prospectivity", "access"]


def good_manifest():
    tables = {f"tiles.{t}": 100 + i for i, t in enumerate(SERVING)}
    tables.update({"public.meta": 7, "public.supported_region": 8, "public.data_sources": 15})
    return {"release_id": "rtest-1", "tables": tables, "meta": {"claims_as_of": "2026-12-31"}}


class ManifestCounts(unittest.TestCase):
    def run_with(self, manifest, release="rtest-1", raw=None):
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
            f.write(raw if raw is not None else json.dumps(manifest))
            path = f.name
        try:
            return subprocess.run([sys.executable, SCRIPT, path, release, SQL],
                                  capture_output=True, text=True)
        finally:
            os.unlink(path)

    def test_valid_manifest_lists_every_table(self):
        r = self.run_with(good_manifest())
        self.assertEqual(r.returncode, 0, r.stderr)
        lines = dict(l.split("\t") for l in r.stdout.strip().splitlines())
        self.assertEqual(len(lines), 12)
        self.assertEqual(lines["public.meta"], "8")   # +1: release_id is stamped by seed.sh

    def test_release_id_already_exported_is_not_double_counted(self):
        m = good_manifest(); m["meta"]["release_id"] = "rtest-1"
        r = self.run_with(m)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("public.meta\t7", r.stdout)

    def test_missing_tables_section_fails(self):
        m = good_manifest(); del m["tables"]
        r = self.run_with(m)
        self.assertEqual(r.returncode, 1)
        self.assertEqual(r.stdout, "")
        self.assertIn("'tables' missing", r.stderr)

    def test_missing_serving_table_fails(self):
        m = good_manifest(); del m["tables"]["tiles.claims_polygons"]
        r = self.run_with(m)
        self.assertEqual(r.returncode, 1)
        self.assertIn("tiles.claims_polygons: missing", r.stderr)

    def test_bad_counts_fail(self):
        for bad in (-1, "12", 1.5, None, True):
            m = good_manifest(); m["tables"]["tiles.mrds"] = bad
            r = self.run_with(m)
            self.assertEqual(r.returncode, 1, f"{bad!r} accepted")

    def test_wrong_release_fails(self):
        r = self.run_with(good_manifest(), release="rother")
        self.assertEqual(r.returncode, 1)
        self.assertIn("release_id", r.stderr)

    def test_not_json_fails(self):
        r = self.run_with(None, raw="{not json")
        self.assertEqual(r.returncode, 1)
        self.assertIn("not JSON", r.stderr)


if __name__ == "__main__":
    unittest.main()
