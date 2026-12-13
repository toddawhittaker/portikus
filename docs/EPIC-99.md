# Epic 99: Fix batch 99, the audit refactors and three new defects

Branch `epic/99-audit-refactors`, cut from main 73741936. This batch does
the refactors that the code audit of 2026-12-11 left open (#2925 to
#2934). It also fixes three defects found since then: the "Old image" tag
lags a rebuild (#3023), a smoke check fails after a rollback (#3022), and
keys typed while a terminal reconnects are lost (#3019). Only T11, the
fold, edits docs/STATUS.md, SPEC.md section 29 and this plan.

Most refactor items come from the second audit and have no file
references. Each task's agent finds the code from the issue's
description. If an item turns out to live in another task's files, the
agent stops and reports it, and the orchestrator assigns it.

A refactor changes no behaviour, so the agent pins today's behaviour
with a test before moving code. The four items that do change behaviour
(rulings 1 to 4) are test-first fixes, each in its own commit. A change
a student or administrator can see also gets a Playwright test.

Machines: L = linux-dev (this host), P = pve1-dev, D = the desktop
(WSL). At most two Playwright runs at once on one machine.

## Rulings

Todd, 2026-12-12:

1. #2926: the merged "is this process gone" check counts a zombie
   (state Z in `/proc`) as gone. The parsers are merged first with
   today's behaviour pinned. Then the zombie change follows in its own
   commit, starting with a failing test that uses a real zombie.
2. #2927: `projectPath()` refuses a plain file under `~/projects` with
   the existing `PROJECT_NOT_FOUND`, with no new error code. Each of the
   six routes gets a test.
3. #2928: all six primary buttons, Live help included, move to
   `buttonClass("primary", "lg")`, and `PickControl` moves to
   `<IconButton aria-disabled>`. No screenshot approval is needed.
4. #2932: the controller's GET /egress-policy reads `applied.json` with
   the worker's strict Zod reader. A damaged file returns `null` and
   logs a warning without the file's contents. Before changing it, T5
   checks what the worker does when the answer is `null`. If `null`
   would leave a workspace with no policy applied, T5 stops and reports
   back instead of changing the route.
5. #2933: T7 splits `Composer` only where a piece clearly stands on its
   own, such as an attachment hook. The chat browser tests stay
   unchanged and must pass. Otherwise T7 leaves it and says why.
6. The test cleanups (#3015) are not in this epic. They become Epic 100,
   which starts after this one merges.

Orchestrator, 2026-12-12:

7. The tasks are split by directory, not by issue, so that no two agents
   edit the same files. #2932's shared patterns (the workspace name, the
   terminal size range, the Git object id, "does this user teach", the
   guard settings projection) have copies in `apps/api` and
   `apps/workspace-agent`. So T5 starts after T1, T2 and T4 have landed,
   and it may edit those copies wherever they are.
8. #2933's "socket retry policies" item touches the terminal's socket
   code, so T7 starts after T6 has landed.
9. #3022: the smoke check waits for the registry cache to write a fresh
   status file before it judges freshness, with a limit on the wait, and
   fails as it does today if no fresh write comes. The rollback step is
   not changed.
10. #2925's background timer item stays out, because Epic 97 T14 already
    covers it. #2932's egress state reads are covered by ruling 4.
11. T10 changes `packaging/`, so the VM run starts with a clean
    `make install-test KEEP_VM=1`, then runs the smoke and security
    suites, then `make rehearsal-snapshot`. If #2929's shellcheck fixes
    change a script in the image, the run rebuilds the image first. The
    run starts as soon as T10 lands. Later reruns roll back to the
    snapshot.

## Tasks

| Task | Owner, model | Machine | Files | Closes | Starts after |
|---|---|---|---|---|---|
| T1 "Old image" tag | builder, Sonnet high | L | `apps/api/src/admin/workspace-summary.ts`, `admin/users.ts`, `routes/admin-workspaces.ts` and their tests, one `e2e/` spec | #3023 | none |
| T2 API refactors | builder, Opus medium | P | `apps/api/**` except T1's files | #2925 | none |
| T3 `/proc` parser and `gone()` | builder, Sonnet high | P | `apps/workspace-agent/src/process-tree.ts`, `processes.ts`, `process-tree-checked.ts`, `listening.ts` and their tests | #2926 | none |
| T4 Workspace agent refactors | builder, Opus medium | D | `apps/workspace-agent/**` except T3's files | #2927, #2931 | none |
| T5 Controller, worker and shared packages | builder, Opus medium | P | `apps/workspace-controller/**`, `apps/worker/**`, `packages/**` except `packages/ui` and `packages/contracts/src/site.ts`, plus the copies of the shared patterns (ruling 7) | #2932 | T1, T2, T4 |
| T6 Lost terminal keys | builder, Opus medium | L | `apps/web/src/terminal/**`, `e2e/terminal-*.spec.ts` | #3019 | none |
| T7 Web refactors | ui-designer, Opus medium | L | `apps/web/**` except T6, T8 and T9 files, `e2e/` specs it adds or edits | #2933 | T6 |
| T8 File tree split | ui-designer, Sonnet high | D | `apps/web/src/files/**`, `e2e/` file tree specs | #2930 | none |
| T9 Primary buttons | ui-designer, Sonnet high | D | the six files named in #2928, their specs | #2928 | none |
| T10 Infrastructure | infra, Opus medium | L | `infra/**`, `packaging/**`, `mk/**`, `Makefile`, `packages/contracts/src/site.ts` and its test | #2934, #2929, #3022 | none |
| V Rehearsal VM | infra, Sonnet high | L | none; runs `install-test`, smoke, security, snapshot (ruling 11) | none | T10 |
| T11 Fold | orchestrator | L | `docs/STATUS.md`, SPEC.md section 29, this plan | none | all |

Waves: T1 to T4, T6 and T8 to T10 run at once. T5 starts when T1, T2
and T4 have landed. T7 starts when T6 has landed. V starts when T10
lands. Each task is reviewed as it merges: code-reviewer always,
security-reviewer for T2 to T5 and T10 (workspace agent, file APIs,
presence, egress state, site limits), and a11y-reviewer for T6 to T9.

## What done looks like

Each closed issue's items are done or ruled out with a reason in the
task's pull request. `make check` and every browser spec on the touched
pages pass. The rehearsal VM passes the smoke and security suites with
no failures. The epic PR into main is green.
