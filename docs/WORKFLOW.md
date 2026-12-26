# Branching, review, and CI

## Local development

Prerequisites:

- Node.js at the major version in `.nvmrc`. With nvm: `nvm install && nvm use`.
- pnpm, enabled through Node's corepack: `corepack enable`. The exact pnpm
  version comes from the `packageManager` field in `package.json`.
- Playwright's browser, once per clone:
  `pnpm exec playwright install --with-deps chromium`.
- gitleaks, for the pre-commit hook (see "Secret scanning" below).
- For `make infra-check`, the same tools CI uses on `infra/`: OpenTofu
  (`make bootstrap-host` installs it), ansible-lint and Ansible
  (`pipx install --include-deps ansible-lint`), and shellcheck from your
  package manager. It also needs Docker, because the debconf test builds
  a Docker image.

Then:

```sh
git config core.hooksPath .githooks   # once per clone
pnpm install --frozen-lockfile
cp .env.example .env                  # .env is git-ignored; never commit it
make check                            # typecheck, lint, docs links, test with coverage, build, infra-check
pnpm test:e2e                         # Playwright browser tests
pnpm dev                              # every app in watch mode
```

### Local PostgreSQL for database tests

The `packages/db` tests run against a real PostgreSQL instance. If
`TEST_DATABASE_URL` is not set the tests skip with a log message. To run
them locally, start a throwaway container and export the URL:

```sh
docker run --rm -d --name portikus-test-pg \
  -e POSTGRES_PASSWORD=portikus -e POSTGRES_DB=portikus_test \
  -p 55432:5432 --shm-size=512m postgres:17 \
  -c max_locks_per_transaction=512
export TEST_DATABASE_URL=postgres://postgres:portikus@127.0.0.1:55432/portikus_test
pnpm test
docker rm -f portikus-test-pg
```

The two extra settings matter when several test files migrate at once: with
Docker's default 64 MB of shared memory and PostgreSQL's default lock table, a
parallel run ran out of shared memory during migrations.

CI sets `TEST_DATABASE_URL` automatically via a `postgres:17` service
container, so database tests always run there.

The database `TEST_DATABASE_URL` names is not the one the tests use. Each test
file creates a database of its own on that same server, migrates it, and drops
it when the file finishes, so the files run in parallel and truncating tables
in one cannot disturb another. The name is the database from the URL plus the
process id of the run and a short hash of the test file path, for example
`portikus_test_p31337_1a2b3c4d`. The process id keeps two runs on one machine
apart, so several agents or sessions can share one `TEST_DATABASE_URL` without
tripping over each other.

Each file's connection pool is capped at four connections, because a whole run
holds a pool per database test file at once and PostgreSQL allows 100
connections by default.

If a run is killed part-way through, it never gets to drop its databases. The
next run cleans them up: before a test file creates its own database, it drops
every database on the server whose name starts with the base name plus a
host identifier and `_p`, and whose process id no longer belongs to a
running process. The host identifier limits the sweep to this machine's own
databases, because a process id only means something within the host (or
PID namespace) that assigned it, and several machines can share one
PostgreSQL server. Databases of a run still in progress are left alone, so
parallel runs on the same machine stay safe.

`pnpm test:e2e` creates a database of its own on that same server before
Playwright starts, named with this host and the wrapper's process id,
migrates the empty database from this checkout, and drops it after
Playwright exits. It does not migrate the shared database. A shared database keeps the migration history of
whichever checkout last wrote it, and a later checkout cannot migrate a
history that names a migration it does not contain.

The wrapper also picks four free ports for the run, one each for the web
app, the API, the mock identity provider, and the fake workspace
agent. It passes them to Playwright as `PORTIKUS_WEB_PORT`,
`PORTIKUS_API_PORT`, `PORTIKUS_OIDC_PORT`, and `FAKE_AGENT_PORT`;
`e2e/ports.ts` reads them for the tests and `playwright.config.ts` for the
servers it starts. Any number of `pnpm test:e2e` runs on one machine can
therefore run at once. Arguments after `pnpm test:e2e` go to Playwright,
for example `pnpm test:e2e --shard=1/3`. A direct `playwright test` falls
back to the development ports 5173, 3000, 3002, and 7400. Playwright never
reuses a server already listening on a test port, so a taken port fails
the run instead of testing someone else's code. Stopping the wrapper with
Ctrl-C or SIGTERM passes the signal to Playwright, which stops the servers
it started before the run's database is dropped.

### Logging in locally

Logging in uses a mock OpenID Connect identity provider that lives in this
repository (`packages/auth`). It has four fixed accounts:

| User | Role |
|---|---|
| `alice` | student |
| `bob` | student |
| `carol` | administrator |
| `dave` | no access; the API refuses the login with 403 |

Start it in a second terminal and leave it running:

```sh
MOCK_OIDC_REDIRECT_URI=http://127.0.0.1:5173/auth/callback \
  pnpm --filter @portikus/auth mock-oidc   # listens on http://127.0.0.1:3002
```

`MOCK_OIDC_REDIRECT_URI` is required: the mock only sends an authorization
code to that exact address, so a crafted link cannot bounce a code to
another site. `MOCK_OIDC_CLIENT_ID` and `MOCK_OIDC_CLIENT_SECRET` default to
`portikus-dev` and `portikus-dev-secret`, matching `.env.example`.

The API's development defaults already point at that address, so `pnpm dev`
plus the mock is all you need. Clicking "Sign in" sends you to the mock's
account list; pick a user and you land back on the web app signed in.

### Browser end-to-end tests

`pnpm test:e2e` starts the mock provider and the API as well as the web
app, so it needs a database and compiled output:

```sh
# start the throwaway PostgreSQL from the section above, then:
export TEST_DATABASE_URL=postgres://postgres:portikus@127.0.0.1:55432/portikus_test
pnpm build            # the started servers run dist/, so build it first
pnpm test:e2e
```

The web app is not served by the Vite dev server, whose on-demand
transforms stall page loads on a busy machine. Each run builds it from the
current source into a temporary directory of its own (a few seconds) and
serves that with `vite preview`, which proxies to the API exactly as the dev
server does (`apps/web/vite.config.ts`). Edits to the web app therefore need
a new run, not a reload. The shared packages and the preview wrapper page
are not rebuilt by the run, so build them after changing them.

Without `TEST_DATABASE_URL` the tests fall back to that same throwaway URL.
CI sets it to its own PostgreSQL service container.

`pnpm dev` builds the shared packages first, then runs each app under
`apps/` in watch mode: the API on port 3000 and the web app on port 5173,
which proxies `/health` to the API. `make help` lists every Make target.

Environment variables are validated by `loadConfig` in `packages/config`. A
missing or invalid variable fails at startup with a message naming it, so
add new variables to that schema and to `.env.example` together.

### Documentation images

`make screenshots` rewrites the PNG files in `docs/images`. It builds the
code, starts the end-to-end stack with invented demo data on a throwaway
database, and takes each picture with Playwright. It needs Docker for the
throwaway PostgreSQL container (or `TEST_DATABASE_URL` pointing at a database
you do not mind losing) and ImageMagick, which shrinks each picture.

It never runs in CI. Every picture is scripted: the chat and terminal scenes
play fixed messages through a fake agent, so no real agent session is used and
no real student data appears. After a run, look at each changed image before
you commit it, and commit only the images you meant to change.

### Infrastructure smoke test

`make smoke-test` runs `infra/tests/smoke-test.sh` against the platform VM
(STACK.md section 13, "Infrastructure smoke tests"). It creates its own
workspace through the API and deletes only the workspaces, Incus instances
and user rows it created; anything that already exists is listed and left
alone, and the lifecycle checks are skipped altogether when the VM already
holds any workspace. Even so, do not run it against a VM someone is using: it
stops and starts workspaces and, on a VM with none, it shortens the
platform-wide disconnect grace period for the length of the run. Set `PORTIKUS_PUBLIC_HOST` to the
name Caddy serves on that VM, and `PORTIKUS_PUBLIC_PORT` to the port it
serves on. For the lab VM, which runs it only until the class starts, pass them with `VM_IP` and `SSH_USER` as
docs/OPERATIONS.md, "The lab VM", shows; it has no OpenTofu state, so
`make` cannot find it alone. For the libvirt VMs, a git worktree has no
OpenTofu state of its own, so the Makefile reads it from the main checkout
(the parent of `git rev-parse --git-common-dir`). Passing `VM_IP` for a
host that is not in that state makes it a foreign host. Without a name, the script's
HTTPS checks fall back to `portikus.<vm-ip>.nip.io` and it prints a
warning.

The smoke, security and load tests refuse a server whose SSH host key is
not already in `~/.ssh/known_hosts`, and print the command that pins it.
For the rehearsal VM that is `make rehearsal-pin-host-key` (`rehearsal-up`
and `rehearsal-rollback` already run it); for any other server, compare
`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the server with
`ssh-keygen -lF <address>` here after `ssh-keyscan -t ed25519 <address>
>>~/.ssh/known_hosts`. This holds for the one full-class load run on the
production server too.

To run the sign-in trial on the rehearsal VM, run `make
rehearsal-oidc-mock` first. It serves a mock OIDC provider at the site's
own name, `https://<site>/oidc-mock`, through a rehearsal-only route, so
the egress proxy is unchanged. The smoke test then tests, keeps and rolls
back a trial of the mock, and leaves Dex passwords in force. `make
rehearsal-oidc-mock-remove` takes it away.

### The kept rehearsal VM

The rehearsal VM, `portikus-rehearsal`, and its "ready" snapshot are kept
between epics; nobody destroys them at the end of one. After each epic
merges, the snapshot is refreshed to main: `make rehearsal-rollback`, `make
deploy-app` from main, the full smoke test with the sign-in file and `make
security-test`, and `make rehearsal-snapshot` only when both pass with no
failures; otherwise the old snapshot stays and the failures are reported.
An epic's VM runs start from that snapshot, and a clean `make install-test
KEEP_VM=1` runs only when the epic changes install, upgrade, packaging or
migrations (it destroys the VM and its snapshot, so a new snapshot follows
it). Whoever takes the snapshot saves the matching sign-in file (email,
password, second-factor secret) as `~/.config/portikus/rehearsal-signin`,
mode 0600, for the scheduled run.

Whoever uses the kept VM, for an epic run or a snapshot refresh, runs
`make rehearsal-hold WHY="<what for>"` before the first VM command and
`make rehearsal-release` when done, also after a failure. The hold is a
file beside the rehearsal lock, `~/.local/state/portikus/rehearsal.hold`,
naming who holds it, why and since when. The scheduled run skips the kept
VM while it exists; a hold older than 12 hours is taken as left behind,
and the run logs that and ignores it. `make rehearsal-rollback`, `make
deploy-app` and the test suites do not take the rehearsal lock, so the
hold is what keeps the run from rolling the VM back in the middle of
someone's work.

### Scheduled rehearsal run

A systemd user timer on the development host runs
`infra/host/rehearsal-nightly.sh` every night at 02:30, give or take five
minutes. It catches a smoke or security check that has gone stale the day
a release breaks it, instead of in the middle of the next epic. Install or
update it, as the user who owns the rehearsal state, with:

```sh
make rehearsal-nightly-install
systemctl --user list-timers portikus-rehearsal-nightly.timer
```

The target copies the script to `~/.local/libexec/portikus/`, so run it
again after the script changes. The timer is a user unit, so it runs while
nobody is signed in only when lingering is on for that user (`loginctl
show-user $USER -p Linger`; `sudo loginctl enable-linger $USER` turns it
on). Lingering is on for todd on linux-dev. A run missed while the host
was off starts at the next boot.

Each run:

1. Takes the rehearsal lock, `~/.local/state/portikus/rehearsal.lock`, and
   holds it for the whole run. `make rehearsal-up`, `make
   rehearsal-destroy` and `make rehearsal-oidc-mock` take the same lock,
   so a developer's create or destroy cannot start while a run is under
   way and waits (15 minutes, `REHEARSAL_LOCK_WAIT`, then fails with a
   message that names the lock) when a run began first. The run skips,
   records nothing and exits 0 when the lock is held.
2. Decides how to test. When `portikus-rehearsal` exists with its "ready"
   snapshot and the kept sign-in file exists, it uses that kept VM. When
   the VM exists without the snapshot or the sign-in file, it skips and
   logs which is missing, because the VM is then someone's in the middle
   of a run. It also skips the kept VM while a hold under 12 hours old
   exists, and logs who holds it. When no VM exists, it makes one; a hold
   does not change that.
3. Reads the newest `portikus` version from the published apt repository,
   the source `packaging/tests/fetch-published-deb.sh` uses, and stops
   when it is not newer than `~/.local/state/portikus/rehearsal-nightly/last-tested`.
   On the kept VM, a release older than the "ready" snapshot's build is
   skipped as "not tested" rather than downgraded, and the third skip in a
   row sends one Pushover notice (both described after this list).
4. Fetches its own clone, `~/.local/share/portikus/rehearsal-nightly/checkout`,
   and resets it to the commit the release was built from (the `+g<hash>`
   in its version); a release whose commit is missing fails the run. The
   release's own tests and image recipe then match its package. It never
   touches a developer's checkout.
5. On the kept VM: `make rehearsal-rollback`, then installs the release
   over main's state as an upgrade (`fetch-published-deb.sh` from that
   checkout downloads and checks the package, and apt installs it), and
   follows setup. Then it puts the mock OIDC provider on the VM (`make
   rehearsal-oidc-mock`, which reruns setup, under the lock the run already
   holds) and trusts the mock LMS (`make lti-mock-register`), so the smoke
   test's sign-in trial and LTI checks run instead of skipping. The snapshot
   carries neither mock, so the run places both each night. It uses a
   private copy of the kept sign-in file.
   With no VM: it checks for the VM a second time right before it creates
   one, runs `make rehearsal-up`, installs the release with apt as
   docs/INSTALL.md describes, follows setup, signs in as the administrator
   (new password, second factor, acceptable use) into a three-line sign-in
   file in a private temporary directory, trusts the mock LMS, then runs
   `make build-workspace-image` and `make rehearsal-snapshot`.
6. Runs the full `make smoke-test` with the sign-in file, `make
   security-test`, and the noisy-neighbour run (`make load-test N=5`: four
   students and one abusive workspace, about 20 minutes, docs/SPEC.md
   section 25.2). Each goes ahead even when the one before it failed, and
   a breach of the noisy-neighbour limits fails the night.
7. On every exit path after its first rollback, rolls the kept VM back to
   "ready" again; it never destroys the kept VM or replaces its snapshot.
   A VM it made itself it destroys with `make rehearsal-destroy` on every
   exit path, but only when its own create began from none. Either way it
   removes the sign-in file it used.

A step fails when any command in it fails, not only its last. The remote
half of the new VM's sign-in is `infra/tests/first-signin-remote.sh`, which
`infra/tests/install-test.sh` and the run both copy to the VM from their
own checkout; the run's checkout is at the release's commit, so the flow
matches the release under test. A release built before that file existed
fails the sign-in step with a message saying so. On the kept VM, a release
older than the version the "ready" snapshot holds (a local epic build, for
example) is not installed: a downgrade over a newer database schema is not
an upgrade any operator makes. The night is a skip logged as "not tested",
with both versions; it rolls back, runs no suite, reports nothing and
records nothing, so the next newer release is tested.

A skip sends nothing, except that the third night in a row that skips,
for any of the reasons above, sends one Pushover notice (the count is
`skips` in the state directory; any run that does not skip resets it). A
skip never opens a GitHub issue.

Each step's log is in a dated directory under
`~/.local/state/portikus/rehearsal-nightly/runs/`; the newest 14 are kept,
and the journal (`journalctl --user -u portikus-rehearsal-nightly`) holds
the summary. A pass records the release and sends nothing; apt installing any other
version is a failure. A failure records nothing, so the next night tries the same release again.
It comments on the open issue labelled `bug` titled "Scheduled rehearsal
failed", or opens one. The repository is public, so the issue holds only
the release version, the failed step names and the label of each failed
check; response bodies, status payloads, log tails, the host name and
paths under the home directory stay out, and the full FAIL lines stay in
the run log on the host. Pushover gets the same text, sent with the
keys in `~/.config/portikus/rehearsal-pushover.json` (`appToken` and
`userKey`, mode 0600); without that file the notice is skipped with a
warning in the log. The issue comment needs `gh` signed in as that user;
its token is in the desktop keyring, so a run while that keyring is
locked reaches only Pushover.

To see what a run would do without doing it, run
`~/.local/libexec/portikus/rehearsal-nightly.sh --dry-run`; it says which
way it would test and lists those steps. To start a real
run now, run `systemctl --user start --no-block portikus-rehearsal-nightly.service`.
Delete `last-tested` first to test the newest release again.

### Using the lab VM

The lab VM is served at https://portikus.kitestringlabs.org, with previews
on `*.kitestringlabs.dev`, through a Cloudflare Tunnel (docs/OPERATIONS.md,
"The lab VM"). Its certificates are public ones, so a browser needs no
hosts entry and no extra certificate authority. The pilot VM it replaced
is retired (2026-11-30) and kept shut down.

A throwaway VM without a DNS name is served at `portikus.<lan-ip>.nip.io`
instead. nip.io is a public service that answers any such name with the
address inside it. Such a VM uses Caddy's own certificate authority, which
the browser must trust before an embedded preview works, because an iframe
cannot show a certificate warning (infra/README.md, "Browser access").

## Branches

- `main` is always releasable. It changes only through a pull request.
- Each epic in SPEC.md section 29 gets a long-lived branch named
  `epic/<n>-<slug>`, for example `epic/0-repo-conventions`. A fractional
  epic uses a dash for the point, as in `epic/3-5-<slug>`. It also changes
  only through a pull request.
- Work happens on short-lived task branches cut from the epic branch, named
  `task/<n>-<short-name>`. The Release workflow publishes only merges from
  `epic/` and `task/` branches, so other prefixes publish nothing. A task branch is merged into its epic by pull
  request, squash merge. The orchestrator turns on GitHub auto-merge for
  it once checked, so it lands and its branch is deleted when its CI is
  green; no person reviews a task pull request.
- When an epic's acceptance criteria are met and its epic-level review is
  done (see "Pull requests" below), the epic branch is merged into `main`
  by pull request, merge commit, so the epic's history is kept.
- To sync changes from `main` into an epic branch, create a short-lived
  branch from the epic, merge `main` into it, and open a pull request back
  into the epic branch. The branch ruleset requires a PR for every push to
  `epic/**`, so a direct merge is not allowed.
- Branches are deleted on merge.

## Epic plans

An epic's detailed plan, `docs/EPIC-<n>.md` (its rulings, task table,
estimates and rehearsal steps), lives only on the epic branch, so every
agent working from a checkout can read it.

- Code comments, tests and other docs cite SPEC.md sections or ADRs,
  never the plan, because the plan goes away.
- The epic's last task folds the plan's lasting rules into SPEC.md in a
  sentence or two each, puts any "why" a later reader will ask into an
  ADR, and deletes the plan.
- Parallel task pull requests do not edit `docs/STATUS.md`, because
  they all conflict on it. Each one puts its proposed STATUS line (one
  sentence on what it delivered, and any new open items) in its pull
  request body instead.
- The fold task edits STATUS.md once, from those pull request bodies: it
  adds the epic's one-sentence entry, adds the epic's new open items at
  one line each, and removes the open items the epic fixed. It also adds
  the epic's entry to SPEC.md section 29. No
  task lists, test counts or rehearsal logs; the pull requests hold those.
- So `main` never holds a plan at a merge. Git history keeps it, and the
  epic pull request's commits show it to the reviewer.
- Plans of epics finished before this rule are kept in
  `docs/archive/epics/`; nothing new is added there.

Before a feature epic's plan is written, the architect agent designs it
(not for small fix batches). It reads wide: VISION.md, the epics still
to come in SPEC.md section 29 and the open GitHub issues for the
area. It reports where the code goes, what existing helpers and
contracts the builders must reuse, and which task owns each shared file,
migration number and contract change. For each significant choice it
gives the smallest change and the shape the area should have; it
recommends the smallest change unless the choice is hard to undo
(schema, contracts between apps, public APIs, protocols, installed file
formats), and brings large gaps to the user to decide. The plan cites
its report.

At each milestone gate in SPEC.md section 30, the architect also
reviews the whole system, one app or area per run, for layers and
boundaries that local decisions have bent. The user picks which
findings become an epic.

## Code style

- Comments say why, never history. Do not write issue or PR numbers,
  epic or task names, review codes, "ruling N", or pointers into epic
  plans; the history lives in version control, and plans are deleted.
  Cite a SPEC.md section or an ADR instead.
- Do not copy a helper. Search for one that does the job and import it;
  if two places need the same code, move it into a shared module.
- A value that must match in two files or processes is one exported
  constant, not two values and a comment.

`pnpm lint` runs `scripts/check-comment-history.mjs`, which fails on
history references in code comments and test titles and warns (without
failing) about any non-test source file over 800 lines; `scripts/check-ui-drift.mjs`,
which fails on the removed `pk-tag` class, a hand-made switch, or a font size off
the type scale; Knip, which fails
on unused files, exports and dependencies; jscpd, which fails on any
copied block of 70 tokens and 8 lines (a deliberate copy carries a
`jscpd:ignore-start` comment saying why); and Biome's cognitive
complexity rule, which fails on a function scoring over 30 (tests,
e2e and the test fakes are exempt). Biome also fails on an import
cycle, on an app or package importing an app, on `apps/web` importing
a server-side package, and on product code importing a `testing`
helper.

## Pull requests

Every pull request cites the SPEC.md and STACK.md sections it serves and
says how it was verified. The template asks for both. CI must be green.
An epic pull request must be up to date with `main` before it is merged;
`gh pr update-branch <number>` does that. Task pull requests into an
epic branch need not be up to date, because each update costs a full CI
run. They are updated only when GitHub refuses a merge because the
branch is behind.

There are two kinds of pull request, merged by different people at
different times:

- A task pull request, from a task branch into its epic branch, is merged
  by GitHub auto-merge (squash) as soon as its CI is green, after the
  orchestrator has checked it. No one reviews it by hand; review happens
  once, later, over the whole epic.
- An epic pull request, from an epic branch into `main`, is opened only
  after every task pull request for that epic has landed, code-reviewer,
  security-reviewer (when the epic touches auth, the preview gateway, the
  workspace agent, file APIs, Incus, or nested Docker) and a11y-reviewer
  (when the epic touches `apps/web` or `packages/ui`) have run over the
  epic branch's head, every finding they required has been fixed or
  explicitly deferred, and the full local battery (`make check` plus
  Playwright against a fresh database) is green. Only the user merges an
  epic pull request into `main`.

The merger agent is called only when a task pull request's run is red, or
when its branch has fallen behind with conflicts. It reruns the CI up to
twice when a failure looks like a flake, a test unrelated to the change
failing on a timing-shaped error that also passed on an earlier run. A
failure that touches the changed files, or repeats after a rerun, is
escalated to the orchestrator rather than retried again; the merger agent
never edits code to make a check pass. `.claude/settings.json` grants
agents permission to run `gh pr merge` and read-only `gh` calls, which is
what lets the orchestrator turn on auto-merge without asking each time.

## Commit messages

A commit message or pull request body carries no line that credits an AI
assistant: no co-author line that names one and no "generated with"
line. The `commit-msg` hook in `.githooks/` refuses such a message; the
pattern it matches is in `.githooks/ai-credit.pattern`. It is enabled by
the same `git config core.hooksPath .githooks` as the pre-commit hook
("Secret scanning"). `.claude/settings.json` sets `attribution` to empty,
so Claude Code adds no such line by itself.

## CI

`.github/workflows/ci.yml` runs on every pull request and on pushes to main:

A pull request run that passes uploads a small `ci-pass-<tree>` artifact
named after the Git tree it tested. A push run first looks for that
artifact from a successful, same-repository pull request run of this
workflow (`scripts/ci-reuse-pass.mjs`); when the pushed tree matches
exactly, as after a squash merge into an up-to-date base, it skips the
heavy jobs and says which run it reused in the run summary. Any doubt,
such as an API error or another merge in between, means the push run
runs everything; pull request runs always run in full. Once an epic branch
has an open pull request into `main`, a push to it skips the heavy jobs
too: the same push starts that pull request's run, which tests the branch
merged onto `main` and is the run the ruleset reads. If the pull request
lookup fails, everything runs.
A newer push to the same epic branch cancels that branch's older push
run, so a burst of task merges costs one full run; a red push run then
points at the merges since the last green one, not at a single merge.
Push runs on `main` are never cancelled.
A task pull request into an epic branch skips the browser end-to-end
shards (the required check passes on the skip), so several task runs fit
in the 20 concurrent jobs GitHub's free runners allow. Such a run records
no passing tree, so the epic's push run after the merge runs the browser
tests in full, as does the epic's pull request into `main`. Task agents
still run the specs for every page they touch before opening a pull
request.
When several task pull requests into one epic are ready at once, the
orchestrator lands them as one merge train (a branch merging them all,
one pull request, the originals closed) so they share one run instead of
queuing behind the runner limit (`.claude/skills/epic-run/SKILL.md`,
step 8).

- **Secret scan**: gitleaks over the full history of the branch.
- **Docs links**: `scripts/check-docs-links.py` fails when a relative link
  or image in a tracked Markdown file points at a file that does not
  exist. It skips `docs/archive/`, web links and in-page anchors, and
  runs on every change. `make docs-check` runs it locally.
- **Application checks**: `pnpm install --frozen-lockfile`, typecheck, lint,
  build, and a build-only run of the Debian package build with `nfpm`
  (ADR 0007); the package is not kept. Skipped until
  `pnpm-workspace.yaml` exists.
- **Unit tests**: Vitest with coverage, split across two shard jobs; a last
  job named "Unit tests" merges their reports and fails if coverage drops
  below the floors in `vitest.config.ts` (for example 80% of lines
  overall). On a pull request it also runs
  `scripts/check-changed-coverage.mjs`, which needs 80% of the changed
  lines covered. The lcov report is uploaded as the `coverage-lcov`
  artifact and kept for three days. `make check` runs `pnpm test:coverage`,
  so a local check catches the same floor failure.
  A file is test-only if it is a test (`*.test.*`), sits in a `testing/`,
  `test-support/` or `test-fixtures/` folder, or is named `testing.*`,
  `*-testing.*`, `fake-*` or `test-*`. `testOnlyFiles` in `vitest.config.ts`
  lists these patterns, keeps those files out of the coverage count, and
  `biome.json` repeats them; `scripts/test-only-files.test.ts` fails if the
  two differ. Name a new helper, double or fixture to match, or it counts as
  product code.
- **Browser end-to-end tests**: `pnpm test:e2e` with Playwright, split
  across seven parallel jobs, each with its own database service.
  `scripts/e2e-shard-list.mjs` packs the spec files into shards by the
  measured times in `e2e/shard-timings.json`; a file with no timing counts
  as the average. To refresh the timings after tests are added or slowed,
  run `node scripts/e2e-shard-list.mjs --refresh` (it reads the newest green
  CI run that ran every browser shard, through `gh`) and commit the file. They start alongside
  Application checks rather than after it. A
  last job with the required name "Browser end-to-end tests" passes only
  when every shard passed. The Playwright browser download is cached. Each
  job asks Playwright which of Chromium's libraries are missing or outdated
  on the runner image, and `.github/actions/apt-install` installs only the
  missing ones.
  Skipped until the script exists.
- **Infrastructure checks**: `infra/tests/run-checks.sh` runs `tofu fmt`
  and `tofu validate`, ansible-lint, shellcheck, the Python checks and the
  backup tests. Each is skipped until the matching directory or files exist.
- **Package install questions**: the debconf test of the package's install
  questions, run when infra-side files change.
- **Signed apt repository**: tests `scripts/publish-apt-repo.sh` in a
  Debian 13 container.
- **Dex sign-in**: signs in through a real Dex. It is a required check on
  the main and epic rulesets since Epic 54, and is skipped (which counts
  as passing) when neither app nor infra code changed.

Jobs install Ubuntu packages through `.github/actions/apt-install`, which
caches the downloaded `.deb` files per runner image; on a cache miss it
fetches them from `https://mirrors.edge.kernel.org/ubuntu`, never Ubuntu's
own mirrors (whose lookups can hang on the runners), through a temporary
copy of the runner's sources, still checked against the Ubuntu archive key.

A job whose area did not change skips its steps through the `changes` job's
outputs, below, so a documentation-only change still reports every required
check green. A step's condition is `needs.changes.outputs.app == 'true'` (or
`infra`), nothing more.

A `glibc` job runs on app changes, on `ubuntu-24.04` (glibc 2.39) while every
other job runs on 26.04 (glibc 2.42). It builds the Debian package with no pnpm
cache and runs `scripts/check-glibc.sh` on it, the check the release workflow
makes too, so a native module built against a glibc newer than Debian 13's 2.41
(as `pty.node` was in #2887 and #2900) fails the pull request, not the release
after the merge. It is not a required check on the rulesets; the `record-pass`
job waits for it.

A CI job that imports the database test helper (`packages/db/src/testing.ts`)
must set `TEST_DATABASE_URL`: with `CI` set and no database, the import throws
instead of skipping the database tests.

A `changes` job runs once, before the app, e2e, and infra jobs. It checks
out full history and detects what changed, and it also runs the comment-history
check (`scripts/check-comment-history.mjs`) on every change, not only app ones.
It lists the files changed in the pull request (against the base branch) or the
push (against the commit before it, or every tracked file on a brand new
branch), and exposes two job outputs, set by the first rule a path matches:

- Under `docs/`, `design/`, `screenshots/` or `.claude/`, and root-level `*.md`
  files: neither output.
- The infra files the application, unit and browser jobs run or read: both
  outputs. These are `infra/tests/run-checks.sh`, `chat-probe-test.sh`,
  `lib.sh`, `smoke/chat-probe.mjs`, `fixtures/fake-chat-server.mjs`,
  `fixtures/users.sample.json`, the three `load/` files the noisy-load test
  imports, `infra/ansible/requirements.yml` and `site.yml`, the egress,
  Caddyfile, worker-grants, workspace-profile and controller environment
  templates under `infra/ansible/roles/`, the Dex theme, the tofu `platform-vm`
  variables, and `infra/workspace-image/portikus.yaml`. The job lists each
  one with the job that reads it.
- Any other path under `infra/`, including its shell scripts: only `infra`.
- Under `scripts/` or `packaging/`, any `*.sh` file outside `infra/`, the
  workflow file itself, `.github/actions/`, the `Makefile`, `mk/`, and the
  source folders the infrastructure tests read (fonts, egress, contracts, mock
  LMS): both outputs, since the application job and the infrastructure job
  both exercise them.
- Any other path: only `app`.

The app, e2e,
and infra jobs declare `needs: changes` and read these two outputs instead
of running their own copy of the detection script. The heavy steps in each
job (the installs, typecheck, lint, `test:coverage`, build, package build,
Playwright, and the OpenTofu, Ansible, and shellcheck steps) only run when
the matching `needs.changes.outputs.*` value is true. A pull request that only touches
documentation, such as this paragraph, still gets all seven required checks
green (Secret scan, Docs links, Application checks, Unit tests, Browser
end-to-end tests, Infrastructure checks, Dex sign-in),
because path filters on the workflow trigger are not an option: GitHub never
reports a status for a job a path filter skipped, and the branch protection
rules that require these checks would then block the merge forever. Running
the jobs but skipping their heavy steps keeps the checks reporting while
cutting the runtime on a docs-only change. Only the `changes` job needs
full history for the diff; the app, e2e, and infra jobs go back to a
shallow checkout since they only need the working tree.

`.github/workflows/release.yml` publishes a release when an `epic/` or
`task/` branch merges into `main`, or when the workflow is run by hand from `main` for a
hotfix. It builds the package from the merge commit on `main` and adds it
to the signed apt repository, which keeps the ten newest of the current
major.minor line and the newest of each earlier line. It also creates a
tagged GitHub release with notes and no files. Workspace images are
published as GitHub releases of their own, `image-<version>`, with the
image files as assets. The version is
`0.1.<commit count>+g<short sha>` and the tag is `v<version>`. A server
gets the release with `apt upgrade` and rolls back with
`sudo apt install --allow-downgrades portikus=<version>`. Task branches
publish too, so a change that lands outside an epic still gives servers a
release to install.

A manual run with `fresh_repository` ticked publishes a repository that
holds only the release it builds, signed with the committed key, without
reading the published index first. It is for rotating the apt signing key
(docs/OPERATIONS.md, "The package signing key"), and it refuses to run
from any branch but `main`.

`.github/workflows/pinned-versions.yml` runs monthly and by hand. It
compares the hand-pinned Caddy, Dex, Node and other versions with
upstream, keeps one issue titled "Hand-pinned components behind upstream"
open while any pin is behind, and closes it once every pin is current. It
only reports; a bump is a pull request made by hand (SPEC.md section
24.12).

Before a major release, meaning the first release of a new major.minor
line (for example the first 0.2 release), run the security-reviewer agent
over all of `main`, not only the latest epic's changes. It reviews against
SPEC.md section 24 and the private threat model for an internet-facing
server, and runs `make external-port-check` against a test host. Fix every
finding, or file it as a GitHub issue with the reason, before that
release is published.

Two checks run before anything is published. First, the gate looks up the
pull request that produced the push. GitHub can take a few seconds to list
it, so the gate asks five times, ten seconds apart, and then fails, because
`main` changes only by pull request. Second, the package must name a
workspace image that is already released as `image-<V>`, where `<V>` is
`infra/workspace-image/VERSION`. When a merge bumps that version, the
Workspace image workflow builds the image on the same push, which takes
twenty minutes or more. A separate image job in the Release workflow, with
its own 80-minute timeout, waits for it, checking once a minute for up to
75 minutes; the package build starts only after it succeeds, so it keeps
its own 20 minutes, and nothing is published before both finish. If
either check fails, fix the cause (for example, let the image workflow
finish or rerun it), then rerun the failed Release run from the Actions tab
with "Re-run all jobs". No release was created, so the rerun starts clean.

The signed apt index expires 30 days after it is signed (its
`Valid-Until` line), after which `apt update` refuses it. The same
workflow therefore runs every Monday and signs the index again with no new
package, unless a release signed it less than 6 days earlier. If that
weekly run fails, fix the cause and rerun it from the Actions tab with
"Re-run all jobs"; its gate checks the index's date again, so the rerun
signs it. There are about three more Mondays before the index expires.

Release runs never overlap, and GitHub keeps only one waiting run per
concurrency group: when a new run is queued while one is running and
another is waiting, the waiting one is cancelled before its gate runs. A
release cancelled by a later merge needs nothing, because the later
release has its commits. A release cancelled by a later manual run is
replaced by that run, which builds from `main`.

The Monday re-sign has a concurrency group of its own, so it can never
cancel a waiting release. It still never writes the apt repository at the
same time as a release. If a release run that will sign the index is
queued or running when the re-sign's gate starts, the re-sign skips
itself, because that release signs the index anyway. A release counts
until its gate rules, and while its build or apt job is queued or running.
A release whose apt job waits for approval, a push the gate ruled no
release, and a failed build do not count, so the re-sign goes ahead. If a
re-sign is unfinished (queued, waiting or running) when a release reaches
its apt job, the release waits for it to finish, for up to 30 minutes. A skipped re-sign needs nothing unless that release then fails;
in that case fix the release and rerun it, or rerun the re-sign, before
the index expires.

## Secret scanning

Remote: the CI secret-scan job, plus GitHub secret scanning and push
protection on the repository.

Local: a pre-commit hook runs gitleaks on staged changes, then the same
Biome check CI runs (`biome check --error-on-warnings`) on the staged
TypeScript, JavaScript, JSON, and CSS files. A commit that would fail CI
lint is refused before it is made. Enable the hook once per clone:

```sh
git config core.hooksPath .githooks
```

Install gitleaks from https://github.com/gitleaks/gitleaks/releases or your
package manager. Files that legitimately contain secret-shaped strings are
allowlisted in `.gitleaks.toml`.

## Dependencies

Dependabot runs monthly. It groups npm minor and patch updates into one
pull request and GitHub Actions updates into another; npm major updates
get their own. Versions are pinned exactly and the
lockfile is committed.
