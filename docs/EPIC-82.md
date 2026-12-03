# Epic 82: second audit fix batch

Fix batch from the code audit of 2 December 2026 (`docs/AUDIT-20261202.md` on
branch `audit/20261202`). Epic 81 took the audit's ten defects and twelve
refactorings. This epic takes the issues the audit filed and Epic 81 left
open, plus three issues the Epic 81 reviews filed. Branch
`epic/82-audit-batch-2`, cut from main `c494be04`.

This is a fix batch, so there is no architect pass. Every task follows the
shared rules at the end of this file. Tasks marked "refactor" also follow the
refactoring rules in the `refactor-audit` skill: pin the behaviour first,
change no behaviour, and stop on any wrong behaviour found.

## Issues in this batch

| Issue | Kind | Task |
|---|---|---|
| #2306 Type scale into Tailwind | refactor, visible 1px | W5 |
| #2307 Meter level prop | refactor | W1 |
| #2308 Split SettingsDialog.tsx | refactor | W2 |
| #2309 Recovery checked-claim helper | refactor | A3 |
| #2310 Split routes/preview.ts | refactor | A4 |
| #2311 WebSocket backpressure helper | refactor | K3 |
| #2312 Root job request-queue module | refactor, security | P2 |
| #2313 Truncate every test table | test code | A5 |
| #2314 API test world and skip guard | test code | A5 |
| #2315 Shared e2e admin navigation | test code | E1 |
| #2316 Multi-file delete or move retry | bug | W3 |
| #2317 Close-tab warning counts ended terminals | bug | W3 |
| #2318 Preview redirect with query, no path | bug | I3 |
| #2319 Stale e2e shard timings, WebGL untimed | bug | I1 (regex), E3 (refresh) |
| #2320 Claude login check fails on linux-dev | bug | C3 |
| #2321 Shipped backup `--check-state` | bug | I2 |
| #2322 Start during stop fails on "Invalid PID -1" | bug | K1 |
| #2323 Claude session-record writes out of order | bug | C2 |
| #2324 Small chat cleanups | refactor | C1 (web), C2 (agent) |
| #2325 Small web cleanups | refactor | W2 (limits), W3 (diff tabs), W4 (rest) |
| #2326 Small API and package cleanups | refactor | A1, A2 |
| #2327 Small worker, controller, agent cleanups | refactor | K1, K2, K3 |
| #2328 Small packaging cleanups | refactor | P1 |
| #2329 Small test-code cleanups | test code | E1, E2 |
| #2330 Visible unifications (all seven ruled yes) | visible | W4, W5, P1, I3 |
| #2333 One session-minting helper | test code | I3 |
| #2334 Small infra, Makefile and CI cleanups | refactor | I1, I2, P2 |
| #2335 systemd hardening baseline | security | P3 |
| #2363 Focus lost when a chat picker unmounts | bug, a11y | C1 |
| #2364 claude-real.test.ts and claude.ai connectors | bug | C3 |
| #2365 Security suite checks `/edge/*` | test | I3 |
| #2369 Scheduled rehearsal failed | verify only | orchestrator |

#2369 failed at `make rehearsal-up` on release 18f04575, before #2338 pinned
the dated Debian image. The orchestrator closes it once a scheduled
rehearsal on main passes; no task changes code for it.

The #2329 item "split the fake agent's `registerChatRoutes`" was already done
by Epic 81 T4 (the file is now 316 lines). The fold ticks it off.

## Rulings (Todd, 2026-12-03)

- **#2330, all seven items are built.** Text sizes follow the design scale
  (MoveDialog and the confirm dialog drop to 13px), the admin stat label moves
  from 11px to `--text-xs`, the preview action buttons become `<Button
  size="sm" variant="secondary">`, and the Docker seed card's success colour
  matches the image and certificate panels (quiet-ok). `portikus status` lists
  its units from the shipped unit files, `postinst` prints the unit and a
  journalctl hint when a restart fails, and the retired pilot's names go: the
  rehearsal VM becomes the Makefile's default target, the pilot guards become
  "live server" guards, and the smoke test's restart guard becomes a positive
  check against the rehearsal VM address.
- **#2312.** The shared module accepts a request file only when it is a
  regular file, owned by the API user, with a single link. It skips
  directories, and every job keeps a "taken" set. security-reviewer checks
  this rule against each job's callers before P2 writes code.
- **#2335 is in this batch.** security-reviewer reviews the baseline, and the
  rehearsal VM runs the full smoke and security suites with it.
- **#2329 coverage.** The three test doubles (`packages/auth/src/testing/**`
  apart from `mock-oidc-main.ts`, `apps/api/src/ai/fake-model.ts`,
  `apps/web/src/test-utils.tsx`) are named in the coverage exclusions; nothing
  moves. If a floor would then fail, the task stops and the orchestrator asks
  Todd; no floor is lowered.

## Orchestrator rulings

- **#2326, create's 500 becomes 503.** When the workspace agent cannot be
  reached while listing directories, the route answers 503 (agent unavailable)
  instead of 500. 503 is what every other agent-unreachable path answers. The
  PR names the change.
- **#2327, recovery storage.** The API's raw sum and the worker's
  block-rounded sizes stay as they are. K2 adds a comment at the worker's rule
  naming the difference, and the fold records it as a STATUS open item.
- **#2334, pilot-era cleanup tasks.** The orchestrator reads the lab VM's apt
  history (read only) and passes the install dates to I2. I2 deletes a
  one-time task only when the lab VM was installed after it.
- **#2324 and #2325 are split by package**, so no two tasks share a file.

## Tasks

Machines: linux-dev (62 GB, 4 task slots, owns the rehearsal VM), Todd-Desktop-2
WSL (23 GB, 2 slots, 1 Playwright run), pve1-dev (48 GB, no swap, 3 slots). A
task starts as soon as everything in its "starts after" column has merged,
cut from the epic head at that moment.

| Task | What | Owner, model | Machine | Files it may touch | Closes | Starts after |
|---|---|---|---|---|---|---|
| W1 | Meter `level` prop; full-state styles into the UI package | ui-designer, Sonnet high | Desktop | `packages/ui` Meter component, `primitives.css` and tests; `apps/web/src/app.css` meter rules; `shell/StorageMeters.tsx`, `shell/StatusBar.tsx`, `agents/AgentMeter.tsx` and tests; `chat/pickers.css` (the `-moz` meter rule only); `e2e/storage-warnings.spec.ts` | #2307 | none |
| W2 | Split the settings dialog; settings limits from contracts | builder, Sonnet high | pve1 | `apps/web/src/settings/SettingsDialog.tsx`, new `PreferencesPane.tsx` and `useSettingsSaves.ts`, their tests; `packages/contracts/src/settings.ts` (export the ranges) | #2308, #2325 (limits item) | none |
| W3 | File tree partial-failure retry; close-tab count; dead diff-tab branches | builder, Sonnet high | linux-dev | `apps/web/src/files/FileTree.tsx`, `work/WorkArea.tsx`, `work/TerminalGroup.tsx`, their tests; a new or existing file-tree and tab e2e spec | #2316, #2317, #2325 (diff item) | none |
| W4 | Web cleanups; stat label; preview buttons; seed card colour | ui-designer, Sonnet high | Desktop | `admin/admin-frame.css`, `admin/AdminPage.tsx` (comments), `AdminPage.test.tsx` (test name), `console.css`, `header.css`, `help.css`; `second-factor/passkey.ts`, `settings/apiKeyQueries.ts`, `link/queries.ts`; `DexUserDialogs.tsx`, `Invitations.tsx`, `settings/ChangePasswordForm.tsx`, `admin/audit/AuditTab.tsx`, `LogsTab.tsx` and the shared focus helper; `packages/ui/src/overlays/dialog.tsx`; `preview/PreviewLeaf.tsx`, `preview/preview.css`; `admin/docker/SeedCard.tsx`; their tests and e2e specs | #2325 (rest), #2330 (stat label, preview buttons, seed card) | none |
| W5 | Type scale into Tailwind; replace hard-coded sizes | ui-designer, Opus medium | linux-dev | `packages/ui/src/theme.css`; any `apps/web` or `packages/ui` TSX or CSS file with a `text-[Npx]` class or a raw px `font-size` equal to a token; a new unit test of the generated CSS | #2306, #2330 (text sizes) | W1, W2, W3, W4, C1 |
| C1 | Chat web cleanups; picker focus; shell-command hint | builder, Opus medium | Desktop | `apps/web/src/chat/chat.css`, `ToolBlock.tsx`, `MessageList.tsx`, `toolView.ts`, `ChatView.tsx`, `ContextMeter.tsx`, `cacheCold.ts`, `restartEstimate.ts`, `ComposerPickers.tsx`, `Composer.tsx`, their tests, chat e2e specs | #2324 (web items), #2363 | none |
| C2 | Chat host cleanups; one ordered session-record writer | builder, Sonnet high | pve1 | `apps/workspace-agent/src/chat/core.ts`, `host.ts`, `codex/host.ts`, `shell-command.ts`, `claude-adapter.ts`, `codex/title.ts`, the Codex mapper, new `chat/tool-rows.ts`, `session-record.ts`, their tests; `packages/contracts/src/chat.ts` (the misplaced comment only) | #2323, #2324 (agent items) | none |
| C3 | Dev-machine-only test failures | debugger, Opus medium | linux-dev | `apps/workspace-agent/src/chat/claude-real.test.ts`, `infra/tests/claude-login-test.sh` | #2364, #2320 | none |
| A1 | Agent client: one error helper, checked replies, `projectUrl`, port params | builder, Sonnet high | pve1 | `packages/agent-client/src/index.ts`, `apps/api/src/agent-client.ts`, `routes/projects.ts` (the `listDirectories` catch only), `project-scope.ts`, `apps/workspace-agent/src/listening-route.ts`, their tests | #2326 (agent-client items) | none |
| A2 | API cleanups: anonymous routes, settings row type, params, Dex sign-in logging, LTI issuer and page shell, recovery-code docs | builder, Sonnet high | pve1 | `apps/api/src/rate-limit.ts`, `routes/admin.ts`, `http.ts` and the route files that redeclare its params (not `preview.ts`, `recovery.ts`, `projects.ts`), `packages/db/src/schema.ts` (header comment, `updated_at`), `packages/auth/src/oidc.ts`, `routes/auth.ts`, the LTI files (`links.ts`, `users-query.ts`, `lti.ts`, `lti-deep-link.ts`, `roster.ts`, `lti/deep-link.ts`), `docs/SPEC.md` 24.13, `docs/adr/0048*`, their tests | #2326 (rest) | none |
| A3 | One checked-claim helper for recovery create and restore | builder, Opus medium | pve1 | `apps/api/src/routes/recovery.ts`, `workspaces/long-operation.ts`, their tests | #2309 | none |
| A4 | Split preview routes by origin | builder, Sonnet high | pve1 | `apps/api/src/routes/preview.ts`, new `routes/preview-edge.ts`, `server.ts` (wiring only), their tests | #2310 | none |
| A5 | Truncate every table; `dbTest`, `dbDescribe`, `useApiWorld` | tester, Sonnet high | pve1 | `packages/db/src/testing.ts`, `apps/api/src/testing/test-support.ts`, and the API and package test files that repeat the setup or the skip guard | #2313, #2314 | A1, A2, A3, A4, K2 |
| K1 | Controller: one `forceStop`; `instanceRoute` helper; quota message | builder, Opus medium | pve1 | `apps/workspace-controller/src/**` | #2322, #2327 (controller items) | none |
| K2 | Worker cleanups | builder, Sonnet high | pve1 | `apps/worker/src/**`; `packages/contracts` (shared constants only) | #2327 (worker items) | none |
| K3 | Workspace agent: one backpressure helper; shared fs helpers | builder, Sonnet high | pve1 | `apps/workspace-agent/src/**` except the files C2 and A1 own; new `backpressure.ts` and `fs-helpers.ts` | #2311, #2327 (agent items) | C2, A1 |
| I1 | CI and image cleanups; shard regex | infra, Sonnet high | linux-dev | `.github/workflows/ci.yml`, `release.yml`, `infra/tests/standin-proxy.sh`, `infra/image/portikus.yaml`, the cloud-init `user-data.yml` comment, `scripts/e2e-shard-list.mjs` and its test | #2334 (CI items), #2319 (regex) | none |
| I2 | Ansible, Incus and backup cleanups; backup `--check-state` | infra, Opus medium | linux-dev | `infra/ansible/**` except `caddy/templates/Caddyfile.j2`; `infra/incus/workspace.sh`; `infra/host/backup.sh`, the restore scripts, `portikus-backup-lib.sh`; the backup systemd units (limits only); the Makefile `backup` target; their tests | #2321, #2334 (rest except registry-job ports) | none |
| I3 | Preview redirect; `/edge/*` security check; session-minting helper; retire the pilot names | infra, Opus medium | linux-dev | `infra/ansible/roles/caddy/templates/Caddyfile.j2`, `infra/tests/caddy-preview-test.sh`, `infra/tests/security/**`, `infra/tests/smoke/**`, `infra/tests/load-test.sh`, `infra/tests/lib.sh`, the Makefile (target defaults and guards), `restore.sh` (`PILOT_NAME`) | #2318, #2365, #2333, #2330 (pilot names) | I2 |
| P1 | Packaging cleanups; `portikus status`; `postinst` restart messages | infra, Sonnet high | linux-dev | `packaging/debian/config`, `postinst`, `settings-keys-test.sh`, `scripts/build-deb.sh`, `packaging/bin/portikus`, `infra/ansible/roles/registry_cache/defaults/main.yml` (read by the new check only), their tests | #2328, #2330 (status, postinst) | none |
| P2 | Shared root-job request queue | security-reviewer (rule check), then infra, Opus medium | linux-dev | `packaging/certificate/certificate-job`, `image/image-job`, `alerts/alerts-job`, `registry/registry-job` (and its port duplication), `site/site_common.py`, `site/site_queue.py`, new `portikus_rootjob.py`, `packaging/nfpm.yaml`, the six unittest suites | #2312, #2334 (registry-job ports) | none |
| P3 | systemd hardening baseline and its check | infra, Opus medium | linux-dev | `packaging/systemd/**`, the new drop-in, `packaging/nfpm.yaml`, a new packaging test | #2335 | I2, P2 |
| E1 | Shared e2e admin navigation and run constants; coverage exclusions | tester, Sonnet high | Desktop | `e2e/helpers.ts`, `e2e/ports.ts`, new `e2e/fake-host-files.ts`, `playwright.config.ts`, `with-run-database.mjs`, `e2e/environment.setup.ts`, `backup-channel.ts`, the specs with local admin navigation or copied constants, `vitest.config.ts` | #2315, #2329 (constants, comment, coverage) | W1, W2, W3, W4, C1 |
| E2 | Browser-timer sleeps to `page.clock` | tester, Opus medium | Desktop | `e2e/**/*.spec.ts` | #2329 (sleeps) | E1, W5 |
| E3 | Refresh e2e shard timings | tester, Sonnet high | linux-dev | `e2e/shard-timings.json` | #2319 | E2, I1 |
| R | Rehearsal VM full smoke on the epic head | infra, Opus medium | linux-dev | none (reports failures; fixes go back to the owning task) | | I1, I2, I3, P1, P2, P3 |
| F | Fold | orchestrator | | `docs/STATUS.md`, `docs/SPEC.md`, this plan (deleted) | | all |

Waves, only as a way to read the table:

- **Wave 1:** W1, W2, W3, W4, C1, C2, C3, A1, A2, A3, A4, K1, K2, I1, I2, P1, P2.
- **Wave 2:** W5, E1, K3, A5, I3, P3.
- **Wave 3:** E2, R.
- **Wave 4:** E3, then the fold.

Machine queues, first started first: linux-dev I1, I2, P1, W3, then C3, P2,
I3, P3, W5, R, E3. Desktop W1, C1, then W4, E1, E2. pve1 C2, A1, A2, then
A3, A4, K1, K2, K3, A5.

## What proves each change

| Task | Proof |
|---|---|
| W1 | A new Meter test for each level; the StorageMeters and StatusBar tests and `e2e/storage-warnings.spec.ts` unchanged; screenshots of every meter, both themes, identical pixels. |
| W2 | `SettingsDialog.test.tsx` (ordered saves, rollback, toast after close, read-aloud) and the settings e2e spec unchanged. |
| W3 | Failing tests first: the second DELETE fails, confirming again sends b and c; a split tab with an ended shell says "2 terminals". An e2e test for each. |
| W4 | Pixel-identical screenshots for the CSS merges; a focus test for each form moved to the shared helper; visible changes (stat label, preview buttons, seed card) screenshotted before and after. |
| W5 | First a unit test that reads the generated CSS and expects `.text-sm` at 13px. The doc-image captures before and after; only MoveDialog and the confirm dialog may differ. |
| C1 | Computed-style pin for the steps list before and after; a render-count test for the composer; a ComposerPickers test that unmounts Version with its menu open and expects focus on Model; the hint test for a shell command with Chat options open; the chat e2e specs. |
| C2 | Pin the attach order before `writeState`; a session-record test with a slow first write; the core, host and Codex host tests unchanged. |
| C3 | The real-CLI test passes on linux-dev, the desktop and pve1 with connectors present, and still skips without a CLI; `claude-login-test.sh` passes on linux-dev and in CI. |
| A1 | An agent error keeps its HTTP status; `80abc` is refused as a port; the 500 to 503 change has a test and is named in the PR. |
| A2 | `ANONYMOUS_ROUTES` matches today's list in a test; a Dex failure logs only the error code and name (a test that no token or code is logged); the LTI CSP strings pinned before the move. |
| A3 | `recovery.test.ts`, `long-operation.test.ts`, plus a pin that a repeat during a throwing check gets a 500 and leaves the slot free. |
| A4 | `preview.test.ts`, `preview/threat-model.test.ts` and the authorization matrices unchanged. |
| A5 | Per-file test names and statuses identical before and after (`vitest --reporter=json`), with and without `TEST_DATABASE_URL`; a db test that truncate leaves every table empty or at its seed value; coverage at or above the floors. |
| K1 | Failing test first: a start whose force stop answers "Invalid PID -1" and then reads Stopped carries on. `server-deadline.test.ts` and the route tests unchanged. |
| K2 | `backups.test.ts` asserts the row's state instead of the return value; the recovery, health and guard tests unchanged. |
| K3 | The terminals and checks-route backpressure tests unchanged, plus a new pin for the chat route. |
| I1 | `make infra-check`; a case in `e2e-shard-list.test.ts` for the WebGL project; CI on the PR. Report whether CI's Chromium has WebGL. |
| I2 | Rendered files identical before and after for the port and limit moves; `backup-scope-test.sh`, `backup-local-test.sh`; `make backup CHECK_STATE=1` in R. |
| I3 | A `/redirect-query` and a fragment case in `caddy-preview-test.sh`, verified on the host; `cleanup-scope-test.sh`, `security-cleanup-scope-test.sh`; the new `/edge/*` checks, smoke, security and a small load run in R. |
| P1 | `settings-keys-test.sh` pins the secret list; `make build-deb` listing unchanged apart from intended files; a test that `portikus status` lists every shipped unit. |
| P2 | First pins, per job, for a file owned by another user, a hard link, and a directory with a request name, run against today's code (some now refused, as ruled). Then the six suites, the `make build-deb` listing, `install-test.sh` in R. |
| P3 | `systemd-analyze security --offline` threshold test for every unit; the full smoke and security suites in R. |
| E1 | The same specs with the same test counts; no local `function openDetail` left; coverage report before and after, floors untouched. |
| E2 | Each converted spec passes five times in a row; the total sleep time before and after. |
| E3 | The shard packer reports every spec timed. |
| R | Install, `build-workspace-image`, full smoke with the Dex sign-in file and LTI, `security-test`, `make backup CHECK_STATE=1`, a small load run. No skips. |

## Reviews

- code-reviewer on everything.
- security-reviewer on P2 (the acceptance rule before code, then the code),
  P3, A2 (sign-in logging), A4 and I3.
- a11y-reviewer on C1 (picker focus, the hint), W4 (shared focus helper,
  preview buttons) and W5 (text sizes).

All of them start once waves one and two have mostly landed, as the
`epic-run` skill says.

## Shared rules for task agents

Every task prompt points here. Your prompt adds your task row, your base
commit, and anything particular to the task.

### Setup and process

- In your worktree: `git fetch origin && git reset --hard <base from your
  prompt>`, then `git switch -c task/82-<short-name>`.
- Node: the `.nvmrc` version must be first on PATH. The SessionStart hook does
  this; otherwise use its full path. Run `corepack pnpm install
  --frozen-lockfile`, and use `corepack pnpm` for every pnpm command. A fresh
  worktree needs `corepack pnpm build` before e2e.
- Act as the agent named in your task row: read `.claude/agents/<owner>.md` and
  follow it.
- Database tests need a private, fresh test database named after your task
  (docs/WORKFLOW.md, "Local PostgreSQL for database tests"). Give the container
  a unique name and port, and remove it when you finish.
- `apps/workspace-agent/src/chat/claude-real.test.ts` fails on machines whose
  Claude account has claude.ai connectors until C3 lands (#2364). Ignore only
  that file's failures, and say so in the report.

### Machine load (Todd's rule: nothing may be killed for lack of memory)

- Before any heavy run, check `free -g`. If less than 8 GB is available, wait
  and check again rather than starting it.
- Run at most one Playwright run of your own at a time. Use `--workers 2` or
  fewer for local e2e runs.
- Run long suites in the foreground and wait for them. Never end your turn
  while something of yours still runs in the background. Stop every monitor
  you started before you report.

### Tests and verification

- Tests come first. A bug fix starts with a failing test, designed from the
  SPEC.md invariant. Anything a user can see ships with Playwright tests.
- Verify the way CI does, so the PR goes green on its first run:
  - Merge the current epic head into your branch before opening the PR.
  - Run the unit suite as CI shards it: both shards, with
    `TEST_DATABASE_URL` set.
  - Run `node scripts/check-changed-coverage.mjs` against the epic branch.
    CI's bar is 80% of changed lines.
  - Run every Playwright spec for each page your change touches.
- A failure near your code is yours until it is shown to fail the same way on
  the base without your change. "Passes when run alone" does not prove a flake.
- Before the PR, typecheck, lint and the affected tests must be green. Run
  `make infra-check` for infra or packaging changes. Report each command with
  its counts.

### Refactoring tasks

- The task changes how the code is built, not what it does. These stay exactly
  as they are: public interfaces and HTTP APIs, database schemas, file and
  storage formats, URLs, error messages a caller could depend on, and anything
  a user sees. The rulings above name the only visible changes allowed.
- Pin the behaviour first. Before restructuring code that no test would notice
  breaking, add tests that pass on the code as it is now. Commit them alone,
  then refactor. For a stylesheet or template, the behaviour is the rendered
  pixels: take Playwright screenshots across pages, both themes, widths and
  states before, and require identical pixels after.
- Never weaken, skip or delete a test to get a pass. A test may change only
  when it tested how the code was built, and the report names each one.
- If you find wrong behaviour, leave it as it is and report it.
- Join two pieces only when a change to one would always have to be made to
  the other. Delete code only when you can show nothing reaches it.
- Touch only what the task names. Tick each checklist item you complete in the
  PR body, and name any item you left out and why.
- If the simpler shape needs a change to anything in the first rule, or a
  product decision, stop that part, report it, and finish the rest.

### Scope and pull requests

- Do not edit docs/STATUS.md, this plan, or SPEC.md section 29. Put a proposed
  STATUS line (one sentence on what was delivered, and any new open items) in
  the PR body.
- Never `git add -A`. No attribution lines. Never force-push; merge the epic
  branch in to catch up.
- Open the PR into `epic/82-audit-batch-2`, never into main. Its body holds:
  - `Refs #N` for each issue;
  - the SPEC.md section it serves;
  - how it was verified;
  - the STATUS line.
- Do not merge your PR, and do not wait for it to land. Report as soon as it
  is open.
- Stay inside your listed files, and name any exception in the report.
- Never touch the lab VM or the retired pilot. Only the agent whose prompt
  says so may use the rehearsal VM.
- If a choice is left open, stop and report it rather than guessing.

### Report

Under about 25 lines:
- the PR number and its head commit;
- what was built, and what was left out;
- each test command with its result;
- any file outside your list;
- any choice you stopped on.
