# Epic 90: Fix batch 90, bugs and small fixes

Branch `epic/90-fix-batch`, cut from main 2bf0d7f7. Milestone "Fix batch 90:
bugs and small fixes" (16 issues). No migration is expected; if one is
needed, numbers start at 0083. Only T14 (the fold) edits docs/STATUS.md,
SPEC.md section 29 and this plan.

Machines: L = linux-dev (this host, owns the rehearsal VM), P = pve1-dev
(at most 4 tasks at once), D = the desktop (WSL).

| Task | Issues | Owner, model | Machine | Files it may touch | Starts after |
|---|---|---|---|---|---|
| T1 student environment | #2599 | builder, Opus medium | L | new `apps/workspace-agent/src/student-env.ts`; `checks-route.ts`, `terminals.ts`, `language-servers.ts`, `chat/main.ts`, `chat/shell-command.ts`, `chat/sdk.ts`, `chat/claude-sign-in.ts`, `chat/codex/app-server.ts`, and their tests; SPEC.md section on the workspace agent's processes if it states the environment | none |
| T2 resumed chat meter | #2601 | builder, Opus medium | D | `apps/workspace-agent/src/chat/host.ts`, `auto-handoff.ts`, `session-record.ts`, `context-usage.ts`, `chat/codex/*` except `app-server.ts`, the web chat meter component, its tests, a new e2e spec; SPEC.md 10.8 | none |
| T3 diff status | #2664 | builder, Sonnet high | L | `apps/workspace-agent/src/diff-side.ts` and its test; SPEC.md 12.6 if needed | none |
| T4 controller "already exists" | #2593 | builder, Sonnet high | L | `apps/workspace-controller` provision path and its tests | V1 has captured Incus 7.7's real reply |
| T5 gate-route session race | #2694 | builder, Opus medium | D | `apps/web` request layer and the callers of the second-factor, password-change and acceptable-use gate routes; a new or extended e2e spec | none |
| T6 preview frame flash | #2622 | builder, Sonnet high | D | `apps/web/src/preview/*`; a new e2e spec | none |
| T7 approval alert read once | #2636 | builder, Sonnet high | L | `apps/web/src/assistant/ApprovalCard.tsx`, `AssistantPanel.tsx`, their tests; an e2e spec | none |
| T8 more viewer file types | #2598 | builder, Opus medium | D | `apps/web/src/files/viewable.ts`, the viewer component, `SharedFileView`, `apps/api/src/workspaces/file-relay.ts` and agent file route only if Range is chosen; tests; SPEC.md file-viewer section | none |
| T9 price sources | #2406 | builder, Sonnet high | P | `packages/contracts/src/pricing.ts`, a price-source check in `packages/contracts`, `apps/web/src/admin/pricing/SourcesGroup.tsx`, `apps/api/src/pricing/run.ts`, tests, e2e | none |
| T10 preview gateway | #2569, #2538 | builder, Opus medium | P | the preview authorize route and its error responses (apps/api), BROWSER-HANDLING.md 7.4, 14, 16.2, SPEC.md 24.3 and 14.x, docs/STUDENT-GUIDE.md, `apps/web/src/help` | none |
| T11 removal shown once | #2619 | builder, Opus medium | P | course roster and removal-lift code in apps/api and packages/db, the Course page in apps/web, tests, e2e; SPEC.md 5.2 | none |
| T13 e2e repeat-load flake | #2642 | debugger, Opus high, 2 hours | P | diagnosis only; a narrow fix may touch `playwright.config.ts`, `e2e/helpers.ts` or the web dev-server config | none |
| V1 rehearsal harness | #2665, #2568, #2369 | infra, Opus medium | L, owns the VM | `infra/tests/install-test.sh`, `infra/tests/security/workspace-egress.sh`, the nightly rehearsal script and its Make target | none |
| V2 final VM round | proofs for #2599, #2593 and the epic | infra, Opus medium | L, owns the VM | none (verification only) | every code task |
| T14 fold | all | builder, Sonnet high | L | docs/STATUS.md, SPEC.md section 29, this plan (deleted) | every task |

Nobody but T13 edits `e2e/helpers.ts` or `playwright.config.ts`. Nobody but
T10 edits `apps/web/src/help` or `docs/STUDENT-GUIDE.md`. SPEC.md edits stay
inside each task's named section.

Reviews once T1, T2, T5, T8, T10 and T11 land: code-reviewer,
security-reviewer (#2569 threat from #2411, #2598, #2599, #2694),
a11y-reviewer (#2598, #2601, #2619, #2636, #2622).

## Rulings

- #2619: the Course page shows the person once, and one "lift removal"
  action clears the removal rows of both accounts, audited as one action.
  Both rows stay in the database until lifted (SPEC.md 5.2, "Removals
  stay"). Choice to confirm.
- #2369: the 2026-12-07 nightly failed because the "ready" snapshot holds a
  locally built epic package newer than the published release, so apt
  refused the downgrade. The dead apt source (#2665) is not the cause:
  `apt update` succeeded in that run.
- #2598: cap the viewable size and fall back to download above it, unless
  Range support turns out to be small.
