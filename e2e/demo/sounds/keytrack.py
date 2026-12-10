#!/usr/bin/env python3
"""Writes the walk-through video's typing track for build.sh.

At each key time in timeline-final.json it lays one of the taps from
make-keys.sh: a heavier one for Enter and the space bar, otherwise one of
seven, picked at random with a fixed seed so every build is the same, each
within +/-2 dB. A key typed while a narration beat plays is 6 dB quieter.
The track's overall level is set afterwards by build.sh.

  keytrack.py <timeline-final.json> <narration manifest.json> <seconds> <out.wav>
"""

import array
import json
import random
import sys
import wave
from pathlib import Path

HERE = Path(__file__).resolve().parent
RATE = 48000
SEED = 2026
SPREAD_DB = 2.0
DUCK_DB = -6.0


def read_tap(path: Path) -> array.array:
    with wave.open(str(path)) as w:
        if (w.getframerate(), w.getnchannels(), w.getsampwidth()) != (RATE, 1, 2):
            raise SystemExit(f"{path} is not 48 kHz mono 16-bit")
        samples = array.array("h")
        samples.frombytes(w.readframes(w.getnframes()))
    return samples


def speaking(timeline: dict, manifest: dict) -> list[tuple[float, float]]:
    """The spans in which a narration beat is playing."""
    lengths = {(s["id"], b["n"]): b["seconds"] for s in manifest["scenes"] for b in s["beats"]}
    spans = []
    for scene in timeline["scenes"]:
        for beat in scene.get("beats", []):
            spans.append((beat["start"], beat["start"] + lengths.get((scene["id"], beat["n"]), 0)))
    return spans


def main(timeline_path: str, manifest_path: str, seconds: str, out_path: str) -> int:
    timeline = json.loads(Path(timeline_path).read_text())
    manifest = json.loads(Path(manifest_path).read_text())
    light = [read_tap(HERE / f"key-{n}.wav") for n in range(1, 8)]
    heavy = read_tap(HERE / "key-heavy.wav")
    spans = speaking(timeline, manifest)
    heavy_times = {round(t, 3) for t in timeline.get("heavyKeys", [])}

    track = array.array("f", bytes(4 * int(float(seconds) * RATE)))
    pick = random.Random(SEED)
    for t in timeline.get("keys", []):
        tap = heavy if round(t, 3) in heavy_times else pick.choice(light)
        db = pick.uniform(-SPREAD_DB, SPREAD_DB)
        if any(a <= t < b for a, b in spans):
            db += DUCK_DB
        gain = 10 ** (db / 20) / 32768
        start = int(t * RATE)
        for i, sample in enumerate(tap[: max(0, len(track) - start)]):
            track[start + i] += sample * gain

    with wave.open(out_path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(array.array("h", (max(-32767, min(32767, int(s * 32767))) for s in track)).tobytes())
    print(f"{len(timeline.get('keys', []))} keys in {out_path}")
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 5:
        raise SystemExit(__doc__)
    sys.exit(main(*sys.argv[1:]))
