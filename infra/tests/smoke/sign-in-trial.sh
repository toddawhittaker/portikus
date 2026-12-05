#!/usr/bin/env bash
# The sign-in trial end to end (SPEC.md section 20.1, ADR 0059), against the
# mock OIDC provider infra/host/oidc-mock-place.sh puts on the rehearsal VM:
#   1. a trial of the mock: keep is refused before a test, a test sign-in
#      through Dex and the mock passes and is recorded, then the trial is kept;
#   2. a trial of Dex passwords, kept at once, as no test is needed;
#   3. a second trial of the mock, tested and rolled back to Dex passwords.
# Each trial reruns setup on the VM, so this runs only on the rehearsal VM,
# and puts Dex passwords back if a step fails part way.
#
# Defines functions and nothing else; smoke-test.sh calls run_signin_trial
# after control-plane.sh, whose mint_user makes the administrators and whose
# cleanup deletes them.  infra/tests/sign-in-trial-test.sh runs it against a
# stubbed VM.
# shellcheck disable=SC2154  # set by smoke-test.sh and the files sourced before this one

# shellcheck source=/dev/null
. "$(dirname "${BASH_SOURCE[0]}")/../../host/oidc-mock-names.sh"
TRIAL_GROUPS="{\"student\": \"portikus-students\", \"instructor\": \"portikus-instructors\", \"admin\": \"${OIDC_MOCK_ADMIN_GROUP}\"}"
# Setup can take many minutes; the site job counts one as dead after 45.
TRIAL_WAIT_SECONDS="${TRIAL_WAIT_SECONDS:-1800}"
TRIAL_POLL_SECONDS="${TRIAL_POLL_SECONDS:-5}"
TRIAL_USER=""

trial_issuer() { echo "https://${PUBLIC_HOST}${OIDC_MOCK_PATH}"; }
trial_jar() { echo "/tmp/portikus-smoke-${TRIAL_USER}.jar"; }

# trial_admin N -- a fresh administrator for one step, so no session runs
# out over the many minutes the setup runs take.
trial_admin() {
  TRIAL_USER="trialadmin$1"
  mint_user "$TRIAL_USER" "Sign-in Trial Administrator $1" administrator
}

# trial_json EXPR -- reads JSON on stdin and prints the Python expression
# EXPR of it (d is the document), or nothing when it is not JSON.
trial_json() {
  python3 -c "
import json, sys
try:
    d = json.load(sys.stdin)
    print($1)
except Exception:
    pass" 2>/dev/null
}

trial_view() { ssh_cmd "${CURL} -b $(trial_jar) '${API}/admin/signin'"; }

# "PROVIDER ISSUER" in force, from the site view.
trial_provider() {
  trial_view | trial_json '(d["current"] or {}).get("provider", "") + " " + ((d["current"] or {}).get("oidcIssuer") or "")'
}

# trial_post PATH -- posts the JSON on stdin as the administrator; prints the
# body, then the status on a line of its own.
trial_post() {
  ssh_cmd_stdin "${CURL} -b $(trial_jar) -c $(trial_jar) -X POST -H 'Origin: ${API}' -H 'Content-Type: application/json' --data-binary @- -w '\n%{http_code}' '${API}$1'"
}

# trial_start oidc|dex -- prints the new trial's id.  The mock's client
# secret is read on the VM and goes straight into the request there.
trial_start() {
  local answer
  if [ "$1" = oidc ]; then
    answer=$(ssh_cmd "sudo cat ${OIDC_MOCK_SECRET_FILE} | python3 -c 'import json, sys; print(json.dumps({\"provider\": \"oidc\", \"oidcIssuer\": sys.argv[1], \"clientId\": sys.argv[2], \"clientSecret\": sys.stdin.read().strip(), \"groupsClaim\": \"groups\", \"groups\": json.loads(sys.argv[3])}))' '$(trial_issuer)' '${OIDC_MOCK_CLIENT_ID}' '${TRIAL_GROUPS}' \
      | ${CURL} -b $(trial_jar) -c $(trial_jar) -X POST -H 'Origin: ${API}' -H 'Content-Type: application/json' --data-binary @- -w '\n%{http_code}' '${API}/admin/signin'")
  else
    answer=$(echo '{"provider": "dex", "clientSecret": null}' | trial_post /admin/signin)
  fi
  [ "$(printf '%s\n' "$answer" | tail -n 1)" = 202 ] || return 1
  printf '%s\n' "$answer" | sed '$d' | trial_json 'd["id"]'
}

# trial_wait ID WANT -- waits until the newest sign-in job is ID and has
# state WANT or an end state, and prints that state.
trial_wait() {
  local id="$1" want="$2" state="" waited=0
  while [ "$waited" -lt "$TRIAL_WAIT_SECONDS" ]; do
    state=$(trial_view | trial_json "(d['job'] or {}).get('state', '') if (d['job'] or {}).get('id') == '${id}' else ''")
    case "$state" in "$want" | failed | kept | reverted | done) break ;; esac
    sleep "$TRIAL_POLL_SECONDS"
    waited=$((waited + TRIAL_POLL_SECONDS))
  done
  echo "${state:-none}"
}

# trial_end keep|rollback ID -- prints the status of the request.
trial_end() {
  printf '{"trialId": "%s"}\n' "$2" | trial_post "/admin/signin/$1" | tail -n 1
}

# A test sign-in as the page does it: the API names the address to send the
# browser to, and the browser goes through Dex and the mock and back to the
# sign-in page, whose query says whether it passed.
trial_test_signin() {
  local location
  location=$(echo '{}' | trial_post /admin/signin/test | sed '$d' | trial_json 'd["location"]')
  [ -n "$location" ] || return 1
  ssh_cmd "${CURL} -b $(trial_jar) -c $(trial_jar) -L --max-redirs 10 -o /dev/null -w '%{url_effective}' '${location}'" \
    | python3 -c 'import sys, urllib.parse; print(urllib.parse.parse_qs(urllib.parse.urlsplit(sys.stdin.read()).query).get("test", ["none"])[0])'
}

trial_last_test() {
  trial_view | trial_json '" ".join(str(d["lastTest"].get(k)) for k in ("result", "role", "connector", "trialId"))'
}

# trial_check LABEL EXPECTED CMD... -- check_output that returns 1 on a
# FAIL, since each step needs the one before it.
trial_check() {
  local failed_before=$fail
  check_output "$@"
  [ "$fail" -eq "$failed_before" ]
}

# trial_applied ID LABEL -- the trial's setup ran; returns 1 when it did not.
trial_applied() {
  local state
  state=$(trial_wait "$1" trial)
  if [ "$state" = trial ]; then ok "$2"; else bad "$2 (got: ${state})"; return 1; fi
}

# A trial of the mock: started, applied, then tested.  Prints nothing; sets
# trial_id.
trial_of_mock() {
  trial_id=$(trial_start oidc) || { bad "a trial of the mock provider is accepted"; return 1; }
  ok "a trial of the mock provider is accepted"
  trial_applied "$trial_id" "the trial of the mock provider is applied" || return 1
  trial_check "the site view names the mock provider" "oidc $(trial_issuer)" trial_provider || return 1
}

trial_step_keep() {
  trial_admin 1 || return 1
  trial_of_mock || return 1
  trial_check "keep before a test sign-in is refused" 409 trial_end keep "$trial_id" || return 1
  trial_check "a test sign-in through Dex and the mock passes" passed trial_test_signin || return 1
  trial_check "the test is recorded as passed, for an administrator, on the oidc connector, for this trial" \
    "passed administrator oidc ${trial_id}" trial_last_test || return 1
  trial_check "keep after the test is accepted" 202 trial_end keep "$trial_id" || return 1
  trial_check "the trial of the mock provider is kept" kept trial_wait "$trial_id" kept || return 1
  trial_check "the mock provider is in force" "oidc $(trial_issuer)" trial_provider || return 1
}

trial_step_dex() {
  trial_admin 2 || return 1
  trial_id=$(trial_start dex) || { bad "a trial of Dex passwords is accepted"; return 1; }
  ok "a trial of Dex passwords is accepted"
  trial_applied "$trial_id" "the trial of Dex passwords is applied" || return 1
  trial_check "keep of Dex passwords needs no test" 202 trial_end keep "$trial_id" || return 1
  trial_check "the trial of Dex passwords is kept" kept trial_wait "$trial_id" kept || return 1
  trial_check "Dex passwords are in force" "dex " trial_provider || return 1
}

trial_step_rollback() {
  trial_admin 3 || return 1
  trial_of_mock || return 1
  trial_check "a second test sign-in through the mock passes" passed trial_test_signin || return 1
  trial_check "rollback is accepted" 202 trial_end rollback "$trial_id" || return 1
  trial_check "the second trial is rolled back" reverted trial_wait "$trial_id" reverted || return 1
  trial_check "Dex passwords are in force again" "dex " trial_provider || return 1
}

# After a failed step: end an open trial, then make Dex passwords the
# provider in force if they are not, so the VM is left as it was found.
trial_back_to_dex() {
  local state id
  [ "$(trial_provider)" = "dex " ] && return 0
  echo "Putting Dex passwords back..."
  trial_admin 4 || return 1
  id=$(trial_view | trial_json "(d['job'] or {}).get('id', '')")
  state=$(trial_view | trial_json "(d['job'] or {}).get('state', '')")
  if [ "$state" = trial ]; then
    trial_end rollback "$id" >/dev/null
    trial_wait "$id" reverted >/dev/null
  fi
  if [ "$(trial_provider)" != "dex " ]; then
    id=$(trial_start dex) && [ "$(trial_wait "$id" trial)" = trial ] \
      && trial_end keep "$id" >/dev/null && trial_wait "$id" kept >/dev/null
  fi
  check_output "Dex passwords are back in force after the failed step" "dex " trial_provider
}

run_signin_trial() {
  echo ""
  echo "--- Sign-in trial (mock OIDC provider) ---"
  echo ""
  if ! on_rehearsal_vm; then
    echo "Not the rehearsal VM: skipping the sign-in trial, which reruns setup."
    return 0
  fi
  if [ "$PUBLIC_PORT" != 443 ]; then
    skip "the sign-in trial: an OIDC issuer must be on port 443, and the site is on ${PUBLIC_PORT}"
    return 0
  fi
  if ! ssh_cmd systemctl is-active --quiet "$OIDC_MOCK_UNIT"; then
    skip "the sign-in trial: no mock OIDC provider on the VM (infra/host/oidc-mock-place.sh place ${VM})"
    return 0
  fi
  trial_admin 0 || return 0
  local before
  before=$(trial_provider)
  if [ "$before" != "dex " ]; then
    bad "the sign-in trial starts from Dex passwords (got: ${before:-no answer})"
    return 0
  fi
  if ! { trial_step_keep && trial_step_dex && trial_step_rollback; }; then
    trial_back_to_dex
  fi
}
