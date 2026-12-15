# Epic 104: security batch 10

Branch `epic/104-security-batch-10`, cut from main 7d7195abb. Closes the 32 issues in milestone 30
(#3139 to #3170), each verified against main before filing. Deleted by the fold task. SPEC.md
section 24 (security); STACK.md sections 13 (testing) and 31 (Make targets).

## Rulings

- **#3167, SSO administrators.** They stay exempt from the Portikus second factor (#2414, ADR
  0051). The fix is documentation, plus an API test that pins the exemption.
- **#3163, voice after a failed reload.** Gap 1 is fixed in code (stop dictation as soon as voice
  is disallowed). Gap 2 changes SPEC.md section 25.10: only a failed first load hides voice input.
- **#3148, the API key command.** The copied command reads the key at a hidden prompt
  (`read -rs`), so the key never enters shell history; "Copy secret" stays the only way to copy
  the key. The guides also show a PowerShell form.
- **One epic.** App code, infrastructure and docs land together (Todd, 2026-12-15).
- **Rehearsal VM.** T11 changes the package's postinst, so the run includes a clean install test
  as well as the full smoke and the heavy security test.

## Tasks

| Task | What | Owner, model | Files it may touch | Issues | Starts after |
|---|---|---|---|---|---|
| T1 | Identity races: admin reset link under the account lock; Dex "not found" fails the reset; account-link role check on locked rows; factor enrollment rechecks the session | builder, Opus medium | `apps/api/src/routes/admin-dex-users.ts`, `apps/api/src/account-email/**`, `apps/api/src/admin/dex-user-edit.ts`, `apps/api/src/routes/admin-account-links.ts`, `apps/api/src/routes/me-second-factor.ts`, `packages/auth/src/{local-admin,links,second-factor,dex-api}.ts`, their tests | #3142 #3145 #3144 #3143 | none |
| T2 | Helper terminal closes when its access check fails or stalls for 2 s; agent-key uploads serialized per provider | builder, Opus medium | `apps/api/src/workspaces/socket-relay.ts`, `apps/api/src/workspaces/relay-lifecycle.test.ts`, `apps/api/src/routes/course-live-help.ts`, `apps/api/src/routes/admin-agent-keys.ts`, `apps/api/src/agent-keys/**`, `apps/api/src/routes/admin-ai.ts`, their tests | #3146 #3147 | none |
| T3 | Worker: retention lock budget from the real timeouts; reconciliation and egress audit in one transaction; kept alerts still forwarded when the page file is broken | builder, Sonnet high | `apps/worker/src/{student-retention,reconcile,reconcile-drift,egress,alerts}.ts`, their tests | #3149 #3150 #3151 | none |
| T4 | Controller readiness check: no redirects, capped body, schema-valid reply | builder, Sonnet high | `apps/workspace-controller/src/start-setup.ts`, its test | #3141 | none |
| T5 | Recovery restore holds the checked project directory through swap and rollback | builder, Opus medium | `apps/workspace-agent/src/{recovery,recovery-routes,projects,project-dir}.ts`, their tests | #3154 | none |
| T6 | Handoff notes through the project file helpers; Codex image attachments get the Claude checks | builder, Sonnet high | `apps/workspace-agent/src/project-files.ts`, `apps/workspace-agent/src/chat/{fresh-start,attachments}.ts`, `apps/workspace-agent/src/chat/codex/input.ts`, their tests | #3158 #3159 | none |
| T7 | Secret-free API key command; secret-carrying mutations leave the query cache | builder, Sonnet high | `apps/web/src/settings/**`, `apps/web/src/password/**`, `apps/web/src/admin/backups/**`, `e2e/api-keys.spec.ts`, specs for those pages | #3148 #3162 | none |
| T8 | One sign-out helper that clears layout for good; helper preview switch recorded only after clearing; dictation stops when voice is disallowed | builder, Sonnet high | `apps/web/src/shell/AppHeader.tsx`, `apps/web/src/layout/**`, the four sign-out pages, `apps/web/src/course/live/previews.ts`, `apps/web/src/preview/grants.ts`, `apps/web/src/voice/**`, their unit tests and e2e specs | #3160 #3161 #3163 | none |
| T9 | Docs: SSO exemption in the admin guide and runbook; sticky removal and grouped lift; student scope wording in guide and Help; ADR index limit; API key command in both guides; SPEC.md 25.10 voice wording; SSO-exemption API test | builder, Sonnet high | `docs/{ADMIN,INSTRUCTOR,STUDENT}-GUIDE.md`, `docs/OPERATIONS.md`, `docs/adr/README.md`, SPEC.md section 25.10 only, `apps/web/src/help/content/**` and its test, one root-shell API test file | #3167 #3168 #3169 #3170 (+ guide text for #3148, spec for #3163) | T7 |
| T10 | Host and image: restore clears the egress applied version; duplicate restore test removed; off-site marker bound to the target; smoke DNS check follows the policy; worker `api_keys` column grant; image keyrings hold only the pinned key | infra, Sonnet high | `infra/host/{restore,backup-offsite}.sh`, `infra/tests/{backup-scope-test,backup-offsite-test}.sh`, `infra/tests/smoke/workspace-egress.sh`, `infra/ansible/roles/portikus/files/worker-grants.sql`, `apps/worker/src/grants.test.ts`, `infra/workspace-image/portikus.yaml` | #3139 #3166 #3152 #3165 #3164 #3140 | none |
| T11 | Packaging and release: upgrade holds the worker until its grants apply; root jobs drop a request they cannot remove; full writes; release verifies signatures against the committed key | infra, Sonnet high | `packaging/scripts/postinst` and its test, `packaging/rootjob/**`, `packaging/{certificate,registry,image}/*-job`, `scripts/publish-apt-repo.sh`, `.github/workflows/{release,workspace-image}.yml`, their tests | #3153 #3155 #3156 #3157 | none |
| T12 | Rehearsal VM: `make install-test KEEP_VM=1` and snapshot, then full smoke with the Dex sign-in file and `make security-test` with `PORTIKUS_SECURITY_HEAVY=1` | infra, Sonnet high | none (VM only; fixes go back to the owning task) | all | T1 to T6, T10, T11 |
| T13 | Fold: STATUS.md entry, SPEC.md section 29, delete this plan, one `Fixes #N` per issue | main session | `docs/STATUS.md`, `docs/SPEC.md` section 29, this file | all | all |

T1 to T8, T10 and T11 start at once. Only T7 and T8 run Playwright, so both run on this machine.
Reviews per merged task: code-reviewer always; security-reviewer for T1, T2, T5, T6, T10, T11;
a11y-reviewer for T7 and T8.
