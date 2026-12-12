#!/usr/bin/env bash
# Grows one of the platform VM's disks in place to SIZE_BYTES; never shrinks it.
# Called by OpenTofu (terraform_data.os_disk_size and data_disk_size) with
# LIBVIRT_URI, DOMAIN, POOL, VOLUME, SIZE_BYTES and SIZE_VARIABLE set.
set -euo pipefail

virsh_() { virsh -q -c "$LIBVIRT_URI" "$@"; }
capacity() { virsh_ vol-info --bytes --pool "$POOL" "$VOLUME" | awk '$1 == "Capacity:" { print $2 }'; }

current=$(capacity)
if [ -z "$current" ]; then
  echo "grow-disk: cannot read the size of ${VOLUME} in pool ${POOL}" >&2
  exit 1
fi
if [ "$SIZE_BYTES" -lt "$current" ]; then
  echo "grow-disk: refusing to shrink ${VOLUME} from ${current} to ${SIZE_BYTES} bytes; set ${SIZE_VARIABLE} back to at least ${current}" >&2
  exit 1
fi
if [ "$SIZE_BYTES" -eq "$current" ]; then
  echo "grow-disk: ${VOLUME} is already ${current} bytes"
  exit 0
fi

# A running VM must be told through QEMU, so the guest sees the new size at
# once; a state that cannot be read must not be taken for a stopped VM.
if ! state=$(virsh_ domstate "$DOMAIN"); then
  echo "grow-disk: cannot read the state of ${DOMAIN}, so ${VOLUME} was not resized" >&2
  exit 1
fi
if [ "$state" = running ]; then
  virsh_ blockresize "$DOMAIN" "$(virsh_ vol-path --pool "$POOL" "$VOLUME")" "${SIZE_BYTES}B"
else
  virsh_ vol-resize --pool "$POOL" "$VOLUME" "${SIZE_BYTES}B"
fi

now=$(capacity)
if [ "$now" != "$SIZE_BYTES" ]; then
  echo "grow-disk: ${VOLUME} is ${now} bytes after the resize, not ${SIZE_BYTES}" >&2
  exit 1
fi
echo "grow-disk: grew ${VOLUME} from ${current} to ${SIZE_BYTES} bytes"
