variable "ssh_public_key" {
  description = "SSH public key for the deploy user. Set it in terraform.tfvars (git-ignored); see terraform.tfvars.example."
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
  description = "Name of the platform VM"
  type        = string
  default     = "portikus"
}

variable "vcpus" {
  description = "Number of virtual CPUs"
  type        = number
  default     = 4
}

variable "memory_mb" {
  description = "RAM in megabytes"
  type        = number
  default     = 8192
}

variable "os_disk_size_bytes" {
  description = "OS disk size in bytes"
  type        = number
  default     = 64424509440 # 60 GiB
}

variable "data_disk_size_bytes" {
  description = "Workspace-data disk size in bytes"
  type        = number
  default     = 107374182400 # 100 GiB
}

variable "mac_address" {
  description = "MAC address of the VM's network interface. Fixed, so a destroyed and recreated VM gets the same DHCP address."
  type        = string
  default     = "52:54:00:f6:44:35"

  validation {
    condition     = can(regex("^52:54:00(:[0-9a-f]{2}){3}$", var.mac_address))
    error_message = "mac_address must be a libvirt MAC address such as 52:54:00:12:34:56."
  }
}

variable "network_name" {
  description = "Libvirt network name"
  type        = string
  default     = "portikus"
}

variable "network_cidr" {
  description = "CIDR for the libvirt network"
  type        = list(string)
  default     = ["10.100.0.0/24"]
}

variable "pool_name" {
  description = "Libvirt storage pool name"
  type        = string
  default     = "portikus"
}

variable "pool_path" {
  description = "Path on the host for the libvirt storage pool"
  type        = string
  default     = "/var/lib/libvirt/images/portikus"
}
