#!/usr/bin/env bash
# Checks the sandbox of every service unit the package ships (SPEC.md
# section 24). It installs the units and drop-ins nfpm.yaml names into a
# scratch root, then for each service:
#   - systemd-analyze security --offline scores it, shared drop-in included,
#     and fails when the exposure is above the unit's ceiling below, so a
#     weakened unit fails;
#   - a shipped service with no ceiling fails, so a new unit needs one;
#   - systemd-analyze verify checks its syntax, with stub programs standing
#     in for the ones it runs.
# It also checks that each unit replacing the shared drop-in is one the
# package or Ansible installs, so a renamed unit leaves no stale opt-out.
# Usage: packaging/tests/systemd-hardening-test.sh
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
nfpm="$repo_root/packaging/nfpm.yaml"
unit_dir=/usr/lib/systemd/system
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
failures=0

fail() {
	echo "systemd-hardening: $1" >&2
	failures=$((failures + 1))
}

# The highest exposure each service may score, in tenths as systemd-analyze's
# --threshold takes it (5.7 is 57). Set from the scores on systemd 255, 257
# and 259; lower a ceiling when a unit is tightened.
declare -A ceiling=(
	[portikus-alert@.service]=57
	[portikus-alerts-job.service]=53
	[portikus-api.service]=30
	[portikus-backup-key@.service]=13
	[portikus-backup-offsite.service]=22
	[portikus-certificate-check.service]=57
	[portikus-certificate-job.service]=57
	[portikus-controller.service]=30
	[portikus-egress-apply.service]=33
	[portikus-image-check.service]=37
	[portikus-registry-ghcr.service]=14
	[portikus-registry-hub.service]=14
	[portikus-registry-job.service]=63
	[portikus-registry-status.service]=63
	[portikus-site-job.service]=56
	[portikus-worker.service]=30
	# These replace the shared drop-in with their own hardening.conf; the
	# reason is in that file.
	[portikus-backup.service]=89
	[portikus-backup-channel.service]=89
	[portikus-image-job.service]=77
	[portikus-root-shell@.service]=94
	[portikus-setup.service]=94
)

# Each src and dst pair nfpm.yaml installs under the unit directory.
pairs=$(awk -v dir="$unit_dir/" '
	/^ *- src: / { src = $3 }
	/^ *dst: / && index($2, dir) == 1 { print src, $2 }
' "$nfpm")
grep -q "portikus-\.service\.d/hardening\.conf\$" <<<"$pairs" || fail "nfpm.yaml does not ship the shared drop-in"

root="$work/root"
while read -r src dst; do
	mkdir -p "$root$(dirname "$dst")"
	cp "$repo_root/${src#./}" "$root$dst"
done <<<"$pairs"

services=$(cd "$root$unit_dir" && ls -1 -- portikus-*.service)
[ "$(grep -c . <<<"$services")" -ge 20 ] || fail "under 20 services found, so the nfpm.yaml match is untested"

for unit in "${!ceiling[@]}"; do
	grep -qxF -- "$unit" <<<"$services" || fail "a ceiling names $unit, which the package does not ship"
done

# A template is scored through an instance of it.
instance() {
	case "$1" in
	*@.service) echo "${1%@.service}@check.service" ;;
	*) echo "$1" ;;
	esac
}

while read -r unit; do
	limit=${ceiling[$unit]:-}
	if [ -z "$limit" ]; then
		fail "$unit has no ceiling; score it and add one"
		continue
	fi
	name=$(instance "$unit")
	if ! out=$(systemd-analyze security --offline=true --root="$root" --threshold="$limit" "$name" 2>&1); then
		fail "$unit scores above its ceiling of $limit: $(grep -o 'Overall exposure.*' <<<"$out" || tail -1 <<<"$out")"
	fi
done <<<"$services"

# The shared drop-in reaches each unit except those that replace it.
while read -r unit; do
	[ ! -e "$root$unit_dir/$unit.d/hardening.conf" ] || continue
	shown=$(systemd-analyze security --offline=true --root="$root" "$(instance "$unit")" 2>&1)
	grep -q '✓ RestrictNamespaces=' <<<"$shown" || fail "$unit does not take the shared drop-in"
done <<<"$services"

# Opt-outs name a unit the package ships or an Ansible role installs.
ansible_units=$(grep -rhoE 'portikus-[a-z-]+\.service' "$repo_root/infra/ansible" | sort -u)
for dropin in "$repo_root"/packaging/systemd/dropins/portikus-?*.service.d/hardening.conf; do
	unit=$(basename "$(dirname "$dropin")" .d)
	grep -qxF -- "$unit" <<<"$services" || grep -qxF -- "$unit" <<<"$ansible_units" ||
		fail "$dropin replaces the shared drop-in for $unit, which nothing installs"
	! grep -q '^\[' "$dropin" || fail "$dropin should only replace the shared drop-in, not set anything"
done

# verify needs every program a unit runs; stubs stand in for them.
while read -r unit; do
	grep -hoE '^Exec[A-Za-z]+=[-+@:!]*/[^ ]+' "$root$unit_dir/$unit" | sed -E 's/^[^=]+=[-+@:!]*//'
done <<<"$services" | sort -u | while read -r program; do
	mkdir -p "$root$(dirname "$program")"
	[ -e "$root$program" ] || printf '#!/bin/sh\n' >"$root$program"
	chmod 0755 "$root$program"
done
# And empty units for the ones they depend on outside the package.
{
	printf '%s\n' sysinit.target basic.target shutdown.target
	cat "$root$unit_dir"/portikus-*.service |
		sed -nE 's/^(Requires|Wants|After|Before|OnFailure)=//p' | tr ' ' '\n'
} | grep -v '%' | sort -u | while read -r dep; do
	if [ -z "$dep" ] || [ -e "$root$unit_dir/$dep" ]; then continue; fi
	case "$dep" in
	*.service) printf '[Service]\nExecStart=/bin/true\n' >"$root$unit_dir/$dep" ;;
	*) printf '[Unit]\n' >"$root$unit_dir/$dep" ;;
	esac
done
while read -r unit; do
	name=$(instance "$unit")
	if ! out=$(SYSTEMD_LOG_LEVEL=warning systemd-analyze verify --root="$root" --man=no --generators=no "$name" 2>&1); then
		fail "systemd-analyze verify $unit: $out"
	elif [ -n "$out" ]; then
		fail "systemd-analyze verify $unit warns: $out"
	fi
done <<<"$services"

[ "$failures" = 0 ] || exit 1
echo "systemd-hardening: ok, $(grep -c . <<<"$services") services within their ceilings"
