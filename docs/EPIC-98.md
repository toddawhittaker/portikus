# Epic 98: Fix batch 98, the remaining audit defects

Branch `epic/98-audit-defects`, cut from main c7618f6f. A fix batch of
the defects that the code audit of 2026-12-11 left open after Epics 96
and 97 (issues #2920 to #2924), the production-build editor test
(#2952), and the lint guards that keep Epic 97's unified chips, switch
and type scale from drifting back (#2994), and then the test cleanups (#2935). The audit's refactors
(#2925 to #2934) stay open as issues. Only
T9 (the fold) edits docs/STATUS.md, SPEC.md section 29 and this plan.

Most items come from the second audit and have no file references.
Each task's agent finds the code from the issue's description. If an
item turns out to live in another task's files, the agent stops and
reports it, and the orchestrator assigns it.

Every item is a defect, so each fix starts with a failing test
(CLAUDE.md, "Testing rules"). A fix that a student or administrator
can see also gets a Playwright test.

Machines: L = linux-dev (this host), P = pve1-dev, D = the desktop
(WSL). At most two Playwright runs at once on one machine.

## Rulings

Todd, 2026-12-12:

1. Option A: all the defects plus #2994 in one batch. The refactors and
   test cleanups wait.
2. #2994's font-size guard: every off-scale size moves onto the type
   scale; no allow-list except the terminal and editor zoom. That covers
   the shortcut hint (11 px), the markdown preview's h1 and h2 (22 and
   18 px), and the other off-scale sizes the guard finds:
   `console.css` (11 px three times, 18 px once), `help.css` (11 px) and
   `chat/turn.css` (11 px).

Orchestrator, 2026-12-12:

3. Tasks split by directory, not by issue, so no two agents edit the
   same files. #2922's items that live in `apps/api` go to T1, and so
   does "rebuild sweeps can archive a project twice", which shares the
   project files with the 500-project cap items.
4. "Enter bypasses the disabled Create button" gets a narrow fix in
   T4. Sharing the project-name forms stays in the web refactors issue
   (#2933).
5. The infrastructure fixes stay in the epic rather than going to main
   as a separate VM-only pull request. They are code changes, not
   version pins, and nothing else waits on them. Several touch
   packaging (`postrm`, `write-settings`, install answers, storage
   growth), so the VM run is a clean `make install-test KEEP_VM=1`,
   then the smoke and security suites, then `make rehearsal-snapshot`.
   It starts as soon as T5 lands, not at the end.
6. Todd, 2026-12-12: the test cleanups (#2935) join the epic at the
   end, after the defect tasks whose test files they share.

## Tasks

| Task | Owner, model | Files | Closes | Starts after |
|---|---|---|---|---|
| T1 API defects | builder, Opus medium | `apps/api/**` except `src/alerts/` | #2920; #2922 items that live in `apps/api` outside `alerts/`, and the double archive | none |
| T2 Workspace agent defects | builder, Opus medium | `apps/workspace-agent/**` | #2921 | none |
| T3 Controller, worker, shared packages, alerts | builder, Opus medium | `apps/workspace-controller/**`, `apps/worker/**`, `packages/**` except `packages/ui`, `apps/api/src/alerts/**` | #2922 (the hold, retries, caller timeout, presence TTL, alert, pruning) | none |
| T4 Web defects | ui-designer, Opus medium | `apps/web/**` except the T8 stylesheets, `e2e/` specs it adds or edits | #2923 | none |
| T5 Infrastructure defects | infra, Opus medium | `infra/**`, `packaging/**`, `mk/**`, `Makefile` | #2924, infrastructure part | none |
| T6 Test and tooling defects | builder, Opus medium | `scripts/check-changed-coverage.mjs`, the test-database helper, the PNG paste tests, the worker grant test, the notify-file reader | #2924, tests and tooling part | none |
| T7 Production-build editor test | debugger, Opus medium, time-boxed 2 h | `e2e/files-tabs-follow.spec.ts`, plus the narrow fix the diagnosis needs | #2952 | none |
| T8 Lint guards and the type scale | ui-designer, Sonnet high | `scripts/check-ui-drift.mjs` (new), root `package.json` lint script, `apps/web/src/console.css`, `help/help.css`, `chat/turn.css`, `editor/markdown.css`, `packages/ui/src/primitives/ShortcutHint*` | #2994 | T4 (it owns `composer.css`) |
| T10 API test helpers | builder, Sonnet high | `apps/api/**/*.test.ts` and `apps/api` test helpers | #2935: M23 (the 60 API test files onto `useApiWorld`), shared-fake resets, the 42 s `preview/bridge.test.ts` (inject its re-check interval and deadline) | T1, T3 |
| T11 Worker and web test helpers | builder, Sonnet high | `apps/worker/**/*.test.ts` and a new worker `useTestDb()`, `apps/web/**/*.test.ts(x)` and web test helpers | #2935: G-M21 (worker database hooks), M26 (`json` and `stubFetch`), the ten fake WebSockets, loosely typed web fixture overrides | T3, T4, T8 |
| T12 Browser test cleanups | tester, Sonnet high | `e2e/**` | #2935: M24 (the fixed `waitForTimeout` sleeps), `createSignedInUser` making instructors and the three `instructorPage` copies, the four WCAG contrast formulas, `localAdmin`, `printLines`, the five job request-wait loops, the 20 s split hold | T4, T7, T8 |
| V Rehearsal VM | infra, Sonnet high | none; runs `install-test`, smoke, security, snapshot | none | T5 |
| T9 Fold | orchestrator | `docs/STATUS.md`, SPEC.md section 29, this plan | none | all |

Waves: T1 to T7 run at once (T1 and T3 on P, T2 and T6 on D, T4, T5
and T7 on L). T8 starts when T4 lands. V starts when T5 lands. The
test cleanups T10 to T12 come last, each starting when the defect tasks
that share its test files have landed. They change no production code
and no test's meaning: every suite keeps its test count, and each
report gives the before and after run times. Reviews
run once T1 to T5 have landed: code-reviewer always, security-reviewer
(the workspace agent, the file APIs and the API's races), and
a11y-reviewer (the web defects and the type-scale moves). T8 shows Todd
before-and-after screenshots, dark first.

## Left out

- Refactors #2925 to #2934.
- #2837 (Dex and Caddy module advisories), which waits on upstream
  releases.
