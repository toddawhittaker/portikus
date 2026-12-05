#!/usr/bin/env bash
# infra/host/oidc-mock-place.sh with ssh and scp stubbed: it refuses any VM
# but the rehearsal VM its OpenTofu state names, since the mock signs anyone
# in, and otherwise sends the VM a script that parses and runs the asked step
# with the names the smoke test's sign-in trial uses.  No VM involved.
#
# Usage: ./infra/tests/oidc-mock-place-test.sh
# shellcheck disable=SC2154  # pass and fail come from lib.sh
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
host_dir="$(cd "${here}/../host" && pwd)"
place="${host_dir}/oidc-mock-place.sh"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

# shellcheck source=/dev/null
. "${here}/lib.sh"

mkdir -p "${work}/bin"
cat >"${work}/bin/ssh" <<EOF
#!/usr/bin/env bash
echo "ssh \$*" >>"${work}/calls"
cat >"${work}/sent.sh"
EOF
cat >"${work}/bin/scp" <<EOF
#!/usr/bin/env bash
echo "scp \$*" >>"${work}/calls"
EOF
chmod +x "${work}/bin/ssh" "${work}/bin/scp"

# run ENV... -- ARGS: runs the script with the stubs first on PATH; prints its exit status.
run() {
  local envs=()
  while [ "$1" != -- ]; do envs+=("$1"); shift; done
  shift
  rm -f "${work}/calls" "${work}/sent.sh"
  env "${envs[@]}" PATH="${work}/bin:${PATH}" bash "$place" "$@" >"${work}/out" 2>&1
  echo $?
}
calls() { [ -f "${work}/calls" ] && cat "${work}/calls"; }

expect_eq "no rehearsal VM in the state: refused" 2 "$(run PORTIKUS_REHEARSAL_VM_IP= -- place 192.0.2.10)"
expect_eq "no rehearsal VM in the state: nothing sent" "" "$(calls)"
expect_eq "a VM that is not the rehearsal VM: refused" 2 "$(run PORTIKUS_REHEARSAL_VM_IP=192.0.2.10 -- place 192.0.2.11)"
expect_eq "a VM that is not the rehearsal VM: nothing sent" "" "$(calls)"
check "the refusal says why" grep -q 'is not the rehearsal VM' "${work}/out"
expect_eq "an unknown step: refused" 2 "$(run PORTIKUS_REHEARSAL_VM_IP=192.0.2.10 -- start 192.0.2.10)"

expect_eq "place on the rehearsal VM runs" 0 "$(run PORTIKUS_REHEARSAL_VM_IP=192.0.2.10 -- place 192.0.2.10)"
expect_eq "place copies the mock, then runs the script as root" \
  "scp -q -o BatchMode=yes ${host_dir}/oidc-mock.py deploy@192.0.2.10:/tmp/portikus-oidc-mock.py
ssh -o BatchMode=yes deploy@192.0.2.10 sudo -n bash -s" "$(calls)"
check "the script sent parses" bash -n "${work}/sent.sh"
expect_eq "the script ends by placing the mock" "vm_place" "$(tail -n 1 "${work}/sent.sh")"
check "the script carries the names the trial uses" \
  grep -qx 'declare -- OIDC_MOCK_UNIT="portikus-oidc-mock.service"' "${work}/sent.sh"
# shellcheck disable=SC2016  # the text the VM expands
check "the unit listens on loopback only" grep -qF -- '--listen 127.0.0.1:${OIDC_MOCK_PORT}' "${work}/sent.sh"

expect_eq "remove runs as another user when asked" 0 \
  "$(run PORTIKUS_REHEARSAL_VM_IP=192.0.2.10 PORTIKUS_SSH_USER=ops -- remove 192.0.2.10)"
expect_eq "remove copies nothing" "ssh -o BatchMode=yes ops@192.0.2.10 sudo -n bash -s" "$(calls)"
expect_eq "the script ends by removing the mock" "vm_remove" "$(tail -n 1 "${work}/sent.sh")"
cp "${work}/sent.sh" "${work}/remove.sh"
run PORTIKUS_REHEARSAL_VM_IP=192.0.2.10 -- place 192.0.2.10 >/dev/null
cp "${work}/sent.sh" "${work}/place.sh"

# ── The steps on the VM, run in a scratch root with the system commands stubbed ──

root="${work}/root"
mkdir -p "${work}/vmbin"
for cmd in systemctl update-ca-certificates portikus curl sleep; do
  cat >"${work}/vmbin/${cmd}" <<EOF
#!/usr/bin/env bash
echo "${cmd} \$*" >>"${work}/vm-calls"
case "${cmd} \$*" in
  "curl "*) [ -n "\${STUB_DOC:-}" ] && printf '%s' "\$STUB_DOC" ;;
  "portikus setup") [ "\${STUB_SETUP:-ok}" = ok ] ;;
esac
EOF
  chmod +x "${work}/vmbin/${cmd}"
done

# fresh_vm -- a VM with Dex passwords in force and no mock.
fresh_vm() {
  rm -rf "$root" "${work}/vm-calls"
  mkdir -p "${root}/etc/portikus" "${root}/etc/systemd/system" "${root}/tmp" "${root}/usr/local/share/ca-certificates" \
    "${root}/var/lib/caddy/.local/share/caddy/pki/authorities/local" "${root}/var/lib/portikus/site-state"
  echo '{"apt": true, "port": 443, "provider": "dex", "host": "rehearsal.example"}' >"${root}/etc/portikus/site-view.json"
  printf '# Written by the package.\nportikus_public_host: rehearsal.example\n' >"${root}/etc/portikus/portikus.yaml"
  echo root-cert >"${root}/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt"
  echo mock >"${root}/tmp/portikus-oidc-mock.py"
}
# on_vm SCRIPT [ENV...] -- runs the script as the VM would; prints its exit status.
on_vm() {
  local script=$1; shift
  env "$@" VM_ROOT="$root" PATH="${work}/vmbin:${PATH}" bash "${work}/${script}" >"${work}/vm-out" 2>&1
  echo $?
}
# What the mock left on the VM, one word per piece.
left() {
  local out=()
  [ -e "${root}/etc/systemd/system/portikus-oidc-mock.service" ] && out+=(unit)
  [ -e "${root}/usr/local/lib/portikus-rehearsal/oidc-mock.py" ] && out+=(program)
  [ -e "${root}/etc/portikus-oidc-mock" ] && out+=(secret)
  [ -e "${root}/usr/local/share/ca-certificates/portikus-rehearsal-caddy-root.crt" ] && out+=(authority)
  grep -q '^portikus_rehearsal_oidc_mock_port:' "${root}/etc/portikus/portikus.yaml" && out+=(setting)
  echo "${out[*]}"
}
settings_kept() {
  grep -qx 'portikus_public_host: rehearsal.example' "${root}/etc/portikus/portikus.yaml" \
    && grep -qx '# Written by the package.' "${root}/etc/portikus/portikus.yaml"
}
DOC='{"issuer": "https://rehearsal.example/oidc-mock"}'

fresh_vm
expect_eq "place succeeds when Caddy serves the mock" 0 "$(on_vm place.sh STUB_DOC="$DOC")"
expect_eq "place leaves the unit, program, secret, authority and setting" "unit program secret authority setting" "$(left)"
expect_eq "the secret is root's alone" 600 "$(stat -c %a "${root}/etc/portikus-oidc-mock/client-secret")"
expect_eq "the setting is the mock's port" "portikus_rehearsal_oidc_mock_port: 5590" \
  "$(grep '^portikus_rehearsal_oidc_mock_port:' "${root}/etc/portikus/portikus.yaml")"
check "the other settings and the header are kept" settings_kept
check "the unit is started" grep -qx 'systemctl enable --now portikus-oidc-mock.service' "${work}/vm-calls"
expect_eq "remove succeeds" 0 "$(on_vm remove.sh)"
expect_eq "remove leaves nothing" "" "$(left)"
check "remove keeps the other settings" settings_kept
check "remove reruns setup" grep -qx 'portikus setup' "${work}/vm-calls"

fresh_vm
expect_eq "place fails when Caddy does not serve the mock" 1 "$(on_vm place.sh STUB_DOC=)"
check "it says so" grep -q 'is not served at https://rehearsal.example/oidc-mock' "${work}/vm-out"
expect_eq "the failed place leaves nothing" "" "$(left)"
check "the failed place keeps the other settings" settings_kept
check "the failed place stops the unit" grep -qx 'systemctl disable --now portikus-oidc-mock.service' "${work}/vm-calls"
expect_eq "the failed place reruns setup without the route" 2 "$(grep -cx 'portikus setup' "${work}/vm-calls")"

fresh_vm
expect_eq "place fails when setup fails" 1 "$(on_vm place.sh STUB_DOC="$DOC" STUB_SETUP=fail)"
expect_eq "a place whose setup failed leaves nothing" "" "$(left)"

fresh_vm
echo '{}' >"${root}/var/lib/portikus/site-state/trial.json"
expect_eq "place refuses while a trial is open" 1 "$(on_vm place.sh STUB_DOC="$DOC")"
expect_eq "and changes nothing" "" "$(left)"
expect_eq "and calls nothing" "" "$(cat "${work}/vm-calls" 2>/dev/null)"

fresh_vm
echo '{"apt": true, "port": 443, "provider": "oidc", "host": "rehearsal.example"}' >"${root}/etc/portikus/site-view.json"
expect_eq "place refuses when Dex passwords are not in force" 1 "$(on_vm place.sh STUB_DOC="$DOC")"
expect_eq "and installs nothing" "" "$(left)"

# ── make rehearsal-oidc-mock: the address comes from the rehearsal state alone ──

repo="$(cd "${here}/../.." && pwd)"
mkdir -p "${work}/home"
# A home with no rehearsal state, so make reads no real VM's address.
M() { HOME="${work}/home" PATH="${work}/bin:${PATH}" make -C "$repo" --no-print-directory "$@" >"${work}/make-out" 2>&1; echo $?; }
rm -f "${work}/calls"
expect_eq "with no rehearsal VM in the state, make refuses" 2 "$(M rehearsal-oidc-mock)"
check "and says so" grep -q 'the rehearsal state names no VM address' "${work}/make-out"
expect_eq "VM_IP is never taken for the rehearsal VM" 2 "$(M rehearsal-oidc-mock VM_IP=192.0.2.10)"
expect_eq "nothing is sent to a VM" "" "$(calls)"
expect_eq "with the rehearsal state's address, make places the mock there" 0 "$(M rehearsal-oidc-mock REHEARSAL_VM_IP=192.0.2.10)"
expect_eq "make copies the mock to that VM only" "scp -q -o BatchMode=yes ${host_dir}/oidc-mock.py deploy@192.0.2.10:/tmp/portikus-oidc-mock.py
ssh -o BatchMode=yes deploy@192.0.2.10 sudo -n bash -s" "$(calls)"
rm -f "${work}/calls"
expect_eq "make rehearsal-oidc-mock-remove removes it" 0 "$(M rehearsal-oidc-mock-remove REHEARSAL_VM_IP=192.0.2.10)"
expect_eq "remove sends the removal" "vm_remove" "$(tail -n 1 "${work}/sent.sh")"

echo ""
echo "--- Results: ${pass} passed, ${fail} failed ---"
[ "$fail" -eq 0 ]
