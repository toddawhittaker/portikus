# Epic 80: lab VM fix batch

Fix batch from Todd's first signed-in chat check on the lab VM (2026-11-30).
Branch `epic/80-fix-batch`, cut from main 3e187ac9. Fix batch, so no
architect pass. Nothing here touches install, packaging or infra, so no
rehearsal VM.

## Rulings

- Empty work area (#2268): option 1. "Open a terminal" stays primary;
  "Claude Code" and "Codex" buttons open each agent's GUI chat; the TUIs stay
  in the + menu. Traditional still hides the agent buttons.
- Subagent rows (#2269), Todd: while a subagent has not completed its work,
  for whatever reason, even while it waits on its own background job, its row
  stays in the list as working. Design: track each subagent's own background
  jobs by id (PostToolUse `agent_id` + `tool_response.backgroundTaskId`;
  `background_tasks` ids on SubagentStop and Stop); a later Stop is the
  backstop; only ids cross the hook script (ADR 0070 amendment). The rejected
  fallback (any running job keeps any stopped subagent working) shows finished
  subagents as working.
- Read aloud (#2270): volume and speed under Settings, Accessibility, saved per
  user in `EditorSettings` with defaults (volume 100%, speed 1x), applied to
  every spoken reply.

## Tasks

| Task | Owner, model | Files it may touch | Closes | Starts after |
|---|---|---|---|---|
| T1 Empty work area buttons | builder, Sonnet high | `apps/web/src/work/WorkArea.tsx`, `WorkArea.test.tsx`, e2e specs that use `empty-open-claude`, `apps/web/src/help/content/student.tsx` and its test | #2268 | none |
| T2 Claude subagent rows track background jobs | builder, Opus medium | `apps/workspace-agent/scripts/portikus-agent-subagent`, `apps/workspace-agent/claude-managed-settings.json`, `apps/workspace-agent/src/coding-agent-status.ts`, `agent-signal-scripts.test.ts`, `coding-agent-subagents.test.ts`, `packages/contracts/src/coding-agent-status.ts` and test, `docs/adr/0070-subagent-hook.md`, SPEC.md section 10.8. Starts from commit 10103cee (cherry-picked). | #2269 (with T3, T4) | none |
| T3 Chat subagent panel keeps a waiting subagent open | builder, Opus medium | `apps/workspace-agent/src/chat/subagents.ts` and its tests, the Claude chat driver files that feed it, the fake chat server and a chat e2e spec | part of #2269 | none |
| T4 Codex parity | debugger, Opus medium | measure Codex's subagent hooks when a subagent waits on its own background work; if rows end early, apply the same rule with what Codex sends: `apps/workspace-controller/src/agent-instructions.ts` and test, plus the T2 files | part of #2269 | T2 |
| T5 Read-aloud volume and speed | builder, Sonnet high | `packages/contracts/src/settings.ts`, `apps/web/src/settings/*`, `apps/web/src/voice/speak.ts` and tests, the API's settings validation if it lists fields, `e2e/chat-read-aloud.spec.ts`, `e2e/settings-sections.spec.ts`, `apps/web/src/help/content/student.tsx` | #2270 | T1 |
| T6 Fold | orchestrator | `docs/STATUS.md`, SPEC.md lasting rules, delete this plan | all | T1 to T5 and the fix round |

Waves: T1, T2, T3 first; then T4 and T5.

Reviews: code-reviewer, security-reviewer (workspace agent hook script),
a11y-reviewer (Settings and the empty screen), starting once T1 to T3 land.
