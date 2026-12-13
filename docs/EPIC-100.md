# Epic 100: fix batch (small defects, PID reuse, refactor leftovers)

Branch `epic/100-fix-batch`, cut from main 53f553692. Approved by Todd on
2026-12-13.

Closes #3045, #3047, #3048. Test cleanups (#3015, #3046) are Epic 101, after
this one merges. The two test-script fixes (#3049, #3044) are one PR into
main, verified on the rehearsal VM, in parallel with this epic.

## Tasks

| Task | Owner, model | Closes | Files it may touch | Starts after |
|---|---|---|---|---|
| T1 | builder, Opus medium | #3045 | `apps/workspace-agent/src/process-tree.ts`, `listening.ts`, `processes-route.ts`, `processes.ts` and their tests | none |
| T2 | builder, Opus medium | #3048 items 1 and 2 | `apps/workspace-agent/src/chat/claude-settings.ts`, `chat/host.ts`, `model-effort.ts`, `sdk-settings.ts` and their tests; the matching chat spec | none |
| T3 | builder, Sonnet high | #3047 Codex host split | `apps/workspace-agent/src/chat/codex/` only | none |
| T4 | builder, Sonnet high | #3048 item 6, #3047 presence cutoff | `apps/api/src/site/signin.ts`, `apps/api/src/workspaces/workspace-view.ts` and their tests | none |
| T5 | ui-designer, Sonnet high | #3048 item 3, #3047 Dialog `onClose` and tabs `sr-only` | `packages/ui/src/primitives/Switch.tsx`, `overlays/dialog.tsx`, `overlays/tabs.tsx`, `overlays/overlays.css` and their tests | none |
| T6 | builder, Sonnet high | #3048 items 4 and 5, #3047 LSP backoff | `apps/web/src/files/useUpload.tsx`, the admin tabs that refresh on their own, `apps/web/src/lsp/connection.ts`, their tests and Playwright specs | none |
| T7 | builder, Sonnet high | #3047 CI classifier | `.github/workflows/ci.yml` and any script it calls | none |
| T8 | main session | fold | `docs/STATUS.md`, SPEC.md section 29, deletes this plan | last fix |

All of T1 to T7 start at once: no two share a file. Machines, at most two
Playwright runs on each: linux-dev runs T1, T4, T5 and the infra agent (it
hosts the rehearsal VM); Todd-Desktop-2 runs T2 and T7; pve1-dev runs T3
and T6.

## Reviews

code-reviewer on every task; security-reviewer on T1 (workspace agent,
SPEC.md section 24) and T4 (sign-in log line, STACK.md section 15);
a11y-reviewer on T5 and T6 (SPEC.md section 25.8).

## Rehearsal VM

The epic touches the workspace agent, so one run on the epic head once T1
to T4 land: rollback, `make deploy-app`, full smoke with the kept sign-in
file, `make security-test` with `PORTIKUS_SECURITY_HEAVY=1`.

## Separate PR into main: #3049 and #3044

One infra agent (Opus medium) owns the rehearsal VM first: the smoke
throttle check moves under `on_rehearsal_vm` (#3049, Todd's ruling in the
issue), and `install-test.sh` leaves a VM that passes a smoke as is (#3044).
Verified by `make install-test KEEP_VM=1`, then a full smoke from that kept
state with no hand fixes, then `make rehearsal-snapshot`. The epic's VM run
starts from that new snapshot.

## Rulings

1. #3045 (Todd, 2026-12-13): T1 reads the process's start time again just before `process.kill` and skips the kill if it changed. No pidfd helper and no native addon. The remaining gap of microseconds is accepted; T1 says so in its STATUS line.
