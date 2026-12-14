#!/usr/bin/env bash
# Checks the shaping status writer with a fake tc and a fake systemctl, no VM
# (SPEC.md section 23.6):
#   - a configured class reads as its rate and its queue's counts, and a
#     blank one as null;
#   - a configured class with no queue (the uplink was re-created and its
#     qdiscs wiped) restarts the shaping unit once, says so, and reads the
#     rebuilt classes, so shaping that is set up never shows as off;
#   - nothing configured, or the tree in place, never restarts it;
#   - a unit that is not active (stopped on purpose, or failed) is never
#     restarted, so a deliberate stop holds and a failing rebuild is not
#     retried every minute;
#   - a restart that fails still writes the status, with the class null, and
#     the next run, with the unit now failed, does not restart again.
#
# Usage: ./infra/tests/shaping-status-test.sh
# shellcheck disable=SC2154  # pass and fail come from lib.sh
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "${here}/../.." && pwd)"
# shellcheck source=/dev/null
. "${here}/lib.sh"
expect() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT
mkdir -p "${work}/bin"
export FAKE_DIR="$work"

# tc prints the uplink's qdiscs from a file, as `tc -s -j qdisc show` does.
cat >"${work}/bin/tc" <<'EOF'
#!/bin/bash
cat "$FAKE_DIR/qdiscs"
EOF
# systemctl answers is-active from the unit's state file.  A restart is
# logged and, unless told to fail, puts the tree back; a failed one leaves
# the unit failed, as systemd does.
cat >"${work}/bin/systemctl" <<'EOF'
#!/bin/bash
[ "$3" = portikus-traffic-shaping ] || [ "$2" = portikus-traffic-shaping ] || exit 9
case "$1" in
  is-active) [ "$(cat "$FAKE_DIR/unit")" = active ] ;;
  restart)
    echo restart >>"$FAKE_DIR/calls"
    if [ -n "${FAKE_RESTART_FAILS:-}" ]; then echo failed >"$FAKE_DIR/unit"; exit 1; fi
    cp "$FAKE_DIR/tree" "$FAKE_DIR/qdiscs"
    ;;
  *) exit 9 ;;
esac
EOF
chmod +x "${work}/bin/"*

tree='[{"kind":"htb","handle":"1:","bytes":900,"drops":0},
 {"kind":"fq_codel","handle":"10:","parent":"1:10","bytes":300,"drops":1},
 {"kind":"cake","handle":"20:","parent":"1:20","bytes":500,"drops":2},
 {"kind":"fq_codel","handle":"30:","parent":"1:30","bytes":100,"drops":0}]'
wiped='[{"kind":"fq_codel","handle":"0:","bytes":7,"drops":0}]'
echo "$tree" >"${work}/tree"

# run TUNNEL WORKSPACE QDISCS -- one status run; the unit is active unless
# $UNIT says otherwise (and stays as a failed restart leaves it); the status
# is in $status.
echo active >"${work}/unit"
run() {
  printf 'UPLINK=eth9\nTUNNEL_MBIT=%s\nWORKSPACE_MBIT=%s\n' "$1" "$2" >"${work}/env"
  echo "$3" >"${work}/qdiscs"
  : >"${work}/calls"
  [ -z "${UNIT:-}" ] || echo "$UNIT" >"${work}/unit"
  PATH="${work}/bin:${PATH}" PORTIKUS_SHAPING_ENV="${work}/env" \
    PORTIKUS_SHAPING_STATUS="${work}/status.json" \
    bash "${repo}/infra/ansible/roles/firewall/files/portikus-shaping-status" 2>"${work}/err"
  code=$?
  status=$(jq -c .classes "${work}/status.json" 2>/dev/null)
}
restarts() { grep -c restart "${work}/calls"; }

run 90 50 "$tree"
expect "with the tree in place, both classes read as their rates and counts" \
  "[ '$status' = '{\"tunnel\":{\"rateMbit\":90,\"sentBytes\":300,\"drops\":1},\"workspaces\":{\"rateMbit\":50,\"sentBytes\":500,\"drops\":2}}' ]"
expect "and nothing is restarted" "[ \$(restarts) = 0 ]"

run "" "" "$wiped"
expect "with nothing configured, both classes are null" "[ '$status' = '{\"tunnel\":null,\"workspaces\":null}' ]"
expect "and nothing is restarted" "[ \$(restarts) = 0 ]"

run "" 50 "$wiped"
expect "a configured class with no queue restarts the shaping unit once" "[ \$(restarts) = 1 ]"
expect "and says so" "grep -q 'restarting portikus-traffic-shaping' '${work}/err'"
expect "and reads the rebuilt class, not off" \
  "[ '$status' = '{\"tunnel\":null,\"workspaces\":{\"rateMbit\":50,\"sentBytes\":500,\"drops\":2}}' ]"

run 90 "" "$wiped"
expect "a missing tunnel class restarts the unit too" "[ \$(restarts) = 1 ]"
expect "and the tunnel class reads its rate after the restart" \
  "[ '$status' = '{\"tunnel\":{\"rateMbit\":90,\"sentBytes\":300,\"drops\":1},\"workspaces\":null}' ]"

UNIT=inactive run 90 50 "$wiped"
expect "a unit stopped on purpose is not restarted" "[ \$(restarts) = 0 ]"
expect "and the status is still written, with the classes null" \
  "[ '$code' = 0 ] && [ '$status' = '{\"tunnel\":null,\"workspaces\":null}' ]"
expect "and the log says the unit was left alone" "grep -q 'is not active; leaving it' '${work}/err'"

FAKE_RESTART_FAILS=1 UNIT=active run 90 50 "$wiped"
expect "a failed restart still writes the status" "[ '$code' = 0 ] && [ '$status' = '{\"tunnel\":null,\"workspaces\":null}' ]"
expect "and says the restart failed" "grep -q 'restarting portikus-traffic-shaping failed' '${work}/err'"
expect "after one restart attempt" "[ \$(restarts) = 1 ]"

UNIT='' run 90 50 "$wiped"
expect "the next run, with the unit now failed, does not restart it again" "[ \$(restarts) = 0 ]"
expect "and still writes the status" "[ '$code' = 0 ] && [ '$status' = '{\"tunnel\":null,\"workspaces\":null}' ]"
expect "the status file is readable by all and holds no address" \
  "[ \"\$(stat -c %a '${work}/status.json')\" = 644 ] && ! grep -qE '[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+' '${work}/status.json'"

echo ""
echo "--- shaping status: ${pass} passed, ${fail} failed ---"
[ "$fail" -eq 0 ]
