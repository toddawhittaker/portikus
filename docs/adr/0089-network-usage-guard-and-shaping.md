# 0089. Network usage, the network guard, split caps, site limits as settings, and traffic shaping

- **Status**: Accepted (Epic 101).
- **Date**: 2026-12-13
- **References**: SPEC.md sections 18.3, 19.4, 20.1, 23.6, 24.2 and 26; ADR 0032 (the CPU guard); issues #3066, #3067, #3068 and #3069

## Context

A workspace had one network cap for both directions, 200 Mbit/s, set in the
Incus profile by Ansible, with an optional per-workspace override. Nothing
measured how much a workspace actually sent or received, so an administrator
could not see who was using the network, and nothing stopped a workspace that
kept the uplink busy for hours, such as a seeding torrent. Upload is the
scarce direction on the school's line: a few workspaces uploading at full
speed can starve every student's terminal, which reaches them through the
same uplink by the edge tunnel. The site's other workspace limits (CPU,
memory, processes, volume sizes) were Ansible variables, so changing one
meant a redeploy.

## Decision

1. **Split caps.** Each workspace has an upload cap (`networkUpMbit`, Incus
   `limits.egress` on its `eth0`) and a download cap (`networkDownMbit`,
   `limits.ingress`). An existing single override becomes the same value both
   ways. The site defaults are 10 Mbit/s up and 200 Mbit/s down. A preview
   the student shares counts against the upload cap; that is accepted, since
   10 Mbit/s serves one viewer well.
2. **Site limits are settings.** CPU (2), memory (4 GiB), processes (2,000),
   upload (10), download (200), home size (25 GiB) and Docker size (20 GiB)
   are columns on the `settings` row, edited on the Settings tab (Todd,
   2026-12-13). The worker's limits sync is the only writer of an instance's
   CPU, memory, process and network limits: every tick it applies each
   override, else the site value, to every workspace with an instance, so a
   changed setting reaches running workspaces without a restart. The Ansible
   profile values are only what an instance has before its first sync. Home
   and Docker sizes apply at creation; existing volumes keep theirs. Root disk
   size and disk speed stay in Ansible, because changing them needs the host.
3. **Measuring.** The guard's one-minute samples also store `eth0`'s byte
   counters since boot. One pure function, `usageOverWindow`, turns samples
   into CPU percent and Mbit/s each way over 1, 5 or 15 minutes, counting only
   the latest run and marking a window a restart cut short. Storage is the thin
   pool's own block count per volume (`thin_ls` against a metadata snapshot),
   because that is what fills the disk, even though it can differ from file
   sizes.
4. **The network guard** judges each direction over a window (default 15
   minutes) and slows only the direction that went over its threshold
   (default 5 Mbit/s up or 100 Mbit/s down), to its throttle rate (2 up or 10
   down), so a heavy download does not slow `git push`. The throttle is its
   own column, `workspaces.network_throttle`, separate from the
   administrator's override in `limits_config`; the limits sync applies the
   lower of the two per direction. So an administrator's edit during a
   throttle is kept, and a lift restores it. A throttle lifts after a quiet
   period, at the next stop, or by an administrator. There is no hold across
   restarts and no per-workspace guard override. The owner is told, and every
   administrator gets one notification per throttle without the student's
   name.
5. **Traffic shaping** on the VM's uplink is off by default and set by two
   `portikus setup` answers: a budget all workspaces' uploads share, fairly
   per workspace through `cake` with `nat srchost`, and a rate reserved for
   the edge tunnel. The workspace Squid's own traffic is marked by its user so
   it counts against the budget.

## Consequences

- Incus limits a NIC, not a destination, so traffic to the Docker pull cache,
  Squid and dnsmasq on the VM counts against the caps and the guard. A
  15-minute window at 100 Mbit/s does not trip on normal pulls.
- After the upgrade every instance gets one limits write at the first sync,
  because its stored applied limits lack the new keys.
- The site memory setting is 4,096 MiB where the profile said "4GB" (10^9
  bytes), a small increase.
- Only administrators see usage figures; a student sees only their own
  throttle.
- A missing byte counter reads as zero in every sum (`bytesBetween` in
  `usage-sum.ts`), so if a workspace's samples stop carrying counters the
  guard reads no traffic in that direction. It cannot trip a new throttle, and
  the lift check sees a quiet window, so an existing throttle on that
  direction lifts at the end of its quiet period whatever the workspace is
  doing. The code does not hold a throttle when the counter is missing; if
  that matters, it needs a separate check in `judgeNetworkLift`.

## Alternatives rejected

- **One cap for both directions.** Upload is the scarce direction; one value
  either starved downloads or left uploads too loose.
- **The guard writing `limits_config` itself.** A lift could not tell the
  administrator's value from the guard's, and two writers of `eth0` would race.
- **Keeping the site limits in Ansible.** A change needed a redeploy, and the
  per-workspace override had no visible site value to fall back to.
- **Per-destination accounting.** Incus cannot tell destinations apart without
  a packet filter per workspace; not needed to find a seeding workspace.
