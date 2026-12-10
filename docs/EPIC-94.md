# Epic 94: Fix batch 94, bugs, small features and preview streams

Branch `epic/94-fix-batch`, cut from main 4937f985. A fix batch of the
open GitHub issues that can be fixed now, plus one designed piece: Portikus
gains control of live preview streams (#2728, #2832). Only T11 (the fold)
edits docs/STATUS.md, SPEC.md section 29 and this plan. A task may edit
only the SPEC.md sentences its own issue names.

Machines: L = linux-dev (this host, at most 4 tasks), P = pve1-dev (at
most 3), D = the desktop (WSL, at most 2). At most two Playwright runs at
once on one machine.

## Rulings (Todd, 2026-12-10)

1. #2862: render colours. SGR codes (colours, bold, dim) become styled
   spans; every other control sequence is dropped; no HTML from command
   output reaches the page; the 64 KiB cap applies before rendering.
2. #2728 and #2832: design and build now. T9 (architect) designs one
   mechanism that closes an open preview stream when its session or a gate
   ends and bounds concurrent preview streams per workspace; T10 builds it.
   #2787 closes with them.
3. #2845: stop the size check when the browser disconnects, passing the
   signal through the workspace agent. Do not claim the long-operation
   slot. Then #2845 closes.
4. The infrastructure items land as their own pull request into main (I1),
   not in this epic: #2866, #2870, #2860, #2837.
5. #2819 is in. #2642, #627, #2070, #2409, #2541 and #2778 stay out.
6. #2871: label the student's own processes with the program name from the
   command line (`node`), with no arguments; system and container
   processes keep their names (decided on the issue, 2026-12-10).

## Migrations

None expected. A task that needs one stops and reports; the orchestrator
assigns 0093 onward.

## Tasks

| Task | Issues | Owner, model | Machine | Files it may touch | Starts after |
|---|---|---|---|---|---|
| T1 chat shell colours | #2862 | builder, Sonnet high | D | `apps/web/src/chat/MessageList.tsx` (`ShellCommand` only), a new ANSI-to-spans module in `apps/web/src/chat/`, `apps/web/src/chat/messages.css`, their tests, a chat shell e2e spec; SPEC.md's chat shell-command sentence | none |
| T2 code help after install | #2863 | builder, Opus medium | P | the workspace agent's language-server bridge in `apps/workspace-agent/src`, `apps/web/src/lsp/client.ts` if the watched-file events start there, their tests, a code-help e2e spec; SPEC.md code-help sentence | none |
| T3 wrong-place pages | #2868, #2869, #2872 | builder, Sonnet high | L | `apps/web/src/admin/AdminPage.tsx` (the redirect only), a new "for administrators" page, `apps/web/src/useWorkspaceSocket.ts`, a new "workspace not found" view, `apps/web/src/projects/ProjectIndex.tsx`, the web router file for the new routes, their tests, e2e specs; SPEC.md 5.2 and 7.2 sentences. Not `NotAuthorized.tsx` | none |
| T4 small UI fixes | #2871, #2749 | builder, Sonnet high | D | `apps/workspace-agent/src/listening.ts` and its test, `apps/web/src/running/RunningPane.tsx` and its test, `apps/web/src/admin/backups/` and its tests and e2e specs; SPEC.md 18.2 sentence | none |
| T5 API hardening | #2845, #2846, #2847 | builder, Opus medium | P | `apps/api/src/routes/project-download.ts`, the workspace agent's size-check branch, `apps/api/src/catalog/run.ts`, the API's agent-connection frame reader, their tests; SPEC.md 24 sentences these change | none |
| T6 flaky specs | #2747, #2857 | debugger, Opus medium, 2-hour box | P | `e2e/a11y-right-pane.spec.ts`, `e2e/step-up.spec.ts`, `e2e/slow-project-operations.spec.ts`, and the narrow code fix the cause needs (named in the report) | none |
| T7 helper preview tab | #2819 | builder, Opus medium | L | the preview clearing page (in `apps/api/src`, the code serving the `clear.<suffix>` host), `apps/web/src/course/live/previews.ts`, their tests, a live-help e2e spec; SPEC.md 24.3 sentence; the instructor guide sentence telling helpers to close tabs | none |
| T8 file links in chat | #2867 | builder, Opus medium | D | the chat reply renderer in `apps/web/src/chat/` (not `ShellCommand`), a path-matching module, their tests, a chat e2e spec; SPEC.md 10.8 sentence | T1 (same files) |
| T9 preview stream design | #2728, #2832 | architect, Opus high, read-only | L | none; writes the design to the scratchpad and the orchestrator posts it on both issues | none |
| T10 preview stream control | #2728, #2832, #2787 | builder, Opus high | L | as T9's design names: likely `apps/api/src/routes/preview-edge.ts`, the preview registry, `infra/ansible/roles/caddy/templates/Caddyfile.j2`, their tests, e2e and infra tests; SPEC.md 5.1, 24.7, 24.10 sentences | T7 (both touch the preview path), T9 |
| T11 fold | all | orchestrator | L | `docs/STATUS.md`, SPEC.md section 29 and lasting rules, deletes this plan | every other task, the fix round |

Waves, for reading only: T1 to T7 and T9 start at once; T8 after T1; T10
after T7 and T9; then reviews, the fix round, R and T11.

## Infrastructure pull request into main (I1)

One infra agent (Opus medium, L), its own branch from main, its own PR
into main, not into this epic. In order:

1. #2866: find why the 2026-12-10 scheduled rehearsal failed on nearly
   every workspace check, and fix the cause (VM state left by the
   walk-through video recording, or a real fault).
2. #2870: the workspace image writes `update-notifier=false` to
   `/usr/etc/npmrc`, with an image test that `npm config get
   update-notifier` prints `false`.
3. #2860: bump the caddy-dns route53, gandi and azure plugins, the Debian
   cloud image and distrobuilder to the listed releases.
4. #2837: if a newer Dex or Caddy release moves the flagged modules
   (go-jose, golang.org/x/net), bump it; otherwise say so on the issue.
5. Prove it on the rehearsal VM: image build, full smoke with the Dex
   sign-in file, `make security-test`.

## Reviews and rehearsal

- code-reviewer always; security-reviewer (T5, T7, T10 touch the preview
  gateway and the agent connection); a11y-reviewer (T1, T3, T4, T8 touch
  `apps/web`). They start once T1 to T7 have landed.
- R: rehearsal VM run on the epic head after T10 lands and I1's VM work is
  done (one VM, one holder at a time): rollback, `make deploy-app`, full
  smoke with the Dex sign-in file, `make security-test`.
