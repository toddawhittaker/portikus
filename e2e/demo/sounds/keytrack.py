#!/usr/bin/env python3
"""Writes the walk-through video's typing track for build.sh.

The key times in timeline-final.json are grouped into runs: a key less than
RUN_GAP seconds after the one before joins its run, Enter and the space bar
included. Each run plays a stretch of a real typing recording (SOURCES.md)
from its first key to 80 ms after its last, so a run sounds like rapid
typing rather than one tap per key. Each stretch starts on a keystroke in
the recording, so the first clack lands with the first key on screen,
picked with a fixed seed so every build is the same and repeated runs do
not sound alike. Typing is 6 dB quieter while a narration beat plays. The
track's overall level is set afterwards by build.sh.

  keytrack.py <timeline-final.json> <narration manifest.json> <seconds> <out.wav>
"""

import array
import json
import math
import random
import sys
import wave
from pathlib import Path

HERE = Path(__file__).resolve().parent
RECORDING = HERE / "typing-dustin15.wav"
RATE = 48000
SEED = 2026
RUN_GAP = 0.6
FADE_IN = 0.02
TAIL = 0.08
FADE_OUT = 0.04
DUCK_DB = -6.0
DUCK_RAMP = 0.05


def read_wav(path: Path) -> array.array:
    with wave.open(str(path)) as w:
        if (w.getframerate(), w.getnchannels(), w.getsampwidth()) != (RATE, 1, 2):
            raise SystemExit(f"{path} is not 48 kHz mono 16-bit")
        samples = array.array("h")
        samples.frombytes(w.readframes(w.getnframes()))
    return samples


def runs(keys: list[float], gap: float = RUN_GAP) -> list[tuple[float, float]]:
    """The (first key, last key) of each run of keys typed less than gap apart."""
    out: list[list[float]] = []
    for t in sorted(keys):
        if out and t - out[-1][1] < gap:
            out[-1][1] = t
        else:
            out.append([t, t])
    return [(a, b) for a, b in out]


def onsets(samples: array.array) -> list[float]:
    """Keystroke times in a recording: 10 ms frames whose level jumps 8 dB in
    20 ms to at least 15 dB over the quiet between keys."""
    hop = RATE // 100
    level = []
    for i in range(0, len(samples) - hop, hop):
        power = sum(s * s for s in samples[i : i + hop]) / hop
        level.append(10 * math.log10(power + 1))
    floor = sorted(level)[len(level) // 10]
    found: list[int] = []
    for i in range(2, len(level)):
        if level[i] - level[i - 2] > 8 and level[i] > floor + 15 and (not found or i - found[-1] > 5):
            found.append(i)
    # The frame where the jump lands; the clack began up to one frame earlier.
    return [(i - 1) / 100 for i in found]


def speaking(timeline: dict, manifest: dict) -> list[tuple[float, float]]:
    """The spans in which a narration beat is playing."""
    lengths = {(s["id"], b["n"]): b["seconds"] for s in manifest["scenes"] for b in s["beats"]}
    spans = []
    for scene in timeline["scenes"]:
        for beat in scene.get("beats", []):
            spans.append((beat["start"], beat["start"] + lengths.get((scene["id"], beat["n"]), 0)))
    return spans


def duck(t: float, spans: list[tuple[float, float]]) -> float:
    """The duck in dB at time t, ramped in and out at each span's edges."""
    depth = 0.0
    for a, b in spans:
        if a - DUCK_RAMP < t < b + DUCK_RAMP:
            depth = max(depth, min(1.0, (t - a + DUCK_RAMP) / DUCK_RAMP, (b + DUCK_RAMP - t) / DUCK_RAMP))
    return DUCK_DB * depth


def lay(keys: list[float], spans: list[tuple[float, float]], recording: array.array, seconds: float) -> array.array:
    """The typing track: one stretch of the recording per run of keys."""
    track = array.array("f", bytes(4 * int(seconds * RATE)))
    starts = onsets(recording)
    length = len(recording) / RATE
    pick = random.Random(SEED)
    for first, last in runs(keys):
        span = FADE_IN + (last - first) + TAIL
        fits = [o for o in starts if o >= FADE_IN and o - FADE_IN + span <= length]
        if not fits:
            raise SystemExit(f"keytrack.py: a {last - first:.1f} s typing run is longer than {RECORDING.name}")
        source = int((pick.choice(fits) - FADE_IN) * RATE)
        at = int((first - FADE_IN) * RATE)
        n = min(int(span * RATE), len(track) - at)
        near = [(a, b) for a, b in spans if a < last + TAIL + DUCK_RAMP and b > first - FADE_IN - DUCK_RAMP]
        for i in range(max(0, -at), n):
            fade = min(1.0, i / (FADE_IN * RATE), (n - i) / (FADE_OUT * RATE))
            gain = fade * 10 ** (duck((at + i) / RATE, near) / 20) / 32768
            track[at + i] += recording[source + i] * gain
    return track


def main(timeline_path: str, manifest_path: str, seconds: str, out_path: str) -> int:
    timeline = json.loads(Path(timeline_path).read_text())
    manifest = json.loads(Path(manifest_path).read_text())
    keys = timeline.get("keys", [])
    track = lay(keys, speaking(timeline, manifest), read_wav(RECORDING), float(seconds))
    with wave.open(out_path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(array.array("h", (max(-32767, min(32767, int(s * 32767))) for s in track)).tobytes())
    print(f"{len(keys)} keys in {len(runs(keys))} runs in {out_path}")
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 5:
        raise SystemExit(__doc__)
    sys.exit(main(*sys.argv[1:]))
