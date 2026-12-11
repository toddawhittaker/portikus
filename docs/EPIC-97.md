# Epic 97: Fix batch 97, audit refactors

Branch `epic/97-audit-refactors`, cut from main 0b3028c1. A refactoring
batch from the code audit of 2026-12-11, led by the findings that both
audits (Claude and GPT-6.3 Astra) made independently. Every task changes
how the code is built and leaves what it does alone, except the three
visual unifications Todd ruled (M11, M13, M14), which change pixels on
purpose. The audit's defects and docs fixes are Epic 96. Only T17 (the
fold) edits docs/STATUS.md, SPEC.md section 29 and this plan.

The audit file (`REFACTOR-AUDIT.md`) is not in the repository. Each task
prompt quotes its finding in full, with its file and line references.
Finding names below are the audit's.

Machines: L = linux-dev (this host), P = pve1-dev, D = the desktop (WSL).
At most two Playwright runs at once on one machine. Epic 96's tasks take
the machines first.

## Rulings

Todd, 2026-12-11:

1. Staggered with Epic 96. The tasks marked "after Epic 96" touch files
   Epic 96 changes. They start only after Todd merges Epic 96 and main is
   merged into this epic (task T0, a merge commit).
2. The upgrade shims and M18 (the setup guards that skip a missing unit)
   are removed in their own pull request into main (I1), not in this
   epic, because only `make install-test UPGRADE_FROM_PUBLISHED=1` on the
   rehearsal VM proves them.
3. M11: every status chip uses `<Badge tone>`, and `.pk-tag*` is deleted.
4. M13: one `Switch` in `packages/ui` at all seven places, with the 36×20
   Settings geometry. The read-aloud switch grows 4 px. The thumb animates
   everywhere and respects `prefers-reduced-motion`.
5. M14: snap to the type scale. 15 px becomes 14 px for controls and
   16 px for reading text; in chat, 11 px and 11.5 px become 12 px; the
   Help title becomes the 28 px console title; tokens are added for the
   admin 28, 18 and 11 px sizes. DESIGN.md section 11 changes only where
   it is wrong.
6. M11, M13 and M14 each show before and after screenshots, dark theme
   first, in the task report (never in the PR body).
7. M17: one CI job on ubuntu-24.04, gated on app changes, builds the
   package the way the release does and runs `check-glibc.sh`. Every other
   job stays on 26.04.
8. `packages/events` merges into `packages/contracts/src/sockets.ts`, the
   package is deleted, and STACK.md section 2 is updated.

Orchestrator, 2026-12-11:

9. Scope: the refactors both audits found (M5, M6, M8, M15, M16, M25,
   M27, the timers, the capped body readers and the egress reads; H3 and
   M1 are in Epic 96), the ruled items above, and two Claude-only
   findings with high value and no overlap: M3 (the two socket relays,
   where security fixes had to land twice) and M7 (the lock order written
   three times).
10. Left for GitHub issues when this plan is approved: M4, M9, M10, M12,
    M19 to M24 except M20 and M22 (which ride with M17 in `ci.yml`), M26,
    G-M15, G-M21 and the remaining Low refactors. M9, M10 and M12 each
    hold a behaviour change and need their own defect task or ruling.
11. M8's possible defect (a settings change that half applies is never
    broadcast) is pinned as it is and reported, not fixed here.
12. M27's naming rule for test-only files is chosen by its task and
    applied to `vitest.config.ts` and `biome.json` together.

## Migrations

None. A task that needs one has changed behaviour; it stops and reports.

## Tasks

| Task | Findings | Owner, model | Machine | Files it may touch | Proof the behaviour did not change | Starts after |
|---|---|---|---|---|---|---|
| T1 Live-help access rule | M5 | builder, Opus medium | L | `apps/api/src/live-help/gate.ts`, `preview/store.ts`, `courses/membership.ts` and their tests | gate, relay re-check and membership tests pass unchanged; a new test pins the shared expression against both callers first | none |
| T2 Start options | M6 | builder, Sonnet high | P | `apps/workspace-controller/src/instance-start.ts`, `server.ts`, `packages/contracts/src/controller.ts` and tests | a route test that posts every optional start field, committed first | none |
| T3 Account lock order | M7 | builder, Sonnet high | P | `packages/auth/src/roles.ts`, `apps/api/src/admin/users.ts`, `api-keys/staff-undo.ts` and tests | the existing role, user and undo tests; a test that the lock order is by id | none |
| T4 Theme sync test | M15 | tester, Sonnet high | D | a new `theme-sync.test.ts` in `packages/ui` or `apps/web` | tests only | none |
| T5 Assistant frames | M16 | builder, Sonnet high | D | `apps/web/src/assistant/useAssistant.ts`, `projects/renameChat.ts` and tests | the assistant and rename tests and e2e specs | none |
| T6 Course builders | M25 | builder, Sonnet high | D | the seven specs with a local `courseWith` (`admin-redesign-live-help`, `live-help-instructor`, `live-help-preview-revoke`, `live-help-preview-switch`, `live-help-student`, `project-share`, `staff-authority`), `e2e/course-profile-helpers.ts`, `e2e/helpers.ts` | the seven specs pass with the same test count | none |
| T7 Egress reads | the egress refactors | builder, Sonnet high | P | `apps/worker/src/egress.ts`, `docker-start.ts`, `apps/workspace-controller/src/egress/helper.ts`, `egress/routes.ts` and tests | the egress tests; `routes.ts`'s "30 seconds" becomes the named constant | none |
| T8 Socket relay core | M3 | builder, Opus medium | L | `apps/api/src/workspaces/terminal-pipe.ts`, `message-pipe.ts`, a new shared relay file, and tests | the pipe, backpressure, hostile-agent, chat and terminal route tests pass unchanged | none |
| T9 Status chips | M11 | ui-designer, Opus medium | D | the 27 files that use `.pk-tag` (listed in the prompt), `apps/web/src/app.css`, `packages/ui` Badge | computed-style checks before and after, and before and after screenshots | none |
| T10 Type scale | M14 | ui-designer, Opus medium | D | the CSS and TSX files with off-scale sizes (listed in the prompt), `packages/ui/src/primitives/Button.tsx`, the Tailwind tokens, DESIGN.md section 11 | before and after screenshots | none |
| T11 One switch | M13 | ui-designer, Opus medium | D | `apps/web/src/switch.css`, `chat/pickers.css`, the seven switch sites, a new `Switch` in `packages/ui` | before and after screenshots; keyboard and screen-reader behaviour unchanged | T9, T10 |
| T0 Main into epic | none | orchestrator | L | merge commit only | CI green | Todd merges Epic 96 |
| T12 Claude settings | M8 | builder, Opus medium | P | `apps/workspace-agent/src/chat/host.ts` (the settings change), a new pure `nextClaudeSettings()` beside `changedSettings`, and tests | tests that pin today's results for every settings change, committed first | T0 |
| T13 Test-only files | M27 | builder, Opus medium | L | `vitest.config.ts`, `biome.json`, renames of the test-only files that do not match the rule | coverage and lint results the same, except the test-only files leave the coverage count | T0 |
| T14 Background timers and body readers | the timer and body-reader refactors | builder, Opus medium | L | the eight hand-written API timers (listed in the prompt), a new `startTicker()`, `packages/agent-client/src/index.ts`, `apps/api/src/agent-client.ts` (the body readers) and tests | the existing timer and agent-client tests; a test that stop waits for a running tick | T0 |
| T15 CI glibc job and leftovers | M17, M20, M22, the artifact action pins | infra, Sonnet high | L | `.github/workflows/ci.yml`, `release.yml`, `workspace-image.yml` (pins only), `packages/db/src/testing.ts`, the six API tests that throw when CI has no database | a CI run where every job that ran before still runs, plus the new job | T0 |
| T16 Merge `packages/events` | ruling 8 | builder, Sonnet high | P | `packages/events` (deleted), `packages/contracts/src/sockets.ts`, the files that import it (listed in the prompt), package and workspace config, the lockfile, STACK.md section 2 | typecheck, the full unit suite and the socket e2e specs | T0, T8 |
| R Rehearsal smoke | T8, T12, T14, T16 | infra, Sonnet high | L | none; reports results | `make rehearsal-rollback`, `make deploy-app`, full smoke and `make security-test` | T16, and the rehearsal VM is free |
| T17 Fold | all | orchestrator | L | `docs/STATUS.md`, SPEC.md section 29; deletes this plan | `git diff main...epic -- docs/STATUS.md` shows the entry | every other task, the fix round, R |

Waves, for reading only: T1 to T10 start now (after Epic 96's first tasks
take their slots), T11 after the chip and type tasks; T0 when Todd merges
Epic 96, then T12 to T16, then R, the fix round and T17.

Every refactoring task follows the refactoring rules in the shared rules
file: pin first, never weaken a test, report wrong behaviour without
fixing it, touch only what the task names.

Reviews: code-reviewer over the epic head and the repo's dead code;
security-reviewer on T1, T3 and T8 (live-help access, account locks and
the socket relays, SPEC.md 24); a11y-reviewer on T9, T10 and T11.

## Infrastructure pull request into main (I1)

One infra agent (Sonnet high, L), branch `infra/97-upgrade-shims` from
main 0b3028c1, its own pull request into main. It starts when the
rehearsal VM is free and holds it (`make rehearsal-hold`) from its first VM
command to its last.

1. Remove the three upgrade blocks in `packaging/scripts/postinst`, the
   0.1.40 task in `infra/ansible/roles/portikus/tasks/main.yml`, and the
   `alerts.env` fallback in `packaging/alerts/alerts-job` with its tests.
2. Remove the seven `stat` and `when: exists` guards in
   `roles/portikus/tasks/main.yml`, `alerts.yml`, `root_shell.yml` and
   `infra/ansible/site.yml`, so a missing unit fails setup.
3. `make infra-check`, then `make install-test UPGRADE_FROM_PUBLISHED=1`,
   then `make rehearsal-snapshot` and save its sign-in file as the kept
   one (mode 0600), then `make rehearsal-release`.

Merging I1 is Todd's decision.
