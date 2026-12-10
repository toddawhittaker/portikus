---
name: demo-video
description: Use when Todd asks to change, fix or rebuild the student walk-through video (docs/video/portikus-walkthrough.mp4), its narration, subtitles or chapters; covers where each part lives, the edit loop, remix-only fixes, and the checks before showing him.
---

# Changing the walk-through video

The method is in e2e/demo/STORYBOARD.md, "How it gets made", and the
narration tooling in e2e/demo/narration/README.md. Read both first. This
skill holds the procedure and the rules Todd has set; it does not repeat
those files.

## Where things live

- `e2e/demo/STORYBOARD.md`: the script. Under each `### ` scene heading,
  the `> ` lines are narration; each paragraph (split by a blank `>` line)
  is one beat, voiced as its own clip. Bold marks a name seen on screen.
- `e2e/demo/scenes-tour.ts` (scenes 1 to 7) and `scenes-claude.ts`
  (8 to 20): what each scene clicks and types. `d.say(n)` starts beat n,
  `d.hold()` freezes the picture until the beat ends, `d.fast(...)` speeds
  up a slow wait.
- `e2e/demo/director.ts` and `clock.ts`: beat timing, holds, the breath
  between beats, and the frame list. `walkthrough.take.ts` holds the
  `pauseAfter` table (silence after a scene that ends a topic) and `breath`.
- `e2e/demo/narration/narrate.py`: draft voice (Kokoro, free, local) and
  final voice (ElevenLabs, costs credit), plus subtitles and chapters.
  `PRONUNCIATIONS` is the pronunciation table.
- `e2e/demo/narration/final/`: the paid clips, committed, with a manifest
  holding each clip's hash. `narrate.py final` copies a committed clip into
  the cache when its hash matches, so only changed beats cost credit.
- `e2e/demo/build.sh`: assembles the video, sound and subtitles from
  `.cache/demo`. `e2e/demo/sync-check.py` (run by build.sh) fails the build
  if typing sound and picture drift over 150 ms.
- `e2e/demo/sounds/`: the typing recording, Dustin Davis's CC0 clip at 15
  keys a second (Todd's pick); sources in `SOURCES.md`.
- `docs/video/`: the committed video, `.srt` subtitles, `chapters.txt`,
  the README's poster frame `portikus-walkthrough-poster.jpg` (the top of
  README.md links them), and the YouTube thumbnail `portikus-thumbnail.png`.
- `e2e/demo/thumbnail/`: the thumbnail's source. `thumb.html` lays out two
  crops of the video, `plan.png` (Claude's plan card, scene 9) and
  `diff.png` (the diff, scene 10), beside the title; `shot.mjs` renders it.

## The edit loop

1. Change the storyboard or the scene code.
2. `make demo-narration`: voices changed beats with the free draft voice.
3. `make demo`: records a take on the rehearsal VM with the draft voice and
   builds `.cache/demo/portikus-walkthrough.mp4`. It holds the rehearsal
   VM; run `make rehearsal-release` when done with takes.
4. Run the checks below, then show Todd the draft (dark mode is his
   default for reviewing). Wait for his approval.
5. Only then: `make demo-narration-final` (a dry run that shows the cost).
   Tell Todd the character count. Run it with `NARRATE_ARGS=--yes` only on
   his go-ahead.
6. `make demo DEMO_NARRATION=final`: the final take, then the checks again.
7. Copy the video, `.srt` and `chapters.txt` from `.cache/demo/` to
   `docs/video/`, and remake the poster if the scene it shows changed. Copy
   new clips from `.cache/demo/narration/final/` into
   `e2e/demo/narration/final/` as real files (not hard links), with the
   manifest's `file` paths made relative and each entry's `hash` kept, then
   format it with `pnpm exec biome format --write` so lint passes.
   Make a new poster with `ffmpeg -ss <seconds> -i <video> -frames:v 1
   -vf scale=1280:-1 -q:v 2 docs/video/portikus-walkthrough-poster.jpg`
   (under 300 KB), choosing a frame that shows the workspace well.
8. If the plan card or the diff changed, remake the thumbnail: pull a full
   1920 x 1080 frame of each with ffmpeg (as above, without the scale),
   crop it to the part worth showing (`-vf crop=w:h:x:y`, about 1060 x 440
   for the plan and 1080 x 330 for the diff), save the crops over
   `e2e/demo/thumbnail/plan.png` and `diff.png`, then run
   `node e2e/demo/thumbnail/shot.mjs` from the repository root. Look at
   the result before committing it.
9. Commit, staging paths explicitly, and open a pull request.

## Remix-only fixes, without a new take

When only sound or pause timing changes (a freeze-frame hold, or cutting
still frames), edit the take instead of recording again. This needs the
take's frames in `.cache/demo/frames`, so it works only on the machine that
recorded the take.

1. Back up `.cache/demo/concat.txt` and `.cache/demo/timeline.json`.
2. In `concat.txt`, lengthen a frame's `duration` to hold it, or shorten or
   remove still frames to cut.
3. Shift every later time in `timeline.json` by the same amount: scene
   `start` and `end`, beat `start`, `keys`, `heavyKeys`, `bursts[].start`
   and `holds[].start`. Its times are in seconds of the walk-through
   before the title card.
4. Run `e2e/demo/build.sh .cache/demo/narration/<draft|final>/manifest.json`.

## Checks before showing Todd

- `sync-check.py` passes (build.sh fails otherwise).
- No beat starts before the previous beat's words end; measure from the
  manifest's `speechEnd`, not the clip length.
- At least 0.6 s between beats; at least 2 s at a change of topic, and
  2.5 s before scene 8.
- A frame at each beat's start shows what its sentence names.
- `.cache/demo/cards.json` lists only the permission cards the narration
  talks about.

## Todd's rules

- Never speed up or slow down the voice. Pause the video instead.
- The narration is never ahead of the picture. The script may change to fit
  the video.
- Say file names as a person would: README is "read me", `resume.ts` is
  "résumé dot T S", sudo is "soo-doo", GitHub is "GIT-hub", Initech is
  "IN-uh-tek". Add new ones to `PRONUNCIATIONS`.
- Show what is named: a renamed project is typed on camera, a Markdown
  preview is held while the narrator describes it, and a dropdown stays open
  until its sentence ends.
