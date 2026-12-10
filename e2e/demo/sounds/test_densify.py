#!/usr/bin/env python3
"""Tests for densify.py: each keystroke is cut once and laid at the asked rate."""

import unittest

import densify
from test_keytrack import clicks

RATE = densify.RATE


class Grains(unittest.TestCase):
    def test_each_keystroke_is_cut_once_and_no_longer_than_a_grain(self):
        sounds = densify.grains(clicks(0.2, 2.0))
        self.assertEqual(len(sounds), 10)
        self.assertTrue(all(len(g) <= densify.GRAIN * RATE + 1 for g in sounds))


class Densify(unittest.TestCase):
    def test_keystrokes_come_at_the_asked_rate(self):
        out = densify.densify(clicks(0.2, 3.0), 20, 4.0)
        # Count the laid clicks by their rising edges after a silence of 20 ms.
        loud = [abs(s) > 1000 for s in out]
        edges = sum(1 for i in range(960, len(loud)) if loud[i] and not any(loud[i - 960 : i]))
        self.assertAlmostEqual(edges / 4.0, 20, delta=3)

    def test_peak_is_one_db_under_full_scale(self):
        out = densify.densify(clicks(0.2, 3.0), 15, 2.0)
        self.assertAlmostEqual(max(abs(s) for s in out) / 32767, densify.PEAK, delta=0.001)


if __name__ == "__main__":
    unittest.main()
