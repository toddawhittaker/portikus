#!/usr/bin/env bash
# A fresh administrator sign-in on the rehearsal VM, as root: the half of a
# later sign-in that first-signin-remote.sh does not do.  A web session ends
# after 30 minutes without use (SPEC.md section 5.3), and the rehearsal's
# long steps (a certificate wait, an upgrade, an image build) can run longer
# than that, so each script that uses the jar signs in again first instead of
# relying on the session from the start of the run.
#
# It signs in through Caddy and Dex with the password read from standard
# input, then enters a code for the second factor that first-signin-remote.sh
# left in WORKDIR/totp (SPEC.md section 24.13).  It replaces WORKDIR/jar and
# leaves the rest of WORKDIR alone.  totp.py must sit beside this script; the
# callers copy both to /tmp.
#
# Usage: admin-signin-remote.sh PUBLIC_HOST ADMIN_EMAIL WORKDIR  <password
set -euo pipefail
umask 077

[ "$#" -eq 3 ] || { echo "Usage: $0 PUBLIC_HOST ADMIN_EMAIL WORKDIR <password" >&2; exit 2; }
host="$1" email="$2" t="$3"
totp="$(dirname "$0")/totp.py"

[ -s "$t/totp" ] || { echo "no second-factor secret in $t/totp: first-signin-remote.sh has not run" >&2; exit 1; }
pw=$(mktemp)
trap 'rm -f "$pw"' EXIT
cat >"$pw"

A="https://${host}"
rm -f "$t/jar"
c() { curl -s --cacert /etc/portikus/caddy-root.crt -c "$t/jar" -b "$t/jar" "$@"; }

page=$(c -L -o /dev/null -w '%{url_effective}' "$A/auth/login")
page=$(c -L -o /dev/null -w '%{url_effective}' "$(printf '%s' "$page" | sed 's|/dex/auth?|/dex/auth/local?|')")
c -L -o /dev/null -H "Origin: $A" --data-urlencode "login=${email}" --data-urlencode "password@$pw" "$page"

# A code that an earlier sign-in or step-up just spent is refused as reused,
# so a refusal waits for the next 30-second code and tries once more.
code=
for attempt in 1 2; do
  python3 -c 'import json,sys; print(json.dumps({"code": sys.argv[1]}))' "$(python3 "$totp" <"$t/totp")" >"$t/body"
  code=$(c -o /dev/null -w '%{http_code}' -X POST -H "Origin: $A" -H 'Content-Type: application/json' --data-binary @"$t/body" "$A/me/second-factor/verify")
  rm -f "$t/body"
  [ "$code" = 204 ] || [ "$attempt" = 2 ] || sleep $((31 - $(date +%s) % 30))
  [ "$code" != 204 ] || break
done
echo "POST /me/second-factor/verify: $code"
[ "$code" = 204 ]
admin=$(c -o /dev/null -w '%{http_code}' "$A/admin/users")
echo "GET /admin/users: $admin"
[ "$admin" = 200 ]
