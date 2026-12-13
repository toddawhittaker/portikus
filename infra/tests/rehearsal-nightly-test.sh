#!/usr/bin/env bash
# The scheduled rehearsal run's decisions and reports, with fakes for virsh,
# curl, gh, make and git: no libvirt, network, GitHub or Pushover.
#
#   - the newest version is the highest portikus entry, in version order;
#   - a run tests only a release newer than the last one tested;
#   - the rehearsal lock held by another run or by a make target, or a
#     rehearsal VM that exists without a "ready" snapshot or without the kept
#     VM's sign-in file, means a skip that records nothing, creates no run
#     directory and never destroys the VM; with no VM at the start, a VM that
#     appears before the create is a skip too, found while holding the lock;
#   - a fresh hold (make rehearsal-hold, under 12 hours old) makes the kept
#     VM's run a skip that never rolls back; a stale hold is ignored, with a
#     log line; make rehearsal-release removes the hold;
#   - the kept VM (one with a "ready" snapshot) is rolled back to it, upgraded
#     to the release with apt, given the mock OIDC provider and then the mock
#     LMS (the OIDC placement reruns setup), smoke, security and
#     noisy-neighbour tested, and
#     rolled back again on every exit path; it is never destroyed and its
#     snapshot is never replaced;
#   - a kept VM whose snapshot holds a build newer than the release is not
#     downgraded: the night is a skip that says so, runs no suite, reports
#     nothing, records nothing and rolls back;
#   - the third skip in a row sends one Pushover notice, and a run that
#     does not skip starts the count again;
#   - the run destroys the VM only when its own create began from no VM;
#   - a step fails when any command in it fails, not only its last, with the
#     real step runner;
#   - make rehearsal-up and rehearsal-destroy wait on the same lock;
#   - --dry-run prints the steps of the way it would test and changes nothing;
#   - a report names only the release, the failed steps and the check labels:
#     no response bodies, backticks, host name or home paths;
#   - the run keeps the newest 14 run directories;
#   - a failure comments on the open issue or opens one labelled bug, and
#     the Pushover keys never appear on a command line;
#   - the VM is destroyed on every exit path once the run began making it,
#     and a failed run never records the version;
#   - a failed install step stops the run; a failed smoke test still runs
#     the security suite, and both failing still run the noisy-neighbour
#     run, last;
#   - the noisy-neighbour run is make load-test with four students and one
#     abusive workspace on the rehearsal VM, and a breach of its limits
#     fails the night with the breached check named.
#
# Usage: ./infra/tests/rehearsal-nightly-test.sh
# shellcheck disable=SC2154  # pass and fail come from lib.sh
# shellcheck disable=SC2034,SC2317,SC2016,SC2030,SC2031  # the sourced script reads these variables; the single quotes hold literal test text; each subshell is a separate run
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
export PORTIKUS_NIGHTLY_SIGNIN="${work}/kept-signin"
export NVM_DIR="${work}/nvm"
export FAKE="$work"
export REHEARSAL_LOCK="${work}/rehearsal.lock"
HOLD="${work}/rehearsal.hold"
real_path="$PATH"
export PATH="${fakes}:${PATH}"
TOKEN=atokenvalue1234567890
USER_KEY=auserkeyvalue0987654321
(umask 077 && printf '{"appToken": "%s", "userKey": "%s"}\n' "$TOKEN" "$USER_KEY" >"$PORTIKUS_NIGHTLY_PUSHOVER")

cat >"${fakes}/virsh" <<'EOF'
#!/usr/bin/env bash
echo "virsh $*" >>"${FAKE}/calls/virsh"
[ -e "${FAKE}/vm-exists" ] || exit 1
case "$*" in *snapshot-list*) [ ! -e "${FAKE}/vm-snapshot" ] || echo ready ;; esac
EOF
# The kept VM over SSH: its name, the upgrade's output and setup's end.
cat >"${fakes}/ssh" <<'EOF'
#!/usr/bin/env bash
echo "ssh $*" >>"${FAKE}/calls/ssh"
case "$*" in
  *" hostname") echo portikus-rehearsal ;;
  *apt-get*)
    [ ! -e "${FAKE}/fail-upgrade" ] || { echo "E: dependency problems"; exit 100; }
    echo "Portikus setup is running in the background" ;;
  *dpkg-query*) cat "${FAKE}/vm-version" 2>/dev/null || echo 0.1.1999+g6d02cbc3 ;;
  *ActiveState*) echo inactive ;;
esac
exit 0
EOF
cat >"${fakes}/scp" <<'EOF'
#!/usr/bin/env bash
echo "scp $*" >>"${FAKE}/calls/scp"
EOF
for f in ssh-keygen ssh-keyscan; do printf '#!/usr/bin/env bash\nexit 0\n' >"${fakes}/${f}"; done
cat >"${fakes}/curl" <<'EOF'
#!/usr/bin/env bash
if [[ "$*" == *api.pushover.net* ]]; then
  printf '%s\n' "$*" >"${FAKE}/calls/curl-argv"
  echo x >>"${FAKE}/calls/pushover"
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
  *load-test*)
    echo "steady=${LOAD_STEADY_SECONDS:-} noisy=${LOAD_NOISY_SECONDS:-} mib=${LOAD_MIB_PER_WORKSPACE:-} out=${LOAD_OUT:-}" >"${FAKE}/calls/load-env"
    if [ -e "${FAKE}/fail-load" ]; then echo "FAIL  noisy sign-in max 6123 (limit 5000)"; exit 1; fi ;;
  *rehearsal-up*) cat >/dev/null; [ ! -e "${FAKE}/fail-up" ] ;;
  *rehearsal-destroy*) cat >"${FAKE}/calls/destroy-stdin" ;;
  *rehearsal-oidc-mock*)
    echo "held=${REHEARSAL_LOCK_HELD:-}" >"${FAKE}/calls/oidc-env"
    [ ! -e "${FAKE}/fail-oidc" ] || { echo "placing the mock failed"; exit 1; } ;;
  *rehearsal-address*) echo 10.0.0.9 ;;
  *rehearsal-rollback*)
    # The second rollback is the final one.
    [ ! -e "${FAKE}/fail-final-rollback" ] || [ "$(grep -c rehearsal-rollback "${FAKE}/calls/make")" -lt 2 ] ;;
esac
EOF
cat >"${fakes}/git" <<'EOF'
#!/usr/bin/env bash
echo "git $*" >>"${FAKE}/calls/git"
[ ! -e "${FAKE}/fail-git" ] || exit 1
# Only the fetch fails: every command after it in the step succeeds.
case "$*" in
  *" fetch "*) [ ! -e "${FAKE}/fail-git-fetch" ] ;;
  *" rev-parse "*) [ ! -e "${FAKE}/no-release-commit" ] ;;
esac
EOF
cat >"${fakes}/hostname" <<'EOF'
#!/usr/bin/env bash
echo secret-host-name
EOF
mkdir -p "${NVM_DIR}/versions/node/v24.1.0/bin" "${PORTIKUS_NIGHTLY_CHECKOUT}/.git" "${PORTIKUS_NIGHTLY_CHECKOUT}/packaging/tests"
echo 24 >"${PORTIKUS_NIGHTLY_CHECKOUT}/.nvmrc"
cat >"${PORTIKUS_NIGHTLY_CHECKOUT}/packaging/tests/fetch-published-deb.sh" <<'EOF'
echo "fetch $*" >>"${FAKE}/calls/fetch"
echo deb >"$1"
echo 0.1.1999+g6d02cbc3
EOF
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
  rm -rf "$calls" "$PORTIKUS_NIGHTLY_STATE" "${work}/vm-exists" "${work}/vm-snapshot" "${work}/fail-upgrade" "$PORTIKUS_NIGHTLY_SIGNIN" "${work}/open-issue" "${work}/fail-up" "${work}/fail-git" "${work}/fail-git-fetch" "${work}/fail-load" "${work}/fail-oidc" "${work}/vm-version" "$HOLD" "${work}/fail-final-rollback" "${work}/no-release-commit"
  mkdir -p "$calls"
}
# HOME is a temporary one, so the kept VM's run never writes the real known_hosts.
nightly() { HOME="${work}/home" bash "$script" "$@" >"${work}/out" 2>&1; }
mkdir -p "${work}/home/.ssh"
kept_vm() { touch "${work}/vm-exists" "${work}/vm-snapshot"; (umask 077 && printf 'admin@x\npw\nTOTP\n' >"$PORTIKUS_NIGHTLY_SIGNIN"); }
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
expect "a rehearsal VM without a ready snapshot is a skip that exits 0 and says why" \
  "[ $rc -eq 0 ] && grep -q 'skipped: portikus-rehearsal exists without a ready snapshot' '${work}/out'"
expect "a skip reads no release, makes no run, destroys nothing and records nothing" \
  "[ ! -e '${calls}/curl' ] && [ ! -e '${calls}/make' ] && [ -z \"\$(ls -A '${PORTIKUS_NIGHTLY_STATE}/runs')\" ] && [ ! -e '${PORTIKUS_NIGHTLY_STATE}/last-tested' ]"
expect "the skip is counted" "[ \"\$(cat '${PORTIKUS_NIGHTLY_STATE}/skips')\" = 1 ]"

reset
kept_vm
rm -f "$PORTIKUS_NIGHTLY_SIGNIN"
nightly
rc=$?
expect "the kept VM without its sign-in file is a skip that says why and touches nothing" \
  "[ $rc -eq 0 ] && grep -q 'skipped: the kept VM has no sign-in file' '${work}/out' && [ ! -e '${calls}/curl' ] && [ ! -e '${calls}/make' ] \
   && [ \"\$(cat '${PORTIKUS_NIGHTLY_STATE}/skips')\" = 1 ]"

reset
exec 8>>"$REHEARSAL_LOCK"
flock 8
nightly
rc=$?
exec 8>&-
expect "a run while the rehearsal lock is held is a skip" "[ $rc -eq 0 ] && grep -q 'skipped: the rehearsal lock' '${work}/out' && [ ! -e '${calls}/virsh' ] && [ ! -e '${calls}/curl' ]"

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
   && grep -q 'would run: smoke test' '${work}/out' && grep -q 'would run: security suite' '${work}/out' && grep -q 'would run: noisy-neighbour run' '${work}/out' \
   && grep -q 'would run: destroy the rehearsal VM' '${work}/out'"
expect "--dry-run changes nothing" \
  "[ ! -e '${PORTIKUS_NIGHTLY_STATE}' ] && [ ! -e '${calls}/make' ] && [ ! -e '${calls}/git' ] && [ ! -e '${calls}/gh' ]"
expect "--dry-run with no VM names the new VM and no rollback" \
  "grep -q 'on a new VM' '${work}/out' && ! grep -q rollback '${work}/out'"

reset
kept_vm
nightly --dry-run
rc=$?
expect "--dry-run with the kept VM names the rollback, the upgrade, the suites and the final rollback" \
  "[ $rc -eq 0 ] && grep -q 'testing 0.1.1999+g6d02cbc3 on the kept VM' '${work}/out' \
   && grep -q 'would run: roll the kept VM back to ready' '${work}/out' && grep -q 'would run: upgrade to the release' '${work}/out' \
   && grep -q 'would run: place the mock OIDC provider' '${work}/out' && grep -q 'would run: trust the mock LMS' '${work}/out' \
   && grep -q 'would run: smoke test' '${work}/out' && grep -q 'would run: security suite' '${work}/out' \
   && grep -q 'on every exit path; never destroy it or replace its snapshot' '${work}/out'"
expect "--dry-run with the kept VM names no create, install, snapshot or destroy" \
  "! grep -q -e 'create the rehearsal VM' -e 'apt install portikus' -e 'snapshot the VM' -e 'would run: destroy' '${work}/out'"
expect "--dry-run with the kept VM changes nothing" \
  "[ ! -e '${PORTIKUS_NIGHTLY_STATE}' ] && [ ! -e '${calls}/make' ] && [ ! -e '${calls}/git' ] && [ ! -e '${calls}/ssh' ]"

# ── The kept VM ─────────────────────────────────────────────────────

reset
kept_vm
nightly
rc=$?
# The targets the run made, in order; the address lookups are left out.
make_targets() { grep -v ' -s ' "${calls}/make" | sed -n 's/.*TOFU_ENV=rehearsal-libvirt \([a-z-]*\).*/\1/p' | tr '\n' ' '; }
expect "the kept VM: rollback, the mock OIDC provider, the mock LMS, the suites, and rollback again, in that order, and the run passes" \
  "[ $rc -eq 0 ] && [ \"\$(make_targets)\" = 'rehearsal-rollback rehearsal-oidc-mock lti-mock-register smoke-test security-test load-test rehearsal-rollback ' ]"
expect "the mock OIDC make runs under the run's own lock, so it does not wait on it" \
  "[ \"\$(cat '${calls}/oidc-env')\" = held=1 ]"
expect "the kept VM is never created, destroyed or snapshotted" \
  "! grep -q -e rehearsal-up -e rehearsal-destroy -e rehearsal-snapshot -e build-workspace-image '${calls}/make'"
expect "the kept VM is upgraded with the published package that the release's fetch-published-deb.sh checked" \
  "grep -q 'fetch .*/portikus.deb' '${calls}/fetch' && grep -q 'apt-get install -y --reinstall /tmp/portikus-nightly.deb' '${calls}/ssh' \
   && ! grep -q -e 'sources.list.d' -e 'debconf-set-selections' -e 'first-signin' '${calls}/ssh' '${calls}/scp'"
expect "the kept VM's smoke test uses a private copy of its sign-in file" \
  "grep -q 'smoke-test .*PORTIKUS_SMOKE_SIGNIN_FILE=.*/portikus-nightly\.[^/]*/admin-signin' '${calls}/make'"
expect "a passing kept-VM run records the version" \
  "[ \"\$(cat '${PORTIKUS_NIGHTLY_STATE}/last-tested')\" = 0.1.1999+g6d02cbc3 ]"

reset
kept_vm
touch "${work}/fail-upgrade"
nightly
rc=$?
expect "a failed upgrade on the kept VM skips the suites, rolls back, and destroys nothing" \
  "[ $rc -eq 1 ] && [ \"\$(make_targets)\" = 'rehearsal-rollback rehearsal-rollback ' ] && ! grep -q rehearsal-destroy '${calls}/make'"
expect "the failed upgrade is reported and records nothing" \
  "grep -q -- '- upgrade to the release' '${calls}/gh-body' && [ ! -e '${PORTIKUS_NIGHTLY_STATE}/last-tested' ]"

reset
kept_vm
touch "${work}/fail-oidc"
nightly
rc=$?
expect "a failed mock OIDC placement skips the mock LMS and the suites, rolls back, and is reported" \
  "[ $rc -eq 1 ] && [ \"\$(make_targets)\" = 'rehearsal-rollback rehearsal-oidc-mock rehearsal-rollback ' ] \
   && grep -q -- '- place the mock OIDC provider' '${calls}/gh-body' && [ ! -e '${PORTIKUS_NIGHTLY_STATE}/last-tested' ]"

reset
kept_vm
echo 0.1.2193+g84fb3051+upgrade >"${work}/vm-version"
nightly
rc=$?
expect "a snapshot newer than the release is a skip that names both versions and exits 0" \
  "[ $rc -eq 0 ] && grep -q 'not tested: the kept VM holds 0.1.2193+g84fb3051+upgrade, newer than the release 0.1.1999+g6d02cbc3' '${work}/out'"
expect "a snapshot newer than the release is never downgraded and runs no suite, but rolls back" \
  "[ \"\$(make_targets)\" = 'rehearsal-rollback rehearsal-rollback ' ] && ! grep -q 'apt-get install' '${calls}/ssh' && [ ! -e '${calls}/fetch' ]"
expect "a snapshot newer than the release reports nothing, records nothing and counts a skip" \
  "[ ! -e '${calls}/gh' ] && [ ! -e '${PORTIKUS_NIGHTLY_STATE}/last-tested' ] && [ \"\$(cat '${PORTIKUS_NIGHTLY_STATE}/skips')\" = 1 ]"

reset
kept_vm
echo 0.1.2193+g84fb3051+upgrade >"${work}/vm-version"
touch "${work}/fail-final-rollback"
nightly
rc=$?
expect "a skipped night whose final rollback fails is reported as a failure, not counted as a skip" \
  "[ $rc -eq 1 ] && grep -q -- '- roll the kept VM back to ready' '${calls}/gh-body' \
   && [ ! -e '${PORTIKUS_NIGHTLY_STATE}/skips' ] && [ ! -e '${PORTIKUS_NIGHTLY_STATE}/last-tested' ]"

reset
kept_vm
touch "${work}/fail-git"
nightly
rc=$?
expect "a kept-VM failure before the first rollback neither rolls back nor destroys" \
  "[ $rc -eq 1 ] && [ ! -e '${calls}/make' ]"

# ── A hold keeps the nightly off the kept VM ───────────────────────

reset
kept_vm
printf 'who: tester\nwhy: epic 86 smoke\n' >"$HOLD"
nightly
rc=$?
expect "a fresh hold makes the kept VM's run a skip that says who holds it and never rolls back" \
  "[ $rc -eq 0 ] && grep -q 'skipped: the rehearsal VM is held' '${work}/out' && grep -q 'epic 86 smoke' '${work}/out' \
   && [ ! -e '${calls}/make' ] && [ ! -e '${calls}/curl' ] && [ \"\$(cat '${PORTIKUS_NIGHTLY_STATE}/skips')\" = 1 ]"

reset
kept_vm
printf 'who: tester\n' >"$HOLD"
touch -d '13 hours ago' "$HOLD"
nightly
rc=$?
expect "a hold older than 12 hours is stale: logged, ignored, and the kept VM is tested" \
  "[ $rc -eq 0 ] && grep -q 'ignoring the stale hold' '${work}/out' && [ \"\$(make_targets)\" = 'rehearsal-rollback rehearsal-oidc-mock lti-mock-register smoke-test security-test load-test rehearsal-rollback ' ]"

reset
printf 'who: tester\n' >"$HOLD"
touch "${work}/fail-up"
nightly
rc=$?
expect "a hold does not change the run with no VM" "[ $rc -eq 1 ] && grep -q rehearsal-up '${calls}/make' && grep -q rehearsal-destroy '${calls}/make'"

# ── Failed runs ─────────────────────────────────────────────────────

reset
touch "${work}/fail-git"
nightly
rc=$?
expect "a failure before the VM exits 1 and destroys nothing" \
  "[ $rc -eq 1 ] && ! grep -q rehearsal-destroy '${calls}/make' 2>/dev/null && [ ! -e '${PORTIKUS_NIGHTLY_STATE}/last-tested' ]"
expect "with no open issue, it opens one labelled bug" \
  "grep -q 'gh issue create --repo toddawhittaker/portikus --label bug --title Scheduled rehearsal failed' '${calls}/gh'"
expect "the issue names the release and the step, and points to the run log without a path" \
  "grep -q '0.1.1999+g6d02cbc3' '${calls}/gh-body' && grep -q -- \"- fetch the checkout at the release's commit\" '${calls}/gh-body' \
   && grep -q 'run log on the rehearsal host' '${calls}/gh-body' && ! grep -q -e '${PORTIKUS_NIGHTLY_STATE}' -e secret-host-name '${calls}/gh-body' '${calls}/curl-stdin'"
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
expect "a run with no VM never rolls back" "! grep -q rehearsal-rollback '${calls}/make'"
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
rm -f "${work}/seq.steps"
STEPS_FAIL="|smoke|security|" sequence
expect "a failed smoke test and security suite still run the noisy-neighbour run, last" \
  "[ \"\$(tail -n 3 '${work}/seq.steps' | cut -c1-14)\" = \"\$(printf 'smoke test wit\nsecurity suite\nnoisy-neighbou')\" ]"
rm -f "${work}/seq.steps"
STEPS_FAIL="|snapshot|" sequence
expect "a failed install step runs no noisy-neighbour run" "! grep -q noisy '${work}/seq.steps'"

# ── The noisy-neighbour run ─────────────────────────────────────────

# With the real step runner and the fake make: the step is make load-test
# on the rehearsal VM, and a breach makes the step, so the night, fail.
noisy_step() {
  (
    # shellcheck source=/dev/null
    . "$script"
    RUN="${work}/noisy"
    rm -rf "$RUN"
    mkdir -p "$RUN"
    FAILED=()
    rc=0
    step "noisy-neighbour run (make load-test N=5)" noisy_neighbour || rc=$?
    echo "rc=${rc} failed=${FAILED[*]}"
  ) 2>/dev/null | tail -n 1
}
reset
result=$(noisy_step)
expect "the noisy-neighbour run is make load-test with four students and one abusive workspace on the rehearsal VM" \
  "[ '${result}' = 'rc=0 failed=' ] && grep -q 'TOFU_ENV=rehearsal-libvirt load-test N=5 PORTIKUS_PUBLIC_HOST=rehearsal.portikus.thewhittakers.org PORTIKUS_PUBLIC_PORT=443' '${calls}/make'"
expect "it runs the noisy phase in full and a shortened steady phase, with its results in the run directory" \
  "[ \"\$(cat '${calls}/load-env')\" = 'steady=300 noisy=600 mib=600 out=${work}/noisy' ]"
reset
touch "${work}/fail-load"
result=$(noisy_step)
expect "a breach of the noisy-neighbour limits fails its step" "[ '${result}' = 'rc=1 failed=noisy-neighbour run (make load-test N=5)' ]"
expect "the breached check is in the step's log" "grep -q 'FAIL  noisy sign-in max 6123' '${work}'/noisy/*noisy-neighbour*.log"

reset
mkdir -p "${PORTIKUS_NIGHTLY_STATE}/runs/r"
echo 0.1.1999+g6d02cbc3 >"${PORTIKUS_NIGHTLY_STATE}/runs/r/target.version"
printf 'PASS  noisy save max 830 (limit 5000)\nFAIL  noisy sign-in max 6123 (limit 5000)\n' >"${PORTIKUS_NIGHTLY_STATE}/runs/r/15-noisy-neighbour-run-make-load-test-N-5-.log"
(
  # shellcheck source=/dev/null
  . "$script"
  RUN="${PORTIKUS_NIGHTLY_STATE}/runs/r"
  VM_MADE=1
  FAILED=("noisy-neighbour run (make load-test N=5)")
  finish
) >"${work}/out" 2>&1
rc=$?
expect "a noisy-neighbour breach fails the night, names the step and the check, and records nothing" \
  "[ $rc -eq 1 ] && grep -q -- '- noisy-neighbour run (make load-test N=5)' '${calls}/gh-body' && grep -q -- '- noisy sign-in max 6123\$' '${calls}/gh-body' \
   && ! grep -q 'noisy save' '${calls}/gh-body' && grep -q rehearsal-destroy '${calls}/make' && [ ! -e '${PORTIKUS_NIGHTLY_STATE}/last-tested' ]"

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
expect "a run that installed another release than the one its checkout is for fails and records nothing" \
  "[ $rc -eq 1 ] && grep -q -- '- the installed release 0.1.2000+g11111111 is not the release under test 0.1.1999+g6d02cbc3' '${calls}/gh-body' \
   && [ ! -e '${PORTIKUS_NIGHTLY_STATE}/last-tested' ]"

reset
mkdir -p "${PORTIKUS_NIGHTLY_STATE}/runs/r"
echo 0.1.1999+g6d02cbc3 >"${PORTIKUS_NIGHTLY_STATE}/runs/r/installed.version"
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
expect "a passing run destroys the VM and records the release" \
  "[ $rc -eq 0 ] && grep -q rehearsal-destroy '${calls}/make' && [ \"\$(cat '${PORTIKUS_NIGHTLY_STATE}/last-tested')\" = 0.1.1999+g6d02cbc3 ] && [ ! -e '${calls}/gh' ] && [ ! -e '${calls}/curl-stdin' ]"

reset
(
  # shellcheck source=/dev/null
  . "$script"
  RUN="${work}/pin"
  IP=10.0.0.9
  mkdir -p "$RUN"
  install_package 0.1.1999+g6d02cbc3
) >"${work}/out" 2>&1
expect "a new VM installs exactly the release under test, not whatever apt finds newest" \
  "grep -q 'apt-get install -y portikus=0.1.1999+g6d02cbc3' '${calls}/ssh'"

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
expect "a suite failure is reported with its check label and records nothing" \
  "[ $rc -eq 1 ] && grep -q -- '- probe answers 500' '${calls}/gh-body' && grep -q rehearsal-destroy '${calls}/make' && [ ! -e '${PORTIKUS_NIGHTLY_STATE}/last-tested' ]"

# ── Reports reveal little ───────────────────────────────────────────

reset
mkdir -p "${PORTIKUS_NIGHTLY_STATE}/runs/r"
echo 0.1.1999+g6d02cbc3 >"${PORTIKUS_NIGHTLY_STATE}/runs/r/target.version"
printf '\033[1;31mFAIL\033[0m  POST /terminals returned no id: {"error":"boom-payload","path":"%s/x"} ```injected```\n' "$HOME" \
  >"${PORTIKUS_NIGHTLY_STATE}/runs/r/13-smoke-test.log"
printf 'FAIL  cross-user read (got: 500 secret-body-text)\nFAIL  reads %s/.ssh/id and ```fence``` on secret-host-name\n' "$HOME" \
  >"${PORTIKUS_NIGHTLY_STATE}/runs/r/14-security-suite.log"
(
  # shellcheck source=/dev/null
  . "$script"
  RUN="${PORTIKUS_NIGHTLY_STATE}/runs/r"
  FAILED=("smoke test with a Dex sign-in (make smoke-test)")
  finish
) >"${work}/out" 2>&1
expect "the report holds the release, the step and the check labels" \
  "grep -q '0.1.1999+g6d02cbc3' '${calls}/gh-body' && grep -q -- '- POST /terminals returned no id\$' '${calls}/gh-body' && grep -q -- '- cross-user read\$' '${calls}/gh-body'"
expect "no response body, backtick, host name or home path reaches the issue or Pushover" \
  "! grep -q -e boom-payload -e secret-body-text -e '\`' -e secret-host-name -e '${HOME}' -e '{' '${calls}/gh-body' '${calls}/curl-stdin'"
expect "Pushover gets the same short text" "grep -q -- 'Failed steps' '${calls}/curl-stdin' && grep -q -- 'cross-user read' '${calls}/curl-stdin'"
expect "the run log still holds the full lines" "grep -q boom-payload '${PORTIKUS_NIGHTLY_STATE}/runs/r/13-smoke-test.log'"

# ── The step runner ─────────────────────────────────────────────────

# prepare_checkout's git fetch fails, and every command after it would succeed,
# so a runner that judged a step by its last command would pass it.  The step
# must fail at the fetch, even when the caller tests it with "||".
reset
touch "${work}/fail-git-fetch"
real_step=$( (
  # shellcheck source=/dev/null
  . "$script"
  RUN="${work}/real"
  mkdir -p "$RUN"
  FAILED=()
  rc=0
  step "fetch the checkout" prepare_checkout 0.1.1999+g6d02cbc3 || rc=$?
  echo "rc=${rc} failed=${FAILED[*]}"
) 2>/dev/null | tail -n 1)
expect "a step whose middle command fails is reported as failed" \
  "[ '${real_step}' = 'rc=1 failed=fetch the checkout' ] && grep -q ' fetch ' '${calls}/git' && ! grep -q ' reset ' '${calls}/git'"
rm -f "${work}/fail-git-fetch"
real_step=$( (
  # shellcheck source=/dev/null
  . "$script"
  RUN="${work}/real2"
  mkdir -p "$RUN"
  FAILED=()
  rc=0
  step "fetch the checkout" prepare_checkout 0.1.1999+g6d02cbc3 || rc=$?
  echo "rc=${rc} failed=${FAILED[*]}"
) 2>/dev/null | tail -n 1)
expect "the same step passes when every command in it succeeds" "[ '${real_step}' = 'rc=0 failed=' ]"
touch "${work}/no-release-commit"
real_step=$( (
  # shellcheck source=/dev/null
  . "$script"
  RUN="${work}/real3"
  mkdir -p "$RUN"
  FAILED=()
  rc=0
  step "fetch the checkout" prepare_checkout 0.1.1999+g6d02cbc3 || rc=$?
  echo "rc=${rc} failed=${FAILED[*]}"
) 2>/dev/null | tail -n 1)
expect "a release whose commit is not in origin fails the checkout step rather than testing with main" \
  "[ '${real_step}' = 'rc=1 failed=fetch the checkout' ] && ! grep -q 'reset --hard --quiet origin/main' '${calls}/git'"

# ── The VM is this run's only when its create began from none ───────

reset
touch "${work}/fail-up"
(
  # shellcheck source=/dev/null
  . "$script"
  RUN="${work}/seq2"
  mkdir -p "$RUN"
  echo 0.1.1999+g6d02cbc3 >"${RUN}/target.version"
  # A VM appears while the checkout is prepared, before the create.
  # shellcheck disable=SC2329  # the step stub below calls it
  prepare_checkout() { touch "${work}/vm-exists"; }
  # shellcheck disable=SC2329
  step() { case "$2" in prepare_checkout) prepare_checkout ;; *) echo "$2" >>"${work}/seq2.steps" ;; esac; }
  run_steps 0.1.1999+g6d02cbc3
  echo "skipped=${SKIPPED} created=${CREATE_FROM_EMPTY}${VM_MADE}" >"${work}/seq2.result"
)
expect "a VM that appears before the create is a skip, never created or destroyed" \
  "grep -q 'skipped=a rehearsal VM exists created=\$' '${work}/seq2.result' && ! grep -q create_vm '${work}/seq2.steps' && [ ! -e '${calls}/make' ]"

finish_in() { # VAR=VALUE... -- the end of a run that passed, with the given ownership
  reset
  mkdir -p "${PORTIKUS_NIGHTLY_STATE}/runs/r"
  echo 0.1.1999+g6d02cbc3 >"${PORTIKUS_NIGHTLY_STATE}/runs/r/target.version"
  (
    # shellcheck source=/dev/null
    . "$script"
    RUN="${PORTIKUS_NIGHTLY_STATE}/runs/r"
    local kv
    for kv in "$@"; do printf -v "${kv%%=*}" '%s' "${kv#*=}"; done
    true
    finish
  ) >"${work}/out" 2>&1
}
finish_in CREATE_FROM_EMPTY=1
expect "a create that began from no VM is destroyed even though it never finished" "grep -q rehearsal-destroy '${calls}/make'"
finish_in VM_MADE=
expect "a run that never began a create destroys nothing" "[ ! -e '${calls}/make' ]"

# ── Skips are counted ───────────────────────────────────────────────

reset
touch "${work}/vm-exists"
nightly; nightly
expect "two skips in a row send no notice" "[ ! -e '${calls}/pushover' ] && [ \"\$(cat '${PORTIKUS_NIGHTLY_STATE}/skips')\" = 2 ]"
nightly
expect "the third skip in a row sends one notice" "[ \$(wc -l <'${calls}/pushover') -eq 1 ] && grep -q 'skipped 3 nights in a row' '${calls}/curl-stdin' && [ ! -e '${calls}/gh' ]"
nightly
expect "a fourth skip sends no further notice" "[ \$(wc -l <'${calls}/pushover') -eq 1 ]"
rm -f "${work}/vm-exists"
touch "${work}/fail-git"
nightly
expect "a run that does not skip starts the count again" "[ ! -e '${PORTIKUS_NIGHTLY_STATE}/skips' ]"
rm -f "${work}/fail-git"
touch "${work}/vm-exists"
mkdir -p "$calls"
rm -f "${calls}/pushover"
nightly; nightly
expect "after the reset, two more skips send nothing" "[ ! -e '${calls}/pushover' ]"
exec 8>>"$REHEARSAL_LOCK"
flock 8
nightly
exec 8>&-
expect "a lock-held skip counts toward the third" "[ \$(wc -l <'${calls}/pushover') -eq 1 ]"
rm -f "${work}/vm-exists"

# ── make rehearsal-up and rehearsal-destroy share the lock ──────────

root="$(cd "${here}/../.." && pwd)"
exec 7>>"$REHEARSAL_LOCK"
flock 7
for target in rehearsal-up rehearsal-destroy; do
  (cd "$root" && PATH="$real_path" make REHEARSAL_LOCK="$REHEARSAL_LOCK" REHEARSAL_LOCK_WAIT=1 "$target") >"${work}/make-out" 2>&1
  rc=$?
  expect "make ${target} waits on the lock and then says who holds it" \
    "[ $rc -ne 0 ] && grep -q 'rehearsal lock ${REHEARSAL_LOCK} is still held after 1 seconds' '${work}/make-out'"
done
exec 7>&-
(cd "$root" && PATH="$real_path" REHEARSAL_LOCK_HELD=1 make -n REHEARSAL_LOCK="$REHEARSAL_LOCK" rehearsal-destroy) >"${work}/make-out" 2>&1
rc=$?
expect "the scheduled run's makes do not wait on the lock it holds" "[ $rc -eq 0 ] && grep -q 'tofu destroy' '${work}/make-out'"

rm -f "$HOLD"
(cd "$root" && PATH="$real_path" make --no-print-directory REHEARSAL_LOCK="$REHEARSAL_LOCK" rehearsal-hold WHY='epic 86 smoke') >"${work}/make-out" 2>&1
rc=$?
expect "make rehearsal-hold writes the hold next to the lock, with who, why and when" \
  "[ $rc -eq 0 ] && grep -q '^who: ' '$HOLD' && grep -q '^why: epic 86 smoke\$' '$HOLD' && grep -q '^since: ' '$HOLD'"
(cd "$root" && PATH="$real_path" make --no-print-directory REHEARSAL_LOCK="$REHEARSAL_LOCK" rehearsal-hold) >"${work}/make-out" 2>&1
rc=$?
expect "make rehearsal-hold needs WHY" "[ $rc -ne 0 ] && grep -q 'WHY' '${work}/make-out'"
(cd "$root" && PATH="$real_path" make --no-print-directory REHEARSAL_LOCK="$REHEARSAL_LOCK" rehearsal-release) >"${work}/make-out" 2>&1
rc=$?
expect "make rehearsal-release removes the hold" "[ $rc -eq 0 ] && [ ! -e '$HOLD' ]"
(cd "$root" && PATH="$real_path" make --no-print-directory REHEARSAL_LOCK="$REHEARSAL_LOCK" rehearsal-release) >"${work}/make-out" 2>&1
expect "make rehearsal-release with no hold succeeds, so a failure path can always run it" "[ \$? -eq 0 ]"

echo
echo "${pass} passed, ${fail} failed"
[ "$fail" -eq 0 ]
