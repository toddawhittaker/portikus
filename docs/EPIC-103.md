# Epic 103: fix batch (site loopback pin, preview ping, Users window)

Branch `epic/103-fix-batch`, cut from main 3fee6e117. Closes #3103 and
#3105, and lands PR #3101. Test cleanups #3015 and #3046 are Epic 102,
run separately.

## Tasks

| Task | Owner (model) | Files it may touch | Closes | Starts after |
|---|---|---|---|---|
| T1 Site loopback pin survives a reboot | infra (Sonnet, high) | `infra/ansible/roles/caddy/tasks/main.yml`, `packaging/scripts/postrm`, `packaging/tests/prerm-units-test.sh` or a new test beside it, `infra/tests/` (new or existing hosts test), `docs/OPERATIONS.md` | #3103 | none |
| T2 Fixed `/__portikus/ping` on preview names | infra (Sonnet, high) | `infra/ansible/roles/caddy/templates/Caddyfile.j2`, `infra/tests/caddy-preview-test.sh`, `docs/BROWSER-HANDLING.md` (section 12 reserved paths), `docs/SPEC.md` section 24.7 | #3105 | none |
| T3 Users usage window remembered | builder (Sonnet, high), the agent that wrote #3101 | the files already in #3101, plus the web test setup that clears browser storage between tests | lands #3101 | none |
| V1 Rehearsal VM | infra (Sonnet, high) | none (verification only) | | T1 and T2 |
| T4 Fold | builder (Haiku) | `docs/STATUS.md`, `docs/SPEC.md` section 29, the OPERATIONS.md monitoring line from T2, delete this plan | | all fixes |

### T1

When cloud-init manages `/etc/hosts` (`manage_etc_hosts` true), setup
also writes the `127.0.0.1 <site> # portikus site address` line, last,
into cloud-init's hosts template for the distribution
(`/etc/cloud/templates/hosts.debian.tmpl` on Debian and Ubuntu). The same
marker finds it, so an address change replaces it. `postrm` purge removes
it as it does from `/etc/hosts`. When cloud-init is absent or does not
manage `/etc/hosts`, nothing changes. Tests cover the template edit, the
replacement, the removal and the no-cloud-init case. OPERATIONS.md says
why the template line exists.

### T2

Caddy answers `/__portikus/ping` on every preview name itself, before any
authorization, with `200` and the body `ok`, and never calls the API or a
student's application. The answer is identical for a real workspace's
name, a made-up name, and a stopped workspace's name, and sets no cookie.
`caddy-preview-test.sh` checks all of that, including that no request
reached `/preview/authorize`. BROWSER-HANDLING.md section 12 and SPEC.md
section 24.7 name the path and say why it is safe without sign-in. The
OPERATIONS.md line (point an uptime check at it) goes in the PR body for
the fold, since T1 owns OPERATIONS.md.

### T3

#3101 is retargeted from main to this epic. Its unit run fails because
the new test leaves "15" in browser storage and a later test file on the
same shard reads it (`usageColumns.test.tsx` expects "CPU, 5 min"). Clear
browser storage between tests so no test depends on another's leftovers.

### V1

Rollback to "ready", deploy the epic head, then: reboot the VM and check
the site name still resolves to 127.0.0.1 and sign-in works with no setup
run (if the rehearsal VM's cloud-init does not manage `/etc/hosts`, turn
that on for the trial, since that is the case under test);
`/__portikus/ping` on a real and a made-up preview name answers 200 with
no API request; full smoke with the kept sign-in file; `make
security-test` with `PORTIKUS_SECURITY_HEAVY=1`, since the preview gateway
changed.

## Reviews

code-reviewer on every task; security-reviewer on T2 (preview gateway)
and T1 (host name resolution the egress allowlist relies on). No
a11y-reviewer: T3 changes no markup.

## After the merge

The lab's Kuma monitor "Portikus previews" moves to
`https://kuma-check.kitestringlabs.dev/__portikus/ping`, expects 200 and
goes back to a 60-second interval, once VM 140 runs this epic.
