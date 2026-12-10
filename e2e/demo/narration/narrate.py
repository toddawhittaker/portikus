#!/usr/bin/env python3
"""Narration tooling for the Portikus walk-through video (see ../STORYBOARD.md).

  draft      voice every beat with the free local Kokoro voice
  final      voice every beat with ElevenLabs (spends paid credit)

A beat is one paragraph of a scene's narration, voiced as its own clip, so
the recorder can start it when its action begins (STORYBOARD.md, "Beats").
  subtitles  write the .srt file and the YouTube chapter list

Only `draft` needs the Kokoro virtual environment; it re-runs itself inside it.
"""

import argparse
import array
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import wave
from dataclasses import dataclass
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
STORYBOARD = HERE.parent / "STORYBOARD.md"
CACHE = REPO / ".cache" / "demo" / "narration"
VENV = REPO / ".cache" / "demo" / "kokoro-venv"
# The paid ElevenLabs clips, committed so they never have to be bought again.
COMMITTED_FINAL = HERE / "final"

KOKORO_VOICE = "am_fenrir"
# One pace for every beat, never stretched: about Quentin's measured 2.86
# words a second (116 words in 40.6 s) across the whole script.
KOKORO_SPEED = 1.1
KOKORO_RATE = 24000
SENTENCE_GAP = 0.45
ESPEAK_LIBRARY = "/usr/lib/x86_64-linux-gnu/libespeak-ng.so.1"
ESPEAK_DATA = "/usr/lib/x86_64-linux-gnu/espeak-ng-data"

ELEVEN_VOICE = "Aa6nEBJJMKJwJkCx8VU2"
ELEVEN_MODEL = "eleven_v4"
ELEVEN_SETTINGS = {
    "stability": 0.5,
    "similarity_boost": 0.75,
    "style": 0,
    "use_speaker_boost": True,
    "speed": 1.0,
}
ELEVEN_KEY_FILE = Path.home() / ".config" / "foreman" / "elevenlabs.env"
ELEVEN_API = "https://api.elevenlabs.io/v1"

OUTPUT_RATE = 48000
CUE_LINE_WIDTH = 42
MIN_CHAPTER_SECONDS = 10
MIN_CHAPTERS = 3
SPECIAL_CHAPTER_TITLES = {"end": "Wrapping up"}

BOLD = re.compile(r"\*\*(.+?)\*\*(,?)")
HEADING = re.compile(r"^### (?:(Title card)|(End card)|(\d+)\. (.+?))(?: \(\d+ s\))?$")
SENTENCE_END = re.compile(r"(?<=[.!?])\s+")
EXPECTED_IDS = ["title"] + [f"s{n:02d}" for n in range(1, 21)] + ["end"]


@dataclass
class Scene:
    id: str
    title: str
    paragraphs: list[str]  # raw Markdown, one string per paragraph


@dataclass
class Beat:
    scene: Scene
    n: int  # 1-based, in storyboard paragraph order
    paragraph: str  # raw Markdown

    @property
    def id(self) -> str:
        return f"{self.scene.id}.{self.n}"


def beats_of(scenes: list[Scene]) -> list[Beat]:
    return [Beat(scene, n, p) for scene in scenes for n, p in enumerate(scene.paragraphs, 1)]


# ---------------------------------------------------------------- storyboard


def parse_storyboard(text: str) -> list[Scene]:
    headings: list[Scene] = []
    narration: list[list[str]] = []  # narration lines of each scene, in step with headings
    inside_scenes = False
    for line in text.splitlines():
        if line.startswith("### "):
            headings.append(_scene_from_heading(line))
            narration.append([])
            inside_scenes = True
        elif line.startswith("## "):
            inside_scenes = False
        elif inside_scenes and line.startswith(">"):
            narration[-1].append(line[1:].strip())

    found = [s.id for s in headings]
    if found != EXPECTED_IDS:
        raise ValueError(f"storyboard scene headings are {found}, expected {EXPECTED_IDS}")
    for scene, lines in zip(headings, narration):
        scene.paragraphs = _paragraphs(lines)
        if not scene.paragraphs:
            raise ValueError(f"scene {scene.id} has no narration")
    return headings


def _scene_from_heading(heading: str) -> Scene:
    match = HEADING.match(heading)
    if not match:
        raise ValueError(f"unrecognised scene heading: {heading!r}")
    title_card, end_card, number, title = match.groups()
    if title_card:
        return Scene("title", "Title card", [])
    if end_card:
        return Scene("end", "End card", [])
    return Scene(f"s{int(number):02d}", title, [])


def _paragraphs(lines: list[str]) -> list[str]:
    paragraphs: list[str] = []
    current: list[str] = []
    for line in lines + [""]:
        if line:
            current.append(line)
        elif current:
            paragraphs.append(" ".join(current))
            current = []
    return paragraphs


# ------------------------------------------------------------ text clean-ups


def plain_paragraph(raw: str) -> str:
    return BOLD.sub(lambda m: m.group(1) + m.group(2), raw).replace("`", "")


def plain_text(paragraphs: list[str]) -> str:
    return "\n\n".join(plain_paragraph(p) for p in paragraphs)


@dataclass
class Say:
    """How a written word is said: a plain respelling both voices read, and
    for Kokoro, optionally, exact phonemes (misaki's [word](/phonemes/))."""
    written: re.Pattern
    respelling: str
    phonemes: str | None = None


# A file's extension is read out letter by letter: main.ts, "main dot T S".
EXTENSION = re.compile(r"\b([\w-]+)\.(ts|md)\b")
# Applied after EXTENSION, so README.md becomes "read me dot M D".
PRONUNCIATIONS = [
    Say(re.compile(r"\bREADME\b"), "read me", "ɹˈid mˌi"),
    # The file and the document are both a résumé, never "resume" as in continue.
    Say(re.compile(r"\bresume\b"), "résumé", "ɹˈɛzumˌA"),
    # Said "IN-uh-tek", as in Office Space.
    Say(re.compile(r"\bInitech\b"), "Innuh-tek", "ˈɪnətˌɛk"),
    Say(re.compile(r"(?<![\w/])/(compact|handoff|clear)\b"), r"slash \1"),
    Say(re.compile(r"\bF8\b"), "F eight"),
    # "SOO-doo", rhyming with voodoo.
    Say(re.compile(r"\bsudo\b"), "soo-doo", "sˈudu"),
    # "GIT-hub": Kokoro stresses "hub"; ElevenLabs already says it right.
    Say(re.compile(r"\bGitHub\b"), "GitHub", "ɡˈɪthʌb"),
    Say(re.compile(r"\bnpm\b"), "N P M"),
    Say(re.compile(r"\bbtop\b"), "B top"),
    Say(re.compile(r"\bfastfetch\b"), "fast fetch"),
    Say(re.compile(r"\bnginx\b"), "engine X"),
    Say(re.compile(r"\bDockerfile\b"), "Docker file"),
    Say(re.compile(r"\b8080\b"), "eighty eighty"),
]


def spoken(text: str, phonemes: bool) -> str:
    """The words as a voice should say them; subtitles keep the written text."""
    text = EXTENSION.sub(lambda m: f"{m.group(1)} dot {' '.join(m.group(2).upper())}", text)
    for say in PRONUNCIATIONS:
        def replace(m: re.Match, say: Say = say) -> str:
            words = m.expand(say.respelling)
            return f"[{words}](/{say.phonemes}/)" if phonemes and say.phonemes else words
        text = say.written.sub(replace, text)
    return text


def kokoro_paragraph(raw: str) -> str:
    # A comma that already follows the name moves inside the quotes, so there is only one.
    return BOLD.sub(lambda m: f'"[{m.group(1)}](+2),"', spoken(raw.replace("`", ""), True))


def eleven_paragraph(raw: str) -> str:
    return spoken(plain_paragraph(raw), False)


def split_sentences(paragraph: str) -> list[str]:
    return [s for s in SENTENCE_END.split(paragraph.strip()) if s]


# ------------------------------------------------------------ shared helpers


def digest(parts: dict) -> str:
    return hashlib.sha256(json.dumps(parts, sort_keys=True).encode()).hexdigest()


def run_ffmpeg(*args: str | Path, stdin: bytes | None = None) -> None:
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", *map(str, args)],
                   input=stdin, check=True)


def probe_seconds(path: Path) -> float:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration",
         "-of", "default=nw=1:nk=1", str(path)],
        capture_output=True, text=True, check=True)
    return float(out.stdout.strip())


def speech_end(path: Path) -> float:
    """Seconds into a 16-bit WAV clip where speech stops: the end of its last
    10 ms with a peak over -40 dBFS. The voices leave silence after it, which
    the recorder's pauses between scenes must not count twice."""
    with wave.open(str(path)) as w:
        if w.getsampwidth() != 2:
            raise SystemExit(f"{path} is not 16-bit")
        rate, channels = w.getframerate(), w.getnchannels()
        samples = array.array("h")
        samples.frombytes(w.readframes(w.getnframes()))
    samples = samples[::channels]
    hop = rate // 100
    for end in range(len(samples), 0, -hop):
        if max(abs(s) for s in samples[max(0, end - hop):end]) > 328:
            return round(end / rate, 3)
    return 0.0


def publish(store_file: Path, out_file: Path) -> None:
    out_file.unlink(missing_ok=True)
    try:
        os.link(store_file, out_file)
    except OSError:
        out_file.write_bytes(store_file.read_bytes())


def write_manifest(mode: str, scenes: list[Scene], out_dir: Path, stores: dict[str, Path]) -> Path:
    """Publish each beat's clip as <scene>.<n>.wav and list them by scene."""
    entries = []
    kept = set()
    for scene in scenes:
        beats = []
        for beat in beats_of([scene]):
            clip = out_dir / f"{beat.id}.wav"
            publish(stores[beat.id], clip)
            kept.add(clip.name)
            beats.append({
                "n": beat.n,
                "text": plain_paragraph(beat.paragraph),
                "seconds": probe_seconds(clip),
                "speechEnd": speech_end(clip),
                "hash": stores[beat.id].stem,
                "file": str(clip),
            })
        entries.append({"id": scene.id, "title": scene.title, "beats": beats})
    # Clips from an older script, such as whole-scene ones, would only mislead.
    for old in out_dir.glob("*.wav"):
        if old.name not in kept:
            old.unlink()
    manifest = out_dir / "manifest.json"
    manifest.write_text(json.dumps({"mode": mode, "scenes": entries}, indent=2) + "\n")
    return manifest


def load_scenes() -> list[Scene]:
    return parse_storyboard(STORYBOARD.read_text())


# --------------------------------------------------------------------- draft


def draft_hash(beat: Beat) -> str:
    return digest({
        "engine": "kokoro-0.9.4",
        "text": kokoro_paragraph(beat.paragraph),
        "voice": KOKORO_VOICE,
        "speed": KOKORO_SPEED,
        "sentence_gap": SENTENCE_GAP,
        "output_rate": OUTPUT_RATE,
    })


def ensure_kokoro_env() -> None:
    """Re-run this command inside the Kokoro virtual environment."""
    if Path(sys.prefix).resolve() == VENV.resolve():
        return
    if not (VENV / "bin" / "python").exists():
        subprocess.run([str(HERE / "setup.sh")], check=True)
    python = str(VENV / "bin" / "python")
    os.execv(python, [python, str(Path(__file__).resolve()), *sys.argv[1:]])


def cmd_draft() -> int:
    ensure_kokoro_env()
    started = time.monotonic()
    scenes = load_scenes()
    beats = beats_of(scenes)
    out_dir = CACHE / "draft"
    store_dir = out_dir / "by-hash"
    store_dir.mkdir(parents=True, exist_ok=True)

    stores = {b.id: store_dir / f"{draft_hash(b)}.wav" for b in beats}
    todo = [b for b in beats if not stores[b.id].exists()]
    print(f"{len(beats) - len(todo)} beats cached, {len(todo)} to voice")

    if todo:
        voice = _KokoroVoice()
        for beat in todo:
            voice.render(beat, stores[beat.id])
            print(f"  {beat.id}: voiced", flush=True)

    manifest = write_manifest("draft", scenes, out_dir, stores)
    total = sum(b["seconds"] for s in json.loads(manifest.read_text())["scenes"] for b in s["beats"])
    print(f"wrote {manifest}")
    print(f"total {total:.1f} s in {time.monotonic() - started:.1f} s")
    return 0


class _KokoroVoice:
    def __init__(self) -> None:
        import numpy
        import torch
        from kokoro import KPipeline
        from phonemizer.backend.espeak.wrapper import EspeakWrapper

        if not Path(ESPEAK_LIBRARY).exists():
            raise SystemExit(f"{ESPEAK_LIBRARY} not found; install it with: sudo apt install espeak-ng")
        # espeakng_loader bakes in a data path that does not exist here.
        EspeakWrapper.set_library(ESPEAK_LIBRARY)
        EspeakWrapper.set_data_path(ESPEAK_DATA)

        self.numpy = numpy
        device = "cuda" if torch.cuda.is_available() else "cpu"
        print(f"Kokoro on {device}", flush=True)
        self.pipeline = KPipeline(lang_code=KOKORO_VOICE[0], device=device)

    def render(self, beat: Beat, store_file: Path) -> None:
        import soundfile

        np = self.numpy
        pieces = []
        for index, sentence in enumerate(split_sentences(kokoro_paragraph(beat.paragraph))):
            if index:
                pieces.append(self._silence(SENTENCE_GAP))
            for _, _, audio in self.pipeline(sentence, voice=KOKORO_VOICE, speed=KOKORO_SPEED,
                                             split_pattern=None):
                pieces.append(audio.detach().cpu().numpy())
        samples = np.concatenate(pieces)

        with tempfile.TemporaryDirectory(dir=store_file.parent) as tmp:
            raw = Path(tmp) / "raw.wav"
            resampled = Path(tmp) / "resampled.wav"
            soundfile.write(raw, samples, KOKORO_RATE)
            run_ffmpeg("-i", raw, "-ar", OUTPUT_RATE, "-ac", 1, resampled)
            resampled.replace(store_file)

    def _silence(self, seconds: float):
        return self.numpy.zeros(int(KOKORO_RATE * seconds), dtype=self.numpy.float32)


# --------------------------------------------------------------------- final


def final_hash(text: str) -> str:
    return digest({"text": text, "voice": ELEVEN_VOICE, "model": ELEVEN_MODEL,
                   "settings": ELEVEN_SETTINGS})


def reuse_committed(stores: dict[str, Path], committed: Path) -> None:
    """Copy into the cache each missing clip whose hash matches a committed one."""
    manifest = committed / "manifest.json"
    if not manifest.exists():
        return
    by_hash = {b["hash"]: committed / b["file"]
               for s in json.loads(manifest.read_text())["scenes"] for b in s["beats"] if "hash" in b}
    for store in stores.values():
        source = by_hash.get(store.stem)
        if not store.exists() and source and source.exists():
            store.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, store)


def read_api_key() -> str:
    for line in ELEVEN_KEY_FILE.read_text().splitlines():
        name, _, value = line.removeprefix("export ").partition("=")
        if name.strip() == "ELEVENLABS_API_KEY":
            return value.strip().strip("'\"")
    raise SystemExit(f"ELEVENLABS_API_KEY not found in {ELEVEN_KEY_FILE}")


def _request(key: str, url: str, body: dict | None = None) -> bytes:
    request = urllib.request.Request(
        url,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"xi-api-key": key, "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=300) as response:
            return response.read()
    except urllib.error.HTTPError as error:
        raise SystemExit(f"ElevenLabs answered {error.code}: {error.read()[:300].decode(errors='replace')}")


def remaining_characters(key: str) -> int:
    info = json.loads(_request(key, f"{ELEVEN_API}/user/subscription"))
    return info["character_limit"] - info["character_count"]


def synthesize(key: str, text: str) -> bytes:
    return _request(
        key,
        f"{ELEVEN_API}/text-to-speech/{ELEVEN_VOICE}?output_format=mp3_44100_128",
        {"text": text, "model_id": ELEVEN_MODEL, "voice_settings": ELEVEN_SETTINGS},
    )


def cmd_final(yes: bool, dry_run: bool) -> int:
    if os.environ.get("NARRATION") != "final":
        print("final spends ElevenLabs credit. Set NARRATION=final to run it.", file=sys.stderr)
        return 2

    scenes = load_scenes()
    beats = beats_of(scenes)
    out_dir = CACHE / "final"
    store_dir = out_dir / "by-hash"
    texts = {b.id: eleven_paragraph(b.paragraph) for b in beats}
    stores = {b.id: store_dir / f"{final_hash(texts[b.id])}.wav" for b in beats}
    reuse_committed(stores, COMMITTED_FINAL)
    todo = [b for b in beats if not stores[b.id].exists()]
    characters = sum(len(texts[b.id]) for b in todo)

    for beat in beats:
        state = "would voice" if beat in todo else "cached"
        print(f"  {beat.id:6} {len(texts[beat.id]):5} characters  {state}")
    print(f"{len(todo)} of {len(beats)} beats to voice: {characters} characters")

    if todo:
        key = read_api_key()
        left = remaining_characters(key)
        print(f"account has {left} characters left")
        if dry_run:
            return 0
        if characters > left:
            print("not enough characters left; nothing sent", file=sys.stderr)
            return 1
        if not yes:
            print("add --yes to send them", file=sys.stderr)
            return 2
    elif dry_run:
        return 0

    store_dir.mkdir(parents=True, exist_ok=True)
    for beat in todo:
        mp3 = synthesize(key, texts[beat.id])
        partial = stores[beat.id].with_suffix(".partial.wav")
        run_ffmpeg("-i", "pipe:0", "-ar", OUTPUT_RATE, "-ac", 1, partial, stdin=mp3)
        partial.replace(stores[beat.id])
        print(f"  {beat.id}: voiced", flush=True)

    manifest = write_manifest("final", scenes, out_dir, stores)
    print(f"wrote {manifest}")
    return 0


# ----------------------------------------------------------------- subtitles


def wrap_cue(text: str) -> str | None:
    """Return the text on one or two lines of at most 42 characters, or None."""
    if len(text) <= CUE_LINE_WIDTH:
        return text
    best = None
    for match in re.finditer(" ", text):
        first, second = text[:match.start()], text[match.end():]
        if max(len(first), len(second)) <= CUE_LINE_WIDTH:
            if best is None or max(len(first), len(second)) < best[0]:
                best = (max(len(first), len(second)), f"{first}\n{second}")
    return best[1] if best else None


def split_cue(sentence: str) -> list[str]:
    """Split a sentence into pieces that each fit on two lines."""
    if wrap_cue(sentence) is not None:
        return [sentence]
    middle = len(sentence) / 2
    # Prefer a comma, unless it would leave a very short piece.
    commas = [m.end() for m in re.finditer(",", sentence) if 20 <= m.end() <= len(sentence) - 20]
    spaces = [m.end() for m in re.finditer(" ", sentence)]
    cut = min(commas or spaces, key=lambda position: abs(position - middle))
    return split_cue(sentence[:cut].strip()) + split_cue(sentence[cut:].strip())


def beat_cues(text: str) -> list[str]:
    cues = []
    for sentence in split_sentences(text):
        cues.extend(split_cue(sentence))
    return cues


def srt_time(milliseconds: int) -> str:
    seconds, ms = divmod(milliseconds, 1000)
    minutes, seconds = divmod(seconds, 60)
    hours, minutes = divmod(minutes, 60)
    return f"{hours:02}:{minutes:02}:{seconds:02},{ms:03}"


def build_srt(timeline: list[dict], clips: dict[str, dict]) -> str:
    """Cues for each beat, from the beat's start, timed by character count inside its clip."""
    blocks = []
    for entry in timeline:
        beats = {b["n"]: b for b in clips[entry["id"]]["beats"]}
        for placed in entry["beats"]:
            beat = beats[placed["n"]]
            cues = beat_cues(beat["text"])
            weights = [len(c) for c in cues]
            total = sum(weights)
            done = 0
            previous = round(placed["start"] * 1000)
            for cue, weight in zip(cues, weights):
                done += weight
                end = round((placed["start"] + beat["seconds"] * done / total) * 1000)
                blocks.append(f"{len(blocks) + 1}\n{srt_time(previous)} --> {srt_time(end)}\n{wrap_cue(cue)}\n")
                previous = end
    return "\n".join(blocks)


def build_chapters(timeline: list[dict], clips: dict[str, dict]) -> list[tuple[int, str]]:
    """Return (start second, title) pairs that YouTube accepts as chapters.

    The title card is short, so it opens scene 1's chapter under scene 1's
    title (STORYBOARD.md, "Chapters").
    """
    end_of_video = timeline[-1]["end"]
    scenes = [e for e in timeline if e["id"] != "title"]
    chapters: list[tuple[float, str]] = []
    for index, entry in enumerate(scenes):
        following = scenes[index + 1]["start"] if index + 1 < len(scenes) else end_of_video
        title = SPECIAL_CHAPTER_TITLES.get(entry["id"], clips[entry["id"]]["title"])
        # A short scene joins the chapter before it; a short first scene joins the next one.
        if following - entry["start"] < MIN_CHAPTER_SECONDS and chapters:
            continue
        chapters.append((0 if not chapters else entry["start"], title))
    if len(chapters) > 1 and chapters[1][0] - chapters[0][0] < MIN_CHAPTER_SECONDS:
        del chapters[1]
    if len(chapters) < MIN_CHAPTERS:
        raise SystemExit(f"only {len(chapters)} chapters of at least {MIN_CHAPTER_SECONDS} s; YouTube needs {MIN_CHAPTERS}")
    return [(0 if i == 0 else int(start), title) for i, (start, title) in enumerate(chapters)]


def chapter_line(start: int, title: str) -> str:
    return f"{start // 60}:{start % 60:02} {title}"


def cmd_subtitles(timeline_path: Path, manifest_path: Path, out_srt: Path, out_chapters: Path) -> int:
    timeline = json.loads(timeline_path.read_text())["scenes"]
    clips = {s["id"]: s for s in json.loads(manifest_path.read_text())["scenes"]}
    missing = [e["id"] for e in timeline if e["id"] not in clips]
    if missing:
        raise SystemExit(f"timeline scenes missing from the manifest: {missing}")
    out_srt.write_text(build_srt(timeline, clips))
    chapters = build_chapters(timeline, clips)
    out_chapters.write_text("\n".join(chapter_line(s, t) for s, t in chapters) + "\n")
    print(f"wrote {out_srt} and {out_chapters}")
    return 0


# ---------------------------------------------------------------------- main


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("draft", help="voice every beat with Kokoro (free, local)")
    final = commands.add_parser("final", help="voice every beat with ElevenLabs (spends credit)")
    final.add_argument("--yes", action="store_true", help="send the text after seeing the cost")
    final.add_argument("--dry-run", action="store_true", help="list what would be voiced and stop")
    subtitles = commands.add_parser("subtitles", help="write the .srt file and chapter list")
    subtitles.add_argument("--timeline", type=Path, required=True)
    subtitles.add_argument("--manifest", type=Path, required=True)
    subtitles.add_argument("--out-srt", type=Path, required=True)
    subtitles.add_argument("--out-chapters", type=Path, required=True)
    args = parser.parse_args(argv)

    if args.command == "draft":
        return cmd_draft()
    if args.command == "final":
        return cmd_final(args.yes, args.dry_run)
    return cmd_subtitles(args.timeline, args.manifest, args.out_srt, args.out_chapters)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
