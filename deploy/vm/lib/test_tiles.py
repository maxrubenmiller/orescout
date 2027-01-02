import unittest

from tiles import REGION_BBOX, block, controls, opening, region


class Tiles(unittest.TestCase):
    def test_opening_viewport_1366x768_at_z6(self):
        # -117, 39 at z6 is tile (11.2, 24.5); 1366x768 spans 2.67 x 1.5 tiles of 512 px.
        t = opening(-117.0, 39.0, 6, 1366, 768)
        self.assertEqual(sorted({x for _, x, _ in t}), [9, 10, 11, 12])
        self.assertEqual(sorted({y for _, _, y in t}), [23, 24, 25])
        self.assertEqual(len(t), 12)

    def test_region_counts_match_the_spec(self):
        counts = {z: len(region(REGION_BBOX, [z])) for z in range(9)}
        self.assertEqual(counts, {0: 1, 1: 1, 2: 1, 3: 2, 4: 4, 5: 12, 6: 30, 7: 90, 8: 306})
        self.assertEqual(sum(counts.values()), 447)

    def test_block_is_clipped_to_the_grid(self):
        self.assertEqual(len(block(-117.0, 39.0, [1], 2)), 4)    # the whole z1 grid
        self.assertEqual(len(block(-117.0, 39.0, [6], 2)), 25)

    def test_opening_tiles_lie_inside_the_region(self):
        self.assertTrue(set(opening(-117.0, 39.0, 6, 1366, 768)) <= set(region(REGION_BBOX, [6])))

    def test_controls_are_fixed_and_distinct(self):
        c = controls()
        self.assertEqual(len(c), 19)
        self.assertEqual(len(set(c)), 19)
        self.assertEqual(c, controls())


if __name__ == "__main__":
    unittest.main()
