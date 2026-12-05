"""Every task under the roles that writes a secret keeps it out of Ansible's
output (docs/SPEC.md section 24.8, STACK.md section 15): no_log: true hides
the task's result, and diff: false stops --diff from printing the old and new
file.  Two rules, checked over every role's tasks, blocks and their
inherited keywords included:

  - a template that names a variable holding a secret needs both keywords;
  - any file-writing task (template, copy, lineinfile, blockinfile, ini_file,
    assemble, replace) that has no_log: true needs diff: false, because
    no_log says its content is secret and the diff would print it.

`make infra-check` runs this.

Usage: python3 -B infra/tests/secret-templates-test.py
"""

import pathlib
import re
import sys
import unittest

import yaml

ROLES = pathlib.Path(__file__).resolve().parents[1] / "ansible" / "roles"

# A variable whose name says it holds a secret.  A database URL carries the
# account's password.
SECRET_VAR = re.compile(r"\{\{[^}]*\b\w*(secret|token|password|_key|database_url)\b[^}]*\}\}")

FILE_MODULES = {"template", "copy", "lineinfile", "blockinfile", "ini_file", "assemble", "replace"}

# The files known to hold secrets today, so a detector that stops seeing
# them fails here rather than passing quietly.
KNOWN_SECRET_FILES = {
    ("portikus", "api.env.j2"),
    ("portikus", "worker.env.j2"),
    ("portikus", "controller.env.j2"),
    ("dex", "config.yaml.j2"),
}


def file_tasks(tasks, inherited=None):
    """Each file-writing task as (task, module, args, no_log, diff), the
    keywords as the task runs with them: a block's apply to what it holds."""
    inherited = inherited or {}
    for task in tasks:
        here = {key: task.get(key, inherited.get(key)) for key in ("no_log", "diff")}
        for nested in ("block", "rescue", "always"):
            yield from file_tasks(task.get(nested) or [], here)
        for key, args in task.items():
            if key.split(".")[-1] in FILE_MODULES and isinstance(args, dict):
                yield task, key.split(".")[-1], args, here["no_log"], here["diff"]


def secret_bearing(role, src):
    path = ROLES / role / "templates" / src
    return path.exists() and bool(SECRET_VAR.search(path.read_text()))


def problems(tasks, role):
    found = []
    for task, module, args, no_log, diff in file_tasks(tasks):
        dest = args.get("dest") or args.get("path")
        if module == "template" and secret_bearing(role, args["src"]) and no_log is not True:
            found.append(f"{task['name']}: writes {dest} without no_log: true")
        secret = no_log is True or (module == "template" and secret_bearing(role, args["src"]))
        if secret and diff is not False:
            found.append(f"{task['name']}: writes {dest} without diff: false")
    return found


def role_tasks():
    for path in sorted(ROLES.glob("*/tasks/*.yml")):
        data = yaml.safe_load(path.read_text())
        if isinstance(data, list):
            yield path, path.parents[1].name, data


class SecretTemplateTasks(unittest.TestCase):
    def test_the_known_secret_files_are_detected(self):
        seen = {
            (role, args["src"])
            for _, role, tasks in role_tasks()
            for _, module, args, _, _ in file_tasks(tasks)
            if module == "template"
        }
        self.assertTrue(KNOWN_SECRET_FILES <= seen, f"not written by any role task: {KNOWN_SECRET_FILES - seen}")
        for role, src in KNOWN_SECRET_FILES:
            self.assertTrue(secret_bearing(role, src), f"{role}/{src} is not seen as secret-bearing")

    def test_files_without_secrets_are_not_flagged(self):
        self.assertFalse(secret_bearing("portikus", "operator-proxy-hosts.json.j2"))

    def test_every_secret_task_in_every_role_hides_its_output_and_diff(self):
        found = []
        for path, role, tasks in role_tasks():
            found += [f"{path.relative_to(ROLES)}: {p}" for p in problems(tasks, role)]
        self.assertEqual(found, [])

    def test_a_task_without_the_guards_is_caught(self):
        bare = [{"name": "bare", "ansible.builtin.template": {"src": "api.env.j2", "dest": "/x"}}]
        self.assertEqual(len(problems(bare, "portikus")), 2)
        logged = [{"name": "half", "no_log": True, "ansible.builtin.template": {"src": "api.env.j2", "dest": "/x"}}]
        self.assertEqual(problems(logged, "portikus"), ["half: writes /x without diff: false"])
        nested = [{"name": "outer", "block": bare}]
        self.assertEqual(len(problems(nested, "portikus")), 2)

    def test_no_log_on_any_file_task_needs_diff_false(self):
        copy = {"name": "put", "ansible.builtin.copy": {"content": "x", "dest": "/y"}}
        self.assertEqual(problems([{**copy, "no_log": True}], "dex"), ["put: writes /y without diff: false"])
        self.assertEqual(problems([{**copy, "no_log": True, "diff": False}], "dex"), [])
        self.assertEqual(problems([copy], "dex"), [])

    def test_a_block_passes_its_keywords_to_its_tasks(self):
        copy = {"name": "put", "ansible.builtin.copy": {"content": "x", "dest": "/y"}}
        self.assertEqual(problems([{"name": "b", "no_log": True, "block": [copy]}], "dex"),
                         ["put: writes /y without diff: false"])
        self.assertEqual(problems([{"name": "b", "no_log": True, "diff": False, "block": [copy]}], "dex"), [])


if __name__ == "__main__":
    sys.exit(0 if unittest.main(exit=False).result.wasSuccessful() else 1)
