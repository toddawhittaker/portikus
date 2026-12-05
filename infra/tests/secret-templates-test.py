"""Every template task in the portikus role that writes a secret keeps it out
of Ansible's output (docs/SPEC.md section 24.8, STACK.md section 15):
no_log: true hides the task's result, and diff: false stops --diff from
printing the old and new file.  A template counts as secret-bearing when it
names a variable that holds a secret.  `make infra-check` runs this.

Usage: python3 -B infra/tests/secret-templates-test.py
"""

import pathlib
import re
import sys
import unittest

import yaml

ROLE = pathlib.Path(__file__).resolve().parents[1] / "ansible" / "roles" / "portikus"
TASKS = ROLE / "tasks" / "main.yml"

# A variable whose name says it holds a secret.  A database URL carries the
# account's password.
SECRET_VAR = re.compile(r"\{\{[^}]*\b\w*(secret|token|password|_key|database_url)\b[^}]*\}\}")

# The files known to hold secrets today, so a detector that stops seeing
# them fails here rather than passing quietly.
KNOWN_SECRET_FILES = {"api.env.j2", "worker.env.j2", "controller.env.j2"}


def template_tasks(tasks):
    for task in tasks:
        for nested in ("block", "rescue", "always"):
            yield from template_tasks(task.get(nested) or [])
        args = task.get("ansible.builtin.template") or task.get("template")
        if args:
            yield task, args


def secret_bearing(src):
    return bool(SECRET_VAR.search((ROLE / "templates" / src).read_text()))


def problems(tasks):
    found = []
    for task, args in template_tasks(tasks):
        if not secret_bearing(args["src"]):
            continue
        if task.get("no_log") is not True:
            found.append(f"{task['name']}: writes {args['dest']} without no_log: true")
        if task.get("diff") is not False:
            found.append(f"{task['name']}: writes {args['dest']} without diff: false")
    return found


class SecretTemplateTasks(unittest.TestCase):
    def setUp(self):
        self.tasks = yaml.safe_load(TASKS.read_text())

    def test_the_known_secret_files_are_detected(self):
        srcs = {args["src"] for _, args in template_tasks(self.tasks)}
        self.assertTrue(KNOWN_SECRET_FILES <= srcs, f"missing from main.yml: {KNOWN_SECRET_FILES - srcs}")
        for src in KNOWN_SECRET_FILES:
            self.assertTrue(secret_bearing(src), f"{src} is not seen as secret-bearing")

    def test_files_without_secrets_are_not_flagged(self):
        self.assertFalse(secret_bearing("operator-proxy-hosts.json.j2"))

    def test_every_secret_template_hides_its_output_and_diff(self):
        self.assertEqual(problems(self.tasks), [])

    def test_a_task_without_the_guards_is_caught(self):
        bare = [{"name": "bare", "ansible.builtin.template": {"src": "api.env.j2", "dest": "/x"}}]
        self.assertEqual(len(problems(bare)), 2)
        logged = [{"name": "half", "no_log": True, "ansible.builtin.template": {"src": "api.env.j2", "dest": "/x"}}]
        self.assertEqual(problems(logged), ["half: writes /x without diff: false"])
        nested = [{"name": "outer", "block": bare}]
        self.assertEqual(len(problems(nested)), 2)


if __name__ == "__main__":
    sys.exit(0 if unittest.main(exit=False).result.wasSuccessful() else 1)
