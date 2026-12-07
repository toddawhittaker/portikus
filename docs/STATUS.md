# Status

This file says, in a sentence or two per epic, what each epic delivered,
and then lists the open items: gaps that are still true today. Epic order
and acceptance criteria are in `docs/SPEC.md` section 29, and the reasons
for decisions are in `docs/adr/`. The detailed per-epic history up to
Epic 60, with every task, test run and rehearsal, is in
`docs/archive/STATUS-HISTORY.md` and in git history.

An epic's fold task adds one entry of one or two sentences below, adds any
new open items, and removes the open items the epic fixed. Wanted work
that is not a gap in something built goes in a GitHub issue instead.

## Epics

- **Epics 0 to 3.5, foundations.** The pnpm monorepo and its tooling, the reproducible platform VM (OpenTofu, cloud-init, Ansible, Incus, LVM thin storage), the Debian 13 workspace image with nested Docker, the workspace controller, API and worker, and the control plane packaged as one Debian package.
- **Epic 4, authentication.** OpenID Connect (OIDC) sign-in with sessions in PostgreSQL, student and administrator roles denied by default, owner-only workspace routes, and Caddy in front of the VM.
- **Epic 5, terminals.** The workspace agent inside each container, with one tmux session per terminal and a byte-pipe WebSocket from the browser through the API.
- **Epic 6 and the pilot feedback after it, the three-pane shell.** The design system in `packages/ui`, projects as folders under `~/projects` with create, clone, template, rename, duplicate, zip download, archive and delete, terminal splits and saved layouts, the live disconnect grace period, and structured logging.
- **Epic 7, files and Git.** The file tree, the Monaco editor, search, Git status and change review.
- **Epic 7.1, pilot fixes.** A batch of fixes and small features from the first hands-on use of the pilot after Epic 7.
- **Epic 8, preview.** The Running pane, project checks, and authenticated preview of a running web application on a host only its owner can reach (ADR 0018, `docs/BROWSER-HANDLING.md` phases A and B).
- **Epic 8 pilot fixes and Epic 8.1.** Two batches of small fixes from driving the pilot after Epics 7.1 and 8.
- **Epic 9, coding agents.** Launchers for Claude Code and Codex, the URL broker that lets a student confirm a link a workspace program asks to open, and review of a session's changes against its starting snapshot.
- **Epics 9.1 and 9.2, pilot fixes and accessibility.** Settings with a profile and per-user appearance, image paste into the terminal, and the fixes from an 18-issue WCAG 2.2 AA review, including a per-user screen-reader mode.
- **Epic 10, recovery and quotas.** Recovery points per project with restore, restore to before an agent session, three storage classes with warnings, and reset workflows.
- **Epic 11, administration.** The admin page with Workspaces, Audit, Health and Settings tabs, disable and enable, archive and unarchive, and grow-only storage.
- **Workspace egress to private ranges.** The VM firewall and the workspace network access control list (ACL) drop workspace traffic to private and special address ranges.
- **Epic 12a, security tests.** The route authorization matrix, filesystem-escape cases, hostile-agent and limit tests, and browser isolation checks (SPEC.md section 30, Gate C).
- **Epic 12b, pilot readiness.** Dex as the sign-in server, load and capacity runs, backup and restore, the destructive rebuild exercise, and the operator's runbook in `docs/OPERATIONS.md`.
- **Epic 13, LTI.** LTI 1.3 launch from a learning management system (LMS) and an instructor role (ADR 0025).
- **Epic 13.1, account linking.** Linking a course account to a single sign-on (SSO) account, and promoting administrators (ADR 0026).
- **Epic 14, sign-in providers.** Provider sign-in through Dex connectors, a first-administrator setup code, Dex users and the instructor grant in the Users view, the egress proxy, and Dex storage in PostgreSQL.
- **Epic 14.1, fixes after Epic 14.** LTI workspace names, Dex pages in the Portikus look, administrators landing on the admin page, and asking for a person's name in Add user.
- **Epic 14.2, one front door.** Dex is the only sign-in front door and every install has a local administrator (ADR 0031).
- **Epic 14.3, resource guard.** A terminal limit of 20, toasts that time out with a notification history, and the resource guard with CPU throttling, idle stop and an acceptable-use notice.
- **Epic 18, admin interface polish.** A compact admin frame with consistent headings and table styles.
- **Epic 20, student interface polish.** Clearer status bar items and a way forward from every stuck screen.
- **Epic 16, workspace resilience.** Size-capped `/tmp`, tmux in its own unit, and recorded exits after out-of-memory kills (ADR 0035).
- **Epic 17, platform resilience.** Caddy and PostgreSQL restart on failure, and the platform's own services are protected from workspace load (ADR 0034).
- **Epic 19, admin observability.** A Health tab with a Trends card, failure lists and workspaces by state (ADR 0036).
- **Epic 21, resource tools.** Monitor with Stop for a student's own processes, and the administrator's process list (ADR 0037).
- **Epic 23, student interface leftovers.** Storage meters on the error screen, clear disabled confirmations, and a confirmation for resetting preview data.
- **Epic 22, pilot fixes after Epics 16 to 21.** Reliable workspace stop and a batch of small fixes.
- **Epic 24, admin operations.** Workspace egress in open or allow-list mode, per-workspace limits, re-provisioning after a failed create, and backup operations (ADRs 0038 to 0043).
- **Epic 25, UI polish and help.** Toggletips, page introductions, the in-app `/help` page by role, and a design pass over every screen.
- **Epic 15, `apt install portikus`.** An operator installs Portikus on a rented Debian 13 server with `apt install portikus` and a few questions, and the server backs itself up (ADRs 0029, 0030 and 0044).
- **Epic 15.1, install docs and release polish.** The install guide, GitHub community files, and release fixes.
- **Epics 15.2 and 15.3, pilot fixes.** Claude Code login in a workspace, archive extraction, PDF viewing, and other fixes from the pilot.
- **Epic 26, shared Docker pull storage.** A Docker Hub pull-through cache on the workspace gateway and a seeded image store (ADR 0045).
- **Epic 27, certificates.** A Certificate admin tab for Caddy's internal authority, ACME issuers and uploaded certificates (ADR 0046).
- **Epic 28, fix batch.** "Keep running until" for workspaces and a batch of fixes and backlog items.
- **Epic 29, code quality.** Shared helpers across the apps, complexity and copied-code limits in lint.
- **Epic 30, architecture review fixes.** One background runner per workspace for controller calls in the worker, and the other fixes from the architecture review.
- **Epic 31, reliability and polish.** Start retries, a verified-state signal for the workspace, admin polish, and CI and lint work.
- **Epic 32, hotspots.** The busiest files split, and one deadline for every worker-to-controller call.
- **Epic 33, UI polish.** Admin layouts, Settings and accessibility fixes (ADR 0047).
- **Epic 34, internet launch.** A site on a rented host with a public address on one domain, with sign-in limits, second factors and passkeys, invitations instead of self sign-up, and off-site backups (ADRs 0048 to 0050).
- **Epic 35, notifications and root shell.** Admin notification settings with alert channels, and a root shell for administrators (ADRs 0051 and 0052).
- **Epic 36, internet hardening.** Sign-in counters in PostgreSQL, an offline breached-password list, and other hardening before a site faces the internet (ADRs 0053 and 0054).
- **Epics 37 and 38, bug fixes.** Two fix batches of 25 and 17 issues from the old backlog.
- **Epic 39, workspace polish.** Fifteen bug fixes and small features for the work area, including voice input (ADR 0055).
- **Epic 40, coding agent updates.** Claude Code and Codex live in a shared folder on the server, so they update without rebuilding images (ADR 0056).
- **Epic 41, fix batch.** Certificate job and tool fixes after Epic 40.
- **Epic 42, instructor features.** Read-only project sharing with instructors, roster sync, Deep Linking to a starter project, and agent usage reporting (ADRs 0057 and 0058).
- **Epic 43, admin self-service.** A root site job that applies the site address, proxy hosts and LMS platforms from the admin pages, with a trial and revert (ADRs 0059 and 0060).
- **Epic 44, site address and package removal fixes.** DNS checks before an address change, and clean package removal (ADR 0061).
- **Epic 45, image and Docker cache.** Playwright's headless Chromium in the workspace image and a default Docker seed list (ADR 0062).
- **Epic 46, operator tests and package leftovers.** Clean purge and reinstall, and install-test and rehearsal coverage for the operator's paths.
- **Epic 47, workspace polish.** Multi-item tree drag, deleting kept restore folders, stopping a process tree, and other polish.
- **Epic 48, live help.** Instructor live help in a student's workspace, and live layout sync between browsers (ADR 0063).
- **Epic 49, fix and polish batch.** Closing a terminal ends its processes, narrow-width layouts, and other fixes.
- **Epic 50, sign-in and identity.** Account email for set-password and reset links, invitations by email, passkey linking, and Google and Entra group sign-in (ADR 0064).
- **Epic 51, fix batch.** Fixes after Epics 48 to 50.
- **Epic 52, code help and course profiles.** Language servers in the workspace for code help, and an Agentic or Traditional profile per LTI course (ADRs 0065 and 0066).
- **Epic 53, Settings redesign.** A redesigned Settings page and code help turned on per language (ADR 0067).
- **Epic 54, fix batch.** Load-proof unit tests, backup and audit fixes, and other fixes after Epic 53.
- **Epic 55, quick fixes.** Faster multi-delete of backups and a flaky test fixed.
- **Epic 56, agent status.** Working, needs-input and finished marks on agent tabs, plan usage meters, and file drop into the terminal (ADR 0068).
- **Epic 57, pilot fixes.** Layout saves behind compression, LTI setup and other pilot fixes.
- **Epic 58, chat tab.** A graphical chat tab for Claude Code (ADR 0069).
- **Epics 58.1 and 58.2, chat and phone fixes.** Two fix batches for the chat tab and the phone layout.
- **Epic 59, agent rows and chat.** Agent and subagent rows in the left pane, and a chat batch with `!` shell commands, `@` file mentions and changed-file lists (ADRs 0070 to 0073).
- **Epic 60, documentation refresh.** The guides, the in-app Help and the documentation images brought up to date, and this file cut down to this form.
- **Epic 61, UI refresh.** A new look for the student and administrator screens in both themes: a warm palette with teal actions and a violet agent hue, a type scale, a context meter in the chat composer and clearer admin pages (DESIGN.md section 11).
- **Epic 62, fix batch after the UI refresh.** Claude Code's own model list with a Version picker, chat titles with a pencil rename, per-pane zoom, an always-shown context meter, coloured Git letters and file-type icons, a tinted Monitor, a read-only panel for watching a subagent, and fixes for the phone drawer names, the ended chat tab and the Dex logo cache; pilot testing then reshaped the Chat options panel into labelled fields, gave split panes an even focus ring, made the subagent panel a floating card, dropped the Agent card's raw text and lined up the Running pane's ports (ADR 0074).
- **Epic 63, fix batch.** A quiet line in the chat for each permission decision, a browser question card for Claude Code's questions in a terminal tab (ADR 0075), every terminal drawn with WebGL so box lines have no gaps, a language tag and colour on every file-type icon in the Files pane, and two flaky tests made certain.
- **Epic 64, admin and instructor redesign.** The winner of a graded design hill climb for the administrator and instructor pages: one page frame with a left rail, an attention summary, a side inspector with Overview, Activity and Account tabs, quiet dot-and-word states, Logs and Audit as workbenches, a Class now summary and dot per student on the course page, and live help in a workspace-style terminal frame; plus the graders' remaining notes, the code and accessibility review fixes, and the design system and mockups brought up to date (DESIGN.md sections 9 and 11, SPEC.md 20.1).
- **Epic 65, fix batch with editor colour schemes.** Students pick an editor colour scheme in Settings: Portikus (the default), VS Code, IntelliJ, GitHub, Solarized, Catppuccin or High contrast, each in light and dark; the Health page says "Worker not reporting" when the worker has never reported; a terminal question is announced to screen readers when focus is in another pane; the Files pane gains database, binary, slides and log icons; the design README says what the console stylesheet is built from; and three flaky tests are fixed.
- **Epic 66, Codex in the chat.** A Codex (GUI) chat tab at parity with Claude Code, through one shared chat core with a driver for each agent (ADR 0076); skills and MCP servers for both agents, Codex subagent rows in the left pane and the chat, switching a chat between Claude Code and Codex mid-conversation, Up and Down through the chat's sent messages, and a warning when the student is not signed in to either agent.
- **Epic 67, fix batch for usage savings.** Claude Code in a terminal starts at Opus with medium effort and its Explore subagent runs on Haiku; Codex waits on subagents for at least 20 minutes; the chat shows Claude at most 30,000 characters of a `!` command's output and asks before a model change in a chat with history, offering a fresh chat with a handoff; pane zoom is kept in the student's settings on the server; the shared coding agents can update themselves each night behind an admin switch; finished check runs are kept and listed as check history; HTML, CSS and JSON get code help in the browser; and the Claude Agent SDK is upgraded.
- **Epic 68, operation catalog, API keys and the MCP server.** A catalog of every API operation with a risk level, an OpenAPI document at `/openapi.json` built from it, API keys for administrators and instructors with read, write and destructive scopes and a renewable expiry, and an MCP server at `/mcp` so tools such as Claude Code can run the operations a key allows (ADRs 0077 to 0079, SPEC.md section 20.4).
- **Epic 69, built-in AI.** An AI tab for an administrator's own provider key (sealed and write-only, with a privacy notice to accept and token limits), a table of model prices that a weekly check proposes changes to, and an assistant panel for administrators, and for instructors on the course page, that acts as the signed-in person with approval cards, one preview for bulk work, Diagnose buttons that read and explain, answers from the guides, and "Who is stuck?" for a course (ADRs 0080 and 0081, SPEC.md section 20.5).
- **Epic 70, built-in AI extras.** Alert explanations (one tool-less model call per new administrator alert, behind its own switch, a daily limit and privacy notice version 2, optionally added to email and Pushover), a weekly summary notification for administrators, "Help me set this up" on the LMS and sign-in pages, MCP resources and prompts, an output price with a dollar estimate on the Agents tab, and refusal of assistant messages that look like secrets (ADR 0082, SPEC.md sections 20.4 and 20.5).
- **Epic 71, test reliability fix batch.** Timing-sensitive unit tests that no longer fail under machine load, a fallback CI package mirror, a smoke check that no longer lets the workspace stop part-way through a run, and one audit row for each MCP tool call, which the workspace detail's recent activity leaves out (SPEC.md section 24.11).
- **Epic 72, small fixes batch.** A "Send a test site alert" button on the AI settings page writes a test warning that triage explains and the worker forwards like a real alert (limited to 3 an hour for each administrator); the agent instructions tell coding agents to run only the changed Playwright specs with two workers; set-password links issued in the same millisecond now leave exactly one valid; and removing a Dex user ends access and commits before the Dex password is deleted (SPEC.md sections 20.5, 4, 5.3 and 24.11).
- **Epic 73, fix batch from the open items.** The chat's sign-in button selects the agent's open terminal tab before opening a new one; Codex subagent panels are titled by the first line of their prompt; the terminal question's "Answered in the terminal or timed out" notice stays until it is closed; the Move to dialog and the file viewer reach later pages of a long folder; a set-password link whose email failed to send is revoked; and turning a code help language off closes its open sockets (SPEC.md sections 10.2, 10.8, 11.2, 13.6, 5.3 and 25.8).
- **Epic 74, side conversations.** A student can type `/btw` in a Claude Code (GUI) or Codex (GUI) chat tab to ask a side question, or press Side question beside the composer's microphone, in a split beside the chat: it is answered from the conversation as it stands, never enters it or steers the running turn, runs read-only, and is kept across a reload (SPEC.md section 10.2, ADR 0083).
- **Epic 75, picking an element in the preview.** A student can pick an element in an embedded preview and send its HTML, CSS and a screenshot to an agent terminal or chat, through a Portikus wrapper page on the preview origin (SPEC.md sections 14.6 and 24, ADR 0084); and a side answer keeps keyboard focus across a reconnect (#2176).
- **Epic 76, Portikus behind a Cloudflare Tunnel.** Portikus runs behind a Cloudflare Tunnel with real client addresses (`trusted_proxies`), previews on a separate registrable domain with a partitioned embedded cookie and a new-tab fallback, and long operations (clone, duplicate, restore, LTI starter, recovery point, zip download) as background jobs or streams that stay under Cloudflare's 100-second limit; it was staged and measured on the Kitestring lab VM (SPEC.md sections 7, 14.6, 15.6, 21.12, 24.3 and 24.10 to 24.13, ADR 0085, closes #1236).
- **Epic 77, fix batch after Epic 76.** Space types a space in the terminal on iPad Safari with a hardware keyboard; a restore refused for a pending operation answers a plain 409 and records no operation, as recovery-point creation does; a labelled menu is named by its label (the pick menu reads "Send the picked element to"); Monaco is upgraded to 0.58.0 with DOMPurify 3.4.17; the `PORTIKUS_VERSION` pin was tested from 0.1.1910 back to 0.1.1887 and forward again, and the workspace image version is raised to 2026.10.7 (SPEC.md sections 9.1, 15.8 and 25.8; INSTALL.md, "Upgrades").
- **Epic 78, fix batch after Epic 77.** Two-step setup goes straight on to the acceptable-use statement instead of hanging the page; the Dex sign-in page has a button that shows or hides the password; a fast repeat of "Make a recovery point" joins the first request; the security suite dials the Internet control target alone before its parallel sweep; and setup uses `postgresql_alter_system` instead of the deprecated `postgresql_set` (SPEC.md sections 5.1, 15.8, 24.13 and 25.8).
- **Epic 79, fix batch after Epic 78.** Lab VM 140 replaces the retired pilot as the development and test target until the class starts (the `lab-deploy` skill, OPERATIONS.md "The lab VM"); the smoke and security suites run Incus and LVM through `sudo -n` and skip the public-site probe control when the host forwards the public port to another VM; `make rehearsal-snapshot` and `make rehearsal-rollback` let a rerun start at the smoke; a nightly rehearsal run on the developer host tests each new published release and reports failures by GitHub issue and Pushover; the preview bootstrap page's `frame-ancestors` follows the grant's presentation; and the preview gateway keeps every cookie a student's server sets host-only and never lets it set the Portikus preview cookie, WebSocket upgrades included, so a preview suffix that is not a public suffix is safe from server-set cookie tossing (SPEC.md sections 21 and 24.3; BROWSER-HANDLING.md 7.4 and 16.2; WORKFLOW.md, "Scheduled rehearsal run").
- **Epic 80, fix batch from the lab VM chat check.** The empty work area opens each agent's GUI chat; a subagent row in the left pane and the chat's subagent panel stay working while the subagent waits on a background job it started, for Claude Code by tracking job ids from its hooks and the SDK's background task set, with Monitors excluded (ADR 0070 item 5; Codex measured and already correct); a closed preview tab stays closed across a reload; and read-aloud volume and speed are per-student settings (SPEC.md sections 8.3, 10.8, 13.5 and 25.10).
- **Epic 81, fix batch from the 2 December 2026 code audit.** Ten defects fixed: in a Codex chat a typed deny reason or plan answer is sent as plain text instead of running as a command; a Claude chat's effort follows a model change; `/mcp` no longer leaves Escape and the history keys dead; the admin Image, Certificate and Health tabs keep their data when a poll fails; duplicating a project no longer shows a half-copied folder; the installer, setup and the certificate job share one email rule and setup's sign-in checks follow the site job; the infrastructure and packaging checks are one list that `make` and CI both run; the e2e site specs no longer race on a shared store and a database test skips without a database; a root file whose name starts with `..` is searched and watched; and a closed link-opened file tab stays closed after a reload. Twelve refactorings gave each duplicated rule or job one home: the routes only Caddy may call (refused on the public site and checked against every API route), who counts as staff, path containment in the workspace agent, a fake chat agent that follows the real host, fresh-chat growth counted only by the host, a split chat composer that no longer searches the page for its controls, a split work area, the admin job panel, the worker's running-to-stopping path and its retry gate, checked Incus replies, and the project slug rule (SPEC.md sections 5.2, 10.8, 24.6, 24.7 and 24.10).
- **Epic 82, second fix batch from the 2 December 2026 code audit.** The audit's remaining issues as one batch. Thirteen defects fixed: workspace starts no longer lose about 30 seconds on Incus 7.7, which leaves an exec's output sockets open (the controller now ends an exec on each stream's end frame, and the smoke test times a start); the load test's preview and recovery-point checks match the API again; a multi-file delete or move that fails part-way can be retried; the close-tab warning counts only live terminals; a preview redirect with a query and no path is rewritten; the installed backup `--check-state` no longer sources a test library; a workspace start retried during a stop carries on instead of failing on "Invalid PID -1"; Claude's session record is written in order after two quick `/clear` commands; the Claude login check passes on developer machines, and so does the real-CLI chat test when the account has claude.ai connectors; focus moves to Model when an open chat picker goes away; Escape in a submenu stays closed under a resting pointer; a failed Dex sign-in no longer puts the identity library's message in the log; and the assistant-usage table reflows at phone width without overlapping values. Refactorings and test-code cleanups across the web app, API, worker, controller, workspace agent, packaging, infrastructure and e2e suites gave each repeated rule one home, among them the Meter's level, the split settings dialog and preview routes, one WebSocket backpressure helper, and one test database and API test world. The unifications Todd ruled are built: the design type scale is Tailwind's text scale with the design's line heights, the admin stat label, preview buttons and Docker seed card match their neighbours, and the rehearsal VM is the Makefile's default target. The five root jobs share one request queue with one acceptance rule (#2312), and every service takes a shared systemd hardening baseline (#2335) (SPEC.md sections 21.12, 24.1, 24.13 and 25.8).
- **Epic 83, security batch 1: sign-in and sessions.** The 17 sign-in and session issues from the December 2026 security review, built to the maintainer's decisions now in SPEC.md. A web session ends 30 minutes after its last request or 12 hours after sign-in, and gets a new ID at sign-in, at each gate and at each step-up proof; open terminal and workspace sockets follow the new ID, while assistant sockets close and reconnect. Sensitive staff actions ask for a second-factor proof made in the same session within the last 30 minutes, and exporting the backup key or opening the root shell asks every time; accounts without a Portikus second factor are exempt. A change to a password, second factor or email address cancels the account's reset links and ends its other sessions, one-time tokens work once, and reset requests keep invitations and reuse a link already sent. Staff changes made with an API key raise a kept alert at once, revoking or expiring the key lists them with an undo, and destructive keys expire within 30 days. Accounts are bound to their upstream issuer, so a provider switch cannot hand an old account to a new person without the administrator's carry-over. `reset-admin` revokes the administrator's keys, the public Dex callback and token count against the anonymous limit, audit rows carry the request ID and privileged actions fail closed without them, and BROWSER-HANDLING.md's CSRF contract now matches the code. Found on the way and fixed: an assistant hub race that cut a socket off from its replies, a Health chart whose hover line blocked clicks on its bars, and three e2e specs that left AI usage over the monthly cap (SPEC.md sections 5.1, 5.3, 20.3, 20.4, 24.11 and 24.13).
- **Epic 84, security batch 2: previews, connections and browser.** The 17 preview, socket and browser issues from the December 2026 security review, built to the maintainer's decisions now in SPEC.md and BROWSER-HANDLING.md. API sockets close within 2 seconds of their session or role going, a helper's preview traffic runs through a loopback relay in the API that closes as fast (ADR 0086), preview WebSocket upgrades must come from their own preview's origin, host names are parsed strictly, and a helper switching students has the preview domain's cookies cleared where previews are a separate site, with a setup warning where they are not; Caddy strips a student app's `Clear-Site-Data`, caps preview bodies at 100 MB, gives upstreams 2 minutes to answer and has its cache rules pinned by a Caddy test and an edge smoke check, embedded previews spend their ticket by a fetch so a service worker never sees it, tickets are spent only by a successful exchange, the blocked-cookie page goes only to its own frame, the browser checks grant and account-link addresses, the picker's wrapper talks only to Portikus with an ID on every pick, and terminal links, Markdown links and the PDF budget follow one stated policy each (SPEC.md sections 5.3, 13.4, 14.4, 14.6, 14.9, 24.3, 24.7 and 24.10).
- **Epic 85, security batch 3: isolation and infrastructure.** The 19 isolation and infrastructure issues from the December 2026 security review, built to the maintainer's decisions now in SPEC.md. A workspace start refuses an instance whose effective Incus settings, bridge, limits or volume attachments differ from the production profile (a rebuilt workspace's ID map is worked out from Incus's saved base), every workspace address comes from the bridge's DHCP lease, and a preview dials only the address its listener list came from; Ansible re-applies the whole workspace profile and an IPv4-only bridge every run, and the proxy path denies the management network. The egress helper caps its request read, rolls a failed apply back to the previous policy or drop-all, and revokes stale connections when the policy tightens; an exec stream ends only on a clean end, under one deadline. The Docker Hub cache refuses a token that can read a private repository, and the two caches run as separate users; an explicit tunnel install answer accepts HTTPS only from the connector with port 80 closed and a strict `CF-Connecting-IP`. SSH host keys are checked on every remote path, the smoke, security and load tests included, secret env files stay out of Ansible output, the rehearsal VM defaults to 8 cores and 8 GB, the smoke test runs the sign-in trial on the rehearsal VM against a mock OIDC provider, the load test ends with a noisy-neighbour phase that each release's nightly rehearsal runs, the release's image wait has its own job, and the API's access to the root-shell socket is documented as an accepted risk (SPEC.md sections 16.6, 23.5, 23.6, 24.1, 24.4, 24.8, 24.9, 24.10 and 25.2).
- **Epic 86, security batch 4: LTI and courses.** The 14 LTI and course issues from the December 2026 security review, built to the maintainer's decisions now in SPEC.md: one LMS registration per issuer, stricter launch, key-set and Deep Linking checks, and a daily 04:00 roster sync in the API that sends its credential only to the registration's approved origins and never applies a stale or wrong-course roster. Instructors and administrators can close and reopen a course, leaving its students only a download page the API enforces; removals stay until lifted, a share names one course, and staff authority follows current LMS roles with administrators left out of share and live help (SPEC.md sections 5.1, 5.2, 7.2, 24.1, 24.11 and 24.13; ADRs 0025, 0057 and 0058).
- **Epic 87, security batch 5: AI and MCP.** The 14 AI and MCP issues from the December 2026 security review, built to the maintainer's decisions now in SPEC.md. Every outbound call runs under a row of one destination table with its own timeout and size limit and never follows a redirect, production refuses to start without the forward proxy, AI settings save a key together with its address on port 443, every paid model call passes one monthly-cap check and is charged its maximum when usage is missing, and the assistant masks secrets, marks untrusted text, binds approvals to the proposing session for 30 minutes and checks authority again before running; institution-provided coding-agent keys never reach a workspace in production, `refresh_processes` needs a write key, MCP calls debit the key once, notification bodies are strict, and a newer price check supersedes stale proposals (SPEC.md sections 8.5, 10.6, 20.4, 20.5, 24.1 and 24.13).
- **Epic 88, security batch 6: workspaces and files.** The 12 workspace and file issues from the December 2026 security review, each built to the correct behaviour its issue describes, checked against SPEC.md; #2444 is cut to the half that needs no broker, and #915 is answered by a proposal only. The workspace agent works through held directory handles, shared reads and reads of secret-looking paths refuse hard-link aliases, zip extraction is staged and counted, Git status and diff run nothing a repository names, and a replaced project directory, known by its inode and creation time, reads as missing instead of keeping its share. File relays, editor reads and saves, workspace sockets and project rows each have a budget, text a workspace wrote never reaches a log or a browser through an error, an administrator's process stop treats the agent's answer as the workspace's claim, and terminal parser errors stay out of the browser console (SPEC.md sections 7.6, 11.2, 12.1, 13.5, 18.1, 18.3, 24.1, 24.2, 24.6 and 24.8).

## Open items

Items marked "unverified" were not checked against the code when this
list was made and may already be fixed.

### Security

- Removing a second factor asks for no step-up proof; the 2026-12-03 decisions do not ask for one (Epic 83 review).
- A signed-in administrator can still change or turn off the alert channels that key staff-change alerts use, until install-time channels exist (#2473).
- A root shell's tmux sessions outlive a database loss on purpose, so a restore survives; what is done in them while the database is away is not audited by the API (#2543, SPEC.md section 24).
- The Docker Hub token check cannot see access as a collaborator on another user's private repository, so the operator must use a public-read-only token from an account with no private repositories (SPEC.md section 16.6). It runs only when a token is set, not periodically.
- The Docker Hub token check lists the account's organizations through `/v2/user/orgs/`, which Docker Hub does not document; if Docker Hub refuses it, every token is refused (Epic 85).
- Previews of a default install are served under the site's own registrable domain; a separate preview domain is now supported (Epic 76, ADR 0085). Administrators who sign in through Google or LTI should teach from a separate instructor-only account unless the install uses a separate preview domain. In that layout a helper's browser is not cleared between students, so a cookie one student's page script sets for the whole preview suffix reaches the next student's preview.
- Real Safari refuses the partitioned embedded-preview cookie, so on Safari the embedded preview shows "Preview blocked by your browser" and its Open in new tab link opens the preview in its own tab (checked on an iPad, 2026-11-30).
- A cross-site preview reset clears only partitioned storage, so a tab's service worker survives it, and cookies a student's own app sets inside a cross-site preview frame work only if the app sets `SameSite=None; Partitioned` itself.
- Accepted: preview tabs (not embedded frames) still bootstrap by navigation, so a preview's service worker can see that ticket; it unlocks only the origin the worker's app already controls (Epic 84).
- Accepted: a preview page can still clear a helper's preview cookies by bouncing its own tab through another site, or by any request in a browser without Fetch Metadata; it signs the helper out of preview sessions and plants nothing (Epic 84).
- Accepted: a relay port reused in the milliseconds between a preview authorization and Caddy's connect could carry one helper request to another workspace's app (Epic 84, ADR 0086).
- Traffic between the API and each workspace agent is plain HTTP on the workspace bridge, protected by the per-workspace bearer token and the network ACL.
- Accepted: the agent's token is readable by the student, so a student can call their own agent's API directly; the control plane trusts none of the agent's claims (`docs/BROWSER-HANDLING.md` section 11.2).
- Accepted: the owner's own reads of ordinary files allow a hard link inside a project to a file outside it; shared reads and owner reads of secret-looking paths refuse a file with more than one link (SPEC.md section 24.6). The student already has a shell in the container.
- #2444 stays open: the control plane still has no broker the student cannot impersonate for decisions that trust a workspace agent's reply; a proposal is in #2646 (Epic 88).
- Accepted: a student with sudo can protect a program from the administrator's Stop by running it as root, or slow the process list with many empty control groups (ADR 0037).
- Blocking sites in open egress mode is best effort, and domain fronting inside TLS stays open in allow-list mode (ADRs 0038 and 0043). While `nftables.service` is stopped, only the Incus ACL protects the gateway.
- Ending a root shell by audit session id is best effort against root, and a service started with plain `systemd-run` from a root shell is listed but not stopped.
- New breached passwords are caught only when the pinned SecLists snapshot is bumped.
- Some counters live in one API process and reset on restart: the log alerts' hourly memory, the certificate ask endpoint's hourly count, the per-workspace administrator-socket count, and the list of open language-server sockets that turning a language off closes, so other API processes would keep theirs (unverified).
- Agent usage counts come from the student's own workspace and can be forged, so they are for reporting only. The secret filter on shared projects is a deny list.
- Codex downloads rely on GitHub's digest and the release checksum file, with no signature check (accepted, ADR 0056).
- Encryption at rest and an off-server backup copy on rented hardware: #1142. Incident response for administrators: #920.
- The threat model is kept private until Todd decides whether to publish it.
- Safari is not tested against the content security policy.

### Sign-in and courses

- After an upstream issuer change, a new person whose subject matches an old account cannot claim an invitation until the administrator carries accounts over or removes the old account (Epic 83).
- Switching the LDAP directory with `dpkg-reconfigure` and `portikus setup` does not pass through the API's issuer-binding guard (Epic 83).
- An account whose Portikus email differs from its Dex address cannot request a password reset (Epic 83).
- Invitations have no course field, so inviting students in bulk, by the assistant or by hand, adds them without course membership.
- Google and Entra group sign-in will not be tested against real tenants, and Entra users in more groups than a token holds would need a Microsoft Graph lookup (#1587 and #1588, closed). Active Directory has not been tried; OpenLDAP stood in for it.
- Real mail delivery has been checked only through a stand-in relay.
- If the audit write fails after Remove has deleted the Dex password, pressing Remove again finds no password and the `dex_user.removed` row is never written; the committed `user.disabled` row remains (accepted).
- Changing `PORTIKUS_ADMIN_EMAIL` after the local administrator exists changes nothing; the manual step is `portikus reset-admin --email`.
- More than one Dex connector per site is not built (unverified).
- A roster host that is not one of the registration's own addresses must be listed in its `serviceOrigins` and added to the egress list by the operator; the egress proxy does not open `serviceOrigins` hosts itself yet (SPEC.md section 24.1).
- After an account unlink, a removed person's removal is kept on both accounts, so the course lists them twice and each needs its own lift (#2619).
- Accepted: a course user who can edit their own LMS email can choose their workspace label through the email fallback.
- Three role checks that grant no data access are still written as "not a student": `courses/profile.ts`, `auth/dex-import.ts`, `auth/sessions.ts`.

### Workspaces and resources

- Re-provisioning a workspace whose instance already exists logs a false provision failure (#2593).
- Workspace starts are over target under load: with 25 students starting within 48 seconds, start p95 was about 12.6 seconds against 10 (`docs/CAPACITY.md`).
- The VM replacement for a memory and CPU resize has not been rehearsed, and the confirming load test at 8 vCPUs and 16 GiB has not run. At 25 Agentic students on 16 GiB the 2 GiB free-memory target is not met (`docs/CAPACITY.md`).
- A student can fake activity with a script that holds their session cookie, which keeps idle stop away; the CPU throttle still applies.
- Files in the workspace's `/tmp`, a tmpfs, count as memory and can raise the memory flag.
- The Docker slice's process cap is an accident guard that a determined student can leave, and it does not follow a per-workspace process override.
- The Checks process cap counts all the student's processes, so a fork bomb in a check can starve terminals while it runs.
- The exit record can wrongly say `oom-kill` after an earlier out-of-memory kill in another pane (ADR 0035).
- A closed terminal cannot catch a process that clears its own environment; only a control group per terminal would.
- Kept restore folders are listed only while the workspace runs, and a folder that no recovery point or restore names is shown nowhere.
- A workspace whose agent lists more than 20,000 archives never has its orphan archives swept.
- The storage quota warning reads only user quotas, not group or project quotas.
- A priority lowered from Monitor cannot be raised again from Portikus.
- A student's own edits to `/etc/docker/daemon.json` are reset at every start.
- An abort during the Docker seed copy or instance create does not cancel the Incus operation; a retry adopts what exists (ADR 0034). An in-container edit that times out is left running until it exits.
- The language servers' output buffers in the agent are not bounded; the harm stays inside the student's container.
- A named pipe at `/etc/hosts` or `/etc/docker/daemon.json` blocks the controller's read at start, for that workspace only (unverified).
- Wanted: a bandwidth cap per workspace (#915; a proposal is posted and its decisions are pending), ZFS storage (#799), admin-chosen image packages (#627) and per-course tool versions (#1623).
- The worker's grace and idle stops move a workspace with no instance name to stopping and then skip it, so it stays in stopping until the stop timeout (found in Epic 81).
- Recovery storage is measured two ways: the API sums raw bytes, and the worker's retention counts block-rounded sizes. Both are left as they are.

### Files, editor and terminals

- An OSC 8 hyperlink with a non-web address in a terminal is not a link to xterm, so a click on it shows no "Portikus does not open this address" message (Epic 84).
- Live file updates inside hidden and generated folders reach one level deep, at the project root only; deeper changes wait for the next refetch.
- The destination of a create-folder or move can race, because Node has no `RENAME_NOREPLACE`.
- Git status and diff, search, watch, checks, recovery, chat attachments and language servers still reopen a project folder by path after the agent's directory check, so a folder swapped in that moment is not caught; file, archive and extract operations use held directory handles (Epic 88).
- On a filesystem that records no creation time, a project folder's identity is its inode alone, so a folder deleted and made again can still inherit the old row's share (Epic 88).
- The workspace's event, language server and check output sockets do not send the project's directory identity; they are owner-only and change nothing (Epic 88).
- A clone or template refused when the project limit is reached in a race leaves its new folder on disk, without a row (Epic 88).
- Clone URLs of the form `https://user@host` are refused, because any user name on http or https may be a token; the Epic 88 plan would have allowed them (SPEC.md section 7.6).
- Undo history is lost when an editor remounts; only the text is carried over.
- A layout change made while a save is in flight can come back after a reload if the browser drops that save's reply before the page goes away; the closing save is then refused as out of date (not seen in Chrome).
- A PDF over 50 MB is offered as a download, and CSV view is read-only with at most 1,000 rows and 200 columns.
- Screen-reader mode is off by default, because xterm.js then drops text that arrives without a key press, such as dictation.
- HTML, CSS and JSON code help ignores the site's code-help switch, and HTML has no diagnostics in Monaco 0.57.
- Java, C/C++ and SQL code help is still open (#1652). A debugger is #1622; signature help, find references, code actions and format on save are not built, on purpose (SPEC.md section 13.6).
- The Playwright projects other than `terminal-webgl` run Chromium with 3D off, so most terminal specs exercise the DOM renderer; only `e2e/terminal-webgl.spec.ts` covers WebGL.

### Chat and coding agents

- A subagent that leaves a long background job running, such as a dev server, shows as working until that job ends, because Claude Code would resume it then (accepted, Epic 80).
- Subagent rows and panels rely on Claude Code's `background_tasks`, `backgroundTaskId` and `background_tasks_changed`; without them a waiting subagent shows finished early again. A `background_started` post that arrives a whole model turn late can still drop a row early.
- If a background job a subagent started is stopped and Claude Code never resumes the subagent, the chat panel shows it running until the main turn ends.
- Permission decisions shown in the chat live in the chat host's memory, so a host restart or a resumed ended chat loses them.
- Answering a permission card splits an open tool group, because a call with a decision stands alone (a visual jump).
- A long decision target in the chat is cut with an ellipsis; its full text is in a tooltip.
- A Codex subagent opened from the left pane whose starting row is older than the chat's reloaded turns is titled by its type, not by its prompt.
- A question asked in a Codex terminal tab has no browser card, because Codex has no hook that can hold a question open; the tab shows needs input.
- The smoke check's self-test (`chat-probe-test.sh`, `fake-chat-server.mjs`) has no Codex scenarios.
- A `!` command run in a resumed Claude chat before the first message after an agent switch is hidden after a reload.
- Claude's automatic title for a chat that began on Codex is unchecked: it may read the handoff block.
- Accepted: if a student stops Claude Code with Esc, its tab shows "working" until the next prompt, because Claude sends no hook for it.
- A GUI and a terminal session of Claude Code can still run one session at once; Help says not to.
- The `@` menu lists files only, with no recency boost, and does not work in shell mode. A `!` command cannot be sent while Claude works and has no standard input. `/resume` stays terminal-only.
- Files changed does not count deleted files or changes made by shell commands.
- A typed message that contains `<bash-input>` text replays as a shell item on reload (display only).
- Subagent frames re-render the whole chat view while the subagent panel is open.
- A side conversation's memory in the chat host is not capped: every streamed event and earlier exchange is kept until the pane closes or `/clear`, and each question re-sends the earlier exchanges.
- Before the first Claude session starts, a `/btw` question typed into the main composer goes to the main conversation, because the browser offers `/btw` only once the host lists it.
- If a side conversation ends while a browser's connection is down, that browser's side pane keeps its old content until the student closes it.
- A busy refusal sent from a second tab lands in the middle of a streaming side answer (display only).
- More than 256 running subagents drop from the running list.
- Accepted: Escape closes the subagent panel only when focus is inside it.
- A model row from Claude Code whose value ends in `[1m]` would be listed as its own family and never highlight (only if Claude Code lists such rows).
- Unread marks do not survive a reload, and usage warnings are remembered per browser, not per user.
- The fake chat agent sends no `rules` after `/clear` or a handoff's fresh start, where the real host does (Epic 81 T4).
- Codex caps a tool's output in the chat and Claude does not.

### Built-in AI

- The paid model check ran on 16 November 2026: Claude Haiku 5.5 passed 31 of 31 tasks and OpenAI GPT-6 Luna 29 of 31, and both are listed as tested in the administrator guide.
- A model on the institution's own network cannot be reached, because the proxy refuses private ranges and plain HTTP (#2097).
- The MCP server accepts only API keys; sign-in through Dex for clients that expect OAuth is the next epic (#2070).
- Institution-provided coding-agent access is off in production until per-student provider keys exist (#2624).
- The price check sends the fetched pricing page text to the model without masking; it is public text, and the administrator accepts every proposal (Epic 87).

### Interface and accessibility

- After a workspace socket closes with 4404 (for example a demoted administrator's view of another student's workspace), the web reconnects every few seconds instead of leaving the view (Epic 84).
- A toast can cover a focused row near the bottom of a drawer (WCAG 2.4.11), and the plan meter popover can cover a toast.
- The Audit tab and the other refreshing admin tabs do not announce new rows to screen readers. The Health heat map's cell values are not readable by sighted keyboard users.
- The shared Checkbox's unavailable look is faint in both themes.
- A course profile change picked up when the window regains focus can remove the control that has focus.
- Audit has no date-range or result filter; both need an API change.
- Each course card on the instructor's course list asks for its own members and live help counts; the course list response could carry them in one request.
- `useFocusFirstError` does not blur before focusing, unlike `focusField`.
- An assistant approval card's alert may be read twice by a screen reader (#2636).

### Infrastructure, packaging and backups

- Incremental, deduplicated backups with an off-host copy are #753. The off-site target needs rrsync, and its prune bounds only steady use, so a broken-into server can fill the target's disk.
- The `FAILED`, `SKIPPED` and `REQUESTED` marker files in a backup set are not covered by its MAC (message authentication code), and a set's MAC does not check its `vm` line. A whole-server restore is a shell command, not a button.
- A VM that sends data slowly can hold the host-wide backup lock for up to 12 hours.
- Purge keeps the `squid.conf` setup wrote, so Squid stays disabled until its owner restores Debian's file, and keeps `distrobuilder`.
- A connection to a newly blocked site that already goes through Squid keeps working until it closes, because Squid is reloaded, not restarted.
- Setup fetches a provider's discovery document directly as root rather than through Squid (accepted, ADR 0059).
- The shared coding-agent tools arrive only when setup runs, about two minutes after an upgrade restart.
- Certificates: only Cloudflare DNS-01 is tested end to end, re-applying the same settings leaves Caddy serving its old certificate until renewal, split-horizon DNS can make a public name read as private, and the internal authority's 12-hour certificates show the red expiry notice.
- Wanted: the libvirt provider 0.9 (#767).
- The debconf scenario `ui-cache-existing-file` (`packaging/tests/debconf-test.sh`) fails on a development host, depending on its free disk.
- The alerts job and `postinst` still read an old `alerts.env` on upgrade, though no install has one.
- The tunnel install answer is not yet turned on for VM 140; its next deploy needs `portikus_tunnel: true` beside its `trusted_proxies` (Epic 85).
- The full-class load test on the empty production VM has not run, and no nightly rehearsal has yet run the noisy-neighbour phase (Epic 85).
- The local backup units, the image job and the lvm role's two units keep their own weaker sandboxes (SPEC.md section 24.1) until a rehearsal tests them under the shared baseline.

### Tests and docs

- Clearing a helper's preview cookies on a switch between students is proved by Playwright only, because the rehearsal VM's previews share the app's registrable domain, where nothing is cleared (Epic 84).
- `e2e/chat-context-meter.spec.ts` "the readouts fit the row and pass axe at 420 px" fails about half the time, on the base too.
- No browser test covers a side conversation ending on `/clear` or an agent swap, or Codex's read-only command rows in the side pane.
- Under heavy machine load some chat Playwright specs time out; each passes when run alone; two chat composer specs are #1887. The workspace-agent unit suite has order dependence under `--sequence.shuffle`.
- `e2e/guard-settings.spec.ts` (line 125) failed even on retry in one run and passed when CI was rerun.
- Only the per-key rate limiter's 429 writes no audit row, for MCP calls and direct requests alike; a route's own 429 is audited (accepted).
- The rehearsal smoke still skips one check: a packaged host has no `workspace.sh`.
- `install-test.sh`'s first sign-in now runs the shared `infra/tests/first-signin-remote.sh`, which has not yet been run against a VM; the scheduled rehearsal run cannot sign in to a release older than the first one that ships that file, and its GitHub report needs the desktop keyring unlocked at night (otherwise only Pushover is sent).
- Nothing checks that the guides and the in-app Help agree, and the documentation images show scripted data.
- The build script for `design/mockups/portikus-console.css` is not committed, so the file cannot be rebuilt from the repository (`design/README.md`).
- `projects.state` and `projects.source` are still typed as strings in the database schema (Epic 81 T2 left them, because typing them touched another task's file).
- Playwright runs on a host where other jobs start and stop Docker containers can fail with `net::ERR_NETWORK_CHANGED`.
- The Vite dev proxy in `apps/web/vite.config.ts` lacks `/mcp`, `/openapi.json` and `/.well-known/portikus-preflight/*`, which Caddy proxies to the API (Epic 81 T1).
- e2e: the sign-in or admin page sometimes never renders when a spec is repeated under load, likely the dev web server (#2642).
- About 52 API test files build their own server instead of `useApiWorld`, and `site/signin.ts` swallows `OidcError` without a log line.
- Docs still say "pilot" in places, and `docs/OPERATIONS.md`, `infra/README.md` and `docs/WORKFLOW.md` still pass `TOFU_ENV=rehearsal-libvirt` and `PORTIKUS_PUBLIC_PORT=443` in commands where they are now the defaults.
- The rehearsal VM cannot exercise a real ACME certificate issue (it needs a public name that reaches the VM) or an offsite backup (it needs a second machine); Epic 82's rehearsal ran every other path.
- `design/system/components/index.d.ts` still declares `DialogTrigger`, which was deleted from `packages/ui`.
