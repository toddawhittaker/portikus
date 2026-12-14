# Epic 101: network usage, network guard, split caps, site limits as settings, traffic shaping, backup retention

Branch `epic/101-network-usage`, cut from main 3a46a9a4b. Migration 0094, ADR 0089.
Closes #3066, #3067, #3068, #3069, #3070, #3071. Deleted by the fold task.

## Design in brief

- **Split caps (#3068).** `networkMbit` becomes `networkUpMbit` and `networkDownMbit`
  everywhere (contracts, `limits_config`, controller, Limits dialog, Monitor). Migration 0094
  turns an existing single override into the same value both ways. Site defaults are Settings
  values (Todd, 2026-12-13), 10 Mbit/s up and 200 Mbit/s down, edited on the Settings tab; the
  worker's limits sync writes the site value to every running workspace with no cap of its own,
  and the Ansible profile value is only the starting default.
- **Usage columns (#3066).** The guard's one-minute samples gain `rx_bytes` and `tx_bytes` from
  Incus. One pure function in `packages/contracts/src/usage-window.ts` gives CPU % and Mbit/s up
  and down over 1, 5 or 15 minutes, counting only the latest run and marking a window a restart
  cut short. Storage comes from the lvm role's root timer, which reads every thin volume's mapped
  bytes with `thin_ls` against a pool metadata snapshot into `/run/portikus-thin-volumes.json`;
  the controller maps volumes to workspaces and the figures ride in the newest health sample.
  The Users list sorts in the API, default window 5 minutes, Network by down plus up.
- **Network guard (#3067).** A new worker module judges each direction over the guard window
  (default 15 minutes; trip above 5 Mbit/s up or 100 Mbit/s down) and slows only the direction
  that tripped, to 2 Mbit/s up or 10 Mbit/s down. The throttle is its own column,
  `workspaces.network_throttle`; the worker's limits sync stays the only writer of a workspace's
  eth0 and applies the lower of the administrator's cap and the throttle per direction, so a lift
  restores the administrator's cap and an edit during a throttle is kept. Lifted by an
  administrator, after a quiet period, or at stop. Audited; the owner and every administrator are
  notified (no student name).
- **Traffic shaping (#3069).** Firewall role: nftables marks (forwarded workspace traffic and the
  workspace Squid's own traffic; the tunnel hop to the trusted proxy) and an HTB tree on the
  uplink: a workspace upload class with `cake nat srchost` (fair per workspace after NAT) and a
  tunnel class with `fq_codel`. Two `portikus setup` answers, both off by default. A root status
  file feeds the Health tab ("Workspace uploads: X of Y Mbit/s", "Tunnel: X of Y Mbit/s").
- **Backups (#3070, #3071).** A run short of space prunes this VM's oldest sets that retention
  could remove anyway (incomplete first; never below `MIN_AGE_DAYS` or `KEEP_COMPLETE`) and tries
  once more. The number of sets kept becomes a `portikus setup` answer, written to an environment
  file both backup services read, and shown read-only on the Backups tab.

- **Site limits as settings (Todd, 2026-12-13).** Seven site defaults move from Ansible to
  columns on the `settings` row, edited in a new "Workspace limits" section of the Settings tab:
  CPU (2), memory (4 GiB), processes (2000), upload (10 Mbit/s), download (200 Mbit/s), home
  volume size (25 GiB) and Docker volume size (20 GiB). The limits sync applies the effective
  value (the workspace's override, else the setting) for CPU, memory, processes and both network
  directions to every running workspace; the Ansible profile values remain only as the starting
  values an instance has before its first sync. Home and Docker sizes are read when a workspace is
  created; existing volumes keep their size. Root disk size and disk speed stay in Ansible.

## Tasks

"After" names the task PRs that must merge first. Machines: L = linux-dev (holds the rehearsal
VM), D = Todd-Desktop-2, P = pve1-dev.

| Task | Agent, model | Machine | Files it may touch | Closes | After |
|---|---|---|---|---|---|
| T1 Foundation, split caps, site limits | builder, Opus medium | L | contracts (with the site-limit settings fields) (admin, controller, workspace, guard, health, new usage-window); migration 0094, migrations index, db schema; controller instance-usage, host, fakes; worker limits (effective values from settings, split caps) and guard (rx/tx in samples); where home and Docker sizes are chosen at creation; api workspace-view, workspace-summary, admin-workspaces limits route; web LimitsDialog, ResourcesSection, MonitorPane, FilesPane, WorkspacePage, users AccountRow and test-rows, test-utils; e2e/bandwidth-limit.spec.ts; SPEC.md 18.3, 19.4, 20.1, 23.6, 26; ADR 0089 | #3068 (app) | none |
| T2 Storage figures | infra, Opus medium | L, VM | infra/ansible/roles/lvm/**; new controller volume-use.ts; worker health.ts (strip `volumes`) | | T1 |
| T3a Network guard back end | builder, Opus medium | D | new worker network-guard.ts; worker guard, limits, lifecycle; api admin-workspaces (lift), admin (guard and site-limit settings), workspace-view | #3067 | T1 |
| T3b Network guard and site-limits UI | ui-designer, Sonnet high | D | web admin settings (NumberSections, numberSettings, GuardPreview, new Workspace limits section), guardFields, markers, WorkspaceDetail, workspace-detail GuardSection and shared, WorkspacePage, test-utils; new e2e/network-guard.spec.ts | #3067 | T1 |
| T4a Users usage API | builder, Sonnet high | P | api admin users, users-query; new usage-columns.ts | #3066 | T1 |
| T4b Users usage UI | ui-designer, Sonnet high | P | apps/web/src/admin/users/**; new e2e/users-usage.spec.ts | #3066 | T1 |
| T5 Shaping and per-direction infra | infra, Opus medium | L, VM | infra/ansible/roles/firewall/**, site.yml, roles/portikus_workspace_profile/** (also drops the Ansible home and Docker size variables T1 stops reading), packaging/site/write-settings and its tests and templates, infra/tests/bandwidth.sh, new infra/tests/shaping.sh | #3068 (infra), #3069 | T1 |
| T6 Health tab wiring | builder, Sonnet high | P | new controller shaping-status.ts; controller host.ts (wire `volumes` and `shaping`); web admin health HostCharts, HealthTab | #3069 | T1, T2 |
| T8 Backup retention | infra, Opus medium | L | infra/host/backup.sh, backup-channel.sh, portikus-backup-lib.sh; packaging/systemd/portikus-backup*.service; packaging/site/write-settings and its tests; infra/tests/backup-*.sh; api admin-backups route; web admin/backups/**; SPEC.md backup section | #3070, #3071 | T1, T5 |
| T7 Guides and Help | builder, Sonnet high | L | docs ADMIN-GUIDE, STUDENT-GUIDE, INSTALL (with the backup share pattern: `RequiresMountsFor=`, immutable empty mount point), OPERATIONS, CAPACITY; apps/web/src/help/content/** | | all above |
| V1 Rehearsal VM | infra, Opus medium | L, VM | none (verification) | | T1 to T8 |
| T9 Fold | orchestrator | L | STATUS.md, SPEC.md section 29, deletes this plan | all six | all |

Waves (a reading aid only; each task starts when its "after" tasks merge): T1; then T2, T3a,
T3b, T4a, T4b, T5 together; then T6 and T8; then T7; V1 starts as soon as T2, T5 and T8 land.

## Rehearsal VM

T2 and T5 each verify on the rehearsal VM under `make rehearsal-hold` before their PR (thin_ls
figures with every workspace stopped and a forced thin_ls failure; separate caps in
`bandwidth.sh`; four workspaces sharing the upload budget fairly, Squid traffic counted, a terminal
echo through the edge staying fast under load, the qdisc surviving a reboot). V1 on the epic head:
the counter direction (a download raises `rxBytes`), the network guard end to end with a 5-minute
window, a backup run that prunes to make room, then the full smoke with the Dex sign-in file and
`make security-test` with `PORTIKUS_SECURITY_HEAVY=1` (firewall and infra changed).
`make install-test KEEP_VM=1` runs once, because packaging and setup answers change.

## Rulings

| Question | Ruling |
|---|---|
| Snapshot release when `thin_ls` fails (#3066) | Release a leftover before reserving, trap-release on exit, write a separate file so a failure never blanks the pool status. |
| Disk blocks or file sizes (#3066) | Pool blocks, which is what fills the disk; the column help says it can differ from Monitor. |
| Workspace panel meters (#3066) | Unchanged; the new figures go in the Storage cell and its hover. |
| Default window, network sort (#3066) | 5 minutes; Network sorts by down plus up. |
| Administrator cap and throttle (#3067) | Two database fields; the limits sync applies the lower per direction and is the only eth0 writer. |
| Which direction is slowed (#3067) | Only the one that tripped. |
| Docker pull cache (#3067) | Counts; Incus cannot tell destinations apart. A 15-minute window will not trip on normal pulls. Documented. |
| Throttled rates (#3067) | 2 Mbit/s up, 10 Mbit/s down. |
| Hold across restarts, per-workspace overrides (#3067) | Neither; the throttle drops at stop. |
| Who is told (#3067) | The owner, and every administrator once per throttle, without the student's name. |
| Site caps (#3068) | Settings values on the Settings tab, applied by the limits sync (Todd). |
| Other site limits | CPU, memory, processes, home and Docker sizes are Settings values too (Todd); root disk size and disk speed stay in Ansible. Migration defaults equal today's `site.yml` values. |
| Old single overrides (#3068) | Become the same value both ways in migration 0094. |
| Previews under the upload cap (#3068) | Accepted and documented. |
| Squid traffic (#3069) | Marked by its user `portikus-wsproxy`, so it counts against the budget. |
| Shaping defaults (#3069) | Off; Todd sets the values on VM 140 at deploy. |
| Space-driven pruning (#3070) | Incomplete sets first, then the oldest complete ones, never below `MIN_AGE_DAYS` or `KEEP_COMPLETE`; one retry; logged and reported in the run's result. |
| Where retention lives (#3071) | A `portikus setup` answer written to an environment file both backup units read (`EnvironmentFile=`), shown read-only on the Backups tab. Not an admin-page edit: the setting drives a root script, and a web-editable value would be a new path from the API into root. |

## Left out

A per-student cap on bulk API responses (#3069 follow-up if needed in class); a network hold
across restarts; per-workspace network guard overrides; per-destination accounting; a Health tab
chart of per-workspace network history. Test cleanups #3015 and #3046 are Epic 102, which starts
from main once this epic's task PRs have landed.
