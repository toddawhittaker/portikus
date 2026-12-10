#!/usr/bin/env python3
"""Tests for keytrack.py's run grouping and where each run's sound lands."""

import array
import unittest

import keytrack

RATE = keytrack.RATE


def clicks(every: float, seconds: float) -> array.array:
    """A stand-in recording: a 5 ms burst every `every` seconds, silence between."""
    out = array.array("h", bytes(2 * int(seconds * RATE)))
    t = 0.1
    while t < seconds - 0.01:
        start = int(t * RATE)
        for i in range(int(0.005 * RATE)):
            out[start + i] = 20000 if i % 2 else -20000
        t += every
    return out


def audible(track: array.array) -> tuple[float, float]:
    loud = [i for i, s in enumerate(track) if abs(s) > 0.01]
    return loud[0] / RATE, loud[-1] / RATE


class Runs(unittest.TestCase):
    def test_keys_under_the_gap_apart_share_a_run(self):
        self.assertEqual(keytrack.runs([1.0, 1.1, 1.5, 3.0, 3.2]), [(1.0, 1.5), (3.0, 3.2)])

    def test_a_key_after_a_pause_starts_a_new_run(self):
        self.assertEqual(keytrack.runs([1.0, 1.6]), [(1.0, 1.0), (1.6, 1.6)])

    def test_a_lone_key_is_a_run_of_its_own(self):
        self.assertEqual(keytrack.runs([2.0, 5.0, 5.05]), [(2.0, 2.0), (5.0, 5.05)])

    def test_keys_out_of_order_are_sorted_first(self):
        self.assertEqual(keytrack.runs([1.1, 1.0]), [(1.0, 1.1)])

    def test_no_keys_no_runs(self):
        self.assertEqual(keytrack.runs([]), [])


class Lay(unittest.TestCase):
    def test_a_run_sounds_from_its_first_key_to_just_after_its_last(self):
        track = keytrack.lay([2.0, 2.05, 2.5], [], clicks(0.1, 4.0), 5.0)
        start, end = audible(track)
        self.assertAlmostEqual(start, 2.0, delta=0.012)
        self.assertLessEqual(end, 2.5 + keytrack.TAIL)
        self.assertGreater(end, 2.5)

    def test_typing_is_quieter_while_a_beat_plays(self):
        recording = clicks(0.1, 4.0)
        plain = keytrack.lay([1.0, 1.3], [], recording, 3.0)
        ducked = keytrack.lay([1.0, 1.3], [(0.0, 3.0)], recording, 3.0)
        ratio = max(abs(s) for s in ducked) / max(abs(s) for s in plain)
        self.assertAlmostEqual(ratio, 10 ** (keytrack.DUCK_DB / 20), delta=0.01)

    def test_a_run_longer_than_the_recording_fails_plainly(self):
        with self.assertRaises(SystemExit):
            keytrack.lay([0.5, 1.0, 1.5, 2.0, 2.5], [], clicks(0.1, 1.0), 4.0)


if __name__ == "__main__":
    unittest.main()
