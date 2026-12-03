#!/usr/bin/env bash
# Checks that `portikus status` reports the state of every unit the package
# ships, so a unit added to packaging/nfpm.yaml is listed without anyone
# editing the command (docs/SPEC.md section 5.1). Runs the real command with
# a fake systemctl against a directory holding an empty file for each unit
# nfpm.yaml installs. Template units (name@.service) have no state of their
# own, so they are not listed. The units setup installs in /etc/systemd/system
# are listed too.
# Usage: packaging/tests/status-units-test.sh
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
command_file="$repo_root/packaging/bin/portikus"
nfpm="$repo_root/packaging/nfpm.yaml"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
failures=0

fail() {
	echo "status-units: $1" >&2
	failures=$((failures + 1))
}

shipped=$(sed -n 's|^ *dst: /usr/lib/systemd/system/\(portikus-[^ /]*\)$|\1|p' "$nfpm")
[ "$(grep -c . <<<"$shipped")" -ge 30 ] || fail "nfpm.yaml names under 30 units, so the match is untested"
grep -q '@\.service$' <<<"$shipped" || fail "nfpm.yaml ships no template unit, so the skip is untested"

setup_units="portikus-dex.service portikus-thinpool-status.timer portikus-storage-attach.service portikus-workspace-limits.service"

mkdir "$work/units" "$work/etc-units" "$work/bin"
while read -r unit; do
	: >"$work/units/$unit"
done <<<"$shipped"
for unit in $setup_units; do
	: >"$work/etc-units/$unit"
done
# A drop-in directory and a file that is no unit sit beside the units.
mkdir "$work/units/portikus-api.service.d"
: >"$work/units/portikus-notes.txt"

cat >"$work/bin/systemctl" <<'SH2'
#!/bin/sh
[ "$1" = is-active ] || exit 64
case "$2" in
portikus-api.service) echo active ;;
portikus-worker.service) echo failed; exit 3 ;;
*) echo inactive; exit 3 ;;
esac
SH2
chmod 0755 "$work/bin/systemctl"

# The command as installed, but reading the fake unit directories.
sed -e "s|^UNIT_DIR=.*|UNIT_DIR=$work/units|" -e "s|^SETUP_UNIT_DIR=.*|SETUP_UNIT_DIR=$work/etc-units|" "$command_file" >"$work/portikus"
grep -q "^UNIT_DIR=$work/units\$" "$work/portikus" || fail "the command has no UNIT_DIR line to point at the fake directory"
grep -q "^SETUP_UNIT_DIR=$work/etc-units\$" "$work/portikus" || fail "the command has no SETUP_UNIT_DIR line to point at the fake directory"

report=$(PATH="$work/bin:$PATH" sh "$work/portikus" status)

while read -r unit; do
	case "$unit" in
	*@.service)
		! grep -q "^$unit " <<<"$report" || fail "$unit is a template, but status lists it"
		;;
	*)
		grep -q "^$unit " <<<"$report" || fail "status does not list $unit"
		;;
	esac
done <<<"$shipped"

for unit in $setup_units; do
	grep -q "^$unit " <<<"$report" || fail "status does not list $unit, which setup installs"
done

grep -qx 'portikus-api.service *active' <<<"$report" || fail "status does not show the API as active"
grep -qx 'portikus-worker.service *failed' <<<"$report" || fail "status does not show the worker's failed state"
grep -qx 'portikus-controller.service *inactive' <<<"$report" || fail "status does not show an inactive unit as inactive"
! grep -q 'notes.txt\|\.service\.d' <<<"$report" || fail "status lists something that is not a unit"

[ "$failures" = 0 ] || exit 1
echo "status-units: ok, $(grep -c '^portikus-' <<<"$report") units listed"
