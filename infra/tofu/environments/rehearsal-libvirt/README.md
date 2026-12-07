# Rehearsal VM

A throwaway platform VM, `portikus-rehearsal`, on the workstation host.
Restore, rebuild, load and full smoke exercises run here, so the lab VM, the
production-bound install, is never touched (STACK.md section 33). It is the
default `TOFU_ENV`.

It shares nothing with the retired pilot's `dev-libvirt` environment, whose
VM is kept shut down:

| | Retired pilot (`dev-libvirt`) | Rehearsal (`rehearsal-libvirt`) |
|---|---|---|
| VM | `portikus`, 4 vCPUs, 8 GiB | `portikus-rehearsal`, 8 vCPUs, 8 GiB by default |
| Libvirt network | `portikus`, 10.100.0.0/24 | `portikus-rehearsal`, 10.101.0.0/24 |
| Storage pool | `/var/lib/libvirt/images/portikus` | `/var/lib/libvirt/images/portikus-rehearsal` |
| OpenTofu state | in this repository's `dev-libvirt` directory | `~/.local/state/portikus/rehearsal-libvirt/terraform.tfstate` |
| Published on the LAN | port 8443, while it ran | never |

The state lives outside the repository so that every Git worktree sees the
same VM, and removing a worktree cannot leave the VM without its state.

## Use

The shell needs the `libvirt` group. Until you log in again after
`make bootstrap-host`, wrap each command in `sg libvirt -c '...'`.

```
make rehearsal-up                      # create it, wait for first boot, register its mock LMS
make configure-vm TOFU_ENV=rehearsal-libvirt
make build-workspace-image TOFU_ENV=rehearsal-libvirt   # a new VM has no image
make smoke-test   TOFU_ENV=rehearsal-libvirt
make rehearsal-snapshot                # snapshot it, so a rerun can start clean
make rehearsal-rollback                # roll it back to that snapshot
make rehearsal-destroy                 # remove the VM, disks, network and pool
```

The play makes the local administrator and prints how to read its
one-time password (`sudo cat /etc/portikus/admin-password` on the VM). A
restore brings Dex's accounts from the set's
`dex.dump` instead. For this VM the Makefile sets `PORTIKUS_USERS_FILE`
to a path that does not exist, so the play never imports the retired
users file: the accounts it would create make `make restore`
refuse the VM. `make rebuild-exercise` needs a set that holds `dex.dump`.

Every other VM target (`configure-vm`, `deploy-app`, `smoke-test`,
`security-test`, `wait-vm`) takes `TOFU_ENV=rehearsal-libvirt` and then reads
the rehearsal VM's address from its state. `ssh deploy@<address>` works with
your `~/.ssh/id_ed25519` key. `rehearsal-up` and `rehearsal-rollback` pin the
VM's SSH host key in `~/.ssh/known_hosts`, read over the host's own libvirt
network, and every connection to the VM checks it.

- `rehearsal-up` refuses to create the VM when the host has less free memory
  than the VM's size. Pass `REHEARSAL_MEMORY_MB=<MiB>` and
  `REHEARSAL_VCPUS=<n>` for a smaller VM; keep the same values on later runs,
  or OpenTofu will replace the VM with one of the new size.
- `REHEARSAL_DATA_DISK_GB=<GiB>` grows the data disk in place; `make
  configure-vm TOFU_ENV=rehearsal-libvirt` then grows the thin pool. It
  defaults to the size in the state, or 100 GiB for a new VM. The disk never
  shrinks: a smaller value than the disk's size fails the apply.
- `REHEARSAL_SSH_KEY=<file>` picks another public key for the `deploy` user.
- `configure-vm` names the site `portikus.<host LAN address>.nip.io` on
  port 443 by default. To match a restored database's site name, pass
  `PORTIKUS_PUBLIC_HOST=<name>` and `PORTIKUS_PUBLIC_PORT=<port>` to
  `configure-vm` and `smoke-test` alike. Caddy's role resolves that name to
  loopback on the VM, and the smoke test runs its checks on the VM, so
  nothing reaches the real site.
- `publish-vm` refuses this environment: it serves only the retired pilot.
- Destroy the VM when an exercise ends if it holds restored student data.
