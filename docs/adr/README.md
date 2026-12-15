# Architecture decision records

An architecture decision record (ADR) is a short note about one decision that
shapes the system: what we chose, why, and what it costs. We keep them so that
a new engineer or agent can find the reasoning behind a choice without reading
the whole history of the repository.

## Format

One file per decision, named `NNNN-short-title.md`, numbered in the order the
records are written. Copy `0000-template.md` to start a new one. Each record
has four sections:

- **Status**: Proposed, Accepted, Superseded by NNNN, or Deprecated.
- **Context**: the situation that forced a choice.
- **Decision**: what we decided, in the present tense.
- **Consequences**: what this makes easy and what it makes hard.

## Rules

- Keep a record under 40 lines. If it needs more, it is a document, not an ADR.
- Cite the `docs/SPEC.md` and `docs/STACK.md` sections the decision serves.
  Those files remain authoritative; an ADR records the decision, it does not
  replace the specification.
- Records are immutable once accepted. To change a decision, write a new record
  and mark the old one "Superseded by NNNN".

## Records

| Record | Decision |
|---|---|
| [0001](0001-typescript-monorepo-with-pnpm.md) | TypeScript monorepo managed with pnpm |
| [0002](0002-biome-over-eslint-and-prettier.md) | Biome instead of ESLint plus Prettier |
| [0003](0003-zod-contracts-with-generated-openapi.md) | Zod schemas are the single source of API contracts |
| [0004](0004-distrobuilder-from-source.md) | Build distrobuilder from source |
| [0005](0005-incus-rest-over-unix-socket.md) | Incus REST API over unix socket |
| [0006](0006-lifecycle-reconciler-on-postgres.md) | Lifecycle reconciler on Postgres |
| [0007](0007-debian-package-for-control-plane.md) | Debian package for the control plane |
| [0008](0008-server-side-sessions-and-mock-idp.md) | Server-side sessions and an in-repo mock identity provider (accepted; superseded in part by 0023 and 0031) |
| [0009](0009-workspace-agent-transport.md) | Workspace agent transport and terminal model (amended by 0087) |
| [0010](0010-project-operations-in-the-agent.md) | Project operations run in the workspace agent |
| [0011](0011-runtime-settings-in-postgres.md) | Runtime settings live in Postgres |
| [0012](0012-structured-logging.md) | Structured logging with pino and a runtime log level (accepted; the "no log viewer" position is superseded by 0036) |
| [0013](0013-file-api-in-the-workspace-agent.md) | The file API lives in the workspace agent, with conditional writes |
| [0014](0014-filesystem-events-over-a-per-project-websocket.md) | Filesystem events over a per-project WebSocket |
| [0015](0015-editor-stack.md) | Editor stack: bundled Monaco and react-markdown (in force again: 0017 was reversed; its no-IntelliSense decision is superseded by 0065) |
| [0016](0016-automatic-task-merges-with-epic-level-review.md) | Automatic task merges with epic-level review (accepted; its merger-agent mechanism is superseded by GitHub auto-merge) |
| [0017](0017-rich-markdown-editor.md) | Rich Markdown editing with MDXEditor (reversed by issue #218) |
| [0018](0018-preview-deployment-shape-upstream-and-iframe-policy.md) | Preview deployment shape, Caddy upstream resolution, and iframe policy (accepted; decision 1 superseded by 0085 and decision 2 by 0088) |
| [0019](0019-session-baseline.md) | Session baseline is a dangling git stash object |
| [0020](0020-recovery-archives-on-a-recovery-volume.md) | Recovery archives live on a recovery volume, made by the workspace agent |
| [0021](0021-workspace-maintenance-operations.md) | Reset Docker and Rebuild are pending operations the worker drives |
| [0022](0022-operational-metrics-in-postgres.md) | Operational metrics live in PostgreSQL, not OpenTelemetry |
| [0023](0023-dex-static-users.md) | Dex with static users as the pilot's sign-in provider (accepted; its users file and in-memory storage are superseded by 0028, and Dex is the only front door since 0031) |
| [0024](0024-backups-pulled-to-host.md) | Backups are pulled to the host and encrypted there with age (accepted; the offline-key rule is superseded by 0039) |
| [0025](0025-lti-launch.md) | LTI 1.3 launch: state row and per-login cookie, file-registered platforms, and the instructor role (accepted; roster sync and Deep Linking, left out here, are added by 0058) |
| [0026](0026-account-links-and-role-grant.md) | Linking a course account to an SSO account, and a stored role grant (accepted) |
| [0027](0027-egress-by-hostname-through-a-forward-proxy.md) | API egress by hostname through a Squid forward proxy (accepted, Epic 14) |
| [0028](0028-dex-storage-and-first-administrator.md) | Dex accounts in PostgreSQL, managed from the admin area, and a setup code for the first administrator (accepted, Epic 14; supersedes 0023's users file and storage; first-administrator part superseded by 0031) |
| [0029](0029-ansible-roles-in-the-package.md) | `apt install portikus` ships the Ansible roles and runs them locally (accepted, Epic 15) |
| [0030](0030-workspace-image-jobs.md) | Workspace image jobs run in a path-activated root unit (accepted, Epic 15) |
| [0031](0031-dex-is-the-only-front-door.md) | Dex is the only sign-in front door, with a local administrator made at install (accepted, built by Epic 14.2; supersedes in part 0008, 0023 and the first-administrator part of 0028; amended by 0059; its local administrator without a second factor is superseded by 0048) |
| [0032](0032-resource-guard.md) | The resource guard: time-slice CPU throttle set through Incus, rolling averages remembered across restarts, and one ordered gate list (accepted, Epic 14.3; amended by Epic 21) |
| [0033](0033-notifications-on-the-server-by-polling.md) | Notifications live on the server, and browsers poll for them (accepted, Epic 14.3) |
| [0034](0034-platform-resilience.md) | Platform resilience: restarts, priority, background stops, cached preview checks and a fail-fast storage pool (accepted, Epic 17; amended by Epic 30) |
| [0035](0035-terminals-in-their-own-unit.md) | Terminals run in their own systemd unit, and the agent's negative OOM score was dropped (accepted, Epic 16) |
| [0036](0036-admin-log-viewer-reads-the-journal.md) | The admin Logs tab reads the journal through `journalctl` with fixed arguments, limits and redaction (accepted, Epic 19; supersedes the "no log viewer" position of 0012) |
| [0037](0037-admin-process-list-through-incus.md) | The administrator reads processes from the host through the worker and stops them through the agent (accepted, Epic 21; amended by 0087) |
| [0038](0038-workspace-egress-allow-list.md) | Workspace egress allow-list: our own resolver, a root-owned table, and Squid by name (accepted, Epic 24) |
| [0039](0039-backup-channel-and-host-held-key.md) | Backup requests reach the host through a polling channel, and the host holds the restore key (accepted, Epic 24; supersedes the offline-key rule of 0024) |
| [0040](0040-restore-one-workspace-and-replace-home.md) | Restoring one workspace into a side copy, and replacing a home (accepted, Epic 24) |
| [0041](0041-https-upstreams-in-the-preview-gateway.md) | HTTPS upstreams in the preview gateway (accepted, Epic 24; amended by 0088) |
| [0042](0042-package-survey.md) | The package survey and the reinstall note (accepted, Epic 24) |
| [0043](0043-blocked-sites-in-open-mode.md) | Blocked sites in open mode (accepted, Epic 24) |
| [0044](0044-backups-on-the-server.md) | An apt-installed server backs itself up, keeps its key, and hands the key over through a root socket (accepted, Epic 15) |
| [0045](0045-shared-docker-pull-storage.md) | Shared Docker pull storage: a pull-through cache and LVM-thin seed snapshots (accepted, Epic 26) |
| [0046](0046-certificates-from-the-admin-page.md) | Certificates from the admin page: Caddy as the only ACME client, a root job, and staging before live (accepted, Epic 27) |
| [0047](0047-modals-hide-late-content-and-monaco-auto.md) | Modals re-hide late page content with aria-hidden, and Monaco's accessibility support is "auto" (accepted, Epic 33) |
| [0048](0048-second-factor-inside-portikus.md) | The second factor is built inside Portikus, not in Dex (accepted, Epic 34; superseded in part by 0053) |
| [0049](0049-invitation-only-admission.md) | Only an invitation admits an SSO account, matched per provider (accepted, Epic 34) |
| [0050](0050-write-only-off-site-copy.md) | The off-site copy is pushed with a write-only key and pruned by the target (accepted, Epic 34) |
| [0051](0051-root-shell.md) | Administrators get a root shell in the admin area through a root helper behind a socket (accepted, Epic 35; amended 2026-12-11: a second-factor proof every time a shell opens, ADR 0048) |
| [0052](0052-notification-settings.md) | Notification settings are set from the admin page and kept in a root-owned file (accepted, Epic 35) |
| [0053](0053-signin-counters-in-postgresql.md) | Sign-in counters live in PostgreSQL, and a recovery code or passkey gets past the account lockout (accepted, Epic 36; supersedes in part 0048) |
| [0054](0054-offline-breached-password-list.md) | Breached passwords are checked against an offline list from SecLists (accepted, Epic 36) |
| [0055](0055-voice-input-web-speech.md) | Voice input uses the browser's Web Speech API, hold to talk only (accepted, Epic 39) |
| [0056](0056-shared-coding-agents.md) | Claude Code and Codex live in a shared read-only folder, updated by the root image job (accepted, Epic 40) |
| [0057](0057-instructor-visibility.md) | Instructors see a project only when the student shares it, and see agent usage as counts (accepted, Epic 42; its "no student usage view" rejection is superseded by 0068 for the current day) |
| [0058](0058-lti-roster-and-deep-linking.md) | LTI roster sync through NRPS, and Deep Linking to a template or public repository (accepted, Epic 42) |
| [0059](0059-site-job-for-admin-self-service.md) | One root site job applies the admin page's site changes: proxy hosts, LMS platforms, the site address and the sign-in provider (accepted, Epic 43; amends 0031) |
| [0060](0060-agent-log-ring.md) | The workspace agent keeps a small in-memory ring of its own warnings, which the admin page pulls on demand (accepted, Epic 43) |
| [0061](0061-package-removal-policy.md) | Package removal stops what setup wrote and purge deletes it, with three deliberate keeps (accepted, Epic 44) |
| [0062](0062-pinned-playwright-browser.md) | The image ships one pinned Playwright browser, linked into each student's home at login (accepted, Epic 45) |
| [0063](0063-instructor-live-help.md) | Live help: a student invites one instructor to watch, and optionally type in, one project's terminals (accepted, Epic 48; decision 11's no separate preview domain is superseded by 0085) |
| [0064](0064-account-email-and-provider-groups.md) | Emailed reset and invitation links behind a switch, roles from Google groups and Entra group IDs, and a passkey at link confirm (accepted, Epic 50) |
| [0065](0065-language-servers-in-the-workspace.md) | Real language servers run in each workspace and feed Monaco through a thin client of our own (accepted, Epic 52; decision 5's `code_help_enabled` is superseded by 0067) |
| [0066](0066-course-profiles-hide-stored-on-the-lti-course.md) | Course profiles hide and never block, are stored on the LTI course, and are set by the instructor or an administrator (accepted, Epic 52; decision 6's `code_help_enabled` is superseded by 0067) |
| [0067](0067-code-help-chosen-per-language.md) | Code help is chosen per language: the column stores the enabled set, only the API refuses, writes are strict and reads lenient, and the estimate is a worst case (accepted, Epic 53) |
| [0068](0068-agent-status-limits-and-alerts.md) | Agent status comes from the agents' own hooks, plan limits from Claude Code's status line and `codex app-server`, students see today's counts, and agent alert toasts are not recorded (accepted, Epic 56; reverses 0057's "no student usage view" for the current day, and item 1 is changed by 0070) |
| [0069](0069-chat-tab.md) | The Claude Code (GUI) chat tab: the Agent SDK in a tmux-hosted chat host, offered for every sign-in, owner-only at the API (accepted, Epic 58) |
| [0070](0070-subagent-hook.md) | A subagent hook reads only the tool call id, description, subagent type, background flag and agent id, never the prompt; this changes ADR 0068 item 1 for that script (accepted, Epic 59; consequences amended by 0074) |
| [0071](0071-chat-read-aloud.md) | Chat replies are read aloud through the browser's `speechSynthesis`, preferring on-device voices, with Markdown removed and code blocks skipped (accepted, Epic 59) |
| [0072](0072-chat-syntax-highlighting.md) | Syntax colours in the chat come from highlight.js core with twelve languages, loaded only when a code block renders, coloured through CSS variables (accepted, Epic 59) |
| [0073](0073-chat-shell-commands.md) | A `!` chat message is run by the chat host itself, as the student in the project folder, with a two-minute limit and a 64 KiB output cap, and appended to the transcript without starting a turn (accepted, Epic 59) |
| [0074](0074-chat-conversation-titles.md) | A chat's title is Claude Code's own (`customTitle`, else `summary`), read by the chat host, carried on the agent status path and renamed with `renameSession()`; it is shown, never logged, and this amends ADR 0070's consequences (accepted, Epic 62) |
| [0075](0075-terminal-question-hook.md) | A terminal tab's AskUserQuestion is answered from a browser card through a waiting PreToolUse hook; answers reach the agent only through the API and its authenticated port, and are never logged (accepted, Epic 63) |
| [0076](0076-codex-chat-and-the-chat-host-core.md) | Codex in the chat through `codex app-server` over stdio, one chat host core with a driver for each agent, no ACP adapters for Claude and Codex, Codex instructions and hooks in `/etc/codex/managed_config.toml` (accepted, Epic 66) |
| [0077](0077-operation-catalog-and-openapi.md) | One central operation catalog keyed like `ROUTE_POLICY` says which routes an API key may run and how risky each is, a coverage test classifies every route, and the OpenAPI document is built from it with Zod's own JSON Schema (accepted, Epic 68) |
| [0078](0078-api-keys.md) | API keys for administrators and instructors: SHA-256 stored, one ordered scope, three states, renewal that keeps the secret with rotate for a leak, a second factor at creation for Dex local accounts, and every key request audited (accepted, Epic 68) |
| [0079](0079-mcp-server.md) | An MCP server at `/mcp` on the version 2 SDK through a bridge of our own, a fresh server for each request, a static bearer key instead of OAuth, and named tools plus `find_operation` and `run_operation`; Epic 70 adds resources and prompts (accepted, Epic 68; amended, Epic 70) |
| [0080](0080-built-in-ai-and-its-harness.md) | The built-in AI uses the AI SDK's server half behind one module, our own one-step loop with approval cards drawn by code, hosted providers only, and runs every call as the signed-in person with `via` `assistant` (accepted, Epic 69) |
| [0081](0081-storing-assistant-conversations.md) | Assistant conversations are stored in PostgreSQL as our own wire events, owner only, for 30 days after last use, never in logs; approvals are rows claimed once; backups keep them until each expires (accepted, Epic 69) |
| [0082](0082-model-calls-no-person-asked-for.md) | A model call no person asked for, the alert explanation, is a fixed tool-less pipeline in the API behind an off-by-default switch and privacy notice version 2, with hourly and daily limits and a plain-text answer; the digest stays code only (accepted, Epic 70) |
| [0083](0083-side-conversations.md) | Side conversations (`/btw`) in a chat tab: Claude's undocumented `askSideQuestion` behind one wrapper and pinned by a test, Codex's ephemeral `thread/fork` for each question, kept in the host's memory only (accepted, Epic 74) |
| [0084](0084-preview-element-picker.md) | Picking an element in the application preview: a Portikus wrapper page at `/__portikus/frame/` on the preview origin, plain `postMessage` with origin, source and pick-mode checks and no secret, a screenshot drawn in the page, and prompt injection accepted with a "treat as data" header (accepted, Epic 75; the bootstrap redirect is replaced by 0085) |
| [0085](0085-previews-on-a-separate-site.md) | Previews on a registrable domain of their own: the cookie's attributes come from the bootstrap's `Sec-Fetch-Site` (partitioned and `SameSite=None` when cross-site, otherwise `Strict`), a 200 bootstrap page, a refused cookie detected by a 60-second memory and answered with a new-tab link, no public-suffix list, and WebKit as an opt-in test only (accepted, Epic 76; replaces the redirect in 0084's first decision) |
| [0086](0086-helper-preview-relay.md) | A helper's preview traffic goes through a loopback TCP relay in the API, one per preview session and port, closed when live help ends or a preview is reset and by a once-a-second uncached re-check with a 900 ms deadline; owners' streams go straight to the workspace and are not cut (accepted, Epic 84; amended by 0088) |
| [0087](0087-admin-process-stop-through-the-controller.md) | An administrator's process stop is a request row the worker serves through the controller, which signals by `incus exec` as the student and decides the outcome and protection from the host's /proc alone (accepted, Epic 91) |
| [0088](0088-every-preview-stream-through-the-relay.md) | Every preview stream, the owner's as well as a helper's, goes through the API's loopback relay: a once-a-second uncached re-check closes a session's streams when its access ends (owners fail open on a check that cannot be made), the API counts open connections (512 per workspace, 2,048 in all, with a floor of 32 per workspace) and answers 503 past them, and a closed relay's port is held for 10 seconds (accepted, Epic 94) |
| [0089](0089-network-usage-guard-and-shaping.md) | Network usage, the network guard, split caps, site limits as settings and traffic shaping: separate upload and download caps (10 and 200 Mbit/s by default), site limits as Settings values applied by the worker's limits sync, a per-direction network guard with its own throttle column, and an optional shaped uplink (accepted, Epic 101) |
