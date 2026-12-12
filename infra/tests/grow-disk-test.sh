#!/usr/bin/env bash
# Tests the platform VM's disk grower (infra/tofu/modules/platform-vm/grow-disk.sh)
# against a stand-in virsh: a running VM is grown through QEMU, a stopped
# one through the pool, and a VM whose state cannot be read is not resized
# at all, since resizing a running VM's volume behind QEMU's back leaves the
# guest on the old size.  Needs no libvirt.
# shellcheck disable=SC2154  # pass and fail come from lib.sh
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=/dev/null
. "${REPO_ROOT}/infra/tests/lib.sh"

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT
mkdir -p "${work}/bin"

# virsh: the volume is 10 bytes until a resize; domstate answers FAKE_STATE,
# or fails when it is "error".
cat >"${work}/bin/virsh" <<'EOF'
#!/usr/bin/env bash
echo "$*" >>"${FAKE_DIR}/calls"
case "$*" in
  *vol-info*) echo "Capacity: $(cat "${FAKE_DIR}/size" 2>/dev/null || echo 10)" ;;
  *domstate*) [ "$FAKE_STATE" != error ] || { echo "error: failed to connect" >&2; exit 1; }; echo "$FAKE_STATE" ;;
  *vol-path*) echo /pool/disk.qcow2 ;;
  *blockresize* | *vol-resize*) echo 20 >"${FAKE_DIR}/size" ;;
esac
EOF
chmod +x "${work}/bin/virsh"

grow() { # STATE
  rm -f "${work}/calls" "${work}/size"
  PATH="${work}/bin:${PATH}" FAKE_DIR="$work" FAKE_STATE="$1" LIBVIRT_URI=qemu:///system DOMAIN=vm POOL=p \
    VOLUME=disk.qcow2 SIZE_BYTES=20 SIZE_VARIABLE=data_disk_size_bytes \
    bash "${REPO_ROOT}/infra/tofu/modules/platform-vm/grow-disk.sh" >"${work}/out" 2>&1
}

grow running
rc=$?
check "a running VM is grown through QEMU" grep -q blockresize "${work}/calls"
expect_eq "and the grow succeeds" 0 "$rc"

grow "shut off"
check "a stopped VM is grown through its pool" grep -q vol-resize "${work}/calls"

grow error
rc=$?
if [ "$rc" -ne 0 ] && ! grep -q -e blockresize -e vol-resize "${work}/calls"; then
  ok "a VM whose state cannot be read is not resized, and the grow fails"
else
  bad "a VM whose state cannot be read is not resized, and the grow fails (exit ${rc})"
fi

printf '\n%d passed, %d failed\n' "${pass}" "${fail}"
[ "${fail}" -eq 0 ]
