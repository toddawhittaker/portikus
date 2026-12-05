# A stand-in for the incus command, for infra/tests/incus-reapply-test.yml.
# It keeps the projects, profiles, networks and network ACLs the Ansible
# roles touch in the JSON file FAKE_INCUS_STATE, and appends every command
# line it is given to FAKE_INCUS_LOG.  Any command the roles are not
# expected to run fails, so a change to the roles shows up here.  The test
# writes it out with the shebang of the Python that runs Ansible, which has
# PyYAML.
import json
import os
import sys

import yaml

STATE = os.environ["FAKE_INCUS_STATE"]
LOG = os.environ["FAKE_INCUS_LOG"]


def load():
    try:
        with open(STATE) as f:
            return json.load(f)
    except FileNotFoundError:
        return {}


def save(state):
    with open(STATE, "w") as f:
        json.dump(state, f, indent=2, sort_keys=True)


def fail(message, code=1):
    sys.stderr.write(f"Error: {message}\n")
    sys.exit(code)


def pairs(words):
    out = {}
    for w in words:
        key, sep, value = w.partition("=")
        if not sep:
            fail(f"fake incus: not a key=value pair: {w}", 2)
        out[key] = value
    return out


def show(obj):
    sys.stdout.write(yaml.safe_dump(obj, default_flow_style=False))


def edit_input():
    data = yaml.safe_load(sys.stdin.read()) or {}
    # Incus keeps every config value as a string.
    for section in ("config",):
        if section in data:
            data[section] = {k: str(v) for k, v in (data[section] or {}).items()}
    if "devices" in data:
        data["devices"] = {
            name: {k: str(v) for k, v in (dev or {}).items()}
            for name, dev in (data["devices"] or {}).items()
        }
    return data


def main(argv):
    with open(LOG, "a") as f:
        f.write(" ".join(argv) + "\n")
    # Each project's objects are kept apart, as Incus does.
    project = "default"
    if "--project" in argv:
        i = argv.index("--project")
        project = argv[i + 1]
        argv = argv[:i] + argv[i + 2:]
    state = load()
    projects = state.setdefault("projects", {})
    profiles = state.setdefault("profiles", {}).setdefault(project, {})
    networks = state.setdefault("networks", {})
    acls = state.setdefault("acls", {})

    match argv:
        case ["project", "show", name]:
            if name not in projects:
                fail("Project not found")
            show({"name": name, "config": projects[name]})
        case ["project", "create", name, *rest]:
            projects[name] = pairs(w for w in rest if w != "-c")
        case ["profile", "show", name]:
            if name not in profiles:
                fail("Profile not found")
            show({"name": name, **profiles[name]})
        case ["profile", "create", name]:
            profiles[name] = {"description": "", "config": {}, "devices": {}}
        case ["profile", "edit", name]:
            if name not in profiles:
                fail("Profile not found")
            data = edit_input()
            profiles[name] = {
                "description": data.get("description", ""),
                "config": data.get("config", {}),
                "devices": data.get("devices", {}),
            }
        case ["network", "show", name]:
            if name not in networks:
                fail("Network not found")
            show({"name": name, "type": "bridge", "config": networks[name]})
        case ["network", "create", name, *rest]:
            networks[name] = pairs(rest)
        case ["network", "get", name, key]:
            if name not in networks:
                fail("Network not found")
            print(networks[name].get(key, ""))
        case ["network", "set", name, *rest]:
            if name not in networks:
                fail("Network not found")
            networks[name].update(pairs(rest))
        case ["network", "acl", "show", name]:
            if name not in acls:
                fail("Network ACL not found")
            show({"name": name, **acls[name]})
        case ["network", "acl", "create", name]:
            acls[name] = {"description": "", "egress": [], "ingress": []}
        case ["network", "acl", "edit", name]:
            data = yaml.safe_load(sys.stdin.read()) or {}
            acls[name] = {
                "description": data.get("description", ""),
                "egress": data.get("egress", []),
                "ingress": data.get("ingress", []),
            }
        case _:
            fail("fake incus: unexpected command: " + " ".join(argv), 2)
    save(state)


main(sys.argv[1:])
