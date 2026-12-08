#!/usr/bin/env bash
# Tests `portikus rotate-secrets` (docs/SPEC.md section 24): each
# named secret moves aside, setup makes a new one and the old copy is
# deleted; second-factor.key and unknown names are refused before anything
# changes; an LTI key rotation warns that LMS platforms must re-read the key
# set; a failed setup puts the old files back and runs setup again; no names
# lists the secrets and changes nothing.  A new session secret ends every
# session; an interrupted rotation is put back like a failed one; a restore
# keeps each file's owner, group and mode; a rotation and setup never run at
# once.  Setup is a fake ansible-playbook
# that makes each missing secret, as the play's creates: tasks do.  The
# last part checks that the play restarts each secret's readers.  Every
# secret is made at run time.  Needs no VM and no root.  `make infra-check`
# runs it.
# Usage: packaging/tests/rotate-secrets-test.sh
# shellcheck disable=SC2154  # pass and fail come from lib.sh
# shellcheck disable=SC2016  # the fakes are scripts, written in single quotes on purpose
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=/dev/null
. "${REPO_ROOT}/infra/tests/lib.sh"

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

etc="${work}/etc"
registry="${etc}/registry"
cli="${work}/portikus"
sed -e "s|^SECRET_DIR=.*|SECRET_DIR=${etc}|" \
  -e "s|^REGISTRY_SECRET_DIR=.*|REGISTRY_SECRET_DIR=${registry}|" \
  -e "s|^API_ENV=.*|API_ENV=${etc}/api.env|" \
  -e "s|^CONFIG_FILE=.*|CONFIG_FILE=${etc}/portikus.yaml|" \
  -e "s|^SECRETS_FILE=.*|SECRETS_FILE=${etc}/secrets.yaml|" \
  -e "s|^WRITE_SETTINGS=.*|WRITE_SETTINGS=${work}/write-settings|" \
  -e "s|^SITE_STATE_DIR=.*|SITE_STATE_DIR=${work}/site-state|" \
  -e "s|^ANSIBLE_DIR=.*|ANSIBLE_DIR=${work}/ansible|" \
  "${REPO_ROOT}/packaging/bin/portikus" >"${cli}"
check "the command names every path the test redirects" \
  bash -c "grep -q '^SECRET_DIR=${etc}\$' '${cli}' && grep -q '^REGISTRY_SECRET_DIR=${registry}\$' '${cli}' && grep -q '^ANSIBLE_DIR=${work}/ansible\$' '${cli}'"

all="session.secret controller.token dex-client.secret lti-tool-key.pem events-token"
# The file a name stands for; second-factor.key is here so the tests can check it is never touched.
path_of() {
  case "$1" in
    events-token) printf '%s' "${registry}/$1" ;;
    *) printf '%s' "${etc}/$1" ;;
  esac
}
random_hex() { od -An -tx1 -N32 /dev/urandom | tr -d ' \n'; }

# The fake play: counts its runs, fails while the fail-runs file holds a
# number above zero, and before that makes every missing secret, as the
# real play's creates: tasks do before a later task fails.  While the
# signal file names a signal, it sends that signal to rotate-secrets once
# and dies, as Ctrl-C or a dropped SSH session stops the play.
fake_play() {
  mkdir -p "${work}/bin"
  printf '#!/bin/sh\necho 0\n' >"${work}/bin/id"
  cat >"${work}/bin/ansible-playbook" <<EOF
#!/bin/sh
echo run >>"${work}/setup-runs"
echo setup >>"${work}/events"
for file in ${etc}/session.secret ${etc}/controller.token ${etc}/dex-client.secret ${etc}/lti-tool-key.pem ${registry}/events-token ${etc}/second-factor.key; do
  [ -e "\${file}" ] || od -An -tx1 -N32 /dev/urandom | tr -d ' \\n' >"\${file}"
done
if [ -s "${work}/signal" ]; then
  sig=\$(cat "${work}/signal")
  : >"${work}/signal"
  # The terminal goes away first, as a dropped SSH session's does.
  [ ! -s "${work}/reader-pid" ] || kill "\$(cat "${work}/reader-pid")"
  # setup execs the play, so its parent is rotate-secrets.
  kill -s "\${sig}" "\${PPID}"
  exit 130
fi
# A play whose output cannot be written dies, as ansible does on a hung-up terminal.
echo "play output" || { echo "run \$(wc -l <"${work}/setup-runs")" >>"${work}/write-failures"; exit 7; }
left=\$(cat "${work}/fail-runs" 2>/dev/null || echo 0)
if [ "\${left}" -gt 0 ]; then
  echo \$((left - 1)) >"${work}/fail-runs"
  echo "fatal: a task failed" >&2
  exit 2
fi
EOF
  # runuser -u postgres -- psql ...: records the command, and fails while
  # the psql-fails file exists.
  cat >"${work}/bin/runuser" <<EOF
#!/bin/sh
echo "\$*" >>"${work}/runuser-calls"
echo delete >>"${work}/events"
# As Ctrl-C reaches rotate-secrets: the oldest process of this command.
if [ -e "${work}/signal-at-delete" ]; then
  rm -f "${work}/signal-at-delete"
  pkill -o -INT -f "sh ${cli} rotate-secrets"
  sleep 0.3
fi
[ ! -e "${work}/psql-fails" ]
EOF
  chmod +x "${work}/bin/id" "${work}/bin/ansible-playbook" "${work}/bin/runuser"
}

# A host after a good setup: each secret holds a value made now.
installed() {
  rm -rf "${etc:?}" "${work:?}/setup-runs" "${work:?}/fail-runs" "${work:?}/ansible" \
    "${work:?}/runuser-calls" "${work:?}/psql-fails" "${work:?}/signal" "${work:?}/events" "${work:?}/signal-at-delete" "${work:?}/write-failures" "${work:?}/reader-pid" "${work:?}/terminal"
  mkdir -p "${registry}" "${work}/ansible" "${work}/site-state"
  printf 'portikus_public_host: portikus.example.edu\n' >"${etc}/portikus.yaml"
  printf 'import sys\nsys.exit(0)\n' >"${work}/write-settings"
  printf 'PUBLIC_URL=https://portikus.example.edu\nPORT=3000\n' >"${etc}/api.env"
  local name
  for name in ${all} second-factor.key; do
    random_hex >"$(path_of "${name}")"
  done
  # As the play leaves them: events-token and the LTI key are group-readable.
  chmod 0640 "$(path_of events-token)" "$(path_of lti-tool-key.pem)"
  chmod 0600 "$(path_of session.secret)" "$(path_of controller.token)" "$(path_of dex-client.secret)"
  for name in ${all} second-factor.key; do
    cp "$(path_of "${name}")" "${work}/before-${name}"
    stat -c '%a %U %G' "$(path_of "${name}")" >"${work}/stat-${name}"
  done
}

run() {
  env PATH="${work}/bin:${PATH}" sh "${cli}" "$@" >"${work}/out" 2>"${work}/err"
}
setup_runs() { [ -f "${work}/setup-runs" ] && wc -l <"${work}/setup-runs" | tr -d ' ' || echo 0; }
unchanged() { cmp -s "${work}/before-$1" "$(path_of "$1")"; }
changed() { [ -s "$(path_of "$1")" ] && ! cmp -s "${work}/before-$1" "$(path_of "$1")"; }
same_mode() { [ "$(stat -c '%a %U %G' "$(path_of "$1")")" = "$(cat "${work}/stat-$1")" ]; }
sessions_deleted() { grep -qx -- '-u postgres -- psql -X -q -v ON_ERROR_STOP=1 -d portikus -c DELETE FROM sessions' "${work}/runuser-calls" 2>/dev/null; }
leftovers() { find "${etc}" -name '*.rotating' | wc -l | tr -d ' '; }

fake_play

echo
echo "--- each secret, one at a time ---"
echo
for name in ${all}; do
  installed
  run rotate-secrets "${name}"
  expect_eq "${name}: it exits 0" 0 "$?"
  expect_eq "${name}: setup runs once" 1 "$(setup_runs)"
  check "${name}: the file holds a new secret" changed "${name}"
  expect_eq "${name}: the old copy is deleted" 0 "$(leftovers)"
  check "${name}: it says so" grep -qx "Rotated ${name}." "${work}/out"
  for other in ${all} second-factor.key; do
    [ "${other}" = "${name}" ] && continue
    check "${name}: ${other} is untouched" unchanged "${other}"
  done
done

echo
echo "--- several at once ---"
echo
installed
run rotate-secrets session.secret controller.token session.secret
expect_eq "it exits 0" 0 "$?"
expect_eq "setup runs once for all of them" 1 "$(setup_runs)"
check "the session secret is new" changed session.secret
check "the controller token is new" changed controller.token
check "the Dex client secret is untouched" unchanged dex-client.secret
expect_eq "a name given twice is rotated once" 1 "$(grep -c '^Rotated session.secret.$' "${work}/out")"
expect_eq "no old copy is left" 0 "$(leftovers)"

echo
echo "--- the LTI warning ---"
echo
installed
run rotate-secrets lti-tool-key.pem
check "rotating the LTI key warns that LMS platforms must re-read the key set" \
  grep -q 'LMS platforms must re-read the key set at https://portikus.example.edu/lti/jwks; deep links and roster syncs fail until they do.' "${work}/out"
installed
run rotate-secrets session.secret
check "no other secret warns about LMS platforms" bash -c "! grep -q 'LMS' '${work}/out'"

echo
echo "--- refusals change nothing ---"
echo
installed
run rotate-secrets session.secret second-factor.key
expect_eq "second-factor.key is refused" 2 "$?"
check "saying it seals every second factor" grep -q 'second-factor.key is never rotated: it seals every second factor' "${work}/err"
expect_eq "setup does not run" 0 "$(setup_runs)"
check "the second-factor key is untouched" unchanged second-factor.key
check "a name before it is untouched too" unchanged session.secret
expect_eq "nothing is moved aside" 0 "$(leftovers)"

installed
run rotate-secrets controller.token api.env
expect_eq "an unknown name is refused" 2 "$?"
check "naming it" grep -q 'api.env is not a secret rotate-secrets replaces' "${work}/err"
check "and listing the names" grep -q 'events-token' "${work}/err"
expect_eq "setup does not run for an unknown name" 0 "$(setup_runs)"
check "the controller token is untouched" unchanged controller.token

installed
run rotate-secrets ../second-factor.key
expect_eq "a path is not a name" 2 "$?"
check "the second-factor key is untouched by a path" unchanged second-factor.key

installed
rm "$(path_of dex-client.secret)"
run rotate-secrets dex-client.secret
expect_eq "a missing secret is refused" 1 "$?"
check "saying setup must run first" grep -q 'run sudo portikus setup first' "${work}/err"
expect_eq "setup does not run for a missing secret" 0 "$(setup_runs)"

installed
cp "$(path_of session.secret)" "$(path_of session.secret).rotating"
run rotate-secrets session.secret
expect_eq "a copy left by an unfinished rotation is refused" 1 "$?"
check "saying what to do with it" grep -q 'left from a rotation that did not finish' "${work}/err"
check "the left copy is kept" test -f "$(path_of session.secret).rotating"
check "the secret is untouched" unchanged session.secret

installed
printf '#!/bin/sh\necho 1000\n' >"${work}/bin/id"
run rotate-secrets session.secret
expect_eq "a user other than root is refused" 1 "$?"
check "with the command to run" grep -q 'sudo portikus rotate-secrets' "${work}/err"
check "and the secret is untouched" unchanged session.secret
fake_play

echo
echo "--- a failed setup puts the old secrets back ---"
echo
installed
echo 1 >"${work}/fail-runs"
run rotate-secrets session.secret dex-client.secret
expect_eq "it exits 1" 1 "$?"
expect_eq "setup runs again after the failure" 2 "$(setup_runs)"
check "the old session secret is back" unchanged session.secret
check "the old Dex client secret is back" unchanged dex-client.secret
expect_eq "no old copy is left" 0 "$(leftovers)"
check "it says the old secrets are back in force" grep -q 'the old secrets are back in force' "${work}/err"
check "and claims no rotation" bash -c "! grep -q '^Rotated' '${work}/out'"

installed
echo 2 >"${work}/fail-runs"
run rotate-secrets controller.token
expect_eq "when the second setup fails too, it exits 1" 1 "$?"
check "the old controller token is still back" unchanged controller.token
check "and it says to fix setup and run it" grep -q 'setup failed again; fix what it reports, then run: sudo portikus setup' "${work}/err"

echo
echo "--- a new session secret ends every session ---"
echo
installed
run rotate-secrets session.secret
expect_eq "it exits 0" 0 "$?"
check "it deletes every session row as postgres" sessions_deleted
check "it says everyone must sign in again" grep -qx 'Every session has ended; everyone must sign in again.' "${work}/out"
expect_eq "the sessions end before setup starts, once each" "delete setup" "$(tr '\n' ' ' <"${work}/events" | sed 's/ $//')"
installed
run rotate-secrets controller.token
check "no other secret ends a session" bash -c "[ ! -e '${work}/runuser-calls' ] && ! grep -q 'sign in again' '${work}/out'"
installed
echo 1 >"${work}/fail-runs"
run rotate-secrets session.secret
check "a failed setup has still ended every session" sessions_deleted
check "and says the sessions stay ended" grep -q 'every session had already ended, and stays ended' "${work}/err"
check "and the old secret is back" unchanged session.secret
installed
echo 1 >"${work}/fail-runs"
run rotate-secrets controller.token
check "a put-back of another secret ends no session" bash -c "[ ! -e '${work}/runuser-calls' ] && ! grep -q 'stays ended' '${work}/err'"
installed
run rotate-secrets session.secret controller.token
expect_eq "the sessions end before setup starts" "delete setup" "$(tr '\n' ' ' <"${work}/events" | sed 's/ $//')"
installed
touch "${work}/psql-fails"
run rotate-secrets session.secret
expect_eq "when the sessions cannot be ended, it exits 1" 1 "$?"
check "the session secret is still new" changed session.secret
expect_eq "setup still ran once" 1 "$(setup_runs)"
check "and it says to end them from the Users tab" grep -q 'end them with End every session on the admin page' "${work}/err"
check "the list still says a session secret ends every session" bash -c "env PATH='${work}/bin:${PATH}' sh '${cli}' rotate-secrets 2>/dev/null | grep -q 'session.secret     every session ends; everyone signs in again'"

echo
echo "--- an interrupted rotation puts the old secrets back ---"
echo
for sig in INT TERM HUP; do
  installed
  echo "${sig}" >"${work}/signal"
  run rotate-secrets session.secret events-token
  expect_eq "${sig}: it exits 1" 1 "$?"
  expect_eq "${sig}: setup runs again" 2 "$(setup_runs)"
  check "${sig}: the old session secret is back" unchanged session.secret
  check "${sig}: the old events token is back" unchanged events-token
  expect_eq "${sig}: no old copy is left" 0 "$(leftovers)"
  check "${sig}: it says it was interrupted" grep -q 'rotate-secrets was interrupted, so the old secrets go back and setup runs again' "${work}/err"
  check "${sig}: and that the old secrets are in force" grep -q 'the old secrets are back in force' "${work}/err"
  check "${sig}: the sessions had ended before setup, and stay ended" sessions_deleted
done

# Ctrl-C between the moves and setup, while the sessions are being ended.
installed
: >"${work}/signal-at-delete"
run rotate-secrets session.secret events-token
expect_eq "an interrupt while the sessions end exits 1" 1 "$?"
check "the old session secret is back" unchanged session.secret
check "the old events token is back" unchanged events-token
expect_eq "no old copy is left" 0 "$(leftovers)"
check "it says it was interrupted" grep -q 'rotate-secrets was interrupted, so the old secrets go back' "${work}/err"
check "and no secret is rotated" bash -c "! grep -q '^Rotated' '${work}/out'"

installed
chmod 0500 "${registry}"
run rotate-secrets session.secret events-token
status=$?
chmod 0700 "${registry}"
expect_eq "a move that fails stops it with 1" 1 "${status}"
check "saying it stopped on an error" grep -q 'rotate-secrets stopped on an error, so the old secrets go back' "${work}/err"
check "the session secret moved before it is back" unchanged session.secret
check "the events token is untouched" unchanged events-token
expect_eq "no old copy is left after an error" 0 "$(leftovers)"

echo
echo "--- a hung-up terminal does not stop the put-back ---"
echo
# The terminal is a pipe whose reader the play kills before it signals, so
# every write after that fails, as it does after SIGHUP.
installed
echo HUP >"${work}/signal"
mkfifo "${work}/terminal"
cat <"${work}/terminal" >"${work}/out" &
echo $! >"${work}/reader-pid"
env PATH="${work}/bin:${PATH}" sh "${cli}" rotate-secrets session.secret events-token >"${work}/terminal" 2>&1
expect_eq "it exits 1" 1 "$?"
expect_eq "setup runs again" 2 "$(setup_runs)"
check "the second setup could write its output" bash -c "[ ! -e '${work}/write-failures' ]"
check "the old session secret is back" unchanged session.secret
check "the old events token is back" unchanged events-token
expect_eq "no old copy is left" 0 "$(leftovers)"
log="${work}/site-state/rotate-secrets.log"
wait
: >"${work}/reader-pid"
check "the log under the state directory holds the second setup's output" grep -q '^play output$' "${log}"
check "and says the old secrets are back in force" grep -q 'the old secrets are back in force' "${log}"

# A live terminal sees the same text, and the log is named.
installed
echo HUP >"${work}/signal"
run rotate-secrets session.secret events-token
check "the message names the log" grep -qF "${log}" "${work}/err"
check "the terminal gets setup's output too" grep -q '^play output$' "${work}/err"
check "the log holds it as well" grep -q '^play output$' "${log}"
installed
echo 1 >"${work}/fail-runs"
run rotate-secrets controller.token
check "a failed setup's put-back is logged as well" grep -q 'the old secrets are back in force' "${log}"

echo
echo "--- a restore keeps each file's owner, group and mode ---"
echo
installed
echo 1 >"${work}/fail-runs"
# shellcheck disable=SC2086 # every name, split on purpose
run rotate-secrets ${all}
expect_eq "it exits 1" 1 "$?"
for name in ${all}; do
  check "${name}: back with its owner, group and mode ($(cat "${work}/stat-${name}"))" same_mode "${name}"
  check "${name}: and its old value" unchanged "${name}"
done

echo
echo "--- setup and a rotation never run at once ---"
echo
installed
flock "${work}/site-state/setup.lock" sleep 3 &
holder=$!
sleep 0.5
run rotate-secrets session.secret
expect_eq "a rotation while setup runs is refused with 1" 1 "$?"
check "saying what runs and to try again" grep -q 'setup or another rotate-secrets is running; try again when it ends' "${work}/err"
check "the session secret is untouched" unchanged session.secret
expect_eq "nothing is moved aside" 0 "$(leftovers)"
expect_eq "setup does not run" 0 "$(setup_runs)"
started=$(date +%s)
run setup
expect_eq "setup started meanwhile runs once the lock is free" 0 "$?"
check "after waiting for it" bash -c "[ \$(( \$(date +%s) - ${started} )) -ge 1 ]"
check "saying it waits" grep -q 'another setup or a rotate-secrets is running; this setup starts when it ends' "${work}/err"
wait "${holder}"
installed
run rotate-secrets controller.token
expect_eq "a rotation's own setup does not wait for its own lock" 0 "$?"
check "so it says nothing about waiting" bash -c "! grep -q 'is running' '${work}/err'"
check "the lock file is in the root-only state directory" test -f "${work}/site-state/setup.lock"

echo
echo "--- no names ---"
echo
installed
run rotate-secrets
expect_eq "it exits 0" 0 "$?"
for name in ${all}; do
  check "it lists ${name}" grep -q "^  ${name} " "${work}/out"
done
check "it says second-factor.key is never rotated" grep -q 'second-factor.key is never rotated' "${work}/out"
expect_eq "setup does not run" 0 "$(setup_runs)"
for name in ${all} second-factor.key; do
  check "${name} is untouched" unchanged "${name}"
done
run --help
check "the usage names the command" grep -q 'portikus rotate-secrets \[NAME...\]' "${work}/out"

echo
echo "--- the play restarts each secret's readers ---"
echo
# notified FILE TASK HANDLER -- the task named TASK in FILE notifies HANDLER.
notified() {
  python3 -I - "${REPO_ROOT}/infra/ansible/roles/$1" "$2" "$3" <<'PY'
import sys, yaml
path, task, handler = sys.argv[1:]
def tasks(items):
    for item in items or []:
        yield item
        yield from tasks(item.get("block"))
for item in tasks(yaml.safe_load(open(path))):
    if item.get("name") == task:
        notify = item.get("notify") or []
        sys.exit(0 if handler in ([notify] if isinstance(notify, str) else notify) else 1)
sys.exit(1)
PY
}
# templated FILE VARIABLE -- the template FILE renders VARIABLE.
templated() { grep -q "{{ $2 " "${REPO_ROOT}/infra/ansible/roles/$1"; }
check "session.secret: api.env holds it" templated portikus/templates/api.env.j2 portikus_session_cookie_secret
check "session.secret, dex-client.secret: a new api.env restarts the API" \
  notified portikus/tasks/main.yml "Deploy api environment file" "Restart portikus-api"
check "controller.token: controller.env holds it" templated portikus/templates/controller.env.j2 portikus_controller_token
check "controller.token: worker.env holds it" templated portikus/templates/worker.env.j2 portikus_controller_token
check "controller.token: a new controller.env restarts the controller" \
  notified portikus/tasks/main.yml "Deploy controller environment file" "Restart portikus-controller"
check "controller.token: a new worker.env restarts the worker" \
  notified portikus/tasks/main.yml "Deploy worker environment file" "Restart portikus-worker"
check "dex-client.secret: api.env holds it" templated portikus/templates/api.env.j2 portikus_effective_oidc_client_secret
check "dex-client.secret: Dex's config holds it" templated dex/templates/config.yaml.j2 dex_client_secret
check "dex-client.secret: a new Dex config restarts Dex" \
  notified dex/tasks/main.yml "Deploy the Dex configuration" "Restart portikus-dex"
check "lti-tool-key.pem: a new key restarts the API, which reads it at start" \
  notified portikus/tasks/lti.yml "Generate the LTI tool key" "Restart portikus-api"
check "events-token: a new token restarts the worker, which reads it at start" \
  notified registry_cache/tasks/main.yml "Generate the notification token" "Restart portikus-worker"
check "events-token: a new token restarts the caches, whose start writes it into their configs" \
  notified registry_cache/tasks/main.yml "Generate the notification token" "Restart the running Docker caches"
check "events-token: each cache's start renders its config" \
  bash -c "grep -q '^ExecStartPre=+/usr/lib/portikus/registry-job render hub\$' '${REPO_ROOT}/packaging/systemd/portikus-registry-hub.service' && grep -q '^ExecStartPre=+/usr/lib/portikus/registry-job render ghcr\$' '${REPO_ROOT}/packaging/systemd/portikus-registry-ghcr.service'"

echo
echo "${pass} passed, ${fail} failed"
[ "${fail}" -eq 0 ]
