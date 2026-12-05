#!/usr/bin/env bash
# The load test's target guard and its one-time production override
# (SPEC.md 25.2, 30), with SSH and psql replaced by fakes: no VM.
#
#   - without the override it refuses every target but the rehearsal VM,
#     before it opens any SSH connection;
#   - the override must name the target's own address;
#   - with it, an empty production server is accepted once: the run records
#     itself on the server, and a second run finds the record and is refused;
#   - the claim never overwrites a record, so two racing runs get one claim;
#   - a server that holds any workspace is refused, and records nothing;
#   - the record gains the driver's result at the end;
#   - N must leave one abusive workspace and at least one student.
#
# Usage: ./infra/tests/load-test-override-test.sh
# shellcheck disable=SC2154  # pass and fail come from lib.sh
# shellcheck disable=SC2034,SC2317,SC2329  # the sourced script reads these variables and calls the fakes
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
script="${here}/load-test.sh"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

# shellcheck source=/dev/null
. "${here}/lib.sh"
expect() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

# A fake ssh on PATH logs any connection the script itself opens.
mkdir -p "${work}/bin"
cat >"${work}/bin/ssh" <<EOF
#!/usr/bin/env bash
echo "ssh \$*" >>"${work}/ssh-calls"
exit 255
EOF
# sudo on the fake target runs the command as this user.
cat >"${work}/bin/sudo" <<'EOF'
#!/usr/bin/env bash
exec "$@"
EOF
chmod +x "${work}/bin/ssh" "${work}/bin/sudo"
export PATH="${work}/bin:${PATH}"
export TMPDIR="$work"

# run_guard VM [ENV=VALUE...] -- check_target, then claim on acceptance, in a
# subshell that sources the script with the target faked: SSH runs locally
# and psql answers the workspace count in ${work}/workspaces.
run_guard() {
  local vm="$1"
  shift
  (
    for kv in "$@"; do export "${kv?}"; done
    # shellcheck source=/dev/null
    . "$script" "$vm" 25
    PRODUCTION_RECORD="${work}/record"
    ssh_vm() { bash -c "$*"; }
    ssh_vm_stdin() { bash -c "$*"; }
    psql_vm() { echo "$1" >>"${work}/sql"; cat "${work}/workspaces"; }
    check_target || exit 1
    echo "kind=${TARGET_KIND}"
    [ "$TARGET_KIND" != production ] || claim_production_run 0.1.2000+gabcdef12 || exit 1
  ) >"${work}/out" 2>&1
}
reset() { rm -f "${work}/record" "${work}/sql" "${work}/ssh-calls"; echo 0 >"${work}/workspaces"; }

# ── Without the override ────────────────────────────────────────────

reset
run_guard 10.20.30.30
rc=$?
expect "without the override, a server that is not the rehearsal VM is refused" \
  "[ $rc -ne 0 ] && grep -q 'is not the rehearsal VM' '${work}/out' && grep -q PORTIKUS_LOAD_PRODUCTION_ONCE '${work}/out'"
expect "that refusal reads nothing on the server and records nothing" "[ ! -e '${work}/sql' ] && [ ! -e '${work}/record' ]"

reset
run_guard 192.168.122.50 PORTIKUS_REHEARSAL_VM_IP=192.168.122.50
expect "the rehearsal VM is accepted without the override, and records nothing" \
  "grep -q kind=rehearsal '${work}/out' && [ ! -e '${work}/record' ] && [ ! -e '${work}/sql' ]"

reset
run_guard 10.20.30.30 PORTIKUS_REHEARSAL_VM_IP=192.168.122.50
rc=$?
expect "a rehearsal VM address in the state does not admit another server" "[ $rc -ne 0 ] && grep -q 'is not the rehearsal VM' '${work}/out'"

# The whole script, as an operator runs it: refused before any connection.
reset
PORTIKUS_REHEARSAL_VM_IP=192.168.122.50 bash "$script" 10.20.30.30 25 >"${work}/out" 2>&1
rc=$?
expect "the script exits 1 for the production server without the override, before any SSH" \
  "[ $rc -eq 1 ] && grep -q 'is not the rehearsal VM' '${work}/out' && [ ! -e '${work}/ssh-calls' ]"

# ── With the override ───────────────────────────────────────────────

reset
run_guard 10.20.30.30 PORTIKUS_LOAD_PRODUCTION_ONCE=10.20.30.31
rc=$?
expect "an override naming another address is refused" \
  "[ $rc -ne 0 ] && grep -q 'names 10.20.30.31, not 10.20.30.30' '${work}/out' && [ ! -e '${work}/record' ]"

reset
run_guard 10.20.30.30 PORTIKUS_LOAD_PRODUCTION_ONCE=10.20.30.30
rc=$?
expect "with the override, the empty production server is accepted" "[ $rc -eq 0 ] && grep -q kind=production '${work}/out'"
expect "the emptiness check counts every workspace but the load test's own" \
  "grep -q \"oidc_issuer IS DISTINCT FROM 'urn:portikus:loadtest'\" '${work}/sql'"
expect "the run is recorded on the server with its date, run, N and package" \
  "grep -Eq '^started [0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z run [0-9]+ N=25 package 0.1.2000\\+gabcdef12\$' '${work}/record'"

first=$(cat "${work}/record")
run_guard 10.20.30.30 PORTIKUS_LOAD_PRODUCTION_ONCE=10.20.30.30
rc=$?
expect "a second run with the override finds the record and is refused" \
  "[ $rc -ne 0 ] && grep -q 'was already used' '${work}/out' && grep -q 'started ' '${work}/out'"
expect "the refusal leaves the record as it was" "[ \"\$(cat '${work}/record')\" = \"\$first\" ]"

# Two runs that both passed the check: the second claim must not overwrite.
(
  # shellcheck source=/dev/null
  . "$script" 10.20.30.30 25
  PRODUCTION_RECORD="${work}/record"
  ssh_vm_stdin() { bash -c "$*"; }
  claim_production_run 0.1.2001+g00000000
) >"${work}/out" 2>&1
rc=$?
expect "a racing second claim fails and keeps the first record" \
  "[ $rc -ne 0 ] && grep -q 'could not record the production run' '${work}/out' && [ \"\$(cat '${work}/record')\" = \"\$first\" ]"

(
  # shellcheck source=/dev/null
  . "$script" 10.20.30.30 25
  PRODUCTION_RECORD="${work}/record"
  TARGET_KIND=production
  ssh_vm_stdin() { bash -c "$*"; }
  record_production_result 1
)
expect "the record gains the driver's result at the end" \
  "[ \$(wc -l <'${work}/record') -eq 2 ] && grep -Eq '^finished .*Z driver status 1\$' '${work}/record'"

reset
echo 3 >"${work}/workspaces"
run_guard 10.20.30.30 PORTIKUS_LOAD_PRODUCTION_ONCE=10.20.30.30
rc=$?
expect "a production server that holds workspaces is refused and records nothing" \
  "[ $rc -ne 0 ] && grep -q 'holds 3 workspace(s)' '${work}/out' && [ ! -e '${work}/record' ]"

reset
: >"${work}/workspaces"
run_guard 10.20.30.30 PORTIKUS_LOAD_PRODUCTION_ONCE=10.20.30.30
rc=$?
expect "an unreadable workspace count is refused, not taken as empty" "[ $rc -ne 0 ] && [ ! -e '${work}/record' ]"

# ── N ───────────────────────────────────────────────────────────────

for n in 1 0 x; do
  PORTIKUS_REHEARSAL_VM_IP=10.0.0.1 bash "$script" 10.0.0.1 "$n" >"${work}/out" 2>&1
  rc=$?
  expect "N=${n} is refused: one abusive workspace needs a student beside it" "[ $rc -eq 2 ] && grep -q 'at least 2' '${work}/out'"
done

echo
echo "${pass} passed, ${fail} failed"
[ "$fail" -eq 0 ]
