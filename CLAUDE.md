# CLAUDE.md

Guidance for Claude Code here. Portikus is a browser-based agentic
development workspace for students. Keep this file under 150 lines. It
holds only pointers and process rules: how work is delegated, tested,
reviewed, and merged. Status, history, architecture, and what the code
does belong under `docs/`, cited by file and section, never here.

## Where things are documented

- `docs/OVERVIEW.md`: one-page orientation and the design rules every
  change must respect. Read this first.
- `docs/STATUS.md`: a one-sentence summary of each epic and the open
  items.
- GitHub issues (labels `enhancement` and `bug`): wanted work that is not
  yet an epic or task. File one when the user defers something.
- `docs/VISION.md`: product intent. Wins on questions of intent.
- `docs/SPEC.md`: requirements. Wins on implementation detail. Section 29
  lists epics in order, section 30 milestone gates, section 24 security.
- `docs/STACK.md`: technology choices and why. Section 2 is the repo
  layout, section 13 testing, section 15 observability, section 31 the
  Make targets, section 34 the stack summary, section 35 what was rejected.
- `docs/HOW-WE-WORK.md`: a plain-English guide to working with AI agents.
- `docs/WORKFLOW.md`: local development, branching, pull requests, CI,
  secret scanning, and the pre-commit hook.
- `docs/DESIGN.md`: the visual design, mirrored under `design/`.
- `docs/INSTALL.md`: the operator's install guide (`apt install portikus`).
  `docs/OPERATIONS.md`: the operator's runbook and the lab VM.
  `docs/HOSTING.md` and `docs/CAPACITY.md`: server sizing and load tests.
  `docs/MULTI-SERVER-PLAN.md`: proposed design for several compute servers.
- `docs/STUDENT-GUIDE.md`, `docs/INSTRUCTOR-GUIDE.md`, `docs/ADMIN-GUIDE.md`:
  the user guides; the in-app Help covers the same ground.
- `docs/BROWSER-HANDLING.md`: application preview and the URL broker for
  CLI browser requests (Epics 8 and 9).
- `docs/adr/`: decision records, one for any choice a reader asks "why" of.
- `docs/video/`: the walk-through video; its script is `e2e/demo/STORYBOARD.md`.

Before implementing any subsystem, read the SPEC.md and STACK.md sections
that cover it. Cite sections by number in prompts, commits, and reports.

## Layout and commands

`apps/` holds the five processes (api, worker, workspace-controller,
workspace-agent, web), `packages/` the shared libraries (contracts,
config, db, auth, observability, ui, agent-client, mock-lms),
`e2e/` the Playwright tests, `infra/` the VM, image, and Ansible,
`packaging/` the Debian package. STACK.md section 2 describes each.

Prerequisites: the `.nvmrc` Node (a SessionStart hook puts it on PATH in
Claude sessions; humans run `nvm use`) and pnpm via `corepack enable`.

| Command | What it does |
|---|---|
| `pnpm install --frozen-lockfile` | Install from the committed lockfile |
| `pnpm typecheck` / `pnpm lint` / `pnpm test` | The three fast checks |
| `pnpm test:coverage` | Tests with the coverage floors CI enforces |
| `pnpm test:e2e` | Playwright browser tests |
| `pnpm build` / `pnpm dev` | Build everything, or run every app in watch mode |
| `make check` | typecheck, lint, docs links, test with coverage, build, infra checks |
| `make build-deb` / `make deploy-app` | Build the Debian package, install it on the VM |

`make help` lists every target. Prefer a Make target over an invented
command. Database tests need `TEST_DATABASE_URL` (WORKFLOW.md, "Local
PostgreSQL for database tests").

## How work gets done here

The main session is an orchestrator: understand the request, write good
prompts, spawn agents, verify their claims, and report in plain English.
It does the work itself only for a one-line lookup or edit. Agents live in
`.claude/agents/`:

| Agent | Use for |
|---|---|
| Explore | Finding where things are, on the smallest model. Feed its report to other agents. |
| architect | Read-only design before a feature epic's plan, and the review at each SPEC.md section 30 milestone gate (WORKFLOW.md, "Epic plans"). |
| builder | Implementing a scoped change against a named SPEC.md section. |
| tester | Designing tests that pin SPEC.md invariants, then running them. |
| security-reviewer | Read-only review against SPEC.md section 24 trust boundaries. |
| code-reviewer | Read-only review for correctness, then YAGNI/KISS/DRY/SOLID quality. |
| a11y-reviewer | Read-only accessibility review of UI against SPEC.md section 25.8. |
| ui-designer | Building or polishing UI in `apps/web` and `packages/ui` to the design system: semantic markup, container-driven layout, performance first. Review-only on request. |
| infra | Anything under `infra/`: OpenTofu, Ansible, cloud-init, Incus, images. |
| debugger | Finding the root cause of a failing test or wrong behaviour whose cause is unknown, time-boxed, with only the narrow fix. Host and VM failures go to infra. |
| merger | Diagnosing a red task PR run (flake, conflict, real failure) and updating a branch that fell behind with conflicts. Cheap. |

Orchestration rules:

- Delegate to the cheapest agent that can do the job. Run Explore first
  when a location is unknown and pass its paths on. When a builder or
  tester prompt settles every choice, spawn it on Sonnet at high effort
  and tell it to stop and report any choice the prompt leaves open.
- Run independent agents in parallel. Never let two agents edit the same
  files; split by package or directory and merge in the main session.
- A good prompt names the SPEC.md and STACK.md sections, the files in
  scope, the base commit, what done looks like, and what to leave alone.
- Agent worktrees start at `main`. Tell a worktree agent the exact commit
  to reset to, and land its work with `git diff <base> <head> | git apply
  --3way`, not a rebase.
- Verify before relaying: run `pnpm typecheck` and `pnpm lint` on an
  agent's work; a Stop hook runs both for builder, tester, debugger and
  ui-designer.
- When agents disagree, read the spec section in dispute and rule. If the
  spec does not settle it, bring both positions and a recommendation to
  the user. Say what was ruled in the report.
- Default effort is low. Raise it for one task when it needs sustained
  reasoning, high for intensive debugging. Time-box debugging agents.
- Never `git add -A`; stage paths explicitly, above all under `infra/`.
- Delete local branches and agent worktrees after a merge.

## Testing rules

- Tests are part of done. A change ships with unit tests for its logic,
  and any change a student or administrator can see ships with Playwright
  tests too. Design tests from the SPEC.md invariant, not from what the
  code happens to do.
- Write the test first when the behavior is clear enough to state; at
  minimum, a bug fix starts with a failing test that reproduces it.
- Coverage must stay above the floors in `vitest.config.ts`. Do not lower
  a floor to make a run pass; say so and let the user decide.
- Before a pull request: `make check` and `pnpm test:e2e` green locally,
  with a fresh test database, because a shared one hides gaps.
- Infrastructure changes are verified on this host from bootstrap through
  the smoke test before their pull request is opened.

## Review and merge rules

- `main` changes only by pull request, and merging it is the user's
  decision. Prepare the pull request, citing the SPEC.md and STACK.md
  sections it serves and how it was verified (WORKFLOW.md, "Pull
  requests"), then report and stop.
- Running an epic (task PRs and how they land, which reviewers run, the
  fold, the epic PR) follows the `epic-run` skill; a code quality audit
  follows `refactor-audit`; slow CI follows `ci-speed`; deploying to the
  lab VM follows `lab-deploy`; changing the walk-through video follows
  `demo-video`.

## Design defaults

- Build only what was asked. No options, abstractions, or files for needs
  nobody has today.
- Prefer boring, mature technology with explicit interfaces over framework
  magic (STACK.md, "Purpose"). Use what is already in the repo before
  adding a dependency, and say why if you add one.
- Pin exact dependency versions and commit the lockfile.
- Never write code that commits, branches, tags, or stashes in a user's Git
  repository on the platform's behalf (SPEC.md section 12.5).
- The platform never logs secrets, prompts, source code, or terminal bytes
  (STACK.md section 15, ADR 0012).
