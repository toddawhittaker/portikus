# Epic 81: audit fix batch

Fix batch from the code audit of 2 December 2026 at main `6aa7f22e`. Branch
`epic/81-audit-fixes`, cut from main `6aa7f22e`. This file is the audit document
with its plan; agents read their task row in "Epic 81 plan" below. Plan approved
by Todd on 2026-12-02 as an overnight run.

## How the audit was run

- **Baseline.** With a fresh test database, `make check` passes everything
  except one infrastructure check: `claude auth login prints the paste-code
  URL`. That check fails on linux-dev and passes in CI, and is filed as #2320.
  The unit suite has 852 files and 13,998 tests, all passing. Without a test
  database one unit test fails instead of skipping (D8 below).
- **Map.** Explore listed every area's size, tests, largest files and
  most-changed files. The chat code changes most often: the chat store, the
  chat contract, the agent's chat core and the chat view.
- **Overrides.** A script listed every stylesheet declaration that a later one
  overrides with a different value. There are only 11 across `apps/web` and
  `packages/ui`, so the stylesheets did not grow by appending. The findings
  from that list are minor and are filed as issues.
- **Reviews.** Thirteen read-only reviews on Opus at medium effort ran across
  the three machines: linux-dev, Todd-Desktop-2 and pve1-dev. They covered
  chat, the web app, the API and the shared packages, the worker, controller
  and agent, the infrastructure with the Makefile and CI, packaging and
  scripts, and the test code. Two of them were security reviews of
  everything that takes outside input. Where a reviewer ran out of time, a
  follow-up review covered the files it did not reach.
- **Checks.** The orchestrator read the code behind each major defect and the
  riskiest claims. The marks below say which were confirmed that way. One
  claim was downgraded. The smoke test's guard against restarting the API on
  the live server compares host names, and the lab VM is also named
  `portikus`, so it works today by coincidence. It is listed in #2330.

## Major findings

Each finding falls into one of two piles. A **defect** is wrong behaviour; its
fix changes behaviour, so it is its own task and starts with a failing test.
A **refactoring** changes how the code is built, never what it does. Matters
of taste were dropped.

### Defects

| Id | What goes wrong | Where | Checked |
|---|---|---|---|
| D1 (#2297) | In a Codex chat, a deny reason or plan answer the student types is run as a command. A reason of `/clear` starts a new, empty conversation when the turn ends, and a reason starting with `!` runs a shell command. | `apps/workspace-agent/src/chat/codex/host.ts:560-572` (`deliver`), `:540-542` (after-turn queue) and `:646-650` (`send` parses `!` and `/`); `codex/requests.ts:260` | Confirmed in code |
| D2 (#2298) | Changing a Claude chat's model keeps an effort the new model does not offer. Codex moves the effort to the new model's default. | `apps/workspace-agent/src/chat/host.ts:774-815` against `codex/settings.ts:51-57` | Confirmed in code |
| D3 (#2299) | After `/mcp`, Escape no longer stops a running turn, and Up and Down no longer step through history. The hidden MCP disclosure keeps `aria-expanded="true"`, and the composer finds "a menu is open" by searching the page. | `apps/web/src/chat/Composer.tsx:577-589`, `McpServers.tsx:57-60`, `ComposerPickers.tsx:487-503` | Confirmed in code |
| D4 (#2300) | On the admin Image, Certificate and Health tabs, one failed poll replaces the tab with an error. Open dialogs and drafts are lost, and the tab rebuilds from scratch at the next poll. A failed first fetch of an image job's details also stops its log for good; the certificate page fixed the same bug in commit c1bb9bf8. | `apps/web/src/admin/image/ImageTab.tsx:77`, `certificate/CertificateTab.tsx:57`, `health/HealthTab.tsx:70` (checked with `retry: false` at `api/queryClient.ts:31`); `image/queries.ts:33-42` | Confirmed in code |
| D5 (#2301) | Duplicating a large project can fail with "failed unexpectedly" and keep the wrong name. The copy goes straight into the final folder, so the ten-second project poll discovers it half-copied and takes its slug. | `apps/workspace-agent/src/projects.ts:410-433` (create uses a temporary folder at `:329-345`), `apps/api/src/routes/projects.ts:201-233` and `:688-707` | Read by the security reviewer |
| D6 (#2302) | The installer accepts email addresses that setup's certificate job later refuses, so setup fails minutes into the install. `ops..team@example.edu` is one such address. There are three different email rules, and an address like `o'neil@example.edu` fails the other way. The same drift exists for sign-in settings (#2332): the admin page's site job accepts a Google domain like `school.xn--p1ai` or an admin email with an apostrophe, and setup's Ansible checks then refuse it. | `packaging/debian/config:517-519`, `infra/ansible/roles/caddy/tasks/settings.yml:22`, `packaging/certificate/certificate-job:139-142`, `infra/ansible/roles/dex/tasks/settings.yml:60-86`, `packaging/site/site_values.py` | Confirmed in code; the reviewer ran the patterns |
| D11 (#2331) | Rehearsal and dev VMs download Debian's "latest" cloud image but check it against a checksum pinned on 2026-09-16. Debian's published checksum has since changed, so a new host, or linux-dev after its image cache is cleared, cannot build a rehearsal VM. The nightly rehearsal, `make install-test` and the rebuild exercise all depend on this. | `infra/tofu/environments/dev-libvirt/variables.tf:50-58`, `rehearsal-libvirt/variables.tf:58-64`, `infra/tofu/modules/platform-vm/main.tf:36-69` | Confirmed: today's checksum differs |
| D7 (#2303) | Two infrastructure render tests run in `make infra-check` but have never run in CI. One of them is the only check on the Docker cache ports, the denied address ranges and the host firewall limits. Six packaging test suites run in CI but never in `make check`. CI also skips its infrastructure job for changes to the Makefile, `mk/` and the fonts, which some infrastructure tests read. | `Makefile:207-262` against `.github/workflows/ci.yml:725-928`; `ci.yml:103-136` | Confirmed (both test files appear only in the Makefile) |
| D8 (#2304) | Two test defects. `assistant-setup.spec.ts` deletes the shared fake site store while the site specs run in parallel, so those specs can fail at random. `limits.test.ts` fails instead of skipping when there is no test database, which goes against WORKFLOW.md. | `e2e/assistant-setup.spec.ts:19,47`, `playwright.config.ts:121-155`; `apps/api/src/security/limits.test.ts:233-234` | The second is confirmed by the baseline run |
| D9 (#2305) | A file at a project's root whose name starts with `..`, such as `..notes.md`, counts as outside the project. Search drops its matches and the watcher drops its changes. | `apps/workspace-agent/src/search.ts:319-330`, `watch.ts:36,53,278` | Confirmed in code |
| D10 (#2291) | A file tab opened from a link comes back after it is closed and the page reloads. Its cause is the URL handling that T7 straightens out. | `apps/web/src/work/WorkArea.tsx` | Filed as #2291 |

### Refactorings

| Id | Problem | Simpler shape | Why it ranks high |
|---|---|---|---|
| T1 | Three routes that only Caddy may call (`/preview/authorize`, `/edge/certificate-ask`, `/edge/signin-throttle`) are protected only by a loopback check. Every proxied public request also comes from loopback, so they are safe only because no public Caddy matcher happens to cover them. The list of API paths is also kept by hand in two places, Caddy and the Vite dev proxy, and the two already differ. | An explicit Caddy `respond 404` for `/edge/*` and `/preview/*` on the public site, the check renamed to say what it means, and a test that walks the API's routes and checks each is matched by Caddy's API paths or the loopback-only list. | Security structure (SPEC.md sections 24.7 and 24.10). #2070 adds root paths like `/.well-known/oauth-protected-resource`, which must land in both lists. |
| T2 | The database schema types enum columns (role, coding agent, terminal kind, session method, check state, key scope) as `string` or as copied literals. Readers cast them 15 or more times, and "who counts as staff" is written seven ways, two of them as "anyone who is not a student". | Type the columns with the contract types, keep one `Role` and one `isStaff(role)`, write the SQL as `role in ('administrator','instructor')`, and delete the casts. | Types only, so typecheck proves it. #2070 adds a new kind of caller, and "not a student" would let it through by default. |
| T3 | The workspace agent tests "is this path inside that folder" in six different ways, and two of them are wrong (D9). The two archive-name checks also differ: one accepts an empty name, a NUL byte and a `C:` prefix that the other refuses. | One `inside.ts` with `isInside` and `relativeInside`, used everywhere, and one archive-name rule. | SPEC.md section 24.6 rests on this rule, and the copies have already drifted. |
| T4 | The fake agent used by every Playwright chat test attaches in a different order from the real host and never sends `rules`. It always reports no turn running and starts Claude on the wrong default model. It is also one 760-line closure doing four jobs. | Split it the way `chat-side.ts` was split, follow the real attach order, and pin that order in its tests. | Chat is the most-changed code, and the e2e tests can pass on behaviour a real host does not have. |
| T5 | The fresh-chat growth figures are counted twice: by the host, and again by the browser under other field names and slightly different rules. The fake agent never sends the host's figures, so Playwright tests only the browser's copy, which the host overrides in production. | The browser takes growth only from the host. Delete the browser counter and use the contract's field names. | The rule changed four times on 2026-11-14, and each change had to be made twice. |
| T6 | `Composer.tsx` (868 lines, about 15 state hooks and 12 effects) does five jobs: send tracking, the editor bridge, live announcements, menu keys, and opening picker controls. It finds controls by test id and ARIA attributes, and `ChatView` reaches into it with a CSS selector. That DOM searching is the cause of D3. | Split out `useSendTracking` and `useComposerAnnouncer`. Give the composer a `{focus, fill}` handle for ChatView, and give the pickers an `openKind` prop instead of the test-id lookups. | It is the second most-changed web file, and its build has already caused a defect. |
| T7 | `WorkArea.tsx` (760 lines, the most-changed file in its area) mixes URL intents, terminal placement, deriving the tab strip, a keyboard shortcut and the empty screen. It handles its three URL intents in three different ways, which is the root of #2291. | `work/urlIntents.ts` with one rule (act once the layout loads, then clear the URL), a pure `work/tabItems.ts`, and `useTerminalPlacement`. | Fixing #2291 (D10) is a small change after this. |
| T8 | The admin "Latest job" panel and its polling hook are built three times: Image, Certificate and the Docker seed card. A fix reached one copy and not the other (the second half of D4). | `admin/JobPanel.tsx` with `jobStateTone`, `isActive`, `useJobDetail` and `<JobPanel>`. | The copies have already drifted. |
| T9 | The worker writes the move from running to stopping in four places. The same CASE expression and the same "no connections" query are copied, and the paths have already drifted in the order they do things. Every lifecycle state write (`casUpdate`, 18 call sites) takes an untyped `Record<string, unknown>`. | One `afterMovedToStopping` follow-up, named SQL fragments, and `casUpdate` typed with Kysely's update type. | `reconcile.ts` is the most-changed worker file (46 commits). |
| T10 | Three worker sync loops (quota, limits and egress) are hand copies of one loop: apply the desired value, mark it applied, audit a failure once, then rest. A fourth, smaller copy is in the guard. One copy even carries a `jscpd:ignore` comment that hides it from the duplicate-code check. | One `retry-gate.ts` used by all four, and optionally one applied-value sync used by quota and limits. | A change to the retry or audit rule has to be made four times. |
| T11 | The controller casts 28 Incus API replies to the shape it hopes for and never checks them. A missing alias target, for one, would be written as the workspace's image version, `undefined`. `IncusClient.request` also takes six optional arguments in a row, two of them easily confused timeouts. | Zod schemas for the four or five Incus resources the controller reads, a checked `get`, and an options object for `request`. | Changes in Incus replies travel on in silence today. |
| T12 | The check that a new project slug is valid and unused is written three times: in create, rename and duplicate. | One `claimableSlug()` in `create-project.ts`. | It touches the same routes as D5, so it comes cheaply right after it. |

### Ranking and the cut

Defects come first, because each is wrong behaviour today. Among the
refactorings, the order is:

1. T1 and T2, because security structure and #2070 depend on them.
2. T3 to T7, because they sit in the most-changed code and have already
   caused defects.
3. T8 to T12, because their copies have already drifted.

Six more major findings are real, but each is cut from this batch. Each is a
GitHub issue (see "Deferred major findings"). The batch is already 23 tasks,
and these are either rarely touched or need a decision first.

- The type scale and the Meter levels in the web app. Fixing the type scale
  also changes some text by one pixel, which needs your approval.
- The ordered-save queue in the settings dialog.
- The recovery route's claim protocol, which is written twice.
- Splitting `preview.ts` by trust zone. It overlaps T1's files, so it is
  better taken after T1.
- WebSocket backpressure in the agent, which is built three times.
- The shared module for the root jobs. It needs a security ruling on which
  request-acceptance rule wins.
- Four large mechanical test-code cleanups:
  - the test database's truncate list;
  - 78 API test files that copy one setup;
  - 40 copies of e2e admin navigation;
  - three copies of the infrastructure suites' session SQL.
- A shared systemd hardening baseline. It changes the API's sandbox, so it is not a refactoring.

## Epic 81 plan

Branch `epic/81-audit-fixes`, cut from the current main. This is a fix batch,
so there is no architect pass. T1, D6, D7 and D11 change the Caddy configuration,
the installer, CI or the VM definition, so they need the rehearsal VM, from bootstrap through the
smoke test, before their pull requests. Every task follows the shared rules
file in the `epic-run` skill. The refactoring tasks (T1 to T12) also follow
the refactoring rules in the `refactor-audit` skill: pin the behaviour first,
change no behaviour, and stop on any wrong behaviour found.

### Rulings (approved by Todd, 2026-12-02)

- **D3 and T6.** D3 is the narrow fix: reset `mcpOpen` when the options close,
  and ignore hidden controls. T6 then removes the DOM searching that caused
  it. Each lands with its own tests.
- **D7.** Todd: one list of checks, which both `make infra-check` and the CI job
  call. A script under `infra/tests/` is recommended, so the CI job keeps its
  per-step caching. CI also starts running the two render tests, and `make
  check` starts running the six packaging suites. The last point slows `make
  check`, and nothing it runs is dropped.
- **D6.** Todd: the certificate job's pattern, which is zod's, becomes the one email
  rule. The installer checks it through `python3` when it is present, as
  `is_cidr` does. `o'neil@example.edu` then becomes valid in the installer.
- **T1.** The Caddy deny changes nothing for real traffic, because no public
  path reaches those routes today. It counts as a refactoring that writes down
  a rule that was implied.
- **D11.** Todd: pin a dated Debian image directory and its checksum, set once in the module, and bump the pin when a download fails (no mirror). Todd: D11 lands as its own pull request into main, not through this epic.
- **T4.** Todd: the fake agent follows the real host's attach order; e2e waits that relied on the fake's order change, and the report names each.
- **T5.** `growth` becomes required in the contract only if no workspace host
  older than commit a27e3fff (2026-11-14) can still be attached. Otherwise it
  stays optional, and the browser shows nothing until the host sends it.

### Tasks

| Task | Owner, model | Machine | Files it may touch | Closes | Starts after |
|---|---|---|---|---|---|
| D1 Codex deny reason and plan answer are sent as plain text | builder, Sonnet high | Todd-Desktop-2 | `apps/workspace-agent/src/chat/codex/host.ts`, `codex/requests.ts` and their tests | #2297 | none |
| D2 Claude effort follows the model | builder, Sonnet high | Todd-Desktop-2 | `apps/workspace-agent/src/chat/host.ts`, a shared helper beside `codex/settings.ts` (both drivers call it), their tests | #2298 | D1 (shared Codex settings file) |
| D3 `/mcp` no longer blocks Escape and history | builder, Sonnet high | Todd-Desktop-2 | `apps/web/src/chat/Composer.tsx`, `McpServers.tsx`, `ComposerPickers.tsx`, their tests, a chat e2e spec | #2299 | none |
| D4 Admin tabs keep their data on a failed poll; the image job log keeps polling | builder, Sonnet high | linux-dev | `apps/web/src/admin/image/*`, `admin/certificate/CertificateTab.tsx`, `admin/health/HealthTab.tsx`, their tests | #2300 | none |
| D5 Duplicate a project through a temporary folder | builder, Sonnet high | pve1-dev | `apps/workspace-agent/src/projects.ts` and test, `apps/api/src/routes/projects.ts` duplicate path and test | #2301 | none |
| D6 One email rule in the installer, Ansible and the certificate job; Ansible sign-in checks follow the site job | infra, Opus medium | linux-dev (rehearsal VM) | `packaging/debian/config`, `infra/ansible/roles/caddy/tasks/settings.yml`, `infra/ansible/roles/dex/tasks/settings.yml`, the debconf tests, `infra/tests/dex-render-test.yml` | #2302, #2332 | none |
| D7 One list of infrastructure and packaging checks; CI change detection | infra, Opus medium | linux-dev | `Makefile`, `.github/workflows/ci.yml`, a new `infra/tests/` runner script | #2303 | none |
| D11 Pin a dated Debian cloud image (separate pull request into main, not into this epic) | infra, Opus medium | linux-dev (rehearsal VM) | `infra/tofu/modules/platform-vm/*`, `infra/tofu/environments/*/variables.tf`, the Makefile image cache step if it names the file | #2331 | none |
| D8 Site-store race in e2e; database test skip | tester, Sonnet high | Todd-Desktop-2 | `playwright.config.ts`, `e2e/site-jobs.ts`, `e2e/assistant-setup.spec.ts`, the site specs' locking, `apps/api/src/security/limits.test.ts` | #2304 | none |
| D9 Names starting with `..` stay inside the project | builder, Sonnet high | pve1-dev | `apps/workspace-agent/src/search.ts`, `watch.ts` and their tests | #2305 | none |
| D10 A closed file tab stays closed after a reload | builder, Sonnet high | linux-dev | `apps/web/src/work/*` URL-intent code, `apps/web/src/router.tsx`, `e2e/layout.spec.ts`, `e2e/terminal.spec.ts`, `e2e/terminal-webgl.spec.ts` | #2291 | T7 |
| T1 Edge routes denied in Caddy; one checked list of API paths | infra, Opus medium | linux-dev (rehearsal VM) | `infra/ansible/roles/caddy/templates/Caddyfile.j2`, `infra/tests/caddy-proxy-test.sh`, `apps/api/src/loopback.ts` and its three edge callers (the call lines only), a new API route-list test, a comment in `apps/web/vite.config.ts` | none (refactoring) | D7 (CI file) |
| T2 Enum columns typed; one Role and `isStaff` | builder, Sonnet high | pve1-dev | `packages/db/src/schema.ts`, `packages/auth/src/types.ts`, `packages/contracts` (Role, CodingAgent alias), and the cast sites listed in the findings | none (refactoring) | none |
| T3 One path-containment rule in the workspace agent | builder, Sonnet high | pve1-dev | a new `apps/workspace-agent/src/inside.ts`, `files.ts`, `chat-image.ts`, `tmux.ts`, `broker.ts`, `project-files.ts`, `search.ts`, `watch.ts`, `recovery.ts`, `extract.ts`, their tests | none (refactoring) | D9 |
| T4 The fake agent follows the real host | tester, Opus medium | Todd-Desktop-2 | `apps/api/src/testing/fake-agent/chat*.ts` and tests, the e2e chat specs' attach waits | none (refactoring) | none |
| T5 Fresh-chat growth comes only from the host | builder, Opus medium | Todd-Desktop-2 | `apps/web/src/chat/chatGrowth.ts`, `chatStore.ts`, `apps/workspace-agent/src/chat/core.ts`, `packages/contracts/src/chat.ts`, their tests | none (refactoring) | T4 |
| T6 Composer split; no DOM searching for controls | builder, Opus medium | Todd-Desktop-2 | `apps/web/src/chat/Composer.tsx`, new `composerSending.ts`, `ComposerPickers.tsx`, `ComposerCommandMenu.tsx`, `ChatView.tsx`, their tests | none (refactoring) | D3, T5 (chatStore overlap) |
| T7 WorkArea split | builder, Opus medium | linux-dev | `apps/web/src/work/WorkArea.tsx`, new `urlIntents.ts`, `tabItems.ts`, their tests | none (refactoring) | none |
| T8 One admin job panel | builder, Sonnet high | linux-dev | new `apps/web/src/admin/JobPanel.tsx`, `admin/image/*`, `admin/certificate/*`, `admin/docker/SeedCard.tsx`, their tests | none (refactoring) | D4 |
| T9 One running-to-stopping path; typed `casUpdate` | builder, Opus medium | pve1-dev | `apps/worker/src/reconcile.ts`, `reconcile-drift.ts`, `lifecycle.ts`, their tests | none (refactoring) | none |
| T10 One retry gate for the worker sync loops | builder, Sonnet high | pve1-dev | `apps/worker/src/quota.ts`, `limits.ts`, `egress.ts`, `guard.ts`, a new `retry-gate.ts`, their tests | none (refactoring) | none |
| T11 Checked Incus replies | builder, Opus medium | pve1-dev | `apps/workspace-controller/src/incus.ts`, a new `incus-shapes.ts`, and the files that cast replies (`provider.ts`, `provider-host.ts`, `host.ts`, `instance-usage.ts`, `kept-volumes.ts`, `docker-volume.ts`, `start-setup.ts`, `seed-builder.ts`, `instance-start.ts`, `egress/routes.ts`), their tests | none (refactoring) | none |
| T12 One project slug rule | builder, Sonnet high | pve1-dev | `apps/api/src/workspaces/create-project.ts`, `apps/api/src/routes/projects.ts`, their tests | none (refactoring) | D5 |
| F Fold | orchestrator | linux-dev | `docs/STATUS.md`, SPEC.md lasting rules, delete the plan | all | everything above |

Waves, only as a way to read the table:

- **Wave 1:** D1, D3, D4, D5, D6, D7, D8, D9, D11, T2, T4, T7, T9, T10 and T11.
- **Wave 2:** D2, T1, T3, T5, T8 and T12.
- **Wave 3:** T6 and D10.

Each machine runs three or four tasks at a time.

### What proves each refactoring changed nothing

| Task | Proof |
|---|---|
| T1 | First pin it in `infra/tests/caddy-proxy-test.sh`: a public request to the three edge routes never reaches the API stand-in. The Caddy preview tests and `e2e/security-preview-origin.spec.ts` stay green. Rehearsal VM smoke run. |
| T2 | `pnpm typecheck`, plus the db, auth sessions, api-keys, openapi, assistant, mcp and agent-usage tests, unchanged. |
| T3 | First a unit table for `isInside` (`root`, `root/a`, `root2`, `root/..a`, `root/../x`). Then `security/path-escape.test.ts`, the files, chat-image, tmux, recovery and extract tests, unchanged. |
| T4 | Pin the attach order in `fake-agent/chat.test.ts` with the same sequence `core.test.ts` asserts. Then run the full chat e2e suite to find waits that relied on `settings` coming last. Those waits may change, because they tested the fake's order, and the report names each one. |
| T5 | `restartEstimate.test.ts` and `restartEstimate.table.test.ts` unchanged. Add growth to the fake agent first, so the fresh-chat e2e tests run the real path. Store tests of the browser's own counting are deleted, and named in the report. |
| T6 | `Composer.test.tsx`, `ComposerCommandMenu.test.tsx`, `ComposerPickers.test.tsx`, `ChatView.test.tsx` and the chat e2e specs, unchanged. |
| T7 | First a unit test for `tabItem`: a split tab is named after its focused pane, and it shows the most urgent mark, the ended flag and the dirty dot. Then `WorkArea.test.tsx` and the workspace and tab e2e specs, unchanged. |
| T8 | The Image, Certificate and SeedCard tests, which pin the `image-job-*`, `cert-job-*` and `docker-seed-*` test ids, unchanged. The D4 tests come first. |
| T9 | `reconcile.test.ts` (3011 lines), `recovery.test.ts` and `backups.test.ts` unchanged, plus `pnpm typecheck`. |
| T10 | First, for each loop, a pin: a second failure of the same value inside the retry window makes no call and writes no audit row. Then the quota, limits, egress and guard tests, unchanged. |
| T11 | The provider, host, processes and incus tests against `incus-test-http.ts`, unchanged, plus a pin: an alias reply with no `target` fails with `OPERATION_FAILED`. |
| T12 | First pins for rename and duplicate with an empty slug and a taken slug. Then the project route tests, unchanged. |

### Reviews

- code-reviewer on everything.
- security-reviewer on T1, T2, T3, D5 and D6.
- a11y-reviewer on D3 and T6, the composer's keyboard behaviour.

All of them start once the first large share of tasks has landed, as the
`epic-run` skill says.

## Deferred major findings (GitHub issues)

| Issue | Finding |
|---|---|
| #2306 | The type scale is not mapped into Tailwind, so about 250 font sizes are hard-coded. Part of the fix needs a ruling, because some text moves by one pixel. |
| #2307 | Meter's level classes are mapped at each call site, and its full state is styled in the app instead of the UI package. |
| #2308 | The settings dialog's save queue and its growing Preferences switch. |
| #2309 | The recovery create and restore claim protocol is written twice. |
| #2310 | `preview.ts` mixes the main-origin routes and the preview-host edge routes. Best taken after T1. |
| #2311 | WebSocket backpressure is built three times in the workspace agent. |
| #2312 | The root jobs' request-queue code is copied five times, with drifted acceptance rules. It needs a security ruling first. |
| #2313 | The test database's truncate is a hand-kept list that misses tables. |
| #2314 | About 78 API test files copy the same setup, and the skip guard is written four ways. |
| #2315 | E2E admin navigation is written about 40 ways. |
| #2333 | The smoke, security and load suites each mint test sessions with their own copy of the same SQL. |
| #2335 | Each systemd unit writes its own hardening, and the internet-facing API has the least. This changes behaviour, so it needs a security review. |

## Smaller findings (GitHub issues)

Small defects, each its own `bug` issue:

- **#2316:** a multi-file delete or move that fails part-way cannot be retried.
- **#2317:** the close-tab warning counts terminals that have already ended.
- **#2318:** the preview redirect rewrite misses a Location with a query but no path.
- **#2319:** the e2e shard timings are stale, and the WebGL project cannot be timed. It also asks whether CI has WebGL at all.
- **#2320:** the infrastructure check for the `claude auth login` paste-code URL fails on linux-dev.
- **#2321:** the installed backup script's `--check-state` sources a test library that is not shipped.
- **#2322:** a start retried while the instance is still stopping can fail on Incus "Invalid PID -1". This is inferred and not reproduced.
- **#2323:** the Claude chat's session-record writes are not kept in order.

Small refactorings, grouped by area as `enhancement` checklists:

- **#2324:** chat;
- **#2325:** the web app;
- **#2326:** the API and shared packages;
- **#2327:** the worker, controller and workspace agent;
- **#2328:** packaging and build scripts;
- **#2329:** test code;
- **#2334:** infrastructure, the Makefile and CI.

Changes users or operators would see, which need your ruling: **#2330**.

## Shared rules for task agents

Every task prompt points here. Your prompt adds your task row, your base
commit, and anything particular to the task.

### Setup and process

- In your worktree: `git fetch origin && git reset --hard <base from your
  prompt>`, then `git switch -c task/81-<short-name>`.
- Node: the `.nvmrc` version must be first on PATH. The SessionStart hook does
  this; otherwise use its full path. Run `corepack pnpm install
  --frozen-lockfile`, and use `corepack pnpm` for every pnpm command. A fresh
  worktree needs `corepack pnpm build` before e2e.
- Act as the agent named in your task row: read `.claude/agents/<owner>.md` and
  follow it.
- Database tests need a private, fresh test database named after your task
  (docs/WORKFLOW.md, "Local PostgreSQL for database tests"). Give the container
  a unique name and port, and remove it when you finish.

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

### Refactoring tasks (T1 to T12)

- The task changes how the code is built, not what it does. These stay exactly
  as they are: public interfaces and HTTP APIs, database schemas, file and
  storage formats, URLs, error messages a caller could depend on, and anything
  a user sees.
- Pin the behaviour first. If your task row says an earlier task pinned it,
  start from that task's head. Otherwise, before restructuring code that no
  test would notice breaking, add tests that pass on the code as it is now.
  Commit them alone, then refactor. For a stylesheet or template, the
  behaviour is the rendered pixels: take Playwright screenshots across pages,
  both themes, widths and states before, and require identical pixels after.
- Never weaken, skip or delete a test to get a pass. A test may change only
  when it tested how the code was built, and the report names each one.
- If you find wrong behaviour, leave it as it is and report it.
- Join two pieces only when a change to one would always have to be made to
  the other. Delete code only when you can show nothing reaches it.
- Touch only what the task names.
- If the simpler shape needs a change to anything in the first rule, or a
  product decision, stop that part, report it, and finish the rest.
- If the problem grew by accident, propose the lint check that would have
  caught it.

### Scope and pull requests

- Do not edit docs/STATUS.md, this plan, or SPEC.md section 29. Put a proposed
  STATUS line (one sentence on what was delivered, and any new open items) in
  the PR body.
- Never `git add -A`. No attribution lines. Never force-push; merge the epic
  branch in to catch up.
- Open the PR into `epic/81-audit-fixes`, never into main (D11 is the one
  exception and its prompt says so). Its body holds:
  - `Refs #N`;
  - the SPEC.md section it serves;
  - how it was verified;
  - the STATUS line.
- Do not merge your PR, and do not wait for it to land. Report as soon as it
  is open.
- Stay inside your listed files, and name any exception in the report.
- Never touch the lab VM (10.20.30.30) or the retired pilot. Only the agent
  whose prompt says so may use the rehearsal VM.
- If a choice is left open, stop and report it rather than guessing.

### Report

Under about 25 lines:
- the PR number and its head commit;
- what was built, and what was left out;
- each test command with its result;
- any file outside your list;
- any choice you stopped on.
