# Narration tooling

Voices the scripts in `../STORYBOARD.md` (every `> ` line under a `### ` scene
heading) and makes the subtitle and chapter files. Needs Python 3.12, ffmpeg
and ffprobe. The draft voice also needs `espeak-ng` (`sudo apt install espeak-ng`).

## Commands

    narrate.py draft

Free. Voices every beat (one paragraph of a scene's narration; 52 in all)
with the local Kokoro voice (`am_fenrir`) and stretches each clip to the
length Quentin would take. On first use it runs
`setup.sh`, which builds a virtual environment at `.cache/demo/kokoro-venv`
(a few gigabytes, mostly PyTorch), then re-runs itself inside it. Only changed
beats are voiced again.

    NARRATION=final narrate.py final --dry-run
    NARRATION=final narrate.py final --yes

Spends ElevenLabs credit (voice Quentin, model `eleven_v4`). It refuses to run
unless `NARRATION=final` is set, even with `--dry-run`. It prints the
characters it would send and the characters left on the account, and sends
nothing until `--yes` is given. The key is read from
`~/.config/foreman/elevenlabs.env`. A clip is saved under a hash of its text,
voice, model and settings, and a clip that already exists is never requested
again. Change the script text and only the changed beats cost credit.

    narrate.py subtitles --timeline timeline-final.json --manifest manifest.json \
        --out-srt video.srt --out-chapters chapters.txt

Writes the `.srt` file (one sentence per cue, at most two lines of 42
characters, timed by character count inside each beat's clip, from the
beat's start) and the YouTube chapter list (`M:SS Title`; the title card
opens scene 1's chapter under scene 1's title, and a scene under 10 seconds
joins its neighbour). `timeline-final.json` is `{"scenes": [{"id", "start",
"end", "beats": [{"n", "start"}]}], "keys", "heavyKeys"}` in seconds of the
finished video.

## Where files go

Everything is under `<repo>/.cache/demo/`:

- `narration/draft/` and `narration/final/`: `<id>.<n>.wav` per beat
  (48 kHz mono), such as `s09.2.wav`, `manifest.json`, and `by-hash/`
  holding the cached clips. The beat files are hard links into `by-hash/`.
- `kokoro-venv/`: the draft voice's environment.

Scene ids are `title`, `s01` to `s20`, and `end`. `manifest.json` is
`{"mode", "scenes": [{"id", "title", "beats": [{"n", "text", "seconds",
"file"}]}]}`, in storyboard order; `text` is plain words.

## Tests

    python3 e2e/demo/narration/test_narrate.py

They never call ElevenLabs and never run Kokoro.
