#!/usr/bin/env bash
# Takes or restores the rehearsal VM's one named snapshot, so a rerun
# can start at the smoke test instead of repeating install and image build.
# Usage: rehearsal-snapshot.sh snapshot | rollback
#
# The snapshot is internal to the two qcow2 disks and is taken with the VM shut
# off, so it holds no memory and is consistent without help from the guest.
# The domain name is fixed here: this script cannot reach the pilot, `portikus`.
set -euo pipefail

URI=qemu:///system
DOMAIN=portikus-rehearsal
SNAPSHOT=ready
SHUTDOWN_WAIT_SECONDS=${SHUTDOWN_WAIT_SECONDS:-180}

say() { echo "rehearsal-snapshot.sh: $*"; }
die() { say "$*" >&2; exit 1; }
virsh_() { virsh -q -c "$URI" "$@"; }
state() { virsh_ domstate "$DOMAIN" 2>/dev/null || echo absent; }
has_snapshot() { virsh_ snapshot-list --name "$DOMAIN" 2>/dev/null | grep -qx "$SNAPSHOT"; }

require_domain() {
  [ "$(state)" != absent ] || die "$DOMAIN does not exist; run make rehearsal-up first"
}

# A clean guest shutdown only; a forced power-off could leave the disks dirty.
shut_off() {
  [ "$(state)" = "shut off" ] && return 0
  say "shutting down $DOMAIN"
  virsh_ shutdown "$DOMAIN" >/dev/null
  for _ in $(seq 1 "$SHUTDOWN_WAIT_SECONDS"); do
    [ "$(state)" = "shut off" ] && return 0
    sleep 1
  done
  die "$DOMAIN did not shut off within ${SHUTDOWN_WAIT_SECONDS}s; not forcing it. Stop it yourself and run this again"
}

case "${1:-}" in
snapshot)
  require_domain
  was=$(state)
  shut_off
  if has_snapshot; then
    say "replacing the existing snapshot $SNAPSHOT"
    virsh_ snapshot-delete "$DOMAIN" "$SNAPSHOT" >/dev/null
  fi
  virsh_ snapshot-create-as "$DOMAIN" "$SNAPSHOT" --atomic \
    --description "rehearsal VM after install, first sign-in and image build" >/dev/null
  say "took snapshot $SNAPSHOT of $DOMAIN"
  if [ "$was" = running ]; then
    virsh_ start "$DOMAIN" >/dev/null
    say "started $DOMAIN again"
  fi
  ;;
rollback)
  require_domain
  has_snapshot || die "$DOMAIN has no snapshot $SNAPSHOT; run make rehearsal-snapshot after install and image build"
  # Reverting a running domain stops it without a clean shutdown; that is fine,
  # because everything the VM held is replaced by the snapshot.
  virsh_ snapshot-revert "$DOMAIN" "$SNAPSHOT" >/dev/null
  say "reverted $DOMAIN to snapshot $SNAPSHOT"
  [ "$(state)" = running ] || virsh_ start "$DOMAIN" >/dev/null
  say "started $DOMAIN"
  ;;
*)
  die "usage: rehearsal-snapshot.sh snapshot | rollback" ;;
esac
