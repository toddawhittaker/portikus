# Status

This file says, in a sentence per epic, what each epic delivered, and then
lists the open items: gaps that are still true today. Epic order and
acceptance criteria are in `docs/SPEC.md` section 29, and the reasons for
decisions are in `docs/adr/`. The detailed history up to Epic 60 is in
`docs/archive/STATUS-HISTORY.md`; later detail is in the epic pull
requests and git history.

An epic's fold task adds a one-sentence entry below, adds any
new open items, and removes the open items the epic fixed. Wanted work
that is not a gap in something built goes in a GitHub issue instead.

## Epics

- **Epics 0 to 3.5, foundations.** The pnpm monorepo, the reproducible platform VM (OpenTofu, cloud-init, Ansible, Incus, LVM thin storage), the Debian 13 workspace image with nested Docker, the controller, API and worker, and one Debian package for the control plane.
- **Epics 4 and 5, sign-in and terminals.** OpenID Connect (OIDC) sign-in with sessions in PostgreSQL and roles denied by default, Caddy in front, and terminals as one tmux session each run by the workspace agent and reached by a WebSocket through the API.
- **Epic 6, the three-pane shell.** The design system in `packages/ui`, projects as folders under `~/projects`, terminal splits and saved layouts, the disconnect grace period, and structured logging.
- **Epics 7 and 7.1, files and Git.** The file tree, the Monaco editor, search, Git status and change review, and the pilot fixes after them.
- **Epics 8 and 8.1, preview.** The Running pane, project checks, and authenticated preview of a running app on a host only its owner can reach (ADR 0018), and two fix batches.
- **Epics 9 to 9.2, coding agents.** Launchers for Claude Code and Codex, the URL broker for links a workspace program opens, session change review, per-user settings, and the fixes from a WCAG 2.2 AA review, including a screen-reader mode.
- **Epics 10 and 11, recovery and administration.** Recovery points with restore, storage classes and reset workflows; the admin page with workspace actions and grow-only storage; and workspace traffic to private address ranges dropped.
- **Epics 12a and 12b, security tests and pilot readiness.** The route authorization matrix and isolation tests (SPEC.md section 30, Gate C), Dex as the sign-in server, load runs, backup and restore, the rebuild exercise and the runbook in `docs/OPERATIONS.md`.
- **Epics 13 and 13.1, LTI.** LTI 1.3 launch from a learning management system (LMS), an instructor role, and linking a course account to a single sign-on (SSO) account (ADRs 0025 and 0026).
- **Epics 14 to 14.3, sign-in providers and the resource guard.** Provider sign-in through Dex, a first-administrator setup code, the egress proxy, Dex as the only front door with a local administrator on every install (ADR 0031), and the resource guard with CPU throttling and idle stop (ADR 0032).
- **Epics 16 to 23, resilience and admin tools.** A size-capped `/tmp`, tmux in its own unit and recorded out-of-memory exits (ADR 0035), protected platform services (ADR 0034), Health trends (ADR 0036), Monitor and the administrator's process list (ADR 0037), and admin and student polish and fixes.
- **Epic 24, admin operations.** Workspace egress in open or allow-list mode, per-workspace limits, re-provisioning and backup operations (ADRs 0038 to 0043).
- **Epic 25, UI polish and help.** Toggletips, page introductions, and the in-app `/help` page by role.
- **Epics 15 to 15.3, `apt install portikus`.** An operator installs Portikus on a Debian 13 server with `apt install portikus` and a few questions, and the server backs itself up (ADRs 0029, 0030 and 0044); then the install guide, community files and fixes.
- **Epics 26 and 27, Docker cache and certificates.** A Docker Hub pull-through cache with a seeded image store (ADR 0045), and a Certificate admin tab (ADR 0046).
- **Epics 28 to 33, fixes and code quality.** "Keep running until", shared helpers and lint limits, the architecture review fixes, start retries, split hotspots with one deadline per controller call, and UI polish (ADR 0047).
- **Epics 34 to 36, internet launch.** A public site with sign-in limits, second factors and passkeys, invitations instead of self sign-up and off-site backups (ADRs 0048 to 0050), alert channels and a root shell (ADRs 0051 and 0052), and sign-in hardening (ADRs 0053 and 0054).
- **Epics 37 to 41, fixes and agents.** Fix batches, voice input (ADR 0055), and Claude Code and Codex in a shared folder that updates without new images (ADR 0056).
- **Epic 42, instructor features.** Read-only project sharing, roster sync, Deep Linking to a starter project, and agent usage counts (ADRs 0057 and 0058).
- **Epics 43 and 44, admin self-service.** A root site job that applies the site address, proxy hosts and LMS platforms with a trial and revert (ADRs 0059 and 0060), DNS checks, and clean package removal (ADR 0061).
- **Epics 45 to 47, image and operator tests.** Playwright's Chromium in the image and a Docker seed list (ADR 0062), purge and reinstall tests, and workspace polish.
- **Epics 48 to 51, live help and identity.** Instructor live help and layout sync between browsers (ADR 0063), account email, invitations by email, passkey linking and provider group sign-in (ADR 0064), and fixes.
- **Epics 52 and 53, code help.** Language servers in the workspace, Agentic or Traditional course profiles, a redesigned Settings page, and code help per language (ADRs 0065 to 0067).
- **Epics 54 and 55, fix batches.** Load-proof unit tests, backup and audit fixes, and faster backup deletion.
- **Epics 56 to 59, agent status and chat.** Working and needs-input marks with plan usage meters (ADR 0068), the Claude Code chat tab (ADR 0069), its fix batches, and agent and subagent rows with chat shell commands and file mentions (ADRs 0070 to 0073).
- **Epic 60, documentation refresh.** The guides, in-app Help and images brought up to date, and this file cut to this form.
- **Epics 61 to 65, UI refresh.** A new look in both themes (DESIGN.md section 11), chat titles and the terminal question card (ADRs 0074 and 0075), the admin and instructor redesign (DESIGN.md section 9), and editor colour schemes.
- **Epic 66, Codex in the chat.** A Codex chat tab through a chat core shared with Claude Code, with switching between them mid-conversation (ADR 0076).
- **Epic 67, usage savings.** Cheaper agent defaults, capped shell output in the chat, nightly agent updates behind a switch, and check history.
- **Epic 68, catalog, API keys and MCP.** An operation catalog with an OpenAPI document, scoped API keys, and an MCP (Model Context Protocol) server at `/mcp` (ADRs 0077 to 0079).
- **Epics 69 and 70, built-in AI.** An administrator's provider key, model prices, an assistant for administrators and instructors with approval cards, alert explanations and a weekly summary (ADRs 0080 to 0082, SPEC.md section 20.5).
- **Epics 71 to 73, fix batches.** Load-proof tests, a fallback package mirror, a test site alert, and fixes from the open items.
- **Epic 74, side conversations.** `/btw` side questions beside a chat that never enter the conversation (ADR 0083).
- **Epic 75, element picker.** Picking an element in a preview and sending it to an agent (ADR 0084).
- **Epic 76, Cloudflare Tunnel.** Portikus behind a tunnel with real client addresses, previews on a separate site, and long operations kept under the tunnel's 100-second limit (ADR 0085).
- **Epics 77 to 80, fix batches.** iPad keyboard and Monaco fixes, lab VM 140 as the test target with a nightly rehearsal run, host-only preview cookies, and subagent rows that stay working while a background job runs.
- **Epics 81 and 82, code audit batches.** The 2 December 2026 code audit's defects fixed, including a 30-second start delay on Incus 7.7, and each repeated rule given one home, with one root job queue and a shared systemd hardening baseline.
- **Epic 83, security batch 1: sign-in and sessions.** Session limits and rotation, step-up proofs for sensitive staff actions, issuer-bound accounts, and alerts for API key staff changes (SPEC.md sections 5.1, 5.3 and 24.13).
- **Epic 84, security batch 2: previews and browser.** Sockets close when access ends, a loopback relay for helpers' previews (ADR 0086), and stricter preview origins, cookies and Caddy limits (SPEC.md sections 14 and 24.3).
- **Epic 85, security batch 3: isolation and infrastructure.** Workspace starts check the effective Incus settings, egress and caches are tightened, SSH host keys are checked, and the tunnel profile is an install answer (SPEC.md sections 16.6, 23 and 24).
- **Epic 86, security batch 4: LTI and courses.** One LMS registration per issuer, stricter launch checks, a guarded daily roster sync, and closing a course (SPEC.md sections 5, 7.2 and 24).
- **Epic 87, security batch 5: AI and MCP.** One outbound destination table with limits, one monthly cost check, masked and bound assistant approvals, and no institution keys in production workspaces (SPEC.md sections 10.6, 20.4 and 20.5).
- **Epic 88, security batch 6: workspaces and files.** Held directory handles, hard-link and zip limits, Git commands that run nothing a repository names, budgets on file relays and sockets, and no workspace text in logs or errors (SPEC.md sections 7.6, 11.2, 24.2 and 24.6).
- **Epic 89, security batch 7: data and operations.** Restores that use only a checked private copy and void keys and invitations, a restore notice for administrators, the off-site copy's status on the Backups tab, student data deleted after an administrator's retention period unless held, step-up proofs for removing or renaming a second factor, a newer-Incus alert, `portikus versions` and a monthly pinned-versions report (SPEC.md sections 5.3, 24.4, 24.9, 24.12 and 25.10).
- **Epic 90, fix batch.** Student processes no longer inherit the agent's `NODE_ENV`, a resumed chat's context meter starts from its saved figures, preview sockets work between a workspace's own ports, the file tab shows more image types and plays audio and video up to 50 MiB, price sources take a query string, a removed person is listed once, and a request caught by a sign-in gate's new session is sent again (SPEC.md sections 5.2, 5.3, 10.8, 11.6, 14.6, 18.1, 20.4 and 24.3).
- **Epic 91, operations and hardening.** Per-student coding-agent provider keys, incident response actions (audit export and hold, end every session, staff only) and `portikus rotate-secrets`, an administrator's process stop and kill judged by the host through the controller (ADR 0087), LDAP carry-over and removal of single sign-on accounts, a per-workspace bandwidth cap, the reinstall list with Run now, admin search, linking that keeps a course removal in force, and libvirt provider 0.9 (SPEC.md sections 5.1 to 5.3, 10.6, 19.4, 20.1, 22.3, 24.8, 24.11 and 24.13).
- **Epic 92, security batch 8: app code.** The 27 audit findings in app code are fixed: socket status pushes bounded, relay and path checks, session and sign-in races, LTI roster safety, key and secret masking, lifecycle audit atomicity, a root-shell deadline, and DOMPurify 3.5.0 (SPEC.md sections 5.3, 24.1, 24.2, 24.5 to 24.9 and 24.11 to 24.13).
- **Epic 93, security batch 9: infrastructure.** Caddy v2.11.9 and Dex v2.46.1 are built on a pinned Go toolchain, Caddy's logs hold no ticket, query or credential header and the main site sends `Permissions-Policy` and `Cross-Origin-Opener-Policy`, workspaces get IPv6 filtering, no Squid relay to the VM's own addresses, no Incus autostart and a DNS budget, a backup set earns retention credit only when its signed manifest verifies and the audit purge honours a hold made meanwhile, kept staff-change alerts also reach install-time channels, Incus is held back from routine upgrades, Node ships without npm, `portikus versions` reports running binaries, the release workflow has a fresh-repository path for rotating the apt signing key, and the docs follow (SPEC.md sections 19.4, 20.3, 21.13, 24.2 to 24.5, 24.7 to 24.10 and 24.12).
- **Student walk-through video.** An 11-minute video of a student's first session, published on YouTube and linked from the README, with its recorder and build in `e2e/demo/`, the finished files in `docs/video/`, the `make demo*` targets and the `demo-video` skill for rebuilding it.
- **Epic 94, fix batch.** Chat shell output shows colours and file names in Claude's replies open the file, code help clears missing-module errors after a dependency install, a student's own Node servers are labelled `node` in the Running pane, admin-only, workspace-not-found and last-project pages go to the right place, three API hardening fixes (a size check that stops with the browser, a masked audit user agent, a read budget on agent status frames), flaky tests are fixed, and every preview stream goes through the API relay, with per-workspace and gateway connection limits (SPEC.md sections 5.2, 7.2, 10.8, 13.6, 18.2, 24.2, 24.7 and 24.10, ADR 0088).
- **Epic 95, fix batch.** Student dev servers preview with no change for the common frameworks: every workspace sets the allowed-host variables for Vite and the frameworks built on it, Angular, Rails, Create React App and uvicorn in its login profile and in a platform-owned `/etc/portikus/workspace.env` the coding agents also read, Jupyter allows the preview host, and the preview hint, student guide, Help and agent instructions give the one line Django, Next.js 16, webpack, Vue CLI and Laravel need; the Health heat map's owner links meet the 24 px target size, and two Health test flakes are fixed (SPEC.md sections 14.5 and 25.8, docs/BROWSER-HANDLING.md sections 12 to 14).
- **Epic 96, fix batch.** The defects the 2026-12-11 code audit found are fixed: a file keeps its unsaved mark after a failed or conflicted save and closing a file pane asks first, a short write on a full disk keeps the original file, a pipe at `~/.codex/AGENTS.md` no longer hangs the agent, a Claude chat cleared under Codex no longer comes back after a swap, every root job (site, certificate, alerts, image and Docker) goes through one submit order that writes its audit row before the request file, Codex chats keep handoff notices across a reload and wait for the start-up handshake, diffs with two near-limit sides or a file in a deleted folder work, a failed project copy says so without paths (`COPY_FAILED`), a terminal resize sent during the history capture is applied, a socket dropped during setup leaks nothing and only a true retry joins a running project operation, worker limits converge on a revert made mid-change, a raised idle time withdraws an armed idle warning and a streaming project download counts as activity, the API waits 3.5 seconds for a port probe, network dialogs save against the version they opened with so another administrator's change is refused, and the deploy and packaging fixes (`make deploy-app` fails when the install fails, no test helpers in the package); four flaky tests are fixed, one of them a real bug where a submenu closed with Escape reopened; and SPEC.md, the ADRs, the operator docs, the guides and Help now match the code (SPEC.md sections 5.1, 5.2, 6.4, 7.3, 7.6, 8.3, 8.5, 9.7, 10.2, 10.8, 11.6, 12.6, 13.5, 14, 15.10, 16.6, 19.4, 20.1, 20.4, 21.12, 24.2, 24.3, 24.6, 24.9, 24.11, 25.3, 25.8, 25.10 and 27).
- **Epic 97, fix batch: code audit refactors.** The 2026-12-11 code audit's refactors land with no change in behaviour: one socket relay core for the terminal and message pipes, one live-help access and presence rule, one account lock order and last-administrator refusal, the controller's start options taken from the contract, assistant frames parsed once, one egress policy reader, Claude settings changes worked out by a pure function, one background ticker for the API's jobs and one reader for agent replies, `packages/events` merged into `packages/contracts`, one naming rule for test-only files, and a CI check of the package against Ubuntu 24.04's glibc, while three visual unifications change how the interface looks, with every status chip on `Badge`, off-scale type sizes snapped to the type scale, and one `Switch` for the seven on and off settings (SPEC.md sections 5.2, 6.4, 9.7, 10.8, 20.4, 20.5, 24.1, 24.7, 25.8, 26 and 27, STACK.md sections 2 and 13, and DESIGN.md section 11).
- **Epic 98, fix batch: the remaining audit defects.** The defects the 2026-12-11 code audit left open are fixed, each with a test: a file renamed over an open file carries its unsaved text into that tab without a false conflict, the API stops a preview with the right message, writes an audit row for every settings change, refuses the 501st project and Docker rollbacks cleanly, the workspace agent keeps its Codex limits, treats a failed Git probe as an error, lets Stop work before Codex sends a turn id and refuses simultaneous `!` commands, the controller, worker and shared packages get a retry clock (`workspaces.errored_at`, migration 0093), caller timeouts, a presence TTL and pruning fixes, the web fixes composer heading size, drag order, closing a tab after a reload, Enter on a disabled Create and saving a profile link, the infrastructure fixes cover backups, install answers, rehearsal, image aliases and disk growth, and five test and tooling defects are gone. A review round fixed more, including the language server and early-Stop handling, the create-project dialog saying why Create did nothing, and a focus guard for Rename from the right-click menu with tighter checks in four browser specs. `pnpm lint` now also fails on a returned `pk-tag` class, a hand-made switch or an off-scale font size, and the last off-scale sizes moved onto the type scale. The API, worker and web tests share their test worlds, the browser tests wait on real conditions instead of fixed sleeps, and the relay test runs in 14 s instead of 40 s (SPEC.md sections 13.3 and 29, STACK.md sections 13 and 14, DESIGN.md "Type").
- **Epic 99, fix batch: the audit refactors and three new defects.** The audit's remaining refactors land with no change in behaviour, the workspace agent has one `/proc` parser and process-gone check, one project opener and one set of shared patterns with the controller, API, web and infrastructure refactors alongside, and a port stop counts a zombie as exited, a plain file under `~/projects` is refused as not found and the controller's egress policy read is strict, while three defects are fixed (the "Old image" tag follows a finished rebuild at once, the registry cache smoke check waits for a fresh write, and keys typed while a terminal's socket connects are queued and sent on open), along with five flaky tests (SPEC.md sections 7.6, 9.6, 18.3, 20.1, 24.12 and 25.8, STACK.md section 13).
- **Epic 100, fix batch.** The workspace agent reads a process's start time again just before every kill, a Claude settings change that fails partway still reaches every browser and changes are queued so two browsers never undo each other, a failed test sign-in is logged without secrets, the upload Replace toast returns focus, the Workspaces and Audit tabs announce new rows, a disabled Switch reads as unavailable in High Contrast, a test catches infra files the CI classifier misses, and the Codex host, presence cutoff and retry values are refactored with no change in behaviour (SPEC.md sections 6.4, 10.8, 24 and 25.8, STACK.md sections 13 and 15).
- **Epic 101, network usage and limits.** The Users tab shows each account's and each workspace's CPU, network and storage use over 1, 5 or 15 minutes; a network guard slows a workspace over its average upload or download budget, summed across reboots, judged per direction and lifted when the guard is turned off; workspace network caps are split into upload and download; host traffic shaping (HTB with cake and fq_codel) keeps workspace uploads from starving the tunnel and reports through a self-healing status timer; every workspace limit (CPU, memory, processes, upload, download, home and Docker sizes) is a Settings value, and each workspace now gets 4 GiB of memory by default; backup retention is size-aware and set in Settings, and a restore checks each size (SPEC.md sections 18.3, 19.4, 20.1, 23.6, 24.9 and 26, ADR 0089).
- **Epic 102, test cleanups and unreliable tests.** The API, worker and web suites use the shared test setup (`useApiWorld` gains `reset: false` for suites that seed once), `e2e/helpers.ts` is split by topic with shared helpers for repeated steps, every e2e lock wait goes through `holdSharedState` so another spec holding a lock no longer eats a test's budget, every test builds `ws-` names with `workspaceInstanceName`, the workspace-agent unit suite passes in any order, and the unreliable tests seen since Epic 90 are fixed at their cause: a terminal socket that marked a replaced pane disconnected, races in preview pick, tree drag, chat, terminal wheel and Settings accessibility scans, and a host-hardening port check that collided with the ephemeral port range (SPEC.md sections 9.1, 9.7 and 24.1, STACK.md section 13).
- **Epic 103, fix batch.** The Users tab remembers its usage window per browser; Caddy answers a fixed `ok` on `/__portikus/ping` on every preview name except `clear.<suffix>`, so an uptime check adds no API errors; and `portikus-hosts-pin.service` restores the site's loopback line in `/etc/hosts` at every boot, instead of an edit to cloud-init's template (SPEC.md sections 20.1, 23 and 24.7).
- **Epic 104, security batch 10.** The 32 findings of the 14 December 2026 security review are fixed: an administrator's reset link, a Dex "not found" reply, the link role check and the enrolment session recheck close their identity races, and the second-factor reset takes its locks in the enrolment order; helper terminals close when the access check stalls and agent-key uploads are serialized; the worker's retention lock has a time budget, every worker audit row is written in its state change's transaction, and kept alerts reach the install-time channels when the page's alert file is broken; the controller's readiness check refuses redirects and caps the reply; restore and recovery points use the held project directory; handoff notes go through the file helpers and Codex images get Claude's checks; the API key command no longer holds the key and secrets leave the browser's request cache; sign-out no longer leaves layouts behind (layouts are saved only for the signed-in owner), a helper's preview switch clears cookies, and dictation stops when voice input is turned off; restore re-applies the egress policy, the off-site marker is tied to its target, the smoke DNS check follows the egress mode, the worker reads only the `api_keys` columns it needs, and image keyrings are pinned by fingerprint; a package upgrade stops the worker when its grants fail, root jobs drop requests they cannot remove and write files in full, and the release checks signatures against the committed key; and the docs match the code (the single sign-on root-shell exemption, removals, student scope and the ADR index) (SPEC.md sections 5.3, 7.6, 9.7, 10.6, 15.8, 20.1, 20.3, 21.13, 23.5, 23.6, 24, 24.1 to 24.3, 24.6, 24.8, 24.9, 24.11, 24.13 and 25.10).
- **Epic 105, fix batch.** A tab opened before the saved layout arrives is kept, and no layout save goes out before the saved one is read; splitting a chat pane keeps the unsent message and its files, without letting a message on its way be sent twice; a file dropped while the editor loads is no longer lost, because every drop target accepts a drag entering it as it accepts one moving over it; a chat swapping its agent reconnects as soon as the new one listens and survives a slow start; a Logs read stops when the browser leaves, freeing its place; the browser tests run against a build of the web app instead of the development server (a full run took 1214 s instead of 1890 s), the tests that failed under heavy load are fixed at their causes, and CI downloads from a third Ubuntu mirror (SPEC.md sections 9, 9.3, 10.8 and 24.11; STACK.md section 13).

## Open items

### Security

- Accepted: a root shell's tmux sessions outlive a database loss, so a restore survives; what is done in them meanwhile is not audited (SPEC.md section 24).
- The Docker Hub token check cannot see collaborator access to another account's private repository, relies on Docker Hub's undocumented `/v2/user/orgs/`, and runs only when a token is set (SPEC.md section 16.6).
- A default install serves previews under the site's own registrable domain, so staff who sign in through Google or LTI should teach from a separate account; with a separate preview domain, a cookie one student's page sets for the whole preview suffix can reach the next student a helper views.
- Real Safari refuses the partitioned embedded-preview cookie, so it shows "Preview blocked by your browser" with an Open in new tab link. Safari is not tested against the content security policy.
- A cross-site preview reset clears only partitioned storage, so a service worker survives it, and a student app's cookies in a cross-site frame work only if it sets `SameSite=None; Partitioned`.
- Accepted (Epic 84): preview tabs bootstrap by navigation, so a service worker can see that ticket; a preview page can clear a helper's preview cookies; and a relay port reused within milliseconds could carry one helper request to another app (ADR 0086).
- API-to-agent traffic is plain HTTP on the workspace bridge, protected by a per-workspace token and the network ACL; the student can read that token, and the control plane trusts none of the agent's claims (BROWSER-HANDLING.md section 11.2).
- Accepted: an owner's reads of ordinary files follow a hard link out of the project; shared reads and secret-looking paths refuse multi-link files (SPEC.md section 24.6).
- Accepted: a student with sudo can shield a program from the administrator's Stop by running it as root, or slow the process list with empty control groups (ADR 0037).
- Blocking sites in open egress mode is best effort, domain fronting stays open in allow-list mode (ADRs 0038 and 0043), and while `nftables.service` is stopped only the Incus ACL protects the gateway.
- Ending a root shell by audit session is best effort against root, and a service started with `systemd-run` from it is listed but not stopped.
- New breached passwords are caught only when the pinned SecLists snapshot is bumped.
- Some counters live in one API process and reset on restart: the log alerts' hourly counts, the certificate ask count, the per-workspace administrator-socket count, and the open language-server sockets.
- Agent usage counts come from the workspace and can be forged, so they are for reporting only; the secret filter on shared projects is a deny list.
- Accepted: Codex downloads rely on GitHub's digest and checksum file, with no signature check (ADR 0056).
- During a database stall, ending a session reaches an owner's open preview streams up to about 35 seconds late, because owners fail open (ADR 0088).
- The app cannot close a live-help helper's previous-student preview tab, because the window's opener is cut; the clearing page would have to cut it itself, so helpers are told to close it (#2819).
- Accepted: while the database is stalled, a helper's terminal can stay open up to about 4 seconds after its access ends, not 2, because the deadline counts from the last good check's finish (#3146).
- Accepted: a helper's preview switch is marked as cleared after a repeated clearing stop; there is no signal that the helper's tab reached the clearing host (#3161).

### Sign-in and courses

- Stale LTI roster rows (`lti_roster_members`) for closed courses are kept after a student's retention deletion: they mirror the LMS, are replaced on the next sync and are not linked to users.
- An account whose Portikus email differs from its Dex address cannot request a password reset.
- Invitations have no course field, so bulk invitations add students without course membership.
- Google and Entra group sign-in are untested against real tenants, Entra group overage would need a Microsoft Graph lookup, and Active Directory was stood in for by OpenLDAP. Real mail delivery was checked only through a stand-in relay.
- Accepted: if the audit write fails after Remove deleted the Dex password, the `dex_user.removed` row is never written; `user.disabled` remains.
- Changing `PORTIKUS_ADMIN_EMAIL` after the local administrator exists does nothing; run `portikus reset-admin --email`.
- A site has one Dex connector (SPEC.md section 5.1).
- A roster host outside the registration's own addresses must be added to `serviceOrigins` and to the egress list by the operator (SPEC.md section 24.1).
- Accepted: a course user who can edit their LMS email can choose their workspace label.
- Three role checks that grant no data are written as "not a student": `apps/api/src/courses/profile.ts`, `packages/auth/src/dex-import.ts` and `packages/auth/src/sessions.ts`.

### Workspaces and resources

- In development mode the agent starts the tmux server itself, so terminals there still get the agent's environment, `NODE_ENV` included; production does not.
- With 25 students starting within 48 seconds, start p95 was about 12.6 seconds against a 10-second target; the VM resize to 8 vCPUs and 16 GiB is not rehearsed or load tested, and 16 GiB misses the 2 GiB free-memory target at 25 Agentic students (`docs/CAPACITY.md`).
- A script holding a session cookie can fake activity and avoid idle stop; the CPU throttle still applies.
- The Docker slice's process cap is an accident guard a student can leave and ignores a per-workspace override; the Checks process cap counts all the student's processes, so a fork bomb in a check can starve terminals.
- The exit record can wrongly say `oom-kill` after an earlier kill in another pane (ADR 0035), and a closed terminal cannot catch a process that clears its own environment.
- Kept restore folders are listed only while the workspace runs, one no recovery point names is shown nowhere, and a workspace with more than 20,000 archives never has its orphans swept.
- The storage quota warning reads only user quotas, a priority lowered from Monitor cannot be raised again from Portikus, and a student's edits to `/etc/docker/daemon.json` are reset at every start.
- An abort during the Docker seed copy or instance create does not cancel the Incus operation, though a retry adopts it (ADR 0034); an in-container edit that times out runs until it exits.
- Files in the workspace's tmpfs `/tmp` count as memory and can raise the memory flag, and the language servers' output buffers in the agent are unbounded; the harm stays in the student's container.
- The grace and idle stops leave a workspace with no instance name in stopping until the stop timeout.
- The worker holds a database connection for each in-flight administrator stop (up to about 13.5 s); a `claimed_at` column would let it call the controller outside the transaction.
- On tmux 3.4 hosts, a chat agent switch in a directory containing `$` starts in the home directory (the image's tmux 3.5a is not affected).
- Recovery storage is measured two ways: the API sums raw bytes, the worker's retention counts block-rounded sizes.
- The preview hint cannot recognise a refusal from Jupyter or Next.js 16, because both refuse only paths other than `/`; the Jupyter config file and the guide cover them. SvelteKit's `vite preview` refuses form posts through the https preview.
- Accepted (Epic 100): the workspace agent reads a process's start time again just before each kill, so a reused PID is skipped; only the microseconds between that read and the kill remain open.
- The usage samples query scans the table sequentially; that is acceptable at the current size, and an index is the fix if the Health page slows.
- Turning the network guard off lifts a stopped workspace's throttle only after its next start, about a minute later.
- A missing byte counter reads as zero, so the guard sees no traffic in that direction and cannot trip it (ADR 0089).
- The worker's background recovery points send no directory identity, so a folder swapped in at the project's name by the same student could be archived (`apps/worker/src/recovery.ts`).

### Files, editor and terminals

- A terminal OSC 8 link to a non-web address is not a link to xterm, so a click shows no refusal message.
- Live file updates in hidden and generated folders reach one level deep, at the project root only.
- The destination of a create-folder or move can race, because Node has no `RENAME_NOREPLACE`.
- Git, search, watch, checks and language servers still reopen a project folder by path after the agent's check, so a folder swapped in that moment is missed; file, archive and extract operations use held handles.
- The recovery diff reads the resolved path by name after its check, so a link the student swaps in at that moment can change what is read (within the student's own home).
- Without a recorded creation time, a project folder's identity is its inode alone, so a folder deleted and remade can inherit the old share; the event, language server and check sockets do not send that identity.
- A clone or template refused at the project limit in a race leaves its folder on disk without a row.
- Clone URLs of the form `https://user@host` are refused, because any user name may be a token (SPEC.md section 7.6).
- A diff reply is capped at two side limits plus 64 KiB counted after JSON escaping, so two near-limit sides full of quotes or newlines can still be refused.
- The terminals exit record's time is read by path after its bounded read, so a swap in between gives another file's time.
- Undo history is lost when an editor remounts, and a layout change saved as the page closes can come back after a reload if the browser drops the reply (not seen in Chrome).
- A PDF, audio or video file over 50 MB is offered as a download, because file reads have no Range support and a player cannot seek past what it has loaded; CSV view is read-only up to 1,000 rows and 200 columns.
- Screen-reader mode is off by default, because xterm.js then drops text that arrives without a key press, such as dictation.
- HTML, CSS and JSON code help ignores the site's code-help switch, and HTML has no diagnostics in Monaco.
- Only `e2e/terminal-webgl.spec.ts` covers the WebGL terminal renderer; the other Playwright projects run Chromium with 3D off.

### Chat and coding agents

- A file named in a chat reply opens only when the file tree has loaded its folder or Git shows it changed; otherwise the name stays plain text (SPEC.md section 10.8).
- Accepted: a subagent that leaves a long background job running shows as working until the job ends (Epic 80).
- Subagent rows rely on Claude Code's `background_tasks` fields; a `background_started` post a whole turn late can still drop a row early, and a stopped job whose subagent never resumes shows running until the main turn ends.
- Permission decisions shown in the chat live in the host's memory and are lost on a host restart; answering a card splits an open tool group, and a long decision target is cut to a tooltip.
- A Codex subagent opened from the left pane, older than the reloaded turns, is titled by its type; a question in a Codex terminal tab has no browser card.
- The smoke check's self-test (`chat-probe-test.sh`) has no Codex scenarios, and the fake chat agent sends no `rules` after `/clear` or a fresh start.
- After an agent switch, a `!` command run before the first message is hidden after a reload, and Claude's automatic title may read the handoff block.
- Accepted: after Esc stops Claude Code, its tab shows working until the next prompt.
- A GUI and a terminal session of Claude Code can run one session at once; Help says not to.
- The `@` menu lists files only, with no recency boost, and not in shell mode; a `!` command cannot be sent while Claude works and has no standard input; `/resume` is terminal-only.
- Files changed misses deleted files and shell commands' changes, and a typed `<bash-input>` replays as a shell item on reload.
- Subagent frames re-render the whole chat while the subagent panel is open, and more than 256 running subagents drop from the list.
- A side conversation's memory is uncapped until the pane closes; before the first session `/btw` goes to the main conversation; a side pane can keep stale content after a disconnect; and a busy refusal from a second tab lands mid-answer.
- Accepted: Escape closes the subagent panel only when focus is inside it. A Claude Code model row ending in `[1m]` would list as its own family.
- Unread marks do not survive a reload, usage warnings are remembered per browser, and Codex caps a tool's output in the chat while Claude does not.
- After a failed effort step the chat keeps its old effort, even when the new model does not offer it, because the SDK refused the change.

### Built-in AI

- A model on the institution's own network cannot be reached, because the proxy refuses private ranges and plain HTTP (#2097, not planned).
- The MCP server accepts only API keys; Dex sign-in for OAuth clients is #2070.
- The price check sends fetched pricing text to the model unmasked; it is public, and the administrator accepts each proposal.

### Interface and accessibility

- After a workspace socket closes with 4404, the web reconnects every few seconds instead of leaving the view.
- A toast can cover a focused row near a drawer's bottom (WCAG 2.4.11), and the plan meter popover can cover a toast.
- The Logs and Backups admin tabs do not announce new rows; Workspaces and Audit do, on their first page.
- With several upload clash toasts open, Escape on one returns focus to the opener, so the next toast needs F8 again.
- The shared Checkbox's unavailable look is faint in both themes, and a course profile change picked up on window focus can remove the focused control.
- Audit has no date-range or result filter (both need an API change), and each course card asks for its own member and live help counts.
- `useFocusFirstError` does not blur before focusing, unlike `focusField`.
- On narrow panes the usage tables are restyled as blocks, which some screen readers may not read as tables.
- The Switch's thumb is positioned for left-to-right layouts only.

### Infrastructure, packaging and backups

- The off-site backup target needs rrsync, and its prune bounds only steady use, so a broken-into server can fill the target's disk; a slow VM can hold the host-wide backup lock for up to 12 hours.
- A backup set's MAC (message authentication code) covers neither its `FAILED`, `SKIPPED` and `REQUESTED` markers nor its `vm` line, and a whole-server restore is a shell command.
- Purge keeps setup's `squid.conf`, so Squid stays disabled until restored, and keeps `distrobuilder`; a connection to a newly blocked site already through Squid keeps working until it closes.
- Accepted: setup fetches a provider's discovery document directly as root, not through Squid (ADR 0059).
- The shared coding-agent tools arrive only when setup runs, about two minutes after an upgrade restart.
- The setup lock's file descriptor is inherited by children of the play; harmless today, but a long-lived child would block later setups.
- A vCPU or memory change to a libvirt VM that has a snapshot fails and leaves the VM shut off; delete the snapshot first (provider 0.9).
- pve1-dev's `make infra-check` fails debconf scenario `ui-cache-existing-file` on its ZFS-backed Docker storage (host only; CI passes).
- Certificates: only Cloudflare DNS-01 is tested end to end, re-applying the same settings keeps the old certificate until renewal, split-horizon DNS can make a public name read as private, and the internal authority's 12-hour certificates show the red expiry notice.
- The alerts job and `postinst` still read an old `alerts.env` on upgrade, though no install has one.
- The full-class load test on the empty production VM has not run, and no nightly rehearsal has yet run the noisy-neighbour phase.
- The local backup units, the image job and the lvm role's units keep weaker sandboxes until a rehearsal tests the shared baseline (SPEC.md section 24.1).
- The rehearsal VM cannot test a real ACME certificate or an offsite backup.
- Dex v2.46.1 and Caddy v2.11.9 still carry high advisories in their own Go module pins (#2837).
- Backup storage sizing (#2541) waits on the VM 140 load test.
- Stopping the API does not wait for a running background job (price check, roster sync), though the job's stop can now wait.
- The package build does not prune `test-*` files (none ship today).

### Tests and docs

- Clearing a helper's preview cookies between students is proved by Playwright only, because the rehearsal VM's previews share the app's domain.
- `e2e/chat-context-meter.spec.ts` "the readouts fit the row and pass axe at 420 px" fails about half the time.
- No browser test covers a side conversation ending on `/clear` or an agent swap, or Codex's read-only rows in the side pane.
- Creating or removing a Docker network makes Chromium fail page loads, even to 127.0.0.1 (`net::ERR_NETWORK_CHANGED`), and Chromium has no switch to stop it, so make no Docker network changes on a machine during browser test runs; CI makes none.
- `e2e/admin-backup-key.spec.ts` holds the backup channel lock, since a host report from another spec mid-test closed its upload dialog.
- Only the per-key rate limiter's 429 writes no audit row (accepted).
- The rehearsal smoke skips one check, because a packaged host has no `workspace.sh`.
- `infra/tests/first-signin-remote.sh` has not run against a VM; the nightly run cannot sign in to a release older than the first that ships it, and its GitHub report needs the desktop keyring unlocked.
- Nothing checks that the guides and the in-app Help agree, and the documentation images show scripted data.
- The build script for `design/mockups/portikus-console.css` is not committed, and `design/system/components/index.d.ts` still declares the deleted `DialogTrigger`.
- `projects.state` and `projects.source` are typed as strings in the database schema, and the Vite dev proxy in `apps/web/vite.config.ts` lacks `/mcp`, `/openapi.json` and `/.well-known/portikus-preflight/*`.
- CI's change classifier test (`scripts/ci-classifier.test.ts`) catches single infra files that app code reads, not whole-directory reads such as `infra/ansible`.
- `apps/workspace-agent/src/chat/host.ts` is over 800 lines.
- The `a11y-api-keys` light-mode contrast scan fails about one run in fifteen, on the epic base too.
