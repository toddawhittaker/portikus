#!/usr/bin/env python3
"""Makes a faster-typing version of a typing recording without changing how
each key sounds (SOURCES.md).

Each keystroke is cut out whole, from just before its onset through its
first 60 ms, and the keystrokes are laid down again closer together, in
shuffled order, with the spacing and level varied a little so it does not
sound mechanical. Decays overlap where keys come quickly. Stretching the
whole recording instead would smear the clicks. Fixed seed, so it repeats.

  densify.py <in.wav> <keys per second> <seconds> <out.wav>
"""

import array
import random
import sys
import wave
from pathlib import Path

import keytrack

RATE = keytrack.RATE
SEED = 2026
PRE_ROLL = 0.01
GRAIN = 0.06
FADE_IN = 0.002
FADE_OUT = 0.015
SPACING_JITTER = 0.3
LEVEL_JITTER_DB = 2.0
PEAK = 10 ** (-1 / 20)


def grains(samples: array.array) -> list[list[float]]:
    """Each keystroke's own sound, ending before the next one starts."""
    starts = [o - PRE_ROLL for o in keytrack.onsets(samples) if o >= PRE_ROLL]
    out = []
    for i, start in enumerate(starts):
        end = min(start + GRAIN, starts[i + 1] if i + 1 < len(starts) else len(samples) / RATE)
        a, n = int(start * RATE), int((end - start) * RATE)
        if n < FADE_IN * RATE + FADE_OUT * RATE:
            continue
        out.append(
            [
                samples[a + j] * min(1.0, j / (FADE_IN * RATE), (n - j) / (FADE_OUT * RATE))
                for j in range(n)
            ]
        )
    return out


def densify(samples: array.array, rate: float, seconds: float) -> array.array:
    sounds = grains(samples)
    pick = random.Random(SEED)
    track = array.array("f", bytes(4 * int(seconds * RATE)))
    order: list[list[float]] = []
    t = 0.0
    while True:
        if not order:
            order = sounds[:]
            pick.shuffle(order)
        grain = order.pop()
        at = int(t * RATE)
        if at + len(grain) > len(track):
            break
        gain = 10 ** (pick.uniform(-LEVEL_JITTER_DB, LEVEL_JITTER_DB) / 20)
        for j, s in enumerate(grain):
            track[at + j] += s * gain
        t += pick.uniform(1 - SPACING_JITTER, 1 + SPACING_JITTER) / rate
    loudest = max(abs(s) for s in track)
    return array.array("h", (int(s * PEAK * 32767 / loudest) for s in track))


def main(in_path: str, rate: str, seconds: str, out_path: str) -> int:
    out = densify(keytrack.read_wav(Path(in_path)), float(rate), float(seconds))
    with wave.open(out_path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(out.tobytes())
    print(f"{out_path}: {len(grains(keytrack.read_wav(Path(in_path))))} keystrokes at {rate} a second")
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 5:
        raise SystemExit(__doc__)
    sys.exit(main(*sys.argv[1:]))
