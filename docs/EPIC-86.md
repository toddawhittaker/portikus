# Epic 86: Security batch 4: LTI and courses

Epic branch `epic/86-lti-courses`, cut from `main` at `d1d848c8`. GitHub
milestone "Security batch 4: LTI and courses", 14 issues from the December
2026 security review. This plan lives only on the epic branch; the fold
task (T10) moves its lasting rules into SPEC.md and deletes it
(WORKFLOW.md, "Epic plans"). Run as an AFK epic: the maintainer asked for
it to run through to a green epic pull request without a plan stop, and
merges main himself.

## 1. Goal

Close each issue to its decision comment (#2410 and #2415 of 2026-12-03;
#2467's "Decision changed" comment, option A) or, for the code findings,
to the correct behaviour the issue body describes, checked against the
SPEC.md section it cites. The decided requirements are already in SPEC.md
5.1 (#2410) and 5.2 (#2467, #2415). Fix the defect named, nothing wider.

## 2. Rulings on choices the issues leave open

Each is the conservative reading; all are listed under "Choices to
confirm" in the epic pull request.

1. **#2415 daily sync runs in the API, not the worker.** Only the API holds
   the LTI tool key (`root:portikus 0640`), the platforms files and
   `roster.ts`; moving the sync into the worker would widen who can read
   the key. The job copies the weekly digest's pattern
   (`apps/api/src/digest/`). SPEC 5.2 and ADR 0058 are reworded by the
   fold. Moving it later is cheap.
2. **Run time.** 04:00 server local time (the digest's notion of site
   local time). A 10-minute tick picks up courses whose
   `roster_synced_at` is before the latest 04:00. Only the daily job's
   failures count toward the two-day alert; the Course page's sync on
   visit and its button stay.
3. **#2430 approved roster origins.** A registration gains an optional
   `serviceOrigins` list (HTTPS origins, no path, at most 10; `http` only
   for the mock). The approved set is the origins of `issuer`,
   `authLoginUrl`, `keysetUrl`, `authTokenUrl` plus `serviceOrigins`. An
   unapproved roster URL gets no token request and records the existing
   `invalid` result. Every roster page must carry a matching
   `context.id`. Requiring the proxy in production, the per-caller
   destination table and opening Squid for these hosts stay with #2417.
4. **#2434 stale sync.** `lti_contexts.updated_at`, `nrps_url` and
   `platform_client_id` read before the fetch are compared under the lock;
   on a mismatch the sync retries once, then stops with no change and no
   failure counted. A launch that omits the NRPS claim keeps the stored
   URL (`coalesce`); nothing invalidates it automatically.
5. **Removal mark is a table**, `lti_membership_removals`, not a column:
   the remove route deletes the membership and writes the mark in one
   transaction, so no existing membership query needs a new filter.
6. **Who gets the post-course view** is decided by memberships, so an SSO
   account linked to a course account is included; only `student`-role
   accounts with at least one membership and no open course. Staff and
   accounts with no membership are never gated (assumption c).
7. **Post-course allow list:** `POST /workspaces`, `GET /workspaces/:id`,
   `POST /workspaces/:id/start`, `GET /workspaces/:id/projects`,
   `GET /workspaces/:id/projects/:pid/download`, each GET with its HEAD.
   Everything else answers 403 `COURSE_CLOSED`, sockets and the preview
   gateway included. Archived projects are listed too. The page polls; no
   presence socket.
8. **Closed courses.** A student who is also in an open course and
   launches from the closed one gets the normal workspace (assumption
   a). Instructors may still press "Sync roster" on a closed course; the
   daily job skips it.
9. **Shares.** One open share per project stays (existing unique index).
   Starting a share for another course while one is open answers 409;
   for the same course it keeps the open share. Backfilled shares whose
   owner has no course membership are ended by the migration.
10. **#2483.** `/lti/launch` issues a session only with
    `Sec-Fetch-Dest: document`; a headerless launch gets the refusal page
    (every supported browser sends the header).
11. **#2481.** `aud` must be the client ID, alone or as the only array
    entry; `azp`, when present, must equal the client ID. A `roles` array
    is required; an empty one is allowed.
12. **Key rule (#2415).** Applies to accounts whose issuer starts with
    `lti:` (and SSO accounts relying on a linked course account's staff
    role): creating, renewing and using a key requires a current
    instructor membership. Instructor memberships in closed courses still
    count.
13. **#2431 scope.** Administrators are left out of share and live-help
    gates, audiences and lists only. Course pages, roster and profile keep
    `teachesCourse` (SPEC 5.2 lets an administrator see any course).
14. **#2410 on an installed site.** The decision comment does not cover a
    site that already holds a duplicate. The parser refuses the duplicate
    and the API, at start, refuses to load the admin-page entry that
    duplicates an issuer (operator file wins; two duplicates in one file
    load neither), logging a message that names both and says which to
    remove. Nothing is deleted or rewritten.

## 3. Migrations (preassigned; all owned by T0)

- **0073** `lti_login_states.target_link_uri`, `deployment_id` (nullable
  text) for #2481.
- **0074** `project_shares.course_id` (uuid, references `lti_contexts`,
  cascade). Backfill: the owner's membership with the newest
  `lti_memberships.last_launch_at` (tie: lowest context id); open shares
  with no course are ended; check constraint "open share has a course";
  partial index on open shares by course.
- **0075** `lti_contexts.closed_at` (timestamptz null), `closed_by` (uuid,
  references users, set null on delete), `roster_failed_days` (smallint
  not null default 0); new table `lti_membership_removals (context_id,
  user_id, removed_at, removed_by)`, primary key on the first two,
  cascading.

## 4. Tasks

| Task | Issues | Owner, model | Machine | Starts after |
|---|---|---|---|---|
| T0 Schema | (0073-0075) | builder, Sonnet high | linux-dev | none |
| T1 LMS registration | #2410, #2430 (registration half) | builder, Sonnet high | desktop | none |
| T4 Staff authority | #2475, #2415 key rule, #2431 gates, #2432 sessions | builder, Opus medium | pve1-dev | none |
| T2 Launch checks | #2481, #2482, #2483, #2431 and #2432 launch parts, #2484 claim | builder, Opus medium | linux-dev | T0 |
| T3 Deep Linking picker | #2484, #2485 | builder, Opus medium | desktop | T2 |
| T5 One course per share | #2467, #2433 | builder, Opus medium | pve1-dev | T0, T4 |
| T8 Post-course gate API | #2415 gate | builder, Opus medium | pve1-dev | T0, T4 |
| T6 Roster sync | #2434, #2430 (sync half), #2415 daily sync, sticky removal at launch, closed launch | builder, Opus medium | linux-dev | T0, T1, T2 |
| T7 Close course and removals API | #2415 close, reopen, lift | builder, Opus medium | pve1-dev | T0, T4, T5 |
| T9 Course UI | #2415 web | ui-designer, Opus medium | desktop | T6, T7, T8 |
| T10 Fold | docs | builder, Sonnet high | linux-dev | all |
| V Rehearsal VM | proof | infra, Opus medium | linux-dev | V1 after T0; V2 after T9 |

### Files each task may edit

- **T0:** `packages/db/src/migrations/0073_lti_login_target.ts`,
  `0074_share_course.ts`, `0075_course_close.ts` (each with `.test.ts`),
  `packages/db/src/migrations/index.ts`, `packages/db/src/schema.ts`,
  `packages/db/src/schema-lti.ts`. Done: up and down on a fresh database,
  backfill cases tested (one course, two courses by last launch, no
  course ends the share), app typecheck green with no app edits.
- **T1:** `packages/auth/src/lti/platforms.ts`, `platforms-check-main.ts`
  (+ tests), `apps/api/src/lti/deps.ts`, `apps/api/src/routes/admin-lms.ts`,
  `packages/contracts/src/site.ts` (LMS block only),
  `apps/web/src/admin/signin/{lms-form.ts,LmsDialog.tsx,LmsGroup.tsx}`
  (+ tests), `packaging/site/site_values.py`, `site_proxy.py` (+ tests),
  `e2e/admin-lms.spec.ts`. Done: duplicate issuer refused in one file and
  across both files by the parser, `PUT /admin/lms` (400), the form ("This
  issuer is already registered") and the site job; ruling 14 at start;
  `findPlatform` by issuer; `serviceOrigins` in all four schemas and an
  exported helper that returns a registration's approved origins. Unit
  tests for each duplicate case; Playwright for the page error and a
  `serviceOrigins` round trip. T1 also rewrites the INSTALL.md
  "Planned (#2410)" paragraph (near line 311) in the present tense; that
  paragraph is its only `docs/` edit.
- **T2:** `packages/auth/src/lti/{validate,login,state,roles}.ts` (+ tests),
  `packages/auth/src/index.ts`, `apps/api/src/routes/lti.ts` (login, the
  head of `/lti/launch`, `linkedLaunch`), `packages/mock-lms/src/*`,
  `e2e/lti-helpers.ts`, `e2e/lti-negative.spec.ts`, `e2e/lti-frame.spec.ts`,
  `e2e/lti-launch.spec.ts`. Done: state stores and compares target and
  deployment hint; rulings 10 and 11; non-empty `kid`, finite `exp`/`iat`,
  `nbf` honoured; JWKS body cap 64 KiB, 20 keys, 30-second per-URL backoff
  after failure, rotation still works; Deep Linking claim gains
  `acceptPresentationDocumentTargets` (required, validated); `linkedLaunch`
  refuses an administrator before any membership write and refuses a
  disabled source course account. Unit tests and a mock-LMS defect for
  each; Playwright: refusal and no session cookie per defect, new-tab flow
  still works.
- **T3:** `apps/api/src/lti/{deep-link,starter}.ts` (+ tests),
  `apps/api/src/routes/lti-deep-link.ts`,
  `packages/auth/src/lti/deep-linking.ts`, `packages/contracts/src/project.ts`
  (starter URL schema only), `e2e/lti-deep-link.spec.ts`,
  `e2e/lti-starter.spec.ts`. Not `mock-lms` or `lti-helpers.ts`. Done:
  deployment re-checked before consuming the handle and signing; response
  honours supported presentation targets; starter URL parsed first,
  credentials and malformed hosts give an editable error without
  consuming the handle; naming and audit use the parsed value; Playwright
  corrects the URL in the same picker, then exactly one submit succeeds.
- **T4:** `packages/auth/src/{sessions,api-keys}.ts` (+ tests),
  `apps/api/src/routes/api-keys.ts`, `apps/api/src/api-keys/gate.ts`,
  `apps/api/src/courses/membership.ts`, `apps/api/src/routes/course-live-help.ts`,
  `apps/api/src/admin/users.ts`, new `e2e/staff-authority.spec.ts`. Done:
  `roleFromProvider` drops the LTI exclusion and its pinning test is
  updated; the linked-session check requires the source course account to
  be enabled; disabling a user ends sessions and preview sessions whose
  `course_user_id` is that user; ruling 12 at create, renew and use;
  `sharesCourseWith` and `liveHelpAudience` leave out administrators
  (covers shared reads, live-help gate, invitations, lists, socket
  re-checks and the preview gateway); DB tests per gate with an
  administrator holding an instructor membership, and an LTI session aged
  past 12 hours under a 24-hour lifetime; Playwright for the issues'
  flows.
- **T5:** `packages/contracts/src/shares.ts`,
  `apps/api/src/routes/{project-shares,course-shares}.ts`,
  `apps/api/src/workspaces/{shared-scope,project-share}.ts`,
  `apps/api/src/live-help/sessions.ts`, `apps/api/src/testing/matrix-samples.ts`,
  `apps/web/src/projects/ShareDialog.tsx` (+ test),
  `e2e/project-share.spec.ts`, `e2e/shared-project.spec.ts`. Done: start
  takes `{courseId}` (required with several courses, filled with one,
  must be the owner's course); reads and course lists filter on
  `course_id` and a current non-administrator instructor, re-checked on
  every read; ruling 9; both grant-creating transactions lock the project
  row `FOR UPDATE` and recheck `active` (#2433); picker only with several
  courses, warning always; tests the issues list plus both archive
  orderings.
- **T8:** `packages/auth/src/{plugin,types,sessions}.ts`,
  `packages/contracts/src/auth.ts`, the `/auth/me` route, authorization
  matrix tests. Done: a fifth gate `COURSE_CLOSED` from
  `AuthUser.postCourse` computed in the session query (ruling 6), allow
  list of ruling 7; tests refuse terminals, files, agent, preview grants,
  socket upgrades and the preview gateway, allow the list, download and
  start; a student in an open course, staff and no-course accounts are
  never gated; `/auth/me` carries `postCourse`.
- **T6:** `apps/api/src/courses/roster.ts`, new
  `apps/api/src/courses/daily-roster.ts`, `apps/api/src/index.ts`,
  `apps/api/src/routes/{lti,course-roster}.ts`, `packages/auth/src/lti/nrps.ts`,
  `packages/auth/src/index.ts`, `packages/mock-lms/src/*`,
  `e2e/lti-helpers.ts`, `e2e/course-roster.spec.ts`,
  `e2e/lti-mock-services.spec.ts`. Done: rulings 2, 3 (sync half), 4;
  `recordMembership` in one transaction; daily job with alerts through
  `notifyAdministrators` (two-day failure once; `no_instructor` naming the
  course, at most daily); a launch with a removal row signs in without a
  membership; a launch into a closed course ignores starter links and
  goes to `/`. Tests with a fake clock and fake LMS: success, failure,
  partial, `no_instructor` alert, two-day alert once, stale interleave,
  wrong context gives zero membership writes, unapproved origin gives
  zero token requests; Playwright for the issues' roster cases.
- **T7:** `apps/api/src/routes/{courses,admin-courses,project-shares}.ts`,
  new `apps/api/src/courses/close.ts`, `apps/api/src/courses/membership.ts`,
  `apps/api/src/live-help/sessions.ts`, `apps/api/src/route-policy.ts`,
  `apps/api/src/catalog/families/{courses,people}.ts`,
  `apps/api/src/testing/matrix-samples.ts`, `packages/contracts/src/courses.ts`.
  Done: `POST /courses/:courseId/{close,reopen}` (course instructor) and
  `POST /admin/courses/:courseId/{close,reopen}`; one transaction sets
  `closed_at`/`closed_by`, audits `course.closed`/`course.reopened`, ends
  the course's open live-help sessions (sockets closed after commit);
  share and live-help starts lock the course row `FOR SHARE` and refuse a
  closed course; audiences list open courses only; remove writes the
  removal row; lift routes `POST /courses/:courseId/members/:userId/lift`,
  `GET /admin/courses/:courseId/removals`,
  `POST /admin/courses/:courseId/members/:userId/lift`, audited
  `course.removal_lifted`; members list shows `status: "removed"`;
  `closedAt` on course list and summary; unit and DB tests including
  races against a close.
- **T9:** `apps/web/src/course/*`,
  `apps/web/src/admin/signin/{CoursesGroup*,queries.ts}`, new
  `apps/web/src/course-closed/`, `apps/web/src/router.tsx`,
  `apps/web/src/useMe.ts`, new `e2e/course-close.spec.ts`,
  `e2e/course-remove.spec.ts`, `e2e/a11y-course.spec.ts`. Done: Playwright
  closes a course, launches as the student, sees only the download view,
  downloads a project, reopens as the instructor and sees full access
  return; also a student with a second open course; remove, relaunch
  (stays removed), lift; administrator close, reopen, lift; both themes.
  a11y-reviewer pass before merge.
- **T10:** `docs/SPEC.md` (5.2 wording for ruling 1, section 7 closed
  state, section 26 entries for 0073-0075, 24.x as needed),
  `docs/INSTALL.md` (`serviceOrigins`), ADRs 0025 and 0058, `docs/ADMIN-GUIDE.md` (close,
  reopen, lift), `docs/STATUS.md`; deletes this plan. No other task edits
  `docs/` except T1's one INSTALL.md paragraph.

### Shared files and landing order

| File | Owners in order |
|---|---|
| `apps/api/src/routes/lti.ts` | T2, then T6 |
| `packages/auth/src/sessions.ts` | T4, then T8 |
| `apps/api/src/courses/membership.ts` | T4, then T7 |
| `routes/project-shares.ts`, `live-help/sessions.ts`, `testing/matrix-samples.ts` | T5, then T7 |
| `packages/auth/src/index.ts`, `packages/mock-lms/src/*`, `e2e/lti-helpers.ts` | T2, then T6 |
| `packages/db/**` | T0 only |

Issues split across tasks close when the last part lands: #2431 after T2,
T4, T5; #2432 after T2, T4; #2430 after T1, T6; #2415 after T4, T6-T9.

## 5. Rehearsal VM (V, one infra agent)

`make rehearsal-hold` before the first VM command, `make
rehearsal-release` when done (on failure too). Never VM 140.

- **V1, after T0 lands: upgrade proof on data.** Roll back to the kept
  "ready" snapshot (main), register the mock LMS, seed through mock
  launches a student in two courses with an open share and a student in
  one course with an open share, then `make deploy-app` the epic head and
  check each share's `course_id` (most recent launch; only course).
- **V2, after T9 lands: full proof.** `make install-test KEEP_VM=1` on the
  epic head, `make rehearsal-snapshot`, save the sign-in file as the kept
  one (0600), mock LMS registered so the smoke's LTI checks run, full
  smoke with the Dex sign-in file, `make security-test`. Reruns after
  fixes roll back to the snapshot. Leave the VM and snapshot in place.

## 6. Left out

Everything #2417 owns (proxy required in production, the destination
table, Squid for `serviceOrigins` hosts, Deep Linking return-URL binding);
retention deletion (#2474, which only needs `closed_at`); dropping the
Course page's sync on visit; more than one open share per project.

## 7. Shared rules for task agents

- In your worktree: `git fetch origin && git reset --hard <base from your
  prompt>`, then `git switch -c task/86-<short-name>`.
- Node: the `.nvmrc` version first on PATH. `corepack pnpm install
  --frozen-lockfile`; use `corepack pnpm` for every pnpm command. A fresh
  worktree needs `corepack pnpm build` before e2e.
- Database tests: a private, fresh test database named after your task
  (WORKFLOW.md, "Local PostgreSQL for database tests").
- Scratch files: a folder named after your task, never shared.
- Tests first: a bug fix starts with a failing test. Design tests from the
  SPEC.md invariant. Anything a person can see ships with thorough
  Playwright tests.
- Verify the way CI does, so the PR goes green on its first run. Before
  opening the PR, merge the current epic head into your branch. Run the
  unit suite as CI shards it (both shards, `TEST_DATABASE_URL` set) and
  `node scripts/check-changed-coverage.mjs` against the epic branch (80%
  of changed lines). Run every Playwright spec for each page your change
  touches, including specs other tasks wrote. At most two Playwright runs
  on one machine at once.
- A failure near your code is yours until it is shown to fail the same way
  on the base without your change.
- Before the PR: `corepack pnpm typecheck`, `corepack pnpm lint`,
  `node scripts/check-comment-history.mjs`, affected tests green. Report
  commands and counts.
- Do not edit `docs/STATUS.md`, this plan or SPEC.md. Put a proposed
  STATUS line (one sentence delivered, any new open items) in the PR body.
- Never `git add -A`; stage paths explicitly. No attribution lines. Never
  force-push; merge the epic branch in to catch up.
- PR into `epic/86-lti-courses`, not main. Body: `Refs #N`, the SPEC.md
  section served, how it was verified, the STATUS line. Do not merge and
  do not wait for the PR to land; report as soon as it is open.
- Stay inside your listed files; name any exception in the report.
- Never touch VM 140 or the retired pilot VM. Only the V agent uses the
  rehearsal VM.
- If a choice is left open that this plan and the issue do not settle,
  take the conservative reading, say so in the PR body under "Choices to
  confirm" and in your report, and keep going. Stop only for something
  unsafe.
- Stop your own monitors and background jobs before your final report;
  wait for long runs in the foreground.
- Report: PR number, head commit, what was built and left out, test
  commands with results, choices made.
