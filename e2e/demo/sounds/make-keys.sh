#!/usr/bin/env bash
# Makes the keyboard clicks the walk-through video plays under typing
# (build.sh). Each key is a press click and, 40 to 80 ms later, a quieter
# release click: a few milliseconds of noise with a sharp attack, its energy
# mostly between 2 and 8 kHz, so it sounds like a key and not a thump. key-1
# to key-7 vary in pitch, length and release; key-heavy, for Enter and the
# space bar, is a slightly lower, longer clack. Each peaks at -6 dBFS.
# Procedural, so nothing is downloaded. Writes the WAVs beside itself.
set -euo pipefail
cd "$(dirname "$0")"
command -v ffmpeg >/dev/null || { echo "make-keys.sh needs ffmpeg"; exit 1; }

# One click: noise band-limited to LOW..HIGH Hz, a 0.3 ms attack and an
# exponential decay of DECAY seconds.
click() { # SEED LOW HIGH DECAY
  echo "anoisesrc=d=0.03:c=white:r=48000:a=0.9:s=$1,highpass=f=$2:poles=2,highpass=f=$2:poles=2,lowpass=f=$3,afade=t=in:d=0.0003,afade=t=out:st=0.0003:d=$4:curve=exp"
}

key() { # NAME SEED LOW HIGH DECAY RELEASE_MS RELEASE_GAIN
  ffmpeg -loglevel error -y \
    -f lavfi -i "$(click "$2" "$3" "$4" "$5")" \
    -f lavfi -i "$(click "$(($2 + 50))" "$(($3 + 400))" "$4" "$(awk -v d="$5" 'BEGIN { print d * 0.6 }')")" \
    -filter_complex "[1]volume=$7,adelay=$6:all=1[r];[0][r]amix=inputs=2:normalize=0:duration=longest,atrim=0:0.12" \
    -ac 1 -ar 48000 -c:a pcm_s16le "$1.tmp.wav"
  peak=$(ffmpeg -nostats -i "$1.tmp.wav" -af volumedetect -f null - 2>&1 | awk '/max_volume/ { print $5 }')
  ffmpeg -loglevel error -y -i "$1.tmp.wav" -af "volume=$(awk -v p="$peak" 'BEGIN { print -6 - p }')dB" \
    -c:a pcm_s16le "$1.wav"
  rm "$1.tmp.wav"
}

key key-1 1 2200 8000 0.004 48 0.35
key key-2 2 2500 8500 0.005 62 0.30
key key-3 3 2000 7500 0.0045 55 0.40
key key-4 4 2800 9000 0.0035 70 0.28
key key-5 5 2300 8000 0.006 44 0.33
key key-6 6 2600 7800 0.005 78 0.38
key key-7 7 2100 8200 0.0042 58 0.32
key key-heavy 8 1200 6000 0.011 80 0.45
ls -l ./*.wav
