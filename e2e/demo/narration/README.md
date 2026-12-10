# Narration tooling

Voices the scripts in `../STORYBOARD.md` (every `> ` line under a `### ` scene
heading) and makes the subtitle and chapter files. Needs Python 3.12, ffmpeg
and ffprobe. The draft voice also needs `espeak-ng` (`sudo apt install espeak-ng`).

## Commands

    narrate.py draft

Free. Voices every beat (one paragraph of a scene's narration; 64 in all)
with the local Kokoro voice (`am_fenrir`) at one fixed speed, about
Quentin's pace on average. Clips are never stretched, so each beat's length
is simply how long the voice takes to say it. On first use it runs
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

The paid clips are committed in `final/` beside this file, with a
`manifest.json` that lists each clip's hash. Before it counts the cost,
`final` copies into the cache every committed clip whose hash matches a
beat, so a fresh clone voices nothing and needs no key. After a paid run,
copy the new clips and the manifest into `final/` (file paths relative to
the manifest, formatted with `pnpm exec biome format --write`) and commit
them, so they are never bought again.

    narrate.py subtitles --timeline timeline-final.json --manifest manifest.json \
        --out-srt video.srt --out-chapters chapters.txt

Writes the `.srt` file (one sentence per cue, at most two lines of 42
characters, timed by character count inside each beat's clip, from the
beat's start) and the YouTube chapter list (`M:SS Title`; the title card
opens scene 1's chapter under scene 1's title, and a scene under 10 seconds
joins its neighbour). `timeline-final.json` is `{"scenes": [{"id", "start",
"end", "beats": [{"n", "start"}]}], "keys", "heavyKeys", "holds": [{"start",
"seconds"}]}` in seconds of the finished video.

## Pronunciation

Both voices read a respelled copy of each beat: a `.ts` or `.md` file
name has its extension spelled out ("main dot T S"), and the words in
`PRONUNCIATIONS` (`README`, `resume`, `Initech` ("IN-uh-tek"), the slash commands, `F8`,
`sudo` ("SOO-doo"), `npm`, `btop`, `fastfetch`, `nginx`, `Dockerfile`, `8080`) are replaced by
how a person says them. Kokoro gets misaki's exact phonemes where an entry
has them (`[read me](/ɹˈid mˌi/)`); ElevenLabs gets only the plain
respelling, which it can read. The subtitles and the manifest's `text`
keep the written words. A changed entry changes the spoken text, so only
the beats it touches are voiced again.

## Where files go

The finished video, its subtitles and its chapters are committed in
`docs/video/`; copy them there from `.cache/demo/` after a final build. The
published copy is on YouTube at https://youtu.be/BrxBbqJsLeE. Everything else is under `<repo>/.cache/demo/`:

- `narration/draft/` and `narration/final/`: `<id>.<n>.wav` per beat
  (48 kHz mono), such as `s09.2.wav`, `manifest.json`, and `by-hash/`
  holding the cached clips. The beat files are hard links into `by-hash/`.
- `kokoro-venv/`: the draft voice's environment.

Scene ids are `title`, `s01` to `s20`, and `end`. `manifest.json` is
`{"mode", "scenes": [{"id", "title", "beats": [{"n", "text", "seconds",
"speechEnd", "hash", "file"}]}]}`, in storyboard order; `text` is plain
words, `speechEnd` is where the words stop inside the clip, and a relative
`file` is read from the manifest's folder.

## Tests

    python3 e2e/demo/narration/test_narrate.py
    node --test e2e/demo/clock.test.ts

They never call ElevenLabs and never run Kokoro. The second checks the
recorder's clock: how fast-forwards and held frames map the take onto the
finished video.
