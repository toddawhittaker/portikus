#!/usr/bin/env bash
# Runs the smoke test's sign-in block (smoke/sign-in.sh) against a stubbed
# VM and checks that the password throttle check, whose 31 wrong passwords
# set off the failed sign-in alert, and the API restart run only on the
# rehearsal VM; another host gets the skip lines and still the single
# wrong-password and cross-site checks (SPEC.md section 5.3).
#
# Usage: ./infra/tests/sign-in-throttle-gate-test.sh
# shellcheck disable=SC2154  # pass and fail come from the sourced lib.sh
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

# run_block REHEARSAL_IP -- the block in a fresh shell, every VM command
# logged to requests.log; prints its output.
run_block() {
  rm -f "${work}/requests.log"
  # shellcheck disable=SC2016  # expanded by the inner shell
  PORTIKUS_REHEARSAL_VM_IP="$1" WORK="$work" HERE="$here" bash -c '
    set -uo pipefail
    . "${HERE}/lib.sh"
    . "${HERE}/smoke/helpers.sh"
    VM=192.0.2.10 API=https://rehearsal.example CURL="curl -s" CURL_LOOPBACK="curl -s"
    SIGNIN_EMAIL="" SESSION_COOKIE_NAME=__Host-portikus_session
    ssh_cmd() { printf "%s\n" "$*" >>"${WORK}/requests.log"; }
    ssh_cmd_stdin() { cat >/dev/null; ssh_cmd "$@"; }
    vm_get() { :; }
    http_status() { :; }
    . "${HERE}/smoke/sign-in.sh"' 2>&1
}

# shellcheck source=/dev/null
. "${here}/lib.sh"

sent() { grep -c -F -- "$1" "${work}/requests.log"; }

out=$(run_block 192.0.2.99)
expect_eq "another host is told the throttle check is skipped" "1" \
  "$(grep -c '^Not the rehearsal VM: skipping the password throttle check' <<<"$out")"
expect_eq "another host is told the restart check is skipped" "1" \
  "$(grep -c '^Not the rehearsal VM: skipping the check that the password count survives an API restart' <<<"$out")"
expect_eq "another host is sent no run of throttle posts" "0" "$(sent 'seq 1 31')"
expect_eq "another host's API is not restarted" "0" "$(sent 'systemctl restart portikus-api')"
expect_eq "another host is not asked for the throttle's audit row" "0" "$(sent "auth.throttled")"
expect_eq "another host still gets the wrong-password check" "1" "$(grep -c "is refused at Dex's form" <<<"$out")"
expect_eq "another host still gets the cross-site check" "1" "$(sent 'Origin: https://elsewhere.example')"

out=$(run_block 192.0.2.10)
expect_eq "the rehearsal VM skips neither check" "0" "$(grep -c '^Not the rehearsal VM' <<<"$out")"
expect_eq "the rehearsal VM is sent the 31 throttle posts" "1" "$(sent 'seq 1 31')"
expect_eq "the rehearsal VM's API is restarted" "1" "$(sent 'systemctl restart portikus-api')"
expect_eq "the rehearsal VM is asked for the throttle's audit row" "1" "$(sent "auth.throttled")"

echo ""
echo "--- Results: ${pass} passed, ${fail} failed ---"
[ "$fail" -eq 0 ]
