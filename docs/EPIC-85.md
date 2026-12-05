# Epic 85: Security batch 3: isolation and infrastructure

Epic branch `epic/85-security-isolation`, cut from `main` at `8dc82b0b`.
GitHub milestone "Security batch 3: isolation and infrastructure", 20
issues from the December 2026 security review. This plan lives only on the
epic branch; the fold task (T14) moves its lasting rules into SPEC.md and
deletes it (WORKFLOW.md, "Epic plans"). Run as an AFK epic: the maintainer
asked for it to run through to a green epic pull request without a plan
stop, and merges main himself.

## 1. Goal

Close each issue to its decision comment (#2418, #2464, #2470 of
2026-12-03; #2542 of 2026-12-05; #2421's "Maintainer decision" in its
body) or, for the code findings, to the correct behaviour the issue body
describes, checked against the SPEC.md section it cites. Fix the defect
named, nothing wider. #2412 and #2449 land with #2418.

## 2. Rulings on choices the issues leave open

Each is the conservative reading; all are listed under "Choices to
confirm" in the epic pull request.

1. **#2418 address source.** The host-side address is the bridge's DHCP
   lease (`GET /1.0/networks/<bridge>/leases`) matched on the instance's
   `volatile.eth0.hwaddr`. No lease, or more than one, fails closed. No
   schema change. #2412's dial-address and listener pairing in the API
   preview path is fixed in the same task.
2. **#2464 what marks the tunnel profile.** An explicit setup answer, not
   inferred from a non-empty trusted-proxy list, so installs that are not
   behind a tunnel do not change and "setup refuses a tunnel profile with
   an empty list" is a real check. T8 reuses an existing answer if one
   already marks the layout; otherwise it adds one debconf boolean,
   default off.
3. **#2421 checking the Hub token.** Refuse a credential unless it can be
   shown to be anonymous or public-read-only (fail closed). Anonymous
   pulls keep working.
4. **#2544 mock provider name.** Serve the mock OIDC provider under a name
   the egress proxy already allows (the site's own name, through a
   rehearsal-only route), so the proxy is not changed for any install.
5. **#2456 rehearsal host key.** `rehearsal-up` refreshes the rehearsal
   VM's pin in the normal `known_hosts` (remove, then scan over the
   host-local network). The pve1 ProxyJump path is untouched.
6. **#2543 has no decision recorded.** The conservative (fail-closed)
   reading: root-shell tmux sessions end when the platform can no longer
   check who is using them (database loss), with a test.
7. **Docs ownership.** Task pull requests do not edit INSTALL.md,
   OPERATIONS.md, WORKFLOW.md, SPEC.md, STATUS.md, infra/README.md or the
   skills; each puts its doc text in its pull request body under "Doc
   changes for the fold", and T14 applies them, removing the "Planned
   (#N)" markers in the present tense.

## 3. Tasks

| Task | Issues | Owner, model | Machine | Files it may touch | Starts after |
|---|---|---|---|---|---|
| T2 Start check and host-side address | 2418, 2412, 2449 | builder, Opus medium | local | `apps/workspace-controller/src/{instance-start,provider,incus-shapes,fake-provider}.ts`, `apps/worker/src/reconcile-drift.ts`, the API preview dial path for #2412, their tests, e2e for any admin-visible refusal | none |
| T3 Volume adoption | 2450 | builder, Sonnet high | local | `apps/workspace-controller/src/host.ts`, `provider.ts`, `instance-start.ts`, tests | T2 |
| T4 Exec stream end | 2492 | builder, Sonnet high | local | `apps/workspace-controller/src/incus.ts`, `incus.test.ts`, `incus-test-http.ts` | none |
| T5 Egress helper | 2491, 2447, 2446 | builder, Opus medium | pve1 | `apps/workspace-controller/src/egress/{helper,render}.ts`, tests, `packaging/egress-guard.sh` | none |
| T6 Workspace network Ansible | 2448, 2418 (Ansible part) | infra, Opus medium | pve1 | `infra/ansible/roles/{workspace_egress,portikus_workspace_profile,incus_network}/`, `infra/tests/workspace-egress-render-test.yml`, `infra/tests/security/network.sh` | none |
| T7 Registry caches | 2421, 2451 | infra, Opus medium | pve1 | `packaging/registry/`, `packaging/systemd/portikus-registry-*.service`, the file that creates their users, `apps/api/src/routes/admin-docker.ts`, `apps/web/src/admin/docker/` if a new error shows, tests and e2e | none |
| T8 Tunnel profile | 2464 | infra, Opus medium | desktop | firewall and caddy role templates, the setup check (`infra/ansible/site.yml`, `packaging/debian/{templates,config}` if needed), firewall render and Caddy tests, `docs/deployments/kitestring-lab.md` | none |
| T9 Host and Ansible hygiene | 2511, 2456, 2494 | infra, Opus medium | desktop | `Makefile`, `infra/ansible/ansible.cfg`, `infra/ansible/roles/portikus/tasks/main.yml`, new tests | none |
| T10 Noisy neighbour | 2470 | infra, Opus medium | desktop | `infra/tests/load/`, `infra/tests/load-test.sh`, `infra/host/rehearsal-nightly.sh`, `infra/tests/rehearsal-nightly-test.sh` | none |
| T11 Sign-in trial on rehearsal | 2544 | infra, Opus medium | desktop | new `infra/host/oidc-mock*`, new `infra/tests/smoke/sign-in-trial.sh`, `infra/tests/smoke-test.sh`; `Caddyfile.j2` only after T8 merges | none (T8 for Caddy) |
| T12 Release image wait | 2495 | builder, Sonnet high | pve1 | `.github/workflows/release.yml`, its test | none |
| T13 Root-shell on database loss | 2543 | infra, Opus medium | local | `packaging/root-shell/`, `infra/ansible/roles/portikus/tasks/root_shell.yml`, tests | none |
| R Rehearsal VM | proof for all | infra, Opus medium | local | none (runs only) | first run now |
| T14 Fold and docs | 2542, all docs | builder, Sonnet high | local | `docs/` (SPEC, STATUS, INSTALL, OPERATIONS, WORKFLOW, ADR 0009), `infra/README.md`, `.claude/skills/`, delete this plan | all others |

No two tasks share a file. No `Makefile` edits outside T9. No database
migrations.

## 4. Rehearsal VM

R runs `make install-test KEEP_VM=1 REHEARSAL_VCPUS=8 REHEARSAL_MEMORY_MB=8192`
on the base at once (the #2511 full-size proof), then `make
rehearsal-snapshot`. After the code tasks land: rollback, `make deploy-app`,
the full smoke with the Dex sign-in file, `make security-test` (a release
gate under #2418), and the T11 sign-in trial. Install-test runs again if a
task touches install or packaging (T7, T8, T9 do). T8's tunnel-profile
proof runs last, with a stand-in connector address, then the normal
profile is restored. If a step does not fit in 8 GB, R reports the step
and the memory it needs; the size is not raised. The noisy-neighbour
phase is not part of this rehearsal, and nothing runs against VM 140.
