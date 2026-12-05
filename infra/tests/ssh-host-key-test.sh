#!/usr/bin/env bash
# Pins the SSH transport to a server (docs/SPEC.md section 24.10): no
# command on the remote path turns host-key checking off, Ansible checks the
# key, wait-vm checks it, and rehearsal-up and rehearsal-rollback pin the
# rehearsal VM's new key in known_hosts before anything connects.  Needs no
# VM: the pin is run against a stand-in ssh-keyscan and a throwaway
# known_hosts.  `make infra-check` runs it.
# shellcheck disable=SC2154  # pass and fail come from lib.sh
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=/dev/null
. "${REPO_ROOT}/infra/tests/lib.sh"
cd "${REPO_ROOT}" || exit 1

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT
# A home with no rehearsal state, so make reads no real VM's address.
mkdir -p "${work}/home/.ssh" "${work}/bin"

M() { HOME="${work}/home" PATH="${work}/bin:${PATH}" make --no-print-directory "$@" 2>&1; }

echo
echo "--- nothing on the remote path turns checking off ---"
echo

# The Makefile, the play and the host and VM scripts.  The tests under
# infra/tests connect only to the rehearsal VM and are held to the same rule.
disabled='StrictHostKeyChecking[ =]*"?(no|off)|UserKnownHostsFile[ =]*"?/dev/null|host_key_checking[ ]*=[ ]*(false|no|0)|HOST_KEY_CHECKING=[^ ]*(false|no|0)'
hits="$(grep -rniE "${disabled}" Makefile infra/ansible infra/scripts infra/host infra/tests packaging scripts \
  --exclude="$(basename "${BASH_SOURCE[0]}")" 2>/dev/null || true)"
expect_eq "no file turns host-key checking off" "" "${hits}"

cfg_value() { # SECTION KEY
  python3 -c 'import configparser, sys
c = configparser.ConfigParser(interpolation=None)
c.read(sys.argv[1])
print(c.get(sys.argv[2], sys.argv[3], fallback=""))' infra/ansible/ansible.cfg "$1" "$2"
}
expect_eq "Ansible checks host keys" "True" "$(cfg_value defaults host_key_checking)"
case "$(cfg_value ssh_connection ssh_args)" in
  *"StrictHostKeyChecking=yes"*) ok "Ansible refuses an unknown key instead of asking" ;;
  *) bad "Ansible refuses an unknown key instead of asking (ssh_args lacks StrictHostKeyChecking=yes)" ;;
esac

echo
echo "--- the ssh commands make runs ---"
echo

# 192.0.2.1 is a documentation address; make -n only prints the commands.
for target in wait-vm configure-vm deploy-app; do
  out="$(M -n "${target}" VM_IP=192.0.2.1 SSH_USER=todd)"
  if grep -qiE "${disabled}" <<<"${out}"; then
    bad "make ${target} keeps host-key checking on"
  else
    ok "make ${target} keeps host-key checking on"
  fi
done
case "$(M -n wait-vm VM_IP=192.0.2.1)" in
  *"StrictHostKeyChecking=yes"*) ok "wait-vm refuses an unknown or changed key" ;;
  *) bad "wait-vm refuses an unknown or changed key" ;;
esac

# A stand-in ssh that fails as ssh does on an unknown or changed key: the
# wait stops at once rather than retrying for five minutes.
mkdir -p "${work}/badkey"
cat >"${work}/badkey/ssh" <<'EOF'
#!/bin/sh
echo "No ED25519 host key is known for 192.0.2.1 and you have requested strict checking." >&2
echo "Host key verification failed." >&2
exit 255
EOF
chmod +x "${work}/badkey/ssh"
out="$(PATH="${work}/badkey:${PATH}" timeout 20 make --no-print-directory wait-vm VM_IP=192.0.2.1 2>&1)"
rc=$?
expect_eq "wait-vm stops at once on a key it cannot verify (make exits 2 on a failed recipe)" 2 "${rc}"
case "${out}" in
  *"host key is missing from known_hosts or does not match"*) ok "wait-vm says the key is the problem" ;;
  *) bad "wait-vm says the key is the problem (got: ${out})" ;;
esac

# The recipe lines, as written: the pin comes after the VM exists and
# before the first connection.
recipe() { awk -v t="$1:" '$1 == t { on = 1; next } on && /^\t/ { print; next } on { exit }' Makefile; }
case "$(recipe rehearsal-up)" in
  *"infra-apply rehearsal-pin-host-key wait-vm"*) ok "rehearsal-up pins the new key between infra-apply and wait-vm" ;;
  *) bad "rehearsal-up pins the new key between infra-apply and wait-vm" ;;
esac
rollback="$(recipe rehearsal-rollback-run)"
pin_line="$(grep -n 'rehearsal-pin-host-key' <<<"${rollback}" | cut -d: -f1)"
wait_line="$(grep -n 'wait-vm' <<<"${rollback}" | cut -d: -f1)"
if [ -n "${pin_line}" ] && [ -n "${wait_line}" ] && [ "${pin_line}" -lt "${wait_line}" ]; then
  ok "rehearsal-rollback pins the snapshot's key before wait-vm"
else
  bad "rehearsal-rollback pins the snapshot's key before wait-vm"
fi

echo
echo "--- rehearsal-pin-host-key ---"
echo

kh="${work}/home/.ssh/known_hosts"
# Stand-in for ssh-keyscan: answers for the address in KEYSCAN_IP only.
cat >"${work}/bin/ssh-keyscan" <<'EOF'
#!/usr/bin/env bash
for a in "$@"; do last="$a"; done
[ "${last}" = "${KEYSCAN_IP:-}" ] || exit 1
echo "# ${last}:22 SSH-2.0-OpenSSH_9.9"
echo "${last} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINEWNEWNEWNEWNEWNEWNEWNEWNEWNEWNEWNEWNEWNEWNEW"
EOF
chmod +x "${work}/bin/ssh-keyscan"

old='AAAAC3NzaC1lZDI1NTE5AAAAIOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLD'
other='AAAAC3NzaC1lZDI1NTE5AAAAIOTHEROTHEROTHEROTHEROTHEROTHEROTHEROTHEROTHE'
printf '192.168.122.50 ssh-ed25519 %s\n10.20.30.30 ssh-ed25519 %s\n' "${old}" "${other}" >"${kh}"

out="$(KEYSCAN_IP=192.168.122.50 M rehearsal-pin-host-key REHEARSAL_VM_IP=192.168.122.50 SSH_KNOWN_HOSTS="${kh}" REHEARSAL_PIN_TRIES=2)"
rc=$?
expect_eq "the pin succeeds when the VM answers" 0 "${rc}"
check "the VM's new key is pinned" grep -q '^192.168.122.50 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINEW' "${kh}"
if grep -q "${old}" "${kh}"; then bad "the rebuilt VM's old key is gone"; else ok "the rebuilt VM's old key is gone"; fi
check "another host's pin is kept" grep -q "^10.20.30.30 ssh-ed25519 ${other}" "${kh}"
expect_eq "the address has exactly one pin" 1 "$(grep -c '^192.168.122.50 ' "${kh}")"
if grep -q '^#' "${kh}"; then bad "ssh-keyscan's comment lines stay out of known_hosts"; else ok "ssh-keyscan's comment lines stay out of known_hosts"; fi

cp "${kh}" "${work}/before"
out="$(KEYSCAN_IP=none M rehearsal-pin-host-key REHEARSAL_VM_IP=192.168.122.50 SSH_KNOWN_HOSTS="${kh}" REHEARSAL_PIN_TRIES=2 REHEARSAL_PIN_INTERVAL=0)"
rc=$?
if [ "${rc}" -ne 0 ]; then ok "a VM that never answers fails the pin"; else bad "a VM that never answers fails the pin"; fi
check "a failed pin leaves known_hosts as it was" cmp -s "${work}/before" "${kh}"

out="$(KEYSCAN_IP=10.20.30.30 M rehearsal-pin-host-key TOFU_ENV=dev-libvirt VM_IP=10.20.30.30 SSH_KNOWN_HOSTS="${kh}")"
rc=$?
if [ "${rc}" -ne 0 ]; then ok "the pin refuses any environment but the rehearsal VM"; else bad "the pin refuses any environment but the rehearsal VM"; fi
out="$(KEYSCAN_IP=10.20.30.30 M rehearsal-pin-host-key VM_IP=10.20.30.30 SSH_KNOWN_HOSTS="${kh}" REHEARSAL_PIN_TRIES=1)"
rc=$?
if [ "${rc}" -ne 0 ]; then ok "the pin never takes VM_IP, only the rehearsal state's address"; else bad "the pin never takes VM_IP, only the rehearsal state's address"; fi
check "a refused pin leaves known_hosts as it was" cmp -s "${work}/before" "${kh}"

echo
echo "ssh-host-key-test: ${pass} passed, ${fail} failed"
[ "${fail}" -eq 0 ]
