#!/usr/bin/env bash
# Tests how the portikus role reads the LTI platforms file and the proxy
# entries it derives (ADR 0027), and the mock
# registration helper the Makefile uses.  Needs no VM.  The file's rules
# are tested with the API's own parser in packages/auth.
# shellcheck disable=SC2154  # pass and fail come from lib.sh
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PLAYBOOK="${REPO_ROOT}/infra/tests/lti-platforms-load.yml"
TASKS="${REPO_ROOT}/infra/ansible/roles/portikus/tasks/lti.yml"
HELPER="${REPO_ROOT}/infra/host/lti-mock-registration.py"
SEED="${REPO_ROOT}/packages/mock-lms/src/seed.ts"

# shellcheck source=/dev/null
. "${REPO_ROOT}/infra/tests/lib.sh"

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

command -v ansible-playbook >/dev/null || {
  echo "error: ansible is needed (docs/WORKFLOW.md)" >&2
  exit 1
}

# load FILE — reads the file as the role does; prints the result line, fails when it refuses.
# The default source is absent.json and the installed file installed.json, both in ${work}.
load() {
  ansible-playbook "${PLAYBOOK}" -e "portikus_lti_platforms_file=$1" \
    -e "portikus_lti_platforms_default_file=${work}/absent.json" \
    -e "portikus_lti_platforms_path=${work}/installed.json" >"${work}/run.log" 2>&1 || return 1
  grep -o 'LTI-RESULT {.*}' "${work}/run.log" | head -1 | sed 's/^LTI-RESULT //; s/\\"/"/g'
}

accepts() { # LABEL FILE EXPECTED-RESULT
  local got
  if got="$(load "$2")" && [ "${got}" = "$3" ]; then ok "$1"; else bad "$1 (got '${got:-refused}')"; fi
}

refuses() { # LABEL FILE
  if load "$2" >/dev/null; then bad "$1"; else ok "$1"; fi
}

# platform NAME ISSUER KEYSET MOCK
platform() {
  printf '{"name":"%s","issuer":"%s","clientId":"c1","authLoginUrl":"%s/auth","keysetUrl":"%s","deploymentIds":["d1"],"mock":%s}' \
    "$1" "$2" "$2" "$3" "$4"
}

# with_token PLATFORM-JSON TOKEN-URL — the platform with an authTokenUrl for roster sync.
with_token() {
  printf '%s,"authTokenUrl":"%s"}' "${1%\}}" "$2"
}

file() { # NAME PLATFORM-JSON...
  local name=$1
  shift
  local IFS=,
  printf '{"version":1,"platforms":[%s]}' "$*" >"${work}/${name}.json"
  echo "${work}/${name}.json"
}

echo "--- Reading the platforms file and deriving the egress proxy entries ---"

accepts "no file means LTI is off" "${work}/absent.json" '{"on": false, "egress": []}'
# A named source that is missing stops setup before anything is changed, so
# deleting the source cannot quietly leave LTI on.
refuses "a named missing source with nothing installed fails setup" "${work}/missing.json"
check "the failure names the path" grep -q "${work}/missing.json does not exist" "${work}/run.log"
check "the failure names both fixes" grep -q \
  "Copy the platforms list to ${work}/missing.json, or remove the portikus_lti_platforms_file setting" "${work}/run.log"
cp "$(file canvas-installed "$(platform Canvas https://canvas.instructure.com https://sso.canvaslms.com/jwks false)")" \
  "${work}/installed.json"
cp "${work}/installed.json" "${work}/installed.before"
refuses "a named missing source with a file installed fails setup" "${work}/missing.json"
check "the installed file is unchanged byte for byte" cmp "${work}/installed.json" "${work}/installed.before"
accepts "the default source missing still turns LTI off" "${work}/absent.json" '{"on": false, "egress": []}'
rm -f "${work}/installed.json" "${work}/installed.before"
accepts "the mock registration's keyset address and port are allowed" \
  "$(file mock "$(platform mock-lms http://10.100.0.1:8765 http://10.100.0.1:8765/.well-known/jwks.json true)")" \
  '{"on": true, "egress": ["10.100.0.1:8765"]}'
accepts "a hostname keyset is allowed by name on 443" \
  "$(file canvas "$(platform Canvas https://canvas.instructure.com https://sso.canvaslms.com/api/lti/security/jwks false)")" \
  '{"on": true, "egress": ["sso.canvaslms.com:443"]}'
refuses "an IPv6 keyset address is refused" \
  "$(file v6 "$(platform v6 https://lms.example "https://[2001:db8::5]/jwks" false)")"
accepts "a token endpoint host is allowed by name on 443" \
  "$(file token "$(with_token "$(platform Canvas https://canvas.instructure.com https://sso.canvaslms.com/jwks false)" \
    https://canvas.instructure.com/login/oauth2/token)")" \
  '{"on": true, "egress": ["sso.canvaslms.com:443", "canvas.instructure.com:443"]}'
accepts "a token endpoint on the keyset's host is allowed once" \
  "$(file token-shared "$(with_token "$(platform mock-lms http://10.100.0.1:8765 http://10.100.0.1:8765/.well-known/jwks.json true)" \
    http://10.100.0.1:8765/token)")" \
  '{"on": true, "egress": ["10.100.0.1:8765"]}'
# The rehearsal's https mock: the proxy lets the API CONNECT to that address
# and port, as for a real LMS, so no plain-HTTP POST is needed (ADR 0027).
accepts "an https mock's keyset and token endpoint are allowed at its address and port" \
  "$(file token-https "$(with_token "$(platform mock-lms https://10.200.0.1:8766 https://10.200.0.1:8766/.well-known/jwks.json true)" \
    https://10.200.0.1:8766/token)")" \
  '{"on": true, "egress": ["10.200.0.1:8766"]}'
refuses "an IPv6 token endpoint address is refused" \
  "$(file token-v6 "$(with_token "$(platform v6 https://lms.example https://lms.example/jwks false)" \
    "https://[2001:db8::5]/token")")"
accepts "a keyset host shared by two platforms is allowed once" \
  "$(file shared "$(platform a https://one.example https://192.0.2.7/jwks false)" \
    "$(platform b https://two.example https://192.0.2.7/jwks false)")" \
  '{"on": true, "egress": ["192.0.2.7:443"]}'
# The API's parser refuses a malformed file at install; reading must not trip on it first.
printf '{"version":1,"platforms":[{"name":"a"},"x"]}' >"${work}/malformed.json"
accepts "a malformed file is left for the API's parser" "${work}/malformed.json" '{"on": true, "egress": []}'
printf '{"version":1,' >"${work}/broken.json"
refuses "a file that is not JSON is refused" "${work}/broken.json"
# null parses, but would read as "no file" and remove the installed platforms.
printf 'null\n' >"${work}/null.json"
refuses "a file holding JSON null is refused, not read as LTI off" "${work}/null.json"

echo ""
echo "--- Installing and removing the file on the VM ---"

install_rules() {
  python3 - "${TASKS}" <<'PY'
import sys, yaml
tasks = yaml.safe_load(open(sys.argv[1]))
copy = next(t for t in tasks if "ansible.builtin.copy" in t)
remove = next(t for t in tasks if t.get("ansible.builtin.file", {}).get("state") == "absent")
assert "portikus_lti_platforms_check_script" in copy["ansible.builtin.copy"]["validate"]
assert copy["when"] == "portikus_lti_platforms is not none"
assert remove["when"] == "portikus_lti_platforms is none"
assert copy["notify"] == remove["notify"]
PY
}
check "the file is installed through the API's check and removed when absent" install_rules

echo ""
echo "--- The mock registration helper ---"

reg="${work}/home/lti-platforms.json"
helper() { python3 "${HELPER}" --file "${reg}" "$@" >/dev/null; }
register() { helper register --url http://10.100.0.1:8765; }

register && register
check "registering twice leaves one mock registration" [ "$(grep -c '"name": "mock-lms"' "${reg}")" = 1 ]
accepts "the helper's file allows the mock's address" "${reg}" '{"on": true, "egress": ["10.100.0.1:8765"]}'
check "the helper's registration carries the token URL" grep -q '"authTokenUrl": "http://10.100.0.1:8765/token"' "${reg}"

helper unregister
check "unregistering the only platform removes the file" [ ! -e "${reg}" ]

cp "$(file keep "$(platform Canvas https://canvas.instructure.com https://sso.canvaslms.com/jwks false)")" "${reg}"
register && helper unregister
accepts "unregistering keeps every other platform" "${reg}" '{"on": true, "egress": ["sso.canvaslms.com:443"]}'

# An apt-installed host names the file in portikus.yaml, and setup stops when
# a named file is missing, so removing the last registration drops the setting.
settings="${work}/portikus.yaml"
write_settings() { printf 'portikus_public_host: lab.example\nportikus_lti_platforms_file: %s\nother: 1\n' "${reg}" >"${settings}"; }
rm -f "${reg}"
write_settings
register && helper unregister --settings "${settings}"
check "unregistering the last platform drops the setting that names the file" \
  [ "$(cat "${settings}")" = "$(printf 'portikus_public_host: lab.example\nother: 1')" ]
setting_is_gone() { ! grep -q portikus_lti_platforms_file "${settings}"; }
write_settings
helper unregister --settings "${settings}"
check "unregistering with no file left still drops a setting that names it" \
  setting_is_gone
cp "$(file keep2 "$(platform Canvas https://canvas.instructure.com https://sso.canvaslms.com/jwks false)")" "${reg}"
write_settings
register && helper unregister --settings "${settings}"
check "unregistering keeps the setting while another platform remains" \
  grep -q "^portikus_lti_platforms_file: ${reg}$" "${settings}"
# The rewrite goes through a temporary file that replaces the original, and
# the original's mode and owner carry over. A root-owned 0640 file stays so.
rm -f "${reg}"
write_settings
chmod 640 "${settings}"
before_inode="$(stat -c %i "${settings}")"
helper unregister --settings "${settings}"
check "dropping the setting keeps the file's mode" [ "$(stat -c %a "${settings}")" = 640 ]
check "dropping the setting keeps the file's owner" \
  [ "$(stat -c %u:%g "${settings}")" = "$(id -u):$(id -g)" ]
check "dropping the setting replaces the file instead of writing into it" \
  [ "$(stat -c %i "${settings}")" != "${before_inode}" ]
check "dropping the setting leaves no temporary file behind" \
  [ -z "$(find "${work}" -maxdepth 1 -name '.portikus.yaml.*')" ]
printf 'portikus_public_host: lab.example\n' >"${settings}"
cp "${settings}" "${settings}.before"
rm -f "${reg}"
helper unregister --settings "${settings}"
check "a portikus.yaml without the setting is left byte for byte" cmp "${settings}" "${settings}.before"
helper unregister --settings "${work}/no-such.yaml"
check "a missing portikus.yaml is not an error" true
rm -f "${reg}"

# make -n URL... -- the mock URL a dry run of rehearsal-lti or lti-mock-register would register.
registered_url() {
  make --no-print-directory -n -C "${REPO_ROOT}" "$@" 2>/dev/null | sed -n 's/.* register --url \([^ ;]*\).*/\1/p' | head -1
}
check_output "the rehearsal registers its mock LMS over https" "https://10.200.0.1:8766" \
  registered_url rehearsal-lti TOFU_ENV=rehearsal-libvirt MANAGEMENT_CIDR=10.200.0.0/24
check_output "lti-mock-register on the rehearsal keeps https" "https://10.200.0.1:8766" \
  registered_url lti-mock-register TOFU_ENV=rehearsal-libvirt MANAGEMENT_CIDR=10.200.0.0/24 VM_IP=10.200.0.9
check_output "the pilot's mock LMS stays plain http" "http://192.0.2.5:8765" \
  registered_url lti-mock-register TOFU_ENV=dev-libvirt VM_IP=10.100.0.9 MOCK_LMS_HOST=192.0.2.5

# An apt-installed VM's unregister passes its portikus.yaml to the helper.
check "lti-mock-unregister gives the helper the apt host's portikus.yaml" bash -c \
  "make --no-print-directory -n -C '${REPO_ROOT}' lti-mock-unregister VM_IP=10.100.0.9 2>/dev/null | grep -q -- '--settings /etc/portikus/portikus.yaml'"

echo ""
echo "--- Waiting for the VM's first boot (make wait-vm) ---"

# A fake ssh runs the remote command here, where a fake cloud-init answers with
# CLOUD_INIT_EXIT for 'status' after a wait that always succeeds.
mkdir -p "${work}/fakebin"
cat >"${work}/fakebin/ssh" <<'SH'
#!/bin/sh
for last; do :; done
exec sh -c "$last"
SH
cat >"${work}/fakebin/cloud-init" <<'SH'
#!/bin/sh
case "$*" in *--wait*) exit 0 ;; esac
exit "${CLOUD_INIT_EXIT:-0}"
SH
chmod +x "${work}/fakebin/ssh" "${work}/fakebin/cloud-init"

# wait_vm EXIT SECONDS — the make target's own status when cloud-init status
# exits EXIT, or 124 when it was still waiting after SECONDS.
wait_vm() {
  CLOUD_INIT_EXIT=$1 PATH="${work}/fakebin:${PATH}" \
    timeout "$2" make --no-print-directory -C "${REPO_ROOT}" wait-vm VM_IP=192.0.2.9 SSH_USER=nobody >/dev/null 2>&1
  echo $?
}
expect_eq "cloud-init done is ready" 0 "$(wait_vm 0 20)"
expect_eq "cloud-init done with recoverable warnings is ready" 0 "$(wait_vm 2 20)"
expect_eq "a cloud-init error is not ready" 124 "$(wait_vm 1 8)"

# The mock LMS signs as this registration, so the two must agree.
ids_match() {
  local client deployment
  client="$(sed -n 's/^CLIENT_ID = "\(.*\)"$/\1/p' "${HELPER}")"
  deployment="$(sed -n 's/^DEPLOYMENT_ID = "\(.*\)"$/\1/p' "${HELPER}")"
  [ -n "${client}" ] && [ -n "${deployment}" ] &&
    grep -q "CLIENT_ID = \"${client}\"" "${SEED}" &&
    grep -q "DEPLOYMENT_ID = \"${deployment}\"" "${SEED}"
}
check "the helper's client and deployment ids match the mock LMS seed" ids_match

echo ""
echo "${pass} passed, ${fail} failed"
[ "${fail}" -eq 0 ]
