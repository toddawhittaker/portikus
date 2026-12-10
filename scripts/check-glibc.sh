#!/usr/bin/env bash
# Fail when any native module, shared library or executable ELF file under a
# tree (an unpacked portikus package) needs a glibc newer than Debian 13's
# 2.41. The package runs on a trixie VM and its workspace agent in trixie
# workspaces, so a native module built on a newer glibc, such as node-pty's
# pty.node, cannot load there (#2866).
# Usage: check-glibc.sh <tree>
set -euo pipefail

tree="${1:?Usage: check-glibc.sh <tree>}"
ceiling=2.41

bad=0
while IFS= read -r -d '' file; do
	[ "$(head -c 4 "$file" | od -An -c | tr -d ' \n')" = '177ELF' ] || continue
	need="$(objdump -T "$file" 2>/dev/null | grep -o 'GLIBC_[0-9][0-9.]*' | sed 's/^GLIBC_//' | sort -V -u | tail -n 1 || true)"
	[ -n "$need" ] || continue
	if [ "$(printf '%s\n%s\n' "$need" "$ceiling" | sort -V | tail -n 1)" != "$ceiling" ]; then
		echo "check-glibc: ${file#"$tree"/} needs GLIBC_${need}; Debian 13 has ${ceiling}" >&2
		bad=1
	fi
done < <(find "$tree" -type f \( -name '*.node' -o -name '*.so' -o -name '*.so.*' -o -perm -u+x \) -print0)
exit "$bad"
