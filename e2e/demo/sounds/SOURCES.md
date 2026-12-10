# Typing recordings

The walk-through video's typing sound (`keytrack.py`) comes from this
recording, cut to steady typing with no long pause, run through a 90 Hz
high-pass to take out rumble and mains hum, converted to 48 kHz mono
16-bit, and raised so its loudest sample is at -1 dBFS.

| File | Source | Author | Licence | Cut |
|---|---|---|---|---|
| `typing-dustin.wav` | [399603 dustin-davis typing.wav](https://commons.wikimedia.org/wiki/File:399603_dustin-davis_typing.wav): a desktop keyboard recorded on a Rode NT1 | Dustin Davis | CC0 1.0 | 700.5 s to 715.6 s |

The recording types about 9 keys a second; the video types about 30.
`typing-dustin15.wav` is a 20-second version at 15 keys a second, made
from it by `densify.py`:

    python3 densify.py typing-dustin.wav 15 20 typing-dustin15.wav
