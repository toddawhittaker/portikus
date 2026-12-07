#!/usr/bin/env bash
# Checks the daily Incus release check script (docs/SPEC.md section 24.4):
# it writes the installed and candidate versions from `apt-cache policy
# incus`, and removes the status file when it cannot read them, so the worker
# never acts on an old result. Runs the real script with a fake apt-cache.
# Usage: packaging/tests/incus-check-test.sh
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
script="$repo_root/packaging/incus/incus-check"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
failures=0

fail() {
	echo "incus-check: $1" >&2
	failures=$((failures + 1))
}

mkdir "$work/bin" "$work/state"
cat >"$work/bin/apt-cache" <<'SH'
#!/bin/sh
[ "$1 $2" = "policy incus" ] || exit 2
[ -z "${FAKE_APT_FAIL:-}" ] || exit 100
cat "$FAKE_APT_POLICY"
SH
chmod +x "$work/bin/apt-cache"

run() { # POLICY-TEXT; prints the script's exit status
	printf '%s\n' "$1" >"$work/policy"
	local status=0
	PATH="$work/bin:$PATH" FAKE_APT_POLICY="$work/policy" INCUS_STATUS_DIR="$work/state" \
		"$script" 2>/dev/null || status=$?
	echo "$status"
}

newer='incus:
  Installed: 1:6.9-ubuntu24.04-202411
  Candidate: 1:6.10-ubuntu24.04-202412
  Version table:
 *** 1:6.9-ubuntu24.04-202411 500'
[ "$(run "$newer")" = 0 ] || fail "a readable policy did not succeed"
want='{"installed":"1:6.9-ubuntu24.04-202411","candidate":"1:6.10-ubuntu24.04-202412"}'
[ "$(cat "$work/state/status.json")" = "$want" ] || fail "status.json is not the installed and candidate versions"
[ ! -e "$work/state/status.json.new" ] || fail "the temporary file was left behind"

same='incus:
  Installed: 1:6.10-ubuntu24.04-202412
  Candidate: 1:6.10-ubuntu24.04-202412'
[ "$(run "$same")" = 0 ] || fail "matching versions did not succeed"
grep -q '"installed":"1:6.10-ubuntu24.04-202412","candidate":"1:6.10-ubuntu24.04-202412"' "$work/state/status.json" \
	|| fail "matching versions were not written, so the worker could not reset"

for bad in 'incus:
  Installed: (none)
  Candidate: 1:6.10-1' 'incus:
  Installed: 1:6.9-1
  Candidate: (none)' 'incus:
  Installed: 1:6.9-1
  Candidate: 6.10"}' 'N: Unable to locate package incus' ''; do
	echo old >"$work/state/status.json"
	[ "$(run "$bad")" = 1 ] || fail "an unreadable policy did not fail: $bad"
	[ ! -e "$work/state/status.json" ] || fail "an unreadable policy left the old status.json: $bad"
done

echo old >"$work/state/status.json"
status=0
PATH="$work/bin:$PATH" FAKE_APT_FAIL=1 FAKE_APT_POLICY="$work/policy" INCUS_STATUS_DIR="$work/state" "$script" 2>/dev/null || status=$?
[ "$status" = 1 ] || fail "a failing apt-cache did not fail the check"
[ ! -e "$work/state/status.json" ] || fail "a failing apt-cache left the old status.json"

# The status folder must not be the one make configure-vm syncs
# workspace.sh into, or a packaged host looks like a configure-vm host.
grep -q 'INCUS_STATUS_DIR:-/var/lib/portikus/incus-check}' "$script" ||
	fail "the default status folder is not /var/lib/portikus/incus-check"
unit="$repo_root/packaging/systemd/portikus-incus-check.service"
grep -q '^ConditionPathIsDirectory=/var/lib/portikus/incus-check$' "$unit" ||
	fail "the unit does not require /var/lib/portikus/incus-check"
! grep -q '/var/lib/portikus/incus\b[^-]' "$unit" ||
	fail "the unit names /var/lib/portikus/incus"

[ "$failures" = 0 ] || exit 1
echo "incus-check: ok"
