# Epic 92: Security batch 8, app code

Branch `epic/92-security-batch-8`, cut from main 41e0c6da. Milestone
"Security batch 8: app code" (27 issues), from the 2026-12-09 security
audit of main 41e0c6da. A fix batch, so there is no architect step. Where
an issue has a "Verification" section, the second reviewer's verdict and
fix win over the first reviewer's. Only T16 (the fold) edits
docs/STATUS.md, SPEC.md section 29 and this plan.

Epic 93 ("Security batch 9: infrastructure") runs in parallel. Epic 92
does not edit `infra/`, `packaging/`, `Caddyfile.j2`, `site.yml`,
`docs/INSTALL.md` or `docs/OPERATIONS.md`. Where a fix here needs one of
those, the task comments on the named Epic 93 issue instead.

Machines: L = linux-dev (this host, owns the rehearsal VM), P = pve1-dev
(at most 4 tasks at once), D = the desktop (WSL).

## Unverified issues

These say "Not independently verified". Their task first confirms the
problem with a failing test or a written trace through the code. If it
does not hold up, the task fixes nothing for it, explains why in the PR
body, and the fold closes the issue as not planned:
#2760, #2761, #2762, #2764, #2765, #2766, #2770, #2771, #2772, #2779,
#2780, #2781, #2782, #2783, #2784, #2792, #2795.

Verified (fix as the verification says): #2753, #2754, #2757, #2759,
#2763, #2768, #2769, #2789. Scan findings with a fixed remedy: #2801,
#2803.

## Migrations

Epic 92 may use only 0086 to 0089.

| Number | Task | Use |
|---|---|---|
| 0086 | T9 (#2789) | replace `retention_claim_student` so the claim also locks the student's course rows |
| 0087 | T4, only if needed | a stable session identity for sign-out (#2760) |
| 0088 | T5, only if needed | none expected (#2765 needs no schema: audit actions are not constrained) |
| 0089 | T10, only if needed | none expected (ruling: no durable operation row) |

Only T9 is expected to add a migration. A task that finds it needs its
reserved number stops and reports first, because registering a migration
edits `packages/db/src/migrations/index.ts`, which T9 also edits; the
orchestrator then starts that part after T9.

## Tasks

| Task | Issues | Owner, model | Machine | Files it may touch | Migration | Starts after |
|---|---|---|---|---|---|---|
| T1 status-push helper | #2753 | already running | already running | `apps/api/src` push sites (`preview/registry.ts`, `routes/ws.ts`, the coding-agent status push), a shared send helper, the backpressure code in `workspaces/terminal-pipe.ts`, tests | none | none (running) |
| T2 chat-image relay slot | #2754 | already running | already running | `apps/api/src/routes/files.ts` (chat-image route), `apps/api/src/workspaces/file-relay.ts`, maybe `apps/api/src/routes/project-download.ts`, tests | none | none (running) |
| T3 step-up on a missing session | #2757 | already running | already running | `apps/api/src/sessions/step-up.ts`, its callers' handling of the new state, tests | none | none (running) |
| T4 sessions and sign-in | #2759, then #2760, #2761, #2762, in that order | builder, Opus medium | L | `apps/api/src/sessions/*`, `packages/auth/src/plugin.ts`, `packages/auth/src/sessions.ts`, `packages/auth/src/links.ts`, `apps/api/src/route-policy.ts`, `apps/api/src/routes/auth.ts`, `apps/api/src/routes/links.ts`, `apps/api/src/routes/admin.ts` (re-enable path only), `apps/api/src/api-keys/staff-undo.ts`, `apps/api/src/server.ts` (hook order only), `apps/api/src/signin-throttle.ts`, `apps/web/src/shell/AppHeader.tsx` (logout only, if needed), their tests, `e2e/account-link.spec.ts` and a sign-out e2e spec; SPEC.md 5.1, 5.3, 24.11, 24.13 sentences these change | 0087 only if needed | T3, T1 (both may touch `server.ts` or the auth hook) |
| T5 LTI and courses | #2763, #2764, #2765, #2766 | builder, Opus medium | P | `apps/api/src/routes/courses.ts`, `apps/api/src/courses/removals.ts`, `apps/api/src/courses/roster.ts`, `apps/api/src/routes/lti.ts`, `packages/auth/src/lti/nrps.ts`, `packages/auth/src/lti/validate.ts`, their tests; the admin Audit tab's action list in `apps/web/src/admin` only if it names actions, with an e2e check; SPEC.md 5.2, 24.11 sentences these change. Not `apps/api/src/sessions/` (T4's) | 0088 only if needed | none |
| T6 terminal and message pipes | #2771, #2781, #2783 | builder, Opus medium | P | `apps/api/src/routes/terminals.ts`, `apps/api/src/workspaces/terminal-pipe.ts`, `apps/api/src/workspaces/message-pipe.ts`, `packages/agent-client/src/index.ts`, their tests, an e2e check of the invalid-folder message; SPEC.md 24.1 or 24.8 sentence if it states the wording | none | T1 (T1 may move the backpressure code out of `terminal-pipe.ts`) |
| T7 root-shell deadline | #2780 | builder, Sonnet high | D | `apps/api/src/root-shell/pipe.ts` and its test; SPEC.md 20.3 sentence on the grace period if it changes | none | none |
| T8 workspace hold budget | #2784 | builder, Sonnet high | D | `apps/api/src/routes/workspaces.ts` (hold routes only), `apps/api/src/rate-limit.ts`, their tests; the web hold control's error display; `e2e/guard-hold.spec.ts`; SPEC.md 6.4 sentence | none | none |
| T9 retention claim | #2789 | builder, Sonnet high | L | new `packages/db/src/migrations/0086_retention_claim_courses.ts` and its test, `packages/db/src/migrations/index.ts`, `apps/worker/src/student-retention.ts` and its test; SPEC.md 24.9 retention sentence | 0086 | none |
| T10 lifecycle audit | #2792 | builder, Opus medium | P | `apps/worker/src/lifecycle.ts`, `apps/worker/src/reconcile.ts`, their tests; SPEC.md 24.11 sentence if needed | 0089 only if needed | none |
| T11 keys, masking and MCP audit | #2768, #2769, #2770 | builder, Opus medium | P | `apps/api/src/agent-keys/upload.ts`, `apps/api/src/routes/admin-agent-keys.ts`, read-only use of `apps/api/src/ai/settings.ts` (an unseal helper may be exported from it), `packages/observability/src/secret-shape.ts` and its test, `apps/api/src/mcp/factory.ts`, `apps/api/src/mcp/caller.ts`, their tests; the AI tab's upload result in `apps/web/src/admin` if a new refusal reason needs text; `e2e/admin-agent-keys.spec.ts`; SPEC.md 10.6, 24.8 sentences | none | none |
| T12 workspace-agent paths | #2779, #2782 | builder, Opus medium | L | `apps/workspace-agent/src/files-route.ts`, `project-files.ts`, `chat-image.ts`, `projects.ts` (only to return the verified project handle), `beneath.ts` or `project-dir.ts` (only to add a descriptor-relative helper), their tests; SPEC.md 24.6 sentence | none | T2 |
| T13 Monaco Markdown | #2801, then #2772 | builder, Opus medium | D | `pnpm-workspace.yaml` (`overrides`, and `minimumReleaseAgeExclude` only if 3.5.0 is too new), `pnpm-lock.yaml`, `apps/web/src/lsp/content.ts`, `apps/web/src/markdown/sanitize.ts`, their tests, `e2e/code-help-safety.spec.ts`; SPEC.md 13.6 or 24.3 sentence on link schemes | none | none |
| T14 pinned-versions check | #2803 | builder, Sonnet high | D | `scripts/pinned-versions.sh`, `scripts/pinned-versions.test.ts`, its fixtures, `.github/workflows/pinned-versions.yml` (arguments only); SPEC.md 24.12 sentence listing the checked pins | none | none |
| T15 external port check | #2795 | builder, Opus medium | L | `scripts/external-port-check.sh` and a test beside it (new if none exists, in the style of `scripts/pinned-versions.test.ts`) | none | none |
| V1 rehearsal VM round | proof of the epic head, migration 0086 | infra, Opus medium | L, owns the VM | none (verification only) | every code task |
| T16 fold | all | builder, Sonnet high | L | docs/STATUS.md, SPEC.md section 29, this plan (deleted) | none | every task and V1 |

Only T13 touches `package.json`, `pnpm-workspace.yaml` or `pnpm-lock.yaml`.
Only T9 touches `packages/db/src/migrations/`. SPEC.md edits stay inside
each task's named sections.

Waves, only as a way to read the table: T1 to T3 are running; T5, T7, T8,
T9, T10, T11, T13, T14 and T15 start now; T4 starts when T1 and T3 have
merged, T6 when T1 has, T12 when T2 has; then V1; then T16.

## What done means, per task

**T4 sessions and sign-in.** Done when: the link callback computes the
upstream namespace with the existing `upstreamIssuerOf(...)` and refuses a
target whose `upstream_issuer` is set and differs, or is `removed`, with
`not_authorized` and the same denial audit as sign-in; an unreadable or
invalid site view fails closed in production on both sign-in and link,
with development mode unchanged (#2759). Sign-out is shown (by a failing
test or a written trace) to miss a just-rotated session or not; if it
does, sign-out revokes the session by its stable server-side identity,
a just-replaced token can only revoke its own session and stays invalid
for anything else, and open sockets of that session close (#2760). The
re-enable path is shown to use a stale role or not; if it does, the
target row is locked in the transaction and the proof requirement, the
staff alert and the undo marker come from the locked row, for browser and
key callers (#2761). The throttle's audit row is shown to lack the request
ID or not; if it does, a server-level `onRequest` hook registered before
the throttle sets the audit request-ID context, and a test asserts the
`auth.throttled` row carries the request log's ID (#2762). Each change has
a test that fails without it; the link refusal and sign-out are covered by
Playwright, dark theme first.

**T5 LTI and courses.** Done when: the remove transaction first takes
`select ... from lti_contexts where id = $1 for update`, the lift path does
the same if it has the reverse race, and a database concurrency test shows
a launch racing a removal always ends with the removal in force (#2763);
an unreadable next-page link becomes `NrpsError("bad_shape")`, the sync
records `invalid`, removes nobody and raises the failed-sync alert, while
an absent next link still ends the list (#2764); a changed course role
writes one per-member audit row (`course.role_changed`: user ID, course
ID, previous and new role, source `roster` or `launch`) in the same
transaction as the write, with the aggregate roster row kept and no IMS
claims, subjects or roster data stored (#2765); a malformed key-set entry
sets the failure time so the 30-second backoff applies, covered in the
existing clock-controlled cooldown tests (#2766). Unverified items are
confirmed first.

**T6 terminal and message pipes.** Done when: `INVALID_CWD` answers with a
fixed API-owned message ("That folder is not available in your
workspace.") and the same status and code as today, and a test shows an
agent-supplied error string never reaches the response (#2771); upstream
terminal close codes map through an allowlist to fixed reasons; both pipes
log a fixed failure class and trusted IDs, never the upstream error object
(so no `rawPacket` bytes), and a test with sentinel text in an upstream
JSON error, close reason and parser error property finds it in no response
and no log line (#2781); before the handshake, empty frames are dropped,
the queue has a frame cap of 256 as well as the byte cap, going over
either is handled as the byte cap's overflow is today, and the startup
flush respects the regular backpressure check, covered by a delayed
handshake with a flood of empty and tiny frames (#2783). The new message
is checked by Playwright, dark theme first.

**T7 root-shell deadline.** Done when: (after confirming) at most one
session check is in flight; a monotonic-clock deadline since the last
successful check, equal to the grace the code allows today, hangs up the
pipe through the existing hang-up path (maintenance tmux kept) even while
a check is still pending; input is not forwarded after the deadline; an
explicit revocation still sends END at once; a test with a check promise
that never settles proves it.

**T8 workspace hold budget.** Done when: (after confirming) setting a hold
spends the same per-account lifecycle budget as start, stop and restart; a
`PUT` equal to the stored hold is a no-op that writes nothing and audits
nothing; `DELETE` of an existing hold is always allowed (no budget), and
`DELETE` with no hold writes nothing; real changes stay audited; the
over-budget answer shows in the hold control the way a lifecycle 429 does
today, checked in `e2e/guard-hold.spec.ts`, dark theme first.

**T9 retention claim.** Done when: migration 0086 replaces
`retention_claim_student` so it also takes `FOR SHARE` on the student's
`lti_contexts` rows (through `lti_memberships`), making a course reopen
wait for the purge to commit; the worker's purge transaction runs `SET
LOCAL idle_in_transaction_session_timeout` to the stop timeout plus the
controller's 300-second delete allowance plus a margin; a test reopens the
course while the controller's delete is held and shows the reopen waits
and the purge finishes consistently; the migration test covers up and
down.

**T10 lifecycle audit.** Done when: (after confirming) provision, start,
stop and maintenance write their final state change and its outcome audit
row in one transaction, the rebuild and Docker reset path included; an
audit insert error after a successful controller call is not handled as a
controller failure; no durable operation row is added; tests cover a
failure between the two writes and an audit error after a good start.

**T11 keys, masking and MCP audit.** Done when: the agent-key upload
refuses, row by row, a key repeated within the file, a key equal to the
built-in AI key (unsealed from settings), and a key already held by
another student for that provider (unsealing that provider's existing
rows), each with its own reason shown in the upload result and checked in
`e2e/admin-agent-keys.spec.ts`, dark theme first, with keys built at run
time in tests (#2768); the private-key shape also matches the escaped form
`\"private_key\": \"...\"`, with one test of an escaped nested value
(#2769); after confirming, a denied MCP call's audit row records a catalog
operation name as is and anything else as an `unknown` marker with its
length, and the user agent is masked with the shared secret shapes and
capped at 200 characters; the single denied row, its request ID, key ID
and refusal code stay (#2770).

**T12 workspace-agent paths.** Done when: (after confirming each) the
`.portikus/` post-write maintenance opens `.git`, `.git/info` and the
exclude file relative to the held project handle, the file with no-follow
and non-blocking flags, checked to be a bounded regular file, and paste
cleanup uses descriptor-relative listing and deletion that refuses linked
directories (#2779); the chat-image read opens from a held home handle
(and the verified project handle for relative paths) without following a
swapped-in link, keeping the format, size and type checks on the opened
descriptor (#2782); tests swap a directory for a link between check and
use and show the read or write stays inside the project or home.

**T13 Monaco Markdown.** Done when: `pnpm-workspace.yaml` overrides
`dompurify` to 3.5.0, the lockfile has no 3.4.x, `pnpm audit` no longer
lists the two advisories, and the code-help hover and Markdown Playwright
specs (`code-help*.spec.ts`, `markdown*.spec.ts`, `chat-composer-markdown.spec.ts`)
pass (#2801); then, after confirming in a browser that an email autolink
renders as a clickable `mailto:` link in hover or completion
documentation, only `http:` and `https:` links render as links (others,
including automatic and reference links, render as plain text), images
stay off, and `e2e/code-help-safety.spec.ts` checks it, dark theme first
(#2772).

**T14 pinned-versions check.** Done when: `pins()` and `fetch()` also
cover Dex (`dex_version` in `infra/ansible/site.yml`, read only, against
the latest `dexidp/dex` release), the bundled Node (`NODE_VERSION` in
`scripts/build-deb.sh`, against the newest release of the same major line
from `nodejs.org/dist/index.json`) and distrobuilder
(`image_builder_distrobuilder_commit`, reported behind when the latest
`lxc/distrobuilder` release tag is not contained in the pinned commit, by
the GitHub compare API); the workflow passes the extra file; fixtures and
tests cover current and behind for each; SPEC.md 24.12 lists the new pins;
the task comments on #2803 that the Go toolchain line follows once Epic
93's #2755 pin is on main. Running the workflow by hand happens after the
epic merges.

**T15 external port check.** Done when: (after confirming) the script
scans every address the hostname resolves to, IPv4 and IPv6, plus any
address given as an argument (an origin behind a tunnel); every nmap run's
exit status is checked (no process substitution that hides it); any scan
that fails or an address family with no address makes the result
INCOMPLETE with a non-zero exit, never PASS; the output says UDP coverage
is limited to the listed ports and names each address scanned; tests use
a stub nmap. The install guide's wording goes to Epic 93 issue #2796 as a
comment (run the check once per public address; the firewall review covers
the other UDP ports).

**V1 rehearsal VM round.** Done when, on the epic head after every code
task has merged: `make rehearsal-hold`, `make install-test KEEP_VM=1`
(migration 0086 is new), `make rehearsal-snapshot`, the full smoke with
the kept Dex sign-in file and `make security-test`, all with 0 failures,
then `make rehearsal-release`. Never the lab VM.

**T16 fold.** Done when: STATUS.md has the epic's one-sentence entry, its
new open items one line each, and the fixed ones removed; SPEC.md section
29 has the Epic 92 entry; this plan is deleted; the PR body carries one
`Fixes #N` line per fixed issue, and the issues found not real are closed
as not planned with the reason.

## Rulings

Conservative readings where the issues leave a choice open. Each goes in
the epic PR under "Choices to confirm".

1. #2759: the verifier's narrow fix, not the suggested shared redesign.
   A missing or unreadable site view fails closed in production on both
   sign-in and link mode, as the verifier advises; the confirm step does
   not re-check (only an administrator carry-over changes the binding).
2. #2763: lock the course row with `FOR UPDATE` in remove (and lift, if
   it races the same way). Account-link membership transfers are left
   alone; no scenario needs them.
3. #2765: no migration; one new audit action, `course.role_changed`.
4. #2768: no fingerprint column and no backfill; unseal and compare at
   upload, as the verifier advises. Existing duplicates, if any, are an
   operator check after merge, not code.
5. #2769: widen the regular expression only; over-masking is acceptable.
6. #2770: keep the denied row; mask and cap rather than drop the user
   agent.
7. #2783: a 256-frame cap before the handshake, on top of the byte cap.
8. #2784: holds spend the lifecycle budget; clearing an existing hold is
   never refused.
9. #2789: the verifier's two small changes, not the durable claim design;
   a reopen that races a purge waits and the purge completes, since the
   data was announced for deletion 30 days earlier.
10. #2792: one transaction per transition; no durable operation ID and no
    intent row before the Incus call.
11. #2772: a non-HTTP link renders as plain text, not removed.
12. #2795: the INSTALL.md change goes to Epic 93 #2796 as a comment.
13. #2803: distrobuilder is compared with upstream's latest release tag,
    not every new commit on main, so the monthly report stays quiet
    between releases. The Go toolchain pin waits for #2755.

## Visible to a person (Playwright, dark theme first)

T4 (link refusal, sign-out), T6 (invalid-folder message), T8 (hold
budget), T11 (agent-key refusal reasons), T13 (hover and documentation
links), and T5 only if the Audit tab lists action names. T2 may show a
busy answer for chat images; T1 and T3 are not visible beyond existing
messages.

## Reviews

Once T4, T5, T6 and T11 have landed, on a read-only worktree of the epic
head: code-reviewer (always), security-reviewer (auth, file APIs, the
workspace agent, WebSocket relays; against SPEC.md 24.1, 24.2, 24.6, 24.8,
24.11, 24.13), a11y-reviewer (T4, T6, T8, T11, T13 web changes). A short
second pass covers what lands after.

## After the epic merges

- Run `.github/workflows/pinned-versions.yml` once by hand
  (`workflow_dispatch`), as #2803 asks.
- Refresh the rehearsal snapshot to main (epic-run step 15).

## Risks and cross-epic notes

- Epic 93's #2767 (staff-change alerts from a key) is likely to touch
  `apps/api/src/api-keys/staff-undo.ts`, which T4 may edit for #2761.
  Whichever epic merges second resolves it.
- Epic 93's #2800 changes `NODE_VERSION` in `scripts/build-deb.sh` and
  #2755 changes `dex_version` in `site.yml`; T14 only reads them, and its
  tests use fixtures, so neither breaks it.
- dompurify 3.5.0 may be newer than `minimumReleaseAge` allows; T13 then
  adds one `minimumReleaseAgeExclude` line with a comment naming #2801.
- T4 carries four issues in order on one branch; if it runs long, the
  orchestrator may land #2759 as its own PR first.

## Task agent rules (every task)

- In your worktree: `git fetch origin && git reset --hard <base from your
  prompt>`, then `git switch -c task/92-<short-name>`. Keep the worktree
  until your PR merges.
- Node: the .nvmrc version first on PATH. `corepack pnpm install
  --frozen-lockfile`; `corepack pnpm` for every pnpm command. A fresh
  worktree needs `corepack pnpm build` before e2e.
- Database tests: a private, fresh test database named after your task
  (docs/WORKFLOW.md, "Local PostgreSQL for database tests").
- Scratchpad: a subfolder named after your task.
- Tests first: a fix starts with a failing test that reproduces it. For an
  unverified issue, that test (or a written trace) is the confirmation; if
  the problem does not hold up, say so in the PR body and fix nothing.
  Anything a person can see ships with Playwright tests, captured and
  checked in dark mode first.
- Verify the way CI does: merge the current epic head into your branch;
  run the unit suite as CI shards it (both shards, with
  `TEST_DATABASE_URL` set), `node scripts/check-changed-coverage.mjs`
  against the epic branch, the full `corepack pnpm lint`, `corepack pnpm
  typecheck`, `node scripts/check-comment-history.mjs`, and every
  Playwright spec for each page your change touches. On linux-dev run e2e
  with 4 workers and only when the load average is under 4.
- A failure near your code is yours until it is shown to fail the same
  way on the base without your change.
- Build synthetic keys and secrets in tests at run time, never as
  literals.
- Do not edit docs/STATUS.md, this plan, or SPEC.md section 29. Edit only
  the SPEC.md sections your row names. Put a proposed STATUS line in the
  PR body.
- Never `git add -A`; stage paths explicitly. No attribution lines. Never
  force-push.
- PR into `epic/92-security-batch-8`, not main. Body: `Refs #N`, the
  SPEC.md section served, how it was verified, the STATUS line, and
  "Choices to confirm". Do not merge or wait for the merge; report as
  soon as it is open.
- Stay inside your listed files; name any exception in the report.
- Never touch the lab VM (VM 140) or the retired pilot VM. Only V1 uses
  the rehearsal VM.
- Report: PR number, head commit, what was built and left out, which
  unverified issues were confirmed or not, test commands with results.
