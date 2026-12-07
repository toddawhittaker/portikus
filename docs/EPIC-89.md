# Epic 89: Security batch 7: data and operations

Epic branch `epic/89-data-operations`, cut from `main` at `2cba5ee6`.
GitHub milestone "Security batch 7: data and operations", 20 open issues (#2541 untouched).
This plan lives only on the epic branch; the fold task (F) moves its
lasting rules into SPEC.md and deletes it (WORKFLOW.md, "Epic plans"). Run
as an AFK epic through to a green epic pull request; the maintainer merges
main.

## Goal

- Issues with a "Decision (maintainer, 2026-12-03)" comment (#2422, #2424,
  #2471, #2472, #2473, #2474): the decision comment is the requirement,
  including its listed tests. Its SPEC.md wording is already in place
  ("Added by the 2026-12 security review (#N)", sections 24.9, 24.12,
  25.6, 25.10), so this batch is code, tests and docs.
- Review findings without a decision (#2452 to #2455, #2457, #2545 to
  #2547) and the requests #2540, #2404, #2405: the issue's "Done when",
  checked against the SPEC.md section it cites, with the smallest change.
- Not built: #2403 (proposal comment only, task P1) and #920 (inventory
  and proposal comment, plus a runbook for actions that exist today).
  #2541 is out of this epic and stays untouched.

## Findings from reading main (they shape the tasks)

- #2422, #2471: INSTALL.md already has "Encrypting the server's storage"
  (line 608) and the whole-server recovery paragraph (line 655); SPEC.md
  24.9 holds the decided wording (6271, 6273). Task D checks and fills gaps.
- #2473: `PUT /admin/notifications` already needs `adminStepUp`
  (`route-policy.ts:487`, Epic 83); `POST /admin/alerts/test*` change
  nothing. Missing: a Playwright test of the prompt there.
- #2545: `DELETE` and `PATCH /me/second-factor/:id` have no step-up
  (`route-policy.ts:161-162`).
- #2546: the LDAP switch path is `packaging/site/write-settings` (Python).
- #2474: the controller has no route that deletes an instance with its
  volumes (only kept homes and snapshots, `workspace-controller/src/server.ts:523,544`)
  and the API has no account delete. The worker notifies through
  `recordNotification`; email goes through `sendMail` and the notification
  settings (`apps/api/src/account-email/send.ts`). Voice fails open today
  (`apps/web/src/voice/useSpeechInput.ts:105`).
- #2424 "check while implementing": `packaging/backup/backup-key:133`
  keeps every replaced identity as `age-key.txt.replaced-<epoch>` and never
  deletes it, so old keys outlive their sets. K adds a test only.
- #2404: follow `portikus-certificate-check.{service,timer}`, which writes
  `/var/lib/portikus/certificate/status.json` for the app to read.
- #2540: host status reaches the database through `infra/host/backup-channel.sh`
  (`HostBackupStatus`, `packages/contracts/src/backups.ts`).
- #2472: `release.yml:35` gates on `refs/heads/main`;
  `scripts/release-workflow.test.ts` already asserts `if:` conditions.
- No workspace image rebuild: no task touches `infra/workspace-image/` or
  `packaging/image/`.

## Rulings on choices the issues leave open

Each is the conservative reading; all are listed under "Choices to
confirm" in the epic pull request.

1. **Guides and Help have one owner; SPEC.md is edited in the task.** No
   feature task edits docs/STATUS.md, INSTALL.md, OPERATIONS.md,
   ADMIN-GUIDE.md, STUDENT-GUIDE.md, SECURITY.md or
   `apps/web/src/help/content/*`; each puts the guide and Help wording it
   needs in its PR body, and task D writes them. Each feature task DOES
   update SPEC.md in the same PR where its fix changes stated behaviour or
   lands code the spec calls future (Todd's rule for this run), touching
   only the paragraphs of its own issue (the sections named in its row);
   separate hunks merge cleanly. Task F checks consistency and adds
   section 29.
2. **Restore notice state (#2424).** `restore.sh` cannot write new columns
   into a restored dump that predates them (migrations run when the API
   starts). So the shell step writes a small root-owned marker file inside
   the VM (`/var/lib/portikus/restore/notice.json`: a restore id, the
   backup's UTC date, the restore time; nothing else). On start, after
   migrations, the API copies a marker whose restore id differs from the
   stored one into the `settings` row (migration 0080: `restore_id`,
   `restore_backup_date`, `restored_at`, `restore_dismissed_at`,
   `restore_dismissed_by`) and never needs to delete the file. The staff
   and disabled account lists are computed live at read time, not stored.
3. **Restore revocation (#2424).** Before any service starts, one SQL
   step in the VM revokes every API key and cancels every pending
   invitation, password-reset link, account-link request and assistant
   approval, each guarded with `to_regclass(...)` so a dump from before
   migration 0058 (or before any of those tables) still restores.
   Revocation marks rows revoked or cancelled the way the app already
   does (no deletes), so the audit trail stays readable.
4. **Restore notice operation (#2424).** A read operation
   `restore.notice` in the operation catalog (admin only; keys follow the
   catalog's existing admin rule) and `GET /admin/restore-notice`;
   dismissal is `POST /admin/restore-notice/dismiss`, admin only, audited,
   no step-up (it hides a notice, grants nothing). Dismissal is not a
   catalog operation.
5. **Retention clock (#2474).** A student's clock starts at the latest of
   their courses' `closed_at` or their own `removed_at`; a student with any
   membership in a course with `closed_at` null is never selected. Students
   with no LMS course membership at all (local accounts) are never
   selected. Due date = clock start + setting months; deletion needs a
   recorded warning at least 30 days old **and** still past due on the
   current setting.
6. **Upgrade safety (#2474).** Migration 0081 adds
   `settings.student_retention_months` (default 24, 1 to 120),
   `users.retention_hold` (default false) and `users.retention_warned_at`
   (null). Every existing student starts unwarned, so nobody can be
   deleted until 30 days after the first warning, whatever their dates.
   A setting change clears no warning but a shorter setting never deletes
   anyone whose warning is younger than 30 days. A student who joins an
   open course has `retention_warned_at` cleared.
7. **The warning (#2474).** The worker records an in-app notification
   (the existing `recordNotification` path) and sends the email through
   `sendMail` with the notification settings, under the same site switch
   that governs account email (`account-email/send.ts`). The warning
   counts as given (warned_at set) ONLY when the email was accepted by the
   mail server. When email cannot be sent (switch off, no SMTP server, no
   address) or the send fails, warned_at stays null, so the student is
   never deleted; a failed send retries the next day. The admin retention
   setting shows how many due students could not be warned, so the
   administrator can fix email. The email holds the deletion date and the
   download-only view link, never anything else (STACK.md 15). This is
   stricter than the decision text, because deletion is irreversible.
8. **Deleting a workspace (#2474).** A new controller route
   `DELETE /instances/:name` removes the instance, its home and recovery
   volumes, their snapshots and any kept homes for that student, and is
   idempotent (gone answers 204). The worker calls it first, then deletes
   the database rows in one transaction and writes one audit row
   (`account.retention_delete`, with the user id only). A controller
   failure leaves the rows and retries the next day. This is the smallest
   addition: the issue's "existing delete path" does not exist for whole
   instances.
9. **Voice fail-safe (#2474).** The browser remembers the last site value
   it read (localStorage, wrapped in try/catch). When the settings request
   fails, a remembered "off" keeps voice off; with nothing remembered it
   stays on, the decided default.
10. **Step-up for removing a factor (#2545).** `DELETE` and `PATCH
    /me/second-factor/:id` get the same `selfStepUp` rule as adding one
    (#2428): a recent proof from an existing factor, 30-minute window.
    SPEC.md 5.3's list gains "removing or renaming your own second factor"
    (task S).
11. **LDAP switch in setup (#2546).** `write-settings` refuses a change of
    sign-in provider or LDAP host or user base DN while the database holds
    accounts bound to the old issuer, printing the admin page to use for
    carry-over (or removal) and exiting non-zero so debconf shows it. It
    does not carry accounts over itself. First install (no accounts) is
    not affected.
12. **Claim conflict (#2547).** The claim answers 409
    `ISSUER_CONFLICT` with a fixed message to the person ("an older account
    uses this sign-in; ask your administrator") and raises the existing
    `issuer_changed` admin notice naming carry-over or removal. Binding is
    unchanged.
13. **Off-site prune (#2453).** The target records each set's promotion
    time (UTC) in a state file beside `incoming/` on the target, and
    retention counts a set as "newer" only for one promotion per UTC day
    by promotion time; source dates still name the sets. On an existing
    target, the first run after upgrade writes promotion time = now for
    every set already present, which only slows deletion (the safe side).
    The upgrade path (copy the new prune script to the target) goes in the
    PR body for task D.
14. **Off-site status (#2540).** `backup-offsite.sh` writes a small result
    file (`result`, `finished_at`, `newest_set`, target host only) that
    `backup-channel.sh` adds to the report as an optional `offsite` field.
    Absent config means "not set up". No user, path, key or error text.
15. **Incus alert (#2404).** A root timer (`portikus-incus-check`) runs
    `apt-cache policy incus` daily after `apt-daily` and writes
    `/var/lib/portikus/incus/status.json` with `installed` and `candidate`.
    The worker reads it in `alert-sources.ts` with a new flag column
    `settings.alert_incus_raised` (migration 0082). One alert per raised
    period, naming both versions; reset when they match. A newer candidate
    while raised does not re-alert. Worker permissions do not widen.
16. **`portikus versions` (#2472).** A subcommand in
    `packaging/bin/portikus`; each source read with a fixed command; a
    component that cannot be read prints `unknown` and the command exits
    non-zero, so the smoke step fails. The SECURITY.md sentence on the
    72-hour target is written by task D.
17. **#2405 workflow.** `.github/workflows/pinned-versions.yml`,
    `schedule` monthly plus `workflow_dispatch`, with a shell script
    `scripts/pinned-versions.sh` doing the parsing; fixtures under
    `scripts/fixtures/pinned-versions/`. One issue titled "Hand-pinned
    components behind upstream", found by that title and a label.
18. **Migrations:** 0080 (N, restore notice), 0081 (R2, retention), 0082
    (I, Incus alert flag). Any other task that needs one stops and asks.
    Each registers in `packages/db/src/migrations/index.ts`; that file is
    edited by N, R2 and I, so they land in that order of readiness with a
    `--3way` apply (the entries are independent lines).

## Machines

linux-dev (ZFS, rehearsal VM; at most 4 agents, 2 Playwright runs): B1,
I, then K, then N, D, R, F (P1 and A1 ran on the desktop and are done).
pve1-dev (at most 4): O, S, R1, then R2, then E. Desktop WSL (at most 2): L, C, then V, W, then R3.

## 1. Tasks

| id | title | closes | owner | model | machine | files it may touch | starts after |
|---|---|---|---|---|---|---|---|
| B1 | Restore and backup scripts, one PR per issue in order: #2452 staged verified bytes; #2454 Git metadata round-trip; #2455 sealing key from stdin; #2424 shell cleanup and marker | #2452, #2454, #2455, #2424 (shell) | infra | Opus medium | linux-dev | `infra/host/{restore,backup,restore-copy}.sh`, `infra/host/portikus-backup-{mac,lib.sh,export}`, `infra/tests/backup-scope-test.sh`; `infra/tests/backup-local-test.sh` only in the #2452 PR | – |
| K | Backup key: lock first, derive recipient from the locked identity; old-key restore test | #2457 | infra | Sonnet high | linux-dev | `packaging/backup/backup-key`, `packaging/systemd/portikus-backup-key.socket`, `infra/tests/backup-local-test.sh` | B1's #2452 PR |
| O | Off-site prune: promotion time, one per UTC day | #2453 | infra | Opus medium | pve1-dev | `infra/host/offsite-prune.sh`, `infra/tests/backup-offsite-test.sh` | – |
| E | Off-site status: script result, report field, Backups tab | #2540 | builder | Opus medium | pve1-dev | `infra/host/{backup-offsite,backup-channel}.sh`, `infra/tests/{backup-offsite,backup-channel}-test.sh`, `packages/contracts/src/backups.ts`, `apps/worker/src/backups.ts`, `apps/api/src/routes/admin-backups.ts`, `apps/web/src/admin/backups/**`, `e2e/admin-backups*.spec.ts`, `e2e/backup-channel.ts` | O |
| S | Step-up: confirm alert destinations, add factor removal | #2473, #2545 | builder | Sonnet high | pve1-dev | `apps/api/src/route-policy.ts`, `apps/api/src/routes/{me-second-factor,admin-alerts}.ts` + tests, the second-factor settings UI, `e2e/step-up.spec.ts` | – |
| L | Setup refuses an LDAP or provider switch with accounts bound | #2546 | builder | Opus medium | desktop | `packaging/site/write-settings`, `packaging/site/tests/**`, `packaging/tests/debconf-{scenario,test}.sh`, `packaging/debian/templates` (message text only) | – |
| C | Invitation claim explains an issuer conflict | #2547 | builder | Sonnet high | desktop | `apps/api/src/sessions/invitations.ts`, the claim route + tests, the invitation page in `apps/web`, a new e2e spec | – |
| V | `portikus versions`; main-only signing assertion; smoke step | #2472 | builder | Sonnet high | desktop | `packaging/bin/portikus`, a new `packaging/tests/versions-test.sh`, `scripts/release-workflow.test.ts`, `infra/tests/smoke/host.sh` | L, C (machine slot) |
| W | Monthly pinned-versions report | #2405 | builder | Sonnet high | desktop | new `.github/workflows/pinned-versions.yml`, new `scripts/pinned-versions.sh` + test + fixtures | L, C (machine slot) |
| I | Incus release alert | #2404 | builder | Sonnet high | linux-dev | new `packaging/systemd/portikus-incus-check.{service,timer}` and its script, the package install and unit-enable lists, `packaging/tests/{enable-units,systemd-hardening}-test.sh`, `apps/worker/src/alert-sources.ts` + test, migration 0082, `packages/db/src/{schema.ts,migrations/index.ts}` | – |
| R1 | Controller: delete an instance with its volumes | #2474 (part) | builder | Opus medium | pve1-dev | `apps/workspace-controller/src/{server,provider,incus}.ts` + tests, fake provider, `packages/contracts` controller types, `apps/worker/src/{controller-client,fake-controller}.ts` | – |
| R2 | Retention: migration, daily worker job, admin API | #2474 (part) | builder | Opus medium | pve1-dev | migration 0081, `packages/db/src/{schema*.ts,migrations/index.ts}`, new `apps/worker/src/student-retention.ts` + test, `apps/worker/src/index.ts` (start the loop), admin settings and hold routes in `apps/api/src/routes/admin*.ts`, `apps/api/src/route-policy.ts`, contracts for both | R1, S |
| R3 | Retention web: setting, hold toggle, voice fail-safe | #2474 (part) | ui-designer | Opus medium | desktop | `apps/web/src/admin/SettingsTab.tsx`, `apps/web/src/admin/users/**`, `apps/web/src/voice/useSpeechInput.ts` + tests, new e2e specs (not `AdminPage.tsx`) | R2 |
| N | Restore notice: startup copy, read op, banner, dismissal | #2424 (API, web) | builder | Opus medium | linux-dev | migration 0080, `packages/db/src/{schema.ts,migrations/index.ts}`, new `apps/api/src/restore-notice.ts` + routes + test, `apps/api/src/route-policy.ts`, a catalog family file, new `apps/web/src/admin/RestoreNotice.tsx`, one line in `AdminPage.tsx`, new e2e spec | B1, R2 |
| P1 | #2403 reboot-window proposal (comment on #2403) — DONE, issuecomment-7485524637 | – | architect, with infra facts | Opus medium | desktop | read only | – |
| A1 | #920 inventory of existing incident actions, proposal comment on #920, runbook draft for D — DONE, issuecomment-7485577563 | – | architect | Opus medium | desktop | read only | – |
| D | Guides and Help for the whole batch | #2422, #2471 (docs), docs parts of all | builder | Sonnet high | linux-dev | `docs/{INSTALL,OPERATIONS,ADMIN-GUIDE,STUDENT-GUIDE}.md`, `SECURITY.md`, `apps/web/src/help/content/*` + help tests | A1, E, N, R3, I, V |
| R | Rehearsal VM verification | – | infra | Opus medium | linux-dev | `infra/tests/**` fixes only, with the owner task's agreement | B1, K, O, E, I, L, V, N, R2 |
| F | Fold: SPEC.md consistency, STATUS, section 29, delete this plan, Fixes lines | – | builder | Sonnet high | linux-dev | `docs/SPEC.md`, `docs/STATUS.md`, this plan | all |

**Waves.** Wave 1: B1, O, S, L, C, I, R1, P1, A1. Wave 2: K (after B1's
first PR), E (after O), V and W (desktop slots), R2 (after R1, S). Wave
3: R3, then N (after B1's last PR and R2). Wave 4: D and R in parallel,
then F. Critical path: B1 (four PRs) → N → D → F, and R alongside D.

## 2. Behaviour and tests for each task

Each task starts with its failing test, designed from the issue's "Done
when" or the decision's test list, and named as the issue names it.

**B1** (SPEC.md 24.8, 24.9; `make backup-scope-test`, linux-dev only).
#2452: copy manifest, MAC, identity and payloads into a private
`mktemp -d` (0700) with size bounds, refusing links and special files;
verify and decrypt only from there (`restore_uses_only_verified_bytes`;
the manifest case for `restore-copy.sh` in `backup-local-test.sh`).
#2454: the writer keeps a HEAD only if it is a 40- or 64-hex object id;
restore skips an uncheckable Git entry in an existing set but still checks
paths and checksums (`backup_round_trips_git_metadata`). #2455: a fixed
helper reads the key on stdin and replaces `api.env` by temp file and
`mv` in the same directory, same owner and mode, before the API starts
(`restore_key_stays_out_of_child_arguments`). #2424 shell: rulings 2 and
3; restored staff key, invitation link and reset link fail; a pre-0058
fixture restores; the marker holds the backup's date.

**K** (#2457): lock before any decision, read the identity under it,
derive the recipient from it, publish by rename, re-derive on start if
they disagree. Tests: `concurrent_same_key_upload_and_replacement`,
`interrupted_key_replacement_keeps_a_usable_pair`, backup starts after
each, and a pre-replacement set restores through `restore-copy.sh`.

**O** (#2453): ruling 13; `backfilled_sets_cannot_advance_retention_in_one_run`
plus the first-run upgrade case. **E** (#2540): ruling 14; unit tests of
the result file and report parsing; Playwright per state, light and dark;
a11y-reviewer pass. **S**: ruling 10; unit 403 `STEP_UP_REQUIRED` without
a proof and success with one, for factor removal, rename and
`PUT /admin/notifications`; Playwright of both prompts. **L**: ruling 11;
Python tests and a debconf scenario (bound accounts refused; first
install and unchanged provider pass). **C**: ruling 12; unit and
Playwright; a11y pass. **V**: ruling 16; `versions-test.sh` with faked
`dpkg-query`, `uname`, `incus`, `docker`, `psql`, `node`, image manifest
and agent directory; smoke step; `release-workflow.test.ts` case for
`refs/heads/main` plus `push`. **W**: ruling 17; parsing tested on
fixtures. **I**: ruling 15; one alert naming both versions, no repeat,
reset on match, nothing on a missing or malformed file; hardening test.

**R1** (#2474): ruling 8; fake-provider tests (all volumes gone, second
call 204, bad names refused); security-reviewer pass (SPEC.md 24.4).
**R2**: rulings 5 to 8 and every test in the decision comment, plus the
upgrade case. **R3**: Playwright for the setting and hold toggle, the
warning email's link opening the download-only view, and the voice
switch hidden when off and the settings request fails; a11y pass.
**N**: rulings 2 and 4; the read operation returns date and lists and is
refused to non-administrators; Playwright banner and audited dismissal;
a11y pass.

**D**: the restore guide in INSTALL.md and OPERATIONS.md (audit log of
the old server, by hand or with an MCP client; a fresh MCP key with
step-up; after a hypervisor rollback review API keys, invitations and
staff roles), removing "Planned changes (#2424)" (INSTALL.md 863) and
"Planned (#2424)" (OPERATIONS.md 1695); #2422 and #2471 checked; the
Incus in-place upgrade step (rehearsal VM first, Proxmox snapshot of VM
140, `apt-get install --only-upgrade incus`); the off-site prune upgrade
note; the #920 runbook for existing actions (from A1); ADMIN-GUIDE.md and
admin Help (off-site status, retention and holds, restore notice, factor
removal step-up); student Help states the retention schedule; SECURITY.md
gets the 72-hour target.

## 3. Verification

`make check`, `make infra-check` and `make backup-scope-test` on
linux-dev, `pnpm test:e2e` with a fresh database.

**R** (linux-dev, infra agent): `make rehearsal-hold`, destroy the VM,
one `make install-test KEEP_VM=1` (migrations 0080 to 0082), then
`make rehearsal-snapshot`. Proofs:
1. A backup taken on main restores on the epic build with workspaces,
   Git history and settings intact.
2. After a whole-server restore every API key is revoked and pending
   invitations, reset links, account-link requests and assistant
   approvals are cancelled; the notice shows the backup's date.
3. The 2FA sealing key never shows in process arguments during the
   restore (argument capture on the VM).
4. An off-site push to a real target shows each of the three states on
   the Backups tab.
5. Upgrade from main leaves every student account in place (retention
   deletes nothing on upgrade; at most warnings go out).
6. `sudo portikus versions` prints a version on every line.
7. The full smoke with the Dex sign-in file and `make security-test`
   pass.
`make rehearsal-release` at the end.

## 4. Shared rules for task agents


- In your worktree: `git fetch origin && git reset --hard <base from your
  prompt>`, then `git switch -c task/89-<short-name>`.
- Node: the .nvmrc version must be first on PATH (the SessionStart hook
  does this; otherwise use its full path). Run `corepack pnpm install
  --frozen-lockfile`, and use `corepack pnpm` for every pnpm command. A
  fresh worktree needs `corepack pnpm build` before e2e.
- Database tests: a private, fresh test database named after your task
  (docs/WORKFLOW.md, "Local PostgreSQL for database tests").
- Scratchpad: use your own folder (on linux-dev:
  /tmp/claude-1000/-home-todd-projects-portikus/729f3048-066a-47b6-82dd-86ce6fad9e23/scratchpad/<task-id>/;
  on another machine, a folder outside the repo named after your task).
- Read your issue(s) with `gh issue view N --comments`. A "Decision
  (maintainer, 2026-12-03)" comment replaces the original "Done when". The
  "Suggested fix" is a suggestion; prefer the smallest change that meets
  "Done when". Fix the defect named, nothing wider. Build nothing the issue
  body and decision comment do not ask for.
- Tests first: a bug fix starts with a failing test. Design tests from the
  SPEC.md invariant. Anything a user can see ships with thorough
  Playwright tests (check dark theme where the plan says so).
- Where your code lands and SPEC.md still describes it as future, rewrite
  that sentence in the present tense. Where your fix changes behaviour the
  spec states, update the spec in the same task (only the sections your
  row names).
- Verify the way CI does, so the PR goes green on its first run (each
  extra CI round costs about 20 minutes). Before opening the PR, merge the
  current epic head into your branch. Then run the unit suite as CI shards
  it (both shards, with `TEST_DATABASE_URL` set), not just the changed
  files, and `node scripts/check-changed-coverage.mjs` against the epic
  branch (CI's bar is 80% of changed lines). Run every Playwright spec for
  each page your change touches, including help pages and text-only edits,
  and including specs other tasks wrote for that page. At most two
  Playwright runs on one machine at once.
- A failure near your code is yours until it is shown to fail the same way
  on the base without your change. "Passes when run alone" does not prove
  a flake.
- Before the PR: `corepack pnpm typecheck`, the full `corepack pnpm lint`
  (not biome alone), `node scripts/check-comment-history.mjs`, and affected
  tests green (`make infra-check` for infra or packaging). Report commands
  and counts.
- CI scans every commit for secrets: build synthetic keys and secrets for
  tests at run time, or allowlist the commit in .gitleaks.toml.
- Do not edit docs/STATUS.md, the plan, or SPEC.md section 29. Put a
  proposed STATUS line (one sentence delivered, any new open items) in
  the PR body.
- Never `git add -A`; stage paths explicitly. No attribution lines. Never
  force-push; merge the epic branch in to catch up.
- PR into `epic/89-data-operations`, not main. Body: `Refs #N`, the
  SPEC.md section served, how it was verified, the STATUS line. Do not
  merge, and do not wait for the PR to land; report as soon as it is open.
- Stay inside your listed files; name any exception in the report.
- Never touch the lab VM (VM 140, portikus.kitestringlabs.org) or the
  retired pilot VM. Only the agent whose prompt says so may use the
  rehearsal VM.
- If a choice is left open, take the conservative reading, name it in the
  PR body under "Choices to confirm" and in your report, and keep going.
  Stop only for something unsafe or irreversible.
- Run long suites in the foreground or with one wait loop. Never end your
  turn while something runs in the background; stop your monitors before
  reporting.
- Report (under 25 lines): PR number, head commit, what was built and left
  out, test commands with pass/fail counts, choices made.
