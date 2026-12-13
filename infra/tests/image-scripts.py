#!/usr/bin/env python3
"""Writes each shell script embedded in the workspace image definition into
a directory, so shellcheck can read them.

A script is a file or build action whose text starts with a shebang, or a
profile.d file (a sourced sh fragment, named *.sh). Each is written under
a name that says where it came from: the installed file's name, or
action-N-TRIGGER for the Nth build action.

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
            scripts[os.path.basename(entry["path"])] = content
    for index, action in enumerate(image["actions"]):
        if action["action"].startswith("#!"):
            scripts[f"action-{index}-{action['trigger']}"] = action["action"]
    for name, content in scripts.items():
        with open(os.path.join(out_dir, name), "w", encoding="utf-8") as f:
            f.write(content + "\n")
    if not scripts:
        sys.exit("image-scripts: found no shell scripts in portikus.yaml")


if __name__ == "__main__":
    main(sys.argv[1])
