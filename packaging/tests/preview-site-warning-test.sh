#!/usr/bin/env bash
# Checks that `portikus setup` warns, and carries on, when the preview suffix
# is on the same site as the public host (docs/SPEC.md section 24.3,
# docs/BROWSER-HANDLING.md section 7.2):
#   - it warns when the suffix is the host, sits under it, or shares its last
#     two DNS labels, and stays silent for a separate registrable domain;
#   - an IP address is a site of its own, so only the identical address warns;
#   - the check reads the two settings from portikus.yaml, falls back to the
#     default suffix (preview.<host>) when none is set, and never stops setup.
# Runs the real bin/portikus setup as a fake root with a fake ansible-playbook.
# Usage: packaging/tests/preview-site-warning-test.sh
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
failures=0

fail() {
	echo "preview-site-warning: $1" >&2
	failures=$((failures + 1))
}

# The real script, pointed at a fake tree.
mkdir "$work/ansible" "$work/bin"
sed -e "s|^CONFIG_FILE=.*|CONFIG_FILE=$work/portikus.yaml|" \
	-e "s|^SECRETS_FILE=.*|SECRETS_FILE=$work/secrets.yaml|" \
	-e "s|^ANSIBLE_DIR=.*|ANSIBLE_DIR=$work/ansible|" \
	-e "s|^WRITE_SETTINGS=.*|WRITE_SETTINGS=$root/site/write-settings|" \
	-e "s|^SITE_STATE_DIR=.*|SITE_STATE_DIR=$work/state|" \
	"$root/bin/portikus" >"$work/portikus"
cat >"$work/bin/id" <<'SH'
#!/bin/sh
echo 0
SH
cat >"$work/bin/ansible-playbook" <<'SH'
#!/bin/sh
echo "ansible ran"
SH
chmod +x "$work/bin/id" "$work/bin/ansible-playbook"

# Runs setup with the two settings; prints stdout then stderr, and the exit status.
run_setup() { # HOST SUFFIX("" leaves it unset)
	{
		echo "portikus_public_host: $1"
		[ -z "$2" ] || echo "portikus_preview_suffix: $2"
	} >"$work/portikus.yaml"
	local status=0
	PATH="$work/bin:$PATH" sh "$work/portikus" setup >"$work/out" 2>"$work/err" || status=$?
	echo "$status" >"$work/status"
}

expect_warning() { # HOST SUFFIX
	run_setup "$1" "$2"
	[ "$(cat "$work/status")" = 0 ] || fail "$2 with $1: setup stopped (status $(cat "$work/status"))"
	grep -q '^ansible ran$' "$work/out" || fail "$2 with $1: setup did not carry on to ansible"
	grep -q '^portikus: warning: ' "$work/err" || fail "$2 with $1: no warning"
	grep -qi "$2" "$work/err" || fail "$2 with $1: the warning does not name the preview suffix"
	grep -q 'Behind a Cloudflare Tunnel' "$work/err" || fail "$2 with $1: the warning does not point to the install guide"
}

expect_quiet() { # HOST SUFFIX
	run_setup "$1" "$2"
	[ "$(cat "$work/status")" = 0 ] || fail "$2 with $1: setup stopped (status $(cat "$work/status"))"
	grep -q '^ansible ran$' "$work/out" || fail "$2 with $1: setup did not carry on to ansible"
	! grep -qi 'warning' "$work/err" || fail "$2 with $1: warned: $(cat "$work/err")"
}

# The same site: the host itself, below it, or sharing its last two labels.
expect_warning portikus.example.edu portikus.example.edu
expect_warning portikus.example.edu preview.portikus.example.edu
expect_warning portikus.example.edu previews.example.edu
expect_warning portikus.example.edu PREVIEWS.Example.EDU
expect_warning localhost localhost
expect_warning localhost preview.localhost
# A suffix left unset is preview.<host>, under the host.
run_setup portikus.example.edu ""
grep -q '^portikus: warning: ' "$work/err" || fail "the default suffix did not warn"
grep -q 'preview.portikus.example.edu' "$work/err" || fail "the default suffix warning does not name preview.portikus.example.edu"

# Separate registrable domains.
expect_quiet portikus.kitestringlabs.org kitestringlabs.dev
expect_quiet portikus.example.edu example.net
expect_quiet portikus.example.edu notexample.edu
expect_quiet portikus.example.edu previewexample.edu

# An IP address is a site of its own: only the identical address warns.
expect_quiet 10.20.30.40 preview.10.20.30.50
expect_quiet 10.20.30.40 10.20.99.40
expect_warning 10.20.30.40 10.20.30.40

# No public host yet: nothing to compare, nothing to say, and setup runs.
printf 'portikus_preview_suffix: previews.example.edu\n' >"$work/portikus.yaml"
status=0
PATH="$work/bin:$PATH" sh "$work/portikus" setup >"$work/out" 2>"$work/err" || status=$?
[ "$status" = 0 ] || fail "no public host: setup stopped"
! grep -qi 'warning' "$work/err" || fail "no public host: warned"

# The warning never replaces the YAML check: a broken file still stops setup.
printf 'portikus_public_host: [unclosed\n' >"$work/portikus.yaml"
status=0
PATH="$work/bin:$PATH" sh "$work/portikus" setup >"$work/out" 2>"$work/err" || status=$?
[ "$status" = 1 ] || fail "a broken portikus.yaml did not stop setup"

[ "$failures" = 0 ] || exit 1
echo "preview-site-warning: ok"
