output "vm_ip" {
  description = "IPv4 addresses leased to the VM; empty while it is off"
  value       = [for a in flatten(data.libvirt_domain_interface_addresses.vm.interfaces[*].addrs) : a.addr if a.type == "ipv4"]
}
