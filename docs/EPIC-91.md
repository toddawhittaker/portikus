# Epic 91 plan: Batch 91, operations and hardening

Branch `epic/91-operations-hardening`, cut from main 424d47e9. Milestone
"Batch 91: operations and hardening". Issues: #2716, #2707, #2690, #2646,
#2624, #2539, #2510 (roll-up), #2444, #920, #915, #767. Todd's rulings of
2026-12-08 are the latest comments on #2624, #2690, #2646, #920 and #915;
a ruling wins over a proposal. This plan is deleted by the fold task.

AFK run: Todd approved the run in advance; task PRs into the epic branch
auto-merge without review; the epic PR into main is Todd's to merge.

## Orchestrator rulings on the architect's open choices

Each is the conservative reading; all are listed for Todd under "Choices
to confirm" in the epic PR.

1. #2646: the admin process **list** keeps reading the host's `/proc`
   (ADR 0037). The ruling says "list through `incus exec`"; an exec-read
   list would come from inside the student's container and be forgeable,
   which is the threat the ruling closes. Only stop and kill go through
   `incus exec`, and the agent's protected set is dropped.
2. #2646: the SPEC.md 6.3 start-time health check is **not** moved (A.1).
3. #2646: new ADR 0087, with "Amended by 0087" lines in ADRs 0009 and 0037.
4. #2646: the stop goes API → request row (migration 0085) → worker →
   controller; the API never holds the controller token; the API waits up
   to 15 s.
5. #2707: the link drops the course account's membership in a course the
   other account was removed from, keeps the link, and names those courses
   in the link's existing audit row. It does not refuse the whole link.
6. #2690: LDAP carry-over happens before setup; LDAP sign-in is refused
   until `sudo portikus setup` applies the new directory, and the form says so.
7. #2690: a removed single sign-on or LDAP account keeps its row with
   `upstream_issuer = 'removed'`; it can never be enabled again; its
   workspace stays, as for local removal.
8. #2624: **no `revoked_at` column.** Revoke deletes the row (the ruling),
   so the column would always be empty; the audit row records revocation.
9. #2624: keys only for student accounts; upload and revoke need the
   step-up window; the CSV login column is the identifier account import
   uses. Provider caps (checked 2026-12-08 from official docs; the task
   re-checks): Anthropic's workspace monthly spend limit refuses requests
   (no per-key limit, so one Console workspace per student, never the
   default workspace); OpenAI's key or project spend limit refuses requests
   when its hard limit is on, with a small overshoot. Both are hard stops.
10. #920: audit export is a POST that streams JSON Lines; the browser saves
    the response as a file.
11. #920: `rotate-secrets` with no names prints the list and rotates nothing.
12. #915: the Workspaces table gets a new "Network" column (it has no CPU
    or memory column today).
13. #2716: Run now has the browser type the checked line into a new
    terminal; the API never takes a command.
14. #2539: the shortcut is `/` outside editable fields.
15. #920: the STAFF_ONLY gate comes first; running workspaces keep running.
16. #920: End every session leaves API keys alone; the runbook pairs it with
    staff only or account disables, since a single sign-on provider may
    sign people straight back in.
17. #767: dev-libvirt's pin is upgraded and validated, never applied.

## Machines

linux-dev hosts the rehearsal VM: T12, T9, T3 and every VM round run
here. pve1-dev (at most 4 tasks at once) and the desktop take the rest.

## Task agent rules (every task)

- Make your own git worktree: `git fetch origin && git worktree add
  ../portikus-91-<task> origin/epic/91-operations-hardening -b
  task/91-<short-name>` (or `git reset --hard <base from your prompt>` in
  a worktree you were given). Remove it only after your PR merges.
- Node: the .nvmrc version first on PATH. `corepack pnpm install
  --frozen-lockfile`; `corepack pnpm` for every pnpm command. A fresh
  worktree needs `corepack pnpm build` before e2e.
- Database tests: a private, fresh test database named after your task
  (docs/WORKFLOW.md, "Local PostgreSQL for database tests").
- Scratchpad: a subfolder named after your task.
- Tests first: a bug fix starts with a failing test. Design tests from the
  SPEC.md invariant. Anything a person can see ships with thorough
  Playwright tests, captured and checked in dark mode first.
- Verify the way CI does, so the PR goes green on its first run. Before
  opening the PR, merge the current epic head into your branch. Run the
  unit suite as CI shards it (both shards, with `TEST_DATABASE_URL` set),
  `node scripts/check-changed-coverage.mjs` against the epic branch (80% of
  changed lines), the full `corepack pnpm lint` (not biome alone),
  `corepack pnpm typecheck`, `node scripts/check-comment-history.mjs`, and
  every Playwright spec for each page your change touches. On linux-dev run
  e2e with 4 workers and only when the load average is under 4. `make
  infra-check` for infra or packaging changes.
- A failure near your code is yours until it is shown to fail the same way
  on the base without your change.
- CI scans every commit for secrets: build synthetic keys and secrets in
  tests at run time (`"sk-ant-test-" + randomBytes(...)`), never as
  literals, or allowlist the commit in `.gitleaks.toml`.
- Do not edit docs/STATUS.md, this plan, or SPEC.md section 29. Edit only
  the SPEC.md sections your task row names. Put a proposed STATUS line (one
  sentence delivered, any new open items) in the PR body.
- Never `git add -A`; stage paths explicitly. No attribution lines. Never
  force-push; merge the epic branch in to catch up.
- PR into `epic/91-operations-hardening`, not main. Body: `Refs #N`, the
  SPEC.md section served, how it was verified, the STATUS line. Do not
  merge, and do not wait for the PR to land; report as soon as it is open.
- Stay inside your listed files; name any exception in the report.
- Never touch the lab VM (VM 140, portikus.kitestringlabs.org) or the
  retired pilot VM. Only an agent whose prompt says so may use the
  rehearsal VM.
- Build only what your task row and the rulings ask for. If a choice is
  left open, take the conservative reading, say so in the PR body under
  "Choices to confirm", and keep going; stop only for something unsafe.
- Report: PR number, head commit, what was built and left out, test
  commands with results.

---

The architect's design follows. Section B is the task table; where it
and the rulings above differ, the rulings win.

Base: `epic/91-operations-hardening` at 424d47e9 (= main). Read-only design.
Sources: the brief, all 11 issues with comments, SPEC.md sections named in the
prompt, ADRs 0009, 0037, 0050, and the code (paths below verified).

Migrations: three, preassigned. No other task adds one.

| Number | Name | Serves | Content |
|---|---|---|---|
| 0083 | `0083_agent_provider_keys` | #2624 | table `agent_provider_keys` |
| 0084 | `0084_incident_settings` | #920 | `settings.audit_retention_hold`, `settings.staff_only` |
| 0085 | `0085_workspace_process_stops` | #2646 | table `workspace_process_stops` |

No migration: #915 (jsonb key), #2690 (namespace tombstone, see A.5), #2707,
#2716, #2539, #767.

---

## A. Design per issue

### A.1 #2646 and #2444: admin process stop and kill from the host

**What is true today.** The admin list already comes from the host, not the
agent (ADR 0037): Refresh writes `workspace_process_snapshots.requested_at`
(`apps/api/src/routes/admin-processes.ts:38-80`); the worker loop
(`apps/worker/src/process-snapshots.ts`) calls the controller's
`GET /instances/:name/processes` (`apps/workspace-controller/src/server.ts:459`,
`provider.ts:593`, `processes.ts`), which reads the host's `/proc` and cgroup
tree. Two places still trust the agent:

1. **Stop**: `POST /admin/workspaces/:id/processes/:pid/stop` calls
   `stopThroughAgent` (`apps/api/src/workspaces/process-stop.ts:144`) and
   audits the agent's claim (`reportedExited`, `source: "workspace"`).
2. **Protected flags**: the worker merges the agent's
   `GET /processes/protected` set into the list
   (`process-snapshots.ts:27-59`, `fetchProtectedProcesses`, `flagProtected`).

"Kill" is the same route with `force: true` (SIGKILL); there is no separate
kill route (`packages/contracts/src/processes.ts:8`, `ProcessStopRequest`).

**Constraint that shapes the design.** The API never holds the controller
token (ADR 0037 context, ADRs 0006 and 0022): only the worker calls the
controller. The controller runs as `portikus-controller` with an empty
`CapabilityBoundingSet` (`packaging/systemd/portikus-controller.service:26`),
so it cannot signal a container process from the host; it must use
`incus exec`, as the ruling says. `IncusClient.exec`
(`apps/workspace-controller/src/incus.ts:274`) exists, with `user` and a
deadline.

**Design (smallest that meets the ruling).**

- **API** (`admin-processes.ts`, `process-stop.ts`): the admin stop no longer
  calls the agent. It keeps the shared rate limit and per-workspace lock
  (`stopping`, `stops` in `process-stop.ts`; split `actThroughAgent` into a
  generic `actOnce` the student path keeps using), inserts a
  `workspace_process_stops` row `{workspace_id, pid, start_ticks, signal,
  requested_by, requested_at}`, then polls that row every 200 ms for up to
  15 s. Outcomes map to today's codes: `not_found` → 404
  `PROCESS_NOT_FOUND`, `changed` → 409 `PROCESS_CHANGED`, `protected` → 403
  `PROCESS_PROTECTED`, `exited`/`running` → 200 `{pid, exited}`, `failed` or
  timeout → 502 with "Stop the whole workspace with Stop instead." The audit
  row `workspace.process_stopped` gets `{pid, signal, exited, source:
  "host"}`; the `reportedExited`/`source: "workspace"` form goes. The
  student notification (`ADMIN_STOP_NOTIFICATION_TITLE`) is written only on a
  host-observed exit. Response contract unchanged, so the admin UI
  (`apps/web/src/admin/ProcessesSection.tsx`) needs no change.
- **Worker** (new `apps/worker/src/process-stops.ts`, copying the
  `process-snapshots.ts` loop; started from `apps/worker/src/index.ts`):
  each second, claims pending rows (`done_at is null`, `for update skip
  locked`), calls the controller, writes `outcome` and `done_at`. Rows older
  than an hour are deleted, as snapshots are. Row `outcome` is a fixed
  enum; no text from the workspace is stored.
- **Worker list change** (`process-snapshots.ts`): stop calling the agent's
  `/processes/protected`; delete `fetchProtectedProcesses` and
  `flagProtected`. Protection comes only from the controller.
- **Controller**: new route `POST /instances/:name/processes/:pid/signal`
  (`server.ts`, `instanceRoute` pattern), body `{startTicks, signal:
  "SIGTERM"|"SIGKILL"}` (new `InstanceSignalRequest`/`InstanceSignalResponse`
  in `packages/contracts/src/controller.ts`). `provider.signalProcess` in a
  new `apps/workspace-controller/src/process-signal.ts`:
  1. Find the process on the host by walking the instance cgroup (reuse the
     sampling helpers in `processes.ts`: NSpid at the instance level, start
     ticks, uid through the idmap). Absent → `not_found`; start ticks differ
     → `changed`.
  2. Protected, from host data only: workspace PID 1, uid ≠ 1000, or the
     main (oldest) process of `portikus-workspace-agent.service` or
     `portikus-terminals.service` (the cgroup rule ADR 0037 states;
     `readUnitStartTime` in `processes.ts:300` already finds the oldest).
     Move the same rule into `instanceProcesses` so the list's flag and the
     stop refusal agree. → `protected`.
  3. `client.exec(name, ["/usr/bin/kill", "-s", "TERM"|"KILL", "--",
     String(pid)], {timeoutSeconds: 5, user: 1000})`, no output read. Uid
     1000 is least privilege: step 2 already limits targets to uid 1000.
  4. Observe the result from the host: re-read the host `/proc/<hostPid>/stat`
     start ticks for up to 5 s (SIGTERM) or 1 s (SIGKILL). Gone or different
     → `exited: true`; still there → `exited: false`. Exec error →
     `failed`.
  The exec runs inside a container the student controls (they can replace
  `/usr/bin/kill` with sudo), so the exec's exit status is ignored; only the
  host's `/proc` decides the answer. That is what closes #2444: no reply the
  control plane records as fact comes from student-controlled code.
- **Start-time health check (SPEC.md 6.3): do not move it.** `waitForAgent`
  (`apps/workspace-controller/src/start-setup.ts:231`) polls the agent's
  `/health` over the network. Its job is "can the browser's traffic reach
  the agent", which only a network probe answers; an exec check would prove
  only that a process runs, from inside the same student-controlled
  container, so it adds no trust and costs an exec per start. A forged
  `/health` can only mark the student's own workspace as ready. Smaller
  choice, and not weaker.
- **ADR**: add **ADR 0087** "Administrator process stop through the
  controller" (amends ADR 0009's trust note; supersedes ADR 0037's "Stop goes
  through the agent" paragraph and the agent-protected set). Add one
  "Amended by 0087" line to the Status of 0009 and 0037. A new ADR is better
  than editing 0009: 0009 is about terminal transport, which stays.
- **Tests**: controller unit tests for each outcome with a fake `/proc` and a
  fake exec that lies (exits 0 but the process stays → `exited: false`);
  worker test for claim and expiry; API test that the stop route makes no
  agent call (the fake agent records calls) and that a hostile fake agent
  answering `/processes/protected` changes nothing. The two #2444 tests on
  the VM (section C round 1): `student workload cannot authenticate to the
  privileged broker` (controller port unreachable from a workspace; no
  controller token on the container filesystem; `grep -r` of `/` for the
  token value) and `workspace relay requires the assigned broker identity`
  (stop the agent unit with sudo, run a fake HTTP listener on 7400, then an
  admin stop and kill still end the target and the audit row says
  `exited: true, source: "host"`). Put both in `infra/tests/security/`.
- **SPEC.md**: 20.1 (admin process stop paragraph), 24.11 (the
  `workspace.process_stopped` row, around line 6538), 23.5 (one sentence:
  administrator actions do not depend on the agent's listener).
- Image check: confirm `/usr/bin/kill` (procps) is in the workspace image;
  if only util-linux's `/bin/kill` is, use that path.

### A.2 #915: per-workspace bandwidth cap

**Reuse.** The per-workspace limits path (SPEC.md 19.4): contract
`WorkspaceLimits`, `UpdateLimitsRequest`, `LimitCpu` etc. in
`packages/contracts/src/admin.ts:162-188`; controller
`PUT /instances/:name/limits` (`server.ts:480`, `provider.ts:624`
`setLimits`, body `SetInstanceLimitsRequest` in `contracts/controller.ts:247`);
worker sync `apps/worker/src/limits.ts` (`createLimitsSync`, writes
`limits_applied`, audits `workspace.limits_applied`); API PUT merge in
`apps/api/src/routes/admin-workspaces.ts:537-549`; site defaults from the host
sample's `profileLimits` (`contracts/admin.ts:18` `ProfileLimits`,
`apps/web/src/admin/LimitsDialog.tsx` `siteLimits`).

**Design.**

- Contracts: `LimitNetworkMbit = z.number().int().min(1).max(10000)`;
  `networkMbit` added to `WorkspaceLimits`, `UpdateLimitsRequest` and
  `SetInstanceLimitsRequest` (nullable). `ProfileLimits` gains `network`
  (the profile eth0's `limits.egress` string, e.g. `200Mbit`).
- Controller `setLimits`: when `networkMbit` is a number, PUT the instance's
  own `devices.eth0` = the profile's eth0 copied in full (`type`, `nictype`,
  `parent`, `security.mac_filtering`, `security.ipv4_filtering`, read from
  the profile at call time, not hard-coded) plus `limits.ingress` and
  `limits.egress` = `${n}Mbit`. When null, remove the instance's `eth0`
  device so the profile's applies. Never touch the profile. The host
  sample (`GET /host`) reads `network` from the profile's eth0.
- **Isolation check** stays where it is,
  `apps/workspace-controller/src/isolation-check.ts`: `devicesProblem` and
  `nicProblem` already run on `expanded_devices`, so an instance-level eth0
  is checked the same way and must keep `bridged`, a parent equal to the
  workspace bridge (`bridgeProblem`), and both filters `true`. `NIC_KEYS`
  already allows `limits.ingress`/`limits.egress`. Change: none, except
  tests (override with filters passes; override without a filter or with a
  different parent fails). Optionally tighten: limits values must match
  `^\d+Mbit$`. Recommend adding that one check; it is cheap.
- **Replug question.** Incus compares old and new expanded devices by name;
  `eth0` exists in both, and only `limits.*` differ, which Incus's bridged
  NIC applies through its live update path. So the override, its change and
  its removal most likely update in place without a replug. Unproven: the
  `bandwidth.sh` step "change A's cap while it runs; rate moves within 5 s;
  NIC still up (same MAC, same lease, no link flap in `ip monitor`)" decides
  it. If it replugs, the worker sync skips running instances for
  `networkMbit` only (applied at next start by the start path) and the dialog
  says "applies at next start".
- Worker `limits.ts`: pass `networkMbit`. API `admin-workspaces.ts`: accept
  and merge it. Effective value: override, else `profileLimits.network`.
  `apps/api/src/admin/workspace-summary.ts` adds `networkMbit` (effective) to
  `AdminWorkspaceSummary`. The student's Monitor needs the effective value:
  add `networkMbit: number | null` to the owner's workspace view
  (`packages/contracts/src/workspace.ts`, the `GET /workspaces/:id` handler)
  computed the same way.
- UI: `LimitsDialog.tsx` field "Network (Mbit/s)", blank = site value,
  helper text "Both directions. Cached Docker pulls count too.";
  `WorkspacesTab.tsx` column "Network" (see D.12); `MonitorPane.tsx` line
  "Network: up to N Mbit/s each way" beside the CPU and memory lines. No
  notice.
- Test script: new `infra/tests/bandwidth.sh` exactly as the proposal's
  test plan (workspace A at 20 Mbit/s, B default; Squid download, cached
  `docker pull`, `curl -T` upload; per-second host veth byte counters; A
  within cap +10%, B unaffected; live change; clear → 200; restart A,
  isolation check passes; `packet_over`/`conn_over` counters unchanged).
- Docs in the backend task: SPEC.md 19.4 ("Per-workspace limits": network
  key) and 24.2 (table row "Bandwidth: 200 Mbit/s each way (Incus NIC limits,
  per-workspace override)"), `docs/CAPACITY.md` "Network bandwidth".

### A.3 #2707: linking keeps a removal in force

`linkAccounts` (`packages/auth/src/links.ts:213`) moves memberships, then
removals (`:286-291`, table `lti_membership_removals`). Fix inside the same
transaction, before the membership move: for each course-account membership
whose `context_id` has an `lti_membership_removals` row for the SSO account,
delete that membership instead of moving it (the SSO account stays removed;
the course account cannot hold a membership after the link either, since all
its memberships move). Collect those context ids and put them in the link's
existing audit row metadata as `removalsKept: [contextId…]` (one row, no new
action name). No refusal of the whole link: refusing would block a legitimate
link over one course. Also make the removals move idempotent when both
accounts already have a removal in the same context (`on conflict do
nothing`), consistent with #2619's "list once, lift both".

Test first (`packages/auth/src/links.test.ts`, the `describe("linkAccounts")`
block at :259): SSO account removed from course X; course account member of X
and Y; link; assert the SSO account is a member of Y only, still removed from
X, and the audit metadata names X. SPEC.md 5.2 "Removals" bullet gets one
sentence.

### A.4 #2690: LDAP carry-over and removing single sign-on accounts

**Today.** Namespaces live in `users.upstream_issuer` (SPEC.md 24.13, line
6893). `carryOverAccounts` (`apps/api/src/site/signin.ts:212`) rebinds every
account on the provider's connector to the trial's namespace; the Sign-in tab
has no LDAP fields, so an LDAP change only goes through setup, whose guard
(`packaging/site/write-settings:302` `ACCOUNTS_SQL`, `:330` `SWITCH_REFUSED`,
`accounts_refusal`, `switch_refusal`) counts Dex accounts on the connector
not bound to the new namespace and refuses. Sign-in refuses an account whose
`upstream_issuer` differs from the current namespace
(`apps/api/src/sessions/start-session.ts:87-92`). Local "Remove user…" is
`POST /admin/dex-users/:id/remove` (`apps/api/src/routes/admin-dex-users.ts:252`):
`refuseInstallAdminChange`, then `disableUser` (self and last-administrator
refusals, sessions and preview sessions ended), `revokeKeys`, Dex password
deleted, audit `dex_user.removed`; the workspace stays.

**LDAP carry-over (smallest).** A carry-over form, not LDAP settings, on the
Sign-in tab when the current provider is `ldap`: "Moving to a new directory
server or base DN?" with fields host (with optional port) and user base DN,
the "These are the same people" checkbox, and **Carry accounts over**.
- API: `POST /admin/signin/ldap-carry-over` in
  `apps/api/src/routes/admin-signin.ts`, body `{host, userBaseDn,
  samePeople: true}`. Computes the namespace with the existing `ldapKey`
  (signin.ts; must stay identical to `ldap_key` in write-settings, pinned by
  `packaging/site/tests/fixtures/upstream-namespaces.json`, which both test
  suites read). Refuses when the provider is not `ldap` or the new namespace
  equals the current one. Calls a generalised `carryOverAccounts(db,
  namespace, connector, adminId, target)` (refactor its first lines to take
  the namespace instead of a view), audited `settings.signin_accounts_carried`
  with `{connector, upstreamIssuer, accounts}`. Step-up window (it is a
  "sign-in setting" change, SPEC.md 5.3).
- Effect: accounts now carry the new namespace, so the setup guard passes
  for exactly that host and base DN. Until `sudo portikus setup` applies the
  new directory, LDAP sign-ins are refused (namespace mismatch); the form
  says "Run `sudo portikus setup` with the new values right after; LDAP
  sign-in is refused until you do." See D.6.
- Browser only (`not-exposed.ts`, reason as other sign-in settings).

**Removing SSO and LDAP accounts.** New route `POST /admin/users/:id/remove`
in a new file `apps/api/src/routes/admin-sso-users.ts` (copying the
dex-users route's structure). For an account whose sign-in is not a Dex
local password (`oidc_issuer = DEX_ACCOUNT_ISSUER` with a non-`local`
connector, i.e. any upstream provider); local accounts keep their own route,
LTI course accounts are refused (they have no directory identity). Same
safeguards: `refuseInstallAdminChange`, `disableUser` (self, last admin),
`revokeKeys`; then set `users.upstream_issuer = 'removed'`, a value no
provider namespace can take (all real ones are `oidc:`, `entra:`, `ldap:`,
`google`, `local`). Sign-in then always refuses that identity, `Enable`
must refuse a removed account (409 `ACCOUNT_REMOVED`, in
`apps/api/src/admin/users.ts` enable path), and the setup guard excludes it.
Audit `user.removed` with `{connector}`. Workspace stays for archive, as for
local removal. No migration.
- Guard: `ACCOUNTS_SQL` adds `AND upstream_issuer IS DISTINCT FROM 'removed'`;
  `SWITCH_REFUSED` text names both ways: "carry them over on the Admin
  page's Sign-in tab (for LDAP: **Carry accounts over**), or remove them on
  the Users tab (**Remove user…**)". Tests in
  `packaging/site/tests/test_signin_switch.py` (`Guard` class: base DN
  change refused, passes after carry-over rows, passes after all rows are
  `removed`).
- Web: `apps/web/src/admin/users/AccountMenu.tsx` shows **Remove user…** for
  SSO and LDAP accounts (today only local, via `DexUserDialogs.tsx:587`); new
  dialog `apps/web/src/admin/users/RemoveSsoUserDialog.tsx` reusing
  `ConfirmByLabelDialog.tsx`. Sign-in tab: new
  `apps/web/src/admin/signin/LdapCarryOver.tsx` mounted from `SignInTab.tsx`.
- SPEC.md: 24.13 (namespaces: the `removed` value, LDAP carry-over), 20.1
  (Users: Remove for SSO and LDAP).

**#2707 and #2690 interaction.** Different code paths: #2707 is
`packages/auth/src/links.ts` (course account ↔ SSO account), #2690 is the
namespace column and the new remove route. One real interaction: removing
an SSO account that has a linked course account. Conservative: allowed;
the link stays; LTI launches resolve to the disabled SSO account and are
refused as disabled; nothing moves. No file is shared, so they can run in
parallel; land #2707 first (smaller, test-first) so #2690's tests run on the
fixed link code.

### A.5 #2624: per-student provider keys

**Provider caps (preliminary; the task must re-check the official pages
and record the date).**
- OpenAI: per **project** monthly budget with "Enforce a hard limit"; past it,
  requests get 429 `project_spend_limit_exceeded`, with a small overshoot
  while the state propagates (developers.openai.com/api/docs/guides/spend-limits).
  A community thread reports project limits behaving as notification-only;
  unverified.
- Anthropic: monthly spend limits per Console **workspace**; the API then
  refuses with "You have reached your specified workspace API usage limits"
  (seen in a Claude Code issue). The Spend Limits API page says the API form
  is Enterprise-only; the Console setting is what matters here.
- Neither caps a single **key**. One key per student therefore means one
  OpenAI project or one Anthropic workspace per student, each with its own
  cap. Say exactly that on the page and in ADMIN-GUIDE. If the task cannot
  confirm a hard stop for a provider from official docs, it stops and
  reports (E.3), since SPEC.md 10.6 requires one.

**Storage (migration 0083).** `agent_provider_keys`: `user_id` (fk users,
cascade), `provider` text check in (`anthropic`, `openai`), `key_sealed`
text not null, `key_hint` text check length 4, `issued_at` timestamptz
default now, `issued_by` uuid; primary key `(user_id, provider)`. Revoke
deletes the row (see D.8 on `revoked_at`). Sealed with `sealSecret`
(`packages/auth/src/second-factor.ts:59`) under
`aiKeySealKey(config.SECOND_FACTOR_KEY)` as `apps/api/src/ai/settings.ts:76`
does, context `agent-key:<userId>:<provider>`; pattern from
`packages/db/src/migrations/0061_ai_settings.ts`.

**Admin page.** A group on the AI tab (`apps/web/src/admin/ai/AiTab.tsx`,
new `AgentKeysGroup.tsx`, `queries.ts`): provider select, CSV file input,
**Upload keys**; a table of people with a key (name, provider, `…abcd`,
issued) with **Revoke…** per row; the text "Revoking removes the key from
Portikus. A coding agent already running keeps it until you revoke it at
the provider." and the cap sentence. CSV format `login,key` with the same
login identifier `ImportAccounts` uses (`apps/web/src/admin/users/importCsv.ts`,
`apps/api/src/routes/admin-import.ts`); rows for unknown or non-student
accounts are refused per row; a re-upload replaces the key and `issued_at`.
- API, new `apps/api/src/routes/admin-agent-keys.ts`:
  `GET /admin/agent-keys`, `POST /admin/agent-keys/upload` (multipart or
  JSON `{provider, csv}`, at most 64 KiB and 2,000 rows),
  `DELETE /admin/agent-keys/:userId/:provider`. Audits `agent_key.issued`
  (per row: user, provider, hint) and `agent_key.revoked`. Browser only
  (`apps/api/src/catalog/not-exposed.ts`), step-up window (D.9).
  Store helpers in new `apps/api/src/agent-keys/store.ts` (`sealAgentKey`,
  `openAgentKey`, `keyFor(db, sealKey, ownerId, provider)`).

**Delivery.** Through the existing launch and switch contracts, no contract
change: `AgentCreateTerminalRequest.institutionalEnv` and
`AgentSwitchChatRequest.institutionalEnv`/`previousInstitutionalEnv`
(`packages/contracts/src/agent.ts:33-85`), applied by the agent only as tmux
`-e` flags (`apps/workspace-agent/src/tmux.ts:351` `credentialArgs`), never
written to disk.
- `apps/api/src/workspaces/launcher-env.ts` `launcherFields(agent, nodeEnv,
  ownerKey?)`: in production, `institutionalEnv` is the owner's key or
  absent; outside production, today's env behaviour stays. `claude` →
  `anthropic` → `ANTHROPIC_API_KEY`; `codex` → `openai` →
  `OPENAI_API_KEY`.
- **Owner check in the API.** `routes/terminals.ts:442` (create) and
  `workspaces/chat-agent-switch.ts:21` (switch) look up
  `keyFor(db, sealKey, workspace.owner_user_id, provider)` and attach it only
  when the signed-in user is `workspace.owner_user_id`. A helper or
  administrator who can open a terminal in someone else's workspace (live
  help) never causes a key to be sent. The workspace agent never chooses.
- `refuseInstitutionalKey` (`launcher-env.ts:58`) keeps refusing in
  production any value equal to the API's own `process.env.ANTHROPIC_API_KEY`
  or `OPENAI_API_KEY`, so the shared-key guard of Epic 87 stays.
- **Never logged, never in environment snapshots.** Redaction already
  covers `institutionalEnv`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`
  (`packages/observability/src/redact.ts:9-22`); add `key_sealed`. No code
  writes an "environment snapshot"; the only exported snapshots are the
  triage and assistant snapshots (`apps/api/src/triage/snapshot.ts`). Tests:
  (1) capture the pino stream during a launch and a switch with a synthetic
  key and assert the key and its sealed form appear nowhere; (2) build a
  triage snapshot and an `audit.list` page after an upload and assert the
  same; (3) a non-owner (helper) launch carries no key; (4) a launch for a
  student without a key carries none; (5) revoke then launch carries none;
  (6) production launch with the API's own env key is still refused.
  Synthetic keys built at run time (`"sk-ant-test-" + randomBytes`), never
  literals, for gitleaks.
- SPEC.md 10.6 (the "settled when it is built" sentence becomes the design),
  24.8 (one line on the sealed table), 26 via T1.

### A.6 #920: incident response

All five are browser only (`apps/api/src/catalog/not-exposed.ts`, one
`group([...], "Incident actions stay in a signed-in browser", true)`), so
neither API keys, the MCP server nor the assistant (whose tools come from the
catalog) can reach them. Each route's `ROUTE_POLICY` entry
(`apps/api/src/route-policy.ts`) sets `stepUp: "every_time"` with its own
`stepUpPurpose`, as `GET /admin/root-shell/ws` does (`route-policy.ts:359`).
"Destructive" here means the confirm-dialog class in the UI
(`packages/ui/src/overlays/confirm-dialog.tsx` destructive variant) plus that
step-up; catalog `risk` is moot for not-exposed routes. All new routes go in
one new file `apps/api/src/routes/admin-incident.ts`.

1. **Audit export.** `POST /admin/audit/export`, body = `AuditQuery` without
   `before` (`packages/contracts/src/admin.ts:329`). Extract the filter
   query from `apps/api/src/routes/admin-audit.ts` into a shared
   `auditRows(db, filter, before, limit)` and page it in 1,000-row keyset
   batches, streaming `application/x-ndjson`, one `AuditEvent` per line,
   newest first, with `Content-Disposition: attachment;
   filename=portikus-audit-<date>.jsonl`. Audit `audit.exported` with the
   filter, written before the stream starts. POST, not GET, so the CSRF
   check and the step-up refusal work through `fetch`. Web: **Download**
   on `AuditTab.tsx` runs the step-up flow, then fetches and saves the blob
   (D.10).
2. **Retention hold.** `settings.audit_retention_hold` (0084).
   `PUT /admin/incident/audit-hold {on: boolean}`; audit
   `settings.audit_hold_updated {from, to}`, no row when unchanged.
   `apps/worker/src/audit-retention.ts` `pruneAuditEvents` reads the flag at
   each daily tick and skips (logs one info line) while it is on. The
   database function `prune_audit_events` is unchanged.
3. **End every session.** `POST /admin/incident/end-sessions`. One
   transaction: delete every `sessions` row except the caller's, set
   `revoked_at` on every unrevoked `preview_sessions` row except those of
   the caller's session (same statements as `disableUser`,
   `apps/api/src/admin/users.ts:225-232`), audit `sessions.ended_all
   {sessions, previewSessions}`. Open terminal, workspace, root-shell and
   assistant sockets close at their next re-check
   (`apps/api/src/workspaces/terminal-pipe.ts:342`, `root-shell/pipe.ts:146`,
   `routes/assistant.ts:301`). API keys are untouched (the Keys tab revokes
   them). UI: **End every session…** on the Users tab.
4. **`sudo portikus rotate-secrets [name…]`** (packaging, section A.7).
5. **Staff only.** `settings.staff_only` (0084).
   `PUT /admin/incident/staff-only {on}`; audit
   `settings.staff_only_updated {from, to}`. Gate: add `staffOnly` to the
   one query in `loadSessionById` (`packages/auth/src/sessions.ts:236`, it
   already left-joins `settings` id 1): `settings.staff_only and the
   effective role is not staff` (`isStaff`, never "not student"). New gate
   in `GATES` (`packages/auth/src/plugin.ts`, beside `COURSE_CLOSED` at
   :233), code `STAFF_ONLY`, message "Portikus is open to staff only right
   now. Your work is kept. Try again later.", allows only the default
   no-gate routes (`GET /auth/me`, `POST /auth/logout`, routes needing no
   session). Through the gate machinery this refuses every student route,
   new WebSocket upgrades, closes open sockets at the re-check, and the
   preview gateway refuses (it asks `firstGate`, `plugin.ts:263`). Web:
   `/staff-only` page (copy `apps/web/src/course-closed/CourseClosedPage.tsx`
   minus downloads: the message and **Sign out**), `router.tsx`, `useMe.ts`;
   `GET /auth/me` carries `staffOnly`. Running workspaces are not stopped;
   idle stop and the disconnect grace stop them as usual.
- GET for the Settings section: `GET /admin/incident` →
  `{auditRetentionHold, staffOnly}` (contract in new
  `packages/contracts/src/incident.ts`). Settings tab gets a section
  "Incident controls" (new `apps/web/src/admin/settings/IncidentSection.tsx`,
  `sections.ts`, `SettingsTab.tsx`) with the two switches, each confirmed and
  saved on its own (not by the page's Save, since each needs a fresh proof).
- SPEC.md: 5.1 gate list (STAFF_ONLY), 5.3 step-up list (four every-time
  actions), 20.1 (Audit, Settings, Users), 24.11 (`audit.exported`, hold),
  25.10 (line 7275: "no setting and no export" changes).

### A.7 #920 piece 4: `rotate-secrets`

- **Where.** `packaging/bin/portikus`: new case `rotate-secrets` (dispatch at
  :550-588) calling a `rotate_secrets()` shell function, as `reset_admin`
  and `restore` are done; usage text at :37-42.
- **Names** (exact, as the files are named): `session.secret`,
  `controller.token`, `dex-client.secret`, `lti-tool-key.pem`,
  `events-token`. `second-factor.key` is refused with "Never rotated: it
  seals every second factor and the AI and coding-agent keys." Unknown
  names are refused. No names: print the list and rotate nothing (D.11).
- **How.** Each named file is moved to `<file>.rotating` (root, 0600); then
  the existing `setup` function runs the play, which recreates each file
  (every one is made with `creates:`) and re-renders its readers. On success
  the `.rotating` copies are deleted; on failure they are moved back and
  setup runs again, and the command exits non-zero.
- **What each must restart or rewrite** (the task verifies each handler
  exists and adds a `notify` where one is missing):

| Secret | Created in | Readers to rewrite and restart | User-visible effect |
|---|---|---|---|
| `session.secret` | `roles/portikus/tasks/main.yml` ~72 | `api.env` `SESSION_COOKIE_SECRET`; restart API | Everyone, including administrators, signs in again |
| `controller.token` | `roles/portikus/tasks/main.yml:41-44` | `controller.env`, `worker.env`; restart controller and worker | A few seconds of no starts and stops |
| `dex-client.secret` | `roles/dex/tasks/main.yml:166-169` | Dex `config.yaml` `secret:`, `api.env` `OIDC_CLIENT_SECRET`; restart Dex and API | Sign-ins in progress fail once |
| `lti-tool-key.pem` | `roles/portikus/tasks/lti.yml:12-13` | `LTI_TOOL_KEY_FILE` read by the API at start (`apps/api/src/lti/deps.ts:96`); restart API | `kid` changes (`packages/auth/src/lti/tool-key.ts:14`); print: "LMS platforms must re-read the key set at <PUBLIC_URL>/lti/jwks; deep links and roster syncs fail until they do." |
| `events-token` | `roles/registry_cache/tasks/main.yml:64-67` | registry config notification header, `packaging/registry/registry-job`, worker read access (:73); restart both registry units and the worker | Pull events lost for a few seconds |

- **Tests**: `packaging/tests/rotate-secrets-test.sh` (fakes like the other
  12 tests in `packaging/tests/`): one case per secret (the right file is
  moved, setup is called, the copy is deleted on success), refusal of
  `second-factor.key` and of unknown names, the LTI warning text, restore on
  a failing fake setup, and no-arguments prints and changes nothing. The VM
  proves the readers (section C).
- Docs (in the docs task): OPERATIONS.md "Eradicate" replaces "Not rotatable
  today", INSTALL.md one paragraph.

### A.8 #2716: reinstall list after dismissal, and Run now

- **Agent** (`apps/workspace-agent/src/packages-route.ts`): `reinstallNote()`
  also returns `missing`: every package in `~/.portikus/apt-packages.txt`
  that dpkg does not show installed, ignoring the header, parsed by the
  existing `parseAptList` (`packages/contracts/src/packages.ts:81`, which
  applies `DebianPackageName`, `contracts/controller.ts:258`). `packages`
  (the notice) is unchanged, so dismissal and the hook (image) are
  unchanged; no file format change, no image change for the logic.
- Contract: the reinstall-note response in `packages/contracts/src/packages.ts`
  gains `missing: DebianPackageName[]` (max 500). API passes it through
  (`apps/api/src/routes/reinstall-note.ts`); fake agent
  `apps/api/src/testing/fake-agent/packages.ts`.
- **Web.** `apps/web/src/shell/WorkspaceDialog.tsx` "Rebuilds" section
  (:190-199): when `missing` is non-empty, "Packages to reinstall" with the
  list, the command with its copy button (reuse the copy control from
  `ReinstallNotice.tsx`) and **Run now**. `ReinstallNotice.tsx` gets **Run
  now** too.
- **Run now** (D.13): the browser re-checks every name with
  `DebianPackageName` (shared helper `reinstallCommand` already builds the
  line; make it refuse any invalid name), creates a terminal through the
  existing `create` mutation (`apps/web/src/terminal/useTerminals.ts:86`,
  name "Reinstall packages", the current project), focuses it, and once its
  socket opens sends `sudo apt install -y <names>\r` as input. New tiny
  module `apps/web/src/terminal/pendingInput.ts` (a map from terminal id to
  one string, consumed once by `TerminalPane.tsx` on its first open). No
  command string is sent to the API (SPEC.md 10.2's launcher rule holds:
  the API still never takes a command). While `missing` is non-empty the
  query refetches every 15 s, so the list and notice empty once dpkg shows
  the packages.
- Tests: agent unit (missing after dismissal; bad names dropped), web unit
  (command refuses a bad name), Playwright in `e2e/reinstall-note.spec.ts`
  (dialog shows the list after dismissal; Run now opens a terminal that
  receives the line; keyboard path; dark mode first). SPEC.md 22.3.

### A.9 #2539: admin search

- New folder `apps/web/src/admin/search/`: `adminIndex.ts` (a fixed list:
  tab, section id, label, keywords; a few synonyms such as mail → Email and
  alerts, SMTP, Pushover, idle, acceptable use), `match.ts` (case- and
  accent-insensitive prefix and word match, ranked), `AdminSearch.tsx`
  (ARIA 1.2 combobox with a listbox, `aria-activedescendant`, a polite
  live region "N results"). Mounted in the admin header
  (`apps/web/src/admin/AdminPage.tsx` / `AdminNav.tsx`).
- Shortcut `/` when focus is not in an editable field (D.14).
- Choosing a result navigates to `/admin/<tab>#<section-id>`; a small hook
  in `AdminPage.tsx` scrolls to and focuses the element with that id
  (`tabIndex={-1}` heading). Sections need stable ids: use the ids the
  Settings `SectionIndex` already has; add `id`s to section headings in the
  other tabs, preferably by giving `AdminSection.tsx` an `id` prop.
- A unit test asserts every index entry's id exists in its tab (render each
  tab in the test), so a renamed section fails CI.
- Runs after every other admin UI task, and indexes their new sections
  (Incident controls, agent keys, LDAP carry-over, Network limit).

### A.10 #767: libvirt provider 0.9

- Infra task: pin `dmacvicar/libvirt` to the newest 0.9.x in
  `infra/tofu/modules/platform-vm/main.tf:7-11` and both environments'
  `main.tf:8-12`; rewrite `platform-vm` for the 0.9 schema with
  `target.compat = "1.1"` on both volumes and `discard = "unmap"`,
  `detect_zeroes = "unmap"` on the domain disks' drivers; delete
  `qcow2-compat.sh`, `terraform_data.disk_compat` (:148-154) and its
  `depends_on` (:180), and the discard part of `disk-as-file.xslt`. Check
  whether the file-disk AppArmor rewrite (the rest of the XSLT, :189-191)
  is still needed with 0.9; drop it if not. `grow-disk.sh` stays unless 0.9
  replaces it.
- **dev-libvirt is still referenced**: `Makefile:51,66,101,118,278,464-478`
  (`destroy-pilot`, `rebuild-pilot`, `publish-vm`), `infra/tests/run-checks.sh:23`
  (validates both environments), `infra/tests/vm-mac-test.sh`,
  `ssh-host-key-test.sh:197`, `lti-platforms-test.sh:201`, `infra/README.md`,
  `docs/STACK.md:1098-1165`, and a local state file in
  `infra/tofu/environments/dev-libvirt/`. Upgrade its pin with the shared
  module so `tofu validate` passes; never plan or apply it; add one line to
  its README saying its state is from 0.8 and is not migrated.
- Rehearsal state needs no migration: the VM is destroyed and recreated.
- Proof (round 0): destroy, recreate, `qemu-img info -U` shows
  `compat: 1.1` on both disks, `virsh dumpxml` shows `discard='unmap'`,
  `fstrim` inside the guest shrinks the host file, then
  `make install-test KEEP_VM=1` with the full smoke.
- Docs (this task): OPERATIONS.md "VM disk files on the host", STACK.md
  provider version.

---

## B. Task split

Rules applied: no two tasks that can overlap edit the same file. Shared
API registration files (`apps/api/src/server.ts`, `route-policy.ts`,
`catalog/not-exposed.ts`, `catalog/families/*.ts`) force a chain T6 → T7 →
T10. `WorkspacesTab.tsx` forces T8 → T5. All admin UI precedes T13. All
user docs and in-app help go to T14, after the features. SPEC.md: each task
edits only the sections listed.

| Id | Title | Issues | Agent, model | Files it may touch | Starts after | VM |
|---|---|---|---|---|---|---|
| T1 | Shared schema and contract scaffolding | #2624, #920, #2646 | builder, Sonnet high | `packages/db/src/migrations/0083_*`, `0084_*`, `0085_*` (+ tests), `migrations/index.ts`, `packages/db/src/schema.ts`, `packages/db/src/db.test.ts` (name list); `packages/contracts/src/incident.ts` (new), `agent-keys.ts` (new), `contracts/src/index.ts` barrel; the `STAFF_ONLY` code in `contracts/src/workspace.ts:388`, `STAFF_ONLY_PATH` in `contracts/src/auth.ts`, any new step-up purpose values in contracts; SPEC.md 26 (migration list) | none | no |
| T2 | Linking keeps a removal in force (test first) | #2707 | builder, Sonnet high | `packages/auth/src/links.ts`, `links.test.ts`; SPEC.md 5.2 | none | no |
| T3 | Admin stop and kill through the controller | #2646, #2444 | builder, Opus medium | `apps/workspace-controller/src/{server.ts, provider.ts, processes.ts, process-signal.ts (new)}` + tests; `packages/contracts/src/controller.ts`; `apps/worker/src/{process-stops.ts (new), process-snapshots.ts, controller-client.ts, fake-controller.ts, index.ts}`; `apps/api/src/routes/admin-processes.ts`, `apps/api/src/workspaces/process-stop.ts`; `infra/tests/security/` (two #2444 tests); `docs/adr/0087-*.md` (new), status lines of 0009 and 0037; SPEC.md 20.1 (process stop paragraph), 23.5, 24.11 (process stop row) | T1 | round 1 |
| T4 | Bandwidth cap: backend, test script, spec | #915 | builder, Opus medium | `packages/contracts/src/{admin.ts, controller.ts, workspace.ts}`; `apps/workspace-controller/src/{provider.ts, isolation-check.ts}` + tests; `apps/worker/src/{limits.ts, fake-controller.ts}`; `apps/api/src/routes/admin-workspaces.ts`, `apps/api/src/admin/workspace-summary.ts`, the owner's workspace view handler; `infra/tests/bandwidth.sh` (new); `docs/CAPACITY.md`; SPEC.md 19.4, 24.2 | T3 (controller and worker files, `contracts/controller.ts`) | round 1 |
| T5 | Bandwidth cap: dialog, column, Monitor line | #915 | ui-designer, Sonnet high | `apps/web/src/admin/LimitsDialog.tsx` (+test), `WorkspacesTab.tsx` (+test), `apps/web/src/monitor/MonitorPane.tsx`; new `e2e/bandwidth-limit.spec.ts` | T4, T8 | no |
| T6 | LDAP carry-over and removing SSO accounts | #2690 | builder, Opus medium | `apps/api/src/site/signin.ts`, `routes/admin-signin.ts`, `routes/admin-sso-users.ts` (new), `apps/api/src/admin/users.ts` (enable refusal), `apps/api/src/server.ts`, `route-policy.ts`, `catalog/not-exposed.ts`, `catalog/families/people.ts`; `apps/web/src/admin/signin/{SignInTab.tsx, LdapCarryOver.tsx (new)}`, `apps/web/src/admin/users/{AccountMenu.tsx, RemoveSsoUserDialog.tsx (new)}`; `packaging/site/write-settings`, `packaging/site/tests/*`; new e2e specs; SPEC.md 24.13, 20.1 (Users remove) | none | round 1 |
| T7 | Incident actions: API, gate, worker | #920 | builder, Opus medium | `apps/api/src/routes/admin-incident.ts` (new), `routes/admin-audit.ts` (extract query), `apps/api/src/server.ts`, `route-policy.ts`, `catalog/not-exposed.ts`, `catalog/families/people.ts`; `packages/auth/src/{plugin.ts, sessions.ts}` + tests; `apps/worker/src/audit-retention.ts`; `packages/contracts/src/incident.ts` (fill in, owned after T1); SPEC.md 5.1, 5.3, 20.1 (Audit, Settings, Users paragraphs for these actions), 24.11 (export, hold), 25.10 (line 7275) | T1, T6 | round 2 |
| T8 | Incident actions: UI | #920 | ui-designer, Sonnet high | `apps/web/src/admin/audit/AuditTab.tsx` (+ new `ExportButton.tsx`), `apps/web/src/admin/settings/{sections.ts, IncidentSection.tsx (new)}`, `apps/web/src/admin/SettingsTab.tsx`, `apps/web/src/admin/users/EndAllSessions.tsx` (new), `apps/web/src/admin/WorkspacesTab.tsx` (mount only), `apps/web/src/staff-only/StaffOnlyPage.tsx` (new), `apps/web/src/router.tsx`, `apps/web/src/useMe.ts`; new e2e specs | T7 | no |
| T9 | `portikus rotate-secrets` | #920 | infra, Opus medium | `packaging/bin/portikus`, `packaging/tests/rotate-secrets-test.sh` (new), `infra/ansible/roles/{portikus, dex, registry_cache}/handlers` and the `notify:` lines of the five secret tasks only | none | round 2 |
| T10 | Per-student provider keys (API and page) | #2624 | builder, Opus medium | `apps/api/src/routes/admin-agent-keys.ts` (new), `apps/api/src/agent-keys/` (new), `apps/api/src/workspaces/{launcher-env.ts, chat-agent-switch.ts}`, `apps/api/src/routes/terminals.ts`, `apps/api/src/server.ts`, `route-policy.ts`, `catalog/not-exposed.ts`, `packages/observability/src/redact.ts`; `packages/contracts/src/agent-keys.ts` (fill in); `apps/web/src/admin/ai/{AiTab.tsx, AgentKeysGroup.tsx (new), queries.ts}`; new e2e spec; SPEC.md 10.6, 24.8. First step: confirm provider caps from official docs and record them in the PR body | T1, T7 | round 2 |
| T11 | Reinstall list after dismissal and Run now | #2716 | builder, Sonnet high | `apps/workspace-agent/src/packages-route.ts` (+test), `packages/contracts/src/packages.ts`, `apps/api/src/routes/reinstall-note.ts`, `apps/api/src/testing/fake-agent/packages.ts`, `apps/web/src/shell/{ReinstallNotice.tsx, WorkspaceDialog.tsx}`, `apps/web/src/terminal/{pendingInput.ts (new), TerminalPane.tsx}`, `e2e/reinstall-note.spec.ts`; SPEC.md 22.3 | none | round 2 (image) |
| T12 | libvirt provider 0.9 and VM recreation | #767 | infra, Opus medium | `infra/tofu/**`, `infra/tests/run-checks.sh` if needed, `infra/README.md`, `docs/OPERATIONS.md` ("VM disk files on the host", "The rehearsal VM"), `docs/STACK.md` (provider version, trees) | none (first VM work) | round 0 |
| T13 | Admin search | #2539 | ui-designer, Sonnet high | `apps/web/src/admin/search/` (new), `AdminPage.tsx`, `AdminNav.tsx`, `AdminSection.tsx`, section headings in admin tab files (ids only), `admin-frame.css`; `e2e/admin-search.spec.ts`; SPEC.md 20.1 (one paragraph) | T5, T6, T8, T10 | no |
| T14 | User docs and in-app help | all | builder, Sonnet high | `docs/ADMIN-GUIDE.md`, `docs/STUDENT-GUIDE.md`, `docs/INSTALL.md`, `docs/OPERATIONS.md` ("Responding to a security incident": every new action, "whole-site rollback is rebuild from backup onto a fresh server", rotate-secrets in Eradicate; "Linking"/"Sign-in providers" LDAP carry-over), `apps/web/src/help/content/{admin.tsx, student.tsx}` + tests | T2–T13 | no |
| T15 | Fold | all | builder, Sonnet high | `docs/STATUS.md`, SPEC.md 29 | all | final round |

Ordering summary: start T1, T2, T6, T9, T11, T12 at once. T3 and T7 after
T1 (T7 also after T6). T4 after T3. T10 after T7. T8 after T7. T5 after T4
and T8. T13 after the admin UI. T14, then T15.

Reviews (orchestrator-run, not tasks): security-reviewer on T3 (must
confirm #2444 closed; then close #2444 and tick and close #2510), T6, T7,
T9, T10; a11y-reviewer on T5, T6, T8, T10, T11, T13.

---

## C. Rehearsal VM proof sequence

The baseline refresh to main (vm-baseline-prompt.md) is overwritten by
round 0's recreation; if it has not run yet, skip it and let round 0 be the
baseline.

- **Round 0, T12 (#767), before any other proof.** `make rehearsal-destroy`;
  `make rehearsal-up` with provider 0.9; disk checks (A.10);
  `make install-test KEEP_VM=1` (full smoke, Dex sign-in file, no skips);
  `make rehearsal-oidc-mock`, `make rehearsal-lti`; `make
  build-workspace-image`; full smoke and `make security-test`; `make
  rehearsal-snapshot` = new "ready". Everything later rolls back to it.
- **Round 1: control plane only, no image build** (controller, worker, API,
  packaging). Deploy the epic head with T3, T4, T6 merged.
  - T3: both #2444 tests; a stop (SIGTERM) and a kill (SIGKILL) of a
    student process while a fake listener holds tcp/7400; audit rows show
    `source: "host"`; a protected process (PID 1, a root process) is
    refused.
  - T4: `infra/tests/bandwidth.sh`; it settles the replug question. If it
    replugs, T4 gets the "applies at next start" follow-up before round 2.
  - T6: seed LDAP-bound accounts (users rows with a Dex subject on the
    `ldap` connector and `upstream_issuer = ldap:<old>`; no real LDAP server
    is needed for the guard), change the base DN through setup → refused;
    carry over on the Sign-in tab → setup passes; roll back, remove the
    accounts on Users → setup passes. Then full smoke.
- **Round 2: needs `make build-workspace-image`** (T11 changes the agent;
  brief: agent changes reach workspaces through the image). Deploy the head
  with T7, T8, T9, T10, T11 merged; rebuild the image; restart workspaces.
  - T11: `sudo apt install` a package, rebuild the workspace, see the
    notice, dismiss, the dialog still lists it, **Run now** installs it, list
    and notice empty.
  - T10: upload a CSV with a synthetic key for the smoke student; a Claude
    terminal in their workspace has `ANTHROPIC_API_KEY` in
    `tmux show-environment`; another student's does not; `journalctl` of the
    API, worker and controller does not contain it; revoke; next launch has
    none.
  - T7/T8: staff-only on: student sign-in lands on `/staff-only`, an open
    student terminal closes within 2 s, a preview is refused, an
    administrator and an instructor work; off again. End every session:
    a second browser's session ends, the caller's stays. Audit download
    produces JSON Lines and an `audit.exported` row; the hold skips the
    prune (run the worker job by hand).
  - T9, last in the round (it signs everyone out): rotate each secret one at
    a time and prove its reader: `session.secret` (old cookie refused, new
    sign-in works), `controller.token` (a workspace starts and stops),
    `dex-client.secret` (Dex sign-in works), `lti-tool-key.pem` (`/lti/jwks`
    `kid` changed; mock LMS launch works after it re-reads), `events-token`
    (a cached `docker pull` records its event). `second-factor.key` refused.
  - Full smoke and security test after rotation.
- **Final round, T15.** Roll back, deploy the epic head, image build, full
  smoke and security test; after the merge, refresh "ready" to main.

---

## D. Choices left open, with the conservative reading

1. **#2646 "list through incus exec".** The ruling says the list runs
   through exec too. It already runs on the host's `/proc`, which ADR 0037
   chose over exec because exec output is forgeable. Recommend: keep the
   host read and only drop the agent's protected set. Confirm.
2. **#2646 start-time health check**: not moved (A.1). Confirm.
3. **#2646 ADR**: new ADR 0087, with "Amended by" lines in 0009 and 0037.
4. **#2646 stop transport**: request row plus worker, API waits up to 15 s,
   keeps the API without the controller token. Alternative (give the API a
   controller client) rejected: it reverses ADR 0037's reason.
5. **#2707**: drop the membership, keep the link, audit in the link row;
   not refuse the whole link.
6. **#2690 carry-over timing**: carry-over before setup; LDAP sign-in is
   refused in between. Alternative: a pending carry-over that setup applies,
   which adds state for a minutes-long window. Recommend the simple order,
   stated in the form and the runbook.
7. **#2690 removed accounts**: tombstone `upstream_issuer = 'removed'`, never
   re-enabled; a new-directory person with the same Dex subject is refused
   (they need carry-over instead). No row deletion, workspace kept.
8. **#2624 `revoked_at`**: the ruling lists it but also says revoke deletes
   the row. Recommend no `revoked_at` column (it would always be null); the
   audit row records revocation. Confirm.
9. **#2624 access rules**: students only; browser only; step-up window for
   upload and revoke (keys are secrets, as the AI tab's key is). CSV login
   column = the identifier the account import uses.
10. **#920 audit export**: POST plus a blob save in the browser. A year of
    rows fits in memory at today's size; a streaming save would need a
    one-use download token. Build the blob form.
11. **#920 rotate-secrets with no names**: print the list, rotate nothing.
    Old copies deleted after success.
12. **#915 "effective value in the Workspaces table"**: the table has no CPU
    or memory column today (the proposal assumed it had). Recommend one
    "Network" column showing "200 Mbit/s" or the override, as asked.
    Alternative: show it in the workspace detail instead. Confirm.
13. **#2716 Run now mechanism**: the browser types the checked line into a
    new terminal. Alternative: a new terminal kind that makes the agent build
    the command itself; more contract and agent change for no security gain,
    since the student owns that shell. Terminal opens in the current project.
14. **#2539 shortcut**: `/` outside editable fields only, not Ctrl+K (which
    browsers use).
15. **#920 staff-only gate position**: first in `GATES`, so a student meets
    nothing else (no password change, no statement) while it is on. Workspaces
    keep running.
16. **#920 end every session and upstream sessions**: a single sign-on
    provider's own session may sign people straight back in; the runbook
    says to pair it with staff only or account disables.
17. **#767 dev-libvirt**: code upgraded and validated, never applied; its
    0.8 state is left as is. Deleting the environment is a separate issue if
    wanted.

---

## E. Risks

1. **#767 may exceed a day.** 0.9 is a rewrite; the AppArmor file-disk
   rewrite may still be needed and has to be expressed in 0.9's schema. The
   brief's stop rule applies: leave the issue open with findings. It also
   gates every other VM proof, so start it first and, if it stalls, run
   rounds 1 and 2 on a rollback of the old snapshot.
2. **#920 rotate-secrets touches live services.** A failed setup mid-way can
   leave Dex and the API on different client secrets; the restore-and-rerun
   path must be tested with a failing fake. The registry events-token
   readers are not fully mapped (the config path variable's default was not
   found); the task must trace them before writing the restart list.
   Probably more than a day with the VM proofs.
3. **#2624 provider caps may not be a confirmed hard stop.** OpenAI's docs
   say hard, a user report says notification-only; Anthropic's workspace
   limits are documented unevenly. SPEC.md 10.6 requires a per-key cap. If
   official docs do not confirm a hard stop for a provider, the task stops
   and Todd decides whether that provider is offered.
4. **#915 replug** decides the dialog's wording; a replug also drops the
   student's open connections for a moment. Measured in round 1.
5. **#2646 exec in a hostile container**: the exec may hang or the binary
   may be replaced; the 5 s deadline and host observation bound this, and the
   honest answer is "did not stop". Up to 15 s wait in the API per stop.
6. **#2690 proof without a real LDAP server**: seeded rows prove the guard
   and carry-over, not a real LDAP sign-in afterwards. A real one would need
   an LDAP container on the VM; not planned.
7. **Chain length**: T6 → T7 → T10 serialises three API tasks over shared
   registration files. If the orchestrator accepts non-adjacent inserts in
   `route-policy.ts` and `not-exposed.ts` with merger resolution, T7 and T10
   could run beside T6; the plan keeps the strict rule.
8. **#2539 touches every admin tab** for section ids, so it must run after
   all other admin UI work, and any late UI fix after it risks a conflict.
