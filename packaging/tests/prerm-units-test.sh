#!/usr/bin/env bash
# Checks that apt remove leaves no Portikus unit running or watching and no
# link dangling, and that purge leaves nothing setup wrote into systemd
# (docs/SPEC.md section 21.12):
#   - prerm stops every unit the package ships and disables every path,
#     timer and socket, then clears any failed state the stop left;
#   - postrm's lists of what setup writes into /etc/systemd/system match the
#     Ansible roles, so a unit a role gains cannot be forgotten;
#   - the real postrm, run with a fake systemctl on a fake /etc, stops and
#     disables setup's units and drops the alert drop-ins on remove, and
#     deletes the rest on purge, and on remove never touches Caddy or PostgreSQL;
#   - purge drops setup's marked site address line from /etc/hosts and from
#     cloud-init's hosts template, with the comment above it, and nothing else;
#   - prerm deletes the bytecode Python left beside the shipped files on
#     remove, before dpkg removes their directories, and not on upgrade;
#   - purge stops and disables Squid and Caddy, which setup configured only
#     for Portikus, and deletes setup's helpers under /usr/local, which postrm
#     lists exactly as the roles install them, and /usr/local/share/portikus
#     (SPEC.md section 21.12);
#   - purge deletes /etc/portikus-dex, Dex's rendered configuration and the
#     Google service-account key with it, and remove keeps it (SPEC.md 24.8).
# Usage: packaging/tests/prerm-units-test.sh
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
roles="$root/../infra/ansible/roles"
prerm="$root/scripts/prerm"
postrm="$root/scripts/postrm"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
failures=0

fail() {
	echo "prerm-units: $1" >&2
	failures=$((failures + 1))
}

# ── prerm and the package's own units ────────────────────────────

# The real prerm on a fake tree: bytecode Python wrote beside the shipped
# scripts and collections, and a shipped file that only dpkg may delete.
bytecode_tree() { # ROOT
	mkdir -p "$1/usr/lib/portikus/__pycache__" "$1/usr/share/portikus/ansible/plugins/__pycache__"
	echo pyc >"$1/usr/lib/portikus/__pycache__/image-job.cpython-313.pyc"
	echo pyc >"$1/usr/share/portikus/ansible/plugins/__pycache__/ip.cpython-313.pyc"
	echo "# shipped" >"$1/usr/share/portikus/ansible/plugins/ip.py"
	{
		echo '#!/bin/sh'
		echo 'systemctl() { :; }'
		sed "1d; s|/usr/lib/portikus|$1/usr/lib/portikus|g; s|/usr/share/portikus|$1/usr/share/portikus|g; s|/run/systemd|$1/run/systemd|g" "$prerm"
	} >"$1/prerm"
}
bytecode_left() { find "$1/usr/lib/portikus" "$1/usr/share/portikus" -name __pycache__ | grep -q .; }
mkdir "$work/prerm-remove" "$work/prerm-upgrade"
bytecode_tree "$work/prerm-remove"
sh "$work/prerm-remove/prerm" remove
! bytecode_left "$work/prerm-remove" || fail "prerm remove left Python bytecode under /usr/lib/portikus or /usr/share/portikus"
[ -e "$work/prerm-remove/usr/share/portikus/ansible/plugins/ip.py" ] || fail "prerm remove deleted a file that is not bytecode"
bytecode_tree "$work/prerm-upgrade"
sh "$work/prerm-upgrade/prerm" upgrade 0.1.1
bytecode_left "$work/prerm-upgrade" || fail "prerm upgrade deleted Python bytecode"

# The words of one multi-line `systemctl <verb> ... || true` command in prerm.
command_words() {
	sed -n "/systemctl $1 /,/|| true/p" "$prerm" | tr -d "\\\\" | tr -s '[:space:]' '\n'
}
stopped=$(command_words stop)
disabled=$(command_words disable)

for path in "$root"/systemd/portikus-*; do
	unit=$(basename "$path")
	case "$unit" in
	*@.service) pattern="'${unit%.service}*.service'" ;;
	*) pattern="$unit" ;;
	esac
	grep -qxF -- "$pattern" <<<"$stopped" || fail "prerm does not stop $unit"
	case "$unit" in
	*.path | *.timer | *.socket)
		grep -qxF -- "$unit" <<<"$disabled" || fail "prerm does not disable $unit"
		;;
	esac
done

# A run the stop cuts off ends failed; prerm must clear that after stopping.
stop_line=$(grep -n "systemctl stop " "$prerm" | head -1 | cut -d: -f1)
reset_line=$(grep -nF "systemctl reset-failed 'portikus-*'" "$prerm" | head -1 | cut -d: -f1 || true)
if [ -z "$reset_line" ] || [ "$reset_line" -lt "$stop_line" ]; then
	fail "prerm does not reset the failed state of portikus-* after stopping them"
fi

# ── postrm's lists against the Ansible roles ─────────────────────

# One postrm list, one entry per line; a list may open and close on one line.
postrm_list() {
	awk -v name="$1" '
		index($0, name "=\047") == 1 { on = 1; $0 = substr($0, length(name) + 3) }
		on { done = /\047$/; sub(/\047$/, ""); print; if (done) on = 0 }
	' "$postrm"
}
setup_units=$(postrm_list SETUP_UNITS)
boot_units=$(postrm_list SETUP_BOOT_UNITS)
alert_dropins=$(postrm_list SETUP_ALERT_DROPINS)
other_dropins=$(postrm_list SETUP_DROPINS)
if [ -z "$setup_units" ] || [ -z "$boot_units" ] || [ -z "$alert_dropins" ] || [ -z "$other_dropins" ]; then
	fail "postrm lacks SETUP_UNITS, SETUP_BOOT_UNITS, SETUP_ALERT_DROPINS or SETUP_DROPINS"
fi

# Every path a role names under /etc/systemd/system, as ROLE<TAB>PATH, with a
# `{{ item }}` path expanded from its task's loop; and the drop-ins whose
# content names portikus-alert@, as alert<TAB>PATH.
role_paths() {
	awk '
		FNR == 1 { want_loop = 0; in_loop = 0; split(FILENAME, p, "/"); role = p[length(p) - 2] }
		in_loop && /^[[:space:]]*- / {
			item = $0; sub(/^[[:space:]]*- /, "", item); gsub(/["\047]/, "", item)
			print role "\t" item; next
		}
		in_loop { in_loop = 0; want_loop = 0 }
		want_loop && /^[[:space:]]*loop:/ { in_loop = 1; next }
		/\/etc\/systemd\/system\// {
			path = $0; sub(/.*\/etc\/systemd\/system\//, "", path); sub(/["\047][[:space:]]*$/, "", path)
			if (path ~ /\{\{ item \}\}/) { want_loop = 1; next }
			last = path; print role "\t" path
		}
		/OnFailure=portikus-alert@/ { print "alert\t" last }
	' "$roles"/*/tasks/*.yml
}
role_paths >"$work/role-paths"

# A role variable in a path, from the role defaults.
resolve() { # ROLE PATH
	local name value
	case "$2" in
	*'{{ '*' }}'*)
		name=${2#*'{{ '}
		name=${name%%' }}'*}
		value=$(sed -n "s/^$name: *['\"]\{0,1\}\([^'\"]*\)['\"]\{0,1\} *\$/\1/p" "$roles/$1/defaults/main.yml")
		[ -n "$value" ] || fail "no default for $name in the $1 role"
		echo "${2%%'{{ '*}$value${2#*' }}'}"
		;;
	*) echo "$2" ;;
	esac
}

: >"$work/written"
: >"$work/alerts"
while IFS=$'\t' read -r role path; do
	path=$(resolve "$role" "$path")
	case "$role:$path" in
	alert:*) echo "$path" >>"$work/alerts" ;;
	# A drop-in directory, which purge removes only when empty.
	*:*.d) ;;
	# Setup's mask on Debian's registry, which postrm keeps on purge on purpose.
	registry_cache:docker-registry.service) ;;
	# Keeps Debian's nftables ExecStop from flushing Incus's tables; kept on purge on purpose.
	firewall:nftables.service.d/10-portikus.conf) ;;
	*) echo "$path" >>"$work/written" ;;
	esac
done <"$work/role-paths"
sort -u -o "$work/written" "$work/written"
sort -u -o "$work/alerts" "$work/alerts"
grep -q 'portikus-dex.service' "$work/written" || fail "found no unit in the roles; the search is broken"
# postrm matches an enable link against each boot unit; one entry alone would hide a broken match.
[ "$(grep -c . <<<"$boot_units")" -ge 2 ] || fail "SETUP_BOOT_UNITS has under two entries, so the match is untested"
printf '%s\n' "$setup_units" "$boot_units" "$alert_dropins" "$other_dropins" | sort -u >"$work/listed"

while read -r path; do
	grep -qxF -- "$path" "$work/listed" || fail "setup writes /etc/systemd/system/$path, which postrm does not list"
done <"$work/written"
while read -r path; do
	grep -qxF -- "$path" "$work/written" || fail "postrm lists $path, which no role writes"
done <"$work/listed"
[ "$(printf '%s\n' "$alert_dropins" | sort -u)" = "$(cat "$work/alerts")" ] \
	|| fail "SETUP_ALERT_DROPINS is not exactly the drop-ins that name portikus-alert@: $(paste -sd' ' "$work/alerts")"
dropins=$(printf '%s\n' "$alert_dropins" "$other_dropins")
units=$(printf '%s\n' "$setup_units" "$boot_units")
while read -r path; do
	grep -qxF -- "$path" "$work/listed" || continue
	case "$path" in
	*/*) grep -qxF -- "$path" <<<"$dropins" || fail "$path is a drop-in but listed as a unit" ;;
	*) grep -qxF -- "$path" <<<"$units" || fail "$path is a unit but listed as a drop-in" ;;
	esac
done <"$work/written"

# Every program a role installs under /usr/local/bin or /usr/local/sbin.
helpers=$(postrm_list SETUP_HELPERS)
role_helpers=$(grep -rhoE 'dest: /usr/local/s?bin/[^ "'"'"']+' "$roles"/*/tasks/*.yml | sed 's/^dest: //' | sort -u)
[ -n "$role_helpers" ] || fail "found no helper in the roles; the search is broken"
[ "$(printf '%s\n' "$helpers" | sort -u)" = "$role_helpers" ] \
	|| fail "SETUP_HELPERS is not exactly what the roles install under /usr/local: $(paste -sd' ' <<<"$role_helpers")"

# ── the real postrm on a fake /etc ───────────────────────────────

# postrm with every /etc, /usr/local and /run/systemd path moved under ROOT, and a
# systemctl that logs its calls.
fake_postrm() { # ROOT
	{
		echo '#!/bin/sh'
		# shellcheck disable=SC2016 # expanded inside the fake postrm
		echo 'systemctl() { echo "$*" >>"$CALLS"; }'
		sed "1d; s|/etc/|$1/etc/|g; s|/usr/local/|$1/usr/local/|g; s|/run/systemd|$1/run/systemd|g" "$postrm"
	} >"$1/postrm"
}

# A host as setup leaves it: every listed file, an admin's own drop-in, the
# registry mask, the nftables drop-in, the package's enable links, and a hosts
# file with setup's site address line.
make_host() { # ROOT
	local r=$1 file unit
	mkdir -p "$r/run/systemd/system" "$r/etc/portikus" "$r/etc/portikus-workspace-proxy" "$r/etc/portikus-dex" \
		"$r/etc/systemd/system/multi-user.target.wants"
	while read -r file; do
		mkdir -p "$r/etc/systemd/system/$(dirname "$file")"
		echo "# setup" >"$r/etc/systemd/system/$file"
	done <"$work/listed"
	echo "# an administrator's" >"$r/etc/systemd/system/caddy.service.d/50-local.conf"
	ln -s /dev/null "$r/etc/systemd/system/docker-registry.service"
	ln -s /usr/lib/systemd/system/portikus-api.service "$r/etc/systemd/system/multi-user.target.wants/portikus-api.service"
	mkdir -p "$r/etc/systemd/system/nftables.service.d"
	echo "# setup" >"$r/etc/systemd/system/nftables.service.d/10-portikus.conf"
	while read -r unit; do
		ln -s "../$unit" "$r/etc/systemd/system/multi-user.target.wants/$unit"
	done <<<"$boot_units"
	ln -s /usr/lib/systemd/system/caddy.service "$r/etc/systemd/system/multi-user.target.wants/caddy.service"
	while read -r file; do
		[ -n "$file" ] || continue
		mkdir -p "$r$(dirname "$file")"
		echo "# setup" >"$r$file"
	done <<<"$helpers"
	mkdir -p "$r/usr/local/share/portikus/dex-web/templates"
	echo "<html>" >"$r/usr/local/share/portikus/dex-web/templates/password.html"
	echo abc >"$r/usr/local/share/portikus/dex-commit"
	echo abc >"$r/usr/local/share/portikus/distrobuilder-commit"
	# The image builder's distrobuilder, which purge leaves alone.
	mkdir -p "$r/usr/local/bin"
	echo "# setup" >"$r/usr/local/bin/distrobuilder"
	mkdir -p "$r/etc/squid" "$r/etc/caddy"
	echo "include /etc/portikus/egress-proxy.d/*.conf" >"$r/etc/squid/squid.conf"
	echo "import /etc/portikus/certificate/tls.caddy" >"$r/etc/caddy/Caddyfile"
	echo "x: 1" >"$r/etc/portikus/portikus.yaml"
	echo key >"$r/etc/portikus-workspace-proxy/bump.key"
	echo "staticClients: []" >"$r/etc/portikus-dex/config.yaml"
	echo '{"type":"service_account"}' >"$r/etc/portikus-dex/google-service-account.json"
	cat >"$r/etc/hosts" <<-'EOF'
		127.0.0.1 localhost
		127.0.0.1 portikus.example.org # portikus site address
		10.0.0.5 notes # portikus site address, set by hand
	EOF
	mkdir -p "$r/etc/cloud/templates"
	cat >"$r/etc/cloud/templates/hosts.debian.tmpl" <<-'EOF'
		127.0.1.1 {{fqdn}} {{hostname}}
		10.0.0.5 notes # portikus site address, set by hand
		{# Portikus pins its site to loopback (its egress proxy allows only 127.0.0.1). Last, as Ansible writes it: squid keeps a name's last entry. -#}
		127.0.0.1 portikus.example.org # portikus site address
	EOF
}

host="$work/host"
mkdir "$host"
make_host "$host"
fake_postrm "$host"
calls="$work/calls"

: >"$calls"
CALLS="$calls" sh "$host/postrm" remove
etc="$host/etc/systemd/system"
while read -r unit; do
	grep -qxF -- "stop $unit" "$calls" || fail "remove does not stop $unit"
	grep -qxF -- "disable $unit" "$calls" || fail "remove does not disable $unit"
	[ -e "$etc/$unit" ] || fail "remove deleted $unit, which purge should"
done <<<"$setup_units"
# Remove keeps data and configuration, so the storage Incus needs at boot stays attached.
while read -r unit; do
	! grep -E " $unit\$" "$calls" >&2 || fail "remove stopped or disabled $unit"
	[ -e "$etc/$unit" ] || fail "remove deleted $unit"
	[ -L "$etc/multi-user.target.wants/$unit" ] || fail "remove dropped the enable link of $unit"
done <<<"$boot_units"
while read -r dropin; do
	[ ! -e "$etc/$dropin" ] || fail "remove left $dropin"
done <<<"$alert_dropins"
while read -r dropin; do
	[ -e "$etc/$dropin" ] || fail "remove deleted $dropin, which purge should"
done <<<"$other_dropins"
grep -qx 'daemon-reload' "$calls" || fail "remove does not reload systemd"
! grep -E 'caddy|postgresql|squid\.service|nftables|docker-registry' "$calls" >&2 \
	|| fail "remove stopped or disabled another package's unit"
[ ! -e "$etc/multi-user.target.wants/portikus-api.service" ] || fail "remove left the API's enable link"
[ -L "$etc/multi-user.target.wants/caddy.service" ] || fail "remove dropped Caddy's enable link"
[ -e "$host/etc/portikus/portikus.yaml" ] || fail "remove deleted /etc/portikus"
[ -e "$host/etc/portikus-dex/google-service-account.json" ] || fail "remove deleted Dex's configuration"
while read -r file; do
	[ -e "$host$file" ] || fail "remove deleted $file"
done <<<"$helpers"
[ -e "$host/usr/local/share/portikus/dex-commit" ] || fail "remove deleted /usr/local/share/portikus"
grep -q '# portikus site address$' "$host/etc/hosts" || fail "remove dropped the site address line from /etc/hosts"
grep -q '^127.0.0.1 portikus.example.org # portikus site address$' "$host/etc/cloud/templates/hosts.debian.tmpl" \
	|| fail "remove dropped the site address line from cloud-init's hosts template"

: >"$calls"
CALLS="$calls" sh "$host/postrm" purge
while read -r unit; do
	grep -qxF -- "disable $unit" "$calls" || fail "purge does not disable $unit"
done <<<"$boot_units"
while read -r file; do
	[ ! -e "$etc/$file" ] || fail "purge left $file"
done <"$work/listed"
for dir in squid.service.d postgresql@.service.d system-postgresql.slice.d system.slice.d; do
	[ ! -e "$etc/$dir" ] || fail "purge left the empty $dir"
done
[ -e "$etc/caddy.service.d/50-local.conf" ] || fail "purge deleted an administrator's Caddy drop-in"
[ -L "$etc/docker-registry.service" ] || fail "purge unmasked Debian's docker-registry.service"
[ -e "$etc/nftables.service.d/10-portikus.conf" ] || fail "purge deleted the drop-in that keeps nftables from flushing Incus's tables"
[ "$(cat "$host/etc/hosts")" = "$(printf '%s\n' '127.0.0.1 localhost' '10.0.0.5 notes # portikus site address, set by hand')" ] \
	|| fail "purge did not drop exactly the site address line from /etc/hosts: $(paste -sd'|' "$host/etc/hosts")"
[ "$(cat "$host/etc/cloud/templates/hosts.debian.tmpl")" = "$(printf '%s\n' '127.0.1.1 {{fqdn}} {{hostname}}' '10.0.0.5 notes # portikus site address, set by hand')" ] \
	|| fail "purge did not drop exactly the line and its comment from cloud-init's hosts template: $(paste -sd'|' "$host/etc/cloud/templates/hosts.debian.tmpl")"
[ ! -e "$host/etc/portikus" ] || fail "purge left /etc/portikus"
[ ! -e "$host/etc/portikus-workspace-proxy" ] || fail "purge left the workspace proxy's key"
[ ! -e "$host/etc/portikus-dex" ] || fail "purge left /etc/portikus-dex, Dex's secrets and the Google key"
grep -qx 'daemon-reload' "$calls" || fail "purge does not reload systemd"
grep -qx 'stop squid.service' "$calls" || fail "purge does not stop Squid"
grep -qx 'disable squid.service' "$calls" || fail "purge does not disable Squid"
[ -e "$host/etc/squid/squid.conf" ] || fail "purge deleted squid.conf, Squid's own conffile"
grep -qx 'stop caddy.service' "$calls" || fail "purge does not stop Caddy"
grep -qx 'disable caddy.service' "$calls" || fail "purge does not disable Caddy"
[ -e "$host/etc/caddy/Caddyfile" ] || fail "purge deleted the Caddyfile, Caddy's own conffile"
while read -r file; do
	[ ! -e "$host$file" ] || fail "purge left $file"
done <<<"$helpers"
[ -e "$host/usr/local/bin/distrobuilder" ] || fail "purge deleted distrobuilder"
[ ! -e "$host/usr/local/share/portikus" ] || fail "purge left /usr/local/share/portikus"

# Without systemd running, as in a chroot: disable, but never stop or reload.
chroot_host="$work/chroot"
mkdir "$chroot_host"
make_host "$chroot_host"
rmdir "$chroot_host/run/systemd/system"
fake_postrm "$chroot_host"
: >"$calls"
CALLS="$calls" sh "$chroot_host/postrm" remove
! grep -E '^(stop|daemon-reload)' "$calls" >&2 || fail "remove without systemd running stopped units or reloaded"
grep -qx 'disable portikus-dex.service' "$calls" || fail "remove without systemd running did not disable Dex"

# An /etc/hosts purge cannot write must not stop the purge (as root the write succeeds anyway).
chmod a-w "$chroot_host/etc/hosts"
: >"$calls"
CALLS="$calls" sh "$chroot_host/postrm" purge 2>/dev/null || fail "purge failed on an /etc/hosts it cannot write"
! grep -E '^(stop|daemon-reload)' "$calls" >&2 || fail "purge without systemd running stopped units or reloaded"
grep -qx 'disable squid.service' "$calls" || fail "purge without systemd running did not disable Squid"
grep -qx 'disable caddy.service' "$calls" || fail "purge without systemd running did not disable Caddy"
[ ! -e "$chroot_host/etc/portikus" ] || fail "purge on an unwritable /etc/hosts left /etc/portikus"

[ "$failures" -eq 0 ] || exit 1
echo "prerm-units: ok"
