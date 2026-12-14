#!/usr/bin/env bash
# Checks the thin pool status script the lvm role installs, with fake lvs,
# dmsetup, thin_ls and date, no VM (ADR 0034, SPEC.md section 23.6):
#   - on a pool that holds thin volumes, the metadata snapshot is reserved and
#     released on the "-tpool" device, and each volume's mapped bytes are written;
#   - on a fresh pool with no thin volumes there is no "-tpool" device, so the
#     snapshot is reserved on the pool device itself, and setup does not fail;
#   - the pool's own use is written in both cases, and a failure reading the
#     volumes still leaves that file current and fails the script.
#
# The script is a Jinja template; the three expressions in it are filled in
# here with sed, so this check needs no Ansible.  /run is replaced by a
# temporary directory so the test runs unprivileged.
#
# Usage: ./infra/tests/thinpool-status-test.sh
# shellcheck disable=SC2154  # pass and fail come from lib.sh
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "${here}/../.." && pwd)"
# shellcheck source=/dev/null
. "${here}/lib.sh"
expect() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT
mkdir -p "${work}/bin" "${work}/run"
export FAKE_DIR="$work"

template="${repo}/infra/ansible/roles/lvm/templates/portikus-thinpool-status.j2"
sed -e "s#{{ (lvm_vg_name | replace('-', '--')) ~ '-' ~ (lvm_thinpool_name | replace('-', '--')) }}#portikus--data-thinpool#" \
  -e 's#{{ lvm_vg_name }}#portikus-data#g' \
  -e 's#{{ lvm_thinpool_name }}#thinpool#g' \
  -e "s#/run/#${work}/run/#g" \
  "$template" >"${work}/status.sh"
expect "every template expression was filled in" "! grep -q '{{' '${work}/status.sh'"

# lvs answers the pool's use, then the volume names and thin ids.
cat >"${work}/bin/lvs" <<'EOF2'
#!/bin/bash
case "$*" in
  *data_percent*) echo '  12.50,3.20' ;;
  *thin_id*) printf '  ws-one 1\n  ws-two 2\n' ;;
  *) exit 9 ;;
esac
EOF2
# dmsetup knows only the devices listed in the "devices" file, as the real
# one does: info on, and a message to, a missing device both fail.  Messages
# are logged.
cat >"${work}/bin/dmsetup" <<'EOF2'
#!/bin/bash
grep -qx -- "$2" "$FAKE_DIR/devices" || { echo "Device does not exist." >&2; exit 1; }
case "$1" in
  info) ;;
  message) echo "$2 $4" >>"$FAKE_DIR/messages" ;;
  *) exit 9 ;;
esac
EOF2
cat >"${work}/bin/thin_ls" <<'EOF2'
#!/bin/bash
[ -z "${FAKE_THIN_LS_FAILS:-}" ] || exit 1
printf '  1 4096\n  2 8192\n'
EOF2
chmod +x "${work}/bin/"*

# run DEVICES -- one status run with the fake device list; the exit status is
# in $code, the figures in $volumes and $use.
run() {
  printf '%s\n' "$@" >"${work}/devices"
  : >"${work}/messages"
  rm -f "${work}/run/"*
  PATH="${work}/bin:${PATH}" sh "${work}/status.sh" 2>"${work}/err"
  code=$?
  volumes=$(jq -c .volumes "${work}/run/portikus-thin-volumes.json" 2>/dev/null)
  use=$(jq -c '[.dataPercent + 0, .metadataPercent + 0]' "${work}/run/portikus-thinpool.json" 2>/dev/null)
}

run portikus--data-thinpool portikus--data-thinpool-tpool
expect "a pool with thin volumes succeeds" "[ '$code' = 0 ]"
expect "and reserves its metadata snapshot on the -tpool device" \
  "grep -qx 'portikus--data-thinpool-tpool reserve_metadata_snap' '${work}/messages'"
expect "and releases it again there" \
  "[ \"\$(tail -n 1 '${work}/messages')\" = 'portikus--data-thinpool-tpool release_metadata_snap' ]"
expect "and never messages the pool device" \
  "! grep -q '^portikus--data-thinpool ' '${work}/messages'"
expect "and writes each volume's mapped bytes" "[ '$volumes' = '{\"ws-one\":4096,\"ws-two\":8192}' ]"

run portikus--data-thinpool
expect "a fresh pool with no -tpool device succeeds" "[ '$code' = 0 ]"
expect "and reserves its metadata snapshot on the pool device itself" \
  "grep -qx 'portikus--data-thinpool reserve_metadata_snap' '${work}/messages'"
expect "and releases it again there" \
  "[ \"\$(tail -n 1 '${work}/messages')\" = 'portikus--data-thinpool release_metadata_snap' ]"
expect "and writes the volumes' figures" "[ '$volumes' = '{\"ws-one\":4096,\"ws-two\":8192}' ]"
expect "and the pool's own use" "[ '$use' = '[12.5,3.2]' ]"

FAKE_THIN_LS_FAILS=1 run portikus--data-thinpool
expect "a failed volume read fails the script" "[ '$code' != 0 ]"
expect "and says the volume use was not written" "grep -q 'thin volume use not written' '${work}/err'"
expect "but the pool's own use is written" "[ '$use' = '[12.5,3.2]' ]"
expect "and the snapshot is still released" \
  "[ \"\$(tail -n 1 '${work}/messages')\" = 'portikus--data-thinpool release_metadata_snap' ]"

echo ""
echo "--- thin pool status: ${pass} passed, ${fail} failed ---"
[ "$fail" -eq 0 ]
