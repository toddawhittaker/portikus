#!/usr/bin/env bash
# Makes the soft laptop-key taps the walk-through video plays under typing
# (build.sh): filtered noise bursts with a fast attack and a short decay,
# over a faint low thump, each peaking at -6 dBFS. key-1 to key-7 vary in
# pitch and decay; key-heavy, for Enter and the space bar, is longer and
# lower. Procedural, so nothing is downloaded. Writes the WAVs beside itself.
set -euo pipefail
cd "$(dirname "$0")"
command -v ffmpeg >/dev/null || { echo "make-keys.sh needs ffmpeg"; exit 1; }

tap() { # NAME SEED BAND_HZ DECAY_S THUMP_HZ THUMP_GAIN
  ffmpeg -loglevel error -y \
    -f lavfi -i "anoisesrc=d=0.12:c=white:r=48000:a=0.8:s=$2" \
    -f lavfi -i "sine=f=$5:d=0.12:r=48000" \
    -filter_complex "[0]bandpass=f=$3:w=2200,afade=t=in:d=0.0015,afade=t=out:st=0.0015:d=$4:curve=exp[n];[1]volume=$6,afade=t=in:d=0.002,afade=t=out:st=0.002:d=0.03:curve=exp[t];[n][t]amix=inputs=2:normalize=0,atrim=0:0.1,lowpass=f=7000" \
    -ac 1 -ar 48000 -c:a pcm_s16le "$1.tmp.wav"
  peak=$(ffmpeg -nostats -i "$1.tmp.wav" -af volumedetect -f null - 2>&1 | awk '/max_volume/ { print $5 }')
  ffmpeg -loglevel error -y -i "$1.tmp.wav" -af "volume=$(awk -v p="$peak" 'BEGIN { print -6 - p }')dB" \
    -c:a pcm_s16le "$1.wav"
  rm "$1.tmp.wav"
}

tap key-1 1 2600 0.030 190 0.25
tap key-2 2 2900 0.034 200 0.22
tap key-3 3 3200 0.038 180 0.28
tap key-4 4 2400 0.042 210 0.24
tap key-5 5 3500 0.032 170 0.26
tap key-6 6 2800 0.046 195 0.23
tap key-7 7 3000 0.036 185 0.27
tap key-heavy 8 1900 0.060 140 0.45
ls -l ./*.wav
