#!/usr/bin/env python3
"""Writes each shell script embedded in the workspace image definition into
a directory, so shellcheck can read them.

A script is a file or build action whose text starts with a shebang, or a
profile.d file (a sourced sh fragment, named *.sh). Each is written under
OUT_DIR at the path the image installs it at, or at actions/N-TRIGGER for
the Nth build action.

Usage: image-scripts.py OUT_DIR
"""

import os
import sys

import yaml

DEFINITION = os.path.join(os.path.dirname(__file__), "..", "workspace-image", "portikus.yaml")


def main(out_dir):
    with open(DEFINITION, encoding="utf-8") as f:
        image = yaml.safe_load(f)
    scripts = {}
    for entry in image["files"]:
        content = entry.get("content", "")
        if content.startswith("#!") or entry["path"].endswith(".sh"):
            scripts[entry["path"].lstrip("/")] = content
    for index, action in enumerate(image["actions"]):
        if action["action"].startswith("#!"):
            scripts[f"actions/{index}-{action['trigger']}"] = action["action"]
    for name, content in scripts.items():
        path = os.path.join(out_dir, name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(content + "\n")
    if not scripts:
        sys.exit("image-scripts: found no shell scripts in portikus.yaml")


if __name__ == "__main__":
    main(sys.argv[1])
