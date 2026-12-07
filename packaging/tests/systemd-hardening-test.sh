#!/usr/bin/env bash
# Checks the sandbox of every service unit the package ships (SPEC.md
# section 24). It installs the units and drop-ins nfpm.yaml names into a
# scratch root, then for each service:
#   - systemd-analyze security --offline scores it, shared drop-in included,
#     and fails when the exposure is above the unit's ceiling below, so a
#     weakened unit fails;
#   - a shipped service with no ceiling fails, so a new unit needs one;
#   - its own sandbox lines must match the list below exactly, since the
#     score is rounded and misses a single low-weight line or a wider path;
#   - systemd-analyze verify checks its syntax, with stub programs standing
#     in for the ones it runs.
# The shared drop-in must hold exactly the baseline below, and only the
# units named below may replace it with their own.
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
	[portikus-incus-check.service]=33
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

# The shared drop-in's settings, exactly.
baseline="NoNewPrivileges=yes
PrivateTmp=yes
ProtectHome=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectKernelTunables=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
RestrictNamespaces=yes
LockPersonality=yes
SystemCallArchitectures=native"

# The only units that may replace the shared drop-in; a new one needs a
# security review before it joins this list.
opt_outs="portikus-backup-channel.service
portikus-backup.service
portikus-image-job.service
portikus-root-shell@.service
portikus-setup.service
portikus-storage-attach.service
portikus-thinpool-status.service"

# Each unit's own sandbox lines, exactly: a line removed, widened or added
# fails until this list changes with it.
sandbox_keys='User|Group|SupplementaryGroups|CapabilityBoundingSet|AmbientCapabilities|NoNewPrivileges|PrivateTmp|PrivateDevices|PrivateNetwork|PrivateUsers|ProtectSystem|ProtectHome|ProtectProc|ProcSubset|ReadWritePaths|ReadOnlyPaths|InaccessiblePaths|ProtectKernelModules|ProtectKernelLogs|ProtectKernelTunables|ProtectControlGroups|ProtectClock|ProtectHostname|RestrictRealtime|RestrictSUIDSGID|RestrictNamespaces|RestrictAddressFamilies|LockPersonality|MemoryDenyWriteExecute|SystemCallArchitectures|SystemCallFilter|IPAddressAllow|IPAddressDeny'
pinned=$(cat <<'PINS'
portikus-alert@.service ProtectSystem=strict
portikus-alert@.service RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
portikus-alerts-job.service PrivateNetwork=yes
portikus-alerts-job.service ProtectSystem=strict
portikus-alerts-job.service ReadWritePaths=/etc/portikus /var/lib/portikus/alerts-jobs
portikus-alerts-job.service RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
portikus-api.service User=portikus
portikus-api.service Group=portikus
portikus-api.service SupplementaryGroups=systemd-journal
portikus-api.service SupplementaryGroups=portikus-root-shell
portikus-api.service SupplementaryGroups=portikus-notify
portikus-api.service CapabilityBoundingSet=
portikus-api.service PrivateDevices=yes
portikus-api.service RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
portikus-api.service ProtectSystem=strict
portikus-api.service ReadWritePaths=-/var/lib/portikus/image-jobs
portikus-api.service ReadWritePaths=-/var/lib/portikus/registry-jobs
portikus-api.service ReadWritePaths=-/var/lib/portikus/certificate-jobs
portikus-api.service ReadWritePaths=-/var/lib/portikus/alerts-jobs
portikus-api.service ReadWritePaths=-/var/lib/portikus/site-jobs
portikus-api.service IPAddressAllow=127.0.0.0/8
portikus-api.service IPAddressAllow=10.200.0.0/24
portikus-api.service IPAddressDeny=any
portikus-backup-channel.service PrivateTmp=yes
portikus-backup-channel.service ProtectSystem=full
portikus-backup-channel.service ProtectHome=yes
portikus-backup-key@.service CapabilityBoundingSet=
portikus-backup-key@.service ProtectSystem=strict
portikus-backup-key@.service ReadWritePaths=/etc/portikus-backup
portikus-backup-key@.service ReadWritePaths=-/var/backups/portikus
portikus-backup-key@.service PrivateDevices=yes
portikus-backup-key@.service PrivateNetwork=yes
portikus-backup-key@.service RestrictAddressFamilies=AF_UNIX
portikus-backup-key@.service MemoryDenyWriteExecute=yes
portikus-backup-key@.service SystemCallFilter=@system-service
portikus-backup-offsite.service CapabilityBoundingSet=CAP_DAC_READ_SEARCH
portikus-backup-offsite.service ProtectSystem=strict
portikus-backup-offsite.service PrivateDevices=yes
portikus-backup-offsite.service RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
portikus-backup-offsite.service MemoryDenyWriteExecute=yes
portikus-backup-offsite.service SystemCallFilter=@system-service
portikus-backup.service PrivateTmp=yes
portikus-backup.service ProtectSystem=full
portikus-backup.service ProtectHome=yes
portikus-certificate-check.service ProtectSystem=strict
portikus-certificate-check.service ReadWritePaths=/etc/portikus /var/lib/portikus/certificate
portikus-certificate-check.service RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
portikus-certificate-job.service ProtectSystem=strict
portikus-certificate-job.service ReadWritePaths=/etc/portikus /var/lib/portikus/certificate-jobs /var/lib/portikus/certificate /var/lib/caddy
portikus-certificate-job.service RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
portikus-controller.service User=portikus-controller
portikus-controller.service Group=portikus-controller
portikus-controller.service SupplementaryGroups=incus-admin
portikus-controller.service CapabilityBoundingSet=
portikus-controller.service PrivateDevices=yes
portikus-controller.service RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
portikus-controller.service ProtectSystem=strict
portikus-controller.service ReadWritePaths=-/var/lib/portikus/egress-request
portikus-controller.service IPAddressAllow=127.0.0.0/8
portikus-controller.service IPAddressAllow=10.200.0.0/24
portikus-controller.service IPAddressDeny=any
portikus-egress-apply.service CapabilityBoundingSet=CAP_NET_ADMIN CAP_DAC_READ_SEARCH
portikus-egress-apply.service ProtectSystem=strict
portikus-egress-apply.service ReadWritePaths=/var/lib/portikus
portikus-egress-apply.service PrivateDevices=yes
portikus-egress-apply.service RestrictAddressFamilies=AF_UNIX AF_NETLINK
portikus-egress-apply.service IPAddressDeny=any
portikus-image-check.service CapabilityBoundingSet=
portikus-image-check.service RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
portikus-image-check.service ProtectSystem=strict
portikus-image-check.service ReadWritePaths=/var/lib/portikus/images
portikus-incus-check.service CapabilityBoundingSet=
portikus-incus-check.service PrivateNetwork=yes
portikus-incus-check.service RestrictAddressFamilies=AF_UNIX
portikus-incus-check.service ProtectSystem=strict
portikus-incus-check.service ReadWritePaths=/var/lib/portikus/incus-check
portikus-image-job.service NoNewPrivileges=yes
portikus-image-job.service PrivateTmp=yes
portikus-image-job.service ProtectHome=read-only
portikus-image-job.service ProtectKernelModules=yes
portikus-image-job.service ProtectKernelLogs=yes
portikus-image-job.service ProtectClock=yes
portikus-image-job.service RestrictRealtime=yes
portikus-image-job.service LockPersonality=yes
portikus-image-job.service SystemCallArchitectures=native
portikus-registry-ghcr.service User=portikus-registry-ghcr
portikus-registry-ghcr.service Group=portikus-registry-ghcr
portikus-registry-ghcr.service CapabilityBoundingSet=
portikus-registry-ghcr.service ProtectSystem=strict
portikus-registry-ghcr.service ReadWritePaths=-/var/lib/portikus-registry/ghcr
portikus-registry-ghcr.service PrivateDevices=yes
portikus-registry-ghcr.service ProtectProc=invisible
portikus-registry-ghcr.service ProcSubset=pid
portikus-registry-ghcr.service MemoryDenyWriteExecute=yes
portikus-registry-ghcr.service SystemCallFilter=@system-service
portikus-registry-ghcr.service SystemCallFilter=~@privileged
portikus-registry-ghcr.service RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
portikus-registry-hub.service User=portikus-registry-hub
portikus-registry-hub.service Group=portikus-registry-hub
portikus-registry-hub.service CapabilityBoundingSet=
portikus-registry-hub.service ProtectSystem=strict
portikus-registry-hub.service ReadWritePaths=-/var/lib/portikus-registry/hub
portikus-registry-hub.service PrivateDevices=yes
portikus-registry-hub.service ProtectProc=invisible
portikus-registry-hub.service ProcSubset=pid
portikus-registry-hub.service MemoryDenyWriteExecute=yes
portikus-registry-hub.service SystemCallFilter=@system-service
portikus-registry-hub.service SystemCallFilter=~@privileged
portikus-registry-hub.service RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
portikus-site-job.service IPAddressDeny=any
portikus-site-job.service IPAddressAllow=localhost
portikus-site-job.service ProtectSystem=strict
portikus-site-job.service ReadWritePaths=/etc/portikus /var/lib/portikus/site-jobs /var/lib/portikus/site-state /var/cache/debconf
portikus-site-job.service ReadWritePaths=-/etc/portikus-dex
portikus-site-job.service RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
portikus-worker.service User=portikus-worker
portikus-worker.service Group=portikus-worker
portikus-worker.service SupplementaryGroups=portikus-notify
portikus-worker.service CapabilityBoundingSet=
portikus-worker.service PrivateDevices=yes
portikus-worker.service RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
portikus-worker.service ProtectSystem=strict
portikus-worker.service IPAddressAllow=127.0.0.1
portikus-worker.service IPAddressAllow=10.200.0.0/24
portikus-worker.service IPAddressDeny=any
PINS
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

# An opt-out really drops the shared baseline: each one ships its replacing drop-in, and a unit
# the package ships scores as not restricting namespaces. The root shell, which runs sudo, also
# scores as allowing new privileges. The storage units are written by Ansible, so only their
# drop-in ships and there is nothing to score.
while read -r unit; do
	[ -e "$root$unit_dir/$unit.d/hardening.conf" ] || { fail "$unit is on the opt-out list but ships no drop-in replacing the shared one"; continue; }
	grep -qxF -- "$unit" <<<"$services" || continue
	shown=$(systemd-analyze security --offline=true --root="$root" "$(instance "$unit")" 2>&1)
	grep -q '✗ RestrictNamespaces=' <<<"$shown" || fail "$unit opts out but still restricts namespaces"
	case "$unit" in
	portikus-root-shell@.service)
		grep -q '✗ NoNewPrivileges=' <<<"$shown" || fail "$unit opts out but still sets NoNewPrivileges"
		;;
	esac
done <<<"$opt_outs"

# The shared drop-in holds the baseline and nothing else.
shared=$(grep -vE '^[[:space:]]*(#|$|\[Service\])' "$root$unit_dir/portikus-.service.d/hardening.conf" | sort)
[ "$shared" = "$(sort <<<"$baseline")" ] ||
	fail "the shared drop-in differs from the baseline: $(diff <(sort <<<"$baseline") <(echo "$shared") | grep '^[<>]' | tr '\n' ' ')"

# Only the listed units opt out, and an opt-out sets nothing; both the
# shipped drop-ins and any left in the source tree count.
for dropin in "$root$unit_dir"/portikus-?*.service.d/hardening.conf "$repo_root"/packaging/systemd/dropins/portikus-?*.service.d/hardening.conf; do
	unit=$(basename "$(dirname "$dropin")" .d)
	grep -qxF -- "$unit" <<<"$opt_outs" || fail "$unit replaces the shared drop-in but is not on the opt-out list"
	! grep -q '^\[' "$dropin" || fail "$dropin should only replace the shared drop-in, not set anything"
done

# Each unit's own sandbox lines match its pinned list.
while read -r unit; do
	want=$(awk -v u="$unit" '$1 == u { sub(/^[^ ]+ /, ""); print }' <<<"$pinned" | sort)
	have=$(grep -E "^($sandbox_keys)=" "$root$unit_dir/$unit" | sort || true)
	[ "$have" = "$want" ] ||
		fail "$unit sandbox lines differ from the pinned list: $(diff <(echo "$want") <(echo "$have") | grep '^[<>]' | tr '\n' ' ')"
done <<<"$services"
while read -r unit; do
	grep -qxF -- "$unit" <<<"$services" || fail "the pinned list names $unit, which the package does not ship"
done < <(cut -d' ' -f1 <<<"$pinned" | sort -u)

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
