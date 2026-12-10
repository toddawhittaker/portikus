# Narration tooling

Voices the scripts in `../STORYBOARD.md` (every `> ` line under a `### ` scene
heading) and makes the subtitle and chapter files. Needs Python 3.12, ffmpeg
and ffprobe. The draft voice also needs `espeak-ng` (`sudo apt install espeak-ng`).

## Commands

    narrate.py draft

Free. Voices all 22 scenes with the local Kokoro voice (`am_fenrir`) and
stretches each clip to the length Quentin would take. On first use it runs
`setup.sh`, which builds a virtual environment at `.cache/demo/kokoro-venv`
(a few gigabytes, mostly PyTorch), then re-runs itself inside it. Only changed
scenes are voiced again.

    NARRATION=final narrate.py final --dry-run
    NARRATION=final narrate.py final --yes

Spends ElevenLabs credit (voice Quentin, model `eleven_v4`). It refuses to run
unless `NARRATION=final` is set, even with `--dry-run`. It prints the
characters it would send and the characters left on the account, and sends
nothing until `--yes` is given. The key is read from
`~/.config/foreman/elevenlabs.env`. A clip is saved under a hash of its text,
voice, model and settings, and a clip that already exists is never requested
again. Change the script text and only the changed scenes cost credit.

    narrate.py subtitles --timeline timeline-final.json --manifest manifest.json \
        --out-srt video.srt --out-chapters chapters.txt

Writes the `.srt` file (one sentence per cue, at most two lines of 42
characters, timed by character count inside each clip) and the YouTube
chapter list (`M:SS Title`; a scene under 10 seconds joins its neighbour).
`timeline-final.json` is `{"scenes": [{"id", "start", "end"}]}` in seconds of
the finished video.

## Where files go

Everything is under `<repo>/.cache/demo/`:

- `narration/draft/` and `narration/final/`: `<id>.wav` per scene
  (48 kHz mono), `manifest.json`, and `by-hash/` holding the cached clips.
  The `<id>.wav` files are hard links into `by-hash/`.
- `kokoro-venv/`: the draft voice's environment.

Scene ids are `title`, `s01` to `s20`, and `end`. `manifest.json` lists them
in storyboard order with `id`, `title`, `text` (plain words), `seconds` and
`file`.

## Tests

    python3 e2e/demo/narration/test_narrate.py

They never call ElevenLabs and never run Kokoro.
