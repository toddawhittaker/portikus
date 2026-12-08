#!/usr/bin/env bash
# One install scenario, run as root inside a Debian 13 container by
# debconf-test.sh. /t holds portikus.deb.
set -euo pipefail

scenario="$1"
CONFIG=/etc/portikus/portikus.yaml
SECRETS=/etc/portikus/secrets.yaml

fail() {
	echo "  $scenario: $*" >&2
	exit 1
}

# systemd is not running in the container; a stub records what postinst asks.
mkdir -p /run/systemd/system
cat >/usr/bin/systemctl <<'EOF'
#!/bin/sh
echo "$*" >>/tmp/systemctl.log
# Units listed in /tmp/active-units are "activating", as a running oneshot is;
# is-active then exits 3, the same as real systemd.  Units listed in
# /tmp/running-units are active, a restart notes whether notify.json exists,
# and a restart of a unit listed in /tmp/failing-units fails.
for unit; do :; done
case "$1" in
is-active) grep -qxF "$unit" /tmp/running-units 2>/dev/null || exit 3 ;;
restart) [ -e /etc/portikus/notify.json ] && echo "notify.json present" >>/tmp/systemctl.log ;;
esac
case "$1" in
restart | try-restart) ! grep -qxF "$unit" /tmp/failing-units 2>/dev/null || exit 1 ;;
show) grep -qxF "$unit" /tmp/active-units 2>/dev/null && echo activating || echo inactive ;;
esac
exit 0
EOF
chmod 0755 /usr/bin/systemctl
: >/tmp/systemctl.log

# The real package needs ansible-core and friends from the archive.
if dpkg-deb -f /t/portikus.deb Depends | grep -q ansible-core; then
	apt-get update -qq
fi

install_with() {
	debconf-set-selections
	DEBIAN_FRONTEND=noninteractive apt-get install -y -qq /t/portikus.deb \
		>/tmp/install.log 2>&1 || {
		cat /tmp/install.log >&2
		fail "apt-get install failed"
	}
}

# Prints true or false: whether debconf has marked a portikus question seen.
seen() {
	echo "FGET portikus/$1 seen" | debconf-communicate | sed 's/^0 //'
}

# Prints a key of a YAML file as JSON, so lists and booleans compare exactly.
value() {
	python3 -c 'import json, sys, yaml; d = yaml.safe_load(open(sys.argv[1])) or {}; print(json.dumps(d.get(sys.argv[2])))' "$1" "$2"
}

expect() {
	local got
	got=$(value "$1" "$2")
	[ "$got" = "$3" ] || fail "$2 in $1 is $got, expected $3"
}

check_modes() {
	[ "$(stat -c '%a %U' "$CONFIG")" = "644 root" ] || fail "portikus.yaml mode is $(stat -c '%a %U' "$CONFIG")"
	[ "$(stat -c '%a %U' "$SECRETS")" = "600 root" ] || fail "secrets.yaml mode is $(stat -c '%a %U' "$SECRETS")"
}

# No secret may be in portikus.yaml or anywhere in the debconf database.
check_no_leak() {
	local secret
	for secret in "$@"; do
		grep -qsF "$secret" "$CONFIG" && fail "a secret is in portikus.yaml"
		debconf-show portikus | grep -qF "$secret" && fail "a secret is shown by debconf-show"
		grep -qF "$secret" /var/cache/debconf/config.dat /var/cache/debconf/passwords.dat &&
			fail "a secret is left in the debconf database"
	done
	return 0
}

setup_started() {
	grep -qx 'start --no-block portikus-setup.service' /tmp/systemctl.log
}

# check_started [again] -- again: a reconfigure, which names only how to follow setup.
check_started() {
	setup_started || fail "setup was not started"
	grep -qF 'sudo portikus setup --follow' /tmp/install.log || fail "how to follow setup was not printed"
	if [ "${1:-}" = again ]; then
		! grep -qF 'admin-password' /tmp/install.log || fail "a reconfigure printed the first sign-in steps"
	else
		grep -qF 'sudo cat /etc/portikus/admin-password' /tmp/install.log || fail "the next steps were not printed"
	fi
}

check_not_started() {
	! setup_started || fail "setup was started with incomplete answers"
	grep -qF "$1" /tmp/install.log || fail "the missing item '$1' was not named"
	grep -qF 'dpkg-reconfigure portikus' /tmp/install.log || fail "the fix command was not printed"
}

# The ui-* scenarios: apt install in a 100 by 30 tmux session with the
# whiptail frontend, answered with key presses. ui_start medium also shows
# the questions a normal install skips.
UI_PRIORITY=high
ui_start() {
	UI_PRIORITY=${1:-high}
	tmux new-session -d -s ui -x 100 -y 30 \
		"DEBIAN_FRONTEND=dialog DEBIAN_PRIORITY=${1:-high} apt-get install -y -qq -o Dpkg::Use-Pty=0 /t/portikus.deb 2>/tmp/install.log; touch /tmp/ui-done; sleep 600"
}

# The screen's text as one line without the dialog border, so a phrase
# matches wherever whiptail wraps it.
screen() {
	tmux capture-pane -p -t ui | sed 's/^ *x //; s/ *x *$//' | tr -s ' \n' '  '
}

# wait_for TEXT [SECONDS] -- fails when TEXT is not on the screen in time (default 20 seconds).
wait_for() {
	for _ in $(seq $((${2:-20} * 5))); do
		screen | grep -qF -- "$1" && return 0
		sleep 0.2
	done
	screen >&2
	fail "the screen never showed: $1"
}

keys() {
	tmux send-keys -t ui "$@"
	sleep 0.3
}

typed() {
	tmux send-keys -t ui -l "$1"
	sleep 0.3
}

# Empties a text field that holds a suggestion.
clear_field() {
	for _ in $(seq 60); do
		tmux send-keys -t ui BSpace
	done
	sleep 0.3
}

ui_done() {
	for _ in $(seq 100); do
		[ ! -e /tmp/ui-done ] || return 0
		sleep 0.2
	done
	screen >&2
	fail "apt-get install did not finish"
}

# Welcome, then the web address and the suggested administrator email.
ui_first_screens() {
	wait_for "Welcome to Portikus"
	keys Enter
	wait_for "Web address of this server"
	clear_field
	typed "$1"
	keys Enter
	if [ "$UI_PRIORITY" = medium ]; then
		wait_for "Domain for student previews"
		keys Enter
		wait_for "trusted reverse proxy"
		keys Enter
		wait_for "Do all visitors arrive through a Cloudflare Tunnel"
		keys Enter
	fi
	wait_for "Email of the Portikus administrator"
	keys Enter
}

# The certificate screen, answered with its suggestion: Portikus's own authority.
ui_own_authority() {
	wait_for "HTTPS certificate"
	screen | grep -qF "private networks only" || fail "the own authority is not marked for private networks"
	keys Enter
}

# A server with one empty 500 GiB disk, /dev/sdb, and no volume group.
fake_one_disk() {
	cat >/usr/local/bin/lsblk <<'STUB'
#!/bin/sh
case "$*" in
"-dnp -o NAME,TYPE") echo "/dev/sdb disk" ;;
"-nro NAME /dev/sdb") echo sdb ;;
"-dno RO /dev/sdb") echo " 0" ;;
"-dno FSTYPE,PTTYPE,MOUNTPOINT /dev/sdb") echo "" ;;
"-dnbo SIZE /dev/sdb") echo 536870912000 ;;
*) exec /usr/bin/lsblk "$@" ;;
esac
STUB
	chmod 0755 /usr/local/bin/lsblk
}

case "$scenario" in
dex-file)
	install_with <<'EOF'
portikus portikus/public_host string portikus.example.edu
portikus portikus/admin_email string root@example.edu
portikus portikus/tls select internal
portikus portikus/provider select dex
portikus portikus/storage select file
portikus portikus/storage_size string 1
EOF
	check_modes
	expect "$CONFIG" portikus_public_host '"portikus.example.edu"'
	expect "$CONFIG" portikus_admin_email '"root@example.edu"'
	expect "$CONFIG" portikus_tls '"internal"'
	expect "$CONFIG" portikus_dex_upstream '"none"'
	expect "$CONFIG" portikus_storage '"file"'
	expect "$CONFIG" portikus_storage_size 1
	expect "$CONFIG" portikus_storage_confirm null
	expect "$CONFIG" portikus_registry_cache_gib 20
	expect "$CONFIG" portikus_dex_upstream_client_id null
	[ "$(python3 -c 'import yaml; print(yaml.safe_load(open("/etc/portikus/secrets.yaml")))')" = "{}" ] ||
		fail "secrets.yaml is not empty for a local-accounts site"
	check_started
	# apt runs postinst on a pseudo-terminal, so each line ends in a carriage return.
	grep -qE $'^  3\\. Sign in at https://portikus\\.example\\.edu\r?$' /tmp/install.log || fail "sign-in line missing"
	grep -qF 'as root@example.edu' /tmp/install.log || fail "sign-in email missing"
	# The closing message fits an 80-column terminal.
	long=$(sed -n '/Portikus setup is running/,$p' /tmp/install.log | awk 'length > 78')
	[ -z "$long" ] || fail "the closing message has a line over 78 columns: $long"
	;;
entra-vg)
	install_with <<'EOF'
portikus portikus/public_host string portikus.example.edu
portikus portikus/tls select letsencrypt
portikus portikus/acme_email string certs@example.edu
portikus portikus/cloudflare_api_token password CF-TOKEN-entra-0123456789abcdef
portikus portikus/provider select entra
portikus portikus/entra_tenant_id string 12345678-90ab-cdef-1234-567890abcdef
portikus portikus/client_id string entra-client-id
portikus portikus/client_secret password ENTRA-SECRET-0123456789abcdef
portikus portikus/storage select data-vg
portikus portikus/registry_cache_gib string 12
EOF
	check_modes
	expect "$CONFIG" portikus_registry_cache_gib 12
	expect "$CONFIG" portikus_admin_email '"admin@portikus.example.edu"'
	expect "$CONFIG" portikus_tls '"letsencrypt"'
	expect "$CONFIG" portikus_acme_email '"certs@example.edu"'
	expect "$CONFIG" portikus_dex_upstream '"entra"'
	expect "$CONFIG" portikus_entra_tenant_id '"12345678-90ab-cdef-1234-567890abcdef"'
	expect "$CONFIG" portikus_dex_upstream_client_id '"entra-client-id"'
	expect "$CONFIG" portikus_storage '"data-vg"'
	expect "$CONFIG" portikus_oidc_student_group null
	expect "$CONFIG" portikus_entra_role_source null
	expect "$SECRETS" portikus_cloudflare_api_token '"CF-TOKEN-entra-0123456789abcdef"'
	expect "$SECRETS" portikus_dex_upstream_client_secret '"ENTRA-SECRET-0123456789abcdef"'
	check_no_leak CF-TOKEN-entra-0123456789abcdef ENTRA-SECRET-0123456789abcdef
	check_started
	;;
google-disk)
	mkdir -p /etc/ssl/portikus
	echo cert >/etc/ssl/portikus/cert.pem
	echo key >/etc/ssl/portikus/key.pem
	install_with <<'EOF'
portikus portikus/public_host string portikus.example.edu
portikus portikus/tls select files
portikus portikus/tls_cert string /etc/ssl/portikus/cert.pem
portikus portikus/tls_key string /etc/ssl/portikus/key.pem
portikus portikus/provider select google
portikus portikus/google_domains string example.edu students.example.edu
portikus portikus/client_id string google-client-id.apps.googleusercontent.com
portikus portikus/client_secret password GOOGLE-SECRET-0123456789abcdef
portikus portikus/google_admin_email string groups-reader@example.edu
portikus portikus/student_group string Students@Example.edu
portikus portikus/instructor_group string staff@example.edu
portikus portikus/admin_group string it@example.edu
portikus portikus/storage select /dev/nvme1n1
portikus portikus/storage_confirm boolean true
EOF
	check_modes
	expect "$CONFIG" portikus_tls '"files"'
	expect "$CONFIG" portikus_tls_cert '"/etc/ssl/portikus/cert.pem"'
	expect "$CONFIG" portikus_tls_key '"/etc/ssl/portikus/key.pem"'
	expect "$CONFIG" portikus_acme_email null
	expect "$CONFIG" portikus_dex_upstream '"google"'
	expect "$CONFIG" portikus_google_domains '["example.edu", "students.example.edu"]'
	# Google returns group emails in lowercase, and Dex matches them exactly.
	expect "$CONFIG" portikus_google_admin_email '"groups-reader@example.edu"'
	expect "$CONFIG" portikus_oidc_student_group '"students@example.edu"'
	expect "$CONFIG" portikus_storage '"/dev/nvme1n1"'
	expect "$CONFIG" portikus_storage_confirm true
	expect "$SECRETS" portikus_cloudflare_api_token null
	expect "$SECRETS" portikus_dex_upstream_client_secret '"GOOGLE-SECRET-0123456789abcdef"'
	check_no_leak GOOGLE-SECRET-0123456789abcdef
	check_started
	;;
ldap-unconfirmed)
	install_with <<'EOF'
portikus portikus/public_host string portikus.example.edu
portikus portikus/tls select internal
portikus portikus/provider select ldap
portikus portikus/ldap_host string ad.example.edu:636
portikus portikus/ldap_schema select ad
portikus portikus/ldap_ip_allow string 10.0.0.5, 10.0.1.0/24
portikus portikus/ldap_bind_dn string cn=portikus,ou=Services,dc=example,dc=edu
portikus portikus/ldap_bind_password password LDAP-PASSWORD-0123456789
portikus portikus/ldap_user_base_dn string ou=People,dc=example,dc=edu
portikus portikus/ldap_user_filter string (memberOf=cn=portikus-users,ou=Groups,dc=example,dc=edu)
portikus portikus/ldap_group_base_dn string ou=Groups,dc=example,dc=edu
portikus portikus/student_group string students
portikus portikus/storage select /dev/sdb
EOF
	check_modes
	expect "$CONFIG" portikus_dex_upstream '"ldap"'
	expect "$CONFIG" portikus_ldap_host '"ad.example.edu:636"'
	expect "$CONFIG" portikus_ldap_schema '"ad"'
	expect "$CONFIG" portikus_ldap_ip_allow '["10.0.0.5", "10.0.1.0/24"]'
	expect "$CONFIG" portikus_ldap_user_filter '"(memberOf=cn=portikus-users,ou=Groups,dc=example,dc=edu)"'
	expect "$CONFIG" portikus_ldap_root_ca '""'
	expect "$CONFIG" portikus_oidc_student_group '"students"'
	expect "$CONFIG" portikus_oidc_admin_group '"portikus-administrators"'
	expect "$CONFIG" portikus_storage_confirm false
	expect "$SECRETS" portikus_ldap_bind_password '"LDAP-PASSWORD-0123456789"'
	check_no_leak LDAP-PASSWORD-0123456789
	check_not_started "everything on /dev/sdb may be erased (storage_confirm)"
	;;
ldap-switch)
	# A new directory through dpkg-reconfigure is refused while accounts are
	# not carried over to it, with the way to do that; an unchanged one, and
	# one no account can reach, pass (SPEC.md section 24.13).
	install_with <<'EOF'
portikus portikus/public_host string portikus.example.edu
portikus portikus/tls select internal
portikus portikus/provider select ldap
portikus portikus/ldap_host string ad.example.edu
portikus portikus/ldap_schema select ad
portikus portikus/ldap_ip_allow string 10.0.0.5
portikus portikus/ldap_bind_dn string cn=portikus,ou=Services,dc=example,dc=edu
portikus portikus/ldap_bind_password password LDAP-PASSWORD-0123456789
portikus portikus/ldap_user_base_dn string ou=People,dc=example,dc=edu
portikus portikus/ldap_user_filter string (objectClass=person)
portikus portikus/storage select file
portikus portikus/storage_size string 1
EOF
	check_started
	# PostgreSQL holds one account from the directory, not yet carried over.
	adduser --system --group --no-create-home postgres >/dev/null
	python3 -c 'import base64; uid, conn = b"uid=ann,ou=People,dc=example,dc=edu", b"ldap"
print(base64.urlsafe_b64encode(b"\x0a" + bytes([len(uid)]) + uid + b"\x12" + bytes([len(conn)]) + conn).decode().rstrip("="))' >/tmp/dex-subjects
	chmod 0644 /tmp/dex-subjects
	cat >/usr/bin/psql <<'EOF'
#!/bin/sh
for a; do [ "$a" = -c ] && { echo 1; exit 0; }; done
sql=$(cat)
case "$sql" in
*upstream_issuer*) echo "accounts: $*" >>/tmp/psql.log; cat /tmp/dex-subjects ;;
esac
EOF
	chmod 0755 /usr/bin/psql
	# psql runs as postgres, which makes the log in /tmp.
	rm -f /tmp/psql.log
	DEBIAN_FRONTEND=noninteractive dpkg-reconfigure portikus >/tmp/install.log 2>&1 || {
		cat /tmp/install.log >&2
		fail "an unchanged directory was refused"
	}
	! grep -qsF accounts: /tmp/psql.log || fail "an unchanged directory read the accounts"
	ui_new_directory() {
		: >/tmp/systemctl.log
		rm -f /tmp/ui-done
		tmux kill-server 2>/dev/null || true
		tmux new-session -d -s ui -x 100 -y 30 \
			"DEBIAN_FRONTEND=dialog dpkg-reconfigure portikus 2>/tmp/install.log; touch /tmp/ui-done; sleep 600"
		# Each earlier answer as it was, one screen at a time.
		for _ in $(seq 40); do
			before=$(screen)
			case "$before" in *"Directory server:"*) break ;; esac
			keys Enter
			for _ in $(seq 50); do [ "$(screen)" = "$before" ] || break; sleep 0.1; done
		done
		wait_for "Directory server:"
		clear_field
		typed "$1"
		# Every later answer as it was, through the summary.
		for _ in $(seq 40); do
			[ ! -e /tmp/ui-done ] || return 0
			keys Enter
		done
		ui_done
	}
	ui_new_directory ad2.example.edu
	grep -qF 'accounts: ' /tmp/psql.log || fail "the accounts were not read"
	grep -qF 'namespace=ldap:ad2.example.edu:636/ou=people,dc=example,dc=edu' /tmp/psql.log ||
		fail "the accounts were not counted against the new directory: $(cat /tmp/psql.log)"
	grep -qF '1 LDAP account is not yet carried over to the new directory' /tmp/install.log ||
		{ cat /tmp/install.log >&2; fail "the refusal did not name the account"; }
	grep -qF "Admin page's Sign-in tab" /tmp/install.log || fail "the refusal did not name the admin page"
	grep -qF 'These are the same people' /tmp/install.log || fail "the refusal did not say how to carry accounts over"
	grep -qF 'Carry accounts over' /tmp/install.log || fail "the refusal did not name the LDAP carry-over"
	grep -qF "Admin page's Users tab" /tmp/install.log || fail "the refusal did not name the Users tab"
	grep -qF 'Remove user' /tmp/install.log || fail "the refusal did not say how to remove accounts"
	expect "$CONFIG" portikus_ldap_host '"ad.example.edu"'
	! setup_started || fail "setup was started after the refusal"
	check_no_leak LDAP-PASSWORD-0123456789
	# Once no account is left to carry over, the same change is saved.
	: >/tmp/dex-subjects
	ui_new_directory ad2.example.edu
	expect "$CONFIG" portikus_ldap_host '"ad2.example.edu"'
	setup_started || { cat /tmp/install.log >&2; fail "setup was not started for the new directory"; }
	expect "$SECRETS" portikus_ldap_bind_password '"LDAP-PASSWORD-0123456789"'
	# `portikus setup` checks portikus.yaml against the site view setup last
	# wrote, so a hand edit cannot skip the check either.
	cat >/etc/portikus/site-view.json <<'EOF'
{"version": 1, "provider": "ldap", "ldapHost": "ad2.example.edu", "ldapUserBaseDn": "ou=People,dc=example,dc=edu"}
EOF
	printf '#!/bin/sh\necho "ansible ran"\n' >/usr/local/bin/ansible-playbook
	chmod 0755 /usr/local/bin/ansible-playbook
	sh /usr/bin/portikus setup >/tmp/setup.log 2>&1 || { cat /tmp/setup.log >&2; fail "setup refused the settings in force"; }
	grep -qx 'ansible ran' /tmp/setup.log || fail "setup did not run the play"
	python3 -c 'import base64; uid, conn = b"uid=ann,ou=People,dc=example,dc=edu", b"ldap"
print(base64.urlsafe_b64encode(b"\x0a" + bytes([len(uid)]) + uid + b"\x12" + bytes([len(conn)]) + conn).decode().rstrip("="))' >/tmp/dex-subjects
	sed -i 's/^portikus_ldap_host: .*/portikus_ldap_host: ad3.example.edu/' "$CONFIG"
	if sh /usr/bin/portikus setup >/tmp/setup.log 2>&1; then
		fail "setup applied a hand-edited directory with an account not carried over"
	fi
	! grep -qx 'ansible ran' /tmp/setup.log || fail "setup ran the play after refusing"
	grep -qF 'Setup did not run' /tmp/setup.log || { cat /tmp/setup.log >&2; fail "setup did not say why it stopped"; }
	grep -qF '1 LDAP account is not yet carried over to the new directory' /tmp/setup.log ||
		fail "setup's refusal did not name the account"
	# The admin page's open trial of those settings is the root job's to apply.
	mkdir -p /var/lib/portikus/site-state
	printf '{"id": "0b8d7c1e-3f4a-4b5c-8d9e-0f1a2b3c4d5e", "config": "%s"}\n' "$(sha256sum "$CONFIG" | cut -d' ' -f1)" \
		>/var/lib/portikus/site-state/trial.json
	sh /usr/bin/portikus setup >/tmp/setup.log 2>&1 || { cat /tmp/setup.log >&2; fail "setup refused the admin page's trial"; }
	;;
oidc-missing-secret)
	install_with <<'EOF'
portikus portikus/public_host string portikus.example.edu
portikus portikus/tls select internal
portikus portikus/provider select oidc
portikus portikus/oidc_issuer string https://login.example.edu/realms/main
portikus portikus/client_id string portikus
portikus portikus/storage select file
portikus portikus/storage_size string 2
EOF
	check_modes
	expect "$CONFIG" portikus_dex_upstream '"oidc"'
	expect "$CONFIG" portikus_dex_upstream_issuer '"https://login.example.edu/realms/main"'
	expect "$CONFIG" portikus_oidc_upstream_groups_claim '"groups"'
	expect "$CONFIG" portikus_oidc_instructor_group '"portikus-instructors"'
	check_not_started "the client secret (client_secret)"
	;;
reconfigure)
	install_with <<'EOF'
portikus portikus/public_host string portikus.example.edu
portikus portikus/tls select internal
portikus portikus/provider select oidc
portikus portikus/oidc_issuer string https://login.example.edu/realms/main
portikus portikus/client_id string portikus
portikus portikus/client_secret password OIDC-SECRET-0123456789abcdef
portikus portikus/storage select file
portikus portikus/storage_size string 3
EOF
	check_started
	# An operator's own key and a hand edit of an answer both survive.
	cat >>"$CONFIG" <<'EOF'
portikus_public_port: 8443
EOF
	sed -i 's/^portikus_public_host: .*/portikus_public_host: lab.example.edu/' "$CONFIG"
	: >/tmp/systemctl.log
	# A blank password keeps the stored secret.
	echo 'portikus portikus/client_secret password ' | debconf-set-selections
	DEBIAN_FRONTEND=noninteractive dpkg-reconfigure portikus >/tmp/install.log 2>&1 || {
		cat /tmp/install.log >&2
		fail "dpkg-reconfigure failed"
	}
	check_modes
	expect "$CONFIG" portikus_public_port 8443
	expect "$CONFIG" portikus_public_host '"lab.example.edu"'
	expect "$CONFIG" portikus_preview_suffix null
	debconf-show portikus | grep -qF 'preview_suffix: preview.lab.example.edu' ||
		fail "the suggested preview domain did not follow the hand-edited web address"
	expect "$CONFIG" portikus_storage_size 3
	expect "$SECRETS" portikus_dex_upstream_client_secret '"OIDC-SECRET-0123456789abcdef"'
	check_no_leak OIDC-SECRET-0123456789abcdef
	check_started again
	# Switching to local accounts drops the provider's settings and secret.
	echo 'portikus portikus/provider select dex' | debconf-set-selections
	sed -i 's/^portikus_dex_upstream: .*/portikus_dex_upstream: none/' "$CONFIG"
	DEBIAN_FRONTEND=noninteractive dpkg-reconfigure portikus >/tmp/install.log 2>&1 || fail "second reconfigure failed"
	expect "$CONFIG" portikus_dex_upstream '"none"'
	expect "$CONFIG" portikus_dex_upstream_issuer null
	expect "$CONFIG" portikus_public_port 8443
	expect "$SECRETS" portikus_dex_upstream_client_secret null
	;;
no-debconf-keys)
	# A portikus.yaml that holds none of the debconf keys must not stop the config script.
	mkdir -p /etc/portikus
	echo 'portikus_public_port: 8443' >"$CONFIG"
	install_with <<'EOF'
portikus portikus/public_host string portikus.example.edu
portikus portikus/tls select internal
portikus portikus/provider select dex
portikus portikus/storage select file
portikus portikus/storage_size string 1
EOF
	expect "$CONFIG" portikus_public_port 8443
	expect "$CONFIG" portikus_public_host '"portikus.example.edu"'
	check_started
	grep -qE $'^  3\\. Sign in at https://portikus\\.example\\.edu:8443\r?$' /tmp/install.log ||
		fail "the sign-in address lacks the hand-set port"
	;;
unanswered)
	# A non-interactive install with no preseed, as `make deploy-app` does.
	install_with </dev/null
	[ ! -e "$CONFIG" ] || { cat /tmp/install.log; fail "portikus.yaml was written from defaults"; }
	[ ! -e "$SECRETS" ] || fail "secrets.yaml was written from defaults"
	! setup_started || fail "setup was started with no answers"
	grep -qF 'Portikus is not configured yet: run dpkg-reconfigure portikus' /tmp/install.log ||
		fail "the not-configured line was not printed"
	;;
unconfigured-secret)
	# A secret preseeded without the web address: setup does not start, and
	# the secret still leaves debconf.
	install_with <<'EOF'
portikus portikus/client_secret password UNUSED-SECRET-0123456789abcdef
EOF
	[ ! -e "$CONFIG" ] || fail "portikus.yaml was written without a web address"
	! setup_started || fail "setup was started with no web address"
	check_no_leak UNUSED-SECRET-0123456789abcdef
	;;
setup-running)
	# A change made while setup still runs is not applied, and postinst says so.
	echo portikus-setup.service >/tmp/active-units
	install_with <<'EOF'
portikus portikus/public_host string portikus.example.edu
portikus portikus/tls select internal
portikus portikus/provider select dex
portikus portikus/storage select file
portikus portikus/storage_size string 1
EOF
	! setup_started || fail "setup was started while it was already running"
	grep -qF 'Setup is already running with the earlier answers; when it ends, run: sudo portikus setup' /tmp/install.log ||
		fail "the already-running line was not printed"
	! grep -qF 'is running in the background' /tmp/install.log || fail "postinst claimed the change is being applied"
	;;
worker-account)
	# The worker has its own account, outside the portikus group that opens
	# the backup key socket (ADR 0044).
	install_with <<'EOF'
portikus portikus/public_host string portikus.example.edu
portikus portikus/tls select internal
portikus portikus/provider select dex
portikus portikus/storage select file
portikus portikus/storage_size string 1
EOF
	[ "$(getent passwd portikus-worker | cut -d: -f7)" = /usr/sbin/nologin ] || fail "no portikus-worker system account"
	[ "$(id -nG portikus-worker)" = portikus-worker ] || fail "portikus-worker is in groups: $(id -nG portikus-worker)"
	# An upgrade from a release whose worker ran as portikus.
	old_url='DATABASE_URL=postgresql://portikus@/portikus?host=/var/run/postgresql'
	printf 'NODE_ENV=production\n%s\n' "$old_url" >/etc/portikus/worker.env
	chown root:portikus /etc/portikus/worker.env
	chmod 0640 /etc/portikus/worker.env
	# With no PostgreSQL yet the settings stay as they were, and it says so.
	DEBIAN_FRONTEND=noninteractive dpkg-reconfigure portikus >/tmp/install.log 2>&1 || fail "reconfigure failed"
	grep -qxF "$old_url" /etc/portikus/worker.env || fail "worker.env changed with no database role"
	grep -qF 'could not add the portikus-worker database role' /tmp/install.log || fail "no warning without PostgreSQL"
	[ "$(stat -c '%a %U %G' /etc/portikus/worker.env)" = "640 root portikus-worker" ] ||
		fail "worker.env is $(stat -c '%a %U %G' /etc/portikus/worker.env)"
	# With PostgreSQL, the role is made first, then the settings name it, and
	# it gets only the worker's grants.  A query (-c) finds the role.
	adduser --system --group --no-create-home postgres >/dev/null
	cat >/usr/bin/psql <<'EOF'
#!/bin/sh
for a; do [ "$a" = -c ] && { echo 1; exit 0; }; done
{ id -un; echo "args: $*"; cat; } >>/tmp/psql.log
EOF
	chmod 0755 /usr/bin/psql
	chown root:portikus /etc/portikus/worker.env
	DEBIAN_FRONTEND=noninteractive dpkg-reconfigure portikus >/tmp/install.log 2>&1 || fail "second reconfigure failed"
	grep -qx postgres /tmp/psql.log || fail "psql did not run as postgres"
	grep -qF 'CREATE ROLE "portikus-worker" LOGIN;' /tmp/psql.log || fail "the worker's role was not made"
	! grep -qF 'GRANT portikus TO' /tmp/psql.log || fail "the worker's role was made a member of portikus"
	grep -qF 'REVOKE portikus FROM "portikus-worker";' /tmp/psql.log || fail "the worker's grants were not applied"
	# The file has its own transaction; one around it all would keep the
	# membership whenever a grant failed.
	! grep -qE '^args: (.* )?(-1|--single-transaction)( |$)' /tmp/psql.log || fail "psql ran the grants in a single transaction"
	grep -qxF 'DATABASE_URL=postgresql://portikus-worker@/portikus?host=/var/run/postgresql' /etc/portikus/worker.env ||
		fail "worker.env does not name the portikus-worker role"
	grep -qxF 'NODE_ENV=production' /etc/portikus/worker.env || fail "worker.env lost its other lines"
	[ "$(stat -c '%a %U %G' /etc/portikus/worker.env)" = "640 root portikus-worker" ] ||
		fail "worker.env is $(stat -c '%a %U %G' /etc/portikus/worker.env)"
	# The move is done once; the grants are applied on every configure.
	rm -f /tmp/psql.log
	DEBIAN_FRONTEND=noninteractive dpkg-reconfigure portikus >/tmp/install.log 2>&1 || fail "third reconfigure failed"
	! grep -qF 'CREATE ROLE' /tmp/psql.log || fail "the role was made again after the move"
	grep -qF 'REVOKE portikus FROM "portikus-worker";' /tmp/psql.log || fail "the grants were not applied again"
	;;
alerts-upgrade)
	# An upgrade from a release that kept alerts in alerts.env: notify.json is
	# made before the API restarts, since setup may stop before it does (ADR 0052).
	install_with <<'EOF'
portikus portikus/public_host string portikus.example.edu
portikus portikus/tls select internal
portikus portikus/provider select dex
portikus portikus/storage select file
portikus portikus/storage_size string 1
EOF
	[ ! -e /etc/portikus/notify.json ] || fail "notify.json was made with no alerts.env"
	printf 'ALERT_PUSHOVER_USER_KEY=\nALERT_PUSHOVER_APP_TOKEN=\nALERT_WEBHOOK_URL=https://hooks.example.com/services/x\n' \
		>/etc/portikus/alerts.env
	echo portikus-api.service >/tmp/running-units
	: >/tmp/systemctl.log
	DEBIAN_FRONTEND=noninteractive dpkg-reconfigure portikus >/tmp/install.log 2>&1 || fail "reconfigure failed"
	grep -qF '"url": "https://hooks.example.com/services/x"' /etc/portikus/notify.json ||
		fail "notify.json does not hold the webhook from alerts.env"
	[ "$(stat -c '%a %U %G' /etc/portikus/notify.json)" = "640 root portikus-notify" ] ||
		fail "notify.json is $(stat -c '%a %U %G' /etc/portikus/notify.json)"
	[ "$(grep -A1 -xF 'restart portikus-api.service' /tmp/systemctl.log | tail -1)" = "notify.json present" ] ||
		fail "the API restarted before notify.json was made"
	! grep -qF 'alerts are off' /tmp/install.log || fail "a good seed printed the warning"
	# A notify.json that exists is the admin page's; the old file is not read again.
	printf 'ALERT_WEBHOOK_URL=https://other.example.com/y\n' >/etc/portikus/alerts.env
	DEBIAN_FRONTEND=noninteractive dpkg-reconfigure portikus >/tmp/install.log 2>&1 || fail "second reconfigure failed"
	! grep -qF other.example.com /etc/portikus/notify.json || fail "an existing notify.json was replaced"
	# Older releases took a webhook on any port; the job takes only 443 (ADR 0052),
	# so the install completes and says alerts are off.
	rm /etc/portikus/notify.json
	printf 'ALERT_WEBHOOK_URL=https://hooks.example.com:8443/x\n' >/etc/portikus/alerts.env
	DEBIAN_FRONTEND=noninteractive dpkg-reconfigure portikus >/tmp/install.log 2>&1 || fail "the install failed on a refused webhook"
	[ ! -e /etc/portikus/notify.json ] || fail "notify.json was made from a refused webhook"
	grep -qF 'Warning: alerts are off until this is fixed' /tmp/install.log || fail "no warning for a refused webhook"
	grep -qF 'were refused: invalid_webhook.' /tmp/install.log || fail "the warning does not name the problem"
	long=$(sed -n '/Warning: alerts are off/,/sudo portikus setup/p' /tmp/install.log | awk 'length > 78')
	[ -z "$long" ] || fail "the warning has a line over 78 columns: $long"
	grep -qF 'port 443' /tmp/install.log || fail "the warning does not name the 443 rule"
	! grep -qF 'hooks.example.com' /tmp/install.log || fail "the warning printed the webhook URL"
	;;
restart-failure)
	# A unit that will not restart is named with a journalctl hint, and the
	# install still ends with setup started (SPEC.md section 21.12).
	install_with <<'EOF'
portikus portikus/public_host string portikus.example.edu
portikus portikus/tls select internal
portikus portikus/provider select dex
portikus portikus/storage select file
portikus portikus/storage_size string 1
EOF
	printf '%s\n' portikus-api.service portikus-worker.service >/tmp/running-units
	printf '%s\n' portikus-api.service portikus-worker.service portikus-registry-hub.service >/tmp/failing-units
	: >/tmp/systemctl.log
	DEBIAN_FRONTEND=noninteractive dpkg-reconfigure portikus >/tmp/install.log 2>&1 || fail "reconfigure failed on a restart that failed"
	for unit in portikus-api.service portikus-worker.service portikus-registry-hub.service; do
		grep -qxF "portikus: could not restart $unit; see journalctl -u $unit" /tmp/install.log ||
			fail "no message for $unit, whose restart failed"
	done
	! grep -qF 'could not restart portikus-controller.service' /tmp/install.log || fail "a message for a unit that was not running"
	! grep -qF 'could not restart portikus-registry-ghcr.service' /tmp/install.log || fail "a message for a restart that worked"
	grep -qxF 'start --no-block portikus-setup.service' /tmp/systemctl.log || fail "setup did not start after a failed restart"
	;;
tls-default)
	# A preseed without the certificate question gets Portikus's own authority.
	install_with <<'EOF'
portikus portikus/public_host string portikus.example.edu
portikus portikus/provider select dex
portikus portikus/storage select file
portikus portikus/storage_size string 1
EOF
	expect "$CONFIG" portikus_tls '"internal"'
	expect "$CONFIG" portikus_acme_email null
	check_started
	grep -qF "meant for a private network" /tmp/install.log || fail "no warning about the own authority"
	;;
pending-certificate)
	# While the local administrator waits for the public certificate, the
	# install answers still own it (SPEC.md 24.10): a reconfigure keeps the
	# stored token and starts setup, which seeds the certificate again.
	install_with <<'EOF'
portikus portikus/public_host string portikus.example.edu
portikus portikus/tls select letsencrypt
portikus portikus/acme_email string certs@example.edu
portikus portikus/cloudflare_api_token password CF-TOKEN-pending-0123456789abcdef
portikus portikus/provider select dex
portikus portikus/storage select file
portikus portikus/storage_size string 1
EOF
	check_started
	mkdir -p /etc/portikus/certificate
	echo '{"source": "acme"}' >/etc/portikus/certificate/settings.json
	echo admin@portikus.example.edu >/etc/portikus/certificate/admin-pending
	: >/tmp/systemctl.log
	DEBIAN_FRONTEND=noninteractive dpkg-reconfigure portikus >/tmp/install.log 2>&1 || {
		cat /tmp/install.log >&2
		fail "dpkg-reconfigure failed"
	}
	expect "$SECRETS" portikus_cloudflare_api_token '"CF-TOKEN-pending-0123456789abcdef"'
	expect "$CONFIG" portikus_tls '"letsencrypt"'
	check_no_leak CF-TOKEN-pending-0123456789abcdef
	check_started again
	;;
seeded-certificate)
	# Once setup has seeded the certificate, the admin page owns it: a
	# reconfigure with no Cloudflare token still starts setup.  A seed cut
	# short after the secrets counts too, as setup and the job check.
	install_with <<'EOF'
portikus portikus/public_host string portikus.example.edu
portikus portikus/tls select letsencrypt
portikus portikus/acme_email string certs@example.edu
portikus portikus/provider select dex
portikus portikus/storage select file
portikus portikus/storage_size string 1
EOF
	check_not_started "the Cloudflare API token (cloudflare_api_token)"
	mkdir -p /etc/portikus/certificate/secrets
	: >/tmp/systemctl.log
	DEBIAN_FRONTEND=noninteractive dpkg-reconfigure portikus >/tmp/install.log 2>&1 || {
		cat /tmp/install.log >&2
		fail "dpkg-reconfigure failed"
	}
	expect "$SECRETS" portikus_cloudflare_api_token null
	check_started again
	;;
ui-reconfigure-seeded)
	# dpkg-reconfigure asks at low priority, but never the certificate
	# questions once the admin page owns the certificate.
	install_with <<'EOF'
portikus portikus/public_host string portikus.example.edu
portikus portikus/tls select letsencrypt
portikus portikus/acme_email string certs@example.edu
portikus portikus/cloudflare_api_token password CF-TOKEN-seeded-0123456789abcdef
portikus portikus/provider select dex
portikus portikus/storage select file
portikus portikus/storage_size string 1
EOF
	mkdir -p /etc/portikus/certificate
	echo '{"source": "acme"}' >/etc/portikus/certificate/settings.json
	tmux new-session -d -s ui -x 100 -y 30 \
		"DEBIAN_FRONTEND=dialog dpkg-reconfigure portikus 2>/tmp/install.log; touch /tmp/ui-done; sleep 600"
	UI_PRIORITY=medium
	ui_first_screens portikus.example.edu
	wait_for "How people sign in"
	keys Enter
	# A choice of one, the file, is not shown.
	wait_for "Size of the storage file"
	keys Enter
	wait_for "Size of the Docker image cache"
	keys Enter
	wait_for "Save these answers and start setup?"
	screen | grep -qF "Certificate: as set on the Certificate admin page" ||
		fail "the summary does not say the admin page owns the certificate"
	keys Enter
	ui_done
	# The root job holds the token now, so the answers keep no copy.
	expect "$SECRETS" portikus_cloudflare_api_token null
	check_no_leak CF-TOKEN-seeded-0123456789abcdef
	;;
ui-storage-default)
	# With exactly one empty disk the suggestion is still the file, and the
	# erase question still defaults to No. A normal install asks for the
	# certificate (SPEC.md 24.10), suggesting Portikus's own authority.
	fake_one_disk
	ui_start
	ui_first_screens portikus.example.edu
	ui_own_authority
	wait_for "How people sign in"
	keys Escape
	wait_for "HTTPS certificate"
	keys Escape
	wait_for "Email of the Portikus administrator"
	keys Enter
	ui_own_authority
	wait_for "How people sign in"
	keys Enter
	wait_for "Where to keep student files"
	screen | grep -qF "/dev/sdb - an empty disk of 500 GiB" || fail "the empty disk is not offered"
	keys Enter
	wait_for "Size of the storage file"
	keys Escape
	wait_for "Where to keep student files"
	keys Up Enter
	wait_for "Erase /dev/sdb?"
	keys Enter
	wait_for "Size of the Docker image cache"
	keys Enter
	wait_for "Save these answers and start setup?"
	screen | grep -qF "NOT confirmed" || fail "the erase question did not default to No"
	screen | grep -qF "Certificate: Portikus's own authority" || fail "the summary does not show the own authority"
	keys Enter
	ui_done
	expect "$CONFIG" portikus_storage '"/dev/sdb"'
	expect "$CONFIG" portikus_storage_confirm false
	expect "$CONFIG" portikus_tls '"internal"'
	;;
ui-cache-small-disk)
	# With 6 GiB free the cache question still accepts 1 GiB (setup shrinks
	# or turns off what does not fit), and refuses more.
	fake_one_disk
	cat >/usr/local/bin/df <<'STUB'
#!/bin/sh
[ "$*" = "-B1 --output=avail /var/lib" ] && { echo " Avail"; echo "6442450944"; exit 0; }
exec /usr/bin/df "$@"
STUB
	chmod 0755 /usr/local/bin/df
	ui_start
	ui_first_screens portikus.example.edu
	ui_own_authority
	wait_for "How people sign in"
	keys Enter
	wait_for "Where to keep student files"
	keys Up Enter
	wait_for "Erase /dev/sdb?"
	keys Enter
	wait_for "Size of the Docker image cache"
	clear_field
	typed 2
	keys Enter
	wait_for "Give a size from 1 to 1 GiB"
	keys Enter
	wait_for "Size of the Docker image cache"
	clear_field
	typed 1
	keys Enter
	wait_for "Save these answers and start setup?"
	keys Enter
	ui_done
	expect "$CONFIG" portikus_registry_cache_gib 1
	;;
ui-cache-existing-file)
	# Setup's rule: free space plus the old cache file, less 10 GiB.  With
	# 11 GiB free and a 1 GiB file, 2 GiB is exactly the limit and 3 is over.
	fake_one_disk
	fallocate -l 1G /var/lib/portikus-registry.img
	cat >/usr/local/bin/df <<'STUB'
#!/bin/sh
[ "$*" = "-B1 --output=avail /var/lib" ] && { echo " Avail"; echo "11811160064"; exit 0; }
exec /usr/bin/df "$@"
STUB
	chmod 0755 /usr/local/bin/df
	ui_start
	ui_first_screens portikus.example.edu
	ui_own_authority
	wait_for "How people sign in"
	keys Enter
	wait_for "Where to keep student files"
	keys Up Enter
	wait_for "Erase /dev/sdb?"
	keys Enter
	wait_for "Size of the Docker image cache"
	clear_field
	typed 3
	keys Enter
	wait_for "Give a size from 1 to 2 GiB"
	keys Enter
	wait_for "Size of the Docker image cache"
	clear_field
	typed 2
	keys Enter
	wait_for "Save these answers and start setup?"
	keys Enter
	ui_done
	expect "$CONFIG" portikus_registry_cache_gib 2
	;;
ui-host-short)
	# A host name without a dot is not suggested, so typing the name works.
	ui_start
	wait_for "Welcome to Portikus"
	keys Enter
	wait_for "Web address of this server"
	typed portikus.example.edu
	keys Enter
	wait_for "Email of the Portikus administrator"
	screen | grep -qF "admin@portikus.example.edu" || fail "the web address was not what was typed"
	;;
ui-host-full)
	ui_start
	wait_for "Welcome to Portikus"
	keys Enter
	wait_for "Web address of this server"
	wait_for "lab.example.edu"
	keys Enter
	wait_for "admin@lab.example.edu"
	;;
ui-email)
	# One email rule, zod's, which the certificate job and the admin page use:
	# a doubled dot is refused and an apostrophe is allowed.
	#
	# Before python3 is unpacked on a first install, is_email falls back to
	# case and grep; run the shipped function with python3 out of reach. grep
	# matches line by line, so a value with a line break must be refused.
	dpkg-deb -e /t/portikus.deb /tmp/control
	sed -n '/^is_email() {/,/^}/p' /tmp/control/config >/tmp/is-email.sh
	[ -s /tmp/is-email.sh ] || fail "is_email was not found in the shipped config script"
	mkdir /tmp/no-python
	ln -s "$(command -v grep)" /tmp/no-python/grep
	fallback_email() {
		PATH=/tmp/no-python /bin/sh -c '. /tmp/is-email.sh; is_email "$1"' sh "$1"
	}
	! PATH=/tmp/no-python command -v python3 >/dev/null || fail "python3 is still reachable"
	fallback_email "ok@example.edu" || fail "the fallback refused a good email"
	fallback_email "o'neil+certs@example.edu" || fail "the fallback refused an apostrophe"
	! fallback_email "ops..team@example.edu" || fail "the fallback accepted a doubled dot"
	! fallback_email "$(printf 'x\nok@example.edu')" || fail "the fallback accepted a line break after junk"
	! fallback_email "$(printf 'ok@example.edu\nx')" || fail "the fallback accepted a line break before junk"
	ui_start
	wait_for "Welcome to Portikus"
	keys Enter
	wait_for "Web address of this server"
	clear_field
	typed portikus.example.edu
	keys Enter
	wait_for "Email of the Portikus administrator"
	clear_field
	typed ops..team@example.edu
	keys Enter
	wait_for "is not an email address"
	keys Enter
	wait_for "Email of the Portikus administrator"
	clear_field
	typed "o'neil@example.edu"
	keys Enter
	wait_for "HTTPS certificate"
	keys Down Enter
	wait_for "Email for Let's Encrypt"
	clear_field
	typed admin.@example.edu
	keys Enter
	wait_for "is not an email address"
	keys Enter
	wait_for "Email for Let's Encrypt"
	clear_field
	typed "o'neil+certs@example.edu"
	keys Enter
	wait_for "Cloudflare API token"
	typed CF-TOKEN-ui-0123456789abcdef
	keys Enter
	wait_for "How people sign in"
	keys Enter
	wait_for "Size of the storage file"
	clear_field
	typed 1
	keys Enter
	wait_for "Size of the Docker image cache"
	keys Enter
	wait_for "Save these answers and start setup?"
	keys Enter
	ui_done
	expect "$CONFIG" portikus_admin_email "\"o'neil@example.edu\""
	expect "$CONFIG" portikus_acme_email "\"o'neil+certs@example.edu\""
	check_started
	;;
ui-summary-no)
	# No on the summary returns to the first question with every answer
	# kept, the hidden token included.
	ui_start medium
	ui_first_screens portikus.example.edu
	wait_for "HTTPS certificate"
	keys Down Enter
	wait_for "Email for Let's Encrypt"
	keys Enter
	wait_for "Cloudflare API token"
	typed CF-TOKEN-ui-0123456789abcdef
	keys Enter
	wait_for "Cloudflare API token for the preview domain"
	keys Enter
	wait_for "How people sign in"
	keys Escape
	wait_for "Cloudflare API token for the preview domain"
	keys Escape
	wait_for "Leave blank to keep the value you entered"
	keys Enter
	wait_for "Cloudflare API token for the preview domain"
	keys Enter
	wait_for "How people sign in"
	keys Enter
	wait_for "Size of the storage file"
	clear_field
	typed 1
	keys Enter
	wait_for "Size of the Docker image cache"
	keys Enter
	wait_for "Save these answers and start setup?"
	keys Tab Enter
	wait_for "Web address of this server"
	wait_for "portikus.example.edu"
	clear_field
	typed lab.example.edu
	keys Enter
	# The suggested preview domain follows the new web address.
	wait_for "Domain for student previews"
	wait_for "preview.lab.example.edu"
	keys Enter
	wait_for "trusted reverse proxy"
	keys Enter
	wait_for "Do all visitors arrive through a Cloudflare Tunnel"
	keys Enter
	wait_for "Email of the Portikus administrator"
	screen | grep -qF "admin@portikus.example.edu" || fail "the administrator's email was not kept"
	keys Enter
	wait_for "HTTPS certificate"
	keys Enter
	wait_for "Email for Let's Encrypt"
	keys Enter
	wait_for "Cloudflare API token"
	keys Enter
	wait_for "Cloudflare API token for the preview domain"
	keys Enter
	wait_for "How people sign in"
	keys Enter
	wait_for "Size of the storage file"
	keys Enter
	wait_for "Size of the Docker image cache"
	keys Enter
	wait_for "Save these answers and start setup?"
	screen | grep -qF "https://lab.example.edu" || fail "the summary does not show the new web address"
	keys Enter
	ui_done
	grep -qF "only once the site serves its public certificate" /tmp/install.log ||
		fail "the wait for the public certificate was not explained"
	expect "$CONFIG" portikus_public_host '"lab.example.edu"'
	expect "$CONFIG" portikus_admin_email '"admin@portikus.example.edu"'
	expect "$CONFIG" portikus_storage_size 1
	expect "$SECRETS" portikus_cloudflare_api_token '"CF-TOKEN-ui-0123456789abcdef"'
	expect "$SECRETS" portikus_cloudflare_preview_api_token null
	expect "$CONFIG" portikus_preview_suffix null
	check_no_leak CF-TOKEN-ui-0123456789abcdef
	check_started
	;;
lab-preseed)
	# Previews under a registrable domain of their own, in a second Cloudflare
	# zone, behind a Cloudflare Tunnel connector.
	install_with <<'EOF'
portikus portikus/public_host string portikus.kitestringlabs.org
portikus portikus/preview_suffix string kitestringlabs.dev
portikus portikus/trusted_proxies string 10.20.20.10/32
portikus portikus/tunnel boolean true
portikus portikus/tls select letsencrypt
portikus portikus/acme_email string certs@example.edu
portikus portikus/cloudflare_api_token password CF-TOKEN-site-0123456789abcdef
portikus portikus/cloudflare_preview_api_token password CF-TOKEN-preview-0123456789abcdef
portikus portikus/provider select dex
portikus portikus/storage select file
portikus portikus/storage_size string 1
EOF
	check_modes
	expect "$CONFIG" portikus_preview_suffix '"kitestringlabs.dev"'
	expect "$CONFIG" portikus_trusted_proxies '["10.20.20.10/32"]'
	expect "$CONFIG" portikus_tunnel true
	expect "$SECRETS" portikus_cloudflare_api_token '"CF-TOKEN-site-0123456789abcdef"'
	expect "$SECRETS" portikus_cloudflare_preview_api_token '"CF-TOKEN-preview-0123456789abcdef"'
	check_no_leak CF-TOKEN-site-0123456789abcdef CF-TOKEN-preview-0123456789abcdef
	check_started
	# A reconfigure reads both back from portikus.yaml and keeps them.
	DEBIAN_FRONTEND=noninteractive dpkg-reconfigure portikus >/tmp/install.log 2>&1 || fail "dpkg-reconfigure failed"
	expect "$CONFIG" portikus_preview_suffix '"kitestringlabs.dev"'
	expect "$CONFIG" portikus_trusted_proxies '["10.20.20.10/32"]'
	expect "$CONFIG" portikus_tunnel true
	expect "$SECRETS" portikus_cloudflare_preview_api_token '"CF-TOKEN-preview-0123456789abcdef"'
	# Deleted from portikus.yaml by hand, the tunnel stays off: a direct
	# install writes no key.
	python3 -c 'import sys, yaml
d = yaml.safe_load(open(sys.argv[1]))
del d["portikus_tunnel"]
yaml.safe_dump(d, open(sys.argv[1], "w"))' "$CONFIG"
	DEBIAN_FRONTEND=noninteractive dpkg-reconfigure portikus >/tmp/install.log 2>&1 || fail "dpkg-reconfigure failed"
	expect "$CONFIG" portikus_tunnel null
	expect "$CONFIG" portikus_trusted_proxies '["10.20.20.10/32"]'
	;;
upgrade-preseed)
	# A preview domain and proxy preseeded before a non-interactive upgrade
	# are kept, though portikus.yaml does not hold them yet.
	install_with <<'EOF'
portikus portikus/public_host string portikus.kitestringlabs.org
portikus portikus/tls select internal
portikus portikus/provider select dex
portikus portikus/storage select file
portikus portikus/storage_size string 1
EOF
	expect "$CONFIG" portikus_preview_suffix null
	expect "$CONFIG" portikus_trusted_proxies null
	expect "$CONFIG" portikus_tunnel null
	debconf-set-selections <<'EOF'
portikus portikus/preview_suffix string kitestringlabs.dev
portikus portikus/trusted_proxies string 10.20.20.10/32
EOF
	DEBIAN_FRONTEND=noninteractive dpkg -i /t/portikus.deb >/tmp/install.log 2>&1 || {
		cat /tmp/install.log >&2
		fail "the upgrade failed"
	}
	expect "$CONFIG" portikus_preview_suffix '"kitestringlabs.dev"'
	expect "$CONFIG" portikus_trusted_proxies '["10.20.20.10/32"]'
	# Applied to the file, the preseed stops counting: the questions are no
	# longer marked seen.
	for question in preview_suffix trusted_proxies; do
		[ "$(seen "$question")" = false ] || fail "$question is still marked seen"
	done
	;;
upgrade-hand-delete)
	# A preview domain and proxy that reached portikus.yaml and were then
	# deleted by hand stay deleted: an upgrade does not bring the old answers
	# back, because a hand edit of the file wins.
	install_with <<'EOF'
portikus portikus/public_host string portikus.kitestringlabs.org
portikus portikus/preview_suffix string kitestringlabs.dev
portikus portikus/trusted_proxies string 10.20.20.10/32
portikus portikus/tls select internal
portikus portikus/provider select dex
portikus portikus/storage select file
portikus portikus/storage_size string 1
EOF
	expect "$CONFIG" portikus_preview_suffix '"kitestringlabs.dev"'
	expect "$CONFIG" portikus_trusted_proxies '["10.20.20.10/32"]'
	python3 -c 'import sys, yaml
d = yaml.safe_load(open(sys.argv[1]))
for key in ("portikus_preview_suffix", "portikus_trusted_proxies"):
    del d[key]
yaml.safe_dump(d, open(sys.argv[1], "w"))' "$CONFIG"
	DEBIAN_FRONTEND=noninteractive dpkg -i /t/portikus.deb >/tmp/install.log 2>&1 || {
		cat /tmp/install.log >&2
		fail "the upgrade failed"
	}
	expect "$CONFIG" portikus_preview_suffix null
	expect "$CONFIG" portikus_trusted_proxies null
	# A later hand edit of one key is kept by a reconfigure, the other stays off.
	echo 'portikus_trusted_proxies: [192.0.2.7/32]' >>"$CONFIG"
	DEBIAN_FRONTEND=noninteractive dpkg-reconfigure portikus >/tmp/install.log 2>&1 || fail "dpkg-reconfigure failed"
	expect "$CONFIG" portikus_trusted_proxies '["192.0.2.7/32"]'
	expect "$CONFIG" portikus_preview_suffix null
	;;
ui-move-hand-suffix)
	# A suffix written into portikus.yaml by hand stays when dpkg-reconfigure
	# moves the host, even though it equals the old host's default.
	install_with <<'EOF'
portikus portikus/public_host string portikus.example.edu
portikus portikus/tls select internal
portikus portikus/provider select dex
portikus portikus/storage select file
portikus portikus/storage_size string 1
EOF
	echo 'portikus_preview_suffix: preview.portikus.example.edu' >>"$CONFIG"
	tmux new-session -d -s ui -x 100 -y 30 \
		"DEBIAN_FRONTEND=dialog dpkg-reconfigure portikus 2>/tmp/install.log; touch /tmp/ui-done; sleep 600"
	wait_for "Welcome to Portikus"
	keys Enter
	wait_for "Web address of this server"
	clear_field
	typed lab.example.edu
	keys Enter
	wait_for "Domain for student previews"
	screen | grep -qF "preview.portikus.example.edu" || fail "the hand-set preview domain was replaced"
	keys Enter
	wait_for "trusted reverse proxy"
	keys Enter
	# A tunnel with no trusted addresses is refused, and No goes on.
	wait_for "Do all visitors arrive through a Cloudflare Tunnel"
	keys Left Enter
	wait_for "Please check that answer"
	keys Enter
	# The refused Yes is still the answer shown, so No is one step right.
	wait_for "Do all visitors arrive through a Cloudflare Tunnel"
	keys Right Enter
	wait_for "Email of the Portikus administrator"
	keys Enter
	ui_own_authority
	wait_for "How people sign in"
	keys Enter
	wait_for "Size of the storage file"
	keys Enter
	wait_for "Size of the Docker image cache"
	keys Enter
	wait_for "Save these answers and start setup?"
	keys Enter
	ui_done
	expect "$CONFIG" portikus_public_host '"lab.example.edu"'
	expect "$CONFIG" portikus_preview_suffix '"preview.portikus.example.edu"'
	;;
ui-preview)
	# The preview domain and proxy questions check their answers.
	ui_start medium
	wait_for "Welcome to Portikus"
	keys Enter
	wait_for "Web address of this server"
	clear_field
	typed portikus.kitestringlabs.org
	keys Enter
	wait_for "Domain for student previews"
	wait_for "preview.portikus.kitestringlabs.org"
	clear_field
	typed kitestringlabs.org
	keys Enter
	wait_for "cannot be the web address"
	keys Enter
	wait_for "Domain for student previews"
	clear_field
	typed kitestringlabs.dev
	keys Enter
	wait_for "trusted reverse proxy"
	typed "10.20.20.10"
	keys Enter
	wait_for "is not a network with a prefix length"
	keys Enter
	wait_for "trusted reverse proxy"
	clear_field
	typed "10.20.20.10/32 0.0.0.0/0"
	keys Enter
	wait_for "would trust every address"
	keys Enter
	wait_for "trusted reverse proxy"
	clear_field
	typed "10.20.20.10/32 2001:db8::/64"
	keys Enter
	wait_for "Do all visitors arrive through a Cloudflare Tunnel"
	keys Left Enter
	wait_for "Email of the Portikus administrator"
	keys Enter
	ui_own_authority
	wait_for "How people sign in"
	keys Enter
	wait_for "Size of the storage file"
	clear_field
	typed 1
	keys Enter
	wait_for "Size of the Docker image cache"
	keys Enter
	wait_for "Save these answers and start setup?"
	screen | grep -qF "Student previews: under kitestringlabs.dev" || fail "the summary does not show the preview domain"
	screen | grep -qF "Cloudflare Tunnel: HTTPS from the trusted addresses only" || fail "the summary does not show the tunnel"
	keys Enter
	ui_done
	expect "$CONFIG" portikus_preview_suffix '"kitestringlabs.dev"'
	expect "$CONFIG" portikus_trusted_proxies '["10.20.20.10/32", "2001:db8::/64"]'
	expect "$CONFIG" portikus_tunnel true
	;;
ui-cert)
	# The certificate and key must parse, and the key must match.
	echo "not a certificate" >/root/junk.pem
	openssl req -x509 -newkey rsa:2048 -nodes -subj /CN=portikus.example.edu -days 1 \
		-keyout /root/key.pem -out /root/cert.pem 2>/dev/null
	openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out /root/other.pem 2>/dev/null
	ui_start medium
	ui_first_screens portikus.example.edu
	wait_for "HTTPS certificate"
	keys Down Down Enter
	wait_for "Certificate file"
	typed /root/junk.pem
	keys Enter
	wait_for "is not a PEM certificate"
	keys Enter
	wait_for "Certificate file"
	clear_field
	typed /root/cert.pem
	keys Enter
	wait_for "Private key file"
	typed /root/junk.pem
	keys Enter
	wait_for "is not a PEM private key"
	keys Enter
	wait_for "Private key file"
	clear_field
	typed /root/other.pem
	keys Enter
	wait_for "does not match the certificate"
	keys Enter
	wait_for "Private key file"
	clear_field
	typed /root/key.pem
	keys Enter
	wait_for "How people sign in"
	keys Enter
	wait_for "Size of the storage file"
	clear_field
	typed 1
	keys Enter
	wait_for "Size of the Docker image cache"
	keys Enter
	wait_for "Save these answers and start setup?"
	keys Enter
	ui_done
	expect "$CONFIG" portikus_tls_cert '"/root/cert.pem"'
	expect "$CONFIG" portikus_tls_key '"/root/key.pem"'
	;;
capture)
	# Walks the default install story in an 80 by 25 terminal and saves each
	# screen with its colours to /out, for docs/images/install (capture-install-screens.sh).
	fake_one_disk
	# The container has no syslog; keep adduser's complaints off the last screen.
	ln -sf /bin/true /usr/bin/logger
	shot() {
		sleep 0.5
		tmux capture-pane -e -p -t ui >"/out/$1.ans"
	}
	# Installed from a repository, as docs/INSTALL.md does, so apt's output is the real one.
	echo "deb [trusted=yes] file:/t ./" >/etc/apt/sources.list.d/portikus.list
	apt-get update -qq
	tmux new-session -d -s ui -x 80 -y 25 \
		"clear; apt install portikus; touch /tmp/ui-done; sleep 600"
	wait_for "Continue? [Y/n]" 120
	keys Enter
	wait_for "Welcome to Portikus" 300
	shot 01-welcome
	keys Enter
	wait_for "portikus.example.edu"
	shot 02-web-address
	keys Enter
	wait_for "Email of the Portikus administrator"
	shot 03-admin-email
	keys Enter
	# In 80 by 25 whiptail shows a long description on its own screen first.
	wait_for "If people reach this server from the internet"
	shot 04-certificate
	keys Enter
	wait_for "HTTPS certificate"
	shot 05-certificate-choice
	keys Enter
	wait_for "Portikus always has local accounts"
	keys Enter
	wait_for "How people sign in"
	shot 06-sign-in
	keys Enter
	wait_for "Where to keep student files"
	shot 07-storage
	keys Enter
	wait_for "Size of the storage file"
	shot 08-storage-size
	keys Enter
	wait_for "Size of the Docker image cache"
	keys Enter
	wait_for "Save these answers and start setup?"
	shot 09-summary
	keys Enter
	wait_for "choose a new password" 300
	# apt configures the remaining packages after portikus; wait until it exits.
	for _ in $(seq 300); do
		[ ! -e /tmp/ui-done ] || break
		sleep 1
	done
	shot 10-finished
	;;
*)
	fail "unknown scenario"
	;;
esac
