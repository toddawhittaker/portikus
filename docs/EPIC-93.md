# Epic 93 plan: Security batch 9, infrastructure

Branch `epic/93-security-batch-9`, cut from main 41e0c6da. Milestone
"Security batch 9: infrastructure" (24 issues): #2755, #2756, #2758,
#2767, #2773, #2774, #2775, #2776, #2777, #2778, #2785, #2786, #2787,
#2788, #2790, #2791, #2793, #2794, #2796, #2797, #2798, #2799, #2800,
#2802. A fix batch, so no architect step. Each audit issue's
"Verification" section (the second reviewer) overrides the first
reviewer's rating and suggested fix. Todd's brief of 2026-12-09 fixes
the task boundaries below; the rulings record the readings made where it
left a choice. This plan is deleted by the fold task.

Epic 92 ("Security batch 8: app code", 27 issues) runs in parallel from
the same main. Epic 93 never edits `package.json` files,
`pnpm-lock.yaml` or `scripts/pinned-versions.sh`; the overlaps that
remain are listed under "Overlap with Epic 92".

## Orchestrator changes to this plan (2026-12-09)

- #2786's app part (clearing the listener list in
  `apps/api/src/preview/registry.ts`) moves to Epic 92, as a task after
  Epic 92's #2753 lands, because #2753 edits the same file and Todd's rule
  is that no two agents edit the same file across the epics. T5 here does
  #2785 only. #2786 closes when both parts are on main.
- Machines rebalanced: pve1-dev already runs three Epic 92 tasks, so only
  T1 goes there; T2, T4 and T8 run on linux-dev.
- Cross-epic append-only conflicts (the migration list, `schema.ts`,
  `db.test.ts`, `worker-grants.sql`, `grants.test.ts`, SPEC.md section
  24 sentences) are accepted: whichever epic merges into main second
  merges main in and resolves them. Parallel SPEC.md edits in distinct
  sections follow Todd's rule that each fix updates the spec in its own
  task.

## Not independently verified: confirm first

These issues carry "Not independently verified". Their task first shows
the problem is real (a failing test, a reading of the exact config, or a
measurement), and closes the issue as not real, with the evidence in a
comment, if it does not hold up: #2777, #2778, #2787, #2788, #2790,
#2791, #2793, #2796, #2797, #2798. The others were confirmed by the
second reviewer or come from the dependency and external scans.

## Rulings

Conservative readings made at plan time. Each is listed for Todd under
"Choices to confirm" in the epic PR.

1. **#2755 Go toolchain for Dex only.** `go_build` sets `GOTOOLCHAIN:
   auto` in its compile task's own `environment`, and a task's own
   environment beats anything a caller sets, so the Dex role cannot
   override it from outside. T1 changes that one line to
   `GOTOOLCHAIN: "{{ go_build_toolchain | default('auto') }}"`; no
   other caller passes the variable, so Caddy and distrobuilder still
   build with `auto`. The Dex role sets `go_build_toolchain:
   "{{ dex_go_toolchain }}"`, and `dex_go_toolchain` lives in
   `infra/ansible/roles/dex/defaults/main.yml` (the newest stable Go,
   go1.26.9 or later; T1 checks go.dev and that Dex v2.46.1's `go.mod`
   does not ask for more). Epic 92's #2803 should read the pin from
   there.
2. **#2756 Caddy's toolchain.** T2 re-runs Trivy on the v2.11.9 build.
   If the Go standard library is still flagged high, T2 sets
   `go_build_toolchain` for the Caddy build the same way (a
   `caddy_go_toolchain` default in the Caddy role); otherwise it leaves
   `auto`. Counts before and after go in the PR either way.
3. **#2758 log filters.** One global `log default` filter strips the
   query from `request>uri` and deletes `request>headers`, which covers
   the HTTP error loggers of every site. Both preview access-log blocks
   delete `request>headers` and `resp_headers` entirely. No path
   normalisation (the verifier's reading); BROWSER-HANDLING.md 16.5 is
   reworded to match what is logged.
4. **#2802 headers.** The main site gets `Permissions-Policy:
   camera=(), microphone=(self), geolocation=()` and
   `Cross-Origin-Opener-Policy: same-origin-allow-popups`. The issue
   asks for `microphone=()` and `same-origin`, but chat voice input
   (`apps/web/src/voice/useSpeechInput.ts`) needs the microphone on the
   main origin, and `same-origin` severs the window handle the page
   keeps for preview, live-help and linked-account popups, which #2785's
   fix needs. `same-origin-allow-popups` still isolates Portikus from a
   cross-origin page that opened it. Preview frames keep their own
   `camera 'none'; microphone 'none'` allow list. The optional full CSP
   header is not added (not asked).
5. **#2785** has no Caddy part. The fix is the verifier's: keep the
   window reference `openLivePreview` already holds and close the
   previous student's preview window before opening a different
   student's, plus one line of helper guidance. No cross-tab
   serialisation.
6. **#2786.** App part: clear the registry entry's listener list when
   the agent socket closes, so a preview waits for the reconnecting
   agent's first list. No lease-generation binding. Profile part: R
   confirms on the rehearsal VM that while an instance exists its IPv4
   address cannot be leased to another (the `security.ipv4_filtering`
   reservation); no profile change unless it can.
7. **#2787** is fixed only in Caddy, if it is real. The API's
   authorizer sees request starts, never stream ends, so an app-level
   stream counter is out. If no Caddy-level bound (for example the
   preview transport's per-upstream connection limit) refuses rather
   than queues, and keeps dev-server live reload working, T2 stops and
   reports, and the issue goes to Todd.
8. **#2773.** Set `net.bridge.bridge-nf-call-ip6tables=1` explicitly
   beside the IPv4 switch. Add `security.ipv6_filtering: "true"` to the
   profile NIC, to `NIC_KEYS` and `nicProblem` in the isolation check,
   and to the per-instance eth0 the bandwidth override writes, in its
   own commit; R proves workspace networking still works, and if it does
   not, that commit is reverted. No `security.port_isolation` (a second
   mechanism for the same job).
9. **#2774.** `fib daddr type local return` ahead of the 80 and 443
   redirects in both egress modes. No Squid output-chain deny (the
   verifier: more moving parts, no scenario).
10. **#2775.** The existing scope check re-runs on a stored credential
    once a day, driven by the existing one-minute status timer and a
    stored last-checked time. On refusal, the existing remove-and-clear
    path. The collaborator case stays the documented accepted limit
    (SPEC.md 24.5).
11. **#2776.** `boot.autostart: "false"` in the profile, and the
    isolation check requires the effective value to be `false`. No
    worker auto-restart after a reboot: workspaces stay stopped until a
    student or administrator starts them through the API, which runs the
    check. The reboot test in `infra/tests/security/workspace-egress.sh`
    starts them through the API.
12. **#2777, #2778**, if real. #2777: a per-source DNS rate meter and a
    per-source cap on concurrent TCP 53 connections at the gateway, in
    every egress mode. #2778: Incus disk limits on the workspace devices
    in the profile, if they reach the LVM thin backing device; if only
    raw cgroup `io.max` would work, stop and report.
13. **#2767.** Setup writes a second file,
    `/etc/portikus/notify-operator.json`, root-owned and readable by the
    worker's group, from the install-time values only (`secrets.yaml` or
    the old `alerts.env`), never from the admin-edited `notify.json`;
    the alerts job never rewrites it. Kept staff-change alerts go to the
    union of both files; the alerts job keeps the egress entries for the
    operator file's hosts. The worker remembers the last kept alert it
    forwarded (migration 0090) and moves that mark only after a send
    succeeds, so a restart or a failed send retries it. No delivery
    queue. Alerts that are not kept are unchanged.
14. **#2790.** A set earns retention credit only if its signed manifest
    verifies (with the current key or a kept replaced key) and every
    payload it lists is present. The `FAILED` and `REQUESTED` markers can
    withhold credit but never grant it. No host ledger.
15. **#2791** is fixed in the helper alone: export reads the key file
    once and derives the recipient from those same bytes (age-keygen
    -y on the snapshot), under the backup lock. The API route and its
    output format stay as they are, which keeps Epic 93 out of
    `apps/api/src/routes/admin-backup-key.ts` (Epic 92's #2757 edits it).
    If the fix needs a route change, T7 stops and reports.
16. **#2793.** The definer function takes `FOR SHARE` on the settings row
    before it reads the hold and keeps it through its one batch delete;
    one batch per transaction, so the administrator's hold lands between
    batches.
17. **#2794.** A `fresh_repository` boolean input on the release
    workflow's `workflow_dispatch`, refused unless the ref is `main`. It
    skips the download step and publishes a repository holding only the
    new release. Normal releases keep every check. Never check the old
    index with the old key. Rehearsed once, locally, with a throwaway key
    and a throwaway repository directory (`scripts/publish-apt-repo.sh`),
    and an apt client that trusts only the throwaway key; never the real
    key, the real Pages site or a real workflow run.
18. **#2796.** The guides' update command becomes `sudo apt update &&
    sudo apt install --only-upgrade portikus`. Setup puts a dpkg hold on
    `incus`; the "Upgrading Incus" runbook lifts it for a rehearsed
    upgrade and sets it again.
19. **#2797.** `portikus versions` reads Caddy, Dex and Node from the
    executable of the service's systemd MainPID (`/proc/<pid>/exe`,
    which still runs the old binary after a replacement) and Incus from
    its daemon. When the installed file differs it prints both, marks
    the line, and exits 1. A version it cannot establish stays `unknown`
    and exits 1 (SPEC.md 24.12).
20. **#2798.** Purge removes `/etc/portikus-dex` with everything in it,
    the Google service-account key included; plain removal keeps it.
21. **#2800.** The newest Node 24 release. The package leaves out
    `lib/node_modules/npm`, `bin/npm` and `bin/npx`; corepack stays (not
    asked). A packaging check fails if npm comes back. The full smoke on
    the rehearsal VM proves nothing at runtime needs npm.
22. **#2799** is docs only. Changing the Cloudflare zones
    (`kitestringlabs.dev`, `kitestringlabs.org`) is Todd's.
23. **SPEC.md** is edited by several tasks, each only in the sections its
    row names, as in Epic 91. Holding every SPEC.md edit to one task
    would serialise the whole epic on one file.
24. **File-level "starts after".** Where a row says "X: after T*n*", the
    task may begin its other files at once, but merges the epic head in
    after T*n* merges and before its first edit to file X. Every other
    "starts after" holds back the whole task.
25. **No separate VM-only PR into main.** The epic-run skill suggests
    offering one for a fix batch; it is not offered here because the
    brief puts R inside the epic and the #2773, #2776 and #2758 fixes
    depend on its proofs.

## Migrations

| Number | Name | Task | Content |
|---|---|---|---|
| 0090 | `0090_alert_kept_forwarded` | T6 | `settings` column holding the last forwarded kept alert's notification id |

0091 and 0092 are held by the orchestrator for a task that turns out to
need one; no task takes a number not assigned here. Epic 92 is expected
to use 0086 to 0089.

## Machines

linux-dev hosts the rehearsal VM and ZFS: R, T7 (`make
backup-scope-test`), T3 and T6. pve1-dev (at most 4 at once): T1, T2,
T4, T8. Desktop (no tofu or Ansible, so no `make infra-check`): T5, T9,
T10, T11.

## Task agent rules (every task)

- Make your own git worktree: `git fetch origin && git worktree add
  ../portikus-93-<task> origin/epic/93-security-batch-9 -b
  task/93-<short-name>` (or `git reset --hard <base from your prompt>` in
  a worktree you were given). Remove it only after your PR merges.
- Node: the .nvmrc version first on PATH. `corepack pnpm install
  --frozen-lockfile`; `corepack pnpm` for every pnpm command. A fresh
  worktree needs `corepack pnpm build` before e2e.
- Database tests: a private, fresh test database named after your task
  (docs/WORKFLOW.md, "Local PostgreSQL for database tests").
- Tests first: a bug fix starts with a failing test that reproduces it.
  Design tests from the SPEC.md invariant. A "confirm first" issue that
  does not reproduce gets a comment with the evidence and is closed by
  the orchestrator, not fixed.
- Verify the way CI does, so the PR goes green on its first run. Merge
  the current epic head in before opening the PR. Unit suite as CI
  shards it (both shards, `TEST_DATABASE_URL` set), `node
  scripts/check-changed-coverage.mjs` against the epic branch, full
  `corepack pnpm lint`, `corepack pnpm typecheck`, `node
  scripts/check-comment-history.mjs`, every Playwright spec of a page
  you touch, and `make infra-check` for anything under `infra/`,
  `packaging/`, `scripts/` or `.github/`. On linux-dev run e2e with 4
  workers only when the load average is under 4.
- A failure near your code is yours until it fails the same way on the
  base without your change.
- Build synthetic secrets and tickets in tests at run time, never as
  literals.
- Never edit `package.json`, `pnpm-lock.yaml`,
  `scripts/pinned-versions.sh`, docs/STATUS.md, this plan or SPEC.md
  section 29. Edit only the SPEC.md sections your row names. Put a
  proposed STATUS line in the PR body.
- Never `git add -A`; stage paths explicitly. No attribution lines.
  Never force-push.
- PR into `epic/93-security-batch-9`, not main. Body: `Refs #N`, the
  SPEC.md and STACK.md sections served, how it was verified, the STATUS
  line, and "Choices to confirm". Report as soon as it is open.
- Stay inside your listed files; name any exception in the report.
- Never touch the lab VM (VM 140, portikus.kitestringlabs.org). Only R
  uses the rehearsal VM.
- Report: PR number, head commit, what was built and left out, test
  commands with results.

## Task table

| Id | Issues (in order) | Agent, model | Machine | Files | Migration | Starts after |
|---|---|---|---|---|---|---|
| T1 | #2755 | infra, Opus medium | pve1-dev | `infra/ansible/site.yml` (`dex_version`, `dex_commit` only); `infra/ansible/roles/dex/**`; `infra/ansible/roles/go_build/tasks/main.yml` (the `GOTOOLCHAIN` line only); `packaging/tests/versions-test.sh` (Dex fixture only if needed) | none | none |
| T2 | #2756, #2758, #2802, #2785 (Caddy: none), #2787, #2788 | infra, Opus medium | linux-dev | `infra/ansible/roles/caddy/**` (Caddyfile.j2 included); `infra/ansible/site.yml` (the `caddy_*` version and checksum lines only); `infra/tests/caddy-*.sh`; `packaging/tests/versions-test.sh` (Caddy fixture); `docs/BROWSER-HANDLING.md` 12.1, 16.5; SPEC.md 24.3, 24.7, 24.10 | none | `site.yml`, `versions-test.sh`: after T1 |
| T3 | #2773, #2774, #2776, #2777, #2778, #2786 (profile part) | infra, Opus medium | linux-dev | `infra/ansible/roles/incus_network/**`; `infra/ansible/roles/portikus_workspace_profile/**`; `infra/ansible/roles/firewall/templates/nftables.conf.j2`; `infra/ansible/roles/workspace_egress/**` (squid.conf.j2, workspace-limits.nft.j2); `apps/workspace-controller/src/isolation-check.ts`, `egress/render.ts`, `provider-host.ts`, the per-instance eth0 writer, and their tests; `infra/tests/security/network.sh`, `workspace-egress.sh`, and new security tests; `docs/CAPACITY.md`; SPEC.md 24.2, 24.4 | none | none |
| T4 | #2775 | infra, Sonnet high | linux-dev | `packaging/registry/registry-job`, `packaging/registry/portikus_hubcheck.py` (only if needed), `packaging/registry/tests/**`; SPEC.md 24.5 (S5, S6 paragraph) | none | none |
| T5 | #2785 (app) | builder, Sonnet high | desktop | `apps/web/src/course/live/previews.ts` + test; `e2e/live-help-preview-switch.spec.ts`; `docs/INSTRUCTOR-GUIDE.md` and `apps/web/src/help/content/instructor.tsx` (one line each) | none | none |
| T6 | #2767 | builder, Opus medium | linux-dev | `apps/worker/src/alerts.ts`, `apps/worker/src/index.ts` (channel loading only) + tests; `packages/db/src/migrations/0090_alert_kept_forwarded.ts` + test, `migrations/index.ts`, `packages/db/src/schema.ts`, `packages/db/src/db.test.ts` (name list); `infra/ansible/roles/portikus/tasks/alerts.yml`; `packaging/alerts/alerts-job` + `packaging/alerts/tests/**`; `infra/ansible/roles/portikus/files/worker-grants.sql` (one grant), `apps/worker/src/grants.test.ts`; SPEC.md 20.3, 26 (migration list) | 0090 | none |
| T7 | #2790, #2791, #2793 | infra, Opus medium | linux-dev | `infra/host/backup.sh`, `backup-channel.sh`, `portikus-backup-lib.sh`, `offsite-prune.sh` (only if it counts sets) and their tests; the backup-scope-test fixtures; `packaging/backup/backup-key` + its tests; `infra/ansible/roles/portikus/files/worker-grants.sql` (`prune_audit_events` only), `apps/worker/src/grants.test.ts`; SPEC.md 24.9 | none | `worker-grants.sql`, `grants.test.ts`: after T6 |
| T8 | #2796 (code), #2797, #2798, #2800 | infra, Sonnet high | linux-dev | `infra/ansible/roles/incus/tasks/main.yml` (the hold); `packaging/bin/portikus` (`versions` only); `packaging/tests/versions-test.sh`; `packaging/scripts/postrm` + its test; `scripts/build-deb.sh` (`NODE_VERSION`, `NODE_SHA256`, leaving npm out); a packaging check that npm is absent; SPEC.md 24.12 (versions sentence) | none | `versions-test.sh`: after T2 |
| T9 | #2794 (workflow) | infra, Sonnet high | desktop | `.github/workflows/release.yml`; `scripts/publish-apt-repo.sh` only if the fresh path needs it; a rehearsal record in the PR body, not in the repo | none | none |
| T10 | #2796, #2797, #2798, #2799, #2794 (runbook), #2767, #2776, #2755 (docs) | builder, Sonnet high | desktop | `docs/INSTALL.md`, `docs/OPERATIONS.md`, `SECURITY.md`; SPEC.md 21.13 (key rotation sentence) | none | T1, T3, T6, T8, T9 |
| R | rehearsal proofs for all | infra, Opus medium | linux-dev | none in the repo; fixes found go back to the owning task's agent as a new PR | none | T1 to T9 merged |
| T11 | fold | builder, Sonnet high | desktop | `docs/STATUS.md`, SPEC.md 29, delete `docs/EPIC-93.md` | none | all, R green |

Ordering summary: start T1 to T9 at once (pve1-dev then runs four: T1,
T2, T4, T8). T2's `site.yml` and `versions-test.sh` edits wait for T1; T8's
`versions-test.sh` edit waits for T2. T7 starts at once with #2790 and #2791;
its #2793 edit waits for T6. T10 after T1, T3, T6, T8, T9. R after T1 to
T9. T11 last.

Reviews (orchestrator-run, not tasks): security-reviewer on T2, T3, T6,
T7, T9; code-reviewer on every PR; a11y-reviewer is not needed (no UI
beyond T5's window close).

## What done means, per task

Each paragraph can be quoted in a task prompt.

**T1 (#2755, Dex).** Dex is pinned to v2.46.1 (`dex_version` and the
matching `dex_commit` from the upstream tag) in `infra/ansible/site.yml`,
after you read every release note from v2.45.1 to v2.46.1 and carry any
config or template change into `infra/ansible/roles/dex` (say in the PR
which notes mattered, and whether the AD subject behaviour described in
`roles/dex/defaults/main.yml` and OPERATIONS.md "LDAP and Active
Directory" changed; put any doc text for T10 in the PR body, do not edit docs). The
Dex build alone uses a fixed toolchain per ruling 1: `dex_go_toolchain`
(newest stable Go, go1.26.9 or later) in the Dex role's defaults, passed
as `go_build_toolchain`; `go_build` changes only its `GOTOOLCHAIN` line,
with `auto` as the default, and no other caller changes. Build the binary
on pve1-dev, run `trivy rootfs` (or `trivy fs`) on it, and put the
critical and high counts before (v2.45.1, Go 1.25.0) and after in the PR,
with `dex version` output showing the Go version. `make infra-check`
green. The VM proof (Dex sign-in with and without a second factor) is
R's.

**T2 (Caddy).** In this order, one commit or more per issue. #2756:
`caddy_version` v2.11.9 with its tarball and deb checksums from the
release's checksums file, `caddy_xcaddy_version` checked against the
newest xcaddy and bumped if behind; build with xcaddy on pve1-dev, run
Trivy on the binary, and record counts before and after in the PR (apply
ruling 2 if the Go standard library is still flagged). #2758: ruling 3,
with the Caddy test extended to stop the upstream and check that neither
ticket endpoint writes the synthetic ticket anywhere in Caddy's output,
and to send a synthetic credential in an application header and in a
redirect `Location` and check neither is logged. #2802: ruling 4, with a
test that reads both headers on the main site. #2785: no Caddy change
(ruling 5); say so in the PR. #2787 (confirm first): show whether a
signed-in student can hold preview streams past every existing bound; if
real, apply ruling 7 with a test that live reload still works, else
leave the issue for the orchestrator to close with your evidence. #2788
(confirm first): if real, wrapper page and `config.json` `private,
no-cache`, fingerprinted assets `private, max-age=31536000, immutable`,
with the Caddy test updated to check the final headers. BROWSER-HANDLING
12.1 and 16.5 and SPEC.md 24.3, 24.7, 24.10 match what Caddy now does.
`make infra-check` green.

**T3 (isolation).** In order. #2773: ruling 8; the security suite's
link-local peer test enables guest IPv6 itself instead of skipping when a
guest has no link-local address. #2774: ruling 9 in `egress/render.ts`
(and the static nftables template if it holds the same redirects), with a
render test for both modes. #2776: ruling 11, with the isolation-check
test refusing an instance whose effective `boot.autostart` is not
`false`, and the reboot test starting workspaces through the API. #2777
and #2778 (confirm first): show from the config whether a workspace's DNS
traffic and disk I/O escape every per-workspace limit; if real, ruling
12, with a render or template test; if not, leave the issue with your
evidence. #2786 profile part: nothing to change unless you find the
profile lets an existing instance's address be leased elsewhere; R
confirms on the VM. SPEC.md 24.4 lists the new expected keys
(`boot.autostart`, IPv6 filtering) in the start check's sentence, and
24.2 says what DNS and disk limits exist. Put the
`security.ipv6_filtering` change in its own commit (ruling 8). `make
infra-check` and the controller unit tests green; the VM proofs are R's.

**T4 (#2775, registry).** A stored Docker Hub credential already marked
`checked` is checked again by the existing scope check at most once a
day, from the existing status run, with the last-checked time stored
beside it; a refusal goes through the existing remove-and-clear path.
Tests cover a credential that passes, one that becomes refused on the
next daily check (the cache is cleared and the refusal noted), and that
a check is not repeated within the day. SPEC.md 24.5 says the check
repeats daily and keeps the collaborator limit as accepted. `make
infra-check` green.

**T5 (preview app fixes).** #2785: before opening a different student's
preview, `openLivePreview` closes the preview window it opened for the
previous student, using the reference it already holds; the e2e spec
proves the earlier window is closed after a switch. One line of helper
guidance in INSTRUCTOR-GUIDE.md and the matching in-app help: close a
student's preview tabs before helping the next. #2786: when a
workspace's agent socket closes, its registry entry's listener list is
cleared, so the gateway refuses a previously listed port until the
reconnected agent sends its first list; a registry unit test proves the
refusal and the recovery. Keep the registry change to the socket-close
handler; Epic 92 edits the same file (see Overlap).

**T6 (#2767, alerts).** Ruling 13. A kept staff-change alert reaches the
install-time channels even after an administrator turns every channel
off or retargets them on the Notifications page; an alert raised while
the worker is down, or whose send fails, goes out on a later tick; a
kept alert is never sent twice for one notification. Tests: the worker
sends a kept alert to the union of both files; an empty live file still
sends to the operator file; a worker restart sends a kept alert raised
while it was down; a failed send is retried; the alerts job never
rewrites the operator file and keeps its hosts in the egress entries.
Migration 0090 with its test, the worker grant with `grants.test.ts`,
SPEC.md 20.3 states where the alert goes and that it is retried. Doc
text for INSTALL.md (where the install-time channels come from) goes in
the PR body for T10. `make infra-check` and the DB tests green.

**T7 (backups).** In order, each confirm first. #2790: ruling 14, with
backup-scope or script tests showing that a set with a missing or
tampered manifest, or a missing payload, earns no credit, and that an
older verified set is kept when newer ones are unverified, including a
set signed by a kept replaced key. #2791: ruling 15, with a test that
runs an export concurrently with a replacement and checks that the key
handed out and the recipient reported match. #2793: ruling 16, with a
two-connection test in `grants.test.ts`: a hold committed while a batch
waits on the settings row stops that batch. `make backup-scope-test` on
linux-dev (ZFS) and `make infra-check` green. SPEC.md 24.9 states the
retention-credit rule. The VM round trip is R's.

**T8 (packaging).** #2796 code: setup holds the `incus` package (dpkg
selection `hold`), confirmed first by showing a plain `apt upgrade`
would move Incus today. #2797 (confirm first): ruling 19, with
`versions-test.sh` cases for a service whose running binary differs from
the installed one and one whose MainPID is missing. #2798 (confirm
first): ruling 20, with a postrm test for purge and for remove. #2800:
ruling 21; newest Node 24 release with its SHA-256 from nodejs.org's
SHASUMS256.txt, npm left out, and a packaging check that fails if
`lib/node_modules/npm`, `bin/npm` or `bin/npx` is in the package; grep
the packaged units, scripts and apps for any npm or npx call and list the
result in the PR. Doc text for T10 in the PR body. `make infra-check`
and `make build-deb` green.

**T9 (#2794, release workflow).** Ruling 17. `workflow_dispatch` gains a
`fresh_repository` boolean; with it set, the job refuses any ref but
`main`, skips "Download the published packages", and publishes a
repository holding only the new release; without it, nothing changes.
Rehearse the fresh path once locally: a throwaway GPG key generated in
your scratchpad, `scripts/publish-apt-repo.sh` into a throwaway
directory, served locally, and a Debian container whose apt trusts only
the throwaway key installs the package from it. Never use the real
signing key, the Pages site or a real workflow run. `actionlint` and
`make infra-check` green. Put the tested rotation steps, written for the
runbook, in the PR body for T10.

**T10 (docs).** INSTALL.md: "Behind a Cloudflare Tunnel" says to turn
off Web Analytics automatic setup (RUM) and set the minimum TLS version
to 1.2 on every zone the site uses (#2799); "Upgrades" uses ruling 18's
command and links "Upgrading Incus" (#2796); "Removing Portikus" says
purge removes the Dex directory and that institution credentials must be
revoked when a server is retired or transferred (#2798); the alerts
section says where kept alerts go, from T6's PR (#2767). OPERATIONS.md:
"Upgrading Incus" lifts and resets the hold (#2796); "Component
versions" describes running and installed versions (#2797); "The package
signing key" is rewritten from T9's tested steps (#2794); a host reboot
leaves workspaces stopped until started through Portikus (#2776); any
Dex change T1 reported. SECURITY.md uses the same update command. SPEC.md
21.13 names the fresh-repository path. `python3 scripts/check-docs-links.py`
green.

**R (rehearsal).** See the next section. Done means every step passed on
one epic head, with the outputs (smoke and security counts, each proof's
command and result) in a comment on the epic PR, and the VM released.

**T11 (fold).** Edits docs/STATUS.md once, from the task PR bodies: one
sentence for Epic 93, new open items at one line each, fixed items
removed. Adds the Epic 93 entry to SPEC.md section 29. Deletes this plan.
Prepares the epic PR body with one `Fixes #N` line per issue fixed and a
list of issues closed as not real with a link to each evidence comment.

## R: rehearsal VM sequence

One infra agent on linux-dev owns the VM for the whole sequence, given up
front. The Dex sign-in file is `~/.config/portikus/rehearsal-signin`
(email, password, second-factor secret; mode 0600).

1. `make rehearsal-hold WHY="epic 93 security batch 9"` before any VM
   command.
2. `make rehearsal-rollback` to the "ready" snapshot (main 41e0c6da).
3. `make deploy-app` of the epic head; `make rehearsal-lti` so the mock
   LMS is registered and the LTI smoke checks run; `make
   rehearsal-oidc-mock`.
4. Full smoke with `PORTIKUS_SMOKE_SIGNIN_FILE` set to the sign-in file
   (no avoidable skips), then `make security-test`.
5. Proofs, each with its command and output in the report:
   - **#2776**: with two workspaces running, reboot the VM; both are
     stopped after boot; start them through the API; the controller's
     journal shows the isolation check for each; the updated reboot
     test in the security suite passes.
   - **#2773**: enable guest IPv6 in two workspaces; neither reaches the
     other over IPv6 link-local. With `security.ipv6_filtering` in
     place, repeat with `net.bridge.bridge-nf-call-ip6tables=0` set by
     hand for the test and restored after: still refused. Repeat once
     on a workspace with a bandwidth override. Ordinary networking (DNS,
     package install, preview) works; if it does not, report so the
     ipv6_filtering commit is reverted.
   - **#2774**: add a secondary public-looking address to the VM for the
     test; a workspace connecting to it on 80 and 443 gets no answer
     from the host's listener in each egress mode the site allows;
     remove the address.
   - **#2786** (profile part): with a workspace stopped from inside but
     its instance present, another workspace started cannot get its
     IPv4 address; record the finding.
   - **#2758**: stop `portikus-api`, request both ticket routes with a
     synthetic ticket, start the API; `journalctl -u caddy` holds no
     part of the ticket. Then a redirect from a test app with a
     synthetic secret in `Location`: not in the journal.
   - **#2790, #2791, #2793**: make a backup on the server, verify it,
     and restore it the way OPERATIONS.md describes for an apt-installed
     server; workspaces and settings match. Download the backup key on
     the Backups page; the audit row's recipient matches the key. Hold
     audit retention, run the prune job by hand, no rows go.
   - **#2755**: a Dex sign-in with a second factor (the smoke's) and one
     of a local account with no second factor.
   - **#2800**: `/usr/lib/portikus/node` has no npm, and the smoke
     passed (step 4).
   - **#2797**: `sudo portikus versions` shows Dex v2.46.1, Caddy
     v2.11.9 and the new Node, exit 0; replace the Caddy binary without a
     restart and see the mismatch line and exit 1; restart Caddy.
6. Epic 93 adds migration 0090 and changes setup, so: `make
   rehearsal-destroy`, then `make install-test KEEP_VM=1` (full smoke
   with the Dex sign-in file, no skips), `make rehearsal-oidc-mock`,
   `make rehearsal-lti`, `make build-workspace-image`, full smoke and
   `make security-test`, then `make rehearsal-snapshot`. Save the new
   sign-in file as the kept one (mode 0600).
7. After any fix PR: `make rehearsal-rollback`, `make deploy-app`, full
   smoke, `make security-test`, and the proofs the fix touches.
8. `make rehearsal-release` at the end, and after any failure.

The snapshot from step 6 holds the epic head, not main. After Todd
merges, refresh "ready" to main (standing rule: keep the VM and snapshot
between epics, refreshed to main after a merge).

## What VM 140's next deploy needs

- **Migration 0090** runs when the API starts.
- **`sudo portikus setup` must run** after the package upgrade: new
  worker grant and `prune_audit_events` body (`worker-grants.sql`); the
  install-time alerts file; the sysctl, nftables, Squid and profile
  changes; the Incus hold; the Caddy and Dex rebuilds.
- **Alerts.** Before setup, Todd confirms that `secrets.yaml` (or
  `alerts.env`) holds the channels kept staff-change alerts must reach.
  Setup copies only those into the operator file; if they are empty,
  kept alerts reach only the admin page's channels, as today.
- **Dex v2.46.1 and Caddy v2.11.9** are built from source during setup
  (several minutes each); the Dex build downloads its pinned Go
  toolchain, so outbound HTTPS to the Go proxy must work. A Dex sign-in
  and a second-factor sign-in after setup.
- **Reboot behaviour changes.** After a host reboot, workspaces stay
  stopped until a student or administrator starts them. Tell
  instructors before the first reboot.
- **Incus is held.** `apt upgrade` no longer moves Incus; the runbook's
  rehearsed upgrade lifts the hold.
- **Workspace profile** gains `boot.autostart: false` and, if R keeps
  it, `security.ipv6_filtering`; running workspaces pick the NIC change
  up at their next start. No workspace image rebuild is needed.
- **Node** in the package moves to the newest Node 24, without npm.
- **Docker Hub credential**, if one is stored, is re-checked daily and
  removed if the account now reads a private repository.
- **Backups**: after the upgrade, check that existing sets still earn
  retention credit (sets made under a replaced key included) before the
  next prune.
- **Cloudflare (Todd, by hand)**: turn off Web Analytics automatic setup
  on `kitestringlabs.dev` and `kitestringlabs.org`, and set minimum TLS
  1.2 on both.

## Overlap with Epic 92

Epic 92 does not touch anything in `apps/api/src/sessions`,
`packages/auth`, the chat-image route, the status push sites or the
terminal routes from Epic 93. What does overlap, from Epic 92's issue
bodies:

1. **`apps/api/src/preview/registry.ts`**: T5 (#2786) and Epic 92's
   #2753 (status updates flooding sockets). Real conflict. T5 keeps its
   change to the socket-close handler so the second epic to merge
   resolves it by hand in minutes. Alternative: move the #2786 app part
   into Epic 92's #2753 task. Recommend keeping it here, small.
2. **`infra/ansible/roles/portikus/files/worker-grants.sql` and
   `apps/worker/src/grants.test.ts`**: T6 and T7 here; Epic 92's worker
   issues (#2789 retention, #2792 lifecycle audit) may add grants. Line
   conflicts only; the merger resolves them.
3. **`packages/db/src/migrations/index.ts`, `schema.ts`, `db.test.ts`**:
   T6's 0090 and Epic 92's migrations append to the same lists.
   Append-only conflict.
4. **`docs/INSTALL.md`**: T10 here and Epic 92's #2795 (external port
   check). Different sections.
5. **Pinned versions (#2803)**: Epic 92 teaches
   `scripts/pinned-versions.sh` about Dex, the Go toolchain and Node, and
   its issue lists `infra/ansible/site.yml`. Epic 93 changes those values
   (T1, T8) and adds `dex_go_toolchain` in the Dex role's defaults
   (ruling 1). Whichever epic merges second must make the check read the
   new location and values; if #2803 edits `site.yml`, that is a line
   conflict with T1 and T2.
6. **SPEC.md section 24** and **docs/STATUS.md**: both epics edit them;
   each fold edits STATUS.md once.
7. **`apps/worker/src/index.ts`** (T6): low risk; Epic 92's worker
   issues name other files.
