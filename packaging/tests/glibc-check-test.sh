#!/usr/bin/env bash
# Checks that scripts/check-glibc.sh passes a tree whose ELF files need no
# glibc newer than Debian 13's, and fails one with a file that needs more:
# the workspace agent's pty.node built on a newer glibc stops every
# workspace agent on a trixie workspace (#2866).
# Usage: packaging/tests/glibc-check-test.sh
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
check="$root/scripts/check-glibc.sh"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
failures=0

expect() {
	local want="$1" name="$2" rc=0
	bash "$check" "$work/tree" >"$work/out" 2>&1 || rc=$?
	if { [ "$want" = pass ] && [ "$rc" -ne 0 ]; } || { [ "$want" = fail ] && [ "$rc" -eq 0 ]; }; then
		echo "FAIL: ${name} (exit ${rc})"
		cat "$work/out"
		failures=$((failures + 1))
	else
		echo "ok: ${name}"
	fi
}

# A real ELF file from this host, and a copy whose newest GLIBC_ version
# name is rewritten to GLIBC_2.42, as objdump then reports it.
host_elf="$(type -P true)"
newest="$(objdump -T "$host_elf" | grep -o 'GLIBC_2\.[0-9][0-9]' | sort -V -u | tail -n 1)"
fresh_tree() {
	rm -rf "$work/tree"
	mkdir -p "$work/tree/lib/build/Release"
	echo 'module.exports = 1;' >"$work/tree/lib/index.js"
	cp "$host_elf" "$work/tree/lib/build/Release/ok.node"
}

fresh_tree
expect pass "a tree whose ELF files need ${newest} or older passes"

fresh_tree
sed "s/${newest}/GLIBC_2.42/" "$host_elf" >"$work/tree/lib/build/Release/pty.node"
expect fail "a native module that needs GLIBC_2.42 fails"
if [ "$failures" -eq 0 ] && ! grep -q 'pty.node' "$work/out"; then
	echo "FAIL: the failure does not name pty.node"
	cat "$work/out"
	failures=$((failures + 1))
fi

fresh_tree
sed "s/${newest}/GLIBC_2.41/" "$host_elf" >"$work/tree/lib/build/Release/edge.node"
expect pass "a native module that needs exactly GLIBC_2.41 passes"

if [ "$failures" -ne 0 ]; then
	echo "${failures} check(s) failed"
	exit 1
fi
echo "glibc check: all passed"
