#!/usr/bin/env bash
# Shared helpers for the shell tests under infra/tests.  Sourcing this file
# sets the pass and fail counters and ssh_mux_opts and defines functions,
# nothing else.
#
#   ok LABEL                          a PASS line
#   bad LABEL                         a FAIL line
#   check LABEL CMD...                PASS when CMD succeeds; its output is dropped
#   check_output LABEL EXPECTED CMD...  PASS when CMD prints EXPECTED
#   expect_eq LABEL EXPECTED ACTUAL   PASS when the two are equal, else both shown
#   image_file PATH                   a file's content from the workspace image definition
#   vm_ssh DEST CMD...                CMD on DEST over the shared connection
#   vm_ssh_stdin DEST CMD...          the same, with this script's standard input
#   require_pinned_host_key DEST      fail, with the command that pins it, when DEST's SSH host key is not in known_hosts
#   workspace_address RUN INSTANCE PROJECT  a workspace's bridge address, RUN being an ssh helper
#   mint_session_sql ISSUER SUBJECT DISPLAY ROLE [HOURS]  sets minted_token and minted_sql
# Callers print their own summary from $pass and $fail.
# shellcheck disable=SC2034  # the counters are read by the scripts that source this

pass=0
fail=0

# ssh options that reuse one connection for every command, which keeps a
# test run far below the firewall's limit on new SSH connections per source.
ssh_mux_opts=(-o ControlMaster=auto -o "ControlPath=${XDG_RUNTIME_DIR:-/tmp}/portikus-ssh-%C" -o ControlPersist=60)

ok() { printf '\033[1;32mPASS\033[0m  %s\n' "$1"; pass=$((pass + 1)); }
bad() { printf '\033[1;31mFAIL\033[0m  %s\n' "$1"; fail=$((fail + 1)); }

check() {
  local label="$1"; shift
  if "$@" >/dev/null 2>&1; then ok "$label"; else bad "$label"; fi
}

check_output() {
  local label="$1" expected="$2" actual; shift 2
  actual=$("$@" 2>/dev/null) || true
  if [ "$actual" = "$expected" ]; then
    ok "$label"
  else
    bad "$label (got: ${actual})"
  fi
}

expect_eq() { # LABEL EXPECTED ACTUAL
  if [ "$2" = "$3" ]; then
    ok "$1"
  else
    bad "$1"
    printf '      expected: %q\n      actual:   %q\n' "$2" "$3"
  fi
}

# The block scalar under the "- path: PATH" entry of portikus.yaml, with its
# four spaces of indentation removed.  Prints nothing when there is no entry.
image_file() {
  awk -v want="- path: $1" '
    $0 == want { found = 1; next }
    found && $0 == "  content: |-" { body = 1; next }
    body && $0 == "" { print ""; next }
    body && /^    / { sub(/^    /, ""); print; next }
    body { exit }
  ' "$(dirname "${BASH_SOURCE[0]}")/../workspace-image/portikus.yaml"
}

# Both helpers refuse a server whose host key is not already pinned in
# known_hosts (SPEC.md section 24.10): a run sends session SQL and admin
# cookies to the server, so a first contact must not be trusted.
#
# -n keeps the remote command away from this script's standard input. Without
# it, ssh forwards a terminal as a pipe that never ends, and a remote incus
# command waits forever for a YAML config on it.
vm_ssh() {
  ssh -n "${ssh_mux_opts[@]}" -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10 "$@"
}

# For the calls that deliberately feed the remote command on standard input.
vm_ssh_stdin() {
  ssh "${ssh_mux_opts[@]}" -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10 "$@"
}

# Run at the top of a script that connects, so an unpinned server gets the fix
# instead of a bare "does not answer".  Any other failure (unreachable, no
# login) is left to the caller's own message.
require_pinned_host_key() { # DEST (user@host)
  local host="${1#*@}" err
  err=$(vm_ssh "$1" true 2>&1 >/dev/null) && return 0
  case "$err" in
    *"Host key verification failed"* | *"host key is known"* | *"HOST IDENTIFICATION HAS CHANGED"*) ;;
    *) return 0 ;;
  esac
  cat >&2 <<EOF
${host}'s SSH host key is missing from known_hosts or does not match it; nothing was run, because this run sends session SQL and admin cookies to that server.
  The rehearsal VM:  make rehearsal-pin-host-key
  Any other server:  on it, read the key's fingerprint:  ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
                     here, pin it:  ssh-keyscan -t ed25519 ${host} >>~/.ssh/known_hosts
                     then check that  ssh-keygen -lF ${host}  prints the same fingerprint, and delete the line if it does not.
                     A changed key (the server was rebuilt): first  ssh-keygen -R ${host}
EOF
  return 1
}

# A running workspace also holds a docker0 address, so the bridge NIC is
# picked by name.
workspace_address() { # RUN INSTANCE PROJECT
  "$1" "sudo -n incus list $2 --project $3 -c4 --format csv" \
    | tr -d '"' | awk '/eth0/ { print $1; exit }'
}

# A test user who has accepted the current acceptable-use statement, and a
# session for it.  The session rule is the API's: the cookie holds a random
# token and the sessions table only its SHA-256.  Sets minted_token (the
# cookie value) and minted_sql (one statement printing the new user's id),
# so the token never passes through a command line.
mint_session_sql() { # ISSUER SUBJECT DISPLAY ROLE [HOURS]
  local hash
  minted_token=$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')
  hash=$(printf '%s' "$minted_token" | sha256sum | awk '{ print $1 }')
  minted_sql="WITH u AS (INSERT INTO users (oidc_issuer, oidc_subject, display_name, preferred_username, role, acceptable_use_version, acceptable_use_accepted_at) VALUES ('$1', '$2', '$3', '$2', '$4', (SELECT COALESCE((SELECT acceptable_use_version FROM settings WHERE id = 1), 1)), now()) RETURNING id), s AS (INSERT INTO sessions (id, user_id, expires_at) SELECT '${hash}', id, now() + interval '${5:-1} hours' FROM u) SELECT id FROM u"
}
