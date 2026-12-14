#!/usr/bin/env bash
# Checks the hosts pin script and its unit with no VM (SPEC.md section 23):
#   - the site line ends the file after cloud-init rebuilds it without the line,
#     moves last when it sits elsewhere, collapses a repeat, replaces another
#     site's marked line, and keeps a line that only starts with the marker;
#   - a second run changes nothing, and owner and mode are kept;
#   - a bad host name fails and leaves the file alone;
#   - the unit runs after cloud-init's hosts stage and before the units that
#     resolve the site name when they start.
#
# Usage: ./infra/tests/hosts-pin-test.sh
# shellcheck disable=SC2154  # pass and fail come from lib.sh
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "${here}/../.." && pwd)"
# shellcheck source=/dev/null
. "${here}/lib.sh"

script="${repo}/infra/ansible/roles/caddy/files/portikus-hosts-pin"
tasks="${repo}/infra/ansible/roles/caddy/tasks/hosts-pin.yml"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT
hosts="${work}/hosts"
site=portikus.example.edu
mark='# portikus site address'
pin="127.0.0.1 ${site} ${mark}"

run() { PORTIKUS_HOSTS_FILE="$hosts" PORTIKUS_SITE_HOST="${1-$site}" "$script"; }
expect_hosts() { # LABEL LINES...
  local label=$1 want
  shift
  want="$(printf '%s\n' "$@")"
  expect_eq "$label" "$want" "$(cat "$hosts")"
}

printf '%s\n' '127.0.1.1 vm.example.edu vm' '127.0.0.1 localhost' >"$hosts"
run
expect_hosts "a rebuilt file gets the line, last" '127.0.1.1 vm.example.edu vm' '127.0.0.1 localhost' "$pin"

printf '%s\n' "$pin" '127.0.0.1 localhost' '127.0.1.1 vm' >"$hosts"
run
expect_hosts "a line that is not last moves last" '127.0.0.1 localhost' '127.0.1.1 vm' "$pin"

printf '%s\n' "$pin" '127.0.0.1 localhost' "$pin" >"$hosts"
run
expect_hosts "a repeated line collapses to one" '127.0.0.1 localhost' "$pin"

printf '%s\n' '127.0.0.1 localhost' "127.0.0.1 old.example.edu ${mark}" >"$hosts"
run
expect_hosts "an old site's marked line goes" '127.0.0.1 localhost' "$pin"

printf '%s\n' "10.0.0.5 notes ${mark}, set by hand" '127.0.0.1 localhost' >"$hosts"
run
expect_hosts "a line with the marker and more text stays" "10.0.0.5 notes ${mark}, set by hand" '127.0.0.1 localhost' "$pin"

printf '127.0.0.1 localhost' >"$hosts"
run
expect_hosts "a file with no final newline is handled" '127.0.0.1 localhost' "$pin"

before="$(cat "$hosts")"
touch -d '2020-01-01 00:00:00' "$hosts"
run
expect_eq "a rerun changes nothing" "$before" "$(cat "$hosts")"
expect_eq "a rerun does not rewrite the file" "2020-01-01" "$(date -u -r "$hosts" +%F)"

chmod 0640 "$hosts"
printf '%s\n' '127.0.0.1 localhost' >"$hosts"
run
expect_eq "the mode is kept" 640 "$(stat -c %a "$hosts")"
expect_eq "no temporary file is left" "hosts" "$(ls "$work")"

ino="$(stat -c %i "$hosts")"
printf '%s\n' '127.0.0.1 localhost' '127.0.1.1 vm' >"$hosts"
run
expect_eq "the inode is kept after a rewrite" "$ino" "$(stat -c %i "$hosts")"

real="${work}/real-hosts"
printf '%s\n' '127.0.0.1 localhost' >"$real"
rm -f "$hosts"
ln -s "$real" "$hosts"
run
check "a symlinked hosts file stays a link" test -L "$hosts"
expect_eq "the link's target gets the pin" "$(printf '%s\n' '127.0.0.1 localhost' "$pin")" "$(cat "$real")"
rm -f "$hosts" "$real"
printf '%s\n' '127.0.0.1 localhost' >"$hosts"

before="$(cat "$hosts")"
if run 'bad host' 2>/dev/null; then bad "a host name with a space is refused"; else ok "a host name with a space is refused"; fi
if run '' 2>/dev/null; then bad "an empty host name is refused"; else ok "an empty host name is refused"; fi
expect_eq "a refused run leaves the file alone" "$before" "$(cat "$hosts")"
expect_eq "a refused run leaves no temporary file" "hosts" "$(ls "$work")"

unit="$(sed -n '/dest: \/etc\/systemd\/system\/portikus-hosts-pin.service/,/^    owner/p' "$tasks" | sed "s/^ *//")"
directive() { grep -E "^$1=" <<<"$unit" | cut -d= -f2-; }
after="$(directive After)"
before_units="$(directive Before)"
for u in cloud-init.service cloud-init-network.service; do
  check "the unit starts after $u" grep -qw -- "$u" <<<"$after"
done
for u in squid.service caddy.service portikus-dex.service portikus-api.service portikus-worker.service; do
  check "the unit starts before $u" grep -qw -- "$u" <<<"$before_units"
done
check "the unit is oneshot" grep -qx 'Type=oneshot' <<<"$unit"
check "the unit is wanted by multi-user.target" grep -qx 'WantedBy=multi-user.target' <<<"$unit"
check "the unit reads the site name from the env file" grep -qx 'EnvironmentFile=/etc/portikus/hosts-pin.env' <<<"$unit"

printf '\n%d passed, %d failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
