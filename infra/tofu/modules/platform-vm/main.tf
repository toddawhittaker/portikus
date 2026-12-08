# Platform VM module — libvirt provider (STACK.md sections 19, 23).
#
# Resources: network, storage pool, base image volume, OS disk,
# workspace-data disk, cloud-init ISO, and the VM itself.

terraform {
  required_providers {
    libvirt = {
      source  = "dmacvicar/libvirt"
      version = "0.9.9"
    }
  }
}

# ── Storage pool ────────────────────────────────────────────────

resource "libvirt_pool" "portikus" {
  name = var.pool_name
  type = "dir"

  target = {
    path = var.pool_path
  }
}

# ── Network ─────────────────────────────────────────────────────

# NAT with DHCP over the whole subnet; the host is its first address.
resource "libvirt_network" "portikus" {
  name      = var.network_name
  autostart = true

  forward = {
    mode = "nat"
  }

  ips = [{
    address = cidrhost(var.network_cidr[0], 1)
    prefix  = tonumber(split("/", var.network_cidr[0])[1])
    dhcp = {
      ranges = [{
        start = cidrhost(var.network_cidr[0], 2)
        end   = cidrhost(var.network_cidr[0], -2)
      }]
    }
  }]
}

# ── Base image (download + SHA-512 verification) ───────────────

resource "terraform_data" "base_image_verified" {
  input = {
    url    = var.base_image_url
    sha512 = var.base_image_sha512
    path   = pathexpand(var.base_image_cache_path)
  }

  provisioner "local-exec" {
    # bash, not /bin/sh: dash has no pipefail.
    interpreter = ["/bin/bash", "-c"]
    command     = <<-SCRIPT
      set -euo pipefail
      dest="${self.input.path}"
      mkdir -p "$(dirname "$dest")"
      expected="${self.input.sha512}"

      if [ -f "$dest" ]; then
        actual=$(sha512sum "$dest" | awk '{print $1}')
        if [ "$actual" = "$expected" ]; then
          echo "Base image already cached and verified."
          exit 0
        fi
        echo "Cached image checksum mismatch; re-downloading."
        rm -f "$dest"
      fi

      echo "Downloading base image..."
      curl -fSL -o "$dest.tmp" "${self.input.url}"

      echo "$expected  $dest.tmp" | sha512sum --check --strict
      mv "$dest.tmp" "$dest"
      echo "Base image downloaded and verified."
    SCRIPT
  }
}

resource "libvirt_volume" "base_image" {
  name = "${var.vm_name}-base.qcow2"
  pool = libvirt_pool.portikus.name

  target = {
    format = { type = "qcow2" }
  }

  create = {
    content = { url = pathexpand(var.base_image_cache_path) }
  }

  depends_on = [terraform_data.base_image_verified]
}

# Both disks are qcow2 compat 1.1 (libvirt's default is 0.10, where a guest's
# trim frees nothing on the host for a disk with a backing file) and start
# empty: allocation 0 asks libvirt for a sparse file, not a preallocated one.
# The provider cannot change a volume in place, so capacity and allocation
# are ignored after creation: grow-disk.sh grows a disk, and allocation is
# what the guest has written.

# ── OS disk (backed by the base image) ──────────────────────────

resource "libvirt_volume" "os_disk" {
  name       = "${var.vm_name}-os.qcow2"
  pool       = libvirt_pool.portikus.name
  capacity   = var.os_disk_size_bytes
  allocation = 0

  target = {
    format = { type = "qcow2" }
    compat = "1.1"
  }

  backing_store = {
    path   = libvirt_volume.base_image.path
    format = { type = "qcow2" }
  }

  # cloud-init grows the root partition at boot; os_disk_size grows the disk.
  lifecycle {
    ignore_changes = [capacity, allocation]
  }
}

resource "terraform_data" "os_disk_size" {
  triggers_replace = var.os_disk_size_bytes

  provisioner "local-exec" {
    command = "bash ${path.module}/grow-disk.sh"
    environment = {
      LIBVIRT_URI   = var.libvirt_uri
      DOMAIN        = libvirt_domain.vm.name
      POOL          = libvirt_pool.portikus.name
      VOLUME        = libvirt_volume.os_disk.name
      SIZE_BYTES    = var.os_disk_size_bytes
      SIZE_VARIABLE = "os_disk_size_bytes"
    }
  }
}

# ── Workspace-data disk (blank, formatted inside the VM) ────────

resource "libvirt_volume" "data_disk" {
  name       = "${var.vm_name}-data.qcow2"
  pool       = libvirt_pool.portikus.name
  capacity   = var.data_disk_size_bytes
  allocation = 0

  target = {
    format = { type = "qcow2" }
    compat = "1.1"
  }

  # A replaced data disk would erase every workspace; data_disk_size grows
  # it in place instead.
  lifecycle {
    ignore_changes = [capacity, allocation]
  }
}

# Grows the data disk in place when data_disk_size_bytes goes up, and fails
# rather than shrink it.  Ansible's lvm role then grows the pool onto it.
resource "terraform_data" "data_disk_size" {
  triggers_replace = var.data_disk_size_bytes

  provisioner "local-exec" {
    command = "bash ${path.module}/grow-disk.sh"
    environment = {
      LIBVIRT_URI   = var.libvirt_uri
      DOMAIN        = libvirt_domain.vm.name
      POOL          = libvirt_pool.portikus.name
      VOLUME        = libvirt_volume.data_disk.name
      SIZE_BYTES    = var.data_disk_size_bytes
      SIZE_VARIABLE = "data_disk_size_bytes"
    }
  }
}

# ── cloud-init ISO ──────────────────────────────────────────────

# The provider writes the ISO under /tmp and the volume copies it into the
# pool. cloud-init reads it only on a new OS disk's first boot, so the volume
# is made again with each new OS disk and otherwise left alone, also when a
# host reboot empties /tmp and the ISO is written again.
resource "libvirt_cloudinit_disk" "init" {
  name      = "${var.vm_name}-cloudinit"
  user_data = var.cloud_init_user_data
  meta_data = yamlencode({ instance-id = var.vm_name, local-hostname = var.vm_name })
}

resource "libvirt_volume" "cloudinit" {
  name = "${var.vm_name}-cloudinit.iso"
  pool = libvirt_pool.portikus.name

  create = {
    content = { url = libvirt_cloudinit_disk.init.path }
  }

  lifecycle {
    ignore_changes       = [create]
    replace_triggered_by = [libvirt_volume.os_disk]
  }
}

# ── VM ──────────────────────────────────────────────────────────

resource "libvirt_domain" "vm" {
  name        = var.vm_name
  type        = "kvm"
  vcpu        = var.vcpus
  memory      = var.memory_mb
  memory_unit = "MiB"
  running     = true

  # A replaced OS disk keeps the same path, so nothing in the domain's own
  # arguments changes and the running VM would silently keep using the
  # deleted old file. Rebuild the VM whenever the OS disk is replaced.
  lifecycle {
    replace_triggered_by = [libvirt_volume.os_disk]
  }

  os = {
    type      = "hvm"
    type_arch = "x86_64"
  }

  features = {
    acpi = true
    apic = {}
  }

  cpu = {
    mode = "host-passthrough"
  }

  devices = {
    # File disks, not pool volumes: libvirt's AppArmor helper on Ubuntu and
    # Pop!_OS does not resolve pool volumes to paths, so QEMU would be denied
    # its disks and their backing image. discard and detect_zeroes pass the
    # guest's trims and zeroed blocks through, so the host files shrink.
    disks = [
      {
        device = "disk"
        source = { file = { file = libvirt_volume.os_disk.path } }
        target = { dev = "vda", bus = "virtio" }
        driver = { name = "qemu", type = "qcow2", discard = "unmap", detect_zeros = "unmap" }
      },
      {
        device = "disk"
        source = { file = { file = libvirt_volume.data_disk.path } }
        target = { dev = "vdb", bus = "virtio" }
        driver = { name = "qemu", type = "qcow2", discard = "unmap", detect_zeros = "unmap" }
      },
      {
        device    = "cdrom"
        source    = { file = { file = libvirt_volume.cloudinit.path } }
        target    = { dev = "hdc", bus = "ide" }
        driver    = { name = "qemu", type = "raw" }
        read_only = true
      },
    ]

    interfaces = [{
      model = { type = "virtio" }
      # A replaced domain must keep its MAC address: cloud-init's network
      # configuration matches it.
      mac    = var.mac_address != "" ? { address = var.mac_address } : null
      source = { network = { network = libvirt_network.portikus.name } }
      wait_for_ip = {
        source  = "lease"
        network = var.network_cidr[0]
      }
    }]

    # Serial console only (`virsh console <vm>`); no VNC listener.
    consoles = [{
      target = { type = "serial", port = 0 }
    }]

    # The Debian image's GRUB resets the VM in a loop when it has no video
    # card, though nothing ever displays it.
    videos = [{
      model = { type = "vga" }
    }]

    rngs = [{
      model   = "virtio"
      backend = { random = "/dev/urandom" }
    }]
  }
}

# The provider cannot remove a domain that has snapshots, and make
# rehearsal-snapshot leaves one, so they are deleted first whenever the
# domain is destroyed or replaced.
resource "terraform_data" "snapshot_cleanup" {
  input = { uri = var.libvirt_uri, domain = libvirt_domain.vm.name }

  # The UUID changes only when the domain is replaced, not on an in-place
  # change such as more vCPUs, which keeps the snapshot.
  lifecycle {
    replace_triggered_by = [libvirt_domain.vm.uuid]
  }

  provisioner "local-exec" {
    when        = destroy
    interpreter = ["/bin/bash", "-c"]
    command     = <<-SCRIPT
      set -euo pipefail
      virsh_() { virsh -q -c '${self.input.uri}' "$@"; }
      for s in $(virsh_ snapshot-list --name '${self.input.domain}' 2>/dev/null || true); do
        echo "snapshot_cleanup: deleting snapshot $s of ${self.input.domain}"
        virsh_ snapshot-delete '${self.input.domain}' "$s" >/dev/null || virsh_ snapshot-delete '${self.input.domain}' "$s" --metadata >/dev/null
      done
    SCRIPT
  }
}

data "libvirt_domain_interface_addresses" "vm" {
  domain = libvirt_domain.vm.name
  source = "lease"
}
