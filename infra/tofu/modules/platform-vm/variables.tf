# Variables for the platform VM module (STACK.md sections 19, 23).
# The module declares what Portikus needs; the environment wires
# provider-specific values.

variable "libvirt_uri" {
  description = "Libvirt connection URI, for growing the data disk"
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
  default     = 21474836480 # 20 GiB
}

variable "data_disk_size_bytes" {
  description = "Workspace-data disk size in bytes"
  type        = number
  default     = 107374182400 # 100 GiB
}

# A dated build, not trixie/latest: Debian replaces latest at every refresh,
# which would break the pinned checksum. Bump both together from that
# build's SHA512SUMS when the download starts to fail (infra/README.md).
variable "base_image_url" {
  description = "URL of the Debian cloud image (qcow2)"
  type        = string
  default     = "https://cloud.debian.org/images/cloud/trixie/20261209-2687/debian-13-generic-amd64-20261209-2687.qcow2"
}

variable "base_image_sha512" {
  description = "SHA-512 checksum of the base image file"
  type        = string
  default     = "57c43b80ddfa1d097bbc97d4cade1b13e6804bbd292e529354a5abe492e43a4f9b215f38ec6229cd517621caa2970fba7905a3df5b7869de26faa42e5ad77795"
}

variable "base_image_cache_path" {
  description = "Local path to cache the verified base image"
  type        = string
  # Must be writable by the operator running tofu (the download runs as
  # them); libvirt reads it as root when importing the volume.
  default = "~/.cache/portikus/debian-13-generic-amd64.qcow2"
}

variable "cloud_init_user_data" {
  description = "cloud-init user-data as a string"
  type        = string
}

variable "mac_address" {
  description = "MAC address of the VM's network interface; empty lets libvirt pick one"
  type        = string
  default     = ""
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
