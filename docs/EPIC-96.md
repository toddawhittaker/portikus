# Epic 96: Fix batch 96, audit defects and docs

Branch `epic/96-audit-defects`, cut from main 0b3028c1. A fix batch of the
defects and documentation mismatches found by the code audit of
2026-12-11: the ten High findings first, then the Medium defects, then
every documentation finding. The refactors from the same audit are
Epic 97, which runs beside this one. Only T20 (the fold) edits
docs/STATUS.md, SPEC.md section 29 and this plan. A task may edit only the
SPEC.md and doc sentences its own finding names.

The audit file (`REFACTOR-AUDIT.md`) is not in the repository. Each task
prompt quotes its findings in full, with their file and line references.
Finding names below (G-H1, M2, D-M5 and so on) are the audit's.

Machines: L = linux-dev (this host), P = pve1-dev, D = the desktop (WSL).
At most two Playwright runs at once on one machine. Epic 97 shares the
machines, and this epic's tasks start first.

## Rulings

Todd, 2026-12-11 (from the audit):

1. The code is authoritative. Every doc and code mismatch changes the
   doc, except D-Q1 and D-M1, where the code changes.
2. D-Q1: the API waits 3.5 s for the agent's port probe
   (`AGENT_PROBE_TIMEOUT_MS` = 3500). The two admin routes keep their own
   2 s "does the agent answer" timeout under a different name.
3. The roster failure count: SPEC.md changes to match the code.
4. Epics 96 and 97 run staggered: 97 starts now with the tasks whose files
   this epic does not touch, and its remaining tasks start after this epic
   merges.

Orchestrator, 2026-12-11 (within the audit's fixes):

5. H2 and H4 each have a defect and a refactor. Each defect is its own
   test-first task (T9, T2), and the refactor follows as a separate task
   (T10, T3) under the refactoring rules, in this epic, because the files
   would conflict with Epic 97.
6. H2's defect task covers every way image and Docker jobs differ from the
   other root jobs in behaviour: the audit row before the request file,
   the missing lock for Docker, and the missing `sweepTempRequests` call
   for both. Each gets a failing test. T10 then changes no behaviour.
7. H3 is a refactor (types only) and runs here because Todd listed it with
   the High findings. Its proof is that the built `dist` of `packages/db`,
   `apps/worker` and `apps/api` is byte-identical.
8. G-M1: the diff route's reply cap becomes two side limits plus 64 KiB of
   framing. Every other agent reply keeps the 1 MiB cap (SPEC.md 24).
9. Out of this epic: the Low defects and the GPT-only Low items, which are
   filed as GitHub issues when this plan is approved. G-M15 and G-M21 are
   refactors and go to Epic 97 or issues.

## Migrations

None expected. A task that needs one stops and reports.

## Tasks

| Task | Findings | Owner, model | Machine | Files it may touch | Starts after |
|---|---|---|---|---|---|
| T1 Unsaved edits | G-H1, G-H2 | builder, Opus medium | L | `apps/web/src/work/FilePane.tsx`, `WorkArea.tsx`, `store.ts`, `useFileBuffer.ts` and their unit tests; a new e2e spec for closing a pane and a tab with unsaved, failed and conflicted files | none |
| T2 Agent file safety | G-H3, H4 (defect) | builder, Sonnet high | P | `apps/workspace-agent/src/files.ts`, `agent-instructions.ts`, `bounded-read.ts` (adds the no-follow option) and their tests | none |
| T3 One bounded reader | H4 (refactor) | builder, Sonnet high | P | `apps/workspace-agent/src/projects.ts`, `workspace-ignore.ts`, `terminals.ts` (their small-file reads only) and tests | T2, T7, T8 |
| T4 Claude swap after a reset | H1 | builder, Opus medium | L | `apps/workspace-agent/src/chat/session-record.ts`, `chat/core.ts`, `chat/host.ts` (the session id choice only), `chat/core-swap.test.ts` | none |
| T5 Codex start-up and notices | G-M3, G-M5 | builder, Opus medium | P | `apps/workspace-agent/src/chat/codex/host.ts`, `chat/fresh-start.ts`, `chat/codex/fake-app-server.ts` and their tests | none |
| T6 Diff failures | G-M1, G-M2 | builder, Sonnet high | P | `packages/contracts/src/git.ts`, `packages/agent-client/src/index.ts` (the cap only), `apps/workspace-agent/src/beneath.ts`, the agent's diff route, and tests | none |
| T7 Copy failure message | M2 | builder, Sonnet high | P | `apps/workspace-agent/src/projects.ts` (the duplicate path), `projects.test.ts`, the contracts error code, `apps/api/src/workspaces/project-scope.ts` and its test | none |
| T8 Terminal resize during capture | G-M4 | builder, Opus medium | P | `apps/workspace-agent/src/terminals.ts` and its tests | none |
| T9 Image and Docker root jobs | H2 (defect) | builder, Sonnet high | L | `apps/api/src/image/image-jobs.ts`, `apps/api/src/routes/admin-docker.ts` and their tests | none |
| T10 One root job submit | H2 (refactor) | builder, Opus medium | L | `apps/api/src/job-files.ts`, `site/submit.ts`, `site/jobs.ts`, `routes/admin-certificate.ts`, `routes/admin-alerts.ts`, `routes/admin-image.ts`, `image/agents-auto-update.ts`, `image/image-jobs.ts`, `routes/admin-docker.ts` and their tests | T9 |
| T11 Socket close and project retries | G-M6, G-M7 | builder, Opus medium | L | `apps/api/src/routes/ws.ts`, `routes/projects.ts` and their tests; the SPEC.md 7.3 sentence if the join rule needs one | none |
| T12 Port probe wait | D-Q1 | builder, Sonnet high | L | `apps/api/src/agent-client.ts` and test, `routes/admin-health.ts`, `routes/admin-workspaces.ts` (the constant's name); the probe sentences in SPEC.md 14 and BROWSER-HANDLING.md | none |
| T13 Worker limits and idle stop | G-M8, G-M9, G-M10 | builder, Opus medium | P | `apps/worker/src/limits.ts`, `reconcile.ts` (the idle stop only) and their tests; the SPEC.md 6.4 sentence if needed | none |
| T14 JSON column types | H3 | builder, Sonnet high | L | `packages/db/src/schema.ts`, `packages/contracts` (`QuotaConfig.recoveryGiB` optional), `apps/worker/src/lifecycle.ts`, `reconcile.ts` (the quota copy), `apps/api/src/workspaces/workspace-view.ts`, `admin/workspace-summary.ts`, `routes/admin-workspaces.ts`, `routes/workspaces.ts` | T12, T13 |
| T15 Network dialog versions | G-M11 | builder, Sonnet high | D | `apps/web/src/admin/network/NetworkTab.tsx`, `BlockedSitesCard.tsx`, `PortsPart.tsx`, their tests and the network e2e specs | none |
| T16 Small web defects | G-M12, G-M13, G-M14 | builder, Sonnet high | D | `apps/web/src/files/FileTree.tsx`, `admin/agent-usage/usage.css`, the Settings slider class (`settings/controls.tsx`, `settings/settings.css`), their tests and e2e specs | none |
| T17 Tests that cannot fail | M1, G-M20 | tester, Sonnet high | D | `e2e/incident-sessions.spec.ts`, `apps/web/src/admin/users/EndAllSessions.test.tsx`, `e2e/monitor-stop.spec.ts`, `apps/web/src/monitor/MonitorPane.test.tsx` | none |
| T18 Install and deploy | G-M16, G-M17, G-M19, D-M1 | infra, Sonnet high | L | `Makefile` (`deploy-app`), `infra/ansible/roles/lvm/tasks/file.yml`, `roles/registry_cache/tasks/main.yml`, `scripts/build-deb.sh`, `packaging/debian/templates` (the Cloudflare prompt), the INSTALL.md:225 sentence | none |
| T19 CI rule and shard timings | G-M18 with the shard finding, D-M17 | builder, Sonnet high | L | `.github/workflows/ci.yml` (the change classifier only), `scripts/e2e-shard-list.mjs` (accept `1.5m` and any project name), `scripts/e2e-shard-list.test.ts`, `e2e/shard-timings.json` (refreshed from the latest epic push run), `docs/WORKFLOW.md` (the CI rule sentence and the comment-history check) | none |
| D1 SPEC.md | D-H2 (20.1), D-M2 to D-M10, the SPEC.md Low items, the roster ruling, SPEC.md:445 from D-M13 | builder, Sonnet high | D | `docs/SPEC.md`, except sections 6.4, 7.3, 14 and 29 | none |
| D2 Architecture docs and ADRs | D-H2 (ADR 0051), D-M11 to D-M14, the BROWSER-HANDLING part of D-M15, the architecture Low items | builder, Sonnet high | D | `docs/adr/`, `docs/STACK.md` (not section 2), `docs/OVERVIEW.md`, `docs/BROWSER-HANDLING.md` (not the probe sentences) | none |
| D3 Operator docs | D-H1, the INSTALL part of D-M15, D-M16, D-M18, the operator Low items | builder, Sonnet high | D | `docs/OPERATIONS.md`, `docs/INSTALL.md` (not :225), `docs/CAPACITY.md`, `infra/README.md` | none |
| D4 Guides and Help | D-H3, D-M19 to D-M26, the guide and Help Low items | builder, Sonnet high | P | `docs/STUDENT-GUIDE.md`, `docs/INSTRUCTOR-GUIDE.md`, `docs/ADMIN-GUIDE.md`, `apps/web/src/help/content/`, the Help e2e specs | none |
| R Rehearsal smoke | all server changes | infra, Sonnet high | L | none; reports results | T2 to T14, T18; and the rehearsal VM is free |
| T20 Fold | all | orchestrator | L | `docs/STATUS.md`, SPEC.md section 29 and lasting rules; deletes this plan | every other task, the fix round, R |

Start order, since the machines cannot run every task at once: the High
tasks (T1, T2, T4, T9, and T12 and T13, which T14 waits on) and the four docs
tasks first, then the rest in table order as slots free.

R: `make rehearsal-hold`, `make rehearsal-rollback`, `make deploy-app`
with the epic head (which T18 makes fail loudly), `make
rehearsal-oidc-mock`, the full smoke with the kept sign-in file, `make
security-test`, and a check that the installed package holds no
`test-support`, `test-fixtures` or `migrate-testing.js` files. `make
rehearsal-release` at the end, also after a failure. No clean install:
nothing here changes install, upgrade or migrations.

Reviews, on a read-only worktree once the High tasks have landed:
code-reviewer over the epic head and the repo's dead code;
security-reviewer, because the epic touches file writes, student-file
reads, root jobs, the workspace socket and an agent reply cap (SPEC.md 24);
a11y-reviewer for T1, T15, T16 and D4 (G-M13 is a focus failure).
