# Running Portikus on several compute servers: design and reasoning

**Status:** proposed, not approved, nothing built. Written 2026-12-26.

This plan records how Portikus could grow past one server, why that design was
chosen, and what was rejected. SPEC.md section 31 lists multiple compute hosts,
Incus clustering and workspace migration as future work; this does not change
the spec. An accepted design would need a decision record (ADR) and an epic plan.

Each important claim is marked by how far to trust it:

- **Tested:** seen in an experiment on throwaway virtual machines (VMs).
- **Read:** found in the code, the docs, or on the servers.
- **Inferred:** reasoned or from general knowledge. Check it before building on it.

## Summary

- Run **one front-end VM** and **one compute VM per physical host**.
- Keep each workspace on its compute server's **local disk**. A student normally
  returns to the same server, so an ordinary start copies nothing.
- Move a workspace only while it is stopped, to rebalance or to empty a server.
- Use **ZFS inside each compute VM** if a test shows it makes moves small and
  exact. Otherwise stay on LVM thin.
- Do **not** put live workspaces on NFS.
- **CPU, not memory, is the expected reason to add servers**, because students
  run end-to-end tests. Measured: VM 140 runs about 8 such test suites at once.
- First enlarge and measure the single VM. Build the split when measurements
  show one VM is too small.

## The problem

The owner's goals, as stated:

1. If one server is overloaded, spread students over more, behind one address.
2. Let long sessions reconnect to the right server.
3. Let students reach their files from whichever server runs their workspace.
4. Copy as little as possible.
5. Plan ahead: several other physical servers like pve1 are available.
6. The worry is compute when students run end-to-end tests, more than memory.

Almost all the load is in the workspaces, not in the web connections. A workspace
is an Incus container with its disks on one server, so the useful question is
"which server holds this workspace?", not "which server gets this connection?".

### What the hardware offers

Read from pve1, the Proxmox host, on 2026-12-26:

| Item | Value |
|---|---|
| CPU | 2 × Xeon E5-2670 v3: 24 cores, 48 threads, nearly idle (load about 0.7) |
| Memory | 251 GB, about 160 GB available |
| `rpool` | SSD mirror, 388 GB available; also runs Proxmox and other VMs' system disks |
| `tank` | 14 spinning disks in two raidz2 groups, no separate log device, 6.2 TB available |
| Network | one 10 Gb link |
| VM 140, the only install | 16 virtual CPUs, 32 GB; student and backup disks on `tank` |

VM 140's present size is deliberate. The other servers' processors, disks and
network links have not been checked.

## The proposed design

```
            students
                |
        front-end VM (one address)
   Caddy, API, worker, PostgreSQL, Dex
        |        private encrypted network       |
  compute VM 1                             compute VM 2 ...
  controller, Incus, egress proxy          controller, Incus, egress proxy
  workspaces on local disk                 workspaces on local disk
  (physical host A)                        (physical host B)
```

### Where the split goes

- **Front end:** Caddy, the API, the worker, PostgreSQL and Dex. There must be
  exactly one worker, because it tracks calls in progress in its own memory
  (`apps/worker/src/lifecycle.ts`).
- **Compute server:** its own workspace controller beside its own Incus, plus
  the workspace DNS, egress proxy, image, Docker seed and cache, workspace agent
  files and shared coding agents, at versions matching the front end.

The controller stays next to Incus because it uses more than the Incus API: it
reads the host's `/proc`, control groups, status files and egress files. Leaving
it there also means a compute server can reach only the workspaces it hosts.

One Debian package could serve both roles, because the API, worker and controller
units already start only when their own `.env` file exists (read).

### Network and routing

- The servers are joined by WireGuard. Mutual TLS on the controller alone is not
  enough, because the API also dials the workspace agents and preview ports.
  API-to-agent traffic is plaintext today (ADR 0009).
- **Each compute server gets its own bridge subnet.** The stored
  `agent_address` then identifies the server, so terminal and preview routing
  barely changes. Reusing `10.200.0.0/24` everywhere could send a preview to the
  wrong student.
- Browsers never reach a workspace directly. Terminals, events and previews
  already pass through Caddy and the API.

### Reconnecting

No sticky sessions are needed. The database says where the workspace is.

- **Still running:** the student reaches the same server and tmux reattaches.
- **Stopped, then moved:** the API reads the new address. Old terminals show as
  ended, as after any stop today.
- **Running workspaces never move.**

### Records and rules

Needed: a `nodes` table (address, subnet, state, versions, last seen), and on
`workspaces` a `node_id` and an assignment number that only rises.

1. **Placement:** use the last server if it has room. Otherwise choose an active
   server with the right image and storage below its limit, preferring the most
   spare **CPU**, then memory.
2. **Moving:** only the worker reassigns a workspace, and only after the old
   server confirms it is stopped. A timeout is not confirmation: a start already
   sent to Incus finishes even if the caller leaves.
3. **Stale calls:** servers refuse an assignment number older than the one they
   hold.
4. **Emptying a server:** stop new placements, let workspaces stop, then move them.
5. **Failed server:** show "server unavailable". No automatic start elsewhere. An
   administrator first confirms the old VM is powered off, because an assignment
   number cannot stop a paused VM that wakes up.
6. **After a database restore:** ask every server what it holds before starting
   anything.

Two existing behaviours must change. The worker marks a "stopped" workspace as
running when it finds it running (`apps/worker/src/reconcile-drift.ts`), which on
the wrong server would accept a double start. The volume-in-use check sees only
one Incus (`apps/workspace-controller/src/host.ts`).

### What must move with the student

| Disk | Contents | Must it move? |
|---|---|---|
| Home | projects, dotfiles, agent sign-ins | Yes |
| Recovery | recovery points | Yes |
| Docker | images, containers, volumes | Yes: SPEC.md section 6.6 |
| Root | `apt` packages, `/etc`, system data | Yes: SPEC.md sections 17.3 and 22.1 |

Two shortcuts were considered and dropped: rebuilding the root filesystem from
the image on a move, and treating Docker data as a disposable cache. Both break
what the spec promises students. The existing rebuild needs the instance to be on
that Incus already, so it could not do the job anyway. `create` can adopt existing
volumes with a fresh root, which suits disaster recovery only.

### How a move works

1. Copy the workspace to the target while it is still on the source.
2. Stop it, then send only what changed.
3. Correct the stored project identities if the copy changed them (below).
4. Raise the assignment number, change `node_id`, and start it on the target.
5. Keep the source copy until the target has started.

Servers need short-lived credentials for the copy, not standing trust.

**Project identities.** Portikus identifies a project folder by its inode number
and creation time (`apps/workspace-agent/src/project-dir.ts`). A file-by-file
copy changes both (inferred), so projects would read as missing.

### Local storage: ZFS or LVM thin

Today's storage is an LVM thin pool. With LVM on both sides Incus copies files:
5.3 GB took 66 seconds, and a later refresh 12 seconds (tested). Between two ZFS
pools Incus should send only changed blocks and keep inode numbers and creation
times (inferred), which fits "copy as little as possible" best.

Questions the test must answer:

- Do block-mode volumes (a real filesystem on a ZFS volume) keep per-workspace
  disk speed limits, which need a block device today?
- Do overlay2, the Docker seed's cheap copies, quotas and isolated ID maps work?
- What does ZFS inside a VM cost when the VM's disk is itself on Proxmox ZFS?
  Every write passes through two copy-on-write layers.
- How much memory must ZFS's cache be limited to?

The application would need small changes. The controller takes the pool name from
configuration, but the Ansible `lvm` role, the thin-pool status file, the
pool-full warnings, the setup questions and several tests are specific to LVM.

**Timing:** VM 140 becomes production in February 2027. Changing its storage
type is much harder once it holds real student work, so test before then.

## Options rejected

### Ways to spread the load

| Option | Why not |
|---|---|
| **Load balancer with sticky sessions over two full copies** | Disks and the database are per server. Stickiness breaks when a student changes network or a cookie expires. |
| **Separate full installs, split by course** | Needs no code and isolates well, so it remains the emergency fallback. Costs two sites, databases, LMS registrations, admin pages and upgrades. |
| **One controller driving remote Incus over HTTPS** | Each server still needs a helper for host files, and the controller's credential is in effect root on every server. |
| **Incus cluster** | Least code. But members trust each other, versions must match, three members are needed to survive losing one, and a cluster-wide bridge conflicts with one subnet per server. Per-server controllers are still needed. |
| **Several compute VMs on one physical host, in production** | Adds no CPU or memory, and spends some on each VM. Good for testing the design. |
| **Only moving the front end to its own VM** | Protects secrets from a container escape, but needs most of the network work and frees only about 1.4 GiB. It is a possible first stage, not a way to add capacity. |

### Shared storage

| Option | Why not |
|---|---|
| **NFS**, from a VM or from Proxmox | Breaks Docker, `sudo` and file ownership, and is slow. See below. |
| **One network disk per workspace** (NVMe over TCP) | The best "start anywhere" design, and fast. But moves rely on `incus admin recover`, a repair tool. It needs a new storage service, breaks the Docker seed's cheap copies, and a storage failure stops everyone. |
| **LINSTOR with an Incus cluster** | Moves took about 8 seconds, but two servers could mount one home at once, and any server could attach any volume through an API with no login. It also needs a kernel module from outside Debian. |
| **`truenas` Incus driver** | The only remote driver active on VM 140, but needs a TrueNAS server. Untested. |
| **`lvmcluster` Incus driver** | No thin provisioning (documented); every server sees the whole volume group (inferred). Untested. |
| **Ceph** | Too much to run for one school (inferred). Untested. |
| **virtiofs from Proxmox** | Works on one physical host only. Changes made by another VM probably go unnoticed (inferred). Untested. |
| **Proxmox reattaching disks between VMs** | One physical host only, about 30 disks per VM, and Portikus would need rights over Proxmox. |

Shared storage also makes a single point of failure for every student, and a
broad export lets one compromised server read every student's files. If "start on
any server" ever becomes a firm requirement, trial one network disk per workspace
first.

## Test results

Three Debian 13 VMs (6 virtual CPUs, 6 GB each) on one machine with a fast NVMe
disk, using the real 2026.12.1 workspace image. Incus was 7.8; VM 140 runs 7.7.
Network round trip was 0.27 ms, which understates a real network. The VMs have
been destroyed.

### NFS

- **Docker does not start:** `driver not supported: overlay2`. The slow `vfs`
  driver starts, but image pulls fail.
- **ID-mapped mounts are refused.** On a second server, files belong to `nobody`.
  Fixing the ID range is refused while `security.idmap.isolated` is on, and
  Portikus's isolation check requires it on.
- **Root in the container cannot write to the home folder,** so `sudo` and
  ordinary Docker bind mounts fail there.
- **File events from another client never arrive.** Events within one container,
  file locks, SQLite and git worked.

### Speed

| Seconds | Local | NVMe over TCP | LINSTOR | NFS |
|---|---|---|---|---|
| `npm ci`, 26,000 files | 5.2 | 5.9 | 8.5 | 22 |
| `pnpm install` | 4.9 | 5.9 | 10.8 | 53 |
| Clone, 42,000 files | 5.3 | 5.9 | 7.7 | 98 |
| `git status`, warm | 0.16 | 0.16 | 0.2 | 0.6 |
| 5,000 small files | 0.16 | 0.17 | 0.16 | 7.2 |
| 300 synced writes | 0.33 | 0.47 | 0.77 | 0.45 |

LINSTOR also read its package cache over the network; the others read it locally.

### Moving a workspace

| Method | Time |
|---|---|
| Copy between two Incus servers on LVM thin, 5.3 GB | 66 s, then 12 s to refresh |
| One network disk per workspace, with `incus admin recover` | about 10 s |
| LINSTOR with `incus move` | about 8 s |

### Traps for anyone who revisits network storage

- Removing a server from the NVMe allow list does **not** cut its live
  connection. Disabling the export does. The list checks only a name, which can
  be faked, so keys are needed.
- A failed mount is silent: the container started on the server's own disk.
- NVMe over TCP writes above about 4 MB failed until `max_sectors_kb` was 1024.
- `incus admin recover` loses volume settings, including size and
  `security.shifted`.
- LINSTOR's defaults turned the root filesystem read-only during an outage.
  `on-no-data-accessible=suspend-io` fixed that.
- Separate Incus servers hand out overlapping ID ranges.

Not tested: ZFS moves, anything on `tank` beyond one short benchmark, many
workspaces at once, whether Docker containers start after an LVM copy, and every
option marked untested above.

## Capacity

### CPU

Measured on VM 140 on 2026-12-26 and 27: about 8 end-to-end test suites at once is
the practical limit of 16 virtual CPUs, and the site stayed fast throughout. The
full results, the clock speed of the host and the class sizes each VM size
supports are in CAPACITY.md, "End-to-end test suites and CPU".

In short, one VM with 32 virtual CPUs and 64 GB should hold a class of 24 to 30
(estimated). One host stops gaining at about 40 virtual CPUs.

More servers let more students test at once. They do not make one run faster; that
takes faster cores. pve1's processors date from about 2014, so if another server
has newer ones, use it for compute first.

### Memory

Using CAPACITY.md's cautious doubled figure of 1,104 MiB per student, plus the
platform and a 2 GiB reserve: 32 GB holds 26 active students, 64 GB about 56 and
128 GB about 115. These are calculated, not measured.

### Disk

`tank` managed 111 synced writes a second in one short run with one writer. That
may limit a class installing packages at once. Leave the disks alone until a load
test shows a problem. Then:

- only synced writes slow: add a mirrored SSD log device with power-loss protection;
- reads slow too: buy a separate SSD mirror;
- do not move students onto `rpool`, which the other VMs share and a 500 GB student
  disk could fill.

## Backups

Today `infra/host/backup.sh` saves the database and an export of each workspace's
home and recovery volumes, expecting PostgreSQL and Incus on one machine (ADRs
0024, 0039 and 0044). With several servers it must back up the database once and
each server's volumes separately, and restore to a chosen server. This is one of
the larger pieces of work.

Backups must also be kept off the compute server, because they are the only way to
recover its students if it is lost for good.

## Security (SPEC.md section 24)

- **A compromised compute server** reaches the files, credentials and agent tokens
  of the workspaces it hosts, and no others. That is a main reason for local disks.
- **Compute servers never get** database, Dex or LMS secrets. The front end polls
  them and treats their answers as untrusted.
- **A compromised front end** still controls every workspace, as today.
- **Workspaces must not reach** the private network or the controllers.
- **A moved disk may be hostile** if its last server was compromised, because the
  next server reads it as root. Moving is a trust decision.

## Size of the work

| Area | Size |
|---|---|
| Worker and controller: many servers, addresses, tokens | medium |
| Network rules and per-server subnets | medium |
| Agent files and coding agents on every server | medium |
| Blocked-name and registry events, now on loopback | medium |
| Health, capacity and storage figures per server | medium |
| Admin logs, root shell and version checks | medium |
| Image and Docker cache jobs: build once, distribute | medium |
| Install and upgrade for two roles | medium |
| Move job, including project identities | medium |
| Backup and restore | large |
| Smoke, security, load and rehearsal tests | large |

Medium means one subsystem; large means several. In total this is more than one
ordinary epic.

## Order of work

1. **Measure CPU.** Done (CAPACITY.md). Installs, clones and Docker pulls are
   still unmeasured.
2. **Change the CPU limit** to 4 visible CPUs with 2 CPUs' worth of time (chosen
   2026-12-27; CAPACITY.md, "Why a workspace gets four visible CPUs"), **then
   enlarge VM 140** to 32 virtual CPUs and 64 GB. Measure again at 8, 16 and 24
   suites, with the host at full clock speed.
3. **Test ZFS against LVM thin** before February 2027 (test 1 below).
4. **Use a second host for availability.** Proxmox can replicate the whole VM with
   few changes. By default a crash loses up to 15 minutes of work. It adds no
   capacity and also copies deletions and corruption, so backups stay. VM 140's
   virtiofs backup share blocks live migration and would have to change, and
   automatic failover needs a third vote (all inferred).
5. **Build the split** when expected peak CPU or memory will not fit in the largest
   sensible VM on one host. With heavy testing that could be one or two classes.
   Decide at least a term ahead.

Nothing in today's code blocks a later split, so nothing should be built for it
early. The storage choice is the one decision worth settling now.

## Proof of concept on one machine

Several VMs on one host add no capacity, but they test the design well. Use one
front-end VM and two compute VMs beside the rehearsal VM, riskiest parts first.

| Test | Passes when |
|---|---|
| **1. Move a workspace between two ZFS servers.** Needs no Portikus changes. | Files, `apt` packages, Docker containers, inode numbers and creation times survive, and a second move sends only changes. |
| **2. Pause a server, reassign its student, resume it.** | The workspace never runs on two servers at once. |
| **3. One front end, two servers.** | Terminals, previews and reconnects work, and neither server can reach the other's workspaces. |

If test 1 fails, stay on LVM thin, accept file copies and correct project
identities on each move. If test 2 fails, stop and rethink.

This cannot prove real capacity, real network behaviour or surviving the loss of a
physical host. Those need two physical servers.

## A related bug on today's single server

Filed as issue #3212. Found during this study by reading the code; **not yet
reproduced or fixed**.

After Replace home from a backup, the student's projects should show as "missing".
The restore gives folders new identities. `finishReplaceHome`
(`apps/worker/src/backups.ts`) does not clear the stored ones, and the project
listing (`apps/api/src/routes/projects.ts`) fills in only empty or old-style
identities. A full restore probably does the same.

The files are intact, but a missing project's menu offers only Archive and Delete,
and Delete also removes its recovery points. Nobody should use Delete as a
workaround. The likely fix is to clear `directory_id` for those projects when the
restore finishes. The move job needs the same step if copies change identities.

## Open questions

1. How many students run end-to-end tests at the same moment, for example in a lab?
2. What processors, disks and network links do the other servers have?
3. When a server dies, is waiting for repair or last night's backup acceptable?
4. Which matters more for a second host first: availability or capacity?
