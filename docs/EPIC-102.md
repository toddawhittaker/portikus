# Epic 102: test cleanups and unreliable tests

Branch `epic/102-test-cleanups`, cut from main 3fee6e117. Closes #3015 and #3046.
Deleted by the fold task. No product code changes; STACK.md section 13 (testing).

## Rulings

- **`e2e/helpers.ts` split.** The helpers move into topic files under `e2e/helpers/`, and
  `e2e/helpers.ts` stays as a short file that re-exports them. No spec's imports change, so the
  split cannot collide with the flake fixes running at the same time.
- **Workspace names.** Every test that builds a `ws-` Incus name by hand uses the shared helper
  the product code uses, including the specs that copy the same lines (`admin-workspaces`,
  `a11y-admin-users`, `admin-tables`, `admin-health`), not only the files named in #3015.
- **Flakes.** Each listed test either passes in repeated full-load runs or turns out to be a real
  defect, fixed with a test that reproduces it. A retry or a longer timeout alone is not a fix.
  Flake tasks may not edit `e2e/helpers.ts` or `e2e/helpers/`; a fix that needs a helper change
  is reported first.
- **No rehearsal VM run.** Nothing here changes install, packaging or product code, and
  `host-hardening-test.sh` is a static test that needs no VM.

## Tasks

| Task | What | Owner, model | Files it may touch | Issues | Starts after |
|---|---|---|---|---|---|
| T1 | A way for a suite that seeds once to skip `useApiWorld`'s per-test reset; move the four matrix suites onto it | tester, Opus medium | `apps/api/src/testing/**`, the four matrix suites | #3015 | none |
| T2 | Move the about 40 database-only API suites onto `useApiWorld` | tester, Sonnet high | `apps/api/src/**/*.test.ts` except T1's files | #3015 | none |
| T3 | `apps/worker/src/grants.test.ts` onto `useTestDb()`; `apps/web/src/lsp/client.test.ts` onto the shared fake WebSocket; `ws-` names in the web backup fixtures | builder, Sonnet high | those files, `apps/web/src/test-*.ts` fixtures | #3015 | none |
| T4 | Split `e2e/helpers.ts` by topic; `ws-` names in e2e helpers, `e2e/doc-images/seed.ts` and the four specs above | builder, Sonnet high | `e2e/helpers.ts`, `e2e/helpers/**`, `e2e/admin-docker-helpers.ts`, `e2e/doc-images/seed.ts`, the four specs | #3015 | none |
| T5 | Admin flakes: `admin-egress.spec.ts:423` (strict-mode, two alerts), `admin-layout.spec.ts:473`, `guard-settings.spec.ts`, `terminal-webgl.spec.ts` box-drawing | debugger, Opus medium | those specs, and product code only for a proven defect | #3046 | none |
| T6 | Workspace flakes: `tree-drag-split.spec.ts:84`, the `preview-pick.spec.ts` groups, the chat specs that time out under load, `net::ERR_NETWORK_CHANGED` | debugger, Opus medium, on Todd-Desktop-2 | those specs, and product code only for a proven defect | #3046 | none |
| T7 | Workspace-agent unit suite fails under `--sequence.shuffle`: find and remove the shared state | debugger, Opus medium | `apps/workspace-agent/src/**/*.test.ts` and its test helpers | #3046 | none |
| T8 | The one unexplained `host-hardening-test.sh` failure: flaky check or real host problem | infra, Opus medium | `infra/tests/host-hardening-test.sh`, `infra/tests/lib.sh` | #3046 | none |
| T9 | Fold: STATUS.md entry, remove the open items fixed, SPEC.md section 29, delete this plan | main session | `docs/STATUS.md`, `docs/SPEC.md`, this file | both | all |

All of T1 to T8 start at once. At most two Playwright runs on one machine: T4 and T5 run here,
T6 on Todd-Desktop-2.
