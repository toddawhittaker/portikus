#!/usr/bin/env python3
"""Checks that typing sounds and the typing on screen line up in the
walk-through video (STORYBOARD.md, "How it gets made").

For each typing burst in timeline-final.json (its first key and the box typed
into, in CSS pixels), it finds the first frame of the finished video where
the box changes, and prints the offset from the key. It exits 1 if any
offset is more than 150 ms either way, or if a burst shows no change at all.

  sync-check.py <timeline-final.json> <video.mp4>
"""

import json
import subprocess
import sys

SCALE = 4 / 3  # CSS pixels to video pixels: 1440 x 810 recorded, 1920 x 1080 shown
FPS = 60
BEFORE = 0.5  # seconds of video read before the key
BASELINE = 0.1  # the frame this long before the key is the "before" picture
AFTER = 2.5
PIXEL_STEP = 40  # a grey change this large counts
MIN_PIXELS = 50  # one small character; a text caret is about 35
LIMIT = 0.15


def frames(video: str, start: float, box: tuple[int, int, int, int]) -> list[bytes]:
    x, y, w, h = box
    out = subprocess.run(
        ["ffmpeg", "-loglevel", "error", "-ss", f"{max(start, 0):.3f}", "-i", video,
         "-t", f"{BEFORE + AFTER:.3f}", "-vf", f"fps={FPS},crop={w}:{h}:{x}:{y},format=gray",
         "-f", "rawvideo", "-"],
        capture_output=True, check=True).stdout
    size = w * h
    return [out[i:i + size] for i in range(0, len(out) - size + 1, size)]


def changed(a: bytes, b: bytes) -> int:
    return sum(1 for p, q in zip(a, b) if abs(p - q) > PIXEL_STEP)


def video_box(box: dict) -> tuple[int, int, int, int]:
    x = max(int(box["x"] * SCALE), 0)
    y = max(int(box["y"] * SCALE), 0)
    w = min(int(box["width"] * SCALE), 1920 - x)
    h = min(int(box["height"] * SCALE), 1080 - y)
    return x, y, max(w, 2), max(h, 2)


def offset(video: str, start: float, box: dict) -> float | None:
    seq = frames(video, start - BEFORE, video_box(box))
    if not seq:
        return None
    # The baseline is just before the key: clicking into a field, which
    # happens earlier, already shows a focus ring and the pointer.
    first = int((BEFORE - BASELINE) * FPS)
    base = seq[first]
    for i in range(first + 1, len(seq) - 6):
        if changed(seq[i], base) >= MIN_PIXELS and changed(seq[i + 6], base) >= MIN_PIXELS:
            return i / FPS - BEFORE
    return None


def main(timeline_path: str, video: str) -> int:
    bursts = json.loads(open(timeline_path).read()).get("bursts", [])
    rows = []
    for burst in bursts:
        rows.append((burst["start"], offset(video, burst["start"], burst["box"])))
    print(f"{'key at':>8}  {'picture':>8}")
    for start, off in rows:
        mark = "no change" if off is None else f"{off * 1000:+6.0f} ms"
        bad = off is None or abs(off) > LIMIT
        print(f"{start:8.2f}  {mark:>9}{'  FAIL' if bad else ''}")
    found = sorted(abs(o) for _, o in rows if o is not None)
    failed = [s for s, o in rows if o is None or abs(o) > LIMIT]
    if found:
        print(f"{len(rows)} bursts, worst {found[-1] * 1000:.0f} ms, median {found[len(found) // 2] * 1000:.0f} ms, {len(failed)} over {LIMIT * 1000:.0f} ms or unseen")
    return 1 if failed or not rows else 0


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    sys.exit(main(*sys.argv[1:]))
