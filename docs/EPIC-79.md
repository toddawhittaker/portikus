# Epic 79: fix batch (lab VM as test target, test scripts, rehearsal speed, preview tickets)

Branch `epic/79-fix-batch`, cut from main 6d02cbc3. A fix batch: no
architect pass. This plan is deleted by the fold task.

## Tasks

| Task | Closes | Owner (model) | Files it may touch | Starts after |
|---|---|---|---|---|
| T1 | test scripts call Incus with `sudo`; #2247 probe control vs the host's 8443 forward | infra (Sonnet, high) | `infra/tests/smoke-test.sh`, `infra/tests/security-test.sh`, `infra/tests/smoke/`, `infra/tests/security/` | none |
| T2a | #1240 research: how to bind a preview bootstrap ticket to its presentation | architect (Opus, medium), read-only | none (report only) | none |
| T2b | #1240 build the chosen binding | builder (Opus, medium) | `apps/api/src/preview/`, its tests, preview e2e specs, `docs/SPEC.md` section 24.3 text it changes | T2a and Todd's choice |
| T3 | #2232 rehearsal VM snapshot after install and image build, and rollback | infra (Sonnet, high) | `Makefile` (rehearsal targets only), `infra/scripts/rehearsal-*` | none |
| T4 | #2231 scheduled rehearsal smoke and security run against each new release | infra (Opus, medium) | `infra/host/rehearsal-nightly*`, its systemd units under `infra/host/`, `docs/WORKFLOW.md` (rehearsal section) | T3 |
| T5 | lab VM 140 replaces the pilot as the test target | builder (Sonnet, high) | `.claude/skills/pilot-deploy/` (renamed `lab-deploy`), `CLAUDE.md` line naming the skill, `docs/OPERATIONS.md` "The pilot" | none |
| T6 | fold: STATUS.md (incl. the Safari line: blocked message and Open in new tab confirmed on iPad 2026-11-30), SPEC.md lasting rules, delete this plan | orchestrator | `docs/STATUS.md`, `docs/SPEC.md`, this file | all tasks and the fix round |

T1, T2a, T3 and T5 start at once. T4 waits for T3's Make targets; T2b
waits for the research and Todd's pick.

## Rulings

- #2247 is a test fix: the 8443 forward to the pilot is a hand-made
  nftables rule on linux-dev, not repository code, so retiring the pilot
  does not remove it. T1 skips the probe control with a named reason when
  the host's forward for the public port points at a different address
  than the VM under test, and runs it unchanged otherwise, so a real
  single-VM host still proves the control path.
- T1: every Incus and LVM call in the test scripts goes through `sudo`,
  so any SSH user with passwordless sudo works (VM 140 uses `todd`).
- T5: VM 140 (10.20.30.30, SSH user `todd`, portikus.kitestringlabs.org)
  is the dev and test target until the class starts (about end of
  February 2027). Deploy with `make deploy-app VM_IP=10.20.30.30
  SSH_USER=todd`, then `make smoke-test` after each deploy;
  `make security-test` may run there too. After the class starts, no
  tests there.
- Todd approved this plan on 2026-11-30 and allowed `make security-test`
  on VM 140 as well, until the class starts.
- The stray `docs/kitestringlabs.md` (an untracked copy of
  `docs/deployments/kitestring-lab.md`) was deleted locally; no PR needed.

## Verification

- Each task: unit and e2e tests for what it touches, CI green on its PR.
- Reviews: code-reviewer over the epic; security-reviewer (T2b changes
  the preview gateway).
- Rehearsal VM, one infra agent, after T1, T3 and T4 land: install the
  epic head, Dex sign-in file, `make build-workspace-image`, the new
  snapshot target, the full smoke, `make security-test`, a rollback and a
  second smoke from the snapshot, and one manual start of T4's scheduled
  run. This proves T1, T3, T4 and #2247.
- Lab VM 140: deploy the epic head and run `make smoke-test` and
  `make security-test` as `todd`.
