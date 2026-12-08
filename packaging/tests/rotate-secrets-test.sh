#!/usr/bin/env bash
# Tests `portikus rotate-secrets` (docs/SPEC.md section 24): each
# named secret moves aside, setup makes a new one and the old copy is
# deleted; second-factor.key and unknown names are refused before anything
# changes; an LTI key rotation warns that LMS platforms must re-read the key
# set; a failed setup puts the old files back and runs setup again; no names
# lists the secrets and changes nothing.  Setup is a fake ansible-playbook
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
# real play's creates: tasks do before a later task fails.
fake_play() {
  mkdir -p "${work}/bin"
  printf '#!/bin/sh\necho 0\n' >"${work}/bin/id"
  cat >"${work}/bin/ansible-playbook" <<EOF
#!/bin/sh
echo run >>"${work}/setup-runs"
for file in ${etc}/session.secret ${etc}/controller.token ${etc}/dex-client.secret ${etc}/lti-tool-key.pem ${registry}/events-token ${etc}/second-factor.key; do
  [ -e "\${file}" ] || od -An -tx1 -N32 /dev/urandom | tr -d ' \\n' >"\${file}"
done
left=\$(cat "${work}/fail-runs" 2>/dev/null || echo 0)
if [ "\${left}" -gt 0 ]; then
  echo \$((left - 1)) >"${work}/fail-runs"
  echo "fatal: a task failed" >&2
  exit 2
fi
EOF
  chmod +x "${work}/bin/id" "${work}/bin/ansible-playbook"
}

# A host after a good setup: each secret holds a value made now.
installed() {
  rm -rf "${etc:?}" "${work:?}/setup-runs" "${work:?}/fail-runs" "${work:?}/ansible"
  mkdir -p "${registry}" "${work}/ansible" "${work}/site-state"
  printf 'portikus_public_host: portikus.example.edu\n' >"${etc}/portikus.yaml"
  printf 'import sys\nsys.exit(0)\n' >"${work}/write-settings"
  printf 'PUBLIC_URL=https://portikus.example.edu\nPORT=3000\n' >"${etc}/api.env"
  local name
  for name in ${all} second-factor.key; do
    random_hex >"$(path_of "${name}")"
  done
  for name in ${all} second-factor.key; do
    cp "$(path_of "${name}")" "${work}/before-${name}"
  done
}

run() {
  env PATH="${work}/bin:${PATH}" sh "${cli}" "$@" >"${work}/out" 2>"${work}/err"
}
setup_runs() { [ -f "${work}/setup-runs" ] && wc -l <"${work}/setup-runs" | tr -d ' ' || echo 0; }
unchanged() { cmp -s "${work}/before-$1" "$(path_of "$1")"; }
changed() { [ -s "$(path_of "$1")" ] && ! cmp -s "${work}/before-$1" "$(path_of "$1")"; }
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
