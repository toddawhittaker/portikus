#!/usr/bin/env bash
# Prepares one take of the student walk-through video on the rehearsal VM
# (e2e/demo/STORYBOARD.md, "Starting state"): rolls the VM back to its
# "ready" snapshot, makes Riley Chen's account, signed-in session, workspace
# and older projects, signs Git and Claude Code in inside the workspace,
# resets the demo repository on GitHub to its starting tag, and leaves the
# workspace stopped so scene 1 opens on it starting.
#
# Writes, under .cache/demo (never committed):
#   storage-state.json  Riley's browser sign-in, for the recorder
#   take.json           the site, workspace, instance and project ids
#
# The two tokens travel only over SSH standard input or a Git credential
# helper that reads the file; neither is printed or put on a command line.
set -euo pipefail

repo=$(cd "$(dirname "$0")/../.." && pwd)
out="$repo/.cache/demo"
# shellcheck source-path=SCRIPTDIR/../.. source=infra/tests/lib.sh
. "$repo/infra/tests/lib.sh"

VM=${DEMO_VM:-deploy@10.101.0.190}
SITE=${DEMO_SITE:-rehearsal.portikus.thewhittakers.org}
GITHUB_TOKEN_FILE=${DEMO_GITHUB_TOKEN_FILE:-$HOME/.config/portikus-demo/github-token}
CLAUDE_TOKEN_FILE=${DEMO_CLAUDE_TOKEN_FILE:-$HOME/.config/foreman/demo-claude-token}
GITHUB_REPO=kitestringlabs/demo-portfolio
START_TAG=demo-start
# Riley's account lives under its own issuer, so nothing here can match a real person.
ISSUER=urn:portikus:demo
SUBJECT=riley
# The folder the clone in scene 3 makes, named after the project name typed
# there ("Riley Chen: portfolio"); Claude Code trusts it in advance.
PORTFOLIO_DIR=/home/student/projects/riley-chen-portfolio
# Where the hidden warm-up turn runs (walkthrough.take.ts): no project, so no agent row.
WARM_DIR=/home/student/.cache/demo-warm

say() { printf '\033[1;36mdemo-setup:\033[0m %s\n' "$*"; }
die() { printf 'demo-setup: %s\n' "$*" >&2; exit 1; }

for f in "$GITHUB_TOKEN_FILE" "$CLAUDE_TOKEN_FILE"; do
  [ -r "$f" ] || die "$f is missing or unreadable"
done
command -v jq >/dev/null || die "needs jq"
mkdir -p "$out"
chmod 700 "$out"

psql_vm() { vm_ssh_stdin "$VM" "sudo -u postgres psql -X -q -t -A -v ON_ERROR_STOP=1 -d portikus"; }

# api METHOD PATH [JSON]: an API call as Riley, made on the VM against its own
# Caddy, so the session cookie stays in a file there. Prints the body; fails on
# a status of 400 or more.
api() {
  local method="$1" path="$2" body="${3:-}" args
  args="-sS -X $method --cacert /etc/portikus/caddy-root.crt --resolve $SITE:443:127.0.0.1 -H @/tmp/demo-take/cookie -H 'Origin: https://$SITE' -w '\n%{http_code}'"
  [ -n "$body" ] && args="$args -H 'Content-Type: application/json' --data-binary @-"
  local reply status
  reply=$(printf '%s' "$body" | vm_ssh_stdin "$VM" "curl $args 'https://$SITE$path'")
  status=${reply##*$'\n'}
  reply=${reply%$'\n'*}
  [ "$status" -lt 400 ] || die "$method $path answered $status: $reply"
  printf '%s' "$reply"
}

# student_cmd COMMAND runs one command as the student, with this script's
# standard input, through a login shell, which keeps the docker and sudo
# groups; as_student runs a bash script from standard input the same way.
student_cmd() { vm_ssh_stdin "$VM" "sudo incus exec --project portikus $instance -- runuser -l student -c $(printf '%q' "$1")"; }
as_student() { student_cmd 'bash -s'; }

wait_state() { # WANT SECONDS
  local state=""
  for _ in $(seq 1 "$2"); do
    state=$(api GET "/workspaces/$ws" | jq -r .state)
    [ "$state" = "$1" ] && return 0
    sleep 2
  done
  die "the workspace is $state, not $1, after $(( $2 * 2 )) seconds"
}

say "rolling the rehearsal VM back to its ready snapshot"
make -C "$repo" --no-print-directory rehearsal-rollback >/dev/null
require_pinned_host_key "$VM"
for i in $(seq 1 90); do
  vm_ssh "$VM" "curl -fsS -o /dev/null --cacert /etc/portikus/caddy-root.crt --resolve $SITE:443:127.0.0.1 https://$SITE/" 2>/dev/null && break
  [ "$i" -lt 90 ] || die "the site did not answer within three minutes of the rollback"
  sleep 2
done

say "making Riley Chen, signed in, in the one open course"
mint_session_sql "$ISSUER" "$SUBJECT" "Riley Chen" student 24
user_id=$(printf '%s;\n' "$minted_sql" | psql_vm)
[ -n "$user_id" ] || die "no user was made"
psql_vm <<SQL
UPDATE users SET editor_settings = '{"appearance":"dark","agentNotifications":"off"}'::jsonb,
  shutdown_grace_seconds = 3600, last_login_at = now() WHERE id = '$user_id';
INSERT INTO lti_memberships (context_id, user_id, role, last_launch_at)
  SELECT id, '$user_id', 'student', now() FROM lti_contexts WHERE closed_at IS NULL;
SQL
[ "$(echo "SELECT count(*) FROM lti_memberships m JOIN lti_contexts c ON c.id = m.context_id WHERE c.closed_at IS NULL AND m.user_id = '$user_id'" | psql_vm)" = 1 ] \
  || die "Riley is not in exactly one open course, so Share would ask which"
printf 'Cookie: __Host-portikus_session=%s\n' "$minted_token" \
  | vm_ssh_stdin "$VM" "umask 077; mkdir -p /tmp/demo-take; cat >/tmp/demo-take/cookie"
umask 077
jq -n --arg site "$SITE" --arg token "$minted_token" \
  '{cookies: [{name: "__Host-portikus_session", value: $token, domain: $site, path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax"}], origins: []}' \
  >"$out/storage-state.json"
umask 022
unset minted_token minted_sql

say "making the workspace and starting it"
ws=$(api POST /workspaces '{}' | jq -r .id)
instance=$(echo "SELECT incus_instance_name FROM workspaces WHERE id = '$ws'" | psql_vm)
for _ in $(seq 1 150); do
  state=$(api GET "/workspaces/$ws" | jq -r .state)
  [ "$state" != provisioning ] && break
  sleep 2
done
[ "$state" = running ] || api POST "/workspaces/$ws/start" >/dev/null
wait_state running 150

say "making the older projects"
hello=$(api POST "/workspaces/$ws/projects" '{"name":"hello-python","source":"new","gitInit":true}' | jq -r .id)
lab=$(api POST "/workspaces/$ws/projects" '{"name":"lab-02-html","source":"new","gitInit":true}' | jq -r .id)

say "setting up Git and Claude Code as the student"
{ printf 'set -eu\nWARM_DIR=%q\n' "$WARM_DIR"; cat <<'SCRIPT'; } | as_student
git config --global user.name "Riley Chen"
git config --global user.email "riley.chen@example.com"
git config --global init.defaultBranch main
git config --global credential.helper store
# The "new major version of npm" notice is noise on camera.
npm config set update-notifier false
mkdir -p "$WARM_DIR"

cd ~/projects/hello-python
cat >hello.py <<'EOF'
"""Lab 1: greet the user and count to ten."""


def greet(name: str) -> str:
    return f"Hello, {name}!"


if __name__ == "__main__":
    print(greet(input("What is your name? ")))
    for i in range(1, 11):
        print(i)
EOF
cat >test_hello.py <<'EOF'
from hello import greet


def test_greet():
    assert greet("Ada") == "Hello, Ada!"
EOF
printf '# hello-python\n\nLab 1 for CS 101: a first Python program.\n\nRun it with `python3 hello.py`.\n' >README.md
git add -A && git commit -qm "Lab 1: hello and counting"

cd ~/projects/lab-02-html
cat >index.html <<'EOF'
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Lab 2: My favourite places</title>
  <link rel="stylesheet" href="style.css">
</head>
<body>
  <h1>My favourite places</h1>
  <ul>
    <li>The library's third floor</li>
    <li>Lake Erie at sunset</li>
    <li>The CS lab, late on a Thursday</li>
  </ul>
</body>
</html>
EOF
cat >style.css <<'EOF'
body { font-family: system-ui, sans-serif; max-width: 40rem; margin: 2rem auto; }
h1 { color: #1f6f5c; }
EOF
printf '# lab-02-html\n\nLab 2 for CS 101: a page with a list and a style sheet.\n' >README.md
git add -A && git commit -qm "Lab 2: favourite places page"
SCRIPT

# The GitHub token, into Git's credential store.
{ printf 'https://x-access-token:'; tr -d '\n' <"$GITHUB_TOKEN_FILE"; printf '@github.com\n'; } \
  | student_cmd 'umask 077; cat >~/.git-credentials'

# The Claude token into settings.json, onboarding and folder trust into .claude.json.
student_cmd 'cat >/tmp/demo-claude-settings.cjs' <"$repo/e2e/demo/claude-settings.cjs"
tr -d '\n' <"$CLAUDE_TOKEN_FILE" \
  | student_cmd "node /tmp/demo-claude-settings.cjs $PORTFOLIO_DIR $WARM_DIR && rm /tmp/demo-claude-settings.cjs"

say "resetting github.com/$GITHUB_REPO to $START_TAG"
# A credential helper that reads the token file, so the token is never an argument.
helper="!f() { echo username=x-access-token; printf 'password='; tr -d '\\n' <'$GITHUB_TOKEN_FILE'; echo; }; f"
git_gh() { git -c credential.helper= -c "credential.helper=$helper" "$@"; }
mirror="$out/portfolio-reset"
rm -rf "$mirror"
git_gh clone -q --bare "https://github.com/$GITHUB_REPO.git" "$mirror"
git_gh -C "$mirror" push -q --force origin "refs/tags/$START_TAG^{commit}:refs/heads/main"
for branch in $(git -C "$mirror" for-each-ref --format='%(refname:strip=2)' refs/heads/); do
  [ "$branch" = main ] || git_gh -C "$mirror" push -q origin --delete "$branch"
done
rm -rf "$mirror"

say "stopping the workspace, so scene 1 opens on it starting"
psql_vm <<<"UPDATE users SET shutdown_grace_seconds = NULL WHERE id = '$user_id';"
api POST "/workspaces/$ws/stop" >/dev/null
wait_state stopped 90

jq -n --arg site "$SITE" --arg vm "$VM" --arg ws "$ws" --arg instance "$instance" \
  --arg hello "$hello" --arg lab "$lab" --arg warm "$WARM_DIR" --arg portfolio "$PORTFOLIO_DIR" \
  '{site: $site, vm: $vm, workspaceId: $ws, instance: $instance, warmDir: $warm, portfolioDir: $portfolio, projects: {"hello-python": $hello, "lab-02-html": $lab}}' \
  >"$out/take.json"
say "ready: workspace $ws stopped, sign-in in $out/storage-state.json"
