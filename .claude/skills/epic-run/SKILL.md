---
name: epic-run
description: Use when the orchestrator starts or continues a Portikus epic (a feature epic or a fix batch) and must take it from branch to a green epic pull request ready for Todd's merge.
---

# Running an epic end to end

The main session orchestrates; agents do the work (CLAUDE.md, "How work
gets done here"). Plans and folding follow docs/WORKFLOW.md, "Epic plans".
Keep the run's place in `HANDOFF.md` at the repository root (local,
ignored by Git), so the run survives a context reset: every ruling, and a
dated progress line as each step finishes. Its first line names the epic
branch (`Branch: epic/<n>-<name>`). Append the progress line in the same
batch of tool calls as the next real action, never as a step by itself.
Do not put epic status in memory.

## Steps

1. **Branch.** `git fetch origin`, then cut `epic/<n>-<name>` from the
   current `origin/main` commit. Write that commit down; it is the base for
   every wave-one agent.
2. **Design (feature epics only).** Run architect before writing the plan.
   Fix batches skip this.
3. **Plan.** Write `docs/EPIC-<n>.md` (tasks, owner agent, files each task
   may touch, issues it closes) and land it on the epic branch through a
   plan PR. Give each task a "starts after" column naming the task PRs
   whose files or code it needs (often none). Ask Todd plan questions one at a time, each with a
   recommendation.
   **Keep test cleanups out of fix and feature epics.** Work that changes
   no product code (test refactors, shared test helpers, tidying specs)
   goes in its own epic or its own PR into main, planned to start after
   this epic merges. Folding it in makes the fixes wait on extra tasks,
   review rounds and the flakes those tasks cause: in Epic 98 that cost
   about two hours. Tell Todd the split at plan time.
   **Then stop for Todd's approval.** Show Todd the plan itself, not just
   a link: each task with its owner agent, model, files and the issues it
   closes, the waves, and the rulings made. Ask for approval and wait.
   Change the plan if Todd asks, and show it again. Spawn no task agent
   until Todd approves, unless the request already said to run the epic
   through without stopping (an AFK run). Record the approval in
   `HANDOFF.md` so a continued run does not ask again.
4. **Split tasks** so no two agents edit the same files. When files must
   overlap, the later task waits for the earlier one. Start each task as
   soon as the PRs in its "starts after" column have merged, cut from the
   epic head at that moment; never hold a task for a whole wave to land.
   Waves are only a way to read the plan.
5. **Pick models** per CLAUDE.md "Delegation" and "Orchestration rules":
   Haiku for mechanical work, Sonnet at high effort when the prompt settles
   every choice, Opus for design or diagnosis.
6. **Write the shared rules file** in the scratchpad (template below) and
   point every task prompt at it. Each prompt adds the task row, the base
   commit, the files in scope, and what done looks like.
7. **Verify each report** before merging: in the agent's worktree run
   `corepack pnpm typecheck` and `corepack pnpm lint` (builder, tester,
   debugger and ui-designer also run these in a Stop hook), read the diff, check with
   `gh pr view <n> --json files` that the files it claims are in the PR,
   and rule on anything it did outside its file list. A test the diff
   skips or marks as expected to fail is a finding, not a pass: rule on
   it before the merge. Before pushing any edit of your own, run
   `pnpm lint` and `node scripts/check-comment-history.mjs`.
8. **Land by auto-merge.** The repository allows auto-merge. Once a task
   PR passes step 7, run `gh pr merge <n> --auto --squash --delete-branch`.
   GitHub merges it when its CI is green. The epic rulesets do not require
   a branch to be up to date, so green PRs land in parallel.

   **Fast CI is a standing rule (Todd).** GitHub's free runners allow 20
   jobs at once, so CI throughput, not test speed, sets how fast an epic
   lands. A task PR into an epic skips the seven browser shard jobs;
   the epic push run and the epic PR into main run them. So:
   - **Trains.** Whenever two or more reviewed PRs into the same epic are
     waiting, merge their branches into one `train/<n>-<letter>` branch,
     check `pnpm typecheck` and `pnpm lint` on it, open one PR listing
     what it lands, set it to auto-merge, then close the originals and
     cancel their runs (`gh run cancel`). A lone PR goes on its own. Do
     not queue many PRs individually just because each run is small.
   - **Never let runs queue.** Check `gh run list` when you queue work; if
     runs are queued behind the 20-job limit, batch or cancel before
     adding more.
   - **A green run on a chosen head** (a lab deploy, the epic PR): a newer
     push to the epic cancels the older push run, so hold new merges into
     that epic until the run you need has finished. A task PR
   into the epic has no human review; Todd reviews once, at the epic
   level. Never use auto-merge on a PR into main; Todd merges main.
   Main-into-epic and epic-into-main use merge commits.

   Hand a PR to merger only to diagnose a red run (flake, conflict or
   real failure; it reruns flakes and escalates the rest) or to update a
   branch that has fallen behind with conflicts. Do not use a shell loop
   in the main session.

   Keep one background watcher running for the whole epic (Monitor, a
   60-second poll, re-armed when it expires). It reports every failing
   check and every merge conflict on any open PR into the epic (a
   conflicting PR runs no CI, so a red-check-only watcher misses it), every merge, every epic push run
   result, and failing checks on the epic PR. Chase a red result the
   moment it arrives: a red PR blocks every task that starts after it, and
   nothing else wakes the orchestrator. PRs are not tested together, so a
   red epic push run comes first, before any new task starts. A newer push
   to the epic cancels the older push run, so a red run points at every
   merge since the last green one: bisect that range (read each task's
   own run, then rerun the browser specs it touches) rather than expecting
   one push run per merge commit.
9. **Review each task as it merges,** not in a batch at the end. When a
   task PR lands, start its reviewers on a read-only worktree at that
   epic commit, scoped to that PR's diff, while the other tasks run; PRs
   that land within a few minutes of each other share one review. Fix-round
   PRs are reviewed the same way. Never wait for the last task to land
   before reviewing the ones already in. Run in parallel, per the diff:
   - code-reviewer always, over the epic head and the whole repo's dead
     code;
   - security-reviewer when the epic touches auth, the preview gateway,
     the workspace agent, file APIs, Incus, or nested Docker;
   - a11y-reviewer when it touches `apps/web` or `packages/ui`.
10. **Fix round.** Rule on each finding: fix now through task PRs, or
    record as a STATUS open item. Land fixes the same way (step 8), also without human
    review, then have each reviewer confirm its findings are closed.
11. **Rehearsal VM full smoke** when the epic touches install, packaging
    or infra. One infra agent owns the rehearsal VM for the run. It must
    make a Dex sign-in file (email and password, mode 0600) the
    way `infra/tests/install-test.sh` `first_signin()` does; a smoke that
    skips the Dex sign-in is incomplete. The rehearsal VM is ours to
    change freely; this never applies to the lab VM.
    Give that agent the whole sequence up front, because each VM round
    costs time. The rehearsal VM and its "ready" snapshot of main are
    kept between epics, so the run starts from the snapshot. The agent
    that owns the VM runs `make rehearsal-hold WHY="<epic and step>"`
    before its first VM command and `make rehearsal-release` when it is
    done, also after a failure, so the scheduled run stays off the VM
    meanwhile. Then: `make rehearsal-rollback`, `make deploy-app` with the epic head, `make
    rehearsal-oidc-mock` for the sign-in trial, the full smoke with the
    sign-in file (three lines: email, password and the second-factor
    secret; the kept one is `~/.config/portikus/rehearsal-signin`), then
    `make security-test`. Add `PORTIKUS_SECURITY_HEAVY=1` (the reboot and
    cross-workspace checks, about 25 minutes) only when the diff since the
    last heavy pass touches the areas security-reviewer covers in step 9,
    or infra or packaging. `make rehearsal-up` only when no VM exists.
    Delete a workspace row left in `error` by a stopped run before
    rerunning, and keep the VM until the results are read.
    In a fix batch, plan VM-only verification (a version pin, an install
    test) as its own pull request into main unless the code fixes depend
    on it, so the epic does not wait on it; offer Todd that split at
    plan time.
    The rehearsal VM is 8 cores and 8 GB by default; no command that
    creates it raises the size.
    **Start the VM early, not at the end.** Start the first VM run as
    soon as the server, install and infra tasks have landed, on that epic
    head, while reviews, web tasks and fixes still run. Waiting until the
    last fix lands puts one to three hours of serial VM time at the end
    of the epic.
    **Clean installs only when install changes.** Run `make install-test
    KEEP_VM=1` only when the epic changes install, upgrade, packaging or
    migrations, because a rollback does not prove a clean install. It
    destroys the VM and its snapshot, so `make rehearsal-snapshot`
    straight after it and save its sign-in file as the kept one (mode
    0600).
    **Reruns roll back; they do not rebuild.** After a later fix, the
    same snapshot-first sequence again: rollback, `make deploy-app`, the
    smoke and `make security-test`.
    **Skip a rerun the diff cannot affect.** Before a VM rerun, read
    `git diff --stat <last VM-tested commit> <epic head>`. When it holds
    only browser and unit tests (`e2e/`, `*.test.*`) and docs, do not
    rerun: the last pass stands, and the epic PR says which commit the
    VM tested and that later commits change only tests or docs.
12. **Fold task** (last task PR): draft it while the fix round runs,
    since the task PR bodies already hold the STATUS lines, and finish it
    when the last fix lands. In STATUS.md add the epic's entry of one
    sentence, add its new open items at one line each, and remove
    the open items it fixed; no task lists, test counts or rehearsal
    logs. Add the epic's entry to SPEC.md section 29, move lasting rules
    into SPEC.md, delete the plan, and carry a
    `Fixes #N` line for each issue. Check `git diff main...epic --
    docs/STATUS.md` shows the entry.
13. **Epic PR into main.** Cite the SPEC.md and STACK.md sections and how
    it was verified (WORKFLOW.md, "Pull requests"). One `Fixes #N` per
    line. Keep the body in the scratchpad and update it with
    `gh pr edit --body-file`.
14. **Check CI yourself.** `gh pr checks <epic PR>` must be all green, not
    just the merger's word; push runs skip jobs the PR run includes.
15. **Stop.** Report the PR and wait. If SPEC.md section 30 marks a
    milestone gate after this epic, offer the architect's whole-system
    review (WORKFLOW.md, "Epic plans"). Todd merges main. After the
    merge, delete `HANDOFF.md`, and have an infra agent refresh the
    rehearsal VM's snapshot to main, between `make rehearsal-hold` and
    `make rehearsal-release` as in step 11: `make rehearsal-rollback`, `make
    deploy-app` from main, the full smoke with the kept sign-in file and
    `make security-test`. Only when both pass with 0 failures, `make
    rehearsal-snapshot`; otherwise keep the old snapshot and report the
    failures. When main differs from the commit the VM last passed only in
    tests and docs (step 11, "Skip a rerun"), skip the smoke and security
    test: rollback, `make deploy-app` from main, check `/health` and an
    empty workspace list, then `make rehearsal-snapshot`. Never offer to
    destroy the rehearsal VM.

## Gotchas

- Worktree agents start at `main`. Always give the exact base commit and
  tell them to `git reset --hard` to it.
- `gh pr update-branch` on an epic sometimes fails with a GraphQL error
  ("Something went wrong"). Merge main into the epic through a task branch
  and PR instead, landed with a merge commit.
- Keep an agent's worktree until its PR merges; removing it early makes the
  agent impossible to resume for a CI fix. After the merge, delete the
  branch and worktree without asking.
- Tell reviewers never to switch branches in the main checkout.
- A fresh worktree needs `corepack pnpm build` before e2e.
- Agents share the scratchpad; give each its own subfolder.
- An agent waiting on a merge can deadlock; tell running agents not to wait
  for their PR to land.
- Never echo "merged" without checking `gh pr view N --json state`.
- A task PR stuck for more than 30 minutes on a failure nobody can
  explain becomes its own task: hand the failure to debugger (infra for
  a host or VM failure), time-boxed, with the failing output. Do not
  hold tasks that do not need its files.
- A test that fails, passes on a rerun, and fails again is a bug to fix
  now, in a debugger task of its own: it is often a real race in the
  code.
- Run at most two Playwright runs on one machine at once. More than that
  loads it so heavily that every run slows and timing tests flake.
  Spread agents across the machines, or stagger them, to stay under it.
- A background job's time limit counts time spent waiting in a queue.
  Start each check as its own job when the one before it ends, rather
  than chaining waits into one long job.
- An agent that reports "waiting on its own background work" for more
  than ten minutes has usually stalled on a monitor. Resume it with
  SendMessage and tell it to finish its runs in the foreground.

## Shared rules file template

```markdown
# Epic <n> shared rules for task agents

Epic <n>, branch `epic/<n>-<name>`, cut from main <commit>. The plan is
docs/EPIC-<n>.md on the epic branch; read your task's row.

- In your worktree: `git fetch origin && git reset --hard <base from your
  prompt>`, then `git switch -c task/<n>-<short-name>`.
- Node: the .nvmrc version must be first on PATH (the SessionStart hook
  does this; otherwise use its full path). Run `corepack pnpm install
  --frozen-lockfile`, and use `corepack pnpm` for every pnpm command.
- Database tests: a private, fresh test database named after your task
  (docs/WORKFLOW.md, "Local PostgreSQL for database tests").
- Scratchpad <path> is shared; use a subfolder named after your task.
- Tests first: a bug fix starts with a failing test. Design tests from the
  SPEC.md invariant. Anything a user can see ships with Playwright tests.
- Verify the way CI does, so the PR goes green on its first run (each
  extra CI round costs about 20 minutes). Before opening the PR, merge the
  current epic head into your branch. Then run the unit suite as CI shards
  it (both shards, with `TEST_DATABASE_URL` set), not just the changed
  files, and `node scripts/check-changed-coverage.mjs` against the epic
  branch (CI's bar is 80% of changed lines). Run every Playwright spec for
  each page your change touches, including help pages and text-only edits,
  and including specs other tasks wrote for that page. CI does not run the
  browser tests on a task PR into an epic, so this local run is the only
  browser check before your PR merges: list each spec with its counts in
  your report.
- A failure near your code is yours until it is shown to fail the same way
  on the base without your change. "Passes when run alone" does not prove
  a flake.
- Before the PR: typecheck, lint, and affected tests green (`make
  infra-check` for infra or packaging). Report commands and counts.
- Do not edit docs/STATUS.md, the plan, or SPEC.md section 29. Put a
  proposed STATUS line (one sentence delivered, any new open items) in
  the PR body.
- Never `git add -A`. No attribution lines. Never force-push; merge the
  epic branch in to catch up.
- PR into `epic/<n>-<name>`, not main. Body: `Refs #N`, the SPEC.md
  section served, how it was verified, the STATUS line. Do not merge,
  and do not wait for the PR to land; report as soon as it is open.
- Stay inside your listed files; name any exception in the report.
- Never touch the lab VM or the retired pilot VM. Only the agent whose
  prompt says so may use the rehearsal VM.
- If a choice is left open, stop and report it rather than guessing.
- Report: PR number, head commit, what was built and left out, test
  commands with results.
```
