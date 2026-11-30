#!/usr/bin/env bash
# The half of the first sign-in (docs/INSTALL.md, "First sign-in") that runs
# on the rehearsal VM, as root.  install-test.sh and the scheduled rehearsal
# run (infra/host/rehearsal-nightly.sh) each copy it there from their own
# checkout, so the flow always matches the release under test.
#
# It signs in through Caddy and Dex with the one-time password, which never
# leaves the VM, chooses the new password read from standard input, enrols
# the second factor (SPEC.md section 24.13) and accepts the acceptable-use
# statement.  The session jar and the second factor's secret stay root-only
# in WORKDIR for later sign-ins; /tmp/totp.py works out the codes.
#
# Usage: first-signin-remote.sh PUBLIC_HOST ADMIN_EMAIL WORKDIR  <new-password
set -euo pipefail
umask 077

[ "$#" -eq 3 ] || { echo "Usage: $0 PUBLIC_HOST ADMIN_EMAIL WORKDIR <new-password" >&2; exit 2; }
host="$1" email="$2" t="$3"

rm -rf "$t"
mkdir "$t"
cat >"$t/new"
tr -d '\n' </etc/portikus/admin-password >"$t/current"

A="https://${host}"
c() { curl -s --cacert /etc/portikus/caddy-root.crt -c "$t/jar" -b "$t/jar" "$@"; }

page=$(c -L -o /dev/null -w '%{url_effective}' "$A/auth/login")
page=$(c -L -o /dev/null -w '%{url_effective}' "$(printf '%s' "$page" | sed 's|/dex/auth?|/dex/auth/local?|')")
c -L -o /dev/null -H "Origin: $A" --data-urlencode "login=${email}" --data-urlencode "password@$t/current" "$page"
me=$(c "$A/auth/me")
echo "after the one-time password: $(printf '%s' "$me" | python3 -c 'import json,sys; m=json.load(sys.stdin); print(m["role"], "mustChangePassword", m["mustChangePassword"])')"
printf '%s' "$me" | python3 -c 'import json,sys; m=json.load(sys.stdin); sys.exit(0 if m["role"] == "administrator" and m["mustChangePassword"] else 1)'
test "$(c -o /dev/null -w '%{http_code}' "$A/admin/users")" = 403

python3 -c 'import json,sys; print(json.dumps({"currentPassword": open(sys.argv[1]).read(), "newPassword": open(sys.argv[2]).read()}))' "$t/current" "$t/new" >"$t/body"
code=$(c -o /dev/null -w '%{http_code}' -X POST -H "Origin: $A" -H 'Content-Type: application/json' --data-binary @"$t/body" "$A/me/password")
rm -f "$t/body" "$t/current" "$t/new"
echo "POST /me/password: $code"
test "$code" = 204 || test "$code" = 200

# A Dex password account enrols a second factor next.
c -X POST -H "Origin: $A" -H 'Content-Type: application/json' -d '{}' "$A/me/second-factor/totp/start" >"$t/enrol"
python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["secret"])' "$t/enrol" >"$t/totp"
python3 -c 'import json,sys; print(json.dumps({"token": json.load(open(sys.argv[1]))["token"], "code": sys.argv[2]}))' \
  "$t/enrol" "$(python3 /tmp/totp.py <"$t/totp")" >"$t/body"
code=$(c -o /dev/null -w '%{http_code}' -X POST -H "Origin: $A" -H 'Content-Type: application/json' --data-binary @"$t/body" "$A/me/second-factor/totp")
rm -f "$t/body" "$t/enrol"
echo "POST /me/second-factor/totp: $code"
test "$code" = 200

version=$(c "$A/me/acceptable-use" | python3 -c 'import json,sys; print(json.load(sys.stdin)["version"])')
code=$(c -o /dev/null -w '%{http_code}' -X POST -H "Origin: $A" -H 'Content-Type: application/json' -d "{\"version\":$version}" "$A/me/acceptable-use")
echo "POST /me/acceptable-use: $code"
c "$A/auth/me" | python3 -c 'import json,sys; m=json.load(sys.stdin); print("now: mustChangePassword", m["mustChangePassword"], "mustAcceptUse", m.get("mustAcceptUse")); sys.exit(1 if m["mustChangePassword"] or m.get("mustAcceptUse") else 0)'
test "$(c -o /dev/null -w '%{http_code}' "$A/admin/users")" = 200
