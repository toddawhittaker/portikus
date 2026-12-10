#!/usr/bin/env bash
# Builds the student walk-through video from what the recorder wrote in
# .cache/demo (STORYBOARD.md, "How it gets made"):
#   - the title card, the walk-through (concat.txt, with the fast-forward
#     spans already shortened) and the end card, each card lasting its
#     narration and at least four seconds;
#   - timeline-final.json: every scene, beat, key and held frame in the
#     finished video;
#   - the narration, each beat's clip laid at the beat's own start, with a
#     recording of real typing under each run of keys typed at normal speed
#     (DEMO_KEYS=0 leaves it out), evened out to -14 LUFS with peaks under
#     -1 dBFS;
#   - portikus-walkthrough.mp4 (1920 x 1080, 60 fps, H.264 and AAC), a
#     contact sheet, and the subtitles and chapters from narrate.py.
# Usage: build.sh <narration manifest>
set -euo pipefail

manifest=$(realpath "${1:?usage: build.sh <narration manifest.json>}")
repo=$(cd "$(dirname "$0")/../.." && pwd)
out="$repo/.cache/demo"
name=portikus-walkthrough
command -v ffmpeg >/dev/null || { echo "build.sh needs ffmpeg, for example: sudo apt install ffmpeg"; exit 1; }
command -v jq >/dev/null || { echo "build.sh needs jq"; exit 1; }
cd "$out"
for f in concat.txt timeline.json card-title/0000.jpg card-end/0000.jpg; do
  [ -e "$f" ] || { echo "build.sh: $out/$f is missing; record a take first (make demo)"; exit 1; }
done

clip_seconds() { jq -r --arg id "$1" '[.scenes[] | select(.id == $id) | .beats[].seconds] | add // 0' "$manifest"; }
card_seconds() { awk -v s="$(clip_seconds "$1")" 'BEGIN { print (s > 4 ? s : 4) }'; }
duration() { ffprobe -v error -show_entries format=duration -of csv=p=0 "$1"; }

# A card: its animation, then its last frame held, fading out at the end.
card() { # ID SECONDS
  local frames
  frames=$(find "card-$1" -name '*.jpg' | wc -l)
  ffmpeg -loglevel error -y -framerate 60 -i "card-$1/%04d.jpg" \
    -vf "tpad=stop_mode=clone:stop_duration=$(awk -v s="$2" -v f="$frames" 'BEGIN { print s - f / 60 }'),fade=t=out:st=$(awk -v s="$2" 'BEGIN { print s - 0.4 }'):d=0.4,format=yuv420p" \
    -c:v libx264 -preset slow -crf 16 -r 60 "card-$1.mp4"
}

# The title card also leaves the recorder's breath (timeline.json) after its
# words before the walk-through's first beat.
title_speech=$(jq -r '[.scenes[] | select(.id == "title") | .beats[] | .speechEnd // .seconds] | add // 0' "$manifest")
title=$(awk -v c="$(card_seconds title)" -v s="$title_speech" -v b="$(jq -r '.breath // 0' timeline.json)" \
  'BEGIN { t = s + b; print (t > c ? t : c) }')
end_card=$(card_seconds end)
card title "$title"
card end "$end_card"
# The page's clock squares in the status bar (director.ts, clockMark), painted
# out from the pixels around them; the frames are 1440 wide, the video 1920.
mark=$(jq -r '.clockMark | "x=\((.x * 4 / 3 - 3) | floor):y=\((.y * 4 / 3 - 3) | floor):w=\(((2 * .size + .gap) * 4 / 3 + 6) | ceil):h=\((.size * 4 / 3 + 6) | ceil)"' timeline.json)
ffmpeg -loglevel error -y -f concat -safe 0 -i concat.txt \
  -vf "fps=60,scale=1920:1080:flags=lanczos,delogo=${mark},fade=t=in:d=0.4,format=yuv420p" \
  -c:v libx264 -preset slow -crf 16 -tune animation walk.mp4
walk=$(duration walk.mp4)
printf "file '%s'\n" card-title.mp4 walk.mp4 card-end.mp4 >parts.txt
ffmpeg -loglevel error -y -f concat -safe 0 -i parts.txt -c copy video.mp4
total=$(duration video.mp4)

# Every scene, beat, key and hold in finished-video seconds: the cards around the walk-through.
jq --argjson title "$title" --argjson walk "$walk" --argjson end "$end_card" '
  {scenes: ([{id: "title", start: 0, end: $title, beats: [{n: 1, start: 0}]}]
    + [.scenes[] | {id, start: (.start + $title), end: (.end + $title),
        beats: [.beats[] | {n, start: (.start + $title)}]}]
    + [{id: "end", start: ($title + $walk), end: ($title + $walk + $end),
        beats: [{n: 1, start: ($title + $walk)}]}]),
   keys: [.keys[] | . + $title],
   heavyKeys: [.heavyKeys[] | . + $title],
   bursts: [(.bursts // [])[] | {start: (.start + $title), box}],
   holds: [(.holds // [])[] | {start: (.start + $title), seconds}]}' \
  timeline.json >timeline-final.json

# The narration: one input per beat, delayed to the beat's start and mixed.
inputs=()
filters=""
labels=""
n=0
while IFS=$'\t' read -r id beat file; do
  [ -n "$file" ] || continue
  case "$file" in /*) ;; *) file="$(dirname "$manifest")/$file" ;; esac
  [ -f "$file" ] || { echo "build.sh: the clip for $id beat $beat, $file, is missing"; exit 1; }
  start=$(jq -r --arg id "$id" --argjson n "$beat" '.scenes[] | select(.id == $id) | .beats[] | select(.n == $n) | .start' timeline-final.json)
  [ -n "$start" ] || { echo "build.sh: beat $beat of $id was never said in the take"; exit 1; }
  ms=$(awk -v s="$start" 'BEGIN { printf "%d", s * 1000 }')
  inputs+=(-i "$file")
  filters+="[$n:a]aresample=48000,adelay=${ms}:all=1[a$n];"
  labels+="[a$n]"
  n=$((n + 1))
done < <(jq -r '.scenes[] | .id as $id | .beats[] | [$id, .n, (.file // "")] | @tsv' "$manifest")

# Mixed first, then measured and lifted to -14 LUFS in one gain, with a
# limiter keeping peaks under -1 dBFS: a one-pass loudnorm lands low on speech
# with long pauses.
if [ "$n" -gt 0 ]; then
  ffmpeg -loglevel error -y "${inputs[@]}" \
    -filter_complex "${filters}${labels}amix=inputs=$n:normalize=0:dropout_transition=0,apad,atrim=0:${total}[aout]" \
    -map "[aout]" -ar 48000 narration.wav
else
  echo "build.sh: warning: the manifest has no clips; the video is silent"
  ffmpeg -loglevel error -y -f lavfi -i anullsrc=r=48000:cl=stereo -t "$total" narration.wav
fi
loudness() { ffmpeg -nostats -i "$1" -af ebur128 -f null - 2>&1 | awk '/^ +I:/ { v = $2 } END { print v }'; }

# The loudest three seconds of a track (EBU short-term), so busy typing,
# not the gaps between keys, sets the typing level.
loudest() { ffmpeg -nostats -i "$1" -af ebur128 -f null - 2>&1 | awk '/ S: / { for (i = 1; i < NF; i++) if ($i == "S:" && $(i + 1) ~ /^-?[0-9.]+$/ && $(i + 1) + 0 > m) m = $(i + 1) + 0 } BEGIN { m = -200 } END { print m }'; }

# The typing, mixed in with its busiest stretch 18 dB under the narration.
if [ "${DEMO_KEYS:-1}" != 0 ] && [ "$(jq '.keys | length' timeline-final.json)" -gt 0 ]; then
  python3 "$repo/e2e/demo/sounds/keytrack.py" timeline-final.json "$manifest" "$total" keys.wav
  gain=$(awk -v v="$(loudness narration.wav)" -v k="$(loudest keys.wav)" 'BEGIN { print (v - 18) - k }')
  echo "build.sh: typing at its busiest is set 18 dB under the narration (${gain} dB applied)"
  ffmpeg -loglevel error -y -i narration.wav -i keys.wav \
    -filter_complex "[1]volume=${gain}dB[k];[0][k]amix=inputs=2:normalize=0:duration=first" \
    -ar 48000 narration-keys.wav
  mv narration-keys.wav narration.wav
  rm keys.wav
fi
# The limiter takes back some of each gain, so the gain is repeated until the
# level is within 0.3 LU of the target; silence is left alone.
for _ in 1 2 3; do
  gain=$(awk -v l="$(loudness narration.wav)" 'BEGIN { g = -14 - l; print (l > -70 && (g > 0.3 || g < -0.3)) ? g : "" }')
  [ -n "$gain" ] || break
  ffmpeg -loglevel error -y -i narration.wav -af "volume=${gain}dB,alimiter=limit=0.85:level=false" -ar 48000 narration-level.wav
  mv narration-level.wav narration.wav
done
ffmpeg -loglevel error -y -i video.mp4 -i narration.wav -map 0:v -map 1:a -c:v copy \
  -c:a aac -b:a 192k -ar 48000 -movflags +faststart "$name.mp4"
rm -f narration.wav walk.mp4 video.mp4 card-title.mp4 card-end.mp4 parts.txt

# The contact sheet: one frame every ten seconds, eight to a row.
rows=$(awk -v t="$total" 'BEGIN { print int((t / 10 + 7) / 8) }')
ffmpeg -loglevel error -y -i "$name.mp4" -vf "fps=1/10,scale=320:-1,tile=8x$rows" -frames:v 1 "$name-sheet.png"

if [ -f "$repo/e2e/demo/narration/narrate.py" ]; then
  python3 "$repo/e2e/demo/narration/narrate.py" subtitles --timeline "$out/timeline-final.json" \
    --manifest "$manifest" --out-srt "$out/$name.srt" --out-chapters "$out/chapters.txt"
else
  echo "build.sh: warning: e2e/demo/narration/narrate.py is not there yet, so no subtitles or chapters"
fi
printf '%s: %s seconds\n' "$out/$name.mp4" "$(duration "$name.mp4")"
# Every typing burst's first key against the first change on screen where it
# is typed; fails the build if sound and picture are more than 150 ms apart.
python3 "$repo/e2e/demo/sync-check.py" "$out/timeline-final.json" "$out/$name.mp4"
