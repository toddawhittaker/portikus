#!/usr/bin/env bash
# make backup CHECK_STATE=1: a backup that also proves it changed no
# workspace, user or setting, with the security suite's snapshot of them.
# It lives here, not in the backup script, because the package ships no
# infra/tests.  The set is kept either way.
#
# Usage: backup-check-state.sh --vm-name <name> <vm-ip>   (backup.sh's arguments)
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
. "${here}/security/lib.sh"

# The snapshot helper reads these three.
# shellcheck disable=SC2034
SEC_VM="${!#}"
# shellcheck disable=SC2034
SEC_START_EPOCH=$(date +%s)
# shellcheck disable=SC2034
SEC_AUDIT_MAX=$(sec_psql "SELECT COALESCE(max(id), 0) FROM audit_events")

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
sec_snapshot_others >"${work}/before"
rc=0
bash "${here}/../host/backup.sh" "$@" || rc=$?
sec_snapshot_others >"${work}/after"
if ! diff -u "${work}/before" "${work}/after"; then
  echo "[backup] FAIL: workspaces, users or settings changed during the backup (the set is kept)" >&2
  exit 1
fi
echo "[backup] workspaces, users and settings are the same before and after"
exit "$rc"
