# Epic 83: Security batch 1, sign-in and sessions

Fix batch for the 17 open issues in the GitHub milestone "Security batch 1:
sign-in and sessions". Branch `epic/83-security-sign-in`, cut from main
89536e74. The requirements are already in SPEC.md sections 5.1, 5.3, 20.3,
20.4, 24.1, 24.11 and 24.13 (merged in #2512). For each issue the
requirement is its "Decision (maintainer, 2026-12-03)" comment plus later
amendments. This file is deleted at the fold.

## Rulings

Made by the orchestrator in an AFK run; each is listed under "Choices to
confirm" in the epic PR.

1. **Where step-up is enforced.** Each guarded route gets a `stepUp:
   "window" | "every_time"` field in `apps/api/src/route-policy.ts`, and one
   preHandler enforces it. It skips API-key requests and accounts without a
   Portikus second factor (SSO, LMS launch, not yet enrolled). Staff
   invitations and staff re-enables are checked inside their routes, because
   only a staff target needs the proof (SPEC.md 5.3 names staff only).
2. **The 30-minute window** reuses `sessions.second_factor_at` as "last
   proof at". The sign-in second-factor gate counts as a proof made in that
   session.
3. **Making a proof.** New `POST /me/step-up` (code or passkey) sets the
   proof time and gives the session a new ID. Refusals use a new error code
   `STEP_UP_REQUIRED`, not `SECOND_FACTOR_REQUIRED`, which the web app
   treats as the sign-in gate. The two every-time actions (backup-key
   export, root shell) take a single-use proof held in memory for about 60
   seconds, keyed to the session.
4. **New session ID without dropping sockets.** The ID is changed in place
   (`update sessions set id = ...`); migration 0068 gives the foreign keys to
   `sessions.id` `ON UPDATE CASCADE`. Sockets already open follow the new ID
   through an in-process map; HTTP requests and new upgrades look the token
   up strictly, so an old cookie gets nothing.
5. **#2426 (issuer change).** `users.upstream_issuer` is recorded at sign-in.
   A mismatch refuses sign-in, is audited and raises an admin alert. The
   administrator carries accounts over with a "these are the same people"
   checkbox on the sign-in trial's keep step. Dex connector IDs do not
   change.
6. **#2425** locks the user row while issuing a reset and while changing the
   address; no credential-version column.
7. **#2478** consumes the enrollment token atomically with the factor insert.
8. **#2413 alert** is a kept site alert (`kept: true, siteAlert: true`),
   forwarded at once past the alert gate and digest. The list of what a key
   did comes from `audit_events.api_key_id`.
9. **Idle limit** is a fixed 30 minutes with no setting.
   `sessions.last_seen_at` is written at most once a minute.
10. **No decision comment** on #2426, #2427, #2428, #2480, #2486, #2493: each is
    fixed only as far as its "Done when" needs. #2427: reset-admin revokes the
    install administrator's keys (audited as `host:root`); `--if-missing` on
    an existing account keeps them. #2428: adding a factor or replacing
    recovery codes needs a window step-up from an existing factor; first
    enrollment stays open. #2480: the deletion uses the production cookie
    attributes; tested by an HTTPS inject test, since the e2e server is plain
    HTTP. #2486: no new CSRF token; BROWSER-HANDLING.md is rewritten to the
    Fetch Metadata and Origin contract the code has, and tests pin it.
    #2493: the audit row is written before the request file is published.
11. Not built: the two open questions in #2420, a "proof used" audit field,
    install-time alert channels (#2473), an idle-limit setting, upstream MFA
    for SSO staff.

## Migrations

0068 `sessions.last_seen_at` and `ON UPDATE CASCADE` (T1). 0069 never-expiring
destructive keys expire 30 days out (T5a). 0070 `users.upstream_issuer` (T7).
0071 `audit_events.request_id` (T6). Each task appends its own lines to
`migrations/index.ts` and `schema.ts`, in number order.

## Tasks

| Task | Issues | Owner, model | Files | Starts after |
|---|---|---|---|---|
| T1 | #2465 idle limit and new session ID, #2480 | builder, Opus | `packages/auth/src/sessions.ts`, `plugin.ts` (cookie deletion); migration 0068; `schema.ts` (sessions); new `apps/api/src/sessions/rotate.ts`; gate handlers in `me-second-factor.ts`, `me-password.ts`, `acceptable-use.ts`; `routes/auth.ts`; the three socket pipes, `routes/assistant.ts`, `catalog/run.ts`; `e2e/session-idle.spec.ts` | start |
| T7 | #2426, #2427 | builder, Opus | `packages/auth/src/local-admin.ts`; migration 0070; `schema.ts` (users); `sessions/start-session.ts`; `site/signin.ts`, `routes/admin-signin.ts`, sign-in contract and web page; Playwright for sign-in settings | start |
| T9 | #2507, #2479 | infra, Opus | `Caddyfile.j2`, `infra/tests/caddy-preview-test.sh`, the edge scope in `signin-throttle.ts` and its test; rehearsal VM | start |
| T2 | #2465 credential clean-up and single-use tokens, #2425, #2429, #2478 | builder, Opus | `end-sessions.ts`, `account-email/tokens.ts`, `routes/password-reset.ts`, `sessions/invitations.ts`, `packages/auth/src/second-factor.ts`, non-gate handlers in `me-second-factor.ts` and `me-password.ts`, `admin/dex-user-edit.ts`, reset routes in `admin-dex-users.ts` | T1 |
| T3 | #2414, #2420, #2428 server | builder, Opus | `step-up.ts`, `route-policy.ts`, `server.ts`, new `routes/me-step-up.ts`, contracts (error code, step-up, card flag), `admin-root-shell.ts`, `admin-backup-key.ts`, `assistant/cards.ts`, staff checks in invitation and re-enable routes, `docs/adr/0048` | T1 |
| T4 | #2414, #2420, #2428 web | ui-designer, Opus | `apps/web/src/second-factor/*`, `StepUpFields.tsx`, `CreateApiKeyForm.tsx`, `RotateApiKeyDialog.tsx`, `TwoFactorPane.tsx`, `ApprovalCard.tsx`, admin pages for users, invitations, Dex users, backup key, root shell, LMS, sign-in, notifications; Playwright | T3 |
| T5a | #2413 server | builder, Opus | `apps/api/src/api-keys/*`, `routes/api-keys.ts`, `routes/admin.ts`, `routes/admin-invitations.ts`, `admin/invitations.ts`, `admin-lms.ts`, `admin-account-links.ts`, alert call in `admin-signin.ts`, `packages/auth/src/api-keys.ts`, api-keys contract, its `route-policy.ts` lines, `apps/worker/src/alerts.ts`, `packages/db/src/index.ts`, migration 0069, release notes | T3, T7 |
| T5b | #2413 web | ui-designer, Sonnet | `ApiKeysPane.tsx`, admin API-keys view, create-form period choices; Playwright: grant with a key, revoke, undo | T4, T5a |
| T6 | #2508, #2493 | builder, Opus | `audit-context.ts`, `plugin.ts` (request ID), migration 0071, `schema.ts` (audit_events), `admin-certificate.ts`, fail-closed audit in privileged routes | T1, T2, T5a |
| T8 | #2498, #2486 | tester, Sonnet | `security/authz-matrix.test.ts`, `ws-authz-matrix.test.ts`, `routes/openapi.test.ts`, CSRF cases in `packages/auth/src/plugin.test.ts`, `docs/BROWSER-HANDLING.md` 9.1 and 16.1 | T3, T5a |
| Fold | all | orchestrator | `docs/STATUS.md`, delete this file | all, and the fix round |

Shared files in order: `plugin.ts` T1 then T6; `route-policy.ts` T3 then
T5a; `admin-signin.ts` T7 then T5a; `me-second-factor.ts` and
`me-password.ts` T1 then T2; `CreateApiKeyForm.tsx` T4 then T5b;
`packages/db/src/index.ts` T5a then T6.
