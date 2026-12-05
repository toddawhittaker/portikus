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

echo ""
echo "--- Results: ${pass} passed, ${fail} failed ---"
[ "$fail" -eq 0 ]
