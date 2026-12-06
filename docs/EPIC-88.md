# Epic 88: Security batch 6: workspaces and files

Epic branch `epic/88-workspaces-files`, cut from `main` at `b5158431`.
GitHub milestone "Security batch 6: workspaces and files", 13 issues: 12
findings from the December 2026 security review and feature request #915.
This plan lives only on the epic branch; the fold task (T11) moves its
lasting rules into SPEC.md and deletes it (WORKFLOW.md, "Epic plans"). Run
as an AFK epic through to a green epic pull request; the maintainer merges
main.

## Goal

Close each finding to the behaviour its body describes under "Done when",
checked against the SPEC.md section it cites, with the smallest change that
meets it. #2444 is reduced to its "listener stays student-controlled" half
(a broker proposal is filed as a new issue and #2444 stays open). #915 is
not built: a proposal is posted on it and it stays open.

## Rulings on choices the issues leave open

Each is the conservative reading; all are listed under "Choices to
confirm" in the epic pull request.

1. Project-row budget (#2445): SPEC.md gives no figure, so **500 project
   rows per workspace** (active, archived and missing together). Real class
   use is a handful to a few dozen. At the budget, discovery stops adding
   rows (the listing still answers) and an explicit create answers 409
   `PROJECT_LIMIT` with a fixed message.
2. Retention (#2445): a `discovered` row that has been missing for 30 days
   is deleted at reconciliation only if it has no recovery points, no shares
   (open or ended), no check runs, no live-help sessions and no saved layout
   or terminals. Every other row is kept forever. Created, cloned and
   template rows are never deleted by retention.
3. Directory identity (#2439): no migration is needed, because the project
   row already stores the directory identity (SPEC.md 7.6). A row whose
   recorded identity differs from the live directory's, and that cannot be
   relocated to its own identity, is returned `missing: true`. The API sends
   the expected identity with shared reads and destructive project and file
   operations; the agent checks it on the directory handle it uses and
   answers `PROJECT_NOT_FOUND` on a mismatch. A row with no recorded identity
   keeps today's behaviour until the next listing records one.
4. Error text (#2476): the agent sorts Git failures into a few fixed codes
   (authentication needed, repository not found, network unreachable, timed
   out, too much output, disk full, other) and the API answers each with a
   fixed, useful message. Git's own text no longer reaches the browser.
5. Credential-bearing clone URLs (#2476): a URL with a user name and
   password, or a query or fragment, is refused by the shared contract
   check. A bare `user@` (as in `git@host:path` or `https://user@host`)
   stays allowed.
6. Read-only Git (#2490): status and diff run with filters, `fsmonitor`,
   hooks, external diff and textconv, `core.sshCommand`, `core.pager` and
   credential helpers turned off through `-c` overrides and environment;
   a repository whose `.gitattributes` needs a filter shows the file as
   Git reports it without running the filter.
7. Relay budgets (#2441): editor reads 2 MiB and 30 s; downloads keep their
   size rule and get an idle deadline of 60 s with no total limit (SPEC.md
   7.6 says a project download has no size cap); upload acknowledgements
   64 KiB and 30 s; error bodies 16 KiB and 10 s; at most 4 raw relays in
   flight per workspace (a fifth answers 429 `TOO_MANY_RELAYS`).
8. WebSocket budget (#2440): at most 20 messages a second per socket are
   parsed, the rest are dropped before parsing; one database operation in
   flight per socket, later presence updates coalesced to the newest.
9. #2444: the in-container bearer stays the transport credential (ADR
   0009). No privileged broker is built. The architect's audit list decides
   which API code paths change (task T10).
10. Hard links (#2442): a shared read, and an owner read of a secret-looking
    path (SPEC.md 24.6 list), refuses a regular file with more than one link
    (answered as missing). Owner reads of other files allow hard links.

## Machines

pve1-dev (at most 4 at once): T1, T5, T8, then T3 and T6b. Desktop: T2, T4,
T9, then T7. linux-dev: T6a, D1, A1, A2, T10, T11 and the rehearsal VM.
At most two Playwright runs per machine at once.

## 1. Tasks

One migration is preassigned: **0079** (T6a). **0080** is held for T6b only
if it finds one is needed after all; any other task that needs one stops and
asks. Each task may update the SPEC.md subsection its behaviour changes
(named in its row); no task edits docs/STATUS.md or SPEC.md section 29.

| id | title | closes | owner | model | files it may touch | starts after |
|---|---|---|---|---|---|---|
| T1 | Path confinement on handles: anchored projects root, fstat on the open handle, no hard links on shared and secret reads, staged extraction; expected directory identity check | #2442, #2439 (agent part) | builder | Opus high | `apps/workspace-agent/src/{files,projects,extract,inside}.ts` and the agent route files that read the identity header; new agent helper files; new tests (not `projects-archive.test.ts`); SPEC.md 7.6, 24.6 | – |
| T2 | One bounded-read helper; checks loader and diff side use it | #2443 (checks, diff) | builder | Opus medium | new `apps/workspace-agent/src/bounded-read.ts`(+test), `checks-route.ts`, `diff-side.ts` + tests; SPEC.md 18.1 | – |
| T3 | Editor reads and ETag hashing through the helper; conditional saves serialized | #2443 (editor), #2489 | builder | Opus medium | `apps/workspace-agent/src/files.ts` + tests, editor conflict e2e spec; SPEC.md 13.5 | T1, T2 |
| T4 | Read-only Git policy for status and diff; no Git stderr in agent logs | #2490, #2476 (git.ts part) | builder | Opus medium | `apps/workspace-agent/src/{git,git-runner}.ts` + tests (`git-baseline.ts` read only); SPEC.md 12.1, 12.6 | – |
| T5 | File relays: separate time and byte budgets, per-workspace relay limit, cancel on disconnect | #2441 | builder | Opus medium | `apps/api/src/routes/{files,project-download}.ts`, `apps/api/src/workspaces/file-relay.ts`, `apps/api/src/agent-client.ts` + tests; SPEC.md 11.2, 24.2 | – |
| T6a | Project-row budget, paged listing and reconciliation, retention | #2445 | builder | Opus medium | `apps/api/src/routes/projects.ts` (listing, discovery, create), migration `0079`, `packages/db/src/{schema*.ts,migrations/index.ts}`, contracts error code, the projects-list UI message, new e2e spec; SPEC.md 7.6, 24.2 | – |
| T6b | Directory identity: mark missing, bind shared reads and destructive operations | #2439 (API part) | builder | Opus medium | `apps/api/src/routes/projects.ts`, `apps/api/src/workspaces/shared-scope.ts`, `apps/api/src/routes/course-shares.ts`, `apps/api/src/workspaces/project-scope.ts`, `apps/api/src/agent-client.ts` + tests; SPEC.md 7.6 | T1, T5, T6a, T7 |
| T7 | Fixed agent error messages, no workspace text in logs, credential URLs refused, clone messages stay useful | #2476 | builder | Opus medium | `apps/workspace-agent/src/{projects,errors}.ts` (clone and error paths), `apps/api/src/workspaces/project-scope.ts`, `apps/api/src/routes/reinstall-note.ts`, `packages/observability/src/fastify.ts`, `packages/contracts/src/project.ts` + tests, clone dialog and its e2e; SPEC.md 7.6, 24.8 | T1, T4 |
| T8 | WebSocket message budget, one database operation per socket, non-overlapping watcher polls | #2440 | builder | Opus medium | `apps/api/src/routes/ws.ts`, `apps/api/src/workspaces/presence.ts` + tests, presence e2e; SPEC.md 24.2 | – |
| T9 | xterm logging off on all three surfaces | #2504 | builder | Sonnet high | `apps/web/src/terminal/useXterm.ts`, `apps/web/src/course/live/HelperTerminal.tsx`, `apps/web/src/checks/CheckOutput.tsx` + unit tests, new e2e spec | – |
| D1 | Flaky archive test, 60 minutes | #2509 | debugger | Opus high | `apps/workspace-agent/src/projects-archive.test.ts` only; any code fix waits for T1 | – |
| A1 | #2444 audit of agent replies the API trusts, and the broker proposal (new issue) | #2444 (part) | architect | Opus medium | read only | – |
| A2 | #915 bandwidth proposal (comment on #915) | – | architect, with infra facts | Opus medium | read only | – |
| T10 | Agent replies are untrusted: the changes A1's audit lists | #2444 (part) | builder | Opus medium | the API files A1 names | A1, T5, T6b, T7, T8 |
| T11 | Fold: docs, STATUS, the migration list, delete this plan | – | builder | Sonnet high | `docs/**` | all |

**Waves.** Wave 1: T1, T2, T4, T5, T6a, T8, T9, D1, A1, A2. Wave 2: T3 and
T7 (after T1). Wave 3: T6b, then T10, then T11. The critical path is
T1 → T7 → T6b → T10.

## 2. Behaviour and tests for each task

**T1** (#2442; SPEC.md 24.6)
- The projects root is opened once per operation as a directory handle and
  checked (`O_DIRECTORY|O_NOFOLLOW`, owner, not a link); every later step
  is relative to a held handle, reached through `/proc/self/fd/<n>`, with
  `O_NOFOLLOW` on each component. Node has no `openat2`; no native module
  and no new dependency.
- Reads check type, size and link count with `fstat` on the handle that is
  read. Shared reads, and owner reads of secret-looking paths, refuse a
  file with more than one link.
- The ZIP walker opens each entry and checks the handle, not an earlier
  `lstat`. Extraction goes into a fresh staging directory with byte and
  entry limits counted during decompression, then is renamed into place
  through the held parent handle.
- Expected identity (for T6b): when a project-scoped request carries
  `x-portikus-directory-id`, the agent compares it with the identity of
  the project directory handle it opened and answers `PROJECT_NOT_FOUND`
  on a mismatch.
- Tests: `project root cannot be redirected`, `ancestor change stays
  confined across file and archive operations`, `shared reads reject
  hard-link aliases`, a staging test that a too-large or too-many-entry zip
  leaves nothing behind, and the identity header test. Anything "Done when"
  needs that cannot be met without `openat2` is listed in the PR body.

**T2** (#2443; SPEC.md 18.1, 24.2): `readBounded(handle or dir+name,
limit)` opens non-blocking, refuses a non-regular file on the handle, and
stops at the limit even if the file grows. Tests: `checks loader rejects
non-regular and oversized inputs` (FIFO and oversized file), a growing-file
diff read.

**T3** (#2443, #2489; SPEC.md 13.5): editor reads and ETag hashing use T2's
helper on T1's handles. The final compare-and-replace is serialized per file
(body streaming stays outside the lock); the second writer gets 412
`FILE_CHANGED` with the winning ETag. Tests: `two simultaneous saves from
one ETag yield exactly one success`, `editor and diff stop at the byte limit
when a file grows`, and a Playwright test that the editor's existing "file
changed" state still shows.

**T4** (#2490, #2476 part; SPEC.md 12.1, 12.6): ruling 6. Tests: `status
and diff do not execute repository filters` with a harmless counter, refs
and index bytes equal before and after; Git stderr never reaches any agent
log level.

**T5** (#2441; SPEC.md 11.2, 24.2): ruling 7. Tests: `editor relay enforces
its own byte cap` (oversized unknown-length response), `stalled file streams
cancel and release capacity` (slow upstream, client disconnect, then a
successful request).

**T6a** (#2445; SPEC.md 7.6, 24.2): rulings 1 and 2. The budget is checked
in the same transaction that inserts, under a per-workspace lock. Listing
and reconciliation read rows in pages. Tests: `discovery respects a
cumulative budget across changing listings`, `concurrent discovery cannot
overshoot the budget`, retention keeps rows with any user data, and a
Playwright test of the create-at-limit message, then an a11y-reviewer pass.

**T6b** (#2439; SPEC.md 7.6): ruling 3. Tests: `reused slug does not inherit
the original share`, `a genuine directory rename preserves the share`, and
an owner destructive operation on a replaced directory is refused.

**T7** (#2476; SPEC.md 24.8, STACK.md 15, ADR 0012): rulings 4 and 5.
Logs carry operation, code and exit status only. Tests: `clone failures omit
sensitive diagnostics from logs`, `agent response text stays out of API
logs`, `reinstall_note_errors_keep_agent_text_out_of_logs`, with markers
built at run time, checked in both services' collected logs at info and
debug. Playwright covers the clone failure messages a student sees.

**T8** (#2440; SPEC.md 24.2): ruling 8. Tests: `workspace messages coalesce
while the database is slow`, `slow watcher polls do not overlap`; the
presence e2e specs pass, plus a new rapid-update one if none exists.

**T9** (#2504): `logLevel: "off"` on all three constructors. A unit test of
the options of each, and a Playwright test that captures console events
during a parser-error fixture.

**D1** (#2509): the test waits until the later entry's metadata has been
read, passes 50 times in a row under CI-like load, and still fails if the
stream is allowed to end after a size change.

**A1, A2, T10**: see rulings 9; A1 files the broker proposal as a new
`enhancement` issue and lists every API path that trusts an agent reply
for a control-plane decision. A2 covers upload only or both directions,
pull-cache traffic, what a student sees, and the fit with the resource
guard and SPEC.md 23.6.

## 3. Verification

`make check`, `make infra-check` on linux-dev, `pnpm test:e2e` with a fresh
database. Rehearsal VM (linux-dev): `make rehearsal-hold`, one
`make install-test KEEP_VM=1` (migration 0079), `make rehearsal-snapshot`,
then the deploy of the epic head, the full smoke with the Dex sign-in file
and the mock LMS registered, `make security-test`, and the upgrade checks:
existing projects, shares and recovery points unchanged; a share survives a
genuine rename; a replaced directory is not served through the old share.
`make rehearsal-release` at the end.
