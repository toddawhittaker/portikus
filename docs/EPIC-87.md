# Epic 87: Security batch 5: AI and MCP

Epic branch `epic/87-ai-mcp`, cut from `main` at `c735e103`. GitHub
milestone "Security batch 5: AI and MCP", 14 issues from the December 2026
security review. This plan lives only on the epic branch; the fold task
(T11) moves its lasting rules into SPEC.md and deletes it (WORKFLOW.md,
"Epic plans"). Run as an AFK epic: the maintainer asked for it to run
through to a green epic pull request without a plan stop, and merges main
himself.

## Goal

Close each issue to its decision comment (#2417, #2468, #2469, #2477 of
2026-12-03 plus amendments; #2419's decision in its body) or, for the code
findings, to the correct behaviour its body describes, checked against the
SPEC.md section it cites. #2469 also closes #2460, #2496 and #2459; #2417
closes #2458; #2468 closes #2461. Per-student keys (SPEC.md 10.6) are not
built; a proposal is filed as its own issue.

## Rulings on choices the issues leave open

Each is the conservative reading; all are listed under "Choices to
confirm" in the epic pull request. Numbers match section 3 below.

- 1: an address or provider change without a new key clears the key (full
  normalised address compared). 2: the 30 minutes run from `created_at`;
  the session that saw the card is the session of the proposing turn.
  3: "maximum" charge = UTF-8 bytes of the request plus `maxOutputTokens`.
  4: every catalog tool result counts as untrusted text. 5: production never
  builds the key into a launch, a guard throws if one ever would, and the API
  logs a warning (name only) at start when a provider key variable is set; it
  does not refuse to start. 6: the notices are static text. 7: the expired
  card says "Ask again" in text, no button. 8: opening the egress proxy for
  `serviceOrigins` stays out (STATUS open item). 9: the key's seal context is
  unchanged, so VM 140's saved key stays readable.

## Machines

pve1-dev: T1, T3, T6, T9 (then T10). Desktop: T2, T7, T8 (then T4).
linux-dev: T5, W2 (then W1, D1, T11) and the rehearsal VM. At most two
Playwright runs per machine at once.

## 1. Tasks

Only one migration is needed: **0078** (T3). Number 0079 is held in reserve and unused. No task edits docs/STATUS.md or SPEC.md; T11 does all the doc work.

| id | title | closes | owner | model | files it may touch | starts after |
|---|---|---|---|---|---|---|
| T1 | Outbound destination table, proxy required in production, no credentialed redirects | #2417 (outbound part), #2458 | builder | Opus medium | `packages/config/src/*`; `packages/observability/src/{outbound-fetch,alerts}.ts` + tests; `packages/auth/src/{oidc,types}.ts`, `packages/auth/src/lti/{nrps,validate}.ts` + tests; `apps/api/src/{index,auth-options}.ts`, `apps/api/src/account-email/send.ts`, `apps/api/src/routes/course-roster.ts`; `apps/worker/src/{index,alert-command}.ts` | – |
| T2 | AI settings: key and address saved together, port 443, trailing dot | #2459, #2417 (AI-settings part) | builder | Opus medium | `apps/api/src/ai/settings.ts`(+test), `apps/api/src/routes/admin-ai.ts` (GET/PUT only), `packages/contracts/src/ai.ts`(+test), `apps/web/src/admin/ai/**`, `e2e/admin-ai.spec.ts` | – |
| T3 | Assistant: scrub secrets, data markers, card note, 30-minute session-bound cards, re-check before running | #2469 (API), #2460, #2496 | builder | Opus medium | `apps/api/src/assistant/{loop,store,cards,retention,tools,diagnose,hub}.ts` + tests; `apps/api/src/triage/snapshot.ts`; `packages/observability/src/secret-shape.ts`(+test); `packages/contracts/src/chat.ts`(+test); `packages/db/src/migrations/0078_assistant_approval_session.ts`(+test), `migrations/index.ts`, `packages/db/src/schema-ai.ts` | – |
| T4 | One cap admission check before every paid call; charge the maximum | #2477 | builder | Opus medium | `apps/api/src/assistant/budget.ts`, `apps/api/src/ai/usage.ts`, `apps/api/src/triage/run.ts`, `apps/api/src/pricing/run.ts`, `apps/api/src/routes/admin-ai.ts` (Test handler), `apps/web/src/admin/ai/**`, `e2e/admin-ai.spec.ts`, `e2e/admin-ai-triage.spec.ts` + tests | T2, T9 |
| T5 | `refresh_processes` becomes `change`; catalog read-risk test | #2461, #2468 (code) | builder | Sonnet high | `apps/api/src/catalog/families/workspaces.ts`, `apps/api/src/catalog/catalog.test.ts`, new `apps/api/src/catalog/read-risk.test.ts`, `apps/api/src/mcp/{prompts,resources}.ts` (only if they describe refresh) | – |
| T6 | MCP: one allowance debit per call; audit skips only the per-key 429 | #2497 | builder | Opus medium | `apps/api/src/api-keys/gate.ts`(+test), `apps/api/src/catalog/run.ts`(+test), `apps/api/src/mcp/factory.ts`, `apps/api/src/mcp/server.test.ts`, `apps/api/src/routes/admin-alerts.ts` (tests or limiter only) | – |
| T7 | Notification bodies are strict; the form parser applies the reserved-key policy | #2499 | builder | Sonnet high | `packages/contracts/src/notifications.ts`(+test), `apps/api/src/routes/notifications.ts`(+test), `apps/api/src/server.ts` | – |
| T8 | No API provider key reaches a workspace in production | #2419 (API) | builder | Sonnet high | `apps/api/src/workspaces/{launcher-env,chat-agent-switch}.ts` + new tests, `apps/api/src/routes/terminals.ts` (the launch call only) | – |
| T9 | A newer price check supersedes stale proposals | #2500 | builder | Sonnet high | `apps/api/src/pricing/{run,store}.ts` + tests, `apps/api/src/routes/admin-pricing.ts`(+test) | – |
| W1 | Approval card: the expired state ("ask again") and the untrusted-text note | #2469 (UI) | ui-designer | Sonnet high | `apps/web/src/assistant/{ApprovalCard.tsx,ApprovalCard.test.tsx,assistant.css,useAssistant.ts}`, new `e2e/assistant-approvals.spec.ts`, `e2e/assistant-helpers.ts` | T3 |
| W2 | Wording: side conversations' promise, and institution-provided access turned off | #2468 (UI), #2419 (UI) | ui-designer | Sonnet high | `apps/web/src/chat/SidePanel.tsx`, `apps/web/src/help/content/{studentClaudeChat,studentCodexChat,student,admin}.tsx`, `apps/web/src/admin/agent-usage/AgentUsageTab.tsx`, `e2e/chat-side.spec.ts`, new `e2e/institution-access.spec.ts` | – |
| T10 | Wire the remaining callers: each caller's destination row, and the loop's maximum charge | #2417, #2477 (rest) | builder | Sonnet high | `apps/api/src/ai/{settings,model}.ts`, `apps/api/src/pricing/{run,fetch}.ts`, `apps/api/src/assistant/loop.ts` + tests | T1, T2, T3, T4 |
| D1 | Flaky approval card in the assistant-admin e2e, time-boxed to 90 minutes | #2397 | debugger | Opus high | `e2e/assistant-admin.spec.ts`, `e2e/assistant-helpers.ts`, and the narrow fix (likely `apps/api/src/assistant/hub.ts` or the fake model) | T3, W1, T10 |
| T11 | Fold: docs, STATUS, the migration list, docs/EPIC-87.md | – | builder | Sonnet high | `docs/**` | all |

**Waves.** Wave 1 runs T1, T2, T3, T5, T6, T7, T8, T9 and W2 together, with no file overlaps. Wave 2 runs T4 and W1. Wave 3 runs T10. Wave 4 runs D1, then T11.
The critical path is T3 → W1/T10 → D1.

## 2. Behaviour and tests for each task

**T1** (SPEC 24.1 "Outbound requests"; ADRs 0027 and 0052)
- Config: `ApiConfigSchema` and `WorkerConfigSchema` refuse `NODE_ENV=production` without `OUTBOUND_PROXY_URL`. The refusal is a refine with a message, in the pattern of `requireProductionHttps`.
- `createOutboundFetch(proxyUrl, destination)` takes a row from an exported `OUTBOUND_DESTINATIONS` table, kept in `outbound-fetch.ts` so that `index.ts` needs no edit. Each row has a name, a credential kind, `timeoutMs` and `maxBytes`.
- Redirects are never followed. The direct path uses `redirect: "manual"`; undici's request already does not follow them. A 3xx comes back to the caller as a failure.
- The response body is counted. Past `maxBytes` it errors and the stream is cancelled. A timeout aborts the call.
- A null proxy is allowed only outside production. Production cannot reach that branch because config refuses it.
- Rows to build: LTI key set, LTI token and roster (NRPS), AI provider (T10 wires it), price check (T10 wires it), alert delivery (webhook, Pushover, ntfy; SMTP keeps nodemailer's proxy with the row's timeout), account email, and OIDC sign-in.
- ACME (Caddy) and the preview framing probe do not use Node fetch. T1 says this in its report so T11 can document it in the table.
- `alertChannelsFromNotifyFile(file, proxyUrl)` keeps its signature, so `admin-alerts.ts` (T6) does not change.
- Roster binding is already built. T1 only adds missing tests: an unapproved origin gets no token request, and a page for another course is refused.
- Tests:
  - A redirect on a credentialed call sends no second request, credential or body. Use a local server that answers 302 and count its hits.
  - Production config without a proxy throws, for both the API and the worker.
  - A too-large body is refused.
  - A timeout is enforced.
  - Each caller's normal destination still works.

**T2** (SPEC 20.5 "The base address" and "What the provider receives"; #2469 decision, last code bullet)
- `isAiBaseUrl` refuses an explicit port other than 443. This also covers price sources.
- `isSiteOwnHost` and `hostOf` strip one trailing dot and lowercase the host before comparing.
- The PUT handler does everything in one transaction: `select … from ai_settings where id = 1 for update`, `loadAiSettings` against `trx`, plan, then write.
- A body with `key` must also carry `providerKind` and `baseUrl`, or it gets 400. The key is then saved with exactly the address in the same request, so no concurrent save can pair it with another provider. The AI page sends all three fields when a key is entered.
- A change of provider kind or of the normalised full address (origin plus path) without a new key clears the key and turns the feature off, audited with `key: "cleared"`. This replaces the current 409 `AI_KEY_REQUIRED`; see Choice 1.
- `modelClientFor` treats a saved address that fails the new validator as `incomplete`.
- Tests:
  - Two overlapping saves with different providers and synthetic keys never leave key A on provider B. Use two transactions with a barrier.
  - Changing the address clears the key.
  - `https://host:8443` and `https://<site-host>.` are refused.
  - Rotating the key on an unchanged provider works.
  - Playwright: the address-change message on the AI page.

**T3** (SPEC 20.5 "Cards" and "What the provider receives"; 24.1; 24.8; 25.10)
- Scrubbing: add `maskSecrets(text)` in `secret-shape.ts`, using the same patterns as `looksLikeSecret`, each match replaced by `[secret removed]`. It runs on every tool result in `loop.ts` before it is stored or sent, on Diagnose reads, and on the triage snapshot (log lines and alert detail) in `snapshot.ts`.
- Data markers:
  - `rebuildMessages` wraps each catalog tool result in `<untrusted-data>…</untrusted-data>`, escaping any marker text inside it.
  - The system prompt says that text inside the markers is data, not instructions.
  - The triage snapshot text is wrapped the same way.
- Card note: when a card is proposed after any catalog tool result has been stored in the conversation, it carries `untrustedNote: true`. Results from `guide_*` tools do not count.
- Contract: `PermissionCardFields` gains optional `expiresAt` (epoch ms) and `untrustedNote` (literal true). They are used only by the assistant; chat hosts never send them.
- Migration 0078:
  - Add `assistant_approvals.session_id text null references sessions(id) on delete set null`.
  - Expire every row that is still `pending`.
  - `insertApproval` stores `hashSessionToken(caller.run.sessionToken)`.
- Answering a card:
  - `claimApproval` adds the predicates `created_at > now() - interval '30 minutes'` and `session_id = <answering session>`.
  - An overdue answer resolves the card as expired, with the same events as the sweep (shared helper in `retention.ts`).
  - An answer from another session gets an error frame ("This card was shown in another sign-in. Ask again here.") and the card stays.
- Sweep: `APPROVAL_HOURS` becomes 30 minutes, and the sweep tick becomes 60 seconds.
- Re-check just before running an approved card:
  - `caller.allowed()` still passes.
  - The operation is resolved again for the approver's current role (the tools list) and the stored input is parsed again with the operation's schema. If either fails, the model gets a refusal and nothing runs.
  - The route then runs its own checks of the target (404 or 409 if it changed) as the session.
- Tests:
  - Synthetic secrets in an agent log reach the fake provider and the stored events only as markers, and normal text is kept.
  - Student text reaches the fake provider inside the markers.
  - A card proposed after a read carries the note.
  - With the sweep paused, a claim at 29:59 succeeds and a claim at 30:00 is refused.
  - A claim from another session is refused.
  - Two racing approvals execute once.
  - A workspace deleted between card and approval: nothing runs, and the model gets the route's refusal.
  - The migration test expires pending rows.

**T4** (SPEC 20.5 "The cap")
- `budget.ts` exports two functions:
  - `admitPaidCall(db, settings)` refuses when `usedThisMonth >= monthlyTokenCap`.
  - `chargeFor(usage | null, request)` returns the reported usage, or, when usage is missing or the call was interrupted, the maximum: UTF-8 bytes of the serialised request plus `maxOutputTokens` (Choice 3).
- `admitPaidCall` is called before each triage call, before each price-check source call (the loop stops before the next source), and before each of the Test's model calls.
- The Test still runs while the feature is off, but never past a spent cap. It answers with a `monthly-cap` stage or reason that the page shows.
- Tests:
  - At a spent cap the Test makes zero model calls (count them on the fake).
  - A price check stops before its next source.
  - A reply without usage, and an aborted stream, are charged the maximum.
  - Playwright: Test reports "This month's AI token cap is spent."

**T5** (SPEC 20.4; #2468 decision)
- `workspaces.refresh_processes` becomes `risk: "change"`.
- `read-risk.test.ts` asserts that every `read` operation is a GET, with an empty pinned list of exceptions plus a comment saying a new exception needs a reason.
- Tests:
  - A read-scope key gets `SCOPE_REQUIRED` and `requested_at` does not change.
  - A write-scope key can call it.
  - `toolsFor` of a Diagnose (read-only) conversation does not offer it.

**T6** (SPEC 20.4, 24.11, 24.13; as the #2497 body says)
- An in-process MCP call whose outer `/mcp` request already debited the key is marked trusted, using the random runner header pattern of SPEC 20.5. It skips the second debit but keeps fresh key resolution, the scope check and route limits.
- A flag set only by the per-key limiter decides whether the audit is suppressed.
- Tests:
  - One MCP call makes one debit and one operation audit row.
  - A route-level 429 writes a row; a per-key 429 writes none.

**T7** (SPEC 8.5, 24.1)
- Notification create and patch schemas become `.strict()`.
- Read-all and clear accept only an empty body or `{}`.
- The form-body parser is limited to the routes that use it, or applies the JSON parser's reserved-key check.
- Tests: unknown and reserved keys get 400 before any write, and ownership still comes from the session.

**T8** (SPEC 10.6; #2419 decision)
- `launcherFields(agent, nodeEnv)` returns no `institutionalEnv` when `nodeEnv === "production"`.
- A guard on the agent-client calls in `terminals.ts` and `chat-agent-switch.ts` throws `INSTITUTIONAL_KEY_REFUSED` if a production launch or switch body carries `institutionalEnv` or `previousInstitutionalEnv`.
- At API start in production with `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` set, log one warning naming the variable, never its value (Choice 5).
- Tests: with a synthetic key in env and production mode, the launch and switch bodies sent to a fake agent contain no key and the guard throws. In development, the key is still forwarded.
- Not built: per-student keys.

**T9** (SPEC 20.5 "Model prices")
- In one transaction: update the published row's `checked_at` and supersede every pending proposal for that model whose figures differ from the newest check, including when the newest check matches the published row.
- Accept updates only `status='pending'` rows.
- Test: the seed from the issue body. After a check that matches the published row, the old proposal is not pending and a later accept gets 409.

**W1**
- The card shows the note from `untrustedNote`: "Proposed after reading text that students wrote or their code produced. Check the inputs before you approve."
- At `expiresAt`, or when resolved with the expired output, the card hides Approve and Deny and shows "This approval expired. Ask again if you still want it." The text is announced through a polite live region and focus is not moved.
- Playwright, both themes, with axe:
  - Backdate `created_at` through the e2e DB helper, press Approve, and the card shows the expired text.
  - A scripted read followed by a change shows the note.

**W2**
- SidePanel text for both agents: "Answers from this chat and can't change your files. Tools that their own server marks read-only can still run here." Claude keeps "without tools".
- Help: the same promise in `studentClaudeChat` and `studentCodexChat`.
- Institution-provided access is off. The Agent usage tab (admin) and the admin Help say: "Institution-provided coding-agent access is off: Portikus does not yet issue a key to each student, and a shared key is never placed in a workspace. Students sign in with their own accounts." The student Help agent sign-in section says the same in student terms.
- The text is static (Choice 6).
- Playwright and axe on both pages.

**T10**
- Pass the AI row in `modelClientFor` and in `listModels`, and the price-check row in `pricing/run.ts` and `pricing/fetch.ts`. The price check is uncredentialed, so its existing checked redirects stay.
- `loop.ts` uses `chargeFor` in `settleStep`, including steps stopped by Stop.
- Tests: the AI client refuses a 3xx, and a stopped step is charged the maximum.

**D1**
- Reproduce with `--repeat-each=20` under load. Check #2524's hub fix first.
- Done when the spec passes 20 runs in a row. Otherwise report the cause found when the 90 minutes run out.

## 3. Choices the decisions leave open (recommended reading first)

1. **When the address changes and no new key is given.** I recommend clearing the key, as the decision says ("changing the address clears the key"), and comparing the full normalised address, not only the host. The other option keeps today's 409, which is stricter but contradicts the wording.
2. **When the 30 minutes start.** I recommend starting from `created_at`, because the card is sent to the socket in the same call. Adding a `shown_at` column is the other option; it buys nothing while there is always a socket. The session that "saw" the card is the session of the turn that proposed it.
3. **What "the maximum" charge is.** I recommend UTF-8 bytes of the request plus `maxOutputTokens`. This is a true upper bound, because a token covers at least one byte. A characters-divided-by-3 estimate is cheaper but not a maximum.
4. **What counts as untrusted text.** I recommend treating every catalog tool result as untrusted, since SPEC 20.5 already says names, titles and logs are student-written. A per-operation flag is the other option, but it touches every catalog family and collides with T5.
5. **What "refuses a launch that would" means.** I recommend never building the key in production and adding an unreachable guard that throws, plus a warning at startup. Refusing every Claude or Codex launch would block students who sign in with their own accounts. Refusing to start the API when those variables are set is a stricter option you may prefer. It would stop VM 140 if they are set there.
6. **The admin and student notice.** I recommend static text, because per-student keys do not exist, so the access is always off. An API field showing the state is worth adding only when per-student keys are built.
7. **The expired card's "ask again".** I recommend text only, with no button, since re-asking is a new message. A button that refills the composer is the other option.
8. **Opening the egress proxy for `serviceOrigins` hosts** (SPEC 24.1, STATUS:155). This is outside Todd's list, so I recommend leaving it out and filing an issue.
9. **Sealing the key to its provider and origin** (suggested in #2459). The row lock plus the key-requires-address rule closes the race, so I recommend not changing the seal context. Changing it would make VM 140's saved key unreadable.
