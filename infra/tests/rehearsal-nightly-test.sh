#!/usr/bin/env bash
# The scheduled rehearsal run's decisions and reports, with fakes for virsh,
# curl, gh, make and git: no libvirt, network, GitHub or Pushover.
#
#   - the newest version is the highest portikus entry, in version order;
#   - a run tests only a release newer than the last one tested;
#   - a rehearsal VM that already exists, or a run already holding the lock,
#     means a skip that records nothing and creates no run directory;
#   - --dry-run prints the steps and changes nothing;
#   - only the suites' FAIL lines reach a report, without colour codes;
#   - the run keeps the newest 14 run directories;
#   - a failure comments on the open issue or opens one labelled bug, and
#     the Pushover keys never appear on a command line;
#   - the VM is destroyed on every exit path once the run began making it,
#     and a failed run never records the version;
#   - a failed install step stops the run; a failed smoke test still runs
#     the security suite.
#
# Usage: ./infra/tests/rehearsal-nightly-test.sh
# shellcheck disable=SC2154  # pass and fail come from lib.sh
# shellcheck disable=SC2034,SC2317  # the sourced script reads these variables and calls step
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
script="${here}/../host/rehearsal-nightly.sh"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

# shellcheck source=/dev/null
. "${here}/lib.sh"
expect() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

fakes="${work}/bin"
calls="${work}/calls"
mkdir -p "$fakes" "$calls"
export PORTIKUS_NIGHTLY_STATE="${work}/state"
export PORTIKUS_NIGHTLY_CHECKOUT="${work}/checkout"
export PORTIKUS_NIGHTLY_PUSHOVER="${work}/pushover.json"
export NVM_DIR="${work}/nvm"
export FAKE="$work"
export PATH="${fakes}:${PATH}"
TOKEN=atokenvalue1234567890
USER_KEY=auserkeyvalue0987654321
(umask 077 && printf '{"appToken": "%s", "userKey": "%s"}\n' "$TOKEN" "$USER_KEY" >"$PORTIKUS_NIGHTLY_PUSHOVER")

cat >"${fakes}/virsh" <<'EOF'
#!/usr/bin/env bash
echo "virsh $*" >>"${FAKE}/calls/virsh"
[ -e "${FAKE}/vm-exists" ]
EOF
cat >"${fakes}/curl" <<'EOF'
#!/usr/bin/env bash
if [[ "$*" == *api.pushover.net* ]]; then
  printf '%s\n' "$*" >"${FAKE}/calls/curl-argv"
  cat >"${FAKE}/calls/curl-stdin"
  exit 0
fi
echo "curl $*" >>"${FAKE}/calls/curl"
cat "${FAKE}/Packages"
EOF
cat >"${fakes}/gh" <<'EOF'
#!/usr/bin/env bash
echo "gh $*" >>"${FAKE}/calls/gh"
case "$1 $2" in
  "issue list") cat "${FAKE}/open-issue" 2>/dev/null ;;
  "issue create") cat >"${FAKE}/calls/gh-body"; echo "https://github.com/x/y/issues/99" ;;
  "issue comment") cat >"${FAKE}/calls/gh-body"; echo "https://github.com/x/y/issues/$3#issuecomment-1" ;;
esac
EOF
cat >"${fakes}/make" <<'EOF'
#!/usr/bin/env bash
echo "make $*" >>"${FAKE}/calls/make"
case "$*" in
  *rehearsal-up*) cat >/dev/null; [ ! -e "${FAKE}/fail-up" ] ;;
  *rehearsal-destroy*) cat >"${FAKE}/calls/destroy-stdin" ;;
esac
EOF
cat >"${fakes}/git" <<'EOF'
#!/usr/bin/env bash
echo "git $*" >>"${FAKE}/calls/git"
[ ! -e "${FAKE}/fail-git" ]
EOF
mkdir -p "${NVM_DIR}/versions/node/v24.1.0/bin" "${PORTIKUS_NIGHTLY_CHECKOUT}/.git"
echo 24 >"${PORTIKUS_NIGHTLY_CHECKOUT}/.nvmrc"
cat >"${NVM_DIR}/versions/node/v24.1.0/bin/corepack" <<'EOF'
#!/usr/bin/env bash
echo "corepack $*" >>"${FAKE}/calls/corepack"
EOF
chmod +x "$fakes"/* "${NVM_DIR}/versions/node/v24.1.0/bin/corepack"

# Entries in file-name order, which is not version order, and another package.
cat >"${work}/Packages" <<'EOF'
Package: portikus
Version: 0.1.1886+g0ddb1ac1
Filename: pool/main/p/portikus/portikus_0.1.1886+g0ddb1ac1_amd64.deb

Package: portikus
Version: 0.1.1999+g6d02cbc3
Filename: pool/main/p/portikus/portikus_0.1.1999+g6d02cbc3_amd64.deb

Package: portikus-other
Version: 9.9.9
Filename: pool/main/p/portikus-other/portikus-other_9.9.9_amd64.deb

Package: portikus
Version: 0.1.1901+gabcdef12
Filename: pool/main/p/portikus/portikus_0.1.1901+gabcdef12_amd64.deb
EOF

reset() {
  rm -rf "$calls" "$PORTIKUS_NIGHTLY_STATE" "${work}/vm-exists" "${work}/open-issue" "${work}/fail-up" "${work}/fail-git"
  mkdir -p "$calls"
}
nightly() { bash "$script" "$@" >"${work}/out" 2>&1; }
# shellcheck source=/dev/null
in_script() { (. "$script"; "$@"); }

# ── Decisions ───────────────────────────────────────────────────────

expect_eq "the newest version is the highest portikus entry" "0.1.1999+g6d02cbc3" "$(in_script newest_version <"${work}/Packages")"
expect "an index with no portikus entry gives no version" "! printf 'Package: other\nVersion: 1\n' | in_script newest_version"
expect "nothing tested yet means test" "in_script is_newer 0.1.1999+g6d02cbc3 ''"
expect "a higher release means test" "in_script is_newer 0.1.1999+g6d02cbc3 0.1.1901+gabcdef12"
expect "the release last tested means no test" "! in_script is_newer 0.1.1999+g6d02cbc3 0.1.1999+g6d02cbc3"
expect "a lower release means no test" "! in_script is_newer 0.1.1901+gabcdef12 0.1.1999+g6d02cbc3"
expect_eq "a release names its commit" "6d02cbc3" "$(in_script release_commit 0.1.1999+g6d02cbc3)"
expect "a version without +g names no commit" "! in_script release_commit 0.1.1999"

printf '\033[1;32mPASS\033[0m  one\n\033[1;31mFAIL\033[0m  probe answers 500\nFAILED in prose\n  FAIL indented\n' >"${work}/a.log"
printf '\033[1;31mFAIL\033[0m  cross-user read\n' >"${work}/b.log"
expect_eq "only the suites' FAIL lines, without colour codes" \
  "$(printf 'FAIL  probe answers 500\nFAILED in prose\nFAIL  cross-user read')" \
  "$(in_script fail_lines "${work}/a.log" "${work}/b.log" "${work}/missing.log")"

mkdir -p "${work}/runs"
for d in $(seq -w 1 16); do mkdir "${work}/runs/202611${d}-023000"; done
in_script prune_runs "${work}/runs" 14
expect "the newest 14 runs stay" "[ \$(ls '${work}/runs' | wc -l) -eq 14 ] && [ ! -e '${work}/runs/20261101-023000' ] && [ ! -e '${work}/runs/20261102-023000' ] && [ -d '${work}/runs/20261116-023000' ]"

# ── Skips ───────────────────────────────────────────────────────────

reset
touch "${work}/vm-exists"
nightly
rc=$?
expect "an existing rehearsal VM is a skip that exits 0" "[ $rc -eq 0 ] && grep -q 'skipped: portikus-rehearsal exists' '${work}/out'"
expect "a skip reads no release, makes no run and records nothing" \
  "[ ! -e '${calls}/curl' ] && [ ! -e '${calls}/make' ] && [ -z \"\$(ls -A '${PORTIKUS_NIGHTLY_STATE}/runs')\" ] && [ ! -e '${PORTIKUS_NIGHTLY_STATE}/last-tested' ]"

reset
mkdir -p "$PORTIKUS_NIGHTLY_STATE"
exec 8>>"${PORTIKUS_NIGHTLY_STATE}/lock"
flock 8
nightly
rc=$?
exec 8>&-
expect "a second run while one holds the lock is a skip" "[ $rc -eq 0 ] && grep -q 'skipped: another run holds' '${work}/out' && [ ! -e '${calls}/virsh' ]"

reset
mkdir -p "$PORTIKUS_NIGHTLY_STATE"
echo 0.1.1999+g6d02cbc3 >"${PORTIKUS_NIGHTLY_STATE}/last-tested"
nightly
rc=$?
expect "the release already tested is not tested again" \
  "[ $rc -eq 0 ] && grep -q 'nothing new' '${work}/out' && [ ! -e '${calls}/make' ] && [ ! -e '${calls}/git' ]"

# ── Dry run ─────────────────────────────────────────────────────────

reset
nightly --dry-run
rc=$?
expect "--dry-run names the release and every step" \
  "[ $rc -eq 0 ] && grep -q 'testing 0.1.1999+g6d02cbc3' '${work}/out' && grep -q 'would run: create the rehearsal VM' '${work}/out' \
   && grep -q 'would run: smoke test' '${work}/out' && grep -q 'would run: security suite' '${work}/out' && grep -q 'would run: destroy the rehearsal VM' '${work}/out'"
expect "--dry-run changes nothing" \
  "[ ! -e '${PORTIKUS_NIGHTLY_STATE}' ] && [ ! -e '${calls}/make' ] && [ ! -e '${calls}/git' ] && [ ! -e '${calls}/gh' ]"

# ── Failed runs ─────────────────────────────────────────────────────

reset
touch "${work}/fail-git"
nightly
rc=$?
expect "a failure before the VM exits 1 and destroys nothing" \
  "[ $rc -eq 1 ] && ! grep -q rehearsal-destroy '${calls}/make' 2>/dev/null && [ ! -e '${PORTIKUS_NIGHTLY_STATE}/last-tested' ]"
expect "with no open issue, it opens one labelled bug" \
  "grep -q 'gh issue create --repo toddawhittaker/portikus --label bug --title Scheduled rehearsal failed' '${calls}/gh'"
expect "the issue names the release, the step and the logs" \
  "grep -q '0.1.1999+g6d02cbc3' '${calls}/gh-body' && grep -q -- \"- fetch the checkout at the release's commit\" '${calls}/gh-body' && grep -q '${PORTIKUS_NIGHTLY_STATE}/runs/' '${calls}/gh-body'"
expect "Pushover gets the keys on standard input" \
  "grep -q 'token=${TOKEN}' '${calls}/curl-stdin' && grep -q 'user=${USER_KEY}' '${calls}/curl-stdin' && grep -q '0.1.1999+g6d02cbc3' '${calls}/curl-stdin'"
expect "the Pushover keys never reach a command line" \
  "! grep -q -e '${TOKEN}' -e '${USER_KEY}' '${calls}/curl-argv' && grep -q -- '-K -' '${calls}/curl-argv'"
expect "the keys never reach the log or the issue" "! grep -rq -e '${TOKEN}' -e '${USER_KEY}' '${work}/out' '${PORTIKUS_NIGHTLY_STATE}' '${calls}/gh-body'"

reset
touch "${work}/fail-up"
echo '7' >"${work}/open-issue"
nightly
rc=$?
expect "a failed VM create still destroys the VM, answering yes" \
  "[ $rc -eq 1 ] && grep -q 'TOFU_ENV=rehearsal-libvirt rehearsal-destroy' '${calls}/make' && [ \"\$(cat '${calls}/destroy-stdin')\" = yes ]"
expect "with the issue open, it comments there" "grep -q 'gh issue comment 7 --repo toddawhittaker/portikus' '${calls}/gh' && ! grep -q 'issue create' '${calls}/gh'"
expect "the checkout's dependencies come from the .nvmrc Node" "grep -q 'corepack pnpm --dir ${PORTIKUS_NIGHTLY_CHECKOUT} install --frozen-lockfile' '${calls}/corepack'"
expect "a failed run records no version" "[ ! -e '${PORTIKUS_NIGHTLY_STATE}/last-tested' ]"

reset
rm -f "$PORTIKUS_NIGHTLY_PUSHOVER.moved"
mv "$PORTIKUS_NIGHTLY_PUSHOVER" "${PORTIKUS_NIGHTLY_PUSHOVER}.moved"
touch "${work}/fail-git"
nightly
expect "missing Pushover keys are a warning, not a crash" "grep -q 'warning: no ${PORTIKUS_NIGHTLY_PUSHOVER}' '${work}/out' && [ ! -e '${calls}/curl-stdin' ] && grep -q 'issue create' '${calls}/gh'"
mv "${PORTIKUS_NIGHTLY_PUSHOVER}.moved" "$PORTIKUS_NIGHTLY_PUSHOVER"

# ── Sequencing and the end of a run ─────────────────────────────────

# STEPS_FAIL names the steps that fail; every step run is recorded.
sequence() {
  (
    # shellcheck source=/dev/null
    . "$script"
    RUN="${work}/seq"
    mkdir -p "$RUN"
    echo 10.0.0.9 >"${RUN}/vm.ip"
    # shellcheck disable=SC2329  # the script under test calls it
    step() { echo "$1" >>"${work}/seq.steps"; case "$STEPS_FAIL" in *"|$2|"*) return 1 ;; esac; }
    run_steps 0.1.1999+g6d02cbc3
  )
}
rm -f "${work}/seq.steps"
STEPS_FAIL="|follow_setup|" sequence
expect "a failed install step stops the run" "grep -q 'follow setup' '${work}/seq.steps' && ! grep -q -e 'first sign-in' -e 'smoke test' '${work}/seq.steps'"
rm -f "${work}/seq.steps"
STEPS_FAIL="|smoke|" sequence
expect "a failed smoke test still runs the security suite" "grep -q 'smoke test' '${work}/seq.steps' && grep -q 'security suite' '${work}/seq.steps'"

reset
mkdir -p "${PORTIKUS_NIGHTLY_STATE}/runs/r"
echo 0.1.2000+g11111111 >"${PORTIKUS_NIGHTLY_STATE}/runs/r/installed.version"
echo 0.1.1999+g6d02cbc3 >"${PORTIKUS_NIGHTLY_STATE}/runs/r/target.version"
(
  # shellcheck source=/dev/null
  . "$script"
  RUN="${PORTIKUS_NIGHTLY_STATE}/runs/r"
  VM_MADE=1
  true # finish reads the last exit status
  finish
) >"${work}/out" 2>&1
rc=$?
expect "a passing run destroys the VM and records the version apt installed" \
  "[ $rc -eq 0 ] && grep -q rehearsal-destroy '${calls}/make' && [ \"\$(cat '${PORTIKUS_NIGHTLY_STATE}/last-tested')\" = 0.1.2000+g11111111 ] && [ ! -e '${calls}/gh' ] && [ ! -e '${calls}/curl-stdin' ]"

reset
mkdir -p "${PORTIKUS_NIGHTLY_STATE}/runs/r"
echo 0.1.1999+g6d02cbc3 >"${PORTIKUS_NIGHTLY_STATE}/runs/r/target.version"
printf '\033[1;31mFAIL\033[0m  probe answers 500\n' >"${PORTIKUS_NIGHTLY_STATE}/runs/r/13-smoke-test-with-a-Dex-sign-in.log"
(
  # shellcheck source=/dev/null
  . "$script"
  RUN="${PORTIKUS_NIGHTLY_STATE}/runs/r"
  VM_MADE=1
  FAILED=("smoke test with a Dex sign-in (make smoke-test)")
  finish
) >"${work}/out" 2>&1
rc=$?
expect "a suite failure is reported with its FAIL lines and records nothing" \
  "[ $rc -eq 1 ] && grep -q 'FAIL  probe answers 500' '${calls}/gh-body' && grep -q rehearsal-destroy '${calls}/make' && [ ! -e '${PORTIKUS_NIGHTLY_STATE}/last-tested' ]"

echo
echo "${pass} passed, ${fail} failed"
[ "$fail" -eq 0 ]
