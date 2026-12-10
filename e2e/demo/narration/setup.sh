#!/usr/bin/env bash
# Creates the Kokoro virtual environment used by `narrate.py draft`, if missing.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
venv=$(cd "$here/../../.." && pwd)/.cache/demo/kokoro-venv

if [ -x "$venv/bin/python" ]; then
  echo "Kokoro environment already exists: $venv"
  exit 0
fi

# A half-built environment would pass the check above on the next run.
trap 'rm -rf "$venv"' ERR

python3 -m venv "$venv"
"$venv/bin/pip" install --require-virtualenv -r "$here/requirements.txt"
echo "Kokoro environment ready: $venv"
