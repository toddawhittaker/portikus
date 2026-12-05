#!/usr/bin/env bash
# admin-signin-remote.sh, the administrator's later sign-in on the rehearsal
# VM, with fakes for curl and sleep: no VM, network or Caddy.
#
#   - it replaces a stale jar, so a session that went idle is not reused;
#   - it signs in with the password from standard input, which is in no
#     command line, and enters the second factor's current code;
#   - a code refused as reused is retried once after the next 30-second step;
#   - a second refusal, a refused sign-in or a missing secret fails it;
#   - it leaves the second-factor secret and the rest of WORKDIR alone.
#
# Usage: ./infra/tests/admin-signin-remote-test.sh
# shellcheck disable=SC2154  # pass and fail come from lib.sh
# shellcheck disable=SC2016,SC2034  # the single quotes hold literal test text; the eval strings read the variables
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
script="${here}/admin-signin-remote.sh"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

# shellcheck source=/dev/null
. "${here}/lib.sh"
expect() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

fakes="${work}/bin"
mkdir -p "$fakes"
export FAKE="$work"
export PATH="${fakes}:${PATH}"

# Answers the way Caddy, Dex and the API do, and records what it was asked.
cat >"${fakes}/curl" <<'EOF2'
#!/usr/bin/env bash
jar= write= url= body=
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  case "${args[i]}" in
    -c) jar="${args[i + 1]}" ;;
    -w) write="${args[i + 1]}" ;;
    --data-binary) body="${args[i + 1]#@}" ;;
    https://*) url="${args[i]}" ;;
  esac
done
echo "${args[*]}" >>"${FAKE}/curl.log"
case "$url" in
  */auth/login) [ -n "$jar" ] && echo "cookie" >>"$jar"; printf 'https://vm.test/dex/auth?client_id=portikus' ;;
  */dex/auth/local\?*) printf '%s' "$url" ;;
  */me/second-factor/verify)
    cat "$body" >>"${FAKE}/bodies.log"; echo >>"${FAKE}/bodies.log"
    n=$(($(cat "${FAKE}/verify.count" 2>/dev/null || echo 0) + 1))
    echo "$n" >"${FAKE}/verify.count"
    if [ "$n" -le "${REFUSE_VERIFY:-0}" ]; then printf 400; else printf 204; fi ;;
  */admin/users) printf '%s' "${USERS_CODE:-200}" ;;
esac
: "$write"
EOF2
cat >"${fakes}/sleep" <<'EOF2'
#!/usr/bin/env bash
echo "sleep $*" >>"${FAKE}/sleep.log"
EOF2
chmod +x "${fakes}/curl" "${fakes}/sleep"

# A copy of the script beside the real totp.py, as the VM has them in /tmp.
mkdir -p "${work}/vm"
cp "$script" "${here}/totp.py" "${work}/vm/"
vm_script="${work}/vm/admin-signin-remote.sh"
secret=JBSWY3DPEHPK3PXP

fresh() { # a WORKDIR with a stale jar and a secret
  rm -rf "${work}/dir" "${work}"/*.log "${work}/verify.count"
  mkdir "${work}/dir"
  echo "stale session" >"${work}/dir/jar"
  echo "$secret" >"${work}/dir/totp"
  echo "keep me" >"${work}/dir/other"
}

# The script's output is checked against the log, so the log is cleared first.
run() { printf '%s' 'a-secret-password' | bash "$vm_script" vm.test admin@vm.test "${work}/dir" >"${work}/out" 2>&1; }

echo "--- the happy path ---"
fresh
before=$(python3 -c "import sys; sys.path.insert(0, '${here}'); import totp; print(totp.code('$secret'))")
run; rc=$?
after=$(python3 -c "import sys; sys.path.insert(0, '${here}'); import totp; print(totp.code('$secret'))")
expect "it succeeds" '[ "$rc" = 0 ]'
expect "the stale session is gone and a new one was written" 'grep -q cookie "${work}/dir/jar" && ! grep -q stale "${work}/dir/jar"'
expect "the jar is root-only" '[ "$(stat -c %a "${work}/dir/jar")" = 600 ]'
code=$(python3 -c 'import json,sys; print(json.loads(sys.stdin.readline())["code"])' <"${work}/bodies.log")
expect "it entered the second factor's code" '[ "$code" = "$before" ] || [ "$code" = "$after" ]'
expect "the password reached curl as a file, not in an argument" '! grep -q a-secret-password "${work}/curl.log" && grep -q "password@" "${work}/curl.log"'
expect "it signed in with the administrator's email" 'grep -q "login=admin@vm.test" "${work}/curl.log"'
expect "it checked the Users view" 'grep -q "/admin/users" "${work}/curl.log"'
expect "the secret and the rest of WORKDIR are left alone" '[ "$(cat "${work}/dir/totp")" = "$secret" ] && [ "$(cat "${work}/dir/other")" = "keep me" ]'
expect "no password or code file is left" '[ -z "$(ls "${work}/dir" | grep -vxE "jar|totp|other")" ]'
expect "it did not wait" '[ ! -e "${work}/sleep.log" ]'

echo "--- a code refused as reused ---"
fresh
REFUSE_VERIFY=1 run; rc=$?
expect "it waits for the next code and succeeds" '[ "$rc" = 0 ] && [ "$(cat "${work}/verify.count")" = 2 ] && [ "$(wc -l <"${work}/sleep.log")" = 1 ]'
expect "the wait is under a minute" '[ "$(awk "{print \$2}" "${work}/sleep.log")" -le 31 ]'

echo "--- failures ---"
fresh
REFUSE_VERIFY=2 run; rc=$?
expect "a second refusal fails after one retry" '[ "$rc" != 0 ] && [ "$(cat "${work}/verify.count")" = 2 ]'
fresh
USERS_CODE=403 run; rc=$?
expect "a session that cannot open the Users view fails" '[ "$rc" != 0 ]'
fresh
rm "${work}/dir/totp"
run; rc=$?
expect "a missing second-factor secret fails before any sign-in" '[ "$rc" != 0 ] && [ ! -e "${work}/curl.log" ]'
printf '' | bash "$vm_script" vm.test >"${work}/out" 2>&1; rc=$?
expect "the wrong argument count is refused" '[ "$rc" = 2 ]'

echo ""
echo "--- Results: ${pass} passed, ${fail} failed ---"
[ "$fail" -eq 0 ]
