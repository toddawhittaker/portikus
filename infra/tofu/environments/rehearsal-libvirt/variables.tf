# Defaults size the VM for the 25-workspace load test. The Makefile passes
# REHEARSAL_VCPUS and REHEARSAL_MEMORY_MB, whose defaults match these.

variable "ssh_public_key" {
  description = "SSH public key for the deploy user. make rehearsal-up passes ~/.ssh/id_ed25519.pub (REHEARSAL_SSH_KEY)."
  type        = string

  validation {
    condition     = can(regex("^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256) ", var.ssh_public_key))
    error_message = "ssh_public_key must be an OpenSSH public key line, e.g. the contents of ~/.ssh/id_ed25519.pub."
  }
}

variable "libvirt_uri" {
  description = "Libvirt connection URI"
  type        = string
  default     = "qemu:///system"
}

variable "vm_name" {
  description = "Name of the rehearsal VM"
  type        = string
  default     = "portikus-rehearsal"

  validation {
    condition     = var.vm_name != "portikus"
    error_message = "vm_name must differ from the pilot's name, portikus."
  }
}

variable "vcpus" {
  description = "Number of virtual CPUs"
  type        = number
  default     = 12
}

variable "memory_mb" {
  description = "RAM in megabytes"
  type        = number
  default     = 24576
}

variable "os_disk_size_bytes" {
  description = "OS disk size in bytes; large enough for the install test, which builds the workspace image twice in the VM"
  type        = number
  default     = 68719476736 # 64 GiB
}

variable "data_disk_size_bytes" {
  description = "Workspace-data disk size in bytes (sparse qcow2)"
  type        = number
  default     = 107374182400 # 100 GiB
}

variable "mac_address" {
  description = "MAC address of the VM's network interface. Fixed, so a destroyed and recreated VM gets the same DHCP address."
  type        = string
  default     = "52:54:00:16:b1:88"

  validation {
    condition     = can(regex("^52:54:00(:[0-9a-f]{2}){3}$", var.mac_address))
    error_message = "mac_address must be a libvirt MAC address such as 52:54:00:12:34:56."
  }
}

variable "network_name" {
  description = "Libvirt network name"
  type        = string
  default     = "portikus-rehearsal"

  validation {
    condition     = var.network_name != "portikus"
    error_message = "network_name must differ from the pilot's network, portikus."
  }
}

variable "network_cidr" {
  description = "CIDR for the libvirt network"
  type        = list(string)
  default     = ["10.101.0.0/24"]

  validation {
    condition     = !contains(var.network_cidr, "10.100.0.0/24")
    error_message = "network_cidr must not be the pilot's network, 10.100.0.0/24."
  }
}

variable "pool_name" {
  description = "Libvirt storage pool name"
  type        = string
  default     = "portikus-rehearsal"

  validation {
    condition     = var.pool_name != "portikus"
    error_message = "pool_name must differ from the pilot's pool, portikus."
  }
}

variable "pool_path" {
  description = "Path on the host for the libvirt storage pool"
  type        = string
  default     = "/var/lib/libvirt/images/portikus-rehearsal"

  validation {
    condition     = var.pool_path != "/var/lib/libvirt/images/portikus"
    error_message = "pool_path must differ from the pilot's pool path."
  }
}
