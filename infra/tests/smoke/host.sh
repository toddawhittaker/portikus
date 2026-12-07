#!/usr/bin/env bash
# The platform VM: SSH, Incus, LVM thin storage, the firewall, and the
# VM's copy of the workspace script.
# Sourced by infra/tests/smoke-test.sh, which sets the globals and helpers used here.
# shellcheck disable=SC2154  # set by smoke-test.sh and the files sourced before this one
# shellcheck disable=SC2034  # read by the files sourced after this one

# 1. SSH reachability
check "SSH to platform VM"                    ssh_cmd true

# 2. Incus is running
check "Incus daemon is active"                ssh_cmd systemctl is-active incus

# The volume group is whichever the play was given (docs/SPEC.md section
# 21.12), so it is read from the Incus pool, and its disk from LVM.
STORAGE_VG=$(ssh_cmd sudo -n incus storage get workspace-data source 2>/dev/null || true)
if ! [[ "$STORAGE_VG" =~ ^[A-Za-z0-9_.+-]+$ ]]; then
  bad "Incus reports the storage volume group ('sudo -n incus storage get workspace-data source' returned '${STORAGE_VG}'; the SSH user needs passwordless sudo)"
  STORAGE_VG=""
fi
STORAGE_PVS=$(ssh_cmd sudo -n pvs --noheadings -o pv_name --select "vg_name=${STORAGE_VG:-none}" 2>/dev/null | tr -d ' ' || true)

# 3. LVM volume group exists
check "LVM volume group ${STORAGE_VG:-(none)}"  ssh_cmd sudo -n vgs "${STORAGE_VG:-none}"

# 4. LVM thin pool exists
check "LVM thin pool thinpool"                ssh_cmd sudo -n lvs "${STORAGE_VG:-none}/thinpool"

# 5. Incus storage pool exists
check "Incus storage pool workspace-data"     ssh_cmd sudo -n incus storage show workspace-data

# 6. Incus network exists
check "Incus network portikus-ws"             ssh_cmd sudo -n incus network show portikus-ws

# 7. Incus project exists
check "Incus project portikus"                ssh_cmd sudo -n incus project show portikus

# 8. Workspace profile exists
check "Incus workspace profile"               ssh_cmd sudo -n incus profile show workspace --project portikus

# 9. nftables is loaded
check "nftables is active"                    ssh_cmd systemctl is-active nftables

# 10. IP forwarding is enabled
# shellcheck disable=SC2016  # expansion is intentionally remote-side
check "IPv4 forwarding"                       ssh_cmd 'test "$(/usr/sbin/sysctl -n net.ipv4.ip_forward)" = 1'

# 10a. Host hardening (docs/SPEC.md sections 24.1 and 24.4): sshd takes keys
#      only, the kernel settings are live, and the firewall limits per source.
for setting in "passwordauthentication no" "kbdinteractiveauthentication no" \
  "permitrootlogin (without|prohibit)-password" "maxauthtries 3" "logingracetime 30"; do
  check "sshd runs with ${setting}" ssh_cmd "sudo /usr/sbin/sshd -T | grep -Eqx '${setting}'"
done
# shellcheck disable=SC2016  # expansion is intentionally remote-side
check "every kernel hardening setting is live" ssh_cmd \
  'grep -E "^[a-z]" /etc/sysctl.d/90-portikus-hardening.conf | while IFS=" =" read -r k v; do test "$(sudo /usr/sbin/sysctl -n "$k")" = "$v" || exit 1; done'
check "the firewall rate limits new SSH connections per source" \
  ssh_cmd "sudo nft list chain inet filter input | grep -q 'update @ssh_rate4'"
# In the tunnel profile (SPEC.md 24.10) HTTPS is accepted only from the
# connector's addresses, uncapped, and port 80 stays closed, so the per-source
# cap is checked only outside it.
INPUT_CHAIN=$(ssh_cmd "sudo nft list chain inet filter input" 2>/dev/null)
no_open_web_accept() { ! grep -Eq '^[[:space:]]*tcp dport [0-9]+ (ct state new .*)?accept$' <<<"${INPUT_CHAIN}"; }
no_port80_accept() { ! grep -v portikus-ws <<<"${INPUT_CHAIN}" | grep -Eq 'tcp dport (80|\{[^}]*\b80\b[^}]*\}) .*accept'; }
if grep -Eq 'tcp dport [0-9]+ ip6? saddr .* accept' <<<"${INPUT_CHAIN}"; then
  check "tunnel profile: HTTPS is not accepted from every source" no_open_web_accept
  check "tunnel profile: port 80 is not accepted" no_port80_accept
else
  check "the firewall caps web connections per source" grep -q 'add @web_conns4' <<<"${INPUT_CHAIN}"
fi

# 11. The storage volume group sits on a disk or a loop-backed file
check "the storage volume group has a physical volume" test -n "${STORAGE_PVS}"

# 12. configure-vm keeps the VM's Incus script in step with the repository.
#     A host set up from the package has no copy, so this run brings its
#     own and removes it at exit.
WORKSPACE_SCRIPT="/var/lib/portikus/incus/workspace.sh"
repo_script_sum=$(sha256sum "${TESTS_DIR}/../incus/workspace.sh" | cut -d' ' -f1)
if ssh_cmd test -d /var/lib/portikus/incus; then
  vm_script_sum=$(ssh_cmd "sha256sum ${WORKSPACE_SCRIPT}" 2>/dev/null | cut -d' ' -f1)
  if [ -n "$repo_script_sum" ] && [ "$vm_script_sum" = "$repo_script_sum" ]; then
    ok "the VM's workspace.sh matches this checkout's"
  else
    bad "the VM's workspace.sh (${vm_script_sum:-missing}) differs from this checkout's; run make configure-vm from this checkout"
  fi
else
  WORKSPACE_SCRIPT="/tmp/portikus-smoke-workspace.sh"
  ssh_cmd_stdin "cat >${WORKSPACE_SCRIPT}" <"${TESTS_DIR}/../incus/workspace.sh"
  skip "the VM's workspace.sh (a packaged host has none; this run uses ${WORKSPACE_SCRIPT})"
fi

# 13. `sudo portikus versions` (docs/SPEC.md section 24.12) names a version
#     for the kernel, Incus, Caddy, Dex, PostgreSQL, Node, the package, the
#     workspace image, Docker in it, and both coding agents. It prints
#     `unknown` and exits non-zero for any it cannot read.
VERSIONS_OUT=$(ssh_cmd sudo -n portikus versions 2>&1)
VERSIONS_RC=$?
for component in kernel incus caddy dex postgresql node portikus workspace-image docker claude-code codex; do
  check "portikus versions lists ${component} with a version" \
    grep -Eq "^${component} +[^ ]*[0-9]" <<<"${VERSIONS_OUT}"
done
versions_all_known() { [ "${VERSIONS_RC}" = 0 ] && ! grep -q unknown <<<"${VERSIONS_OUT}"; }
check "portikus versions names nothing unknown and exits 0" versions_all_known

echo ""
echo "--- Host results: ${pass} passed, ${fail} failed ---"
echo ""
