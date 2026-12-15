#!/usr/bin/env bash
# Checks that an upgrade stops a running worker, instead of restarting it, when
# its database grants could not be applied, and restarts it when they could
# (docs/SPEC.md sections 21.12 and 24.9). Runs postinst's apply_worker_grants
# and restart_worker with a stubbed psql, runuser, getent and systemctl.
# Usage: packaging/tests/worker-grants-test.sh [POSTINST]
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
postinst="${1:-$repo_root/packaging/scripts/postinst}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
failures=0

fail() {
	echo "worker-grants: $1" >&2
	failures=$((failures + 1))
}

mkdir "$work/bin"
# psql answers the role lookup from ROLE_LOOKUP (a status, and the row it prints) and runs
# the grants file as GRANTS_STATUS says.
cat >"$work/bin/psql" <<'SH'
#!/bin/sh
case "$*" in
	*pg_roles*) [ "$LOOKUP_STATUS" = 0 ] || exit 2; printf '%s\n' "$ROLE_ROW" ;;
	*) cat >/dev/null; exit "$GRANTS_STATUS" ;;
esac
SH
chmod 0755 "$work/bin/psql"

{
	cat <<SH
WORKER_GRANTS="$work/worker-grants.sql"
getent() { return 0; }
runuser() { shift 3; "\$@"; }
systemctl() { echo "systemctl \$*" >>"\$CALLS"; [ "\$1 \${STOP_FAILS:-0}" != "stop 1" ]; }
SH
	sed -n '/^apply_worker_grants() {/,/^}/p' "$postinst"
	sed -n '/^restart_worker() {/,/^}/p' "$postinst"
	sed -n '/^restart_unit() {/,/^}/p' "$postinst"
	cat <<'SH'
grants=0
apply_worker_grants || grants=$?
restart_worker "$grants"
exit "$grants"
SH
} >"$work/run.sh"
grep -q '^apply_worker_grants() {' "$work/run.sh" || fail "postinst has no apply_worker_grants"
grep -q '^restart_worker() {' "$work/run.sh" || fail "postinst has no restart_worker"
: >"$work/worker-grants.sql"

# run_case NAME CONFIGURED RUNNING LOOKUP_STATUS ROLE_ROW GRANTS_STATUS -- sets status, calls, err
run_case() {
	CALLS="$work/calls" && : >"$CALLS"
	set +e
	err=$(PATH="$work/bin:$PATH" CALLS="$CALLS" STOP_FAILS="${STOP_FAILS:-0}" configured="$2" running="$3" LOOKUP_STATUS="$4" ROLE_ROW="$5" \
		GRANTS_STATUS="$6" bash "$work/run.sh" 2>&1 >/dev/null)
	status=$?
	set -e
	calls=$(cat "$CALLS")
}

expect() { # NAME STATUS CALLS
	[ "$status" = "$2" ] || fail "$1: exit status $status, not $2"
	[ "$calls" = "$3" ] || fail "$1: systemctl calls were '$calls', not '$3'"
}

worker=portikus-worker.service
restart="systemctl restart $worker"
stop="systemctl stop $worker"

run_case "grants fail" true " $worker " 0 1 1
expect "grants fail" 1 "$stop"
grep -q 'sudo portikus setup' <<<"$err" || fail "grants fail: no word to run setup: $err"

run_case "grants apply" true " $worker " 0 1 0
expect "grants apply" 0 "$restart"

run_case "first install, no role" true " $worker " 0 "" 1
expect "first install" 0 "$restart"

run_case "lookup fails, configured" true " $worker " 1 "" 0
expect "lookup fails" 1 "$stop"

run_case "lookup fails, not configured" false " $worker " 1 "" 0
expect "lookup fails unconfigured" 0 "$restart"

STOP_FAILS=1 run_case "grants fail, stop fails" true " $worker " 0 1 1
expect "stop fails" 1 "$stop"
grep -q 'could not stop the worker' <<<"$err" || fail "stop fails: no warning that the worker may keep its privileges: $err"

run_case "grants fail, worker not running" true " " 0 1 1
expect "worker not running" 1 ""

[ "$failures" = 0 ] || exit 1
echo "worker-grants: ok"
