# Epic 95: Fix batch 95, Vite previews and two flaky specs

Branch `epic/95-fix-batch`, cut from main 9df6db7d. A fix batch of the
open GitHub issues that can be fixed now. Only T3 (the fold) edits
docs/STATUS.md, SPEC.md section 29 and this plan. A task may edit only
the SPEC.md sentences its own issue names.

Machines: L = linux-dev (this host), P = pve1-dev. At most two Playwright
runs at once on one machine.

## Rulings (Todd, 2026-12-11)

1. #2895: every workspace sets Vite's
   `__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS` to the preview suffix, with a
   leading dot so every preview host matches, next to
   `PORTIKUS_PREVIEW_HOST_SUFFIX` in `/etc/profile.d/portikus.sh`. The
   student guide and in-app Help explain `allowedHosts` for other dev
   servers. The gateway does not rewrite the Host header
   (BROWSER-HANDLING 13 keeps its two narrow rewrites).
2. #2903 and #2778 land as their own pull request into main (I1), not in
   this epic, because only the rehearsal VM can prove them.
3. #2642: the T2 debugger gets 90 minutes for it after fixing #2875. If
   it reproduces, the narrow fix lands in T2. If not, the issue is closed
   as not reproducible, citing both diagnoses.
4. Out of this epic: #2837 (waits on Dex and Caddy releases; checked
   again at the fold), #2541 (measure at the load test first), #2409,
   #2070, #627.

## Migrations

None expected. A task that needs one stops and reports.

## Tasks

| Task | Issues | Owner, model | Machine | Files it may touch | Starts after |
|---|---|---|---|---|---|
| T1 Vite allowed hosts | #2895 | builder, Sonnet high | L | `apps/workspace-controller/src/start-setup.ts` and its tests (including the profile assertion in `provider.test.ts`); `docs/STUDENT-GUIDE.md` "Previews"; `apps/web/src/help/content/student.tsx` (the previews topic) or `studentTrouble.tsx`, and the Help e2e spec for that topic; the BROWSER-HANDLING.md and SPEC.md 14 sentences on the Host header | none |
| T2 flaky specs | #2875, #2642 | debugger, Opus medium, 3-hour box (90 minutes of it for #2642) | P | `e2e/admin-health-activity.spec.ts`; for #2642 only, `e2e/helpers.ts` or the Playwright web server setup and the narrow fix its cause needs, named in the report | none |
| R rehearsal check | #2895 | infra, Sonnet high | L | none; reports results | T1, and I1 has released the rehearsal VM |
| T3 fold | all | orchestrator | L | `docs/STATUS.md`, SPEC.md section 29 and lasting rules; deletes this plan | every other task, the fix round, R |

Waves, for reading only: T1 and T2 start at once; reviews start when T1
lands; R after T1 and I1's VM work; then the fix round and T3.

R: `make rehearsal-hold`, `make rehearsal-rollback`, `make deploy-app`
with the epic head, `make rehearsal-oidc-mock`, the full smoke with the
kept sign-in file, `make security-test`, then in a fresh workspace
`npm create vite@6` with no config change, `npm run dev`, and a preview
that loads and hot-reloads an edit. `make rehearsal-release` at the end,
also after a failure.

Reviews: code-reviewer over the epic head and the repo's dead code;
security-reviewer on T1, since it widens a dev server's host check to
every preview host (SPEC.md 24.3, DNS rebinding). No a11y review: the web
change is Help text only.

## Infrastructure pull request into main (I1)

One infra agent (Opus medium, L), branch `infra/95-ipv4-io-limits` from
main 9df6db7d, its own PR into main. It holds the rehearsal VM
(`make rehearsal-hold`) from its first VM command to its last. In order:

1. #2778: confirm the finding first. In two workspaces on the rehearsal
   VM, run a sustained read and write load (fio) in one while the other
   measures file and terminal latency against the five-second peer target
   (SPEC.md 25.2, CAPACITY.md). If peer latency stays within target,
   close #2778 with the numbers. If not, add per-device `limits.read` and
   `limits.write` to the root disk in the workspace profile and to the
   home, Docker and recovery volumes in
   `apps/workspace-controller/src/provider-host.ts`, as Ansible variables
   with defaults sized from the measurement, and show the same test
   passing. It reports the chosen values and why.
2. #2903: run the Playwright install step in
   `infra/workspace-image/portikus.yaml` with
   `NODE_OPTIONS=--dns-result-order=ipv4first`, and prove it with a
   rehearsal image build.
3. The full smoke with the kept sign-in file and `make security-test`,
   then `make rehearsal-release`.

Files: `infra/workspace-image/portikus.yaml` (that step only),
`infra/ansible/roles/portikus_workspace_profile/templates/workspace-profile.yaml.j2`,
`infra/ansible/site.yml` (new variables), `provider-host.ts` and its tests,
the infra tests for the profile, `docs/CAPACITY.md` (the disk I/O
section), and the SPEC.md 25.2 sentence. Merging I1 is Todd's decision.
