#!/usr/bin/env bash
# Runs the smoke test's sign-in trial (smoke/sign-in-trial.sh) against a
# stubbed VM whose API keeps the trial rules of SPEC.md section 20.1 and ADR
# 0059: keep needs a passing test of that trial unless the trial is Dex
# passwords, rollback puts the earlier provider back.  It checks the order of
# the steps, that a failed step leaves Dex passwords in force, and that the
# block never touches a VM that is not the rehearsal VM or has no mock.
#
# Usage: ./infra/tests/sign-in-trial-test.sh
# shellcheck disable=SC2154  # pass, fail and skipped come from the sourced files
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

# The stubbed API: one command line (and its standard input) per call, the
# state in a JSON file because the block calls it from subshells.
cat >"${work}/fake-vm.py" <<'PY'
import json, os, re, sys, uuid
work, command = sys.argv[1], sys.argv[2]
state_file, log = os.path.join(work, "state.json"), os.path.join(work, "requests.log")
try:
    with open(state_file) as f:
        st = json.load(f)
except FileNotFoundError:
    st = {"current": {"provider": "dex", "oidcIssuer": None}, "jobs": [], "lastTest": None}
def note(text):
    with open(log, "a") as f:
        f.write(text + "\n")
def answer(body, status):
    print(json.dumps(body))
    print(status, end="")
def save():
    with open(state_file, "w") as f:
        json.dump(st, f)
def job(trial_id):
    return next((j for j in st["jobs"] if j["id"] == trial_id), None)
if "systemctl is-active" in command:
    sys.exit(0 if os.environ.get("STUB_MOCK_ACTIVE") == "yes" else 3)
if "--max-redirs" in command:
    note("browser")
    result = os.environ.get("STUB_TEST_RESULT", "passed")
    open_trial = next((j for j in reversed(st["jobs"]) if j["state"] == "trial"), None)
    st["lastTest"] = {"result": result, "role": "administrator" if result == "passed" else None,
                      "connector": st["current"]["provider"], "trialId": open_trial and open_trial["id"],
                      "at": "now"}
    save()
    print("https://rehearsal.example/admin/signin?test=" + result, end="")
elif "/admin/signin/test'" in command:
    note("test")
    answer({"location": "https://rehearsal.example/dex/auth?client_id=portikus"}, 200)
elif "/admin/signin/keep'" in command or "/admin/signin/rollback'" in command:
    kind = "keep" if "/keep'" in command else "rollback"
    j = job(json.load(sys.stdin)["trialId"])
    note(kind)
    if not j or j["state"] != "trial":
        answer({}, 409)
    elif kind == "keep" and j["provider"] != "dex" and (st["lastTest"] or {}).get("trialId") != j["id"]:
        answer({}, 409)
    elif kind == "keep" and j["provider"] != "dex" and st["lastTest"]["result"] != "passed":
        answer({}, 409)
    else:
        j["state"] = "kept" if kind == "keep" else "reverted"
        if kind == "rollback":
            st["current"] = j["before"]
        save()
        answer({"id": str(uuid.uuid4())}, 202)
elif "/admin/signin'" in command and "-X POST" in command:
    if "sudo cat /etc/portikus-oidc-mock/client-secret" in command:
        provider, issuer = "oidc", re.search(r"'(https://[^']*/oidc-mock)'", command).group(1)
    else:
        provider, issuer = json.load(sys.stdin)["provider"], None
    note("start " + provider)
    if any(j["state"] == "trial" for j in st["jobs"]):
        answer({}, 409)
    else:
        j = {"id": str(uuid.uuid4()), "provider": provider, "state": "trial", "before": st["current"]}
        st["jobs"].append(j)
        st["current"] = {"provider": provider, "oidcIssuer": issuer}
        save()
        answer({"id": j["id"], "kind": None, "state": "queued"}, 202)
elif "/admin/signin'" in command:
    newest = st["jobs"][-1] if st["jobs"] else None
    print(json.dumps({"current": st["current"], "lastTest": st["lastTest"],
                      "job": newest and {"id": newest["id"], "state": newest["state"]}}))
else:
    note("other " + command)
PY

# run_block ENV... -- the block in a fresh shell with the stubs; prints its
# output and a last line "RESULT pass fail skipped".
run_block() {
  rm -f "${work}/state.json" "${work}/requests.log"
  # shellcheck disable=SC2016  # expanded by the inner shell
  env "$@" WORK="$work" HERE="$here" bash -c '
    set -uo pipefail
    . "${HERE}/lib.sh"
    . "${HERE}/smoke/helpers.sh"
    . "${HERE}/smoke/sign-in-trial.sh"
    VM=192.0.2.10 PUBLIC_HOST=rehearsal.example PUBLIC_PORT="${STUB_PORT:-443}"
    API="https://${PUBLIC_HOST}" CURL="curl -s"
    TRIAL_POLL_SECONDS=0 TRIAL_WAIT_SECONDS=1
    ssh_cmd() { python3 "${WORK}/fake-vm.py" "$WORK" "$*" </dev/null; }
    ssh_cmd_stdin() { python3 "${WORK}/fake-vm.py" "$WORK" "$*"; }
    sleep() { :; }
    mint_user() { echo "mint $1" >>"${WORK}/requests.log"; }
    run_signin_trial
    echo "RESULT $pass $fail $skipped"'
}

# shellcheck source=/dev/null
. "${here}/lib.sh"

requests() { [ -f "${work}/requests.log" ] && tr '\n' ' ' <"${work}/requests.log" | sed 's/ $//'; }
result() { tail -n 1 <<<"$1"; }

out=$(run_block STUB_MOCK_ACTIVE=yes PORTIKUS_REHEARSAL_VM_IP=192.0.2.10)
expect_eq "the full trial passes every check" "RESULT 21 0 0" "$(result "$out")"
expect_eq "it tests and keeps the mock, keeps Dex passwords at once, then tests and rolls back a second trial" \
  "mint trialadmin0 mint trialadmin1 start oidc keep test browser keep mint trialadmin2 start dex keep mint trialadmin3 start oidc test browser rollback" \
  "$(requests)"
expect_eq "the first keep, before any test, is refused" "1" "$(grep -c 'PASS.*keep before a test sign-in is refused' <<<"$out")"
expect_eq "Dex passwords are in force at the end" "dex" \
  "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["current"]["provider"])' "${work}/state.json")"

out=$(run_block STUB_MOCK_ACTIVE=yes PORTIKUS_REHEARSAL_VM_IP=192.0.2.10 STUB_TEST_RESULT=failed)
expect_eq "a failed test sign-in is a FAIL" "1" "$(grep -c 'FAIL.*test sign-in through Dex and the mock passes' <<<"$out")"
expect_eq "after it, the open trial is rolled back and nothing is kept" \
  "mint trialadmin0 mint trialadmin1 start oidc keep test browser mint trialadmin4 rollback" "$(requests)"
expect_eq "Dex passwords are back in force after the failed step" "1" \
  "$(grep -c 'PASS.*Dex passwords are back in force after the failed step' <<<"$out")"

out=$(run_block STUB_MOCK_ACTIVE=yes PORTIKUS_REHEARSAL_VM_IP=192.0.2.99)
expect_eq "another VM is never sent a request" "" "$(requests)"
expect_eq "another VM gets no PASS, FAIL or SKIP" "RESULT 0 0 0" "$(result "$out")"

out=$(run_block STUB_MOCK_ACTIVE=no PORTIKUS_REHEARSAL_VM_IP=192.0.2.10)
expect_eq "the rehearsal VM without the mock gets one SKIP and no trial" "RESULT 0 0 1" "$(result "$out")"
expect_eq "without the mock no trial starts" "" "$(requests)"

out=$(run_block STUB_MOCK_ACTIVE=yes PORTIKUS_REHEARSAL_VM_IP=192.0.2.10 STUB_PORT=8443)
expect_eq "a site off port 443 gets one SKIP and no trial" "RESULT 0 0 1" "$(result "$out")"

echo ""
echo "--- Results: ${pass} passed, ${fail} failed ---"
[ "$fail" -eq 0 ]
