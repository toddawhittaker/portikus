#!/usr/bin/env bash
# Checks the shaping status writer with a fake tc and a fake rebuild, no VM
# (SPEC.md section 23.6):
#   - a configured class reads as its rate and its queue's counts, and a
#     blank one as null;
#   - a configured class with no queue (the uplink was re-created and its
#     qdiscs wiped) runs the rebuild once, says so, and reads the rebuilt
#     classes, so shaping that is set up never shows as off;
#   - nothing configured, or the tree in place, never runs the rebuild;
#   - a rebuild that fails still writes the status, with the class null.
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
# The rebuild logs that it ran and, unless told to fail, puts the tree back.
cat >"${work}/bin/rebuild" <<'EOF'
#!/bin/bash
echo rebuild >>"$FAKE_DIR/calls"
[ -z "${FAKE_REBUILD_FAILS:-}" ] || exit 1
cp "$FAKE_DIR/tree" "$FAKE_DIR/qdiscs"
EOF
chmod +x "${work}/bin/"*

tree='[{"kind":"htb","handle":"1:","bytes":900,"drops":0},
 {"kind":"fq_codel","handle":"10:","parent":"1:10","bytes":300,"drops":1},
 {"kind":"cake","handle":"20:","parent":"1:20","bytes":500,"drops":2},
 {"kind":"fq_codel","handle":"30:","parent":"1:30","bytes":100,"drops":0}]'
wiped='[{"kind":"fq_codel","handle":"0:","bytes":7,"drops":0}]'
echo "$tree" >"${work}/tree"

# run TUNNEL WORKSPACE QDISCS -- one status run; the status is in $status.
run() {
  printf 'UPLINK=eth9\nTUNNEL_MBIT=%s\nWORKSPACE_MBIT=%s\n' "$1" "$2" >"${work}/env"
  echo "$3" >"${work}/qdiscs"
  : >"${work}/calls"
  PATH="${work}/bin:${PATH}" PORTIKUS_SHAPING_ENV="${work}/env" \
    PORTIKUS_SHAPING_STATUS="${work}/status.json" PORTIKUS_SHAPING_REBUILD="${work}/bin/rebuild" \
    bash "${repo}/infra/ansible/roles/firewall/files/portikus-shaping-status" 2>"${work}/err"
  code=$?
  status=$(jq -c .classes "${work}/status.json" 2>/dev/null)
}
rebuilds() { grep -c rebuild "${work}/calls"; }

run 90 50 "$tree"
expect "with the tree in place, both classes read as their rates and counts" \
  "[ '$status' = '{\"tunnel\":{\"rateMbit\":90,\"sentBytes\":300,\"drops\":1},\"workspaces\":{\"rateMbit\":50,\"sentBytes\":500,\"drops\":2}}' ]"
expect "and nothing is rebuilt" "[ \$(rebuilds) = 0 ]"

run "" "" "$wiped"
expect "with nothing configured, both classes are null" "[ '$status' = '{\"tunnel\":null,\"workspaces\":null}' ]"
expect "and nothing is rebuilt" "[ \$(rebuilds) = 0 ]"

run "" 50 "$wiped"
expect "a configured class with no queue rebuilds the tree once" "[ \$(rebuilds) = 1 ]"
expect "and says so" "grep -q 'rebuilding the tree' '${work}/err'"
expect "and reads the rebuilt class, not off" \
  "[ '$status' = '{\"tunnel\":null,\"workspaces\":{\"rateMbit\":50,\"sentBytes\":500,\"drops\":2}}' ]"

run 90 "" "$wiped"
expect "a missing tunnel class rebuilds the tree too" "[ \$(rebuilds) = 1 ]"
expect "and the tunnel class reads its rate after the rebuild" \
  "[ '$status' = '{\"tunnel\":{\"rateMbit\":90,\"sentBytes\":300,\"drops\":1},\"workspaces\":null}' ]"

FAKE_REBUILD_FAILS=1 run 90 50 "$wiped"
expect "a failed rebuild still writes the status" "[ '$code' = 0 ] && [ '$status' = '{\"tunnel\":null,\"workspaces\":null}' ]"
expect "and says the rebuild failed" "grep -q 'rebuilding the shaping tree failed' '${work}/err'"
expect "the status file is readable by all and holds no address" \
  "[ \"\$(stat -c %a '${work}/status.json')\" = 644 ] && ! grep -qE '[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+' '${work}/status.json'"

echo ""
echo "--- shaping status: ${pass} passed, ${fail} failed ---"
[ "$fail" -eq 0 ]
