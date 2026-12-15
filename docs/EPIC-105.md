# Epic 105: fix batch (layout, chat, browser tests)

Branch `epic/105-fix-batch`, cut from main 882cd8558. Closes the five issues in milestone 31:
#3120, #3121, #3122, #3127 and #3135. Deleted by the fold task. SPEC.md section 9 (the work
area) and 9.3 (chat panes); STACK.md section 13 (testing).

## Rulings

- **One epic with the test work.** #3122 and #3135 change only how the browser tests run, which
  the epic-run skill would normally split out. Todd chose to keep all five together
  (2026-12-15).
- **Fix, do not file.** Any new bug, flaky test or review finding met during the epic is fixed
  inside it, as an extra task, not filed as an issue or left as a STATUS.md open item (Todd,
  2026-12-15). Only epic-sized new feature work may become an issue, and only after asking Todd.
- **#3127, where the draft lives.** The unsent text and attachments move out of the composer
  component into a store that outlives a remount, keyed by the chat the pane shows. It lives in
  memory only: surviving a page reload is not part of the issue.
- **#3120, how the merge works.** A tab opened before the saved layout arrives is kept: the
  saved layout loads, then each tab opened in the meantime is added back the way it was opened.
  A tab the saved layout already holds is not doubled.
- **#3122, measure first.** Time a full browser run on the development server and on a build
  before switching, on the same quiet machine. Switch only if the build is not slower overall,
  counting the build itself, both locally and in CI.
- **No rehearsal VM.** Nothing here touches install, packaging or infra.

## Tasks

| Task | What | Owner, model | Files it may touch | Issues | Starts after |
|---|---|---|---|---|---|
| T1 | Serve the web app to Playwright from a build; measure a full run both ways first; update CI's browser jobs to build what they serve | builder, Opus medium | `playwright.config.ts`, `apps/web/package.json`, `apps/web/vite.config.ts` (preview proxy only), `e2e/with-run-database.mjs`, `.github/workflows/ci.yml` (browser jobs only), `docs/WORKFLOW.md` and STACK.md section 13 where they describe running browser tests | #3122 | none |
| T2 | Pane layout: keep tabs opened before the saved layout arrives | builder, Opus medium | `apps/web/src/layout/store.ts` and its tests, one new e2e spec or an existing layout spec | #3120 | none |
| T3 | Chat composer: keep the draft and attachments when a pane splits | builder, Opus medium | `apps/web/src/chat/Composer.tsx`, `apps/web/src/chat/composerAttachments.ts`, one new file for the draft store, their tests, a chat split e2e spec | #3127 | none |
| T4 | Find why a file drop onto a pane edge is lost while the editor mounts, and fix it | debugger, Opus medium | `apps/web/src/files/{useTreeDragAndDrop,treeDrag}.ts`, `apps/web/src/layout/tree.ts`, the editor pane component the cause points to, `e2e/tree-drag-split.spec.ts`. Stops and reports if the fix needs `layout/store.ts` (T2's file) | #3121 | none |
| T5 | Rerun the #3135 specs under the same heavy load on a build, read each failure's trace, fix the cause (test or product) | debugger, Opus medium | the specs listed in #3135 and the product code a trace points to, named in the report | #3135 | T1 |
| T6 | Fold: STATUS.md entry, SPEC.md section 29, delete this plan, one `Fixes #N` per issue | main session | `docs/STATUS.md`, `docs/SPEC.md` section 29, this file | all | all |

T1 to T4 start at once. To keep at most two Playwright runs on a machine: T1 and then T5 run on
pve1-dev (T1's timing needs a quiet machine), T2 and T3 on Todd-Desktop-2, T4 on linux-dev.
Reviews per merged task: code-reviewer always; a11y-reviewer for T2, T3 and T4 (web UI);
no security-reviewer (no trust boundary is touched).
