#!/usr/bin/env bash
# Pins the SSH transport to a server (docs/SPEC.md section 24.10): no
# command on the remote path turns host-key checking off or accepts a new
# key on first contact, Ansible checks the key, wait-vm checks it, the test
# scripts' ssh helpers (smoke, security and load runs) refuse an unpinned
# server and say how to pin it, and rehearsal-up and rehearsal-rollback pin
# the rehearsal VM's new key in known_hosts before anything connects.  Needs
# no VM: the pin is run against a stand-in ssh-keyscan and a throwaway
# known_hosts, and the helpers against a stand-in ssh.  `make infra-check`
# runs it.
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
# infra/tests are held to the same rule, accept-new included: a machine with
# no pin must refuse a server, not trust it on first contact.
disabled='StrictHostKeyChecking[ =]*"?(no|off|accept-new|ask)|UserKnownHostsFile[ =]*"?/dev/null|host_key_checking[ ]*=[ ]*(false|no|0)|HOST_KEY_CHECKING=[^ ]*(false|no|0)'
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
# Goals given to one make run at once under make -j, so each step is a make of its own.
if grep -qE 'rehearsal-preflight && .*[ )]infra-apply && .*[ )]rehearsal-pin-host-key && .*[ )]wait-vm && ' <<<"$(recipe rehearsal-up)"; then
  ok "rehearsal-up pins the new key between infra-apply and wait-vm, one step after another even under make -j"
else
  bad "rehearsal-up pins the new key between infra-apply and wait-vm, one step after another even under make -j"
fi
rollback="$(recipe rehearsal-rollback-run)"
pin_line="$(grep -n 'rehearsal-pin-host-key' <<<"${rollback}" | cut -d: -f1)"
wait_line="$(grep -n 'wait-vm' <<<"${rollback}" | cut -d: -f1)"
if [ -n "${pin_line}" ] && [ -n "${wait_line}" ] && [ "${pin_line}" -lt "${wait_line}" ]; then
  ok "rehearsal-rollback pins the snapshot's key before wait-vm"
else
  bad "rehearsal-rollback pins the snapshot's key before wait-vm"
fi

echo
echo "--- the test scripts' ssh helpers (infra/tests/lib.sh) ---"
echo

# A stand-in ssh that records its arguments and answers as the case says.
mkdir -p "${work}/fake" "${work}/run"
cat >"${work}/fake/ssh" <<'EOF'
#!/usr/bin/env bash
echo "$*" >>"${FAKE_SSH_LOG:-/dev/null}"
case "${FAKE_SSH:-ok}" in
  ok) exit 0 ;;
  unknown) echo "No ED25519 host key is known for 192.0.2.1 and you have requested strict checking." >&2
           echo "Host key verification failed." >&2; exit 255 ;;
  changed) echo "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @" >&2
           echo "Host key verification failed." >&2; exit 255 ;;
  down) echo "ssh: connect to host 192.0.2.1 port 22: Connection timed out" >&2; exit 255 ;;
esac
EOF
chmod +x "${work}/fake/ssh"
export FAKE_SSH_LOG="${work}/ssh-log"

: >"${FAKE_SSH_LOG}"
PATH="${work}/fake:${PATH}" bash -c '. infra/tests/lib.sh; vm_ssh deploy@192.0.2.1 true; vm_ssh_stdin deploy@192.0.2.1 true </dev/null'
expect_eq "vm_ssh and vm_ssh_stdin both run ssh" 2 "$(grep -c . "${FAKE_SSH_LOG}")"
expect_eq "both refuse an unpinned server (StrictHostKeyChecking=yes)" 2 "$(grep -c 'StrictHostKeyChecking=yes' "${FAKE_SSH_LOG}")"
expect_eq "neither accepts a new key on first contact" 0 "$(grep -ci 'accept-new' "${FAKE_SSH_LOG}")"

pin_check() { # CASE DEST: the message on both streams; the status is the function's
  FAKE_SSH="$1" PATH="${work}/fake:${PATH}" require_pinned_host_key "$2" 2>&1
}
for c in unknown changed; do
  out="$(pin_check "${c}" deploy@192.0.2.1)"
  pin_rc=$?
  expect_eq "a ${c} key stops the run" 1 "${pin_rc}"
  case "${out}" in
    *"192.0.2.1"*"make rehearsal-pin-host-key"*"ssh-keyscan"*"ssh-keygen -lF 192.0.2.1"*) ok "the ${c}-key message names the host and both ways to pin it" ;;
    *) bad "the ${c}-key message names the host and both ways to pin it (got: ${out})" ;;
  esac
done
out="$(pin_check ok deploy@192.0.2.1)"
pin_rc=$?
expect_eq "a pinned server passes, silently" "0:" "${pin_rc}:${out}"
out="$(pin_check down deploy@192.0.2.1)"
pin_rc=$?
expect_eq "a server that does not answer is left to the caller's own message" "0:" "${pin_rc}:${out}"

# Each script that connects runs the check before it creates anything.
# 192.0.2.1 is a documentation address; the stand-in ssh answers for it.
for script in smoke-test.sh security-test.sh load-test.sh; do
  args=(192.0.2.1)
  [ "${script}" = load-test.sh ] && args=(192.0.2.1 2)
  out="$(FAKE_SSH=unknown PATH="${work}/fake:${PATH}" TMPDIR="${work}/run" PORTIKUS_REHEARSAL_VM_IP=192.0.2.1 \
    timeout 60 bash "infra/tests/${script}" "${args[@]}" 2>&1)"
  rc=$?
  if [ "${rc}" -ne 0 ] && [[ "${out}" == *"make rehearsal-pin-host-key"* ]]; then
    ok "${script} stops on an unpinned server and says how to pin it"
  else
    bad "${script} stops on an unpinned server and says how to pin it (exit ${rc}: ${out})"
  fi
done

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
