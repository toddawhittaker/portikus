# Portikus Specification

## Browser-Based Agentic Development Workspace

**Status:** Draft specification  
**Version:** 0.1  
**Audience:** Humans and software-development agents  
**Scope:** Initial student pilot, with architectural provisions for a future developer profile

## 1. Purpose

This specification defines the functional, non-functional, security, infrastructure, and operational requirements for **Portikus**, a browser-based agentic software-development environment.

Portikus provides each authenticated user with one remote Linux workspace containing multiple projects. Users interact with that workspace through a browser using terminals, file views/editors, Git-aware navigation, and authenticated application previews. Coding agents such as Claude Code and Codex run inside the same workspace and operate on the same files visible to the user.

The initial Portikus implementation is optimized for teaching agentic software development to non-technical and early-stage technical students.

The specification must be interpreted together with `VISION.md`. Where the two documents appear to conflict, this specification controls implementation details and `VISION.md` controls product intent.

## 2. Terminology

### 2.1 Portikus

**Portikus** is the product and project name for the browser-based agentic development workspace defined by this specification. The name must be used consistently in user-facing branding, repository documentation, architecture documentation, and deployment documentation unless a deployment intentionally applies institution-specific branding.

Portikus refers to the complete platform, not to an individual workspace, VM, container, project, or coding agent.

### 2.2 Host

The physical or primary machine on which the platform VM runs.

Initial pilot host:

- Pop!_OS Linux;
- no ZFS requirement;
- KVM/QEMU virtualization available;
- libvirt is the preferred VM-management layer.

### 2.3 Platform VM

The Debian virtual machine that runs Incus, the platform control services, networking/proxy components, and student LXC workspaces.

The platform VM is infrastructure and must be reproducible from source-controlled automation.

### 2.4 Workspace

One persistent Linux system-container environment assigned to one user.

A workspace:

- is implemented initially as an unprivileged LXC container managed by Incus;
- has a stable platform identity;
- contains multiple projects;
- permits `sudo` inside the workspace;
- can run Docker inside itself;
- persists filesystem state across normal stops and starts;
- does not guarantee process persistence after a full workspace stop.

Exactly one active student workspace is assigned to a user in P0.

### 2.5 Project

A directory under:

```text
~/projects/<slug>
```

Each project is independently selectable in the browser and has its own saved UI layout.

A project may or may not be a Git repository.

### 2.6 Workspace agent

A platform-supplied service running inside the workspace.

It provides controlled communication between the platform control plane and the user's Linux environment for functionality such as:

- PTY creation and attachment;
- filesystem watching;
- file operations;
- Git status;
- port discovery;
- workspace health;
- resource information available from inside the workspace;
- project discovery;
- hosting the language servers that give the editor code help (section 13.6); and
- approved management operations.

The workspace agent is not a coding agent.

### 2.7 Coding agent

A software-development agent used by the student, initially including:

- Claude Code; and
- Codex.

Coding agents run in ordinary user-visible terminal sessions unless a provider requires a different launch mechanism.

### 2.8 Control plane

The trusted platform application outside student workspaces that manages:

- authentication and authorization;
- workspace lifecycle;
- Incus;
- project metadata;
- UI state;
- reverse proxy authorization;
- administration;
- audit data;
- recovery metadata; and
- communication with workspace agents.

### 2.9 Preview

An authenticated browser route to a TCP service running inside the user's workspace.

A preview is never an unauthenticated public deployment.

### 2.10 Recovery point

A platform-managed recoverable copy of project data made without modifying Git state or Git history.

## 3. Scope and release priorities

Requirements use these priorities:

- **P0** — required for the initial student pilot;
- **P1** — expected shortly after or during pilot refinement;
- **P2** — future capability; architecture should not prevent it.

Unless explicitly stated otherwise, functional requirements below are P0.

### 3.1 Product prioritization model

Portikus should prioritize features according to the role they play in learning and productive work. P0 may include features with little direct pedagogical value when they remove friction that would otherwise distract from the learning goals.

P0 capabilities should be evaluated in three categories:

1. **Pedagogical core** — capabilities that make important agentic-development behaviors visible and repeatable. These include directing an agent, reviewing its changes, independently verifying the result, and preserving accepted work in source control.
2. **Learning-support infrastructure** — capabilities that make experimentation safe and make the runtime understandable, including recovery points and visibility into running services and ports.
3. **Friction reducers** — capabilities that do not themselves teach agentic development but prevent avoidable operational work from consuming instructional attention, including project search, autosave/version protection, clickable file references, and localhost-to-preview handling.

The primary student workflow should support the following cycle without requiring the student to leave Portikus:

```text
Direct → Review → Verify → Preserve → Repeat
```

This does not require those words to be used as persistent UI labels. The product should make the behaviors natural through context and state.

## 4. Architectural baseline

The initial pilot architecture is:

```text
Pop!_OS host
│
├── KVM/QEMU + libvirt
│
└── Debian platform VM
     │
     ├── control-plane services
     ├── PostgreSQL
     ├── authenticated reverse proxy / preview gateway
     ├── Incus
     │    │
     │    ├── user-workspace-001
     │    │    ├── Linux userspace
     │    │    ├── systemd
     │    │    ├── sudo
     │    │    ├── Docker Engine
     │    │    ├── Git
     │    │    ├── language/toolchain base
     │    │    ├── Claude Code
     │    │    ├── Codex
     │    │    └── workspace-agent
     │    │
     │    └── user-workspace-N
     │
     └── persistent storage
          ├── Incus workspace roots
          ├── user home/project volumes
          ├── inner Docker data volumes
          ├── recovery data
          └── PostgreSQL data
```

### 4.1 Container isolation

Student workspaces must use unprivileged LXC containers.

The implementation must:

- enable unique/isolated UID/GID mappings per student workspace where supported;
- enable nesting only to the extent required to run Docker inside the workspace;
- never use the host Docker socket inside student workspaces;
- never give a student workspace direct Incus administrative access;
- avoid privileged LXC containers;
- retain default confinement mechanisms such as AppArmor/seccomp unless a documented exception is necessary.

### 4.2 Nested Docker

Each workspace must support an ordinary Docker workflow including, at minimum:

```text
docker
docker build
docker run
docker ps
docker compose
```

The purpose is pedagogical authenticity and application isolation within the workspace.

Docker state must be isolated per user.

### 4.3 Pilot storage

The initial Pop!_OS host does not use ZFS. ZFS is therefore not required anywhere in the pilot.

Preferred storage layout:

```text
Pop!_OS host filesystem
    ↓
Debian VM
    ├── OS virtual disk
    └── workspace data virtual disk
            ↓
         LVM thin provisioning
            ↓
         Incus storage pool
```

Requirements:

1. The platform VM should receive a dedicated second virtual disk for Incus/workspace data where practical.
2. The second virtual disk should preferably be raw or direct block storage rather than another copy-on-write filesystem layered over the host.
3. Incus should use LVM thin provisioning for the primary pilot storage pool.
4. The implementation must not depend on LVM-specific behavior outside the infrastructure/storage adapter layer.
5. A simple Incus `dir` backend is acceptable for an early developer proof of concept, but not the preferred pilot configuration.
6. A future bare-metal deployment may use ZFS without requiring application-level changes.

Storage pool rules (Epic 17, ADR 0034):

1. The thin pool fails writes at once when full (`lv_when_full` is `error`), so a full pool gives the writing program "No space left on device" instead of freezing every workspace.
2. A root timer writes the pool's data and metadata use to `/run/portikus-thinpool.json` every minute; the controller reads metadata use from it (section 20.1).
3. The pool's fill is the larger of data and metadata use. At 70% the Health tab warns and administrators are notified; at 90% new workspaces are refused with `POOL_FULL` and wait in `provisioning` until there is room (section 20.1).

### 4.4 Workspace filesystem model

The implementation should separate replaceable system state from persistent user data.

Target model:

```text
workspace root filesystem
    replaceable platform/system state

/home/<student>
    persistent user state
    └── projects/

/var/lib/docker
    persistent, quota-controlled Docker state
```

Normal workspace stop/start must preserve all three.

A deliberate workspace rebuild may replace the root filesystem while retaining the user's home/projects volume. Docker state may be retained or reset according to the selected administrative action.

Added by Epic 15.2, changed by Epic 28 (issue #933): the coding agents' platform instructions are system files the student does not own.

- One template, `agent-instructions.md`, ships in the Portikus package with the workspace agent (`/usr/lib/portikus/workspace-agent/`, bind-mounted read-only into every workspace), written for the agents in plain English: what the workspace is, projects and checks, running browser tests on only the changed specs with two workers, previews and the host suffix, opening a URL with `/usr/local/bin/portikus-open` (because `BROWSER` is empty inside Claude Code), preferring the seed's preloaded Docker images, never committing on the student's behalf unless asked. It holds no issue, pull request, SPEC or ADR references.
- Before every start the workspace controller writes it, as root with mode 0644, to `/etc/claude-code/CLAUDE.md` (Claude Code's system memory) and as `developer_instructions` in `/etc/codex/managed_config.toml` (Codex's managed config, which wins over the student's own; Epic 66, ADR 0076). `/etc/codex/config.toml` holds `check_for_update_on_startup = false` and a `[features.multi_agent_v2]` table that turns on Codex's newer multi-agent toolset with `min_wait_timeout_ms` and `default_wait_timeout_ms` both at 1200000. Each `wait_agent` timeout re-reads the parent's whole conversation. The older toolset fixes it at 30 seconds. The model passes its own short timeouts, so the floor is what stops the polling, and a wait still ends when a subagent finishes. 20 minutes stays inside GPT-5.6's 30-minute prompt cache. A student may switch it back in `~/.codex/config.toml`. The controller rewrites the file at each start, and the controller rewrites it at each start so instructions an older start left there are not read twice. The controller, not the agent, writes them because the agent runs as the student and cannot write `/etc`. An edit or deletion lasts until the next start. The controller never opens what is at those paths: it deletes the path (a file, named pipe or link alike) and pushes the new file, so a pipe cannot block a start; a directory there is refused and logged. A failure is logged and never stops the start, and a host without the template writes nothing. A student's own `~/.codex/config.toml` cannot replace the platform's Codex instructions or turn off its hooks, because the managed layer wins over a student's own config (checked on Codex 0.167.1). The controller also rewrites `/etc/claude-code/managed-settings.json` at every start from a template in the package, by the same rules, so a student who deletes `/etc/claude-code` gets Claude Code's `BROWSER` setting back at the next start.
- Added by Epic 67 (issue #2021): by the same rules the controller writes `/etc/claude-code/.claude/agents/Explore.md`, Claude Code's managed agents folder, at every start. It replaces Claude Code's built-in Explore subagent (a read-only file search, which otherwise runs on the session's model) with a short copy that runs on Haiku. Claude Code 2.1.311 merges agents built-in, plugin, user, project, flag, then managed, the last of a name winning, so a managed agent beats every other. A student's own Explore must still win, so after the container is running the controller checks as the student whether `~/.claude/agents/Explore.md` exists and, if it does, deletes the managed copy; a check that fails keeps the managed copy, the cheaper default. A project-level `.claude/agents/Explore.md` still loses to the managed one; a student who wants their own Explore puts it at `~/.claude/agents/Explore.md`, and it takes effect at the next workspace start. The copy's prompt is rechecked against the built-in whenever the shared Claude Code version changes.
- `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` belong to the student. The workspace agent only removes what older versions wrote there: a `~/.codex/AGENTS.md` that is an unchanged copy of an old template (checked by SHA-256), and the exact line `@~/.codex/AGENTS.md` in `~/.claude/CLAUDE.md` once that file is gone (the file too if nothing else is left). It never follows a symbolic link.
- The image also sets `init.defaultBranch main` in `/etc/gitconfig`, so a student's own `git init` starts on `main`.

## 5. Identity and access

### 5.1 Authentication

The platform must support standards-based single sign-on.

P0 requirement:

- OIDC authentication with at least one configurable identity provider.

Architecture must allow later support for:

- Microsoft Entra ID;
- generic OAuth/OIDC providers;
- LDAP-backed institutional authentication;
- LTI-provided identity/course context.

LDAP support does not need to be implemented directly in P0 if the institutional LDAP directory can be fronted by an OIDC identity provider.

Added by Epic 14 (docs/archive/epics/EPIC-14.md, ADRs 0027 and 0028) and changed by Epic 14.2 (ADR 0031): every site signs people in through Dex, the small OIDC (OpenID Connect) provider Portikus runs beside the API, and LTI (Learning Tools Interoperability) launch works beside it.

- The API trusts one issuer, Dex. It keeps a plain OIDC client against `OIDC_ISSUER_URL` with no provider-specific branches, and always calls userinfo, because Dex puts `groups` there. Local development and CI point it at the in-repo mock provider instead. `OIDC_DEFAULT_ROLE` stays; Ansible sets it to `student` on every site, so the local administrator and guests, who have no groups, are not refused.
- Dex's own passwords are always on, kept in PostgreSQL and managed by administrators from the Users view. Add user asks for the person's name as well as email, username and role, because Dex sends only the username as the name; the account keeps that name through sign-in.
- An institution's provider is one Dex connector beside the local passwords, never more than one per site. Dex decides who may sign in; a person Dex refuses sees Dex's error page, never reaches Portikus, and is recorded in Dex's log:

  | Connector (`portikus_dex_upstream`) | Who may sign in | Role from | No group matched |
  |---|---|---|---|
  | `none` (local passwords only) | people an administrator added, and the local administrator | grants | student |
  | `entra` (Dex's `oidc` connector held to the tenant's own issuer) | the tenant's people, guests included, with one of the three Portikus app roles | the `roles` claim, passed on as groups | refused by Dex |
  | `google` | the listed Google Workspace domains | grants | student |
  | `ldap` (LDAP or Active Directory) | people the required user filter admits | directory groups | student |
  | `oidc` (Okta, Keycloak, Shibboleth's OIDC plugin, any other) | members of one of the three groups | the provider's groups claim | refused by Dex |

  The three group names default to `portikus-students`, `portikus-instructors` and `portikus-administrators`, and under `entra` to the app role values `Portikus.Student`, `Portikus.Instructor` and `Portikus.Administrator`; the `PORTIKUS_OIDC_*_GROUP` settings change them, and an `oidc` site whose provider uses other names must set them. The `entra` connector reads no Microsoft Graph data and needs no Graph permission. Dex's `microsoft` connector, Google groups and SAML are not supported. Portikus never speaks LDAP.
- An account is always keyed by an issuer and `sub`, never by email. A Dex account's issuer is the fixed logical value `urn:portikus:dex`, not Dex's URL, with the subject Dex gives; the API sets it only after the ID token's `iss` has been checked against `OIDC_ISSUER_URL`. Dex subjects carry no host, so moving the site to a new address keeps every account, its workspace and its links. A course account's issuer is `lti:<platform issuer>`.
- Every install has a local administrator: a Dex local password with Dex user ID `local-admin`, username `admin`, display name "Local administrator", the `administrator` grant, and the email `portikus_admin_email` (default `admin@<public host>`), set only when the account is created. Its password is random and unique to the install (the 20-character password Add user makes, about 115 bits), stored by Dex only as a bcrypt hash, and must be changed at first sign-in. It is written only to `/etc/portikus/admin-password` (owner root, mode 0600), never to a log, the journal or the play's output; the play removes the file once the password has been changed.
- `portikus reset-admin`, run by root on the host, is the recovery path. It creates the local administrator if it is missing, gives it a new one-time password, re-enables it, restores the administrator grant, sets "must change password", clears the account's second factors, ends every session and preview session of the account, and revokes its API keys for good. `--email <address>` gives the email for an account made now, when no local administrator password exists yet; otherwise the existing email stays. With `--if-missing` it leaves an existing account alone, even a removed one, and exits 10 while the one-time password is unchanged and 11 once it has been changed; otherwise 0 is success, 1 a failure (such as another Dex password already holding the email) and 2 bad arguments or settings. It refuses to run unless it is root and the site has Dex's gRPC API. It first applies any pending database migrations, as the API does when it starts, so it never looks the account up on an older schema; if they cannot be applied it changes nothing and exits 1.
- Nobody becomes an administrator by signing in first; there is no setup code and no `/setup` page.
- Only Dex reaches an outside provider, through a forward proxy that allows named hosts: the discovery hosts of its one connector (for `entra`, without the userinfo host, so no `graph.microsoft.com`). The API reaches only Dex, under the site's own name, and LMS keysets.

Added by Epic 50 (ADR 0064): roles from Google groups and Entra group IDs.

- **Google groups.** When the site sets a service-account key and an administrator email to impersonate, Dex's `google` connector reads group membership through the Google Admin SDK (the Workspace directory API). The three role groups are Google group emails, stored in lowercase, and nested groups count. The key lives at `<dex_config_dir>/google-service-account.json` (owner `root:portikus-dex`, mode 0640). The admin Sign-in page uploads it once, write-only, or an operator copies it into place; debconf asks only for the administrator email. The site job checks that the file is a `service_account` key for `https://oauth2.googleapis.com/token` before writing it, and the site job's unit may write `/etc/portikus-dex`. In this mode the API asks Dex for the `groups` scope, and `admin.googleapis.com:443` is allowed through the proxy; in no other mode is it.
- **Entra group IDs.** The setting `entraRoleSource` takes `appRoles` (the default, as before) or `groups`. In `groups` mode the three role values are group object IDs, Dex reads the token's `groups` claim, and `allowedGroups` holds the three IDs. The site configures Entra to send "groups assigned to the application" and assigns the three groups to the Portikus app, so a token carries at most three groups and Entra's group overage case cannot happen. Portikus makes no Microsoft Graph call.
- Group membership never admits anyone by itself: an invitation is still required (section 24.13, ADR 0049). Groups add defense in depth and set roles. Only groups that administrators alone can change may map to a role, and nested groups that feed a role group must be invite-only too. Membership is checked again only at sign-in.
- Google and Entra group modes have render and unit tests only; neither has been tried against a real tenant.

Added by Epic 14.3 (ADR 0032): every account accepts the acceptable-use statement before it uses Portikus.

- Everyone accepts: students, instructors and administrators, whether they signed in through Dex or launched from a course. An account accepts at its first sign-in and again whenever the statement's text changes.
- The statement is an administrator setting, `settings.acceptable_use_text`, plain text with blank lines between paragraphs and at most 10,000 characters. Null means the built-in default, a constant in `packages/contracts`, which says in five short paragraphs: the workspace is for coursework and learning; no crypto mining, no public hosting or tunnels, no attacks on other systems, no sharing your account; heavy use is slowed automatically and administrators can see CPU and memory totals, not your files; breaking these rules can end your access; your institution's own rules also apply.
- `settings.acceptable_use_version` starts at 1. Any saved change to the text, including a reset to the default from a custom text, adds one to it, so everyone must accept again. There is no "minor edit" that skips re-acceptance. The Settings tab says so beside the Save button.
- `users.acceptable_use_version` records the version an account accepted (null for never) and `users.acceptable_use_accepted_at` when.
- Acceptance is a gate on the same mechanism as "must change password" (section 5.3). The gates are one ordered list, `GATES` in `packages/auth/src/plugin.ts`, and the first unmet gate wins. Each gate allows only its own routes:
  1. `must_change_password` is set: code `PASSWORD_CHANGE_REQUIRED`, allowed route `POST /me/password`, web page `/change-password`. A password-gated account can neither read nor accept the statement;
  2. the account's accepted version differs from the current one: code `ACCEPTABLE_USE_REQUIRED`, allowed routes `GET /me/acceptable-use` (the statement and its version) and `POST /me/acceptable-use`, web page `/acceptable-use`.

  So a new local administrator changes the password first, then accepts.

  Added by Epic 34 (section 24.13): a Dex-password account meets a second-factor gate (code `SECOND_FACTOR_REQUIRED`) in two places, so the full order is: verify a code, if the account already has a factor; change the password; set up a factor, if it has none; accept acceptable use. While a gate is unmet, every other API route answers 403 with that gate's code, except `GET /auth/me`, `POST /auth/logout` and the routes that need no session. New WebSocket upgrades are refused, and open sockets (terminal, workspace, project events and checks, and preview streams) are closed at their periodic session re-check. The preview gateway refuses the account. `loadSession` decides both gates in its one query, left-joining the settings row (`id = 1`) and treating a missing row as version 1. Added by Epic 86: a fifth gate, `COURSE_CLOSED`, comes after these for a student whose every course is closed, with its own allowed routes (section 5.2).

  Added by Epic 91 (section 24.11): a staff-only gate, `STAFF_ONLY`, comes first of all, so a student meets nothing else while it holds. It holds every account whose effective role is not administrator or instructor while `settings.staff_only` is on; `loadSessionById` reads it in its one query, and a missing settings row means off. It allows only `GET /auth/me`, `POST /auth/logout` and the routes that need no session, with the message "Portikus is open to staff only right now. Your work is kept. Try again later." A student can still sign in, but every other route answers 403 `STAFF_ONLY`, new WebSocket upgrades are refused, open terminal, workspace, project-event and preview sockets close at their next session re-check, and the preview gateway refuses the account. `GET /auth/me` carries `staffOnly`, which the web uses to send the student to `/staff-only`. Running workspaces keep running; idle stop and the disconnect grace stop them as usual. Turning it off lets students back in at their next request.
  Changed by Epic 94 (#2728): an open preview stream, a WebSocket, an event stream or any response still being sent, the owner's as well as a helper's, closes within 2 seconds when its preview session or main session ends, when the account is disabled or its sessions are all ended, when any session gate (such as `STAFF_ONLY` or `COURSE_CLOSED`) starts refusing it, or when the workspace stops: the same once-a-second re-check terminal and workspace sockets use (section 24.7).
- `GET /auth/me` carries `mustAcceptUse: boolean`, and the web sends every page to the first unmet gate. When any request answers with a gate code, the web fetches `/auth/me` again, so an open tab moves to the gate page. Both gate pages move focus to their heading on arrival. The acceptable-use page shows the text, its first paragraph as an introduction and the rest as a list, with **Accept and continue** and **Sign out** (Epic 25). Added by Epic 78: a gate page that is finished sends the browser on to the next unmet gate itself, not to `/`, so it never fights the router's own redirect to that gate.
- `POST /me/acceptable-use {version}` is CSRF-checked. It is one conditional update of the account plus the audit row `user.acceptable_use_accepted` with `{version}`, in one transaction. When `version` is not the current one it answers 409 `ACCEPTABLE_USE_CHANGED` and records nothing, so nobody accepts a text they did not see.
- The gate is checked on every request, so a text change reaches people already signed in at their next request. Their workspaces keep running. An administrator who saves a new text meets the gate too.

Added by the 2026-12 security review (#2410): Portikus serves one institution. A site may register more than one LMS platform only if their issuers differ. Setup and the admin LMS page refuse a second registration with an issuer already registered. Within one registration, launches from different deployments that carry the same context ID are the same course. An account keyed by issuer and `sub` is safe under this rule, because LTI Core requires `sub` to be unique within an issuer. Scoping courses and accounts by registration and deployment is the upgrade path if Portikus ever serves more than one school. The LMS key-set and roster calls follow the outbound-request rules of section 24.1 (#2417).

Added by Epic 86 (ADR 0025): registrations and launch checks.

- **One registration per issuer.** Issuers compare as exact strings, because the launch's `iss` claim is compared exactly. The platforms-file parser, `PUT /admin/lms` (400 "This issuer is already registered"), the admin LMS dialog and the root site job all refuse a second registration of an issuer, in one file or across the operator's file and the admin page's file. Only the API's loader at start is lenient, so a site that already holds a duplicate keeps working: within each file the first entry for an issuer loads and a later one is skipped, and an admin-page entry whose issuer the operator's file holds is skipped (the operator's file wins). Each skip is logged naming both entries and which to remove; nothing is deleted or rewritten, and the egress proxy opens hosts only for the entries the API loads. A launch finds its registration by issuer, and a `client_id` the LMS sends must be that registration's.
- **Service origins.** A registration may list `serviceOrigins`, at most 10 HTTPS origins written canonically (lower case, no default port, no path or trailing slash; `http` only for a mock registration, and a port only in the operator's file). A registration's approved origins are those of `issuer`, `authLoginUrl`, `keysetUrl` and `authTokenUrl`, plus `serviceOrigins` (section 24.1).
- **Login state.** The login step stores the initiated `target_link_uri` and the optional `lti_deployment_id` hint. The launch refuses a signed target that is not exactly the initiated one (`target_mismatch`) and a signed deployment that differs from a supplied hint (`deployment_mismatch`).
- **The ID token.** `aud` must be the client ID, as a string or a one-entry array, and `azp`, when present, must equal it. The protected header must carry a non-empty `kid` (`missing_key_id`). `exp` and `iat` must be finite numbers, and a supplied `nbf` is honoured within the 60-second skew (`not_yet_valid`, which a non-numeric `nbf` also gets). `roles` must be an array of strings; an empty array is a student (`bad_roles`).
- **Key sets.** A key-set fetch reads at most 64 KiB and 20 keys, and after a failed fetch, including a key set with an entry that is not a usable key, the same URL is not fetched again for 30 seconds; concurrent launches share one fetch. The 10-minute cache, the 30-second refetch for an unknown `kid` and the 5-second timeout stay, so key rotation works.
- **Top-level launches only.** `/lti/launch` issues a session only to a request with `Sec-Fetch-Dest: document`. Any other value, or none, gets the "could not finish opening here" page (400) with no cookie, keeps the state row so the new tab can finish, and is logged as `not_top_level` but not audited, like a framed launch.
- **Linked launches.** A launch through a linked course account loads both accounts first and refuses, before any membership write or session, a disabled SSO account, a missing or disabled course account (`course_account_disabled`), and an administrator.
- **Deep Linking requests** must carry `accept_presentation_document_targets`, a non-empty array of known LTI targets; any unknown target refuses the request (section 7.2).

### 5.2 Authorization

Access must be denied by default.

Another user's workspace, project, file, or terminal answers 404, never 403,
so its existence is not revealed (Epic 12a). An administrator gets the same
404 for a student's terminals, files, projects, previews, and checks.

Added by Epic 94: the browser cannot see the status of a refused WebSocket
upgrade, so when the workspace socket is refused the page asks
`GET /workspaces/:id`. On 404 it stops retrying and shows "Workspace not
found" with "This workspace doesn't exist or isn't available to you." and a
link to the person's own workspace; another person's workspace and an id
that never existed look the same. A signed-in student or instructor who opens
an administration address sees "This page is for administrators" with an
"Open my workspace" link and no Sign out button. The not-authorized page
(only Sign out) stays for an account with no access to Portikus at all.

Authorization may be based on:

- configured identity-provider group claims;
- explicit platform role assignments; or
- both.

P0 roles:

- `student`;
- `instructor` (added by Epic 13: a student's rights plus a read-only Course page; never any administrator route);
- `administrator`.

Added by Epic 81: staff means an administrator or an instructor, and code
says so by name (`isStaff` in `packages/auth`, or `role in
('administrator','instructor')` in SQL). It is never written as "not a
student", which would let a role added later through by default.

Added by Epic 13.1: a course account (created by an LTI launch) can be
linked to a single-sign-on (SSO) account, so one person launching from a
course and signing in through SSO reaches the same account and workspace.
An account's effective role is the higher of the role its own sign-in
gave last time and an optional role, `instructor` or `administrator`,
stored by Portikus (a "grant"); an administrator grants and revokes it
from the Users view. A grant is refused on a course account, so LTI can
never make anyone an administrator, and a launch never starts a session
for an account whose effective role is administrator. See
`docs/archive/epics/EPIC-13-1.md` and ADR 0026.

Added by Epic 14.2 (ADR 0031): roles come from the Dex connector's groups
(directory groups, Entra app roles, or a generic provider's groups claim)
or from grants. Dex refuses people outside the connector's admission rules
(5.1) before Portikus sees them. A password an administrator sets (Add user
or Reset password in the Users view) or `portikus reset-admin` sets must be
changed at first sign-in: the account carries a "must change password"
flag until it does.

Added by Epic 42 (ADR 0057): an instructor sees a student's project only
while the student shares it, and only read-only. A share covers one
project, goes to one course (changed by the 2026-12 security review,
#2467, below), and ends after 24 hours, when the student stops it, or when the project
is archived. An instructor never opens a student's files on their own
initiative, and an administrator still gets 404 on a student's files.

Changed by the 2026-12 security review (#2467, ADR 0057): a share names one course; only that course's current instructors can open it, and every read re-checks that the viewer is still an instructor of that course. This replaces the audience in the Epic 42 paragraph above. The share dialog picks the course automatically when the student has only one, and asks when they have several. Instructors are trusted staff, so a failure of that trust is a matter for the institution's HR process, not something Portikus guards against technically (the same reasoning kept live-help typing as designed, ADR 0063). The dialog tells the student that instructors will see every file, Git change and check output in the project, so passwords do not belong in project files. Ending a share stops further reads at once.

Added by Epic 48 (ADR 0063): live help. A student may invite one
instructor, who must teach one of the student's courses, to watch one
project's terminals live for at most 60 minutes, and may let them type.
Only the student starts it, turns typing on or off, or ends it early;
the instructor may leave. The instructor sees the current screen only,
never scrollback, and may open previews of anything running in the
student's workspace. Every instructor route and socket passes one gate:
the caller is the session's helper, the session is open and unexpired,
the helper still shares a course with the student, and the project is
active. Anyone else, including another instructor of the course and any
administrator, gets 404. Student routes, owner only: `GET
/workspaces/:id/live-help` (the audience of instructors only with
`?audience=1`), `POST /workspaces/:id/projects/:pid/live-help`, `POST
.../live-help/typing` and `POST .../live-help/stop`; start and typing
share the per-user write limit. An instructor may open at most 20
terminal sockets a minute. Instructor routes: `GET
/courses/:courseId/live-help`, `GET .../live-help/:sid`, `POST
.../:sid/leave`, `GET .../:sid/terminals/:tid/ws`, `GET .../:sid/listening`
and `POST .../:sid/preview-grants`. Administrators should teach from a
separate instructor-only account where the preview suffix is on the
site's own registrable domain, because student code in a preview then
shares a site with Portikus and runs in the helper's browser. A preview
suffix on a registrable domain of its own is supported (Epic 76, ADR 0085,
section 24.3), and keeps previews a separate site from the app.

Added by Epic 52 (ADR 0066): an instructor may set the profile of a course
they teach (section 8.7), checked against teaching that course; this is the
first write an instructor has on the Course page. An administrator may set
any course's profile. The language-server socket (section 13.6) is owner
only: no administrator, instructor, share viewer or live-help helper may
open it.

Added by the 2026-12 security review (#2415, ADR 0058): roster sync, removals and closing a course.

- **Daily roster sync.** For each course with roster sync (NRPS, the LTI Names and Role Provisioning Service) configured, the API syncs the roster once a day in the early morning, site local time, without waiting for page visits. It runs in the API, not the worker, because only the API holds the LTI tool key (ADR 0058). The school's Canvas updates from its student information system overnight, so a more frequent sync adds nothing. A failed or partial sync changes nothing, and raises an administrator alert after two consecutive failed days. A roster that would remove the last instructor is still refused, and raises an administrator alert naming the course.
- **Removals stay.** A member removed inside Portikus stays removed through later launches until an instructor or administrator lifts the removal.
- **Keys follow the current role.** An API key owned by an account whose staff authority comes from LMS course roles works only while that role is current at the time of use (sections 20.4 and 24.13).
- **Closing a course.** An instructor of the course or an administrator can close it at the end of term, and can reopen it, which restores students' normal access. Closing and reopening are both audited. Closing freezes the course for students: launches from the LMS open the post-course view instead of the workspace, the daily sync stops for the course, live help for the course ends (section 14.4), and students can no longer create new shares to the course's instructors. It does not freeze instructors: they keep their own workspaces and full access to the closed course's roster, history and existing shares.
- **The post-course view.** A student whose only course memberships are closed courses gets a separate, limited interface. The only thing it does is list their projects and download each one as a zip, using the existing project download. It has no terminal, editor, coding agent, chat or preview. The API enforces this, not just the page: workspace routes other than the project list and the download are refused for such a student. Portikus may start the workspace in the background to serve a download, without exposing any other feature.
- **Assumptions.** (a) A student who is also in another open course keeps normal access; the post-course view applies only when every course they belong to is closed. (b) The post-course view lets them download all their projects, not only the ones started from that course, because the workspace is theirs. (c) Accounts that do not come from an LMS (local accounts, staff) are never put in the post-course view.
- **Retention.** A course's close date starts the retention clock for its students' data (section 25.10).

Added by Epic 86: how these rules are built.

- **The daily job** (`apps/api/src/courses/daily-roster.ts`) starts with the API when LTI is configured. Every 10 minutes it picks the open courses with a roster URL whose `roster_daily_at` (the daily job's own last attempt, which nothing else sets) is before the latest 04:00 server local time, and syncs them one at a time as the platform. A failed attempt adds one to `lti_contexts.roster_failed_days` only when the course's previous daily attempt fell in the 04:00 window just before this one, so only failures on consecutive days count; after a gap, or on a course's first attempt, a failure leaves the count as it was, neither adding nor restarting it; reaching 2 alerts administrators once, through the site's alert channels. Any success, a close and a reopen reset it to 0. A daily refusal because the roster would leave no instructor alerts administrators naming the course. Only the daily job raises these alerts and moves the count, so a course alerts at most once a day; the Course page's sync on visit and its **Sync roster** button stay, work on a closed course too, and never change the count. A daily attempt that stops as stale (below) counts as neither.
- **Safe roster syncs.** The roster URL's origin must be one of the registration's approved origins (section 5.1) before any token is requested; otherwise the sync records `invalid` and asks for nothing. Every roster page must carry the launched course's `context.id`, or the whole fetch fails and nothing is written. A next-page link that is not a URL, or a `rel="next"` that is not in the `<target>; rel="next"` form, fails the whole fetch the same way; only a page with no next link ends the roster. A launch updates its membership and the course row in one transaction and moves `lti_contexts.updated_at`; a launch without the roster claim keeps the stored roster URL. Under the course lock a sync compares the course's roster URL, client ID and `updated_at` with what it read before fetching; on a difference it fetches once more, and if that is stale too it stops with no change, no recorded result, no audit row and no failure counted. A sync by hand that stops this way answers 409 `BUSY`, "The course changed during the sync. Try again."
- **Removals.** Remove deletes the membership and writes an `lti_membership_removals` row in one transaction. A removed person who launches again is signed in but gets no membership, and lands on `/` without any starter; a sync never lists them as Not started. The members list shows them with `status: "removed"` and `removedAt`. An instructor lifts a removal with `POST /courses/:courseId/members/:userId/lift`, and an administrator lists removals with `GET /admin/courses/:courseId/removals` and lifts with `POST /admin/courses/:courseId/members/:userId/lift`. Lifting deletes the row, is audited `course.removal_lifted`, and the person's next launch or sync adds them back; lifting a removal that does not exist answers 200 and audits nothing, while the administrator route answers 404 for a course that does not exist. Removals follow account links (ADR 0026): linking moves the course account's removals to the SSO account, as memberships move, and unlinking copies the SSO account's removals in that platform's courses back to the course account, so neither account can launch back in. Linking never hands a removed account a membership: a course account's membership in a course the SSO account was removed from is dropped instead of moved, and the SSO account's own membership in a course the course account was removed from is dropped too, the link goes ahead, and the `user.linked` audit row names those courses in `metadata.removalsKept`. Both rows stay until lifted, but the person is one person: the Course page and the administrator's list show them once, under the course account's name, and lifting either account's removal lifts both in one transaction, audited once as `course.removal_lifted` with the other account in `alsoLifted`. Two removal rows are taken as one person when they share the course, the exact removal time and the remover, and one is this platform's course account while the other is not a course account; a remove writes one row per transaction, so only an unlink's copy matches this way.
- **Close and reopen.** `POST /courses/:courseId/close` and `/reopen` for an instructor of the course, and `POST /admin/courses/:courseId/close` and `/reopen` for an administrator, answer `{ id, closedAt }`. One transaction locks the course row, sets or clears `lti_contexts.closed_at` and `closed_by`, audits `course.closed` or `course.reopened`, and on close ends the course's open live help sessions with the reason `course_closed`; helper sockets close after the commit. Closing a closed course or reopening an open one answers 200 with the current state and audits nothing. Share and live help starts lock the course row `FOR SHARE` and refuse a closed course with 409 `COURSE_CLOSED`, and the share and live help audiences list open courses only. Course lists and summaries carry `closedAt`. A student's launch into a closed course still signs in and refreshes the membership, but ignores any starter link and lands on `/`; an instructor's launch opens the starter as usual. On the web, the Course page head has **Close course** or **Reopen course**, each with a confirm dialog, and a closed course shows a **Closed** badge with its date; a removed row reads "Removed <time>" with **Lift removal** in its menu and leaves the Class now counts. The admin Courses group has the same Close and Reopen for each course and a **Removed students** disclosure that loads that course's removals with **Lift removal**. Live help ended by a close, and a 409 `COURSE_CLOSED` from a share or live help start, each get their own message.
- **The post-course gate.** `COURSE_CLOSED` is the fifth sign-in gate (section 5.1), after the others. `loadSessionById` works out `postCourse` in its one query: the account's effective role is `student`, it holds at least one LTI membership, none of those courses is open, and it holds no instructor membership in any course (an instructor who linked a course account to a student-role SSO account carries instructor memberships on it). Staff and accounts with no membership are never gated. A gated student may reach only `POST /workspaces`, `GET /workspaces/:id`, `POST /workspaces/:id/start`, `GET /workspaces/:id/projects` (archived projects included) and `GET /workspaces/:id/projects/:pid/download`, each GET with its HEAD, plus `GET /auth/me`, `POST /auth/logout` and the routes that need no session. Everything else answers 403 `COURSE_CLOSED`; WebSocket upgrades are refused, open sockets close at their periodic re-check, and the preview gateway refuses the account. `GET /auth/me` carries `postCourse`, and the web sends such a student, after any other unmet gate, to `/course-closed`, a page titled "Course closed" that lists active and archived projects, each with **Download**, and **Sign out**; for a stopped workspace it starts it, polls until it runs, then downloads, saying so in a status line. It links to nothing else. A `COURSE_CLOSED` answer mid-session makes the web fetch `/auth/me` again, and once a course reopens the page sends the student back to `/`.
- **Staff authority** (sections 20.4 and 24.13). A key owned by a course account (issuer `lti:`) is created, renewed, rotated and used only while its owner holds an instructor membership, closed courses included; otherwise it answers 401 like a revoked key, and creating or renewing answers 403. An SSO account never takes a key-bearing role from a linked course account (ADR 0026), so it needs no such check. Administrators are left out of every share and live help gate, audience and list, socket re-checks and the preview gateway included; the Course page, roster and profile still let an administrator see any course.
- **One course per share** (ADR 0057). `POST /workspaces/:id/projects/:pid/share` takes `{courseId}`: required when the student has several open courses, filled in when they have one, and it must be an open course the owner belongs to (400 otherwise, 409 `COURSE_CLOSED` for a closed one). A project has at most one open share: starting one for another course while one is open answers 409, and for the same course keeps the open share. Shared reads, `GET /courses/:courseId/shares` and the course's stuck view filter on the share's course, and every read re-checks that the viewer is a current non-administrator instructor of it and that the owner is still a member. Share and live help starts lock the project row `FOR UPDATE` and re-check that it is active, so they serialise with archive.

P2 roles may include:

- `developer`;
- `support`.

### 5.3 Session security

Browser sessions must:

- use secure transport;
- use secure, HttpOnly cookies for server-maintained sessions where cookies are used;
- use appropriate SameSite policy;
- defend state-changing requests against CSRF;
- authenticate WebSocket upgrades;
- expire according to configurable policy;
- reject access immediately when server-side authorization is removed
  (the preview gateway may lag by up to 2 seconds; see section 24.7).

Sign-in is rate limited per client address in the API, since Dex has no
lockout (Epic 12b, ADR 0023): sign-in starts and Dex password attempts have
separate limits, and a
refusal answers 429 `RATE_LIMITED` and is audited as `auth.throttled`.

Added by Epic 17: each user may make 20 workspace start, stop and restart
requests a minute in total, and 600 file and project writes a minute
(every non-GET route in the files and projects APIs; recovery points,
check runs and administrator routes are not limited). Over either limit the answer is 429
`RATE_LIMITED`, "Too many requests just now. Try again in a minute.",
with a `Retry-After` header; one warning is logged per user per window
and nothing is audited. All of these limits, and the preview cap in
section 24.7, count in fixed windows held in the API process. When no
database connection frees up within 5 seconds the API answers 503
`SERVICE_BUSY`; statements end after 30 seconds and idle transactions
after 60.

Added by Epic 14.2: an account that must change its password can use only
the change-password page. Every other API route answers 403
`PASSWORD_CHANGE_REQUIRED`, except `GET /auth/me`, `POST /me/password`,
`POST /auth/logout` and the routes that need no session (`/health`,
`/auth/*`, the LTI routes); WebSocket upgrades and the preview gateway
refuse the account too, and the web sends every page to
`/change-password`. Anyone with a Dex local password can change it from
Settings, Password (`POST /me/password`, CSRF-checked): the current
password is checked through Dex's gRPC `VerifyPassword`; the new one must
be at least 15 characters, counted as Unicode code points (NIST SP 800-63B revision 4 for a single
factor, no composition rules), at most 72 bytes (bcrypt's limit) and
different from the current one; it is stored in Dex as a bcrypt hash. A
wrong current password answers 403 `WRONG_PASSWORD` and counts against a
per-account limit of 10 in 10 minutes, after which the answer is 429
(per account, not per address, so a lab behind one address is not
blocked together; Todd's ruling of 2026-09-25). Each attempt is counted
before Dex is asked, so parallel requests cannot pass the limit, and is
given back when the password was not wrong. A
change clears the flag and ends the account's other sessions and preview
sessions; the current session stays. The route answers 404 without Dex's
gRPC API and 400 `NOT_LOCAL_PASSWORD` for an account that is not a Dex
local password.

On the forced change page the first field is labelled "Current or one-time
password", with a hint that a one-time password from an administrator goes
there; in Settings it stays "Current password" (Epic 25).

Added by Epic 50 (ADR 0064): emailed password reset and invitations.

- Account email is an administrator switch on the Settings tab, `settings.account_email_enabled`, off by default and audited as `settings.account_email_updated`. With it off, nothing below sends mail; setting SMTP (the mail server protocol) for alerts alone never emails students. Mail goes through the alert sender (ADR 0052): the SMTP settings in `notify.json`, through the egress proxy, with TLS required.
- An emailed link is `${PUBLIC_URL}/reset-password#<token>`, always built from `PUBLIC_URL`, never from the request's host. The token is 32 random bytes in base64url and sits in the URL fragment, so Caddy, the API logs and the Referer never see it; the page clears it from the address bar. Only its SHA-256 hash is stored, in `account_email_tokens`. A reset link lasts 30 minutes and an invitation link 7 days, and each works once. The completion route accepts either kind.
- Dex's sign-in page always shows "Forgot your password?", which opens `/forgot-password`. The reset request (CSRF-checked, no session) answers 202 with the same neutral text for every login, then looks up the account and sends in a detached task, so the answer and its timing never reveal whether an account exists. Logins are ASCII and matched exactly in lowercase. Mail goes only to the address Dex holds for that user. The install administrator never gets a reset link; `portikus reset-admin` stays its recovery.
- Limits: 5 reset requests an hour per client address (429); 3 an hour per account and 100 an hour for the site, both silent, where the site cap counts only real eligible accounts; 5 sends an hour per account that an administrator triggers; 20 wrong or expired tokens per 10 minutes per address at completion.
- Completing a link sets the password (the rules above), clears "must change password", ends every session, preview session and known-device cookie, and emails a confirmation. It starts no session and never counts as a passed second factor.
- A new link revokes only older links for the same account and purpose. Every credential or access change revokes all of an account's links: the holder's own password change, an administrator's password reset or second-factor reset, disable, enable, and an email change. A link whose mail failed to send is revoked at once, so no live link exists that nobody received, and older links for the account stay as they were; this holds for an administrator's send and for the self-service reset. The API deletes ended rows hourly.

Added by the 2026-12 security review (#2465, ADRs 0008, 0048, 0049 and 0064): one lifecycle for sessions, resets and invitations.

- A web session ends after 12 hours from sign-in, or after 30 minutes with no request from any open tab, whichever comes first. An open tab's normal background traffic counts as activity, so a student working in an open tab is never signed out for idleness: an open socket's session check, made every second, counts as a request, so a working tab's session stays alive (`last_seen_at` is written at most once a minute). Only closed or sleeping tabs time out, which covers a shared lab computer. The 30 minutes is the inactivity figure of NIST SP 800-63B (revision 3, authenticator assurance level 2), the same one behind the step-up window below.
- The session ID is replaced on sign-in, on passing any gate (second factor, forced password change, acceptable use) and on every step-up proof, and the old ID stops working.
- Any change to an account's password, second factor or email address cancels its outstanding reset links and ends its other sessions. A reset request never cancels a pending invitation, and repeated reset requests reuse a live link instead of sending new ones.
- Every one-time token (invitation, reset link, enrollment) is claimed atomically and works exactly once.
- If a reset completes in Portikus but fails in Dex, the account stays behind the password gate and the reset can be retried safely.

Added by the 2026-12 security review (#2414, ADRs 0026 and 0048): one step-up rule for a named list of sensitive actions. These actions require a second-factor proof made in the same session within the last 30 minutes:

- granting a staff role, inviting staff or re-enabling a staff account (whether the account is staff is read from its row, locked in the re-enable's own transaction, so a role change racing the re-enable cannot skip the proof, a key's alert or the undo record, #2761);
- resetting another user's password or second factor;
- replacing the backup key;
- changing sign-in, LMS, account-link or alert-channel settings, which includes changing or turning off an alert destination (#2473);
- creating, renewing or rotating an API key;
- changing how many months student data is kept (#2474, section 25.10);
- adding, renaming or removing your own second factor, or replacing your recovery codes, once the account has a factor (#2428, #2545). Removing a factor would weaken every later proof for the account, so a stolen signed-in session cannot do it without a fresh proof.

The window counts from the proof, not from activity, so a busy hijacked session cannot extend it, and a proof unlocks actions only in the session that made it. Two actions ask for their own proof every time, with no window: exporting the backup key, which unlocks every student's backups and is rare, and opening the root shell (section 20.3). Accounts without a Portikus second factor (SSO, LMS launch) are exempt and rely on their provider; this is an assumption of the rule. API keys and MCP are not affected: a key proved the factor when it was created, and staff changes made with a key raise an alert (section 20.4). The built-in assistant acts as the signed-in person, so its approval card for a listed action asks for the proof when the window has lapsed. The 30-minute window follows NIST SP 800-63B (revision 3), which at authenticator assurance level 2 requires a session to re-authenticate after 30 minutes of inactivity; one prompt covers a normal stretch of administrative work. Adding proof of upstream multi-factor for SSO staff was not chosen; revisit it if SSO staff are added.

Added by Epic 91: four incident actions also ask for their own proof every time, each with its own purpose: the audit export (`audit_export`), the audit retention hold (`audit_hold`), ending every session (`end_sessions`) and the staff-only switch (`staff_only`), both ways for the two switches (sections 20.1 and 24.11). Ending every session deletes every session but the caller's and revokes their preview sessions in one transaction; open sockets close at their next re-check, as for a disabled account. API keys are untouched, since a key is not a session; the Keys tab revokes them. A single sign-on provider's own session may sign people straight back in, so the incident runbook pairs it with staff only or account disables.


Added by Epic 83: how the rules above are built.

- A refusal for a missing or stale proof answers 403 with the code `STEP_UP_REQUIRED`, saying whether the action takes the 30-minute window or a proof every time; it is distinct from the sign-in gate's `SECOND_FACTOR_REQUIRED`. `GET /me/step-up` reports the window, and `POST /me/step-up` takes a code, a recovery code or a passkey. A route opts in through its entry in the route policy, and the API refuses to start if a route marked there is not covered by the check. Staff invitations, staff re-enables, an instructor row in an account import, an email change for a Dex account, a password-reset link sent by an administrator, a backup-key upload that replaces a key, turning emailed resets on or off, and changing the student data retention period are checked inside their routes. Adding, renaming or removing a second factor, or replacing recovery codes, once the account has a factor, takes the window too (a first enrolment owes none; removal still leaves at least one factor).
- A request whose session row has gone since the auth hook read it (signed out or replaced by a rotation while the request was in flight) is refused by the step-up check with 401 `UNAUTHORIZED`, never passed as though it owed nothing (#2757).
- The window is `sessions.second_factor_at`. The second-factor gate at sign-in counts as a proof; enrolling a further factor does not reset it. A proof for an every-time action is held in the API's memory for about 60 seconds and unlocks one use.
- The session ID changes in place, in the same statement that records a proof. Terminal and workspace sockets already open follow the new ID for their re-checks; assistant sockets opened under the old ID close with code 4417 and the web app reconnects with the new cookie, re-showing open approval cards. A request still in flight with the replaced cookie gets 401 without clearing the new cookie. The one exception is `POST /auth/logout`: a sign-out sent with a cookie a new ID replaced within the last 30 seconds ends the session at its newest ID (an older replaced cookie ends nothing), and a new ID and a sign-out of the same session run one after the other, so a sign-out never misses the session it raced. Its open sockets then close at their next re-check (#2760).
- The idle limit is a fixed 30 minutes; `sessions.last_seen_at` is written at most once a minute.
- A reset link records when its mail was sent. Only a sent link is reused; a request that finds a link still being sent answers at once without sending another. The address is read from Dex once, under a lock on the account, so an address change cannot race the issue of a link.

Added by the 2026-12 security review (#2423): every socket the API holds is tied to its session and the authority it was opened under (role, course membership, live-help grant). Logout, session expiry, account disable, role change, course removal and the end of live help close the affected sockets within 2 seconds, and a periodic re-check closes any the events missed. A helper's preview traffic (live help, instructors) always goes through the session-tracked bridge, which closes it within 2 seconds when that access ends. Changed by Epic 94 (#2728): the student's own preview traffic goes through the same relay, so their open streams also close within 2 seconds when their access ends, and are never cut while it holds. Cutting a student's own streams on a timer was rejected: development servers such as Vite reload the whole page when their socket drops, and the cut would protect the owner only from their own data (sections 14.4 and 24.7).

Added by Epic 84: how the socket rule is built. There is no separate revocation notifier. Every API socket re-checks its session and the authority it was opened under at least once a second, reading them fresh, so each listed event closes it within 2 seconds. A workspace socket records whether its holder owns the workspace; a non-owner's socket needs the administrator role at every check and at every heartbeat, and is closed with 4404 before the workspace is read for the next update, while the owner's own sockets stay open. The assistant socket runs the same caller check on a one-second timer and closes with 4401. A live-help helper's socket follows course membership, as its HTTP routes do, not the global role.

Added by the 2026-12 security review (#2507, ADR 0053): sign-in limits apply per account and per address; there is no site-wide password count. Clients sharing an address can slow each other's password sign-ins, but never affect an existing signed-in session or an LMS launch. Section 24.13 lists exactly which limits a known device and a passkey or recovery-code holder bypass. The public Dex endpoints (`/dex/callback`, `/dex/token`) count against the anonymous request budget, while Portikus's own server-to-server token exchange does not.

### 5.4 Multiple browser connections

A user may connect to the same workspace from multiple browser windows or devices.

All authorized connections must see the same underlying workspace.

Events originating in one connection must propagate to other active connections when relevant.

## 6. Workspace lifecycle

### 6.1 One workspace per student

P0 assigns one workspace to each authorized student.

A student's projects all live inside that workspace.

An administrator signs in to the administration page, not a workspace. An administrator gets a workspace only when they choose to open one from that page.

### 6.2 Provisioning

On first use, the platform must be able to provision a workspace from the current approved workspace image.

Provisioning must be fully automated.

The student must not need administrator intervention for routine provisioning.

Creating a workspace leaves it stopped until the owner connects or starts it.

### 6.3 Start behavior

If an authenticated user opens the platform and the assigned workspace is stopped:

1. the control plane requests workspace start through Incus;
2. the UI displays a clear connecting/starting state;
3. the control plane waits for workspace-agent health;
4. the browser reconnects to project/file/terminal services when ready.

If the workspace is stopped because the student stopped it by hand, the platform does not start it again on its own. The work area says the workspace is stopped and offers a button that starts it, which is the same request as the Start button in the workspace dialog. The platform never shows starting progress while no start has been requested.

Loading skeletons appear only while the workspace is connecting, starting or reopening tabs; a stopped or failed workspace shows a plain message in the side panes instead. If the workspace failed to start, the work area offers "Try again", which is the same start request, and "Workspace details", which opens the workspace dialog. The raw error message and code sit under a collapsed "Technical details".

If a start fails while the workspace should run, the worker retries it at most five times, waiting 10 seconds, 30 seconds, 1 minute, 2 minutes and then 5 minutes after each failure. The count is stored on the workspace row (`start_retries`), so a worker restart does not start it over. After the fifth failed retry the workspace stays in error with its message, and the worker logs one warning. The student's Start, Stop or Restart sets the count back to zero, and so does a successful start. A start from stopped is a first attempt and also sets it to zero, so a student's Start gives the workspace five more attempts: their own start counts as the first after the 10-second wait. Opening the workspace in the browser does not.

Target cold-start performance is defined in the non-functional requirements.

### 6.4 Disconnect grace period

Student process persistence is tied to active browser connections.

When the number of authenticated browser connections for a student workspace becomes zero:

1. start a configurable shutdown grace timer;
2. default grace period: **10 minutes**;
3. if any authorized browser reconnects before expiry, cancel shutdown;
4. if no browser reconnects, gracefully stop the workspace.

The system must not rely on browser `beforeunload` events to determine disconnect state.

Connection presence must be determined server-side using active WebSocket/session state and heartbeat/timeout behavior.

Added by Epic 76: a project zip download that is streaming counts as a connection. The API records it when the stream starts, refreshes it every 15 seconds like a socket, and drops it when the stream closes or fails, so the disconnect timer cannot stop a workspace in the middle of a large download. The download also counts as activity (below), so idle stop cannot either.

The grace period is an administrator setting, not a deployment constant. There is one platform-wide default and an optional override for each user; a user's override wins over the default. An administrator changes either value while the platform runs, and the change takes effect immediately, including for workspaces that are already disconnected and counting down. Shortening the value below the time a workspace has already been disconnected stops it on the next sweep.

A grace period of **0** disables the timer: the workspace keeps running until it is stopped by hand. This applies at both levels, so 0 as one user's override keeps that user's workspace up while everyone else's still stops.

Added by Epic 14.3 (ADR 0032): a second timer, **idle stop**, stops a running workspace after a stretch with no activity, whether or not a browser is connected, so an open, forgotten tab no longer keeps it running.

- Activity is something the workspace's owner did on purpose, never something an administrator did while looking at the workspace:
  - a key press, click or paste anywhere in the Portikus page, which covers typing in a terminal and the editor. The web app sends `{type: "activity"}` on the workspace socket at most once a minute;
  - a write through the API's file routes (save, delete, new folder, move);
  - a project zip download while it streams, written when it starts and on its 15-second refresh. Only the owner can download, and an open tab's own connection is not activity;
  - a page load in a preview that the person started: the preview authorization check sees `Sec-Fetch-Dest` of `document` or `iframe` together with `Sec-Fetch-User: ?1`. A new tab or the embedded Preview tab counts; a page reloading itself, a dev server's live reload, assets and fetches do not.
- Nothing else counts. Terminal output and frames are not inspected, because the browser's terminal answers some program queries on its own. The workspace agent reports nothing, because anything inside the workspace can make it say anything. So an unattended coding agent is stopped with its workspace like anything else.
- The API writes `workspaces.last_activity_at` at most once a minute per workspace and clears `idle_stop_at` in the same statement. The worker sets `last_activity_at` to the start time whenever it records a start, so a workspace never starts already idle.
- The idle time is an administrator setting, `settings.idle_stop_minutes`, default **60**, 0 (never) or 10 to 1440 minutes. Each workspace may override it with the key `idleStopMinutes` in `workspaces.guard_config` (section 19.4); the override wins, and 0 at either level turns idle stop off.
- In the reconcile sweep, a running workspace whose idle time is above 0 and whose `last_activity_at` plus the idle time has passed gets `idle_stop_at` set five minutes ahead. The five minutes is fixed. When `idle_stop_at` passes, the workspace is stopped by the usual stop path and `workspace.idle_stopped` is audited with `{idleMinutes}`.
- While `idle_stop_at` is set, the workspace view carries `idleStopAt` and the work area shows "Still working?" with the stop time and a **Keep working** button that takes focus and sends an activity message. Any other activity also answers it. If the workspace then stops while the tab is open, the stopped screen says it stopped after that many minutes without activity.
- A changed setting or override takes effect on the next sweep. Lowering the idle time below how long a workspace has already been idle shows the warning on the next sweep; it never stops the workspace at once. Raising it above how long a workspace has been idle withdraws a warning already shown.
- The grace period above is unchanged and runs beside idle stop; whichever fires first stops the workspace. A new connection still starts a stopped workspace.

Added by Epic 28 (issue #955): **Keep running until.** The owner can hold a running workspace up until a time, from the "Keep running" section of the workspace dialog, for example while a coding agent works overnight.

- While `workspaces.keep_running_until` is ahead, the worker arms neither the disconnect grace deadline nor the idle warning, and withdraws a warning already shown. When the hold ends, by time or by the student, both timers start from its end as if the student had just acted, so "Still working?" and its five-minute warning still come first. A hold does not lift resource guard limits.
- How far ahead a hold may reach is `settings.keep_running_max_hours` (default 12, 0 to 168; 0 turns holds off), overridden per workspace by `keepRunningMaxHours` in `workspaces.guard_config` (section 19.4). A lowered cap cuts existing holds to now plus the cap at the next sweep, or ends them at 0.
- Only the owner may set or end a hold (`PUT` and `DELETE /workspaces/:id/keep-running`); anyone else, administrators included, gets 404. The API refuses a time in the past or past now plus the cap (400), and any hold when the cap is 0 (409 `KEEP_RUNNING_OFF`). A requested end up to five minutes past the cap is taken as exactly now plus the cap, to absorb browser clock skew. The cap bounds how far ahead a hold reaches, not the total time held, so a student may renew a hold. Setting a hold counts as activity, and spends the same per-account lifecycle budget as start, stop and restart (section 24.13): over it, `PUT` answers 429 `RATE_LIMITED` and the dialog shows the answer as a lifecycle 429 shows. A `PUT` whose end equals the stored, still-running hold changes nothing: no write, no audit row and no "Still working?" answer. Ending a hold never counts against the budget, so a student who has spent it can still release the hold; ending when there is no hold writes nothing. The worker's cut and end updates recheck the row itself, so a student's concurrent end or shorter hold is not undone.
- Besides the hours choice, the dialog has an "Or until" clock-time input read in the student's timezone setting (the browser's when unset). A time not ahead of now means tomorrow. A clock time the zone skips on a daylight saving change moves past the gap, so the hold never ends earlier than asked. The browser checks the cap with the same `keepRunningRefusal` rule the API applies. The result is stored in the same `keep_running_until`; the API still takes only an absolute time.
- Audit: `workspace.keep_running_set` (`until`, `previousUntil`, or `reason: "cut_by_cap"` from the worker), `workspace.keep_running_ended` (`reason` `ended_early`, `expired` or `cut_by_cap`) and `settings.keep_running_updated`.
- The status bar shows "Kept running until {time}" in the student's timezone setting, with the date added when the end is six or more days ahead. The dialog's button names its result ("Keep running until …"), and "Don't keep running" ends a hold early. While a hold lasts, the admin workspace detail's guard summary says "Kept running by its owner until …".

As built (Epic 53): on the admin Settings tab the three values above are the "When workspaces stop" section: Disconnect grace (shown in minutes; the API still keeps seconds), Idle stop (minutes) and Longest keep running (hours), each with its unit after the box. They save together with **Save stop times**, which sends only the fields that changed (section 20.1). The per-workspace dialogs on the Users tab use the same labels and units.

### 6.5 Graceful stop

A stop should allow the workspace operating system and inner services a bounded period to shut down cleanly.

If graceful stop does not complete within the configured timeout, the platform may force-stop the workspace and must record the event.

A slow stop must not hold up other workspaces. The worker runs each stop in the background, so the next reconcile sweep starts other workspaces without waiting for it, and it leaves a workspace whose stop is still running in `stopping` rather than resolving it from the instance list. Every controller call the worker makes (creates, starts, stops and maintenance operations) runs in one background runner, at most one call per workspace at a time. Creates, starts and maintenance share a cap of 6 calls at once; stops sit outside the cap, so they never wait behind a slow rebuild (ADR 0034). Every call from the worker to the workspace controller has a time budget (a stop gets twice the stop timeout plus 25 seconds), and the controller bounds each Incus request at 30 seconds unless the caller sets its own limit; a call over its budget fails with `TIMEOUT`, and the controller stops its own work on that call once the budget runs out or the worker hangs up.

A stop succeeds when the instance reaches Stopped within the timeout. The controller decides from the instance's state, never from the text of an Incus error, so a stop that races another stop or a shutdown from inside still ends Stopped with no error. Its first state read tolerates any error except not-found, because for about a second of some shutdowns Incus answers the state read itself with HTTP 500 "Invalid PID -1" (Epic 22).

Stop on a workspace in error stops its instance if the instance still runs. The worker sees this in the instance list, moves the workspace to `stopping`, clears the error and stops it as usual. If the instance is already stopped or gone, the workspace stays in error. If that stop fails, the workspace goes back to error with the code `STOP_FAILED`, and the worker does not try again on its own; the student's next Stop clears the code and the worker tries once more.

A stop or restart confirmation opened while the workspace is changing state keeps its Confirm button disabled and says why, until the workspace settles. The Confirm button stays focusable (`aria-disabled`) and the reason is announced to screen readers.

### 6.6 Persistence contract

The following must persist across a complete student workspace stop/start:

- files;
- Git repositories;
- project directories;
- user dotfiles;
- user agent configuration intended to persist;
- Docker images;
- Docker containers;
- Docker volumes;
- browser layout metadata;
- project metadata;
- terminal metadata such as display name and last working directory;
- preview tab definitions;
- recovery points.

The following are **not** guaranteed to persist:

- shell processes;
- coding-agent processes;
- tmux processes after the outer workspace has stopped;
- development servers;
- open TCP connections;
- process memory;
- application runtime state that was not written to persistent storage.

### 6.7 Reconnection during grace period

If a browser reconnects before the workspace has been stopped:

- existing terminals remain attached or reattachable;
- running agents continue;
- running dev servers continue;
- preview tabs reconnect;
- no process restart should be required.

### 6.8 Reconnection after stop

After a complete stop/start:

- previously open file tabs may reopen;
- project layout must be reconstructed;
- prior terminal tabs may be shown as ended sessions with an option to create a new terminal;
- the last terminal working directory should be remembered when possible;
- previous preview tabs may be reconstructed but should display an inactive state until the relevant service is listening again;
- commands must never be replayed automatically.

### 6.9 Developer lifecycle

P2: a developer profile may use a different shutdown policy, including manual stop or substantially longer idle limits.

This must be a policy difference, not a separate runtime implementation.

## 7. Project management

### 7.1 Project location

All projects must resolve under:

```text
~/projects/<slug>
```

The platform must validate slugs and prevent path traversal.

### 7.2 Create project

P0 creation methods:

- **New project** — create a new project directory and initialize Git by default;
- **Clone repository** — clone a Git repository into a new project;
- **From template** — instantiate from a configured project template.

For a new project, `git init` should be the default behavior because source control is part of the standard Portikus workflow. The UI may allow an explicit opt-out when appropriate.

If Portikus opens an existing project that is not a Git repository, the UI must identify that state clearly and offer an **Initialize Git** action. Initialization must invoke real Git and must not create hidden commits. A new project initialised with Git starts with a default `.gitignore` covering secrets, dependency directories, build output and local databases; it is left untracked, and a project that already has one keeps it.

Every repository Portikus initializes starts on branch `main`
(`git init --initial-branch=main`); a clone keeps the branches it has.
Choosing the initial branch name is part of creating the repository, so it
does not conflict with §12.5.

Portikus keeps working files, such as pasted images, under `.portikus/` in
the project. Git ignores them with these lines, which keep
`.portikus/checks.json` and `.portikus/README.md` as project content:

```gitignore
.portikus/*
!.portikus/checks.json
!.portikus/README.md
```

A new project's default `.gitignore` carries them. A repository that
already has its own `.gitignore` (a clone, a template that ships one, or a
folder given Initialize Git) gets them in `.git/info/exclude` instead,
because the platform never edits a student's tracked files. A project
made before these lines existed gets them in `.git/info/exclude` the
first time the platform writes anything under `.portikus/`. A new project
and a new project from a template also get `.portikus/README.md`, which
explains checks (§18.1) to the student and to coding agents; an existing
README there is never overwritten.

When a repository is cloned, the dialog first suggests the folder name read
as a title (`ipeds-oracle` reads "Ipeds Oracle"). Unless the student types
their own name, the project then takes the name the repository gives
itself: the README's first Markdown heading with its formatting and emoji removed
(a heading that is only emoji is skipped),
else `displayName` or `name` in `package.json`, else `name` in
`pyproject.toml`, trimmed to the name limit. The folder keeps the slug of
the name the dialog sent, so only the displayed name changes.

Added by Epic 42 (ADR 0058): an instructor can place a starter project in
an LMS through LTI Deep Linking. The picker offers a configured template
(§7.6, `PROJECT_TEMPLATES`) or a public `https` repository, and a project
name. A student who launches that link lands on `/?starter=<id>`, and the
project is created only when no project with that slug exists; otherwise
the existing one opens, or the student is told it is archived. A starter
never overwrites a project or a folder.

Added by Epic 86 (ADR 0058, section 24.1): the picker checks before it
signs. The repository URL is parsed before the choice is accepted: it must
be `https` with no user name or password and a host the parser accepts,
and both the typed text and the parsed URL must pass the clone URL rule.
A failure is an editable error in the same picker, which stays usable,
and the parsed URL is what the link carries, names the project and the
audit row records; a signed starter link holding a bad URL is refused as
invalid. Just before taking the single-use handle and signing the
response, the route checks that the registration still exists and still
lists the request's deployment; if not, it answers 403 "This link can no
longer be added" with no signed response, no audit row, and the handle
unspent. The content item asks for a new window when the request accepts
`window`, else for `iframe` when accepted, else names no presentation;
the chosen presentation rides in the handle's prefix, and the row is
found by the hash of the whole handle.

Added by Epic 76: a clone, a template copy and a starter's first project run
as background operations (§7.3), so a slow clone cannot outlast a proxy's
response timeout. The starter route answers 200 at once for an existing
project, and 202 for a clone or copy; the same starter sent again while it
runs (a reload) joins the running operation. The starter is used up only once
the project exists, so a failed clone keeps it.

Opening a workspace (`/workspaces/$id` with no project chosen) opens the last
project opened in this browser, else the first. The browser keeps the last
project per workspace in `localStorage`; a remembered project that is no longer
active, or storage that is blocked, gives the first active project (the oldest).
With no active project it offers to create one.

### 7.3 Project operations

P0:

- rename;
- duplicate;
- download/export;
- archive;
- permanent delete, behind a confirmation that requires typing the project's
  slug.

Added by Epic 76: behind a proxy such as Cloudflare, a request that sends no
response headers for 100 seconds is cut off with error 524, so a slow project
operation never holds a request open. Creating a project by clone or
template, duplicating a project, restoring a recovery point (§15.8), making a
recovery point (§15.6) and the LTI starter (§7.2) answer 202 at once with an
operation record, and finish in the background. Every quick check
(ownership, slug, name taken, template, a pending operation) still answers
immediately with its usual status and code, and a new empty project still
answers 201. The control plane keeps the operation's id, kind, state and its
result or error in memory for each workspace, in the same slot that allows
only one long operation at a time, and keeps a finished record for five
minutes. The owner reads it with `GET /workspaces/:id/project-operation`,
answered `no-store`. The same request sent again while one runs joins the
running operation; a different slow request gets 409 `OPERATION_IN_PROGRESS`.
A create is the same when its name, source, clone URL or template, git
setting and name-from-repository setting match, and a duplicate when its project and new name match.
There is no migration. If the API restarts mid-job the record is gone, which
rests on the single-API-process assumption (ADR 0010), and the browser says
Portikus lost track of the request. The browser follows the operation, so a
dialog behaves as before, finds the operation again after a reload and, when
the dialog was closed part way, announces the outcome with an "Open project"
action, in the tab that started it. A status check that keeps failing makes
the browser say the outcome is unknown, never that the job failed. The create
and duplicate dialogs take one submit at a time. Permissions, audit rows and
the write rate limit are unchanged.

### 7.4 Archive semantics

Archiving a project must remove it from the default active-project list without silently destroying project data.

Exact archive storage strategy is implementation-defined but must be recoverable by an administrator in P0.

### 7.5 Project switching

Selecting a project in the left pane must change the center and right panes to that project's saved state.

Each project must maintain independent:

- selected center tab;
- open files;
- terminal tabs;
- split layout;
- preview tabs;
- file-tree expansion state where practical.

Added by Epic 48 (ADR 0063): one project open in two browsers stays in
step. The API announces each new layout version on the owner's
workspace socket, and the other browser loads it. When two browsers
conflict the server's layout wins and the losing browser's unsaved
layout change is dropped. A remote load waits while a drag is in
progress, keeps a pane whose file has unsaved text, and keeps this
browser's selected tab and split sizes; pane sizes stay per browser by
design. A terminal that appears in a later terminal list gets a tab on
screen but is not saved on its own. A late save's version is kept only if
its mount is still live and the store is still on the version it was
based on.

Each pane's zoom (section 13.1) is kept on the server in the student's
per-user settings, not in the browser, so it follows the student to any
browser or device. A terminal or chat is keyed by its project and
terminal id, a file by its project and path. Zoom steps are saved once
the student stops for half a second, a save still waiting when the tab
closes is sent as it closes, and a failed save keeps the zoom in that
tab. Once a project's saved layout and terminal list are both in,
the zooms of that project's panes no longer in the layout are dropped,
and closing a file drops its zoom; nothing is dropped before the stored
zooms have loaded. Each value is 50% to 300%, a request changes at most
500 panes, and at most 500 are kept per user, the least recently set
going first. The keys hold file paths, so they are never logged.

### 7.6 Project API and storage

A project is a durable control-plane row (§26) that mirrors a directory under
`~/projects`. The row owns the name, state, source, and saved layout; the
directory owns existence and Git status. The control plane never touches the
directory itself: every filesystem and Git operation runs in the workspace
agent behind the per-workspace bearer token of §23.5 (ADR 0010).

The slug names the directory and matches `^[a-z0-9][a-z0-9-]{0,62}$`. It is
derived from the project name, so the same rule fits a DNS label and cannot
contain a path separator. The agent opens `~/projects` as a directory handle
and refuses it unless it is a real directory, not a link, owned by the agent's
user; it then opens `<slug>` from that handle without following a link, which
is what enforces §7.1. Every later step of the operation starts from those held
handles (§24.6). Child processes are started directly, never through a shell.

Permanent delete. `DELETE /workspaces/:id/projects/:projectId` takes
`{slug}` and answers 400 `VALIDATION_FAILED` when it does not match the
project's slug, 409 `OPERATION_IN_PROGRESS` while another project operation
runs on the workspace, and 409 when the workspace is not running. It ends the
terminals that started inside the folder, removes the directory through the
agent, removes the project's recovery points, deletes the row, audits
`project.deleted` and answers 204. A directory that is already gone still
leaves the row to remove.

A project-scoped request may carry the header `x-portikus-directory-id` with
the directory identity the control plane expects, in the form a listing
reports. The agent compares it with the identity of the directory handle it
opened and answers `PROJECT_NOT_FOUND` when they differ; a request without the
header is served as before.

Every project-scoped route opens the project the same way: a name that is a plain file under `~/projects`, not a directory, is refused with `PROJECT_NOT_FOUND`.

The workspace agent exposes `GET /projects` (each entry is a slug, whether the
directory holds a Git repository, and the directory's own identity), `GET /projects/:slug`,
`POST /projects`, `POST /projects/:slug/rename`,
`POST /projects/:slug/duplicate`, `POST /projects/:slug/git-init`,
`DELETE /projects/:slug`, which removes the directory tree and answers 204,
and `GET /projects/:slug/archive`, which streams a zip.

The control plane exposes, under the authorization rules of §5.2 and for the
workspace owner only, `GET` and `POST /workspaces/:id/projects`,
`GET /workspaces/:id/projects/templates`,
`PATCH /workspaces/:id/projects/:projectId`, `DELETE
/workspaces/:id/projects/:projectId` (the permanent delete, below), and under
that project `POST .../duplicate`, `POST .../git-init`, `GET .../download`,
and `GET` and `PUT .../layout`. An administrator asking for a student's project gets a 404,
as with terminals. An operation that needs the directory requires a running
workspace; otherwise it is refused with 409.

Discovery and missing projects. The listing takes a `state` query of `active`
or `archived` and defaults to active. When the workspace is running, the
control plane asks the agent what is on disk and reconciles: a directory that
is a Git repository and has no row gets one, with `source = discovered` and a
name read from the directory: the words between hyphens and underscores,
each capitalised, so `project-name` reads `Project Name`; a row whose
directory is gone is returned with `missing:
true` and may only be archived. A directory that is not a Git repository is
ignored. Discovery never resurrects an archived slug, because that slug already
has a row. When the workspace is not running, rows are returned with the Git
and missing fields null.

Project budget and retention. One workspace holds at most 500 project rows,
active, archived and missing together. The limit is checked under a
per-workspace lock in the same transaction that inserts, for discovery and
for every explicit create (new, clone, template, duplicate). At the limit,
discovery adds no rows and the listing still answers; an explicit create
answers 409 `PROJECT_LIMIT` with a fixed message that says to delete
projects. A listing reads at most that many rows, a page at a time. Each
complete listing records when a row's directory was first seen gone
(`missing_since`) and clears it when the directory returns. A `discovered` row
missing for 30 days is deleted at the next listing, a bounded batch at a time,
only if it has no recovery points, no shares (open or ended), no check runs,
no live help sessions, no saved layout and no terminals. Every other row is
kept; rows the student made, cloned or copied from a template are never
deleted this way.

Renamed directories. A directory carries an identity of its own, independent
of its name: its inode number together with its creation time in
nanoseconds, both of which `mv` preserves. The inode alone is not enough,
because a filesystem hands a freed inode straight back: a folder deleted and
made again at the same name often gets the old number, and must not inherit
the old project's shares or owner operations. Where the filesystem records
no creation time the time reads as 0 and the identity falls back to the
inode. The agent reports the identity with each listing, checks it on the
held directory handle of every request that names one, and the control
plane stores it on the project row. A row stored before the creation time
was part of the identity holds the inode alone; it still matches a
directory with that inode, and the next listing rewrites it to the full
identity. Before discovery,
each listing does two things: it records the identity of any directory a row
already names, and it moves a row whose directory is gone to whichever
directory now carries that row's identity. So a project a student renames with
`mv` in a shell keeps its id, its open tabs, and its layout, and its
terminals' recorded working directories move with it. Its display name is read
from the new directory name the same way discovery reads one, because the
folder is the project: renaming the folder renames the project. A copy, or a restore from
a recovery archive, has a different identity and is honestly a new project. A
directory whose identity belongs to no row is discovered under the existing
rule: only if it is a Git repository.

A replaced directory. A row whose recorded identity differs from the
directory now at its slug, and that no listed directory carrying its own
identity can take back, is returned with `missing: true` and gets
`missing_since` like any missing row: the directory at that slug is a
different project, even under the same name. While the old row holds the
slug, the replacement is not discovered, because a slug names one row; once
the student deletes the old row, which leaves the replacement in place, the
next listing discovers it under the rule above. The control plane sends the
row's recorded identity in `x-portikus-directory-id` with every agent call
for that project: the owner's file, Git, checks, archive, rename, duplicate,
Git init and delete calls, a recovery restore and the safety point taken
before it, and every shared read (§5.2), so neither the owner
nor an instructor holding the old project's share reaches the replacement. A
row with no identity recorded yet is served as before until a listing records
one.

Rename changes the name, the slug, and the directory together. A row with no
recorded directory identity first gets one from the agent's listing, so a
failure between the folder move and the row update is healed by the next
listing. The agent moves
the directory and refuses if the target already exists; the control plane
rewrites the working-directory prefix of that project's terminal rows in the
same transaction. Running shells are unaffected, because a process's working
directory follows the inode.

Archive is a state flag on the row plus an archive timestamp, and it writes an
audit event. The directory is left in place, which is how §7.4 recoverability
is met. Unarchiving is a change of the same field back to active.

Download is a zip named `<slug>.zip`. Since Epic 76 the agent walks the tree
itself and streams the zip from its first byte, with no temporary file, so
the first byte never waits behind a proxy's 100-second limit on a large
project. A symbolic link is stored as a link and never followed, inside or
outside the project. A file or link that vanishes during the walk, an
unreadable folder, a socket, a FIFO, a device, and a name with a backslash or
a drive letter are left out. Any other failure, or the browser giving up,
destroys the stream, so the browser sees a failed download and never a short
zip that looks complete. The control plane pipes the bytes through with a
fixed filename taken from the slug, and counts the stream as a browser
connection while it runs (§6.4). There is no size cap in P0.

Templates are configuration: one control-plane setting, `PROJECT_TEMPLATES`,
of the form `name=url,name=url`, empty by default, and the template option is
hidden when it is empty. Instantiating a template clones it, removes `.git`,
and runs `git init`. The platform never runs `git commit` (§12.5).

A clone URL must be `https`, `http`, `ssh`, or the `user@host:path` form.
Anything else, including `file://`, Git's `ext::` transport, a URL with
whitespace or control characters, and anything starting with a hyphen, is
refused by both the control plane and the agent. A clone runs as a
background operation (§7.3), so the request answers 202, with
`GIT_TERMINAL_PROMPT=0`, and is abandoned after five minutes; it
writes into a temporary directory that is renamed on success and removed on
failure, so a failed clone leaves nothing behind.

A URL that carries credentials is refused by the same rule: any user name
on `http` or `https`, a user name with a password on `ssh`, and a query or
fragment on any form. A bare `git@` on `ssh` and the `user@host:path` form
stay allowed. A failed clone, template or `git init` answers one of a few
fixed codes, sorted by the agent from Git's output: a sign-in is needed, no
repository is at the address, the address cannot be reached, Git timed
out, Git printed too much, the home folder is full (`STORAGE_FULL`), or
another failure. The control plane turns each into a fixed sentence for
the student. Git's own text is never logged, returned or shown, because it
can echo a URL or a credential helper's output (§24.8).

The saved layout of §7.5 is one JSON document per project:

```json
{"tabs": [{"id": "…", "root": {"type": "leaf", "terminalId": "…"}}]}
```

A node is either a leaf naming one terminal or a split with a direction of
`row` or `column`, one size per child, and at least two children. A node may
also be a file (`{"type":"file","path":…}`), alone in its tab or inside a
split beside terminals and other files; a preview is always a whole tab. A
path appears at most once in a layout. A tab whose only pane is a file has
the id `file:<path>`, and a split that collapses to one file takes that id
back. The tree is checked for depth before the schema recurses, so a layout
nested thousands deep is a 400, not a stack overflow. The browser
owns this document and writes it back, at most once a second. Each
project's layout has a version (`projects.layout_version`, migration
0048): GET returns it as `ETag: "<n>"`, on a 204 too, and PUT needs a
matching `If-Match`; a missing or stale one gets 412 `LAYOUT_CHANGED` and
the browser loads the server's layout. The version travels in the ETag,
and the layout read sends `Cache-Control: private, no-store, no-transform`,
as the file routes do, so neither Caddy nor a proxy in front of it
compresses the read or rewrites the tag (ADR 0063). The browser still reads
the number when a `-<encoding>` suffix is present. The write is one update guarded by the version, which it
increments. After a save the API sends
`{"type":"layout","projectId","version"}` to the owner's workspace
sockets only, never an administrator's, and a newly opened owner socket
gets each project's current version. A layout loaded from another browser
is never written back unless the user then changes something here. Before it is used the browser reconciles it against the terminal list:
a terminal with no leaf is added as a new tab, and a leaf whose terminal no
longer exists is removed, so a saved layout can never point at a terminal that
is gone. Ended terminals keep their leaf (§9.7). The selected tab and the pane
widths are browser-local, not part of this document. One user's saved layouts
together may hold at most 8 MiB; a save past that is refused with 413
`LAYOUT_LIMIT`, and the browser shows the server's message once as a toast.

## 8. Main browser interface

### 8.1 Three-pane layout

The primary desktop interface must have:

1. **Left pane:** project navigation;
2. **Center pane:** tabbed work area;
3. **Right pane:** project file tree.

Responsive behavior may collapse panes on narrow displays, but desktop browser use is the P0 optimization target. As built (Epic 58.2), below 56rem the work area fills the screen, and the project list and the right pane become slide-over drawers, opened from a pane bar along the foot of the screen. The bar has three buttons: Projects and Files open their drawers, and Work closes any drawer to show the work area. A drawer is a modal dialog: it keeps focus inside, closes on Escape, a tap outside, its close button, or choosing a project or opening a file, and returns focus to the button that opened it. The shell behind it is hidden with `aria-hidden`, not `inert`, so live regions stay heard and toasts and dialogs stay reachable (ADR 0047). Closing returns focus to the opener, or to the pane's selected tab when the opener is hidden after widening; code that moves focus behind an open drawer closes it. At 56rem and wider the three panes sit side by side; see DESIGN.md section 9.

### 8.2 Left pane

The left pane must provide:

- active project list;
- archived-project access or entry point;
- project creation;
- clear selected-project state;
- project context actions.

Added by Epic 59: under each project's row, the pane lists the project's agent tabs that have reported a state, each with its tab's name, a state mark, and the state with how long it has held ("Working 4m"). A tab gets its row after its first hook, not before. Under each agent are its subagents, with description, type and state; finished ones drop off when the next turn starts. Every row is a link to its tab; a subagent's row in a chat tab opens its chat at the Agent call's tool row and opens the subagent's own conversation in a panel there (section 10.8); closing the panel leaves the keyboard on that tool row. Following a chat's own row closes any subagent panel open in it, and the keyboard stays on the row. One disclosure per project shows or hides the rows; it starts open and is remembered for the page's life only. The rows are a list of links, not a tree, and are not announced as they change (section 25.8).

Added by Epic 62: a Claude Code (GUI) chat's row shows its conversation title under its name, taken from Claude Code's session (the student's own title from `/rename`, else Claude Code's summary). Once the chat has a title, a pencil beside the row edits it in place: Enter saves, Escape or leaving the field cancels (leaving does not move focus); a chat with no title has no pencil, because Claude Code cannot rename a session it has not written yet. A Claude Code (TUI) tab's row keeps its tab name and has no pencil and no title. A subagent row's summary is the description its Agent call gave.

### 8.3 Center pane

Supported P0 tab types:

- terminal;
- file editor/viewer;
- diff/change review;
- Markdown editor/preview;
- application preview.

Tabs must be closable and reorderable.

Tab strip sizing. Every tab in a strip is the same width, whatever its label.
Tabs share the available width equally up to a maximum of 220 pixels, and the
label is truncated with a fade at its right edge rather than an ellipsis. When
the strip runs out of room, every tab shrinks together down to a floor width at
which the label is gone and only the kind icon and the close control remain.
Past that floor the strip scrolls sideways: the mouse wheel over the strip
scrolls it, a tab that becomes selected is scrolled into view, and fade edges
show that there are more tabs on either side. The close control is visible on
every tab at every width; on a tab with unsaved changes an unsaved dot takes its
place and turns back into the close control on hover or focus. There is no cap
on how many tabs a project may have open; memory is the only limit.

Closing the selected tab selects the tab that was selected most recently before
it, the way a web browser does. When no earlier selection is still open, the tab
to the left takes over, or the tab to the right when the closed tab was the
leftmost one. Closing a tab that is not selected does not change the selection.
This selection history lasts only as long as the workspace is open in the
browser; it is not saved.

Terminal panes must additionally support splitting. A file pane can join a
terminal's split, by dragging its name onto a pane's edge or through its
actions menu's "Move into"; resting a drag on a tab opens that tab. A tab
shows the unsaved dot when any file in it has unsaved edits, and closing a
tab that holds unsaved edits asks first. Closing a single file pane from its
menu asks the same way, and Cancel keeps the pane and its text. A file whose
save failed or conflicted still counts as unsaved.

A file pane has one header line, alone in its tab or in a split. The name, which is the drag handle, is at the start, followed by its parent folder in muted text. The save state and the view buttons come next, then the microphone (§25.10), and the actions menu is at the end. An image, a PDF, or a file that cannot be edited has no view buttons, and it shows itself even when its diff is asked for. The whole bar drags the pane, as a terminal's bar does, except its buttons, fields and menus and the folder path, which a student can select and copy. The editor's zoom buttons are at least 24 px by 24 px however long the name is (§25.8). Added by Epic 40.

When a project has no tabs open, the centre pane says "No terminals open" and
offers three buttons: "Open a terminal" (primary), and "Claude Code" and
"Codex", which each open that agent's chat tab. The tab strip's "+" button,
labelled "New tab", holds the rest (the terminal versions of both agents,
previews). The two agent buttons are named "Claude Code chat" and "Codex chat"
for a screen reader, though only the agent's name shows. The buttons tab in that
order, and while a tab is being made all three are off, so pressing Enter twice
opens one tab; they come back if it fails.

Added by Epic 58 (ADR 0069): "New tab" offers "Claude Code (GUI)", a chat tab, beside "Claude Code (TUI)", the existing terminal launcher under its new name. The Traditional course profile hides both (section 8.7). Tabs and pane headers read "Claude Code (GUI)" or "Claude Code (TUI)", never "Terminal N", for an agent. The chat view follows new content while the student is at the end and shows "Jump to latest" after they scroll up; a changed effort or permission mode is shown in bold, and the bypass warning has a reserved line so the composer does not jump. An ended chat tab offers "New chat" first, then "Resume chat" (with a note that it reloads the earlier conversation and uses more of the plan), then "New terminal here". "New chat" starts a fresh chat in the ended tab's place and keeps the ended record.

Added by Epic 58.1: each tool call in a chat is one light line with no box: an icon for the kind of tool and a plain sentence, such as "Read useDashboardQuery.ts", "Ran pnpm vitest run", "Edited useDashboardQuery.ts +1 −3" or "Searched for useDashboardQuery". A finished call shows no state word; a running one says what it is doing ("Running pnpm test") beside a spinner, and a failed or stopped one names its action ("Run pnpm test") and shows its state. An opened row gives a file's full path, leaves out a one-line command the row already shows, and says nothing about output under an edit or a write. A new chat lists three starter prompts under its privacy sentence; a click puts one in an empty message box to edit and never sends it, and never replaces a draft already typed. "Jump to latest" is a round down-chevron button at the right of a strip of its own below the conversation, so it never covers a message, with a dot when something new arrived while the student was reading back.

Added by Epic 62: a background Agent call shows "Started in the background" with the subagent's state (as in section 8.2) and its prompt; the text Claude Code returns for the model is never shown, and an Agent card has no Raw input or Raw output disclosure. A foreground subagent's card shows its final reply, and a failed Agent call shows its error text. Every Agent card, foreground or background, offers "Show its conversation" (not one that failed before a subagent started), which opens the subagent's conversation read-only in a card floating over the chat's dimmed log, inset from the pane's edges and at most 48rem wide. A subagent it started opens in the same panel with Back. The panel says Claude Code cannot message a subagent and to ask Claude in the chat to pass a message on.

Added by Epic 58.2: two or more tool calls in a row, with no text between them, sit under one native disclosure that names the count and the tools used (or the running step, and any failures); each call keeps its own row inside. The "Claude" byline shows once per run of Claude's work, reloaded history included. The polite announcement still says only "Claude is working".

### 8.4 Right pane

The right pane contains the selected project's file tree and Git decorations.

### 8.5 Toasts and notifications

Every toast goes away on its own: neutral and success toasts after 5
seconds, warnings and errors after 10. The timer pauses while the
pointer or keyboard focus is on the toast, and the close button stays.
A toast that carries an action the user must answer, such as replacing
a file that already exists, stays until it is answered.

Archiving a project is reversible, so its menu item and confirmation are
neutral (primary button, no red), and it ends with a success toast
"<name> archived" that says where to find it. Duplicating ends with a
success toast "<new name> created". Renaming shows no toast.
The shared confirmation dialog is destructive (danger button, red) by
default and has a neutral form for reversible actions such as archiving.

Every toast shown is also recorded as a notification with its tone,
title, body text, time, and whether it has been read. Notifications are
stored on the server (ADR 0033) in a `notifications` table, so they
follow the user to any browser. Each user keeps at most 200 and none
older than 90 days; the API trims as it records and the worker prunes
hourly. A kept notice (one that stays until its holder sees it, such as a
credential reset, section 24.13) is never removed by either limit or by
`DELETE /me/notifications`; kept notices have their own cap of 50 per user,
and the oldest go first. The routes act only on the signed-in user's own rows:
`GET /me/notifications` (newest first, paged, with the unread count),
`POST /me/notifications` (record one), `PATCH /me/notifications/:id`
(mark one read), `POST /me/notifications/read-all`, and
`DELETE /me/notifications` (clear). Added by Epic 87 (section 24.1): the create and
mark-read bodies are strict, so an unknown field gets 400 before any write,
read-all and clear accept only an empty body or `{}`, and the form-body
parser refuses a `__proto__` field as the JSON parser does. The title is capped at 200
characters and the body at 2,000, and recording is limited to 30 per
user per minute. Titles and bodies are never logged, because they can
name files and projects. If recording fails, the toast still shows, and
the failure is neither retried nor reported.

Added by Epic 56 (ADR 0068): the toasts that say a coding agent finished or
needs input are not recorded, because they are frequent and say nothing the
tab marks do not. The warning that a plan limit is at 85 percent is rare and
is recorded. Every agent alert toast, finished or needs input, stays until
the student views that terminal, dismisses it, or a newer alert for the same
terminal replaces it; it never times out. Several waiting agents give several
toasts, which fit a 360 px screen. An agent toast goes when its terminal leaves the agent list, because a closed terminal can never be viewed. The toast stack sits in the bottom-right corner and steps up above a focused control it would cover, such as a chat composer's buttons, so a toast never hides the focus (WCAG 2.2 SC 2.4.11). The offer to turn on desktop notifications
also stays until answered. The per-user `agentNotifications` setting (`ask`, `on` or `off`,
default `ask`) decides whether an agent alert also becomes an operating-system
notification. Choosing On saves the choice and never asks the browser; an
"Allow in this browser" button in Settings > Preferences, or "Turn on desktop
notifications" in the first alert toast while the setting is `ask`, is the only
place the browser permission is asked, and only from a click. The notification
fires only when the page is hidden or unfocused. Its text is the agent and
the state ("Claude Code needs your input") and never a project, terminal or
file name, because lab computers are shared.

The unread count is its own button in the top bar, right after the account
button, in the accent colour: "9+" above nine and hidden at zero, named
"Notifications, 3 unread notifications", and it opens the Notifications
dialog. The account button's accessible name includes the count too
("…, 3 unread notifications"), and the menu's "Notifications" item shows
the count after its label (Epic 25). The browser polls the count every
30 seconds and again when the window regains focus, so a read on one
device clears the badge on another. A "Notifications" item in the
account menu, or the unread-count button, opens the Notifications dialog:
newest first, each with its tone icon, title, body and relative time,
unread ones marked. The user can mark one read, mark all read, or clear
the list. Opening the dialog marks nothing read by itself.

### 8.6 Help in the product

Added by Epic 25. The account menu has a Help item that opens, in a new
tab, `/admin/help` from an admin page and `/help` everywhere else. Help is
two pages of plain sentences, each with a table of contents. "Using your
workspace" at `/help` holds the student part for everyone and the
instructor part for instructors, administrators and anyone who teaches a
course. "For administrators" at `/admin/help` holds the administrator
part, shown inside the admin page beside its rail and guarded like every
admin route. Each page links to the other. The text holds nothing secret.
Admin tab intros link to `/admin/help#admin-…`. The text
lives in `apps/web/src/help/content` (one file per part), and every topic
has a stable anchor such as `/help#student-keyboard`. Opening `/help#topic`
scrolls to that heading and moves focus to it; a malformed anchor is
ignored.

Two components explain the product where it is used (placement rules in
`design/system/README.md`, "Help in the product"):

- **PageIntro**: one or two sentences under a page's heading on what the
  page is for, in a native `details` whose summary reads "About {page}".
  It is open until the person closes it, the browser remembers that per
  page, and it may link to the matching Help section. A page may instead
  give it a one-line lead, always shown above the disclosure; such an
  intro starts closed, as the admin sections' intros do. Once per page, and
  only where the heading does not already say it.
- **Toggletip**: a small help button named "About {subject}" that shows
  one to three sentences when clicked or pressed, never on hover. It sits
  beside a field's label, after the text of a table header, beside a
  section heading, or beside a button; never inside a sentence, never
  holding a link or control, and never more than one per control.
  Keyboard behaviour is in section 25.8.

### 8.7 Course profile

Added by Epic 52 (ADR 0066). A course (an LTI course, section 5.2) has a profile that decides how much of the interface its students see. There are two, and nothing in between:

- **Agentic**: the whole interface. This is the default.
- **Traditional**: hides the Claude Code and Codex launchers, the Docker controls and the system rows in the Running pane.

**What Traditional hides.**

- The Claude Code and Codex entries in the tab strip's "New tab" menu, and the "Claude Code" and "Codex" buttons of the empty centre pane (section 8.3), which then offers only "Open a terminal".
- The Docker section of the workspace dialog.
- The system rows of the Running pane and the toggle that shows them.

The "Reset Docker" action stays on the storage-full error screen, because it is a way out of a stuck workspace.

**It hides and never blocks.** The workspace image, the egress rules and every API are the same in both profiles. A student who types a command in a terminal can still run it. The profile is a choice of interface, not a security control, and no server route checks it. Code help (section 13.6) is on in both profiles.

**Which profile a person gets.**

- The profile is stored on the LTI course (`lti_contexts.profile`, migration 0050).
- Only a user's student memberships decide it. A student in several courses gets the fullest profile among them, so Agentic wins over Traditional.
- A user in no course as a student sees the whole interface (Agentic). An instructor or administrator always sees Agentic.
- `GET /me/settings` carries the result as the read-only `courseProfile`, as it does `voiceInputEnabled` (section 25.10). The page reads it on load and when the window regains focus, so a change takes effect at the next page load or window focus, not mid-session.

**Who sets it.**

- The course's instructor, on the Course page, with `PUT /courses/:courseId/profile`. The API checks that the caller teaches that course. This is the first write an instructor can make on the Course page.
- An administrator, in a Courses group on the admin Sign-in tab beside the LMS group, with `PUT /admin/courses/:courseId/profile`. `GET /admin/courses` lists the courses and their profiles.
- Both routes call the same function. `GET /courses` includes each course's profile.
- Each change is audited in the same transaction as `course.profile_changed` with `{from, to}` (section 24.11).

## 9. Terminal functionality

### 9.1 Terminal implementation

The browser terminal should use xterm.js or an equivalent terminal emulator.

The server must create actual PTYs inside the user's workspace.

The terminal's line height is 1.1. Each terminal zooms on its own (section 13.1).

Added by Epic 63: every terminal view (terminal panes, the administrator's root shell, the live-help helper view and a check's output) draws with WebGL where the browser has it, so box and block characters fill their cells and vertical lines show no gaps at line height 1.1. A browser without WebGL2, or a terminal whose WebGL context is lost (a browser keeps about 16 live contexts per page and drops the oldest), falls back to the DOM renderer without a log and without retrying (STACK.md section 34).

Added by Epic 77: xterm.js 6 leaves a Space keydown uncancelled, so Safari on an iPad with a hardware keyboard scrolled the page and typed nothing. The terminal's key handler claims a plain Space (Shift allowed; no Ctrl, Alt or Meta; not composing): it cancels the keydown, sends one space and drops the matching keypress. Ctrl+Space still sends NUL, and a Space during IME composition is left to the input method. The terminal keeps focus.

### 9.2 Terminal persistence during browser disconnect

Within the disconnect grace period (10 minutes by default; an administrator sets it, and may set it for one person, section 6.4), terminal processes must continue even when no browser is attached.

A server-side PTY/session mechanism such as tmux is recommended.

The browser WebSocket must not itself own the lifetime of the shell process.

Added by Epic 76: a proxy such as Cloudflare closes a WebSocket that is idle for about 100 seconds. The API therefore sends a WebSocket ping every 30 seconds on every socket it accepts from a browser (workspace, terminals, project events, chat, assistant, live help, root shell, checks and language servers), and terminates a socket that answers two pings in a row with no pong; the browser's reconnect takes over. It never pings a socket that is not open. Sockets between the API and a workspace agent do not cross the proxy and are left alone.

### 9.3 Multiple terminals

Users must be able to:

- create a new terminal;
- create multiple terminal tabs;
- split a terminal area horizontally;
- split a terminal area vertically;
- resize splits;
- rearrange terminal panes/tabs;
- close a terminal.

A file row dragged from the file tree onto a pane's edge opens that file in a split on that edge, or moves its pane there when it is already open. Folders do not drop on panes. The keyboard alternative is the pane's Move into menu. A file pane keeps the view it shows (editor, diff, or picture/table) when it is moved, for the session.

A shell that exits, whether by `exit`, Ctrl+D, or any other route, closes its
terminal and removes its pane, and closes the tab when it was the last pane in
it. This is the same outcome as the explicit close action.

### 9.4 Working directory

A new terminal created from a project context should default to that project's directory unless the user explicitly chooses otherwise.

### 9.5 Multi-client behavior

Multiple connected browsers may attach to the same logical terminal where technically practical.

Input/output behavior must be deterministic and must not create separate hidden processes for what appears to be one terminal.

### 9.6 Terminal metadata

The platform should persist:

- terminal display name;
- project association, as the identifier of the project the terminal belongs
  to (§7.6);
- last known working directory where practical;
- center-layout location.

The process itself is not persisted across full workspace stop.

Pasting an image into a terminal (Epic 9.2) writes it through the ordinary
project upload, under its limits and owner check, to
`.portikus/pastes/<timestamp>.png` (or `.jpeg`) in the terminal's own
project. The terminal then receives the file's absolute path and a trailing
space, never a newline, so the paste cannot run a command. Image bytes are
never logged. Pastes older than 7 days are removed on the next paste in that
project (#885).

Added by Epic 56 (ADR 0068): dropping a file on a terminal types its path the
same way, with a trailing space and never a newline. A file dragged from the
desktop is saved through the same upload route to
`.portikus/pastes/<stamp>/<name>`, and the whole drop is refused, with a toast
and nothing saved, if any name holds a control character or any file is over
the upload limit. Files in the stamp folders are removed after 7 days with the
pastes, and an empty stamp folder after that; symlinks and nested folders are
never followed. A file dragged from the file tree onto the middle of a pane
types its absolute path without saving anything; the edges still split the
pane. A tree drop counts only while the page's own tree drag is in progress,
so content dragged in from another page or window is ignored. A path is typed
bare when it uses only `A-Z a-z 0-9 . _ / @ % + = : , -`, is otherwise
single-quoted, and is refused when it holds any code from 0 to 31, 127 or 128
to 159. "Copy path" in the file tree's row menu (right-click or Shift+F10)
copies the same quoted text, joined by spaces for a selection, so a student
can reach it without dragging.

### 9.7 Session model and wire protocol

Each terminal is one tmux session inside the workspace, named
`pk-<terminalId>` and created with `window-size latest`. Every browser
attachment is its own PTY running `tmux attach-session` against that
session, so tmux owns the shell and the WebSocket does not. Several
attachments to one terminal are a shared tmux attach and must not create a
second process. A full workspace stop ends the container and therefore the
tmux sessions with it.

When two browsers show one terminal, its size is the size of the browser
in use. A browser sends a terminal size only while that terminal is visible
and its pane has a measured box, never from a hidden, zero-size or
collapsed pane, and a new attachment does not size the window
(`-f ignore-size`) until its browser has sent such a size. Focusing,
clicking or typing in a terminal makes that browser's size win at once:
the browser sends its size again and the agent makes that attachment
tmux's latest client. A claim that would change nothing, because the
attachment already holds the size or is the only one, runs no tmux command,
so a screen reader hears no repaint. A size the browser sends while the
attachment is still capturing its history is applied once the capture ends,
and the attachment counts as sized only once its claim has succeeded. The
area outside a smaller window is filled with spaces (`fill-character`), not
dots.

The tmux server listens on a private socket named `portikus`
(`/tmp/tmux-<uid>/portikus`, in tmux's own mode-0700 directory) and is
started with `-f /dev/null`, so a student's `~/.tmux.conf` is never read;
the agent sets every option it needs on each `new-session`. On images that
run tmux in its own unit (`TMUX_EXTERNAL_SERVER=true`), the agent passes
`-N` and never starts a server: a missing server is `TMUX_FAILED` saying the
terminal service restarts within seconds. Every tmux call is killed after 5
seconds and reported as `TMUX_FAILED`; only tmux's own "no such session"
or "no server" answers count as a missing session, and a `new-session`
whose later setup fails is killed rather than left behind. An ordinary terminal starts in the
agent's `portikus-shell` wrapper, which unsets `TMUX` and `TMUX_PANE` (so a
`tmux` typed in a pane is the student's own server) and, when the login
shell exits within a second, prints "Your shell settings (~/.bashrc or
~/.profile) made the shell exit, so this terminal started a plain shell.
Fix the file, then open a new terminal." and starts
`bash --noprofile --norc` once. Closing a terminal stops the pane's whole
process tree, its descendants and every process in its session, with
`SIGTERM`, then `SIGKILL` after 3 seconds to whatever is left, including
anything that joined the session meanwhile; a zombie counts as gone, and a
root whose start time no longer matches is left alone. Each terminal is
started with `PORTIKUS_TERMINAL=<session>` in its environment, and closing
it also stops every process of the student carrying that entry, so a
program that left the session with `setsid` or `nohup`, or a tmux or
ssh-agent a student started inside the terminal, ends with it. A program
that clears its own environment, or double-forks and clears it, escapes;
only a control group per terminal would close that.

Added by Epic 56 (ADR 0068): a coding agent's state is not read from the
terminal socket, which stays a byte pipe. The workspace agent keeps the state
board and sends it to the API on its listening socket, and the API sends it to
the workspace owner's workspace socket only (§10.8).

Terminal metadata (§9.6, §26) is a durable control-plane row holding at
least the terminal ID, its workspace, display name, working directory,
layout position, creation time, and the time it ended. The control plane
marks a terminal ended when its workspace begins stopping; closing a
terminal deliberately deletes its row instead. An ended terminal is shown
as ended with an action to create a new one, and a listing returns every
open terminal plus the 20 most recently ended ones. The worker deletes
an ended row 30 days after it ended. On attach the agent
replays the pane's recent history from tmux, up to the capture limit, into
the browser's scrollback, so a reload shows earlier output above the
prompt; the platform still stores no terminal output anywhere. tmux does
not pass `clear`'s erase-scrollback on, so when a pane's history drops to
nothing the agent sends `{"type":"clear"}` and the browser drops its own
scrollback (issue #882). The agent also reads a copy of each pane's
output through tmux's `pipe-pane -O` into a FIFO in its runtime directory,
scans it for the erase-scrollback sequence, and sends the clear at once, so
`clear && npm test` clears too; the bytes are dropped after the scan and
never logged. The pipe starts when a terminal is created and when the agent
starts with terminals already running. The half-second poll remains for a
pane whose pipe was replaced. The browser draws tmux's redraw, so a line
printed in the same instant as the clear may land either side of the wipe.
Growing the pane taller can pull the whole history back onto
the screen, which also sends a clear.

The browser connects to the control plane at
`/workspaces/:id/terminals/:terminalId/ws`, and the control plane connects
to the workspace agent at `/terminals/:terminalId/attach`. The two
connections carry identical frames so that the control plane can forward
bytes without interpreting them:

- client to server, text frames: `{"type":"input","data":"…"}` and
  `{"type":"resize","cols":N,"rows":N}`;
- server to client, binary frames: raw PTY output;
- server to client, text frames: `{"type":"exit"}` and
  `{"type":"error","code":"…"}`, plus the `cwd`, `screen`, `clear` and
  `agent` frames described in this section and section 22.5.

Limits, enforced by the server:

- at most 20 terminals per workspace. The cap stops a runaway client from
  creating terminals without end; it is not the resource limit, which is
  the container's CPU, memory and process limits. A refused create shows
  the user a toast naming the limit. Parallel creates are serialized per
  workspace, so they cannot pass the cap together;
- at most 4 simultaneous attachments per terminal;
- at most 64 KiB of data in one input frame, and at most 1 MiB in any
  frame the browser sends;
- the workspace agent pauses reading the PTY when a socket's buffered
  output passes 1 MiB and resumes when it falls below 256 KiB, so that a
  runaway process cannot exhaust memory.

The browser sends a `resize` frame only once the pane has stopped
changing size for 100 ms, so a drag sends one settled size rather than
one per step, each of which would make tmux reflow and the program
redraw (issue #849).

Added by Epic 48 (ADR 0063): a live help instructor attaches through its
own route, never the owner's, with an attach `mode` of `view` or `type`.
The API drops every browser frame in view mode and forwards only `input`
in type mode, never `resize`. The agent attaches view with tmux `-f
read-only,ignore-size` and type with `-f ignore-size`, replays no
history to a helper, and sends the helper a `{"type":"size","cols","rows"}`
frame on attach and whenever the student's window changes size. Helper
sockets count against the instructor's own socket limit and write no
presence. One helper socket per terminal per session: a newer one closes
the older with 4411 (opened in another tab), and the replaced tab offers
"Open here" rather than reconnecting by itself. A typing change closes
the helper's sockets with 4409 so they reattach in the new mode; an end
closes them with 4410. With no student browser open the helper's
sockets close and attaches get 409 `STUDENT_NOT_CONNECTED`.

The workspace agent additionally exposes `GET /health`, `GET /terminals`,
`POST /terminals`, and `DELETE /terminals/:terminalId`. Every agent route,
including the WebSocket upgrade, requires the per-workspace bearer token of
§23.5. The control plane exposes `GET` and `POST /workspaces/:id/terminals`
and `PATCH` and `DELETE /workspaces/:id/terminals/:terminalId` under the
authorization rules of §5.2. A terminal may be created with a `projectId`,
which must belong to the same workspace and which sets the working directory
to that project's directory (§9.4); the listing takes a `projectId` query that
returns only that project's terminals. The control plane re-checks the session on an
open terminal WebSocket at least once a second and closes the socket when
the session is gone.

When the terminals unit stops, systemd's `$SERVICE_RESULT` is written to
`/run/portikus-terminals/last-exit`, or `oom-kill` when tmux died of
`SIGKILL` and the unit's cgroup `memory.events` counts an `oom_kill`
(with `OOMPolicy=continue` systemd itself says only `signal`), and the agent reports it on
`GET /terminals/last-exit` as `{"exit":{"result":"…","at":"…"}}`, with `at`
the file's modification time, or `{"exit":null}` when there is no record
(images before 2026.09.11) or the record is not a plain result word. When
the agent says a terminal's session is gone (`TERMINAL_NOT_FOUND` on
attach), or ends an open terminal with `{"type":"exit","serverGone":true}`
(the agent reads the attach client's final line, where tmux prints
`[exited]` for an ended session and `[server exited]` or
`[server exited unexpectedly]` when the server died, and asks tmux only
when no such line ends the output; `serverGone` is true only when the
terminals unit's tmux server is gone, and a line a student forges costs
at most the one bounded record lookup), the control plane asks for that record (after an `exit` it asks
again for up to 2 seconds, because the unit writes the record only once
its processes are gone), and if the
stop came after the terminal's creation time, sends the browser
`{"type":"error","code":"TERMINAL_NOT_FOUND","reason":"…","at":"…"}`, where
`reason` is `out_of_memory` for `oom-kill` and `restarted` for anything
else; otherwise the agent's own frame passes through. An `exit` without
`serverGone: true`, including one from an older agent, is an ordinary
exit and reaches the browser at once with no lookup. The agent is
untrusted, so the control plane makes at most one record lookup per
terminal connection and drops whatever the agent sends after the ending
frame. The browser then closes the pane and shows a warning toast, once per
restart (`at`), titled "Your workspace ran out of memory, so its terminals
were closed." or "Your workspace's terminals were closed.", with the body
"Open a new terminal to carry on." When a pane that ends held the keyboard
focus, focus moves to the work area's New control. Only the terminals
unit's stop is explained; an agent restart no longer loses terminals.

Added by Epic 58 (ADR 0069): a chat tab is a `terminals` row with `kind = 'chat'` (migration 0052). Its tmux session `pk-<id>` runs the chat host, `dist/chat/main.js` of the workspace agent, instead of `claude`, so the tab survives an agent restart and ends with the tab. The host listens on a socket in `/run/portikus-terminals/chat/` (directory mode 0700, socket 0600), and the API relays one JSON document per line between it and the browser without reading it. Client frames are at most 1 MiB, server frames at most 8 MiB, and an image at most 5 MiB (png, jpeg, gif or webp, ten per message). On attach the host sends a snapshot, then replays the last 20 turns as ordinary events that carry their real start and finish times (older or oversized tool images become `imageOmitted`), then `settings`. A card waits with no time limit and the first answer wins. A new tab may attach before the host listens, so the agent waits up to 10 seconds for the socket while the tmux session is alive. `resumeChatOf` on create starts a new chat from an ended chat of the same workspace. The chain of Claude session ids is the file `~/.local/state/portikus/chat-sessions/<tabId>` (directory 0700, written atomically), so `claude --resume <id>` also continues a closed chat. A turn running at a workspace stop is lost.

Added by Epic 59: when Claude Code reports a new session id (it does after `/clear`), the chat host writes it to the tab's session record and continues that session. The host sends every attachment a fresh, empty snapshot, then settings and rules, so every browser clears at once, and Resume or a restart continues the cleared session. Any change of session id is treated as a clear. The host drops subagent messages (a non-null `parent_tool_use_id`) when it maps live events, as the replay does, so a subagent's calls stay inside its card.

## 10. Coding-agent integration

### 10.1 Supported agents

P0:

- Claude Code;
- Codex.

The architecture should allow additional CLI agents without redesigning the terminal system.

Added by Epic 40 (ADR 0056): Claude Code and Codex are not part of the workspace image. They live in one shared folder on the platform VM, `/var/lib/portikus/coding-agents`, which every workspace sees read-only at `/opt/portikus/coding-agents` through the `coding-agents` disk device of the workspace profile. The folder is mounted as a whole, because a bind mount of the `current` link would freeze it. `bin/claude` and `bin/codex` in the folder never change; they point at `claude/current` and `codex/current`. In images from 2026.10.2 on, `/usr/local/bin/claude` and `/usr/local/bin/codex` are links to those `bin` links. For older images the workspace controller writes the same two links into the stopped workspace at each start, by the replace-the-path rules of §24.1, so every workspace moves to the shared tools at its next start. `/usr/local/bin` comes before `/usr/bin` on the path. An administrator updates the tools from the admin page without a rebuild (§22.4, §22.6). Open sessions keep the version they started with. The package's install script makes the folder and its `bin` links before it restarts the services, so a workspace that starts during an upgrade still gets its links; setup downloads the tools afterwards.

Added by Epic 66 (ADR 0076): the chat tab (section 10.2) drives either agent. Claude Code is driven through the Claude Agent SDK as before; Codex is driven through `codex app-server`, a mode of the same unmodified CLI that the host speaks to over standard input and output with JSON-RPC. Each agent keeps its own protocol behind one chat host core. A later agent that speaks the Agent Client Protocol (ACP) can plug in behind the same interface; none does yet.

### 10.2 Launch experience

The center pane should support launch actions such as:

```text
+ Terminal
+ Claude Code
+ Codex
+ File
+ Preview
```

A coding-agent launcher may create a terminal and invoke the appropriate CLI.

The resulting session must remain a normal visible terminal.

A launched agent starts in a new terminal whose tmux session runs the CLI directly, with no shell and no earlier output, so its scrollback starts empty (issue #886).

Added by Epic 58 (ADR 0069): "Claude Code (GUI)" creates a chat tab (section 9.7) that drives the shared, unmodified Claude Code CLI through the Claude Agent SDK, for every sign-in, subscription included. Portikus never handles Claude credentials; the student signs in inside the workspace. "Claude Code (TUI)" is the terminal launcher above. A GUI and a TUI must not run one session at once; Help says so. The composer offers Claude Code and, since Epic 66, Codex; for Claude it offers Ask, Accept edits, Plan, Auto and Bypass permissions, and bypass is offered with a visible warning. These pickers, with model, version and effort, sit in a "Chat options" panel that starts closed behind a button showing a short summary of the choices ("Opus 4.8 · Medium · Auto" names the version when it is pinned); the panel shows Agent, Model, Version, Effort and Permissions, in that order, as fields on one line that wraps by the panel's own width, each a small muted label over its value, with Model and Version kept together; "Read replies aloud" is an on/off switch at the right end of the panel's heading row; Escape or a press outside closes it, and `/model` or `/effort` opens it with that picker's menu open.

Added by Epic 58.1: a permission card's "Always allow" button names every grant Claude suggests and how long it lasts, for example "Always allow "sed" commands in this session", or a rule saved to the project's local settings, or a switch to accepting edits for the session. Allow rules that last for the session are held by the chat host, not handed to the SDK, and applied through the SDK's flag settings, so they can be taken back; the host reports them in a `rules` event and the browser lists them with a Revoke button each (`rule.revoke`). A new Claude process starts with none. Rules saved to a settings file and mode switches go to the SDK unchanged; a mode change Claude makes mid-turn reaches the permission picker at once.

Added by Epic 58.1: a new chat tab starts with the model, effort and permission mode its student last used in that project. The values the host confirms after a picker change are stored server-side on the project row (`GET` and `PUT /workspaces/:id/projects/:pid/chat-settings`, owner only), only the three values and never any conversation content (ADR 0012). A chat counts as new while no turn has run and the host still reports its start values; the browser then sends one `set` before the student's first message. A last-used Bypass permissions is stored and returned as Auto, so Bypass is always chosen afresh, and a stored model no longer offered falls back to its family's short name, then Default. A new chat with no stored settings starts at Opus, Medium effort, Auto permissions and Version Latest, held in one constant for the host, the pickers and the new-chat check; when the model list says the model has no Auto, it starts at Ask, and switching to such a model while in Auto drops to Ask. A stored value that cannot be read is treated as no stored settings. When the host's mode is Ask and the session holds allow rules, a quiet line under the pickers says some actions are allowed without asking and points to the rules list. When the session's init advertises `ask_user_question_unanswered_v1`, a question the student skips is answered with `annotations[question].unanswered = "skipped"`; otherwise it is only left out of `answers`.

The composer is a Markdown editor: `**bold**`, `*italic*`, a backtick code span, three backticks for a code block, and `- ` or `1. ` for a list show formatted as they are typed, with the markers hidden, and the message is sent as the Markdown text, never escaped. Pasted text arrives as plain text. Enter sends and Shift+Enter adds a line; in a code block Enter adds a line and Ctrl+Enter (Cmd+Enter on a Mac) sends. Send is an up-arrow icon button with the microphone beside it; while a turn runs, Stop sits beside Send. To a screen reader the editor is a labelled multi-line text box (section 25.8).

Added by Epic 58.2: the composer also shows block quotes (`> `), strikethrough, separator lines, headings one to three, bold italics, task lists, nested lists and links, and sends them as Markdown; Typing `[ ] ` makes a task only in a bullet list with one item; Tab indents a list item, and Shift+Tab outdents only a nested one, so the keyboard can still leave the box (section 25.8). Only http and https links are made (section 24.3). Dictation's running guess shows greyed at the cursor, hidden from assistive technology and never sent. Pasting the same text of more than 40 lines twice within 0.8 seconds puts it in the box once, drops the first paste's chip and deletes its saved file; the text is held in memory only and forgotten on send, so a sent message's file is never deleted (ADR 0012).

Added by Epic 58.1: while a turn runs, Send stays available beside Stop and the box stays usable. A message sent then goes to the host as an ordinary `send`; Claude Code takes it in at its next step within the same turn, so the host sends no new `turn.started`. The browser shows it at once with a quiet "Sent while Claude was working" note. The step in hand stays on the Working line until Claude's next tool call or text, which opens a new turn below the message, as a reload replays it; a turn that ends first keeps its own end state (done, stopped or failed). The note itself is not kept across a reload. Escape in the message box first closes an open slash or file menu, then an open options panel (unless a picker menu in it is open), and otherwise stops a running turn. Up with the caret on the first line of the message box, and Down on its last, go back and forward through the messages sent in this chat, oldest to newest (Epic 66). The messages come from the conversation as the host replays it, so a reload or a resumed chat has them; attachments are not recalled. "First line" means the first line as drawn, so a long wrapped line is walked through before Up reaches history, and an empty box counts. A selected range, a modifier key or IME composition leaves the arrow to the box, and an open slash, skill or file menu keeps the arrows. A `!` shell command is a history entry, recalled as `!command`. Down past the newest message gives back the draft exactly as it was, and editing a recalled message ends browsing: the edited text is the draft, and the next Up starts at the newest message. The history is held in the page's memory only. The line under the box lists these keys. Inside a permission card, 1, 2 and 3 choose its options, each button showing its number and carrying `aria-keyshortcuts`; the keys act only with the keyboard inside the card, never from the message box, so typing there cannot grant a permission (section 25.8). The Working line names the step in hand in the same words as the tool's row, "Running pnpm build · 3m 43s" from the newest running tool, "Awaiting approval" while a permission card waits, even one whose tool call has not arrived yet, or "Writing a reply" while text streams; the polite announcement is unchanged. A paste of more than 40 lines is saved as `pasted-text.txt` (then `pasted-text-2.txt` and so on, so each has its own chip and Remove name) under `.portikus/pastes/<stamp>/` and attached, shown as a chip with its line count, instead of filling the box, and the composer says "Pasted 60 lines, attached as pasted-text.txt."

Added by Epic 59: a message that starts with `!` and has more after it is a shell command (ADR 0073). The chat host runs it itself, with no model, with the student's login shell, as the student, in the tab's project folder. It stops after two minutes by killing its process group, keeps at most 64 KiB of output (marked when cut), and closes standard input. The host sends `shell` events, first running and then done with the output and the exit code, and appends `<bash-input>` and `<bash-stdout>` messages to the transcript with the SDK's `shouldQuery: false`, so no turn starts and Claude reads them with the next message. Claude reads at most 30,000 characters of the output, as Claude Code's own Bash tool does: longer output keeps its first and last 15,000 characters (each moved inward to a line break within 1,000 characters when there is one) with a `[... N lines cut ...]` line between them, while the `shell` event carries the full 64 KiB. A reload replays the pair as one shell item outside any turn, with the output as the transcript holds it. The browser shows the output as text only: the SGR colours (the eight standard and eight bright foregrounds and backgrounds), bold and dim are rendered as styled spans with classes from the page's own palette, 256-colour and truecolour codes are consumed and left unstyled, and every other escape or control sequence (cursor moves, erase, titles, hyperlinks, a carriage return that overwrites a line) is dropped, so no escape character reaches the page; the 64 KiB cap applies to the bytes before this reading. A `!` command is refused while Claude is working, a message is refused while a command runs (or is still being read in), and a `!` message with attachments or over 4,000 characters is refused. Stop (and Esc) in the composer stops a running command: the host kills its process group and the item ends with no exit code and the note "Stopped"; a command killed by a signal is noted "Stopped by signal <name>" and also has no exit code. Neither the command nor its output is logged. In the composer, a `!` message shows a Shell label and monospace text, and opens neither menu.

Added by Epic 59: Deny, and a plan card's "No, keep planning", open a one-line field, "Tell Claude what to do instead". Its text, when given, is the denial message Claude receives; an empty field keeps the fixed text. Plan approval offers "Yes, and accept edits" and "Yes, and ask before edits", which set the session's permission mode from the option's id alone (`permission.answer` carries an optional `message`; an older browser's `mode` still parses and is ignored), and the mode picker follows. A visible Back button beside Send in the reason form restores the options, with focus on Deny. Fields new to a message from the browser are optional, so a host from before an upgrade keeps working.

Added by Epic 59: typing `/` at the start of a message opens a list of the commands the chat host reports (the SDK's supported commands, refreshed whenever Claude Code changes them), narrowed as the student types. Enter accepts a choice, and Tab accepts only after an arrow key has moved through the list; otherwise Tab closes the menu and moves focus on. A command that works only in the terminal is shown dimmed and is never sent; `/model` and `/effort` open their pickers instead. Typing `@` at the start of a word, outside code, opens a list of the project's files from the file-name search of section 11.1, after a 150 ms pause, with a newer search cancelling the older one, and an answer for an older query is treated as loading, so it can never be inserted. The list shows files only, not folders. A choice inserts `@path ` (quoted when the path has a space). Both menus are one combobox (section 25.8).

Added by Epic 59: fenced code in replies has a language label and syntax colours from highlight.js core with twelve languages, fetched only when a block in a known language is shown, so the first page does not load it (section 25.1, ADR 0072). The highlighter's output is parsed back into token spans and text, never set as markup; the language comes from the fence tag alone; a block over 20,000 characters stays plain. Edit diffs are coloured by the file's extension.

Added by Epic 59: a speaker button on each finished reply reads it aloud through the browser's own speech (section 25.10, ADR 0071), and a "Read replies aloud" switch, saved per project beside the pickers and off by default, reads each turn's last reply when the turn finishes well. Tool calls, cards, shell items and the student's messages have no speaker. Speech stops on Stop, Escape in the chat, sending a message, another reply starting, and the chat being hidden or closed. Both controls are hidden where speech is not available.

Added by Epic 59: after a finished turn that changed files, one quiet disclosure under the reply, "2 files changed +4 −1", opens to each path with its added and removed line counts, spelled out for screen readers. It counts the turn's finished Edit, MultiEdit and Write calls on the main thread; a file edited twice is one entry. Choosing a path opens the file's diff when the project is a Git repository, and the file in the editor otherwise. A path outside the project is plain text. Deleted files and changes made by shell commands are not counted. A file a reply names, in inline code or in its text, as a project-relative path, a path under the project folder, or either with `:line`, opens the same way when the page already knows the file from the file tree's fetched folders or Git status, and at that line in the editor when one is given; no request is made per name. Anything else, including a path outside the project, a file in a folder the tree has not fetched, and text in code blocks, stays plain text.

Added by Epic 59: each chat tab shows how full its context is and a countdown to when the prompt cache goes cold, on their own last line of the composer so the pickers, microphone and Send do not move. The chat host sends a `context` event after each main-thread assistant message (once per API response, however many content blocks it has) and on attach: tokens used, the model's window when known, the cache's start and lifetime (300 or 3,600 seconds, by the cache-write tokens of the last request; any read or write restarts the clock), and the host's clock, so the browser can correct for clock skew. The context figure is always shown, as a small meter like the status bar's ("Context", a bar in the agent colour, and "34.2k / 1M": under 1,000 the plain number, one decimal below 100k, none from 100k). Its look steps at 25 percent (ink text), 50 (agent tint), 75 (the warning look, the alert icon and "nearly full" in its accessible value, and the hint to run `/compact`) and 90 (the error look), so colour is never the only sign. The host reads the window at start, on attach and after a model change, so the meter reads "0 / 1M" before the first reply; with no window ever reported it shows "34.2k tokens" with no bar. The cache countdown ("Cache expires in 3:42") shows while the cache is warm, reads "Cache expires soon, 0:42" with the alert icon in the last 60 seconds, and "Cache cold: your next message re-reads the whole chat once" at zero, whose accessible sentence is "The cache has gone cold: your next message re-reads the whole chat once." The ticking digits are hidden from assistive technology; a stable sentence names the state, and the polite status says once when the cache goes cold and once each when context crosses 75 and 90 percent (section 25.8). A host that restarts, and a chat resumed with Resume chat, start the meter from the figures the automatic handoff state saved (tokens used, window, cache time and model; Resume chat copies that state from the ended tab), so the first `context` event on attach, before any new message, carries the chat's real size and, once the saved cache's cold time has passed, the meter reads cold. Both agents do this; a swap to the other agent does not, since the saved figures describe the other agent's cache. With no saved figures the meter starts as before, from the transcript where Claude has one, and the cache time is unknown until the next request.

Added by Epic 66 (ADR 0076): Codex in the chat, at parity with Claude. The New tab menu lists Claude Code (GUI), Claude Code (TUI), Codex (GUI) and Codex (TUI), in that order; the Traditional profile hides all four. "Codex (GUI)" creates a chat tab whose host runs `codex app-server`; "Codex (TUI)" is the terminal launcher. Portikus never handles Codex credentials; the student signs in inside the workspace, and the Codex GUI is offered to every Codex sign-in, ChatGPT plans included (ADR 0076 records OpenAI's terms and the risk, which falls on the student's own account). A GUI and a TUI must not run one Codex session at once; Help says so.

Added by Epic 66: one chat core and a driver for each agent. The core (`chat/core.ts`) owns the sockets, the attach order, sequence numbers, frame fitting, the routing of browser messages, the latest models, modes, settings, commands, MCP list, context and rules, and the open cards. Every frame it writes is capped, so one oversized event (an MCP result with large images) is dropped rather than failing each attach, and each list is sent again only when its content changed. The attach order is the snapshot, history, in-progress events, held events, then `models`, `modes`, `settings`, `rules`, `commands`, `mcp` and `context`. A driver implements the `ChatAgent` interface (`chat/agent.ts`): start, stop, history, in-progress events, send, interrupt, set, revoke a rule, watch and unwatch a subagent, rename, and adopt a handoff. The core imports nothing from the Claude SDK; a test checks it. The Claude driver and the Codex driver (`chat/codex/`) are the two implementations. The chat's agent is part of the tab and the host's `--agent` flag; stored chat settings keep the last agent used and a `codex` object (model, effort, mode) beside Claude's own keys, so no migration is needed. A new chat can resume only an ended chat of the same agent; the API refuses any other with `VALIDATION_FAILED`.

Added by Epic 66: the pickers draw what the host sends. Each model lists its own efforts and a default effort, because Codex adds values (`ultra`) without notice; a known effort has Portikus's wording and an unknown one is shown as written. The host sends a list of permission modes (id, label, description, a warning flag and a plan flag); a mode with the warning flag shows the Bypass-style warning and is never carried into a new chat. Codex's five modes use Codex's own words: **Ask** (approval policy `untrusted`), **Read only** (read-only sandbox, asks on request), **Plan** (Plan mode), **Auto** (asks on request, workspace sandbox, Codex's default) and **Full access** (never asks, no sandbox; the warning mode, stored and read as Auto). Auto uses Codex's own workspace-write sandbox, as the terminal Codex does; it works inside the unprivileged workspace container, whose boundary stays the trust boundary (section 24.2). A new Codex chat starts at the student's own Codex defaults and then moves to the model, effort and mode last used in the project (never Full access), as Claude's does. Version is shown only when the model list carries pinned versions, which Codex's does not.

Added by Epic 66: how the Codex driver runs. It starts one `codex app-server` for each chat tab over a private stdio pipe, with no network port, no WebSocket listener and no shared daemon, so there is nothing to authenticate and the process ends with its tab. It starts the server again if it stops, and refuses to start one while the host is stopping. It discards app-server's error output and logs lifecycle events and the Codex version only (STACK.md section 15, ADR 0012). It calls `account/read`, which returns the student's email, only for the sign-in check below and reads only the account's type; it never calls `plugin/list` or `app/list`, which fetch a remote catalogue, and it never sets `developerInstructions` on a thread, so the platform's instructions (section 4.4) survive every mode. Plan mode and questions sit behind app-server's experimental API, so every reply is parsed defensively: an item or field that does not fit becomes a plain row named by its type, and the recorded fixtures and the smoke check catch a Codex update that breaks them. Codex tool items keep their own names and draw with the same row styles as Claude's: a command reads by its `commandActions` ("Read a.ts", "Listed files in src", "Searched for x"), a file change is a unified diff per file (add, delete, update, move), and the collaboration tools have verbs like Claude's Agent rows. A resumed chat uses the Codex thread id kept in the tab's session record; the host replays the last 20 turns of history on attach.

Added by Epic 66: cards. A Codex approval offers only the decisions Codex lists, with a decision on each button. Allow for this chat appears only when Codex lists it. "Always allow" is never offered, because it would write a lasting rule into `~/.codex`, and no exec-policy amendment is offered for the same reason. A Codex MCP tool approval (an elicitation marked `mcp_tool_call`) is the ordinary permission card for both agents ("Allow *server* to run *tool*?"): Allow, Allow for this chat and Deny. Any other MCP elicitation (a server asking for a form or a URL), a dynamic tool call or a permission request is declined for both agents, and the chat says "An MCP server asked for input. Use a terminal tab to answer it."; the request's text and URL are never sent. A question card may have zero to four options and may be secret: no options is one text field, and a secret question's field, its "Other" field included, is a password field whose answer is never drawn in the transcript or the decision line and never logged. Terminal questions (ADR 0075) keep their stricter shape. In Plan mode Codex's plan is a `plan` row and a permission card with "Yes, in Auto", "Yes, and ask first" and "No, keep planning"; the decision lands on the row, and the plan text is also kept as a message so history shows it. Its step list from `turn/plan/updated` is a separate `planSteps` row, each step marked Done, In progress or To do. The Codex tool rows are named `commandExecution`, `fileChange`, `mcpToolCall`, `dynamicToolCall`, `webSearch`, `imageView`, `collabAgentToolCall`, `plan` and `planSteps`, and any other Codex item by its own type; a Codex card uses the name of the row it asks about. Claude's tool names are unchanged, and a Claude MCP tool stays `mcp__<server>__<tool>`. The host posts needs input while a question or plan card is open.

Added by Epic 66: skills, MCP and plugins for both agents. The student's own skills appear in the `/` menu: Claude's as `/name`, Codex's as `$name` (from `skills/list`), each command carrying its prefix. Typing `$` at the start of a Codex chat opens a skills-only list, and in a Claude chat `$` is only a dollar sign. A Codex skill is sent as plain `$name` text, which Codex expands itself; a skill call shows as "Used skill *name*" for both. `/mcp` runs in both chats and opens a read-only list of the student's MCP servers, also shown in Chat options. The host's `mcp` event carries each server's name (at most 64 characters) and a status (connected, starting, failed, needs sign-in, disabled), at most 50 servers, and never a URL, tool or error text. An MCP tool call is one row for both agents ("Used *tool* · *server*", with arguments and output). Plugins' skills and MCP servers work in both chats; installing, signing in to and managing plugins and MCP servers stay in a terminal (`/plugin` and `/plugins` are shown dimmed). A project's own MCP servers start only once the student has trusted the project in a terminal. Codex has no slash commands over app-server, so its driver keeps a fixed list: `/model`, `/effort`, `/permissions`, `/plan`, `/compact`, `/new`, `/clear`, `/rename`, `/review` and `/mcp` run in the chat, and `/resume`, `/fork`, `/status`, `/diff`, `/init`, `/plugins` and `/logout` are shown dimmed as terminal-only. `/model`, `/effort` and `/permissions` open their pickers for both agents when sent bare. `!` commands (ADR 0073), titles and `/rename` (ADR 0074), steering a running turn, Stop, history and the files-changed disclosure work for Codex as for Claude.

Added by Epic 66: subagents. Codex's collaboration tools draw as rows like Claude's Agent rows, and the subagent panel follows the child thread: it replays it, then follows its events live, keyed by the child thread id. The left pane's rows come from Codex's hooks (section 10.8), so they appear for Codex terminal and chat tabs alike.

Added by Epic 73: a Codex subagent panel is titled by the first line of the prompt the parent sent it, cut to 60 characters with an ellipsis, and numbered, as in "Find dead code (2)", when one call starts several. A panel opened from the left pane looks that prompt up in the loaded chat and falls back to the subagent's type, then to "Subagent", when the chat does not hold the row. Claude's panels keep their description as the title.

Added by Epic 66: switching agents in a chat. Choosing the other agent in the Agent picker swaps it in place after a warning, as a model change does ("Codex starts fresh with this conversation as context; the cache is lost"); an empty chat swaps with no warning, by replacing the tab. The swap is a handoff, because each agent keeps its own history, and the transcript shows a divider where it happened, kept on reattach and reload; the handoff text itself is hidden on replay. The browser asks the API (`PATCH` of the terminal's agent), never the chat socket: the relay drops an `agent.switch` message from a browser. The API calls the workspace agent, which asks the host to prepare the swap and then restarts the chat process in the same tmux session (`respawn-pane`) with the new agent's driver and only the new agent's institutional key (sections 10.6 and 24); the old key is removed from the session environment. A swap is refused while a reply, a card or a `!` command is running. Before the restart, a switch makes the `agent-session` recovery point, as launching an agent does (sections 15.6 and 15.10). Two switches of one chat at once are refused with 409. A host still waiting a minute after it prepared a swap was never replaced, so it drops the pending handoff and takes the chat back. If the new agent's host cannot start, the old agent is started again with its own key and ignores the handoff. If the handoff itself fails, the divider is marked failed. From Claude to Codex, the earlier messages go into a new Codex thread through `thread/inject_items`. To Claude, they go in as text with the next prompt, and Claude resumes its own session whenever the tab has one, even in a chat that began on Codex, and then receives only the turns since it last spoke. A tab with no Claude session of its own, such as one cleared with `/clear` or started fresh under Codex, starts a new Claude session, so a cleared conversation never comes back. Tool calls pass as a one-line summary and their output is never passed on. The oldest turns are dropped when the handoff would not fit half of the new agent's context window (200k tokens when the window is not yet known); the warning says the oldest turns may be left out and the divider gives the count. The tab keeps a session id for each agent, so swapping back resumes. `/clear` forgets the swap history. Nothing of the handoff is logged (STACK.md section 15).

Added by Epic 66: what Codex cannot match, which Help says too. A question Codex asks in a terminal tab gets no browser question card, because Codex's hook can mark the tab but cannot hold the question open for an answer; the tab shows needs input (section 10.8) and the student answers in the terminal. "Allowed for this chat" grants live inside Codex and cannot be revoked from the rules list; a new chat clears them. The context meter shows tokens only, with no cache countdown, because Codex reports no cache timing. Its row is there from the start, as "0 / 475k": Codex gives no window before a turn, so the host takes it from the last report for that model, else from Codex's own model cache file (`models_cache.json` in the Codex home), and shows the count alone when neither knows. A project's MCP servers load only after the project is trusted in a terminal. Reasoning text stays hidden for both agents.

Added by Epic 66: the sign-in check. The chat host asks the agent whether the student is signed in, so the chat can say so before a message fails. A Codex host calls app-server's `account/read` at start and when the student chooses Check again, and follows `account/updated`; no account (`account: null` with `requiresOpenaiAuth: true`) is signed out, and a provider that needs no OpenAI sign-in counts as signed in. A Claude Code host runs `claude auth status --json`, with the shared binary, at start and on Check again, and reads only its `loggedIn` flag, whatever the exit code (the command exits 1 when signed out). Either host also marks the student signed out after an authentication failure: a Codex turn that fails with `codexErrorInfo` `unauthorized`, or a Claude assistant message whose error is `authentication_failed`. The host sends a `signIn` event with a state of `signedIn`, `signedOut` or `unknown`, and nothing else: never the email, a token or a plan; the client's `signIn.check` message asks again. The core keeps the latest state, sends it on attach and after a reset, and answers every check, so Check again always hears back. A reading that fails, is refused or cannot be understood is `unknown`, never an error. While the state is `signedOut`, a warning above the message box says "You're not signed in to Codex" (or Claude Code), with a button that switches to an open terminal tab of that agent, or opens one when none is open (Epic 73), and a Check again button that says "Still not signed in" if nothing changed. The text is a polite status region (section 25.8). `unknown`, or a host too old to send the event, shows no warning, and sending is never blocked. The check logs no account detail (STACK.md section 15, ADR 0012).

Added by Epic 67: choosing a different model or version in a chat that has history, for either agent, first asks in a confirmation dialog, because the prompt cache belongs to one model and the new model reads the whole conversation again at the cache-write price. The dialog says so with the context meter's figure to the nearest thousand tokens ("about 30k tokens", left out until the meter has one) and offers "Change model", "Start fresh chat with handoff" (the handoff of section 10.8) and "Cancel", which leaves the picker on the old model. An empty chat, and effort and permission changes, switch with no question.

Added by Epic 74 (ADR 0083): side conversations. Typing `/btw` in a chat tab opens a side conversation in a split inside the chat pane, titled "Side: <chat name>"; it is not part of the saved layout (section 7.6). It sees the main conversation as it stands, and its questions and answers never enter the main conversation or steer the running turn. It cannot change files, and the chat host enforces that: Claude's side question runs with no tools, and Codex's runs in an ephemeral fork of the thread, made again for each question, with a read-only sandbox and approval policy `never`, where read-only commands are allowed. A chat has one side conversation and it takes one question at a time, on the main chat's model. The host keeps it in memory, so it survives a reload, and it ends when the student closes the pane, on `/clear`, on an agent swap, on a host restart or when the workspace stops. It is never written to disk or logged (ADR 0012). The `/btw` command is offered only when the host lists it. In a Codex side conversation, Codex itself refuses an MCP (Model Context Protocol) tool call that needs approval, because the fork runs with approval policy `never`, while a tool whose server marks it read-only (`readOnlyHint`) runs without asking, as it does in the main chat; MCP servers are not turned off for the fork, because that changes the tool list and loses the prompt cache. Threads that a side fork spawns are side threads too: their requests are refused and their events stay out of the main conversation.

Added by the 2026-12 security review (#2468, ADRs 0079 and 0083): what a side conversation promises is that it cannot change files. Claude's side questions run with no tools, and Codex's run in a read-only sandbox where anything needing approval is refused. MCP tools that their own server marks read-only still run there, as in the main chat. MCP servers stay on in Codex side conversations, because turning them off changes the tool list and loses the prompt cache, which would cost students their cache discount on every side question. The interface and Help say "can't change your files" and add a sentence about tools marked read-only by their own server; they do not call a side conversation simply "read-only".

### 10.3 Direct CLI use

Students must also be able to launch coding agents manually from an ordinary shell.

A coding agent's interface assumes it owns the screen, so earlier shell output left as scrollback above it reads as a broken view (issue #886). The workspace image's `/etc/profile.d/portikus-agents.sh` therefore defines `claude` and `codex` shell functions for interactive bash only. When standard input and output are both a terminal, each runs `clear` and then the real CLI (`command claude "$@"`). `clear` empties tmux's history, which the workspace agent turns into a cleared browser scrollback (§9.7). A script, a pipe, `sh`, or a launcher gets the plain CLI with no clear, and ordinary commands keep their scrollback. `infra/tests/agent-clear-test.sh` and the smoke test check both sides. Added in image 2026.09.15.

Added by Epic 67 (issue #2020): Claude Code in a terminal starts where the GUI chat starts (section 10.2, Opus at medium effort), without overriding the student's own choice. Once per workspace, after the container is running, the controller runs a step as the student that adds `"model": "opus"` and `"effortLevel": "medium"` to `~/.claude/settings.json` where those keys are absent, creating the file (mode 0600) if there is none and keeping the other keys and an existing file's mode. It then writes the marker `~/.claude/.portikus-seeded`, holding the seed's version; while it exists the step does nothing, so a key the student later removes stays removed. A file that is not a JSON object, not a regular file, or over 64 KiB is left untouched and gets no marker. A failure is logged and never stops the start. These are not managed settings, so `/model`, `/effort` and the student's own file still decide.

### 10.4 Credential models

The system must support both:

1. student-owned provider credentials/accounts; and
2. institution/platform-provided API credentials.

P0 does not require a general-purpose secrets-management UI.

Added by the 2026-12 security review (#2419): in production the institution-provided model follows the rule in section 10.6, which allows only a key issued to one student.

### 10.5 Student-owned credentials

Student-owned agent configuration may persist in the user's home directory.

Files containing tokens must use restrictive permissions.

The platform must not expose another student's credentials.

### 10.6 Institution-provided credentials

Institution-provided credentials must not be written into project files automatically.

Added by the 2026-12 security review (#2419): in production, Portikus refuses to place a shared institutional provider key in any workspace. Institution-paid coding-agent access works only with a provider key issued to one student, and each such key has its own provider-side spending cap. A site that cannot issue such keys disables institution-provided access. The launcher does not forward the API's own provider keys into workspace launches or chat-switch contracts in production, and refuses a launch that would. A per-student key may be supplied to that student's agent process using environment variables or a provider-specific credential mechanism, and it reaches only that student's workspace. Added by Epic 91 (#2624), the design as built: the operator issues each student's key at the provider, outside Portikus, and uploads a CSV of `login,key` rows for one provider (`anthropic` or `openai`) under Coding agent keys on the AI tab; the login is an account's email or Portikus username, as the account import uses. Only student accounts take a key; a row for an unknown, staff, repeated or ambiguous account, or a key that is not that provider's, equals the API's own shared key or the built-in AI's key (unsealed from its settings), repeats an earlier row's key, or is already held by another student for that provider (its stored keys unsealed and compared at upload; #2768), is refused on its own with its reason. Each key is sealed with `sealSecret` under the AI key's sealing key and the context `agent-key:<userId>:<provider>`, in `agent_provider_keys` with its last four characters and `issued_at`; a new upload replaces it. The list shows the hint only, and Revoke deletes the row; the page says a coding agent already running keeps the key until it is revoked at the provider. Upload and revoke are browser only, administrator only, and need the step-up window; each is audited with the provider and hint. The API puts the key into a launch or chat-switch contract only when the signed-in caller owns the workspace, looking it up for that owner; a helper or administrator acting in someone else's workspace never causes a key to be sent, and the workspace never chooses. A key travels only in that contract, as the launcher's own `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`; the workspace agent gives it to tmux on standard input, never on a command line, since the tmux server keeps the argv that started it and any process can read argv. Only a student account's key is delivered, so a promoted account gets none. A live-help helper the student lets type has a shell as the student and can read the key; the consent screen says so. A student without a key gets none, so institution-provided access stays off for them. Minting keys through a provider's admin API is not built. Provider caps, checked on 2026-12-08 from the providers' documentation: Anthropic has no per-key limit, so each student gets a Console workspace of their own (never the default workspace) with a monthly spend limit, which refuses requests once reached; OpenAI's key and project hard limits refuse requests once reached, with a small overshoot. Both are hard stops, and the page and the administrator guide say so. Added by Epic 87: a guard on the launch and chat-switch calls throws if a production body ever carries such a key (since Epic 91, any key other than the owner's own, or one equal to the API's own), and the API logs one warning at start, naming the variable but never its value, when `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` is set in production; it still starts. Provider keys stay out of platform logs and exported environment snapshots. The reason is that a student controls the workspace's environment and can inspect the processes that receive it, so a shared reusable key can be copied and spent away from Portikus; usage metrics are forgeable and cannot enforce spending (section 25.10). A broker outside the workspace was considered and not chosen.

Shared institutional secrets must never be visible through another student's workspace.

### 10.7 `.env`

The platform should allow students to use ordinary `.env` files because understanding environment-based application configuration is part of the instructional purpose.

The UI must not pretend that `.env` eliminates the need for safe secret handling.

### 10.8 Agent-session awareness

The platform should record enough metadata to distinguish an agent terminal from a normal terminal.

P1 may use this metadata to show:

- agent working/idle status;
- session duration;
- resumable provider sessions;
- usage/cost information where available.

The platform must not depend on private or undocumented agent internals for P0.

Added by Epic 56 (ADR 0068): each terminal running Claude Code or Codex has a
state of working, needs input or finished, and the tabs, the project list and
toasts show it (§8.5, §25.8). The state comes only from the agents' own hooks,
never from guessing at terminal output. The controller writes the hooks into
Claude Code's managed settings and, since Epic 66, Codex's managed config
(`/etc/codex/managed_config.toml`) at every workspace start. One script per state, `portikus-agent-state`, posts the terminal id,
agent and state to the receiver on `127.0.0.1:7401`; it throws its input away
unread, has a 1-second limit and always exits 0. The workspace agent keeps the
states in memory, up to 20 terminals, and reports them on its listening
socket. The API drops terminal ids that are not in the database for that
workspace, throttles to four notifications a second per workspace, and sends
only to the owner. Claude Code has no hook for Esc, so a stopped turn keeps
"working" until the next prompt.

Plan limits come from documented sources. For Claude Code, the managed
settings set `statusLine` to a script that keeps only the five-hour and
seven-day percentages and reset times, posts them to the receiver and prints
them in Claude Code's own status line. For Codex, the workspace agent briefly
runs `codex app-server` and calls `account/rateLimits/read`, at most every
three minutes and after a Codex turn, keeps the window percentages, labels and
reset times, and never calls `account/read`. Neither limit source sends a
prompt, reply, tool input, path or terminal content. The status bar shows the
fullest window per agent, hides a window past its reset time, and warns once
at 85 percent (§25.8). Codex's background app-server daemon is turned off
(`daemon_auto_start = false`), because it keeps the environment of the first
terminal that started it and later sessions would report that terminal's id.

Added by Epic 66 (ADR 0076): the controller writes Codex's instructions, its ten hooks, `daemon_auto_start = false` and the `[otel]` table to `/etc/codex/managed_config.toml`, which wins over a student's own `~/.codex/config.toml`; `/etc/codex/config.toml` keeps the update switch and the `[features.multi_agent_v2]` table, which a student may override (section 4.4). The hooks are the working, needs input and finished marks, plus two for subagents. `SubagentStart` and `SubagentStop` run `portikus-agent-subagent`, which keeps only `agent_id` and `agent_type` from a start and only `agent_id` from a stop, with `jq`; replies, prompts and transcript paths are dropped. The board starts a Codex row at the start, keyed by the agent id, with the type and no description (Codex gives none), and finishes it at the stop; a stop that arrives first finishes the row when the start lands, and a repeated or late start adds nothing. A `UserPromptSubmit` hook also runs the script, so finished Codex rows drop at the next turn as Claude's do. In a Codex terminal, a `PreToolUse` hook for `request_user_input` posts needs input and the `PostToolUse` hook clears it; there is no browser question card for it (section 10.2). In a Codex chat tab the chat host also posts needs input while a question or plan card is open, and working or finished when the card closes.

Added by Epic 58: the Claude Agent SDK's hooks fire in a chat tab, so the state marks of this section work unchanged. The five-hour and seven-day figures come from the SDK's `rate_limit_event`, posted to the same `/claude-limits` store, because the status line does not run under the SDK.

Added by Epic 59 (ADR 0070): a second hook script, `portikus-agent-subagent`, reports Claude Code's Agent tool calls for chat and terminal tabs. It reads only the tool call id, description, subagent type, background flag and agent id, never the prompt or the reply, and has the same one-second limit and exit code as `portikus-agent-state`. The workspace agent keeps at most 16 subagent rows per terminal, keyed by tool call id (the chat's tool row id). A foreground subagent finishes at its `PostToolUse` and a background one at its `SubagentStop`; a call is background when its input asks for it or when its `PostToolUse` reports `tool_response.isAsync`, since Claude Code runs Agent calls in the background unasked; a failed call removes its row; `Stop` finishes working foreground rows and `UserPromptSubmit` drops finished ones. Rows are ordered per row, and a post older than the terminal's clear is refused. The API passes the rows on with the terminal's name and kind.

Added by Epic 80 (ADR 0070 item 5): a Claude Code subagent row stays working until the subagent is really done, including while it waits on its own background job. The hook script sends `background_started` with the subagent's agent id and the job's id (a Bash job, or a child subagent launched in the background), `subagent_resume` from Claude Code's `SubagentStart`, `parent_agent_id` on an Agent call made inside a subagent, and on `SubagentStop` and `Stop` the ids, at most 64, of the session's running or pending background jobs, never a job's description or command. A Monitor is ambient, a watcher rather than work, so it never holds a row working: its job is neither sent as started nor listed as running. A `SubagentStop` leaves the row working while a job that subagent started is still listed, including one that arrives before the launch names the subagent; a resume puts the row back to working; a later `Stop` that lists neither the subagent nor its jobs finishes the row, so a job that ends with no resume cannot leave it working forever. `Stop` does not finish a foreground child whose parent subagent it lists as running. Without the running job ids (an older Claude Code), rows end as before. The subagent route takes bodies up to 12 KiB. Codex needs none of this (measured on Codex 0.172.0): a Codex subagent's turn, and so its chat panel's turn, stays open while it polls a background terminal it started, it gets one `SubagentStop` at its real end, and one that replies while its job still runs is done and is never resumed.

Added by Epic 62: the chat host sends a `models` event (at most 50 rows) from Claude Code's `supportedModels()` before the settings, so the Model and Version pickers list what Claude Code offers. A model is a string of at most 100 characters holding the SDK's value exactly: a short name (`opus`) means Latest and a full ID (`claude-opus-4-8`) pins a version. Until the list arrives, the picker keeps the last list, or shows Default and the current model. The host keeps the model value the student chose; Claude Code's init message does not overwrite it with the full ID.

Added by Epic 62 (ADR 0074): the chat host reads the conversation title from Claude Code's session (`customTitle`, else `summary`) when its session starts, after each result and after `/clear`, cleans it to one line of at most 80 characters, and passes it to the workspace agent, which holds it in memory beside the terminal's state and sends it on the status path. A chat tab's label is its title once it has one. Renaming from the left pane and typing `/rename` in the chat set the same title; the pencil sends a `rename` message, and the host strips control characters and format characters such as bidi overrides and zero-width spaces (a zero-width joiner stays, so emoji survive) before it calls the SDK. The host answers with `rename.result` (`ok`, an optional message of at most 200 characters), sent only to the asking socket and carrying no sequence number; a rename of a chat whose session file does not exist yet is answered "Send a message first, then rename it." Switching to a model that does not support Auto while in Auto moves the chat to Ask.

Added by Epic 62: the client may send `subagent.watch` and `subagent.unwatch` naming an Agent call (an id of at most 200 characters, used only as a lookup key). The host turns on the SDK's `forwardSubagentText` and sends that socket `subagent` frames, each wrapping a snapshot, turn, message or tool event numbered on a sequence of its own, so the chat's own sequence never has a gap: first the subagent's transcript from `getSubagentMessages` (at most its last 500 entries, with images kept only for the last 20), then live events. One watch per attachment; a new watch replaces the last. A watch is found again after a host restart from each subagent transcript's first entry. `/clear` ends each running subagent's view as interrupted. Subagent text is held in memory only and never logged (STACK.md section 15).

Added by Epic 80: a subagent shows as running until it has finished its work, whatever it is doing, including while it waits on a background job of its own. Claude Code sends a subagent's `task_notification` with status `completed` when it stops to wait on such a job, and starts it again (`task_started`, same task id) when the job ends. The host keeps the live background tasks from each `background_tasks_changed` message, replacing its set every time so a missed notification cannot leave a task counted as running, and leaves out ambient tasks (Monitors and live-update watchers), which are not activity; until Claude Code first sends that set, it pairs each background task's `task_started` with its notification instead. A subagent's completion that arrives while a live task names it as `parent_task_id` leaves it running, and its view sees no second start when it resumes. Such a deferred subagent that is neither live nor waiting on a live task when the next main turn ends, as when its job was stopped and Claude Code did not resume it, ends then as done; a later resume shows it running again. A failed or stopped subagent, the host's Claude Code ending, and `/clear` still end it at once. The host reads only these ids, statuses and flags, never the notification's text.

Added by Epic 63: a permission card the student answers leaves a quiet line at its tool call: "Allowed: ...", "Allowed for this chat: ...", "Denied: ...", and for a plan "Plan approved" or "Kept planning". The host sends the decision (`allowed`, `allowedAlways` or `denied`) with `card.resolved`, keeps up to about 500 by tool call id in memory only, forgets them on `/clear`, and replays them after the history on attach, so every browser shows the same lines for the host's life; a restart or a resumed ended chat loses them. A cancelled card, or one cleared when the session ends or is interrupted, leaves no line. The line sits straight after the tool call's row and folds into "Worked for" with it at the end of the turn, as an answered question does; a call with a decision stands alone rather than joining a "N tool calls" group. The deny reason stays in the card's answer only, and a long target is cut with an ellipsis, with its full text in a tooltip.

Added by Epic 63 (ADR 0075): in a terminal tab, Claude Code's `AskUserQuestion` waits up to 30 minutes on a PreToolUse hook, `portikus-agent-question`, while the workspace's owner may answer it on a card in the browser. The card is the chat's question card, shown over the bottom of the terminal pane without resizing the terminal, with an **Answer in the terminal** button. The workspace agent holds one waiting question per terminal, only for an open terminal (one with a tmux session), as `question` on the terminal's coding-agents entry, and the hook skips chat tabs. Each string in a terminal question (the question, an option's label, description and preview) is at most 4 KiB, a header at most 40 characters, and the agent holds at most 512 KiB of question text across all terminals and at most 20 waiting terminals; a question past a limit is asked in the terminal. Escape does not answer in the terminal; only the button does. When the answer arrives after Claude Code stopped waiting, the card goes away and "Answered in the terminal or timed out" shows in a polite status, with a **Dismiss notice** button, until the student closes it or the next question arrives. A send that fails keeps the student's choices and notes on the card so it can be sent again. "Answer in the terminal", a timeout, a question that does not fit the contract, another tool or a dropped hook connection leaves Claude Code to draw its own dialog.

Added by Epic 59 (ADR 0068): plan usage is the seven-day window only; Claude no longer has a five-hour limit in the bar. The workspace agent reports a list keyed by provider id (the agent id), so a later provider adds only a source: Claude's figure from the chat host (the SDK's usage request, run one at a time with a ten-second limit, and `rate_limit_event`) or the status line, and Codex's from `account/rateLimits/read`. The status bar shows each provider's percent and reset day and time ("Claude 91% resets Thu 7:21 PM"), hides a figure past its reset time, and warns once at 85 percent. Today's tokens and cost show only when a provider reports no plan figure. The workspace agent and the API are upgraded together, because the report and meter shapes changed.

Added by the restart-countdown task: a third item on the composer's readout line estimates how many more messages the student can send before starting a fresh chat would use less of their plan ("About 4 more messages before a fresh chat saves usage"). Long chats cost more per message because every request re-reads the whole conversation, so the web compares this chat's cost per message with a fresh chat that starts at this chat's first context size plus 8,000 tokens for a handoff note, priced as multiples of the model's input price (cache reads and writes, and the long-context surcharge some models charge). It learns how much the context grows per message and how many requests each message makes from the `context` events and the messages the student sent since the conversation began or was last reset (`/clear`, an agent swap). The first message is treated as a warm-up, because the agent usually explores the project then and adds far more context and requests than later messages do. The chat records the context size and the request count when that first message finishes, keeps them out of the per-message rates (which come from the later messages only), and assumes a fresh chat repeats the same warm-up as its own first message, written to an empty cache. The per-message rates count only messages whose turn has finished, measured to the context size at the end of the last finished turn, so a message still running cannot swing them. The count of messages left still compares the live context size with the restart size. The host keeps the warm-up and finished-turn figures with the other counts, so a reload or a restarted host keeps them, and a reset or a compaction clears them. A compaction (Claude Code's auto-compact or `/compact`, which the SDK marks with a compact boundary, or Codex's compaction, a completed context-compaction item) shrinks the context while the conversation goes on, so the chat core restarts the counts from the first figures after it: the start becomes that context size, and messages and requests start from zero, with nothing else cleared. A drop of more than half in the context size with no reset counts as a compaction too, for a driver that reports none. It is an estimate that assumes plan usage tracks API prices, and its tooltip and hidden sentence say so. It is hidden until at least two messages have finished (the first is a warm-up and is never used as the steady rate) and either the context has reached 60,000 tokens or five messages have finished, whichever comes first; the handoff button follows the same rule. It prices the model id the agent reported in the `context` event's optional `model` field, or else the setting with an alias such as `opus` spelled out as its API id. At zero it reads "A fresh chat would now save usage" in the warning look with the alert icon, and the polite status announces that once per conversation; the changing count is not read by assistive technology (section 25.8).

Added by the handoff task: starting fresh with a handoff note. When the fresh-chat estimate reads "A fresh chat would now save usage", a **Start fresh with a handoff** button sits beside it on the same line, so it never moves the microphone or Send; typing `/handoff` does the same at any time, in a Claude or a Codex chat, and the chat lists it among its slash commands. It is refused, as a swap is, while a reply, a card or a `!` command is running. The chat core runs it the same way for both agents. First it sends the agent a fixed request for a note in its reply, about 1,500 words at most, under the headings Goal, Current state, Decisions and why, Files involved, Tried and failed, Open questions, Next steps, and How to check the work; that turn stays in the transcript like any other. The agent never writes the file: the workspace agent saves the reply to `.portikus/handoffs/<UTC time>.md` in the project, never through a symlink, after adding the `.portikus/` ignore lines to `.git/info/exclude` where needed (section 7.2), so the note is never committed (section 12.5). If the turn fails or the reply is empty, nothing is saved or cleared and the student is told why. The note then appears in a review card docked where permission cards go, rendered as Markdown, with its path and three buttons: Continue, Edit and Cancel. The keyboard moves into the card and Escape is Cancel (section 25.8). Edit turns the note into a text field, and saving rewrites the file. Cancel keeps the conversation and the saved note. Continue resets the conversation as `/clear` does, with the same agent, model and settings, so the fresh-chat estimate starts again; it leaves a divider, "Fresh start from handoff", with a link that opens the note in the editor, and sends the note as the new conversation's first message: the note, its path, then "Continue from Next steps. Before acting, say in three lines what you understand the task to be." That message is marked "Sent by Portikus from the handoff", and it and the divider survive a reload. If that first message fails, the note stays saved and the divider offers "Send the handoff again", which sends the note as it is saved then if it still matches what was sent; if the file changed, the review card shows its current text first, and Continue there sends what it shows into the same fresh conversation. The divider keeps the note's path and a SHA-256 hash of the text sent; a recorded path is accepted only as a note under `.portikus/handoffs/`, and a note is never read outside that directory or through a symlink (section 24). A note waiting for review is shown again to a browser that reattaches. Agents may read `.portikus/handoffs/`, and the agent instructions say so. Nothing of the note is logged (STACK.md section 15).

Added by the automatic handoff task: an automatic handoff note, and a cold-cache-aware estimate. Codex reports no cache lifetime, so for GPT-5.6 and later the host assumes OpenAI's documented API default, a 30-minute cache that each request renews, and puts it in the `context` event; subscriptions are assumed to behave the same, and older Codex models report no cache. A timer in the chat host, so it works with no browser attached, writes a handoff note ten minutes before the prompt cache goes cold, while reading the chat is still cheap: for a one-hour Claude cache or the 30-minute Codex cache, never for Claude's five-minute cache. When it fires, nothing may be running (a reply, a card, a `!` command, a handoff or a swap), the student must have sent nothing since the last reply finished, the conversation must have used at least twice the size a fresh chat reaches after its own warm-up (this chat's first context size, plus 8,000 tokens for the note, plus what this chat's first message added; before the first message has finished, the first context size plus 8,000 tokens), and no automatic note may have been written in this idle period; if any of these fails it does not fire until the next idle period. It runs the same note step as the button, with the same request and the same save under `.portikus/handoffs/`, but shows no review card: the chat gets a notice, kept and replayed after the note's turn on reload, saying "While you were away, Portikus saved a handoff note so your next message doesn't re-read this whole chat.", with the note's path as a link to the editor, **Start fresh with it**, which starts the new conversation exactly as Continue does from the note as saved, and **Copy prompt**, which copies the new conversation's first message (the note as saved, its path and the continue line), read from the file by the host, and, when the browser refuses the clipboard, shows it selected to copy by hand. The host records a SHA-256 hash of each note when it is written. Before Start fresh with it, Send in a fresh chat from the saved note, or Copy prompt uses a note the student has not reviewed, the host reads the file and compares: if it is unchanged it goes ahead; if it changed, nothing is sent or copied and the review card shows the file's current text with Continue, Edit and Cancel, so nothing the student has not seen is sent as their message. Continue there sends what the card shows; if the student had a message waiting from the cold-send choice, it is sent after the note, and Cancel leaves it unsent in the message box. A note whose file is gone or unreadable is not sent, and the chat says so. Writing the note renews the cache, so there is at most one automatic note per idle period; a student message starts the next. A newer notice takes the buttons from older ones, which stay in the transcript. A host that restarts takes the timer up again from the cache figures and the conversation's growth (its first context size, messages and requests) it saved; with no saved first size, no note is written until the conversation has one again. The saved state holds each notice's id, note path and hash, never the note's text, keeps the 20 newest notices, and is rewritten only when what it holds changes. The request for a note, from the button or the timer, is marked "Sent by Portikus to write a handoff note". When the cache has gone cold and the newest notice has nothing the student sent after it, sending a message first asks where it goes: **Send in a fresh chat from the saved note**, the default and focused, starts the fresh conversation from the note and then sends the message as its second message; **Send here anyway** sends it into this chat; Escape closes the choice and keeps the draft. The message stays in the message box until it is sent after the note; if the fresh start fails, it stays there with a line saying it was not sent, and the conversation says why. The fresh-chat estimate prices the next message at the cache-write price while the cache is cold: it reads "A fresh chat would now save usage" when re-writing this chat's context costs more extra than a fresh chat's first message does, and its tooltip and hidden sentence add "The cache has expired." Codex prices follow OpenAI's API prices, since subscription metering is not published: a write at 1.25 times the input price for the 30-minute cache (OpenAI's prompt-caching guide), and a read at a twentieth of the input price for GPT-6.1 models ($0.10 cached against $2 input) and a tenth for older ones; GPT-6.1 doubles every price past 272,000 tokens. Nothing of the note or the notice is logged (STACK.md section 15).

Changed by #2864: a chat posts its plan windows to the workspace agent only when a `rate_limit_event` carries a seven-day figure, or when the SDK's usage request returns one. An event with no figure posts nothing, so it cannot replace the status line's figure with an empty report and switch the status bar to today's tokens and cost.

### 10.9 Agent-session baseline and review unit

Starting a coding-agent session from Portikus is a P0 review boundary. Before the agent begins modifying the selected project, Portikus must create or record a lightweight project baseline that can later answer:

> What changed during this agent session?

The baseline must be independent of Git `HEAD` because a project may already contain uncommitted work when the agent starts.

P0 requirements:

- associate the baseline with the agent session and project;
- capture enough project state to produce a session-change comparison;
- avoid modifying the project's Git history, index, branches, tags, or stash;
- provide a **Review session changes** action while or after the agent session exists;
- allow restoration to the pre-session project state through the recovery mechanism, with a recovery point of the current state created first when practical;
- treat ignored but project-relevant files according to the recovery-point policy rather than assuming `.gitignore` means disposable.

The implementation may reuse recovery-point infrastructure rather than introducing a second backup mechanism.

## 11. File browser

### 11.1 Project confinement

All file-browser operations must be confined to the selected project directory unless a future explicit feature permits browsing elsewhere.

Path traversal through `..`, symlinks, archive entries, encoded separators, or similar techniques must be prevented.

Added by Epic 59: file-name search. `POST /workspaces/:id/projects/:pid/file-search` with `{ query, limit }` (owner only) returns `{ paths, truncated }`: project-relative paths whose name or path matches the query, best matches first. The list comes from ripgrep in the project root, so `.gitignore` applies, hidden files and symlinks are left out, and the query is a filter, never joined to a path. The search is bounded by three seconds, 200,000 files scanned, four searches at once and 50 results, is cancelled when the browser hangs up, and neither the query nor the paths are logged. The query travels in the body, never the URL.

### 11.2 Tree operations

P0 file-tree operations:

- expand/collapse directories;
- create file;
- create directory;
- rename;
- move within the project (a move may replace an existing file when the
  student confirms, never a directory);
- delete file/directory with application-styled confirmation where appropriate;
- upload;
- drag-and-drop upload;
- download file;
- download directory/project as archive;
- extract a zip into a new folder beside it (§11.6).

Each file family (code, web page, style sheet, data, Markdown, settings, image, archive, PDF, document, spreadsheet, notebook, audio, video, font, lock file and secret) has its own glyph; other files show a plain page. A source file is a page stamped with a short language tag (`py`, `js`, `ts`, `c++`, `sh`, and so on) drawn as text, never a logo. Every file and folder icon is lightly tinted by family or language, and keeps 3:1 against every row background (section 25.8); magenta is kept for Git conflicts. Lock files are known by exact name; `.env`, `.pem` and `.key` files are secrets, with a key glyph and the strongest tint.

Rows are dragged with the browser's own drag and drop. A drag that starts on a selected row carries the whole selection in tree order, and the drag image reads "N items"; a drag that starts on an unselected row carries only that row. Dropping on a folder moves every carried item one at a time with the single-move rules and replace prompts, leaving out items that cannot go there. Dropping on a pane edge opens the first carried file as a split and the other files as top-level tabs, and skips folders, because a pane holds one item. The row menu of a selection holding files offers Open N files (N counts files only), which opens them the same way, beside the focused pane on its right edge; with no pane that can take a split, every file opens as a tab, and the result is announced in the tree's live region. A drop that would
leave the item where it is, or move a folder into itself, is refused and not
highlighted; the Move to dialog is the keyboard alternative. A rename or move
made in the files pane keeps the open tab of every file it moves, alone or in
a split, at its new path, with its unsaved text, diff baseline, cursor and
zoom; moves made by an agent or in a terminal are not followed. The project
download takes a repeated path to zip a selection of up to 100 files and
folders, named relative to their common folder (the menu's "Download N items
as zip"); the same size cap applies, and a selection whose names are too long
for one request is refused before it is sent. `GET .../extract/progress`
reports `{done, total}` entries of a running extraction, and "Extract here"
shows them on a progress bar.

A directory listing returns at most 2,000 entries per page with a
continuation token (the last entry sent, so a change between pages does not
shift the rest); the tree offers **Show more** for the rest. Added by
Epic 73: the Move to dialog shows a **Show more folders** button under its
folder list while the listing is cut short, and the file viewer, when it
takes a file's address version from its folder listing, asks for further
pages until it finds the file. A failed page ends that lookup, and the
viewer then shows the file without a version.

### 11.3 Hidden and generated files

The tree shows hidden and generated files by default, because students kept
looking for a dotfile that was there all along. The **Show hidden/generated
files** control turns them off, which reduces noise from the
generated/dependency directories below.

Examples the control hides:

```text
.git/
node_modules/
.venv/
dist/
build/
target/
__pycache__/
```

The user must have a **Show hidden/generated files** control, on by default.
As built, its label is "Show hidden and generated files". When everything in
a folder is hidden, the student's tree says "Nothing to show" and "Everything
here is hidden. Turn on Show hidden files to see it." The instructor's view of
a shared project has the same control, but it starts off, and its empty tree
says "No files to show." (a folder with nothing visible says "Empty folder").

Hiding a path in the UI must not make it inaccessible to the terminal or coding agent.

### 11.4 Live filesystem events

The workspace agent must monitor project filesystem changes.

Changes made by:

- coding agents;
- shell commands;
- Git;
- uploads;
- editors; or
- another browser connection

should appear in the tree promptly.

Target event latency is defined in the non-functional section.

The watcher does not follow generated folders (the names the tree hides,
section 11.3) or other common caches and environments: `venv`, `env`,
`.next`, `.cache`, `vendor`, `coverage`, `.gradle`, `.pytest_cache`,
`.mypy_cache` and `.tox`. The tree still shows those extra names. A project
with more than 20,000 folders, or whose first scan takes more than 10
seconds, is not watched at all: the agent closes that
watcher and sends one `{type: "watch_limited"}` frame instead of an error,
because a retry would scan the whole tree again. The browser then stops
reconnecting for that project, refreshes Files and Changes when the window
regains focus and after the student's own file actions, and the Files pane
says once: "This project is too large to update live. It refreshes when you
return to the window."

While a browser shows hidden files, the agent also follows the top-level
generated folders and the entries directly inside them, with a second watcher
that runs only while such a browser is connected; deeper changes inside them
wait for the next refetch.

### 11.5 Project-wide search

Project-wide text search is P0. It is primarily a friction-reduction feature rather than a teaching objective.

The implementation should use `ripgrep` or an equivalent fast workspace-local search mechanism and must:

- search within the selected project by default;
- respect sensible generated/dependency exclusions while allowing the user to include hidden/generated files;
- return file path, line number, matching line, and limited surrounding context;
- allow clicking a result to open the file at the matching line;
- cancel superseded searches;
- avoid blocking the workspace agent or browser on very large repositories;
- enforce project confinement and not follow search paths outside the selected project.

The panel offers Match case, Whole word and Regex. All three are off by
default, which gives a case-insensitive literal search. A regular expression
uses ripgrep's default engine, never PCRE2. A pattern ripgrep refuses (a parse
error, or a regex too large to compile) is a 400 `PATTERN_INVALID`; a search
that only met unreadable folders returns what it found.

As built, the workspace agent runs at most four searches at once (one agent per workspace). A search past that is refused with 409 `BUSY`, and the search panel says too many searches are running in this workspace.

Search must operate on the actual project files and update naturally as agents or tools modify them.

### 11.6 File API and storage

All file work happens in the workspace agent, behind the per-workspace bearer
token of §23.5 and the confinement rule of §11.1 (ADR 0013). The agent exposes
a directory listing, read, write, delete, make-directory and move under
`/projects/:slug`, and the control plane relays each one to the workspace
owner only, under the authorization rules of §5.2; an administrator asking for
a student's file gets a 404.

Writes are conditional. A file's version is a hash of its content, carried as
an ETag; a write must present exactly one of `If-Match` with the version the
client last read, to overwrite, or `If-None-Match: *`, to create. A version
that no longer matches is refused with 412 and the current version, and the
client resolves the conflict (§13.5). A write must not be applied in place: it
lands whole or not at all.

The agent enforces fixed limits: a file the editor opens or saves is at most
2 MiB, an upload at most 50 MiB, and one directory listing returns at most
2,000 entries and says when it was truncated. A larger file uses the download
path of §11.2 rather than the editor (§13.2).

A download of a file, folder, or project is capped at 1 GiB (Epic 12b). The
agent refuses a larger one before doing any work, with `FILE_TOO_LARGE`, and
the API cuts off a relayed stream that runs past the cap plus a fixed zip
allowance. Relayed reads and writes also have time budgets and a limit of
four at once for each workspace (§24.2).

A file read with `inline=1` is served for display in the browser (issue
#816). It serves only PNG, JPEG, GIF, WebP, SVG and PDF files, with the
type taken from the file name and never sniffed, plus
`X-Content-Type-Options: nosniff` and a `Content-Security-Policy` that
starts with `sandbox;`. A response without `Content-Length` is refused.
Images, SVG included, are drawn only through `img`. A PDF is fetched and
shown from an in-page blob, because Chrome's PDF viewer refuses a
sandboxed frame. A PDF over 50 MiB (`MAX_PDF_VIEW_BYTES`), or of unknown
size, is not buffered in the page and gets the download panel, "This PDF is
too large to show here"; the decoded bytes are counted as they arrive.

Changed by Epic 90 (#2598): the viewer and the inline read also cover
images `ico` (`image/x-icon`), `bmp`, `avif` and `apng`, drawn through
`img` like the others; audio `mp3`, `wav`, `ogg`, `oga`, `m4a` and `flac`
in the browser's own `audio` player; and video `mp4`, `webm` and `ogv` in
its own `video` player, with the same pinned type, `nosniff` and sandbox
policy. Each player is named by the file name. Neither the API nor the
workspace agent answers range requests, so a player cannot seek past
what it has loaded; an audio or video file over 50 MiB
(`MAX_MEDIA_VIEW_BYTES`), or of unknown size, is not loaded and gets the
download panel instead (in a course share, the panel without Download).
A file the player cannot play gets the same panel. The page's own
policy has no `media-src`, so media loads only from its own origin
through `default-src 'self'`. `tiff`, `heic`, `mov`, `mkv`, `avi` and
fonts stay with the download panel: browsers cannot show them reliably.

**Extract here** on a zip (issue #817) extracts into a new sibling folder
named after the zip, `name-2`, `name-3` and so on when taken, and never
`.git`; nothing is merged. Before extracting, the agent reads the whole
central directory and refuses the zip with `ARCHIVE_INVALID` (422) for an
entry with `..`, an absolute or drive-letter path, any symbolic link, a
password, zip64, a `.git` path part, or a Unicode path field that does
not match the name, and for a central directory that does not end
exactly at the end record. The limits are 1 GiB declared size and 10,000
entries, and free space is checked. The agent inflates stored and deflated
entries itself into a staging folder, counting bytes and entries as it goes
(§24.6), and stops when the request aborts or a cap is passed. A walk after
extraction refuses any `.git` path part or link.

The confinement rule is the one §7.6 already states for projects: the agent
walks the requested path from the held project directory, one component at a
time, and refuses a link that leads outside `~/projects/<slug>`. For a path
that does not exist yet the walk ends at its parent. Files are opened so that
the kernel itself refuses to follow a final symbolic link (§24.6).

## 12. Git integration

### 12.1 Git status

The file tree must display Git state for repositories.

At minimum, distinguish:

- untracked/new;
- modified;
- deleted;
- renamed where available;
- staged/unstaged state where the UI design supports it;
- ignored files when hidden files are shown.

Each changed file shows a coloured letter: M modified, U untracked, A added, D deleted, R renamed, and a conflict its own mark (section 12.8). An untracked file's name is also muted. A folder holding changes shows a dot coloured by the most important change below it (conflict, deleted, modified, renamed, then new), and a conflict folder shows the alert mark. The dot means the folder contains changes; its colour is a bonus and never the only cue. Every letter and dot carries the same words on hover as the row gives a screen reader.

Reading status or a diff runs nothing the repository or its config names: content filters, hooks, the filesystem monitor, external diff and textconv commands, the pager, SSH commands and credential helpers are all off, and the read takes no optional lock, so refs and the index stay as they were. A file whose attributes name a filter shows as Git reports it without the filter. A submodule shows as changed only when its recorded commit differs; changes inside its work tree are not looked into. A repository whose filter configuration cannot be turned off safely reports a Git failure instead of a status. The change review of an agent session (§12.7) reads under the same rule.

### 12.2 Git source of truth

Git status displayed by the platform must reflect actual repository state.

The platform must not maintain a competing source-control model.

### 12.3 Git operations

P0 does not require a graphical commit/branch/merge client.

Students may use:

- coding agents;
- Git CLI;
- GitHub CLI where installed.

Changes caused by those tools must update the UI.

### 12.4 GitHub

The base workspace should include Git and the GitHub CLI or an equivalent supported authentication workflow.

Authentication may be performed by the student.

The platform should not require the platform operator to possess the student's GitHub credentials.

### 12.5 Automatic recovery must not alter Git

The platform must not create automatic Git commits, branches, tags, or stashes as part of ordinary recovery-point creation.

### 12.6 Diff and change-review view

Diff review is a P0 capability because inspecting agent-created changes is part of the intended agentic-development workflow. The feature is for review and understanding; it is not intended to become a full graphical Git client.

For a tracked modified file, the default comparison must be:

```text
Git HEAD version → current working-tree version
```

The platform should use Monaco Diff Editor or an equivalent mature diff component.

A user must be able to open a file diff from at least:

- the file's Git-status decoration or context action in the file tree; and
- an aggregate project-level **Changes** surface.

The **Changes** surface must list the current repository changes with status and path, for example:

```text
Changes (7)

M  src/app.ts
M  src/auth.ts
A  src/middleware.ts
M  package.json
M  package-lock.json
A  .env.example
D  src/old-auth.ts
```

Selecting an entry must open the corresponding diff in the center pane.

P0 diff behavior must support:

- modified tracked text files: previous `HEAD` content versus current working-tree content;
- new/untracked text files: the current file displayed as added content;
- deleted tracked text files: the `HEAD` version displayed as deleted content;
- renamed files: old path → new path when Git identifies the rename;
- staged and unstaged changes without inventing a source-control state separate from Git;
- binary files: a clear non-text message such as `Binary file changed`;
- files with no `HEAD` baseline, including repositories with no commits, through an understandable added-file presentation.

The diff view must update when relevant filesystem or Git state changes. If a coding agent modifies a file while its diff is open, the view should refresh without requiring a page reload while preserving the user's scroll position and review context where practical.

The platform must place reasonable limits on interactive diff generation. Very large files, generated files, unusually large diffs, or binary content must not freeze the browser or control-plane service. When an interactive diff exceeds configured limits, the UI should explain the limitation and offer an appropriate raw-file or download path.

Added by Epic 96: a diff reply is capped at two side limits (1 MiB each) plus 64 KiB, counted after JSON escaping; every other agent reply keeps its 1 MiB cap (section 24.6). A tracked file inside a folder that was deleted shows as deleted, with an empty working-tree side.

P0 does **not** require graphical controls for:

- stage/unstage;
- commit;
- branch creation or switching;
- merge conflict resolution;
- discard hunk;
- interactive rebase.

Students may perform those operations through the coding agent or Git CLI. Any resulting changes must be reflected in the Changes surface and file tree.

A diff of a file whose two sides are byte-identical, such as a clean committed file opened from its tab, reports the status `unchanged` and the view says "No changes" in place of "Modified".

A file's diff view has a small "Compare with" button in the file header. It opens a menu: Last commit (the default), A Git ref…, or A recovery point…. A ref or a point is asked for in a small dialog. The ref the student types The ref is at most 256 characters, with no leading `-`, no control characters and no `..`, and is resolved to a commit with `rev-parse --end-of-options`. A recovery point is read only when the student presses Compare, because the read can take up to a minute (§15.8). The choice is local to the view and is never saved in the layout. There is no Changes list against a ref.

### 12.7 Agent-session change review

In addition to the Git `HEAD` comparison, P0 must support reviewing changes relative to the baseline created when a Portikus-launched coding-agent session began.

The session review must:

- show files created, modified, renamed, and deleted during the session;
- allow opening individual text-file diffs relative to the session baseline;
- distinguish the session baseline from Git `HEAD`;
- continue to work when the repository was already dirty before the agent session began;
- use the same large-file and binary-file safeguards as the Git diff view.

The UI should make the baseline explicit, for example `Changes since Claude session started`, rather than presenting session changes as Git changes.

As built: the session baseline holds tracked files and the untracked files Git would show, so Git-ignored files are left out of the session review, except `.env` and `.env.*` files at the project root. The diff's two sides are labelled "Session start" (or "Last commit" in the Git diff) and "Your changes" (Epic 25).

### 12.8 Branch, remote, and preservation state

Portikus must make the minimum Git state needed to understand whether work has been preserved visible without becoming a graphical Git client.

P0 should show, when available:

- current branch or detached-HEAD state (a detached HEAD shows its short commit id);
- count of working-tree changes;
- whether commits exist locally that are ahead of the configured upstream remote;
- whether the local branch is behind its upstream;
- whether no upstream remote is configured;
- whether the repository contains unresolved merge conflicts.

An example compact status is:

```text
main • 3 changes • 2 commits ahead
```

Conflict state must be conspicuous and must not be represented as an ordinary modified-file state. Portikus does not need a graphical conflict resolver in P0; the student may ask the coding agent to resolve conflicts or use Git CLI.

The purpose of this status is pedagogical as well as practical: students should be able to distinguish files that merely exist on disk, work committed locally, and work pushed to a remote repository.

## 13. File editing

### 13.1 Editor

P0 should use Monaco Editor or an equivalent embeddable editor with mature syntax support.

The project is not intended to become a complete VS Code clone.

Added by Epic 52 (ADR 0065): the editor has real code help, from language servers in the workspace, for Python, TypeScript and JavaScript (section 13.6). Monaco's own TypeScript, CSS and HTML language services stay out of the bundle. An administrator chooses which languages have code help, and a file of a language that is off is the plain editor described here.

Added by Epic 62: terminal and chat panes zoom on their own, like the editor: 50% to 300% in 10% steps, by Ctrl (Cmd on a Mac) + wheel over the pane or by the zoom buttons in its title bar, where the percentage button returns to 100%. A chat also takes the editor's zoom keys; a terminal leaves Ctrl+= and Ctrl+- to the shell. A terminal's zoom changes its font size, refits the grid and sends the new rows and columns to tmux. Each pane keeps its zoom through splits, moves, leaving the workspace, a workspace restart and a reload, and in any other browser or device: it is kept on the server with the student's own settings (section 7.5). The saved zoom applies before the pane first paints, so nothing jumps, and a terminal's first rows and columns sent to tmux are the zoomed ones.

Added by Epic 65: a student picks an editor colour scheme in Settings (Appearance). Each scheme is a light and dark pair that follows the page appearance. Portikus Light and Dark are the default and the only schemes held to the 4.5:1 contrast of section 25.8. The reference schemes (VS Code, IntelliJ, GitHub, Solarized, Catppuccin and High contrast) are copied exactly as published, with their licence notices shipped in the build, and their contrast is the student's choice. In every scheme the scrollbar's Git and problem marks keep the Portikus colours.

Also added by Epic 65: a file pane switched to Diff keeps the editor's zoom. The diff has the same bar under it with the zoom buttons and percentage, and the zoom keys and Ctrl (Cmd) + wheel work on either side of it. A file has one zoom, shared by Edit and Diff and kept by its project and path like a pane's (section 7.5): the diff opens at the editor's zoom, both sides zoom together, and a change made in the diff shows in the editor. The diff's bar has no language or code help status.

### 13.2 Editing scope

The editor should prioritize:

- text source files;
- `.env`;
- JSON/YAML/TOML;
- configuration files;
- Markdown;
- small scripts.

Large/binary files should open in a viewer or download flow rather than being forced through the text editor.

The editor has no minimap. Its scrollbar instead carries coloured marks for lines Git sees as added, modified or deleted, for warnings and errors, and for find matches, in the colours of the current theme.

A `.csv` file small enough to edit opens as a read-only table with View, Edit and Diff. The first record heads the columns. Each row shows its data-row number as a row header, and the column headers sort a view of the whole file (ascending, descending, file order). Sorting never changes the file and never saves. At most 1,000 rows and 200 columns are drawn, and the view says how many the file holds. A file that is not valid RFC 4180 CSV says so and offers its text.

### 13.3 External modification

If a file changes on disk while open:

- the UI must detect the change;
- the user must not silently overwrite newer content;
- the editor should automatically refresh if there are no conflicting local edits;
- conflicting local edits must trigger an understandable resolution path.

### 13.4 Markdown

Markdown files must support:

- editing the raw Markdown text;
- a rendered preview of the same file;
- both at once, side by side.

A Markdown tab is a split while it is being edited: the raw Markdown in
the code editor on the left and the rendered preview on the right. The
preview is read-only; the raw text is the only place a file is edited, and
the two sides stay on the same line: whichever source line is first on the
left is the first one showing on the right, and scrolling either side
moves the other.

Fenced code that names a language Monaco knows is highlighted with Monaco's tokenizer. The highlighter's HTML is never inserted: it is rebuilt from token classes and text only (§24.3).

Added by Epic 84: a link in the preview follows its resolved destination. A fragment stays in the page; a project-relative link opens that file, as before; an absolute or protocol-relative http or https address opens in a new tab with `noopener noreferrer`; any other scheme, `mailto:` included, and an empty link render as plain text. Remote https images keep loading as the content security policy allows.

The tab's one Diff button replaces the whole split with this file's
side-by-side diff against the last commit, the same way the Diff button
works on every other file tab. Turning it off brings the split with the
preview back.

### 13.5 Autosave and version-aware writes

Editor autosave is P0. It is a friction-reduction and data-safety feature, not a teaching objective.

The editor must:

- autosave text changes after a short configurable debounce;
- display clear transient state such as `Saving…`, `Saved`, or `Conflict`;
- use version-aware or equivalent conditional writes so stale browser content cannot silently overwrite a newer on-disk version;
- coordinate with filesystem events so changes made by an agent or second browser are not silently overwritten;
- preserve unsaved local text long enough to resolve a detected conflict;
- keep unsaved text when a file pane remounts, as a move into or out of a split or a rename does, whether autosave is on or off (with autosave on it is saved at once; the undo history is not kept);
- surface save failures clearly.

Two saves from the same version cannot both succeed: the workspace agent
compares the version and replaces the file one save at a time for each file,
and the later save gets `FILE_CHANGED` (HTTP 412) with the winning version's
ETag. The comparison reads the file on disk within the editor's size limit.
A file that has grown past it cannot match any version the editor holds, so
the save answers `FILE_CHANGED` (412) with no ETag, and the conflict view's
Keep mine then overwrites with `If-Match: *`, the deliberate replace that
takes the same one-at-a-time turn.

A write that fails because the disk or quota is full (`ENOSPC` or `EDQUOT`)
is `STORAGE_FULL` (HTTP 507) on every agent route, and the control plane
relays it as such. A failed save then says "Your home folder is full. Delete
files, then save again."; upload, new folder, move and project create say
"Your home folder is full. Delete files, then try again." Clone, template,
`git init` and duplicate answer `STORAGE_FULL` too when git or the copy reports
a full disk or quota, and the clone dialog says the home folder is full. A
write that stops short because the disk or quota filled is `STORAGE_FULL` too,
and the original file is kept; a truncated copy never replaces it.

An explicit keyboard save command such as `Ctrl/Cmd+S` may force an immediate save (it saves the latest edit, even one typed in the same instant), but students should not need to remember to save manually for normal operation.

Per-user preferences. Autosave on or off, the autosave delay, word wrap, the
terminal colour scheme, and the workspace timezone are settings of the
signed-in user, not of the browser. They are stored on the server, read and
written through `GET` and `PUT /me/settings`, and changed in Settings,
so they follow the student to any browser they sign in from. Word wrap
defaults to on. The terminal colour scheme is dark or light, and it is
deliberately independent of the page appearance: a student in a bright room
may want a light terminal on a dark page, or the other way round. Each
terminal carries its own colour scheme, chosen from that pane's menu and
stored with the terminal; the per-user value is the scheme a new terminal
starts in. The workspace timezone is an IANA zone name, `America/New_York` by
default; it is applied to the container at every start and to each new
terminal, so a change reaches a shell that has not been opened yet.

The page appearance, system, light, or dark, is a per-user preference too,
kept with the others and saved as soon as it is chosen. The browser keeps a
copy for the first paint and for the sign-in page; once the saved value
arrives it wins and refreshes that copy, and the workspace screen waits for
it so the page does not flash to the default.

Screen-reader mode is a per-user preference too, off by default: with it
on, xterm.js takes only typed keys and drops text that arrives without a
key press (an emoji picker, dictation, some on-screen keyboards), and bulk
output renders about half as fast. The default is the one constant
`EDITOR_SETTINGS_DEFAULTS.screenReaderMode` in the contracts package. When
on, every terminal and the check output run in xterm.js screen-reader
mode, and every Monaco editor, the diff editor included, runs with
`accessibilitySupport` "on"; when off, Monaco's support is "auto", not
"off". A browser cannot detect a screen reader, so in practice "auto"
behaves as off, but it keeps the editor's own name, which "off" replaces
with "The editor is not accessible at this time.". That name gives the
file and the way out, such as "Editor, src/app.ts. Ctrl+M makes Tab leave
the editor." (Ctrl+Shift+M on macOS, Monaco's key there), and each side of a diff is named the same way. A change applies
to open terminals and editors without a reload. It is set in Settings or
by the workspace page's first Tab stop, a skip-link-style button that is
hidden until focused, reads "Turn on screen-reader mode" or "Turn off
screen-reader mode", saves the setting at once, and announces the change
from a status region. The keys that are hard to discover and what xterm.js
and Monaco cannot do (section 25.8) are listed on the Help page under
`/help#student-keyboard`; Settings, Accessibility links there (Epic 25).

Added by Epic 80: Settings, Accessibility also holds two sliders for reading replies aloud (section 25.10), saved per student with the other settings: "Read-aloud volume", a whole percentage from 0 to 100 (default 100), and "Read-aloud speed", from 0.5x to 2x in steps of 0.25 (default 1x). Each shows its value beside the slider, which keeps its native keyboard use and carries a spoken value ("40%", "1.5 times normal speed"). A drag saves once, when the thumb is released; a key press saves each step. A "Test" button under the speed slider speaks a sample sentence at the chosen levels, and is not drawn where the browser cannot speak. Search finds both by "volume", "speed", "text to speech" and "tts". The API stores them in the same JSON settings as the other fields; a student who never set them has the defaults, and a stored value outside its range falls back to the default on its own.

Settings saves as it goes (Epic 25). Each preference is saved as soon as it
changes; a typed value, such as the autosave delay, is saved on blur, Enter
or when the dialog closes. One status line says "Saved", and the dialog has
only a Close button. A save that fails while the dialog is open shows its
error in the dialog; one that fails after it closed shows the danger toast
"Your settings change was not saved".

Profile. Settings opens with a Profile section. The display name, email,
sign-in name, and workspace label come from the institution sign-in and are
shown as a list of labels and values, not as fields. The student may add a GitHub username or https link, one personal
https link, and a PNG or JPEG picture of at most 1 MiB, read through
`GET /me/profile`, changed through `PUT /me/profile`, `PUT /me/picture`, and
`DELETE /me/picture`. The API reads the picture type from its bytes, stores
the picture on the users row, and serves it at `GET /me/picture` to its owner
only. The picture replaces the initials in the account menu button. The
links are saved like the autosave delay, on blur, Enter or close, and only
when valid: an invalid link shows its error and is not sent. A picture is
saved as soon as it is chosen. Links are
shown only as plain anchors with `rel="noopener"`. Nothing in the profile is
used for authorization, and picture bytes are never logged.

### 13.6 Code help

Added by Epic 52 (ADR 0065). The editor gives real code help for Python, TypeScript and JavaScript files. It comes from language servers that run inside the student's own workspace, not from Monaco's in-browser language services. HTML, CSS and JSON are the exception, under "In the browser" below.

**Features.** Six, and only these:

- completion;
- hover;
- go to definition;
- rename;
- format;
- diagnostics, shown as errors and warnings in the editor.

A **Problems** list, a tab of the right pane (section 8.4), shows the diagnostics of the files that are open. Alt+F8 and Shift+Alt+F8 go to the next and previous problem in the editor; F8 stays the page's key for notifications. It is not a project-wide list; the project-wide check is Checks (section 18.1). Signature help, find references, code actions, the outline and format on save are not built. Word-based suggestions are off, so every suggestion comes from a server.

**Servers.** Three server ids, each started on demand for one project:

| Id | Program | Files | Features |
|---|---|---|---|
| `python` | pyright | Python | all but format |
| `typescript` | TypeScript's own language server (`tsc --lsp --stdio`) | TypeScript and JavaScript | all six |
| `ruff` | `ruff server`, lint off | Python | format only |

Python Format goes to `ruff`, and the other Python features go to `python`. Format pressed while its server is not ready says "Format is not available right now." at the cursor rather than doing nothing. The programs and their pinned versions are in STACK.md section 10. They ship in the package's agent tree, so they need no image rebuild. A server that is not installed is "unavailable". Adding a language later is one table entry in the agent, one value in the contracts, one line in the web client's server map, a language id with its server mapping in `CODE_HELP_LANGUAGE_OF_SERVER`, a row on the Settings tab, image packages and tests.

**Where they run.** A server runs as the student, inside the workspace container, with its working directory set to the project's real path. This is scope, not a security boundary (sections 9.7 and 24.4): a server has the student's rights and no more, and a student can start the same programs by hand. For Python, the project's `.venv/bin`, or `venv/bin`, comes first on the server's `PATH`. TypeScript's automatic type acquisition is off, so a server never runs `npm` or uses the network. It is turned off twice, in the server's `initializationOptions` and by the agent, which tells TypeScript's server in `initialize` that the client cannot answer `workspace/configuration`, because an answer would override the setting. Each server starts under `prlimit` with a process limit and a raised out-of-memory score, as Checks do, and is stopped by killing its whole process tree. `prlimit` and `choom` are run by absolute path, so a project's own `.venv/bin` cannot stand in for them. Pyright gets a 1,024 MiB Node heap cap, and TypeScript's native server a 1,024 MiB soft Go memory limit. The workspace's memory limit is the ceiling, and the load test (section 25.2) may tune the heap caps.

**The wire.** Plain LSP (Language Server Protocol) JSON-RPC, one message per WebSocket text frame; the agent does the stdio framing. The browser opens `GET /workspaces/:id/projects/:pid/language-servers/:server`, and the API relays to the agent's `GET /projects/:slug/language-servers/:server`. Only the owner of the workspace may open the browser socket: not an administrator, an instructor, someone viewing a share, or a live-help helper (section 5.2). The API applies the global Origin check, re-checks the session every second and allows 4 of these sockets per workspace; a fifth closes with TOO_MANY_SOCKETS. A frame from the browser may be at most 1 MiB. A frame from the agent may be at most 4 MiB, so the agent replaces a larger server answer with a JSON-RPC error that carries the same request id. The API never reads a frame. Its close reasons are fixed strings of its own, except that it relays an agent's reason when it is exactly one of the two in `LANGUAGE_SERVER_CLOSE_REASONS` (`packages/contracts`). The agent reads only the first browser message, `initialize`. It overwrites `rootUri`, `rootPath`, `workspaceFolders` and `processId` (with the agent's own process id) and merges the server's `initializationOptions` and client capabilities over the browser's; everything after that passes through unread. No message body is logged anywhere (STACK.md section 15, ADR 0012), and a server's standard error is read and dropped.

**Close codes.** A language-server socket closes with one of these:

| Code | Name | Meaning |
|---|---|---|
| 4412 | REPLACED | Another window took this project and server |
| 4413 | IDLE | No browser message for 15 minutes, or this was the least recently used server past the cap |
| 4414 | CRASHED | The server exited and the agent did not cause it |
| 4415 | UNAVAILABLE | Not installed, the agent has no route, or too many crashes |
| 4416 | DISABLED | Code help is off for this server's language |
| 4429 | TOO_MANY_SOCKETS | The workspace already has 4 language-server sockets open; the browser retries with backoff |

Added by Epic 73: turning a language off in the site settings also closes that language's open sockets with DISABLED, as the check when a socket opens already does. Sockets of languages that stay on stay open.

**Lifecycle.**

- There is one server process per project and server id, started by the first socket.
- One window at a time. A second socket for the same project and server restarts the server and closes the old socket with REPLACED.
- A server stops when its last socket closes, with no delay, because every new socket restarts the server anyway. It is sent `shutdown` and then `exit`, and its process tree is killed after 3 seconds if it is still running.
- A socket with no browser message for 15 minutes closes with IDLE. The browser reconnects quietly at the next edit or when the window gets focus.
- At most 3 `python` or `typescript` servers run per workspace; `ruff` is not counted. Starting a fourth stops the least recently used one and closes its socket with IDLE.
- An exit the agent did not cause closes the socket with CRASHED. When the agent did not send the kill, the message says the server "may have run out of memory". Three crashes of one server in 5 minutes make it UNAVAILABLE for 5 minutes.
- When the agent restarts after a package upgrade (section 22.5), the browser reconnects the same way as after a crash. An older agent without the route answers 404, and the API maps that to UNAVAILABLE.

**What the editor does.**

- Only text models of files in the project (`pk:/<projectId>/...`) are synced to a server, never a diff side or a read-only text. The language comes from the file name.
- Sync is incremental. A file over 512 KiB is not sent, and the editor bar says "Code help is off for files over 512 KB". Diagnostics arrive pushed (pyright) or are pulled with `textDocument/diagnostic` (TypeScript).
- The client answers a server's `client/registerCapability`, `workspace/configuration` and `workspace/diagnostic/refresh` requests, and pulls the open files' diagnostics again on a refresh. It sends `workspace/didChangeWatchedFiles` when the project's files change on disk. The project watcher skips generated folders (section 11.4), so the agent also sends a server its own `workspace/didChangeWatchedFiles`, with created and deleted events, for the places installs land: the top level of `node_modules` and of each `@scope` folder in it for `typescript`, and the top level of `site-packages` in the project's `.venv` or `venv` for `python`. It watches only the folders on the way there, never a package's own files, and sends nothing before the browser's `initialized`. So a package installed after its import was opened clears the error within a few seconds, with no reload.
- Snippet completions and file operations are not requested. The client declines `workspace/applyEdit`, `window/showDocument` and `workspace/executeCommand` from a server.
- Hover and completion text is untrusted, because it can come from a docstring in a file the student copied. It is never trusted Markdown and never HTML. Only `http` and `https` links are kept, and they open with `noopener`; any other link becomes its text, checked against the links the editor's own Markdown parser finds, so an automatic link, a reference link and an email address the editor would make a `mailto:` link are plain text too. Every image form in Markdown is escaped, so none loads, because the content security policy allows `https:` images (section 24.3).
- Rename stays inside the project, changes at most 20 files and applies all or nothing. It opens a file that is not open as a tab, and it saves every changed file through the version-aware path of section 13.5, so a newer version on disk is never overwritten.
- Go to definition in another file of the project opens that file at the line. A target outside the project is not opened, and a short message says so.

**What a student sees.** The editor bar shows the server's state: starting, ready, unavailable, crashed or replaced. Editing never waits for a server.

- Unavailable and crashed show a Restart button. A crash says the server may have run out of memory when that is the likely cause.
- Replaced shows "Code help is on in another window" with a "Use here" button. This window does not reconnect by itself.
- Idle shows nothing. The next edit or focus reconnects.
- A file of a language with code help off (below) is the plain editor of section 13.1: no socket and no code-help status. The Problems tab is shown while at least one language is on.

**Languages with code help.** The administrator ticks one box per language on the Settings tab, under Student tools (section 20.1). The set is `settings.code_help_languages` (migration 0051, a text array), with the ids `python` and `typescript`; `typescript` covers JavaScript. A new site has both on. The server ids map to languages through `CODE_HELP_LANGUAGE_OF_SERVER` in `packages/contracts`, which is total over the server ids, so Python and Ruff follow `python` together. A language added later is off on every existing site until an administrator ticks it (ADR 0067). Changing the set is audited as `settings.code_help_updated` with `{from, to}` as arrays of language ids (section 24.11). The browser learns the set from the read-only `codeHelpLanguages` on `GET /me/settings`, and reads it again when the window regains focus. For each connect, the API reads the set fresh and refuses the socket with DISABLED when the server's language is off, before it dials the agent; the agent never learns the set (section 24.1). The browser opens no socket for a file of a language that is off, and shows no status for it. A DISABLED close stops only that language's servers, and the page does not retry it, while other languages keep running. A socket already open keeps running until it ends for another reason, and the next connect for that language is refused. Course profiles (section 8.7) do not change the set: code help is the same in Agentic and Traditional. The Settings page estimates the memory the ticked languages add per student and the students a server holds (section 25.2). Languages not yet shipped (Java, C and C++, SQL) are listed there as "Coming later" and cannot be ticked; the API answers 400 for an id it does not know.

**In the browser: HTML, CSS and JSON.** These use Monaco's own language services, which run in the student's browser as web workers. They need no server, no socket and no project configuration, so they cost no server memory, have no state in the editor bar, and are always on. The Settings tab says so in a sentence under the language list rather than offering a box. Each service's code and worker load only when a file of that language first opens; the editor's first load gains only the small registrations (about 7 KB compressed), and the main chunk is unchanged. What each gives:

- HTML (also Handlebars and Razor): completion, hover, format, rename of a tag pair and links. Monaco's HTML service has no diagnostics.
- CSS (also SCSS and Less): completion, hover, diagnostics, colours and rename.
- JSON: syntax diagnostics and format only. Comments and trailing commas are allowed. No schema is ever applied or fetched (`enableSchemaRequest` off), so a `$schema` address in a file makes no request (section 24.1).

Sizes added on first open, compressed with gzip (raw in brackets): HTML 198 KB (747 KB), CSS 247 KB (1.08 MB), JSON 4 KB (12 KB) for its mode plus its worker of 128 KB (433 KB) as before. The service code shared by the three, 143 KB (567 KB), loads with whichever opens first. They follow no site switch yet.

## 14. Application preview and port proxying

`docs/BROWSER-HANDLING.md` is the detailed design for this section, for
section 24.7, and for how a command-line tool in the workspace opens a
browser (the URL broker; a remote-browser fallback is not planned). It refines
what follows; where it is more specific, it controls. Epic 8 builds
its Part I, Epic 9 its Part II.

### 14.1 Goals

A user must be able to run a service inside the workspace and view it from the browser without configuring SSH tunnels or local proxy software.

### 14.2 No literal local-port requirement

The platform does not need to make remote port 3000 appear as the user's local machine `localhost:3000`.

Instead, it must provide an authenticated browser URL mapped to the workspace port.

### 14.3 Separate security origin

The trusted workspace application and untrusted student previews must use
different browser origins: a preview is always its own host, never a path
under the workspace application.

Recommended: put previews under a different registrable domain from the
workspace application, so that the browser treats the previews as a
different site from the application. The Public Suffix List is not
available for preview domains (section 24.3).

```text
portikus.example.edu
*.portikus-preview.net
```

A preview suffix on a registrable domain of its own is supported (Epic 76,
ADR 0085, section 24.3), and keeps previews a separate site from the
application. ADR 0018 had deferred it; ADR 0085 replaces that.

Many institutions cannot issue a second domain, so a deployment may put
previews under the same registrable domain:

```text
portikus.example.edu
<workspace-label>-3000.preview.portikus.example.edu
```

The workspace label is derived once, at workspace creation, from the
identity provider's `preferred_username` (lowercased, reduced to a DNS
label, stored on the workspace row, with a fallback when the claim is
missing); a course (LTI) account's username is the launch's
`preferred_username`, else the LTI custom claim `username`, else the part of
its email before the `@`, then its LTI user ID (the launch's `sub`), each
reduced the same way and skipped when it reduces to nothing, never random
hex while either exists. When the `-2`, `-3` suffixes run out, the later
fallbacks are each tried once, and an existing label never changes. The
label names the preview hosts and is pushed into the container as its
hostname at every start, so the prompt reads `student@<label>.<public host>`;
a failed hostname set logs a warning and the start carries on.
`docs/BROWSER-HANDLING.md` section 8 gives the exact host format.

In that arrangement two hosts count as the same site, which weakens two
browser protections: the SameSite cookie rule no longer stops a preview
page from making requests to the workspace application, and any host under
the domain can set a cookie with a `Domain` attribute that the browser then
sends to the workspace application ("cookie tossing"). The platform must
therefore not rely on SameSite or on origin separation alone:

- the session cookie carries the `__Host-` prefix, which forbids a `Domain`
  attribute, so it is sent only to the exact workspace-application host and
  cannot be set or replaced from a preview host (section 24);
- the API refuses a state-changing request that the browser marks as
  same-site or cross-site, checks `Origin` exactly when the browser sends no
  such mark, and checks `Origin` exactly on every WebSocket upgrade
  (docs/BROWSER-HANDLING.md section 16.1);
- the workspace application reads only its own cookies, the session
  cookie, the sign-in cookies (login, connector and LTI state) and the
  known-device cookie, and each carries the `__Host-` prefix, so none can
  be set from a preview host; a preview host reads only the preview
  cookie.

The exact DNS names are deployment-specific. A preview application must
not inherit privileged workspace-application cookies in either arrangement.

### 14.4 Authenticated access

Every preview request must pass through platform authorization.

The gateway must verify that:

- the requester is authenticated;
- the requester is authorized for the target workspace;
- the target workspace belongs to or is intentionally shared with that requester;
- the requested port is allowed.

There must be no unauthenticated public-preview mode in P0.

Added by Epic 48 (ADR 0063): a preview session tied to a live help
session admits only that session's helper, only while the session is
open and unexpired, the helper still shares a course with the student,
and the student has a browser open (facts at most 2 seconds old). Helper
navigations never record activity, so they never keep the workspace
awake.

Added by the 2026-12 security review (#2423): the preview authorization answer says whether the viewer is the owner or a helper. A helper's preview traffic, both requests and WebSocket upgrades, always goes through the session-tracked bridge, which closes it within 2 seconds when that access ends and leaves other authorized streams to the same port open. Changed by Epic 94 (#2728): the student's own preview traffic goes through the same relay, so their open streams also close within 2 seconds when their access ends, and are never cut while it holds. (sections 5.3 and 24.7). Closing a course ends live help for that course (section 5.2, #2415).

Added by Epic 84 (ADR 0086): the session-tracked bridge for a helper is a loopback relay in the API. The authorization answer carries `X-Portikus-Viewer: owner` or `helper`, and for a helper `X-Portikus-Relay: 127.0.0.1:<port>`, the relay the API holds for that preview session and port; Caddy sends the helper's requests and upgrades only there. Changed by Epic 94 (ADR 0088): every answer, the owner's too, names a relay and no viewer, and Caddy sends every preview request only to the relay (section 24.7).

### 14.5 WebSockets and modern dev servers

The preview proxy must support:

- HTTP;
- HTTPS-to-proxy with HTTP to workspace if desired;
- WebSockets;
- streaming responses;
- hot-module-reload connections.

HTTPS upstreams (Epic 24, issue #283, ADR 0041): a student server that
speaks HTTPS on its port, such as `vite --https`, previews like any
other. Changed by Epic 28 (issue #957): the agent never sends anything to
a listener while discovering it. The first time a preview of a port is
requested, from the Preview tab or the preview gateway's first request
for that port, the API asks the agent (`POST /listening/:port/probe`) to
settle the port's protocol. The agent asks in plain HTTP first (two
seconds), so a plain HTTP server answers a normal request, and only when
the answer is not an HTTP status line, or is a 400, completes one TLS
handshake (one second), with certificate checks off, with that socket at
its own loopback or bound address, never at an address the caller names;
racing requests share one probe. It caches the answer by socket inode, so
a restarted server is probed again, and publishes it with
`protocolKnown: true`; a completed handshake sets `protocolHint: "https"`.
Until then `protocolHint` is a guess from the port number (`http` or
`unknown`). System listeners and ports below 1024 are never probed. The
API remembers every probe answer, final or not, for 30 seconds per
workspace and port, and caches only a final answer beyond that; a failed
or unsettled probe leaves the guessed protocol standing. The memo for a
port is forgotten when its hint changes, or when a listener the API knew
as probed comes back unprobed, so a server restarted with `--https` is
probed again. Concurrent requests share one call, the call has a
3.5-second timeout, which outlasts the agent's three, and the memo is pruned as it goes and dropped with
the workspace. A workspace reports at most 1,024 listening services
(`MAX_LISTENING_SERVICES`): the agent trims to that, student listeners
first and then by port, and the API drops any longer frame and keeps the
previous list. `/preview/authorize` then sends
a second trusted header, `X-Portikus-Upstream-Scheme: https` (or `http`),
taken only from the listening registry. Caddy strips any client-sent
copy, and for `https` uses a TLS transport with certificate checks off
for that hop only, WebSocket upgrades included. The API's framing probe
speaks HTTPS to the same registry target. The browser still sees only
the platform's certificate.

The gateway passes the browser's `Host` header through unchanged, so a
development server that checks it sees the preview host. Every workspace
therefore sets, from the preview suffix: Vite's
`__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS=.<suffix>` (Vite 6.0.9 and later,
also 5.4.12 and 4.5.6, and everything built on it),
`NG_ALLOWED_HOSTS=*.<suffix>` (Angular server-side rendering),
`RAILS_DEVELOPMENT_HOSTS=.<suffix>`, `WDS_SOCKET_PORT=0` (Create React App
hot reload uses the page's port), `DANGEROUSLY_DISABLE_HOST_CHECK=true` (Create
React App with a `package.json` `"proxy"` would refuse the preview host
otherwise; only `react-scripts` reads it, and the gateway authorizes every
request, section 24.3) and `FORWARDED_ALLOW_IPS=*` (uvicorn trusts the gateway's
`X-Forwarded-Proto`; only the gateway can reach a workspace port, section
24). The controller writes them, with `PORTIKUS_PREVIEW` and
`PORTIKUS_PREVIEW_HOST_SUFFIX`, into `/etc/profile.d/portikus.sh` for login
shells and into `/etc/portikus/workspace.env` for the workspace agent's
unit, so the coding agent's chat and the processes it starts get them too
(an operator's `/etc/portikus/agent.env` is read after it and wins). The
workspace image installs `/etc/jupyter/jupyter_server_config.json` with
`ServerApp.allow_remote_access` on, so Jupyter accepts the preview host.
Next.js 16, webpack-dev-server, Django and Laravel read no variable; the
coding agent's instructions, the student guide and the in-app Help give
each one line. The framing probe (BROWSER-HANDLING.md section 12)
recognises the host refusals of Vite, webpack-dev-server (version 4's 200
answer included), Django and Rails, and the Preview tab shows the exact
line for each.

### 14.6 Preview tab

The center pane must support an application Preview tab.

The user may:

- select or enter a listening port;
- open the service within the center pane;
- open it in a separate browser tab/window.

In the "Open a preview" dialog each listening port is a bordered row with a trailing chevron, so it reads as a button. The Preview tab's toolbar holds the host, Back, Forward, Reload and Open in new tab; a "More preview actions" menu holds Copy URL, the frame width (one checkable item per width), Reset preview data and Show in Running.

"Reset preview data…" first asks for confirmation in the neutral (not red) confirmation dialog.

Added by Epic 75 (ADR 0084): a student can pick an element in an embedded preview and send it to an agent. The Preview toolbar has a pick button. The student first chooses the target, one of the open agent terminals and chats (with one open, picking starts at once; with none, the button is disabled and says why), then points at an element. Two files are written to `.portikus/pastes/<stamp>/`: `picked-element.md`, holding the page's port and path, the time, a short selector, the element's trimmed HTML, its matching CSS rules and some computed values, and `picked-element.png`, a screenshot drawn from the preview's own page. The files follow the drop folder's existing 7-day cleanup. A terminal gets the two quoted paths and a space, never Enter; a chat gets the files as attachments; the view then switches to that agent. A pick whose picture is over the size limit arrives without it, and the file says so. The screenshot library fetches the element's images from the preview's own origin, so an image from another site comes out blank in the picture. Pick mode stops if the app reloads or the target agent's pane closes. The button is hidden in a Traditional course and in an instructor's live-help view. Picking works through a Portikus wrapper page on the preview origin (BROWSER-HANDLING.md section 12.1), a pick can be sent only by that page (code on the preview origin can still shape what a pick contains), and the file says its contents came from the page and are to be treated as data, not instructions. Picked content is never logged.

Added by Epic 76 (ADR 0085): the preview suffix may be a registrable domain of its own, so an embedded preview is cross-site from the app (§24.3). A browser that refuses the partitioned cookie that an embedded preview then needs (real Safari does) must not show "Preview session ended". The API remembers each embedded bootstrap for 60 seconds, in memory, keyed on the preview host and the client address, and capped at 10,000 entries. A framed request (`Sec-Fetch-Dest: iframe`) with no preview cookie at all, on that host and from that address inside that window, is taken as a blocked cookie. The frame then shows "Preview blocked by your browser" with an **Open in new tab** link. A session that really ended still sends its revoked cookie and keeps "Preview session ended". The link goes to the Portikus page `/workspaces/:id/preview/:port/open`, which asks for a top-level grant with the usual CSRF-checked POST and replaces itself with the bootstrap address, the same steps as the toolbar's Open in new tab. A live-help (instructor) preview shows the same page without the link and points to the toolbar button, because its grant comes from another route. The page has a heading, sets the document title, and announces its wait in a polite live region. A preview opened in its own tab keeps working in every browser. The blocked-cookie message has not been tried on real Safari.

Added by Epic 84: the embedded bootstrap is a fetch, not a frame navigation. The Preview tab spends an embedded grant with a `no-cors`, credentialed, uncached fetch of the bootstrap address from the Portikus page, adding a random code `b` (16 random bytes, base64url) that it makes itself, and then frames the ticket-free `/__portikus/frame/?b=<code>`. So the 60-second memory above is keyed on the preview host and that code, not the client address: only a framed request carrying the matching code is shown "Preview blocked by your browser", and everyone else, a second client behind the same address included, gets the same page for a request with no preview cookie. A failed bootstrap fetch shows "That preview did not open" with Try again. A preview opened in its own tab still bootstraps by navigation (section 24.3).

Added by Epic 90: a preview request that carries no preview cookie at all, as from Postman or curl on the student's own computer, gets 401 with "Preview needs a Portikus sign-in": the preview needs a Portikus sign-in, and a link to the student Help topic "Testing an API from a preview" (`/help#student-preview-api`). That topic says to test from inside the workspace against `http://localhost:<port>`, and that copying the `__Host-portikus-preview` cookie into Postman is acceptable because it is the student's own credential and lasts only as long as the Portikus session. A request whose cookie is present but names no live session keeps "Preview session ended". The cookie cannot be turned off: it is what proves a preview request comes from someone allowed to see it (section 24.3). The blocked-cookie page above is unchanged.

Added by Epic 84: the picker's wrapper reads the Portikus origin from `/__portikus/frame/config.json`, which Caddy serves behind the wrapper's preview login check, hears start and stop only from its parent window at that origin, and posts only to it. Every pick carries a `pickId` that the Portikus page makes at start and every message echoes; both sides drop a message whose `pickId` is not the active one, so a late capture from a cancelled pick is never delivered. Messages stay `v: 1` with `pickId` required. When the wrapper begins a pick it sends `armed`; if no reply for that pick arrives within 3 seconds, the Portikus page ends pick mode, returns focus to the pick button and announces "Picking is not available on this page" (BROWSER-HANDLING.md section 12.1).

### 14.7 Port discovery

The workspace agent should detect listening TCP ports.

The UI may surface likely development ports automatically.

P0 should favor unprivileged application ports, normally `1024-65535`.

As built: a preview is refused for a port below `PREVIEW_PORT_MIN` (1024) or listed in `PREVIEW_DENIED_PORTS` (by default 22, 2375, 2376 and 5432, plus the agent's port). The preview then says "Port {n} cannot be previewed", explains that such ports, including ones kept for SSH, Docker and PostgreSQL, cannot be opened, suggests a port such as 3000 or 5173, and offers **Choose another port…** (Epic 25). The browser keeps no port minimum of its own: a terminal link to any port opens the Preview tab, and the API's policy alone decides.

### 14.8 Inactive preview

After a full workspace restart, a saved preview tab must fail gracefully until the application is restarted.

Example behavior:

```text
Nothing is currently listening on port 3000.
Start your application to reconnect this preview.
```

### 14.9 Terminal linkification and navigation

Terminal linkification is P0 because it removes repeated navigation friction from testing and debugging workflows.

Portikus should recognize at least:

- file/line references emitted by common tools, such as `src/auth.ts:73`, and open the referenced project file at that line;
- local development URLs such as `http://localhost:3000` or `http://127.0.0.1:8000` and convert them into the authenticated preview route for the corresponding workspace port.

Link handling must respect project confinement and preview authorization. Printed text must never be allowed to construct an arbitrary privileged control-plane URL or escape the selected workspace/project security boundary.

Added by Epic 84: one URL policy, chosen by the surface that shows the text, applies to OSC 8 hyperlinks and to detected links alike. In a workspace terminal a loopback address goes to the preview route, a file reference opens the file, a public http or https address on another host than Portikus opens in a new tab, and anything else does nothing. The root shell opens only that public case. Check output opens no links. Portikus's own host name is never a destination, on any scheme or port. A refused link shows one polite message, "Portikus does not open this address."

## 15. Recovery points

### 15.1 Purpose

Recovery points protect against accidental or agent-driven project changes without changing Git history.

### 15.2 Storage location

Recovery data must live outside the project's visible working tree.

### 15.3 Format

The initial implementation may use compressed project archives, preferably a fast modern compression format such as `tar.zst`.

The recovery format is an implementation detail and may later be replaced or supplemented by storage-native snapshots.

### 15.4 Contents

Recovery points should preserve files required to put the project back into the previous state, including ignored files such as `.env` when permitted by policy.

The system must not assume `.gitignore` identifies files that should be excluded from backup.

### 15.5 Exclusions

The platform should support a recovery exclusion mechanism, for example:

```text
.workspaceignore
```

Default exclusions may include dependency/build directories such as:

```text
node_modules/
.venv/
dist/
build/
target/
__pycache__/
```

The platform should preserve configuration and source files even when ignored by Git unless explicitly excluded.

### 15.6 Triggers

P0 recovery points should be created:

- periodically while an active project has changed;
- before project archive;
- before a platform-initiated destructive/reset action;
- on explicit user request.

Default periodic interval should be configurable. Fifteen minutes is a reasonable initial default, but implementations may debounce or skip creation when no filesystem changes occurred.

As built (Epic 10, §15.10): a point is also made before a restore, before an
administrator rebuilds the workspace, and before a Claude Code or Codex
session starts (§10.9). An administrator's replace of a whole home from a
backup (§24.9) first makes a point of each active project with the reason
`before-replace-home`. Reset Docker makes no point: it touches neither
`~/projects` nor anything a point holds, so a point would protect nothing.
A rebuild is the "platform-initiated destructive action" this list means.

Added by Epic 76: making a point on request is a background operation (§7.3).
`POST .../recovery-points` answers 202 with a `recovery-point` operation, so
a large project cannot pass a proxy's 100-second limit. A refusal (409 for a
pending operation or the point cap, 429 for the rate limit) answers at once,
gives the operation slot back and records nothing, so a reload shows no
second error.

### 15.7 Retention

Retention must be configurable and bounded by quota.

The initial pilot should keep a useful rolling history without allowing unlimited recovery growth.

### 15.8 Restore

Restoring a recovery point must:

- clearly identify the project and timestamp;
- warn that current files will be replaced;
- create a recovery point of the current state before restoration when practical;
- not alter Git through hidden commits.

A restore puts back the whole project, its `.git` folder included, so the repository returns to the state it was in at that point, commits and all. Portikus never makes Git commits for the student; the recovery dialog says so (Epic 25).

Added by Epic 76: a restore is a background operation (§7.3) answering 202. A double click joins the running restore. Since Epic 77, a restore refused for a pending operation (§15.6) answers a plain 409 `OPERATION_PENDING` and records no operation, so a reload shows no second error toast and the workspace's last finished record stays; a repeat sent while that check runs gets the same answer as the first request.

Added by Epic 78: creating a recovery point joins the same way. A repeat sent while the first request's checks run gets the same answer: 202 with the same operation, or the same refusal.

If a restore stops part way, the earlier files stay in a `~/projects/.portikus-aside-<pointId>` folder (§15.10). The student deletes it from the Recovery points dialog, not in a terminal.

A student can compare one file with its version in a recovery point. The agent reads only that file from the archive, checks the archive's recorded SHA-256 first, caps each side as Git diffs are capped (§12.6), and gives up after 60 seconds with `RECOVERY_READ_TIMEOUT`. Only one such comparison runs per workspace at a time; a second answers 429 `RATE_LIMITED` until the first ends.

### 15.9 File-level recovery history

P1 may expose earlier versions of an individual file derived from project recovery points.

This should allow a user to inspect or restore one file without rolling back the entire project. It must reuse the recovery system and must not create a separate hidden source-control mechanism.

### 15.10 Recovery storage and operations

Each workspace has a third Incus volume, `<instance>-recovery`, beside
`-home` and `-docker`. It is sized from `WORKSPACE_RECOVERY_SIZE_GIB`
(default 3, §19.1), mounted at `/var/lib/portikus/recovery`, and owned by
uid 1000 with mode 0700. The controller adds it to an older workspace at
that workspace's next start; if that step fails, the start still succeeds.
Rebuilds and Reset Docker leave it alone (ADR 0020).

A point is `/var/lib/portikus/recovery/<projectId>/<pointId>.tar.zst`,
mode 0600, keyed by project id so a rename does not orphan it. Its
`recovery_points` row (§26) holds the project, workspace, reason, time,
creator, size, SHA-256, a fingerprint of the tree, and an expiry. The
reasons are `periodic`, `manual`, `before-archive`, `before-restore`,
`before-rebuild`, `agent-session` and `before-replace-home`.

The workspace agent makes and restores archives, as it does every other
filesystem operation (ADR 0010). It walks the project with `lstat`, never
following a link, and passes an explicit file list to GNU `tar`, whose
output goes through Node's built-in zstd compressor. An archive holds
everything under the project, `.git`, `.env`, and Git-ignored files
included, minus the §15.5 defaults and whatever `.workspaceignore` at the
project root adds in `.gitignore` syntax; `!pattern` there re-includes a
default. Making a point never runs a Git command that writes, so HEAD, refs,
the stash, the reflog, and the index are untouched (§12.5). The agent holds
one lock per project and answers 409 `BUSY` to a second operation on it.

The fingerprint is a hash over the sorted path, type, size, mtime, mode,
and link target of every included entry. A periodic check passes the
latest point's fingerprint, and the agent writes nothing when the new one
matches. The worker runs periodic checks in a loop of its own, every
`RECOVERY_SWEEP_SECONDS` (default 60), over running workspaces and their
active, non-missing projects; a project is due when
`projects.recovery_checked_at` is older than `RECOVERY_INTERVAL_SECONDS`
(default 900). Retention gives every point an expiry of
`RECOVERY_RETENTION_DAYS` (default 14). After expiry, the worker deletes
points oldest first until the workspace's stored total is at or below 75%
of its allowance. The newest point of each project is never deleted. Once
per sweep the worker lists the archives on each workspace's recovery volume
and deletes any file older than one hour that has no `recovery_points` row,
at most 20 per workspace per sweep, stopping at the first failure. The
`.portikus-aside-*` folders a failed restore leaves in the student's home are
never deleted automatically, because they may hold the only copy of the
student's files. The Recovery points dialog lists them under "Kept folders"
while the workspace runs, each with its restore time, file count and size, and
deletes one after a confirmation that says its files go for good. The agent
lists and deletes only a real directory named `.portikus-aside-` plus a uuid,
directly in `~/projects` (never a symlink or file), under the project's
recovery lock, through `GET /recovery-asides` and `DELETE
/recovery-asides/:projectId/:pointId`. The control plane's owner-only routes
`GET` and `DELETE /workspaces/:id/projects/:pid/recovery-asides[/:rpid]` show a
folder for a project only when one of its recovery points, or one of its
audited `recovery.restored` rows, names the point id; a folder no point or
restore names (for example one from a deleted project) is shown nowhere. Each
delete is audited as `recovery.aside_deleted` with ids, file count and bytes,
never a path.

Restore checks the archive's SHA-256 against the row and refuses a
mismatch, then lists the members and refuses any absolute or `..` path
(§24.6). The agent extracts into `~/projects/.portikus-restore-<pointId>`,
a name discovery ignores, deletes every non-excluded entry of the project
without following links, moves the extracted entries in, and removes the
staging directory. The project directory itself is never replaced, because
its identity is the project's (§7.6). Excluded paths such as
`node_modules` are left as they are. The safety point made first is
required, except when it fails because recovery storage is full; then the
student may confirm again and restore without it.

The control plane exposes, for the workspace owner only,
`GET` and `POST /workspaces/:id/projects/:projectId/recovery-points` and
`POST .../recovery-points/:pointId/restore`. An administrator gets a 404,
because restoring a student's files would be silent impersonation (§20.2).
Listing works while the workspace is stopped; creating and restoring need
it running. Archiving a project makes a best-effort point first; permanent
delete removes the project's points. Launching Claude Code or Codex waits
up to 30 seconds for an `agent-session` point, then launches anyway, and
stores the point's id on the terminal. A restore is audited as
`recovery.restored`; making a point is logged, not audited. File names and
paths never go in logs or audit rows.

## 16. Docker behavior

### 16.1 Docker isolation

Each workspace has its own Docker daemon and Docker data.

The host Docker socket, if any, must not be mounted into student workspaces.

### 16.2 Docker persistence

`/var/lib/docker` should use a dedicated persistent, quota-controlled storage allocation where practical.

Docker data should survive ordinary workspace stop/start.

The workspace image pins Docker to the classic overlay2 store, so images
land on the workspace's Docker volume rather than in Docker 29's default
containerd image store on the root disk. The image health check refuses
an image that does not (section 22.4; issue #840).

### 16.3 Restart behavior

The platform does not need to guarantee that inner containers resume after the outer workspace starts.

Docker restart policies may function according to normal Docker semantics.

Students or agents may rerun:

```text
docker compose up
```

as part of normal work.

### 16.4 Reset Docker

The platform must provide an administrative or student-safe **Reset Docker** operation that can:

- stop the workspace as needed;
- discard the user's Docker data store;
- recreate clean Docker storage;
- preserve `~/projects`;
- preserve ordinary user files.

This action must use an application-styled confirmation and must be auditable.

As built (Epic 10, ADR 0021): the owner or an administrator calls
`POST /workspaces/:id/reset-docker`, which answers 202 and sets the
workspace's pending operation to `reset-docker`. The worker stops the
workspace if it is running, asks the controller to replace the Docker
volume, clears the operation, and starts the workspace again if it should
be running. With the instance stopped, the controller removes the `docker`
device with an ETag-guarded update, deletes the volume named exactly
`<instance>-docker`, creates a new one at the Docker size in Settings (`settings.workspace_docker_gib`), and
puts the device back; each step can be retried. The home and recovery
volumes are never touched. The request and its result are audited as
`workspace.docker_reset_requested`, then `workspace.docker_reset` or
`workspace.docker_reset_failed`. A second request while one is pending gets
409 `OPERATION_PENDING`. Since Epic 26 the new volume is a copy of the
current seed when there is one (section 16.6).

### 16.5 Docker status

The UI should expose understandable Docker resource/status information without requiring the student to parse daemon internals.

### 16.6 Docker pull cache and seed

Added by Epic 26 (issue #840, ADR 0045). Two things share Docker's cost
across workspaces.

**Pull cache.** Workspaces pull Docker Hub images through a pull-through
cache on the Portikus VM: Debian's `docker-registry` 2.8 in proxy mode on
the workspace gateway, `10.200.0.1:5000`. The second student to pull an
image downloads almost nothing from the internet, and the site stays under
Docker Hub's anonymous rate limit. The cache's storage is its own
fixed-size ext4 file at `/var/lib/portikus-registry.img`, mounted at
`/var/lib/portikus-registry` and sized by the install
question `portikus/registry_cache_gib` (default 20 GiB). Registry 2.8 has
no size cap; it expires blobs 7 days after first fetch, and the status
timer clears the whole cache when it passes 90 percent full. An
administrator can also clear it from the Docker tab (section 20.1).
The cache is an optimisation and never fails setup: when the answered size
would leave less than 10 GiB free on the main disk, setup makes the largest
whole-GiB cache that keeps the 10 GiB, and when not even 1 GiB fits it turns
the cache off (the file `/etc/portikus/registry/cache-off`), warns in its
output, and workspaces get no mirror. Added by Epic 28: the marker holds one
sentence saying why (the free space counted and the 10 GiB kept), which the
cache helper reports in its status and the Docker tab shows with how to turn
the cache back on; Clear cache does nothing while the cache is off, and the
API refuses it. The install question for the cache size uses setup's rule:
the free space beside the cache file plus the space the file already holds,
less 10 GiB. A workspace already running when the
cache turns off keeps its cache settings until its next restart; meanwhile
the gateway no longer redirects ghcr.io traffic, so its pulls fail plainly.
The cache file's space is reserved in full: setup and a clear reserve any
holes again, and the weekly fstrim leaves it alone because it trims only
the file systems in `/etc/fstab`.

**ghcr.io cache, on by default.** A second registry on `10.200.0.1:5001`
caches ghcr.io (GitHub's container registry). It is on by default (Todd's
ruling of 2026-09-30, migration 0033), because students push images from
GitHub Actions to the real ghcr.io and only pull public images inside
workspaces. While it is on, a workspace's `/etc/hosts` points `ghcr.io` at
the gateway and Docker trusts an internal certificate for it, so inside
workspaces `docker push` to ghcr.io, private ghcr.io images, and tools
other than Docker that talk to ghcr.io (curl, `gh`, ORAS) do not work, and
`docker login ghcr.io` reports success without checking. An administrator
can turn it off; the change reaches each workspace at its next start.

**Workspace Docker settings.** Before each start the worker tells the
controller whether to use the Hub mirror and the ghcr.io cache, each only
when the egress policy lets that registry's names through (section 23.6).
The controller, with the container stopped, writes `/etc/docker/daemon.json`
whole (the image's two settings, the overlay2 pin of section 16.2 and
`cgroup-parent`, which puts containers under the Docker slice of section
19.3, plus `registry-mirrors` only for the Hub mirror) and adds or
removes the ghcr.io certificate. A student's own edits to `daemon.json`
last until the next start. After the start a command inside the
container adds or removes the ghcr.io hosts line and keeps the student's
other lines; if `/etc/hosts` is not a regular file it is replaced by a
fresh one. If the cache is down,
Docker falls back to Docker Hub directly.

**Seed.** One global seed volume, `portikus-docker-seed`, holds a list of
images an administrator chooses (at most 30, total size capped by a
setting, default 8 GiB). A new workspace, a student's Reset Docker
(section 16.4) and an admin rebuild with Reset Docker get a Docker volume
that is an LVM-thin copy of the current seed: it costs no disk until
changed. The copy is sized at the configured Docker size plus the seed's
size (never below the seed volume's own size), and the seed's share is
recorded on the volume in the `user.portikus.seed-gib` key so later quota
changes count it. Only those three moments take the current seed; an
existing volume is never replaced behind a student's back. With no seed,
or when the copy fails, the workspace gets an empty volume as before and
the controller logs a warning.

A seed rebuild runs in an ordinary unprivileged workspace container from
the current default image, pulls each image through the cache, removes
containers and build cache, stops dockerd cleanly, and swaps the new
volume in. A seed over the size cap fails the build and the old seed
stays. Workspaces already copied from the old seed are not affected.

Added by Epic 28 (issues #931, #932). The Docker tab shows each image's
download size (compressed, for the host's platform), read by the cache
helper from manifests the cache already holds; it never fetches anything.
The helper keeps a size 120 days after the cache last held the image (at
most 1,000), and the tab shows a dash, read as "Not known", for an image
the cache never held. A meter shows the cache's use with its 90 percent
auto-clear mark, and another shows the seed's size on disk against its
limit. A seed list no administrator has set starts with the official slim
images matching the default workspace image: `node:<major>-slim` and
`python:<major.minor>-slim` (3.14 when the image was built with uv 3.14).
The API writes it at start, sets `settings.docker_seed_images_set` and audits
`docker.seed_images_defaulted`; reading the Docker tab writes nothing. When
the platform wrote the list, no administrator has changed it, and no seed
job was ever requested by anyone (read from the permanent
`docker.seed_job_requested` audit rows, because job rows are pruned after
120 days), the API also queues one first build. It does so only when the
newest host sample shows room: the pool plus the seed's size limit stays
under the 90 percent mark at which new workspaces are refused. It tries
every minute until done, and with no host sample yet it waits for one.
The platform never edits a list an administrator has set or emptied.
Sizes shown are the on-disk (unpacked) sizes a seed build measured, and
otherwise the download size. A per-image unpacked size counts layers shared
with other images once per image, so a list's total overstates the real
disk use. A digest-pinned name (`repository@sha256:...`) is matched to a
size by its manifest digest. When the default image changes and the list
lacks its matching images, the Seed card shows a notice with one button
(`POST /admin/docker/seed/match`) that replaces the old matching slim tags
with the new ones and queues a seed rebuild in one transaction. The button
is not offered, and the route refuses, when the estimated size, counting
measured sizes first, would pass the seed's size limit. The Docker routes
refuse with their own codes: 409 `CACHE_OFF` for Clear cache while the cache
is off, 404 `SEED_MATCH_UNKNOWN` when the image versions are unknown, 409
`SEED_ALREADY_MATCHES` and 409 `SEED_OVER_LIMIT` for the match route.

**Usage report.** The registry's notification webhook tells the worker
about each pull, and every hour the worker asks each running
workspace's agent for its Docker inventory (`GET /docker/inventory`). A
seed image counts as used in a workspace when a container references it or
another local image is built on it. The Docker tab shows, over the last
120 calendar days, today included, and as counts with download sizes,
images pulled that are not in the seed and seed images nobody uses. Rows
are kept 120 days, never less than the report's window (Epic 28, issue
#934).

Added by the 2026-12 security review (#2421): the production shared registry cache serves only public repositories. It uses anonymous upstream access or a public-read-only token. Configuration refuses any token that can read a private repository, and checks this when the credential is set. Authorization covers both manifests and blobs, including cached objects. Seed builds use verified public image digests. docs/INSTALL.md explains why: every workspace can use the shared cache and list its contents, so a credential that reads private repositories could give every student access to private images and any code or credentials inside them.

Added by Epic 85 (#2421): the check runs in the root cache helper, against Docker Hub, when a credential is set, once for a credential an earlier release stored, and again once a day for a stored credential (the status timer's runs find it due; #2775). It signs in with the token, lists the organizations the account belongs to, and lists the repositories in the account's own namespace and in each organization; any private repository refuses the token. When a token is entered, the check fails closed: a refused sign-in, an unreachable or slow Docker Hub, an unexpected answer, a redirect or too many pages refuses the token too. A refused token is not stored, and the reason shows on the admin Docker tab. A stored token is removed and the cache cleared once only on a real refusal: Docker Hub answering 401 or 403, or a private repository found (an earlier release's never-accepted token is also removed when its first check cannot be made). When the daily check cannot be made, because Docker Hub is unreachable or slow or answers unexpectedly or with a redirect, the stored token is kept, the helper logs why, and the next status run checks it again (#2775). Two limits are accepted. Access as a collaborator on another user's private repository cannot be detected, because Docker Hub offers no way to list it, so the operator must use a "Public Repo Read-only" token from an account that owns no private repositories and is a collaborator on none (docs/INSTALL.md says so). The organization list uses Docker Hub's `/v2/user/orgs/` endpoint, which its API reference does not document; if Docker Hub refuses it, every token is refused. The Docker Hub and ghcr.io caches run as separate system users, each able to read only its own configuration and write only its own storage.

## 17. Workspace reset and rebuild

### 17.1 Reset goals

A student may damage the workspace operating system while retaining valid project files.

The platform must provide a recovery path that does not require manual container repair.

### 17.2 Rebuild workspace

An administrator, and potentially a student through a guided P1 flow, may rebuild the workspace from the current approved base image.

A rebuild should:

- preserve the user's home/projects volume by default;
- optionally preserve Docker data;
- replace the system/root filesystem;
- reinstall/restore the workspace agent;
- reapply platform-required configuration;
- record the operation.

As built (Epic 10, ADR 0021): an administrator calls
`POST /admin/workspaces/:id/rebuild` with `{ "resetDocker": boolean }`. It
answers 202 and sets the pending operation to `rebuild` or
`rebuild-reset-docker`. If the workspace is running, the worker makes a
`before-rebuild` recovery point of each active project, then stops it. The
controller calls Incus's native rebuild from the current image alias; the
instance keeps its own devices, so home, projects, and recovery survive, and
Docker survives unless it was asked to be reset. The new image fingerprint
is stored as the workspace's image version, and the next start pushes the
agent token, hostname, timezone, and profile as any start does. A rebuild
also runs from `error` when the instance exists. It is audited as
`workspace.rebuild_requested`, then `workspace.rebuilt` or
`workspace.rebuild_failed`. The guided student rebuild stays P1.

### 17.3 User-installed system packages

Packages installed with `sudo apt install` persist across ordinary stops and starts because the same workspace root is reused.

They are not guaranteed to survive a deliberate workspace rebuild.

The UI/documentation must make this distinction clear.

P1 may support a declarative persistent customization mechanism such as:

```text
~/.workspace/packages.txt
~/.workspace/setup.sh
```

## 18. Verification, running services, and workspace status

### 18.1 Checks and test execution

Basic verification is P0 because independent checking is part of the intended agentic-development workflow. Portikus should reinforce that an agent's claim that software works is not sufficient evidence.

P0 must support project-level checks through one or more configured commands. Typical examples include:

```text
npm test
pytest
npm run lint
npm run build
```

Requirements:

- checks must execute as real commands inside the selected project;
- command output must remain visible to the student, preferably in an ordinary terminal or a terminal-backed check surface;
- Portikus must present an understandable running/pass/fail result without hiding the actual command or output;
- templates may provide check definitions;
- checks live in `.portikus/checks.json`, which Git tracks (§7.2); a new
  project gets a `.portikus/README.md` that explains the format with an
  example that must stay a valid checks file, and no check is written for
  it; the workspace agent reads it only when it is a regular file of at
  most 256 KiB, without waiting on a named pipe, and otherwise reports it
  as unusable like any broken checks file (§24.2);
- projects without configured checks must remain usable;
- an agent may run the same commands directly, and resulting state should be reflected when practical;
- test execution must obey ordinary workspace resource limits.
- processes the workspace agent starts for a student (checks, the Running pane, terminals, language servers, chat agents and their commands, and git) get the student's environment, without the agent's own settings such as `NODE_ENV`, so a check behaves as it does from a terminal (Epic 90, #2599).
- stopping a check stops its whole process tree as closing a terminal does
  (§9.7), and a check's output pauses for a slow watcher as a terminal's does.
- a run the student ends with Stop is state `stopped`, shown with a neutral badge, even when its command catches the signal and exits on its own. Any other death by a signal (the out-of-memory killer, a `kill` from a shell) is `failed` with exit code 128 plus the signal number. The exit frame carries a `stopped` flag so the output panel can tell the two apart (Epic 40).
- each finished run is kept (Epic 67): when it started and ended, how it ended (`passed`, `failed`, `error` or `stopped`), its exit code, and the last 64 KiB of its output. The workspace agent holds finished runs, the newest 20 per check and 100 in all; the API reads them from the agent with its own token whenever the student opens a check's history, and stores them in `check_runs` (migration 0055) under the project the caller owns, so one workspace's agent can never add runs to another workspace's project (§24.1). The newest 20 runs per check per project are kept and older ones deleted; a project's runs go with it. The Checks pane lists the selected check's history under the check list, newest first, with each run's badge, start time, duration and exit code, and shows a run's output as plain text on request. The history is owner only (`GET /workspaces/:id/projects/:pid/checks/:checkId/history` and `.../history/:runId/output`), still answers from what is stored while the workspace is stopped, and check output is never logged (STACK.md section 15). Instructors do not see it.

P0 does not require a universal test-framework parser, per-test graphical explorer, code-coverage UI, or IDE-style test debugging.

### 18.2 Running services and ports

A compact **Running** surface is P0 learning-support infrastructure. It should help a student understand the difference between files on disk and processes that are actually running.

The surface should show development-relevant runtime state such as:

```text
3000  node        Preview
5432  postgres    Docker
8000  python      Preview
```

P0 should include:

- detected listening ports;
- enough process/container identity to explain what is using the port when safely available;
- whether the service is associated with inner Docker where detectable;
- an authenticated **Open preview** action for eligible ports;
- clear indication when a previously saved preview is no longer running.

The Running surface is not intended to replace `ps`, `top`, `docker ps`, or a general process manager.

Each row shows the port in a fixed five-digit column (monospace, right-aligned), so every name lines up, then the process or container name with its tags (Docker, Can't be previewed, System service) on a second line, so the name keeps the row's width. A previewable row's first action is a visible **Preview** button named "Preview port <n>" for assistive technology; opening in a new tab and Stop stay icon buttons. The details panel under a selected row is a key-and-value list on the page surface, not terminal-styled. In the tabbed right pane (Files, Checks, Running, Monitor) the tab names the pane, so each pane's heading is kept for screen readers only and no title row repeats it.

Added by Epic 25: Checks, Running and Monitor each have a pane head row with an "About" toggletip at the start and the pane's actions at the end; Running's head holds the "Show system" checkbox, shown when there are system listeners or the box is ticked, and a row that cannot be previewed has a toggletip saying why. The right pane is a size container (the product's first `@container`), so each surface lays itself out from the pane's width, not the window's: below 18rem a Running row moves its actions to a second line, and the tabs tighten below 17rem. Checks that have never run say "Run a check to see its output here."

A listener owned by one of the student's own processes carries an optional `commandLine`, and its row has the same full-command disclosure button as Monitor (section 18.3). The workspace agent reads `/proc/<pid>/cmdline` only when the process's real and effective uid are the student's; system and Docker listeners carry none, and an older agent sends none, so the row shows no button. For these rows the agent also labels the process with the program name from that command line, the basename of its first word with no arguments (`node`, not the kernel's thread name `MainThread`), and the Stop dialog uses the same label; system and Docker rows keep the kernel's process name or the container name, and the full command line stays in the row's details. The API truncates it to 1024 characters. Like Monitor's, it goes only to the student and is never logged, audited or shown to an administrator (Epic 22).

The workspace agent finds listening ports by scanning `/proc` on a timer. A scan never starts while the previous one runs, and the timer scans only while a browser or the control plane watches the port events or a forward exists; `GET /listening` still scans on demand. A socket's owner is remembered from the last scan, and the `/proc/<pid>/fd` links are walked only for a new socket or an owner that has exited. Stopping a listener always walks afresh, and fails with `STOP_FAILED` rather than act on stale data when that scan fails.

### 18.3 Workspace status

A compact status surface should show information useful to non-technical users.

P0 should include:

- workspace state: starting/running/stopping/stopped/error;
- storage usage;
- basic CPU/memory usage where available;
- Docker health;
- agent availability/authentication status where safely detectable;
- active preview ports or a link to the Running surface;
- configured check/test status when a recent result exists.

Error messages must suggest a next action where possible.

The state is marked unconfirmed when Portikus cannot vouch for it. The worker records in `settings.controller_checked_at` each time it reaches the workspace controller. The API sends `stateVerified: true` on the Workspace only while that time is within the last two minutes; before any check, after a longer gap, or when the recorded time is in the future, it sends `false`. `STATUS_REFRESH_SECONDS` may be at most 60, half that window; a larger value stops the worker from starting. In every state, the status bar then shows a warning-toned "unconfirmed" with an alert icon inside the state button, and the button's accessible name adds "Portikus can't reach the workspace host right now, so this may be out of date." The state text itself is unchanged.

The "Your workspace" dialog, opened from the status bar, puts the state and its Restart and Stop (or Start) buttons first. Below them come "Storage", with one meter per class that also states its figure as text ("X of Y"); "Docker", with Reset Docker and a line saying what it throws away and what it keeps; the rebuild note; and a collapsed "Technical details" with the desired state, connections and image. While the workspace is in error, the dialog shows the error message and the same storage figures as the error screen (section 28).

As Monitor narrows, the PID column hides below 16rem and the Memory column below 14rem, so Command, CPU and the two action cells always fit; the Stop button still names the PID (Epic 25).

Added by Epic 101 (#3068, #3067): Monitor's Network line gives both caps in effect, "Network: up to U Mbit/s up, D Mbit/s down" (section 19.4), from the workspace view's `networkUpMbit` and `networkDownMbit`, and is left out while either is unknown. While the network guard has slowed the workspace, Monitor adds "Slowed to R Mbit/s up because it uploaded over T Mbit/s for W minutes" (or "down" and "downloaded") for each slowed direction, and the student sees a notice with the same words.

Stopping one process (Epic 21): the agent's `POST /processes/:pid/stop`
takes `{startTicks, force}`. It rereads `/proc/<pid>/stat` and `status`
first and refuses a gone PID (404 `PROCESS_NOT_FOUND`), different start
ticks (field 22 of `stat`, which catches a reused PID; 409
`PROCESS_CHANGED`), and a protected process (403 `PROCESS_PROTECTED`):
PID 1, anything whose real or effective uid is not the student's, and
the platform's own machinery, by PID: the agent itself, its
`tmux attach-session` clients (the PIDs the terminal registry spawned),
and the tmux server that holds the terminals (the main process of
`portikus-terminals.service`, found through the agent's own tmux
socket, never by the name `tmux: server`, which any process can take)
with its direct children, the pane shells, read from the parent links
in `/proc` at the moment of the stop. Stopping any of these closes a
terminal or breaks the agent. A program the student asked to run stays
stoppable, wherever it sits in the tree: everything below a pane shell,
and a program the agent starts on the student's behalf, such as a check
run (§18.1), with all its descendants. There is no list of protected
names. A "no server" answer is reused for 10 seconds by the
usage sample, but never by a stop. Otherwise it sends
SIGTERM, or SIGKILL when `force` is set, waits up to 3 seconds, and answers
`{pid, exited}`; a zombie or a vanished PID has exited. It never escalates
to SIGKILL on its own. The student reaches it through
`POST /workspaces/:id/processes/:pid/stop` (owner only, 409
`WORKSPACE_NOT_RUNNING` when stopped, one stop per workspace at a time with
409 `STOP_IN_PROGRESS`, shared with the administrator's stop, and 30 stops
per person a minute). Each usage row
carries `startTicks`, `stoppable` (false for a protected process) and
`commandLine`; an agent older than Epic 21 sends none of the three, and the
API reads its rows as start ticks 0, not stoppable, with no command line, so
Monitor shows them without Stop until the workspace restarts. `commandLine` is the student's own processes' `/proc/<pid>/cmdline` with NULs
as spaces, capped at 1024 characters, null for anyone else's. The command
line goes only to the student; it is never logged, audited or shown to an
administrator. Memory used is the cgroup's working set: `memory.current`
less `inactive_file` from `memory.stat`, as the guard counts it (19.4).

Added by the 2026-12 security review (#2444) and Epic 91 (ADR 0087): the
agent runs as the student, who can replace it, so nothing it answers
decides an administrator's action. The administrator's stop and kill of a
process go through the workspace controller (section 20.1), which judges
the outcome from the host's `/proc`, and the audit row records what the
host observed (`exited`, with `source: "host"`), never the workspace's
claim. Whether a process is protected is decided from host data too (section
20.1, 23.5), not from a list the agent supplies. A refusal, or no answer,
points the administrator to stopping the whole workspace, which also goes
through the controller. The agent's own error text never reaches an
administrator. The agent's stop route above serves only the student's own
stop and Monitor's tree stop, both through the API.

In Monitor, a row whose process is `stoppable` has a Stop icon button named
"Stop {name} (PID {pid})". It opens a confirmation, "Stop {name}?" with the
PID. If the process outlives the stop, the dialog stays open, says "{name}
is still running." and offers **Force stop**; nothing is killed until the
student presses it. Refusals show in the dialog in plain words ("That
program has already stopped.", "That process ID now belongs to a different
program. Refresh and try again.", "Portikus needs this process, so it
cannot be stopped here."). A stopped row leaves the list at once, the
result is announced, and focus moves to the list's heading. Focus also
moves to that heading whenever a new sample takes away the row that held
focus. While focus is inside the list, rows keep their order (new rows go
last) and the list sorts again when focus leaves it. A long name wraps
rather than being cut off. A row with a
`commandLine` has a disclosure button ("Show the full command for PID
{pid}") that shows the command line in a row below it, in the monospace
face. Monitor's sort is held by the right pane, so a notice or the status
bar can open Monitor sorted by CPU or memory, largest first; opened that
way, focus moves to the visible Monitor tab once the tabs are shown (not
while Find in files covers them). A throttle or memory notice that goes
away on its own while it holds focus hands focus to the work area; a
notice that never held focus moves nothing.

The Stop dialog offers "Also stop its N child processes" when the sample shows children; N counts parent links and, when the root leads its session, the rest of that session. Ticking it stops the process tree through `POST /workspaces/:id/processes/:pid/stop-tree`: every member gets the single stop's start-ticks and protected checks, a protected member is counted as left alone and never touched, and a tree stop never escalates to SIGKILL by itself. Its Force stop sends back the surviving PIDs with their start ticks, because the children are reparented once the root exits. The dialog also offers "Lower its priority instead", through `.../lower-priority`: nice +10 on every thread of every process in the tree, capped at 19 and never raised again from Portikus. The browser never sends a nice value. Usage rows carry `ppid` and `session` for the count (older agents default them to 0 and show no children). Both actions share the single stop's one-action lock, rate limit and owner-only rule.

Every Monitor row has the same height, with or without buttons. The actions sit in two fixed columns, the command disclosure first and Stop second, and a row without one of them leaves that cell empty (Epic 22). Added by Epic 62: rows are 26 px with 24 px buttons (the Running pane keeps 28 px), and a process's CPU or memory figure is amber and bold from 50% of the workspace's CPU or memory limit and red and bold from 80%; the cell also says "high" or "near limit" to screen readers, and a missing sample or limit is never tinted.

### 18.4 Recognized run/build commands

P1 may detect or configure common project commands, for example scripts in `package.json`, `Makefile` targets, or template-provided commands, and expose actions such as **Run**, **Test**, or **Build**.

When invoked, Portikus must execute the authentic underlying command in a visible terminal context rather than introducing an opaque proprietary launch mechanism.

## 19. Resource controls

### 19.1 Configurable quotas

All resource defaults must be configuration, not hard-coded assumptions.

Reasonable initial pilot defaults:

- CPU limit: 4 vCPU;
- memory limit: 6 GiB;
- persistent home/projects: 25 GiB;
- Docker data: 20 GiB;
- recovery storage: 3 GiB;
- process/PID limit: configurable defensive ceiling.

These values are starting points and must be validated by pilot telemetry. As built, the shipped workspace profile sets 2 CPUs, 4 GB of memory and 2,000 processes (`infra/ansible/site.yml`), so several workspaces fit on a small VM; sections 19.3 and 19.4 use those figures. The CPU limit is an amount of CPU time: a workspace with a limit of 2 may use 2 CPUs' worth and sees 4 CPUs (section 19.4).

### 19.2 Quota feedback

At approximately 80% utilization, the UI should warn the user.

Near a hard limit, the UI should identify the major storage class involved, e.g.:

- Projects and home;
- Docker;
- Recovery.

As built (Epic 10): the agent's usage sample reports `storage.home`,
`storage.docker`, and `storage.recovery`, each used and total bytes from
`statfs` on its mount, or null when the mount is missing. A stopped
workspace has nothing to measure, and the UI says the figures are available
when it runs. The status bar warns at 80% of any class and names it. At 95%
the message also names a next step: Reset Docker or `docker system prune`
for Docker, automatic removal of older points for Recovery, and deleting
files for Projects and home. The warning, like the workspace state beside it, is a bordered
button that opens the workspace dialog, and it keeps its warning or error
colour. Quotas are environment configuration in this
epic; changing them at runtime is Epic 11.

The status bar always shows two compact meters while the workspace runs
(Epic 21): "Memory {used} of {total}", the working set against the limit
(19.4), and "Disk {used} of {total}", the Projects and home volume. Each is a
bordered button with a small bar: Memory opens Monitor sorted by memory, Disk
opens the workspace dialog and its storage meters. A meter turns to the
warning tone with the alert icon at or above 85% of its limit and stays so
until use falls below 80%, so it does not flicker near the line; Disk turns
to the error tone at 95%. The bar shows a percentage, and the accessible name
carries the full figure in words and adds "nearly full" when warning
(Epic 33). The storage warning above keeps its own
wording and tone beside them. A meter with no figure is not drawn. The
meters use the same 30-second usage poll, which asks every 2 seconds until
its first sample arrives. Only a crossing is announced, never a new figure:
memory into warning through a status region of its own, so a storage change
does not repeat it, and storage through the storage warning's region. When
the bar is short of room the project path gives way first, with an ellipsis.

### 19.3 Denial behavior

Resource exhaustion must fail safely.

One student's CPU, memory, storage, process count, or Docker workload must not materially degrade other users beyond the capacity limits of the shared host.

When a workspace reaches its memory limit, the kernel kills the biggest process in it, and only that process: both the workspace agent's unit and the terminals unit set `OOMPolicy=continue`, so the rest keep running.

On images from 2026.09.11 the tmux server, every shell and every program started in a terminal run in their own unit, `portikus-terminals.service` (`tmux -L portikus -f /dev/null -D` as the student, `Restart=always` after one second, `TasksMax=1700`), so an agent restart or an out-of-memory kill of the agent leaves terminals open, and a terminal's runaway program cannot starve the agent of processes. The agent's unit has `TasksMax=infinity`; the container's `pids.max` of 2000 is its only ceiling. On images from 2026.10.1 Docker puts every container under `portikus-docker.slice` (the `cgroup-parent` in daemon.json, which the controller also writes before each start), capped at `TasksMax=1000`, so containers together cannot take the room the agent and the terminals need; each container's own scope stops at systemd's default of 15%, 300. The slice cap guards against accidents, not a determined student. A Check also runs under a 1,700-task limit (`RLIMIT_NPROC`, the same number as the terminals unit's `TasksMax`), so a fork bomb in a Check cannot starve the agent, which is not limited itself. The limit is per student user, not per Check: it counts every process the student owns, a Check will not start once the student already has 1,700, and terminals may starve while a bomb runs. Like the other caps it guards against accidents, not a determined student. The agent unit wants and orders after the terminals unit but never requires it, so a terminals restart never restarts the agent. No unit sets `OOMScoreAdjust` (ADR 0035).

On images from 2026.10.4 `/tmp` is a tmpfs capped at 1G and `/dev/shm` at 256 MB (earlier images cap `/tmp` at 512 MB), so a big temporary file fails with "No space left on device" instead of using up the workspace's memory. Tmpfs pages count against the workspace memory limit, so the cap is a quarter of the default 4 GB limit. Playwright keeps Chromium's shared memory in `/tmp`, and the 1G holds four workers taking full-page screenshots of pages up to about 6000 pixels tall.

### 19.4 Resource guard

Added by Epic 14.3 (ADR 0032). The guard slows a workspace that keeps its CPUs busy for a long time and marks one that keeps its memory near the limit, so a crypto miner or a long-lived site cannot hold the platform's CPU. Programs, mining pools and tunnel services are not blocked by name; the throttle, the memory flag and the acceptable-use statement (section 5.1) are the whole response.

**Measuring.**

- The worker samples every running workspace every 60 seconds, on its own loop beside the host sampler (ADR 0022). The numbers come from Incus through the controller's `GET /instances/usage`, never from the workspace agent, which the student controls (section 24.2). For each running instance the route returns its CPU time since start (`state.cpu.usage`), its memory working set, its CPU limit, its memory limit, its CPU allowance (null unless it differs from the full one), and a boot marker (Incus `state.pid`, the host PID of the instance's init, which changes on every boot, including a reboot from inside the workspace; null when Incus reports 0).
- The CPU limit N is N CPUs' worth of time, held in Incus as `limits.cpu.allowance` `<N*100>ms/100ms`, with N recorded in the user key `user.portikus.cpu_limit`. The workspace sees `limits.cpu`, which is 2N CPUs or every CPU on the VM if there are fewer, so Incus does not tie it to N particular CPUs (ADR 0032). CPU percentages, in the guard, the admin pages, the process list and the student's Monitor, are of N, so a workspace using its whole limit shows 100%. The workspace cannot see N for itself, so the API names it on each usage request to the agent. A workspace still running its old agent after the upgrade can show a CPU figure that is too low in Monitor until its next start, once its visible CPUs change. An instance that sets `limits.cpu` with no user key means N by it; it gets the three keys at its next start, at the next change to its limits, or when the worker next writes its allowance.
- Memory is the working set: Incus's usage minus the `inactive_file` page cache from the instance's cgroup `memory.stat`, so reading large files does not look like memory pressure. If that file cannot be read, the controller reports the usage with cache and logs a warning.
- No process list, command line or file name is read (section 20.1).
- Added by Epic 101 (#3066): the route also returns `eth0`'s byte counters since boot, `rxBytes` from `state.network.eth0.counters.bytes_received` (what the workspace downloaded) and `txBytes` from `bytes_sent` (what it uploaded), 0 when Incus has none. They reset at every boot, so a counter going down is a restart. No address, port or destination is read or stored (STACK.md section 15).
- Each sample is a row in `workspace_usage_samples` (section 26). A workspace's samples are kept when it stops. Samples older than the longest allowed window plus five minutes (245 minutes) are pruned each tick.

**Judging.** A rule fires when an average is strictly above its threshold, so a threshold of 100 turns that check off.

- A restart between two consecutive samples is a changed boot marker (when both samples have one) or a CPU counter that went down.
- CPU is judged across runs over a rolling window of wall-clock time, and usage is remembered across stops and restarts. The anchor is the newest sample at least one window old; with no such sample there is no decision yet. The CPU time used between each pair of consecutive samples from the anchor to now is summed. Across a restart, the later sample's whole counter counts, plus the time between the two samples, capped at one sample interval (60 seconds), times the CPU limit, as if the workspace had used every CPU before restarting. Stopped time has no samples and counts as no use. The average is the used CPU time divided by the time since the anchor times the CPU limit. So a student who runs 25 minutes and stops for one, over and over, is still throttled, while an honest restart in a quiet window adds at most one minute of assumed use. Because of that assumed use, the average recorded after a reboot from inside the workspace can exceed 100%.
- Memory is judged per run: the mean of working set over memory limit across the samples in the last window that were taken since the latest restart, and only when there are at least half a window of them. For memory, a gap of more than two sample intervals also counts as a restart, since a stop leaves no samples.
- A throttled workspace is still sampled but not judged for CPU again until the throttle is lifted; a flagged one is not judged for memory until the flag is cleared.
- Each tick a throttled workspace is judged for an automatic lift (Epic 21, #596). Only samples taken after the throttle's `at` count. The anchor is the newest such sample at least the lift time old; with none there is no decision yet. The average is computed as for the CPU judgement (the same restart rule, against the full CPU limit, not the throttled allowance), and the throttle lifts when it is strictly below both the lift percent and half the throttle's share. A throttled workspace cannot use more than its share, so without the second bound a busy workspace with a small share would lift and be throttled again in a loop. The student's `idleLiftPercent` is the smaller of the two, rounded down to a whole percent.

**Throttling.**

- A workspace whose CPU average is above the CPU threshold (default 80%) over the window (default 30 minutes) is throttled to the throttle share (default 25%) of its CPU limit. The throttle is Incus's `limits.cpu.allowance` written as a time slice, `<N>ms/100ms`, where N is the share times the CPU limit times 100 ms, rounded to a whole millisecond: 25% of a pilot workspace's 2 CPUs is `50ms/100ms`, half a CPU, which the cgroup shows as `cpu.max` `50000 100000`. It is never a percentage, which Incus treats as a soft weight that only applies when the host is busy. A slice of the whole CPU limit or more, such as a 100% share, slows nothing, and the worker writes nothing for it. A null allowance means the full slice.
- The database is the source of truth. Throttling writes `workspaces.cpu_throttle` (when, the average, the threshold, the window, the share and the allowance) and the audit row `workspace.cpu_throttled` in one transaction, then asks the controller to set the allowance (`PUT /instances/:name/cpu-allowance`, which accepts only `^\d{1,6}ms/100ms$` or null). Every tick the worker compares each running workspace's allowance in Incus with the row's share of its current CPU limit and writes it when they differ, so the throttle survives a restart of the worker or the controller and a lift reaches Incus even if the controller was down. Removing a throttle puts back the full allowance: the profile's, or the instance's own when it has its own CPU limit. A failed controller call is audited once as `workspace.cpu_throttle_failed` and retried next tick; the row stays throttled.
- The throttle lifts on its own after a quiet spell (above), at the next stop, or when an administrator lifts it. An automatic lift clears `cpu_throttle`, deletes the samples taken at or before the throttle, and audits `workspace.cpu_throttle_lifted` with `{reason: "idle", averagePercent}` in one transaction; the same tick gives Incus the full allowance again. The controller does the same before every start, unless the worker passes a held throttle's allowance with the start (below). When the worker records a stop by any path it clears `cpu_throttle`, deletes the workspace's samples taken at or before the throttle, so the next run starts a fresh window, and audits `workspace.cpu_throttle_lifted` with `{reason: "stopped"}`. An administrator's lift clears the row, deletes all the workspace's samples, and audits the same event with `{reason: "administrator"}`; the worker restores the full allowance on its next tick.
- The student sees a warning notice at once, with the numbers from the row (the student's `cpuThrottle` also carries `idleLiftMinutes` and `idleLiftPercent` from the settings row, both null when automatic lifting is off): the workspace was slowed because it kept its CPUs busy, what share it now gets, and that stopping and starting restores full speed or an administrator can lift it. When lifting is on, the notice adds "It returns to full speed on its own after {minutes} minutes under {percent}% use." Its **See what's using CPU** button opens Monitor sorted by CPU. It is dismissible for the page's life. There is no warning before the throttle. When a throttle the open page was showing goes away while the workspace is running, the page shows the toast "Your workspace is back to full speed" (a stop or restart clears the throttle too, and gets no toast). When the worker lifts a throttle because the workspace went quiet, it writes one notification for the owner, "Your workspace is back to full speed", in the same transaction as the audit row, whether or not a page is open; an open page shows the toast without recording it a second time. An administrator's lift writes the same notification for the owner.

**Memory flag.** A workspace whose memory average is above the memory threshold (default 90%) is flagged: `workspaces.memory_flag` (when, the average, the threshold, the window) and `workspace.memory_flagged`. Nothing is slowed, because memory already has a hard limit. The owner's workspace view carries the flag as `memoryFlag` (when, the average, the threshold, the window). The student sees a warning notice, dismissible for the page's life per flag: "Your workspace has been near its memory limit", "For {window} minutes it used more than {threshold}% of its memory. If it runs out, the biggest program is stopped.", with a **See what's using memory** button that opens Monitor sorted by memory. The flag clears at the next stop (`workspace.memory_flag_cleared` with `{reason: "stopped"}`) or when an administrator clears it (`{reason: "administrator"}`, which also deletes the workspace's samples).

**Settings and overrides.** The platform values are columns on the `settings` row, edited in the "Resource guard" section of the admin Settings tab, saved with **Save resource guard** (section 20.1). The section opens with the measuring period, which sets the averaging for both CPU and memory, then has four groups (Epic 25): "Slow down heavy CPU use" and "Flag high memory", then, inside a fold closed at first called "Advanced rules" ("Return to full speed, and holds"), "Give full speed back" and "Keep repeat cases slowed". A refused box inside the fold opens it. As built (Epic 53), the fields are labelled, in page order, Measuring period (minutes), Heavy CPU use (%), Speed while slowed (%), High memory (%), Quiet time (minutes), Quiet means under (%), Slowdowns before a hold and Hold period (hours), and the per-workspace guard dialog uses the same labels. The values are: CPU threshold (1 to 100, default 80), memory threshold (1 to 100, default 90), window (5 to 240 minutes, default 30), throttle share (5 to 100, default 25; 100 means the throttle changes nothing), the automatic lift's quiet time (`cpu_idle_lift_minutes`, 1 to 60, default 5) and quiet percent (`cpu_idle_lift_percent`, 0 to 100, default 10; 0 turns automatic lifting off), and the idle time of section 6.4. The two lift settings have no per-workspace override. Each workspace may override any of the others in the nullable jsonb column `workspaces.guard_config`, with the keys `cpuThresholdPercent`, `memoryThresholdPercent`, `windowMinutes`, `throttleSharePercent` and `idleStopMinutes` and, since Epic 28, `keepRunningMaxHours` (section 6.4); a missing key uses the platform value, as `quota_config` does. A change takes effect on the next tick.

**Throttle hold (Epic 24).** Stopping and starting used to lift every throttle, so a student could run a heavy load, get throttled, restart and repeat. Two settings bound that: `cpu_throttle_hold_after` (0 turns holding off, otherwise 1 to 10, default 3) and `cpu_throttle_hold_hours` (1 to 168, default 24). The worker keeps each workspace's recent throttle times in `workspaces.cpu_throttle_recent`, trimmed to the window. When a throttle is the Nth within the window, the row's `cpu_throttle` gains `held: true`, the worker audits `workspace.cpu_throttle_held`, and every enabled administrator gets one warning notification. A held throttle is not cleared when the worker records a stop: the worker passes the allowance with the start request (`POST /instances/:name/start` with `{cpuAllowance}`), and the controller sets it before the instance runs, so there is no moment at full speed. The automatic idle lift and an administrator's lift still work. The student's notice adds "It stays slowed after a restart because it was slowed {n} times in the last {hours} hours." The administrators' alert is titled "A student's workspace stays slowed after a restart", without the student's name; the Health tab shows whose it is. The Health tab and the Workspaces table show a **Held** tag beside **Throttled**. An administrator's lift does not clear `cpu_throttle_recent`, so a workspace lifted by hand can be held again sooner than one that started fresh.

**Per-workspace limits (Epic 24).** An administrator can set one workspace's CPU count (1 to 64), memory (512 to 262,144 MiB) and process ceiling (500 to 32,768) in the nullable jsonb column `workspaces.limits_config`; a missing key uses the site's value (below; before Epic 101, the Incus profile's). A worker sync, like the quota sync, applies the change and records it in `limits_applied`. The controller sets or removes the three CPU keys (above), `limits.memory` and `limits.processes` on the instance, never on the profile, and Incus applies them live to a running workspace. A CPU change does not lift a throttle that is below the new limit. The controller refuses more CPUs than the host has. Lowering memory below what the workspace uses makes the kernel stop its biggest process (section 19.3), and the dialog says so before Save. A CPU change while throttled rewrites the throttle's allowance from its share in the same transaction; clearing the CPU override recomputes it from the site's CPU count. A process ceiling above 1,700 does not raise the terminals unit's own `TasksMax` (section 19.3), and the dialog says so. The guard's averages use the instance's own CPU limit, so an override counts.

Added by Epic 91 (#915), split by Epic 101 (#3068): the same set holds an upload cap, `networkUpMbit`, and a download cap, `networkDownMbit`, each from 1 to 10,000 Mbit/s. Upload is what the workspace sends, Incus's `limits.egress` on its `eth0`; download is what it receives, `limits.ingress`. Incus cannot override one key of a profile device, so the controller gives the instance an `eth0` of its own: the profile's `eth0` copied in full, its parent and both `security.*_filtering` keys included, with `limits.egress` and `limits.ingress` set to the two values (a direction given as null keeps the profile's value). Both null removes that device, so the profile's applies again; the profile itself is never written. Incus updates only the limits of an existing NIC, so a change applies to a running workspace without a restart; `infra/tests/bandwidth.sh` checks on the rehearsal VM that the NIC stays up and that each direction keeps to its own cap. The start's isolation check (section 24.4) checks the instance's `eth0` as it checks the profile's: a bridged NIC on the workspace bridge with both filters on, and an instance's own limits only in whole Mbit/s within that range. Incus limits a NIC, not a destination, so traffic to the Docker pull cache, Squid and dnsmasq on the VM counts too, and a preview the student shares counts against the upload cap (accepted: 10 Mbit/s is plenty for one viewer). `PUT /admin/workspaces/:id/limits` without one of the two keys keeps that stored cap. Migration 0094 turned an existing single `networkMbit` into the same value both ways. The caps are fixed limits, not a penalty, so they raise no notice: the owner's workspace view and the admin workspace list carry the caps in effect (`networkUpMbit` and `networkDownMbit`: the override, else the site's value, lowered by a network throttle; null before the settings row exists), shown in the student's Monitor as "Network: up to U Mbit/s up, D Mbit/s down" and in the Users table's Network column.

**Site limits (Epic 101, Todd's ruling of 2026-12-13).** The site's workspace limits are columns on the `settings` row, edited in a "Workspace limits" section of the admin Settings tab: CPUs (`workspace_cpu`, 1 to 64, default 2), memory (`workspace_memory_mib`, 512 to 262,144, default 4,096), processes (`workspace_processes`, 500 to 32,768, default 2,000), upload (`workspace_network_up_mbit`, 1 to 10,000, default 10), download (`workspace_network_down_mbit`, 1 to 10,000, default 200), home volume size (`workspace_home_gib`, 1 to 1,024, default 25) and Docker volume size (`workspace_docker_gib`, 1 to 1,024, default 20). The bounds are those of the per-workspace limits and quotas. The worker's limits sync is the only writer of an instance's CPU, memory, process and network limits. Every 10 seconds it loads each workspace with an instance that is not provisioning, works out what the instance must have (`instanceLimits` in `packages/contracts`: each override, else the site's value, with a network throttle's rate taking the lower of the two in the direction it slowed), compares that with `limits_applied` and asks the controller for any difference; so a changed site value reaches every running workspace without an override within one tick. The Ansible profile values are only what an instance has before its first sync. The home and Docker sizes are read when a workspace is created and written into its `quota_config`; existing volumes keep their sizes. The root disk size and the disk speed limit stay in Ansible.

**Network guard (Epic 101, #3067, ADR 0089).** The guard also slows a workspace that keeps its network busy for a long time, such as a seeding torrent, judged one direction at a time.

- Measuring: the averages come from the samples' byte counters through one pure function, `usageOverWindow` in `packages/contracts/src/usage-window.ts`. Only the latest run counts (a changed boot marker, a counter going down, or a gap of more than two sample intervals starts a new one). The anchor is the newest sample of the run at least one window old; when the run began inside the window, its first sample, and the result is marked short. There is no figure with fewer than two samples or when the newest is more than two intervals old (stopped). Mbit/s is the counter's growth times 8, over the seconds between the anchor and the newest sample, over a million.
- Judging: a direction trips when its average over the guard window is strictly above its threshold and the window is not short. A tripped direction is throttled to its rate; the other is left alone, so a heavy download does not slow `git push`.
- Throttling writes `workspaces.network_throttle` (`{at, windowMinutes, up, down}`, each direction null or `{averageMbit, thresholdMbit, rateMbit}`), the audit row `workspace.network_throttled`, one notification for the owner, and one notification for every enabled administrator ("A student's workspace was slowed for heavy network use", without the student's name), in one transaction. The limits sync then applies it (above): the administrator's cap and the throttle are separate fields, so an administrator's edit during a throttle is kept and returns at lift.
- Lifting: on its own when, over `network_guard_lift_minutes` of samples taken after the throttle began (not short), each slowed direction averages below half its rate (`{reason: "idle"}`); at the next stop (`{reason: "stopped"}`); or by an administrator's **Lift throttle** (`{reason: "administrator"}`, which writes a notification for the owner). Each audits `workspace.network_throttle_lifted`. A lift deletes no samples, since the CPU guard reads the same table. There is no hold across restarts and no per-workspace override.
- Settings, in the Resource guard section: on or off (`network_guard_enabled`, default on), window (`network_guard_window_minutes`, 5 to 60, default 15), upload threshold (`network_guard_up_threshold_mbit`, default 5), download threshold (`network_guard_down_threshold_mbit`, default 100), upload rate while slowed (`network_throttle_up_mbit`, default 2), download rate while slowed (`network_throttle_down_mbit`, default 10), each 1 to 10,000 Mbit/s, and the quiet time before a lift (`network_guard_lift_minutes`, 5 to 120, default 15). A database check keeps each rate below its threshold.
- Docker pulls through the pull cache count, because Incus cannot tell destinations apart; a 15-minute window at 100 Mbit/s does not trip on normal pulls.

Added by the 2026-12 security review (#2470): the noisy-neighbour run of section 25.2 checks that these controls keep one abusive workspace from slowing its neighbours.

## 20. Administration

### 20.1 Admin capabilities

P0 administration must support:

- list users/workspaces;
- view workspace state;
- view last connection/activity time;
- start workspace;
- stop workspace;
- restart workspace;
- rebuild workspace;
- reset Docker;
- inspect quota usage;
- adjust quotas;
- adjust the disconnect grace period globally and per user;
- inspect active preview ports;
- inspect base-image version;
- view recent lifecycle/audit events;
- archive or disable a user workspace;
- revoke platform access;
- view the platform's own error, warning, info and debug log lines (Epic 19, section 24.11).

Added by Epic 50 (ADR 0064): in the Users detail panel, with account email on (section 5.3), an administrator can add a Dex user with an emailed set-password link instead of a shown one-time password, email an SSO invitation and resend it, email invitations from a CSV import, and send a reset link. The email boxes are unticked by default. An administrator can also edit a Dex user's email or username (`PATCH /admin/dex-users/:id`). Dex cannot change a password's email, so an email change deletes the Dex password and creates it again under the same Dex user ID with a random hash; the account keeps its id, its Dex subject and its workspace. It ends the user's sessions and revokes their links before Dex is called, then sets "must change password" or, with account email on, sends a set-password link to the new address and a notice to the old one. If the create step fails after the delete, the account fails closed and a retry creates the missing password. A username change happens in place and keeps the password. The install administrator, your own account and a disabled account cannot be edited this way.

Added by Epic 52 (ADRs 0065 and 0066): the Sign-in tab has a Courses group, beside the LMS group, that lists the LTI courses with their profile (`GET /admin/courses`) and sets one (`PUT /admin/courses/:courseId/profile`, section 8.7). Each change writes an audit row (section 24.11).

As built (Epic 53): the Settings tab has five sections, Epic 89 added a sixth, "Student data" (section 25.10), and Epic 91 a seventh, "Incident controls" (above), so the order is: "When workspaces stop" (section 6.4), "Resource guard" (section 19.4), "Student tools", "Acceptable use", "Student data", "Email and alerts" and "Incident controls". A sticky index links to them, and becomes a wrapped row of links when the page is narrow.

- Each section but Incident controls (whose switches save on their own) is its own form with its own Save, named for it: **Save stop times**, **Save resource guard**, **Save student tools**, **Save and ask everyone to accept**, **Save student data** and **Save email and alerts**. Nothing saves on a click. A changed field shows "Not saved. Was …", the footer counts the unsaved changes and says "Saved." after a save, and **Discard changes** puts the saved values back. A save sends only the fields that changed, so it never rewrites another administrator's concurrent change to another field. A value the browser can check is named under its field; a server refusal shows in the footer and keeps every edit. Save has `aria-disabled` and says why when there is nothing to save. A field edited while its save is in flight stays unsaved.
- The one action that saves without its section's Save is "Restore built-in text…" on Acceptable use, after its confirm, which stores null as Reset to default did.
- Email and alerts saves the account-email box first, then the notification job; if the second fails, the footer says which part was saved. The mail server is its own group and is set whenever any of its fields is filled in. The SMTP password and the ntfy token are never shown again, never quoted in a "Was" line and never in the leave dialog.
- Leaving the Settings tab with unsaved changes opens a "Leave without saving?" dialog that names the sections and how many changes each holds, never their values. The section index's `#` links do not ask, and closing or reloading the browser tab gets the browser's own prompt.
- While the read is pending, each section shows a skeleton in the shape of its rows. A failed read shows a notice with **Load again**, announced once.
- One site-wide "Last changed" line shows `updatedAt` of the platform settings. It moves with every section but Email and alerts, which a root job applies and reports on its own line, and also moves when the log level changes on the Logs tab.
- Student tools holds Code help and Voice input. Code help is a box for each language that is shipped (Python, and TypeScript and JavaScript) with its memory per student, and an estimate (section 25.2): memory per student and students per server, for a Traditional and an Agentic course, read from the server's total memory on the Health data. Without that memory it says "Server memory not known yet". The estimate is a worst case that counts memory only and does not cap anything. The voice-input switch (section 25.10) is in the same section.

As built (Epic 54): each of the Backups tab's four lists (backup sets, pre-change snapshots, kept homes and pre-change database dumps) has a checkbox on every row and a select-all box in its table head, and the selection covers the whole tab.

- A set the host's floor keeps cannot be ticked or deleted: with the keep count the host reports, the newest that many complete nightly sets are described by "Kept by the server: the newest 3 nightly sets" (the host's number); incomplete and requested sets do not count and can be ticked. A host that reports no count marks only the newest complete set, described by "The newest complete set is always kept". Select all skips these sets. A row whose delete is already waiting cannot be ticked either.
- A **Delete N selected…** button beside a list's heading opens one confirm. It names a single item by name, and several by count and kind only ("2 backup sets, 1 kept home and 1 database dump"), never a list of contents.
- The browser sends the existing per-item delete request for each selected item, one at a time. There is no bulk route, so each item is its own audited request (section 24.11), and one refresh follows the run.
- If some fail, the confirm stays open on the items that were not deleted, lists each with its reason in an alert region, and keeps them ticked. Pressing Delete again retries only those.
- The row's own **Delete** stays and deletes only that row, whatever is ticked.

As built (Epic 11, ADR 0022): revoking access and disabling are one action,
Disable account, which ends the user's sessions and preview sessions and
stops their workspace; an administrator cannot disable their own account.
Archiving a workspace stops it and keeps its data; an archived workspace is
never started until it is unarchived. Home and Docker quotas can only grow,
up to 1024 GiB each, and the worker applies the change; CPU, memory, and
process limits are shown but not edited (Epic 24 made them editable per
workspace; see below and section 19.4). An account is marked stale after
30 days without a sign-in (counted from its creation when it has never
signed in), or when another account with the same email signed in more
recently; nothing is merged automatically. An account that has never
signed in and is not stale shows a neutral "Not signed in yet" note
instead (issue #842). An administrator
sees a workspace's aggregates (CPU, memory, disk, port numbers, short
process names) but never its files, terminals, or process command lines.
Logs stay in journald; since Epic 19 (ADR 0036) the admin page's Logs
tab shows the platform's own lines from it (section 24.11).

Added by Epic 91: a single sign-on or LDAP account (one Dex signs in
through an upstream connector) has **Remove user…** last in its row menu
on the Users tab, confirmed by typing the account's name
(`POST /admin/users/:id/remove`). It has the safeguards of a Dex password's
Remove: never the administrator's own account, the last enabled
administrator or the install administrator. It disables the account,
ending its sessions and preview sessions and revoking its API keys, and the
workspace stays for an administrator to archive. The account's namespace
becomes `removed` (section 24.13), so it never signs in again and is never
enabled again: Enable answers 409 `ACCOUNT_REMOVED`, and neither the row
menu nor the bulk bar offers Enable or Remove for it. The row stays,
audited as `user.removed` with the connector. A course account and a Dex
password are refused here; a Dex password keeps its own Remove.

Added by Epic 101 (#3066, ADR 0089): the Users table gains CPU, Network and
Storage columns. CPU and Network are each workspace's average CPU percent
of its limit and Mbit/s down and up over a window of 1, 5 or 15 minutes
(default 5), chosen beside the other Users filters and remembered per
browser (the other filters are not), from the guard's
samples through `usageOverWindow` (section 19.4); a window cut short by a
restart is marked, and the hover shows all three windows and the caps.
Storage is the workspace's thin-pool use (root, home, Docker and recovery
volumes), read by the lvm role's root timer with `thin_ls` against a pool
metadata snapshot into `/run/portikus-thin-volumes.json`, mapped to
workspaces by the controller and carried in the newest health sample's
`host.volumes`; older samples drop it as they drop `instances`. It counts
pool blocks, which is what fills the disk, and so can differ from
Monitor's file sizes; the column help says so. The list sorts by these
columns in the API (`GET /admin/users?sort=cpu|network|storage&window=1|5|15`),
Network by down plus up, blanks last. The figures are administrators'
only; a student sees only their own throttle. The Settings tab gains a
"Workspace limits" section for the site limits of section 19.4, and the
Resource guard section the network guard's settings. The workspace detail
panel shows **Throttled (network)** with the reason and a **Lift throttle**
for it, and the shared markers carry it.

Added by Epic 14.3 (section 19.4, ADR 0032): administrators see throttled
and flagged workspaces as **Throttled** and **High memory** tags in the
Workspaces table and in a "Resource guard" section of the Health tab
(`GET /admin/health` carries `guard`). The workspace detail panel shows
the guard state and the last activity time, with **Lift throttle**
(`POST /admin/workspaces/:id/lift-throttle`) and **Clear memory flag**
(`POST /admin/workspaces/:id/clear-memory-flag`), each answering 409
when there is nothing to lift or clear, and a dialog for the workspace's
guard and idle overrides (`PUT /admin/workspaces/:id/guard`, each key a
number or null to remove it). The Settings tab edits the guard
thresholds, window, throttle share, the automatic lift's quiet time and
percent, and idle time, and the acceptable-use statement with **Reset to default** (section 5.1).

Added by Epic 21 (ADR 0037): an administrator can read a running
workspace's heaviest processes and stop one. The list comes from Incus
through the worker, never from the workspace agent. **Refresh**
(`POST /admin/workspaces/:id/processes/refresh`, 202, 409 when the
workspace is not running) records a request; the worker, within a second,
asks the controller (`GET /instances/:name/processes`), which reads the
instance's cgroup tree and `/proc` on the host, running nothing inside the
instance and writing nothing, and returns the top ten
processes by CPU over one second and the top ten by resident memory,
each with PID, uid, short name (control characters replaced, at most 15
characters), start ticks, CPU percent of the instance's CPU limit,
resident bytes and whether it is protected (PID 1, not uid 1000, the
oldest process of the agent's or the terminals' unit, or a child of one of
those by the parent PID the host reports: the attach clients and the pane
shells; ADR 0087). The agent is not asked. `GET /admin/workspaces/:id/processes` returns
the latest snapshot, with `takenAt` null until it is served and `error`
set to a code when it could not be read. Snapshots are deleted after an
hour. **Stop** (`POST /admin/workspaces/:id/processes/:pid/stop`, body
`{startTicks, force}`) never calls the agent (ADR 0087, Epic 91). The API
writes a `workspace_process_stops` row and waits up to 18.7 seconds (the
worker's 3-second start window, the controller's 12-second deadline, 1.5
seconds more for the worker to hear it, a poll tick and 2 seconds of margin);
the worker, within a second, asks the controller
(`POST /instances/:name/processes/:pid/signal`), which finds the process
on the host by PID and start ticks, refuses a protected one, sends SIGTERM
(or SIGKILL for `force`) with `kill` run through Incus exec as uid 1000,
ignores the exec's own answer, and watches the host's `/proc` for up to 5
seconds (1 for SIGKILL). The answers are 200 `{pid, exited}`, 404
`PROCESS_NOT_FOUND`, 409 `PROCESS_CHANGED`, 403 `PROCESS_PROTECTED`, or 502
`CONTROLLER_UNAVAILABLE` when the signal could not be sent or no answer
came, which is audited too (section 24.11); the dialog then points to the
workspace's Stop. A request the worker
has not started within 3 seconds is answered as failed and never sent. The table sorts by CPU or memory, the
sorted column's button shows an arrow, and a protected row says
"Protected" in its Actions cell with the reason for screen readers. When
the process exited, the student
gets a notification, "An administrator stopped a process in your
workspace", naming no process; a stop the process survived tells the
student nothing but is still audited. Like Monitor, the Processes table
keeps a fixed Stop column, so a row without Stop leaves that cell empty
(Epic 22).

The admin area has no minimum width and is checked at 560 px. Below
35rem the page rail folds into one control (section 20.1, "Added by Epic
64"), and the page itself never scrolls sideways. When the scrolling content is narrower than 45rem, the
Users, Logs and Audit tables scroll sideways in their own box, a labelled
focusable region that arrow keys scroll, and their header stops sticking.
A control focused by keyboard inside one of these tables is scrolled fully
into view. In a window under 30rem tall the whole admin page scrolls. The
workspace turns its side panes into drawers below 56rem (section 8.1). No page keeps a
1024 px floor: every page reflows at 320 px, and a trackpad pinch over a
terminal, chat or editor pane zooms that pane, as Ctrl + wheel does, rather
than the page.

Added by Epic 33: the admin page keeps the app header to the wordmark,
"Administration" and the account menu. Under it, a frame holds the page
rail on the left and the page's content beside it (Epic 64 replaced the
tab strip with the rail). Text and forms keep their own measure;
tables use the full width.
The rail's entries are links, one per admin path, with `aria-current` on
the current one. Each shows its icon and its whole name. In forced-colours
mode the current entry, and the current workspace tab, carries a bar and
is semibold, without shifting any entry.
Added by Epic 91 (#2539): a **Search settings** box sits in the header,
before the Assistant button, in a `search` landmark; its results hang under
it as a menu does, and a click elsewhere or Escape closes them. Below 35rem
the header has no room for it, so it moves to the top of the rail, above the
section control, and its results take that control's place (the rail itself
has no height to spare at 800 px). It
searches a fixed index of the admin UI's own labels in the browser: each
tab's name, the sections inside it, and a few synonyms ("mail" and "smtp"
find Email and alerts, "idle" finds When workspaces stop); it reads no user
data and sends nothing to a server. Matching ignores case and accents and
ranks a whole name first, then a name's start, a later word, a synonym, and
the tab's name; at most eight results show, and the Root shell entry shows
only where root shells are offered. The box is an ARIA 1.2 combobox: focus
stays in the input, the results are a `listbox` it names with
`aria-activedescendant`, the arrow keys move through them (wrapping), Enter
opens the active one (the first, when none was moved to), a polite status
says "N results" or "No results", and Escape clears the box, then returns
focus to where `/` found it, or leaves it in the box when Tab or a click
brought it there (section 25.8). `/` focuses the box only while keyboard
focus is inside the page's content or its rail, and not from a text field,
text area, select or editor, while a dialog or a menu is open, or with
Ctrl, Alt or Command held (not Ctrl+K, which browsers use); section 25.8
gives the reason.
Choosing a result opens `/admin/<tab>#<section id>` and puts focus on the
section's heading, or on the control the entry names, such as **End every
session…**. The LDAP carry-over is offered only while LDAP is the sign-in
provider in force. A section that has no box on the page at the width shown
lands on the tab's heading once the wait for it ends, and focus a person has
moved elsewhere in the meantime is never taken. The Users tab's network limit
is found at the tab itself ("bandwidth", "network limit"), because its column
steps aside in a narrow table (below 50rem). Back and Forward to an address
with a section jump to it, and an address names only a section the index
knows of the tab it is on; any other address, or one that does not decode,
names nothing. The ids are stable (`AdminGroup`'s `id`, the Settings
`SECTIONS`). A unit test checks that each index entry's id is written as an
`id` in its own tab's code, and the browser tests visit every tab and check
that each section is drawn and takes focus after a jump.
Only the content inside the frame scrolls, compact in density, with a
stable scrollbar gutter. The header and the rail never move. Table
headers stick at the top of the scrolling content. Panels kept in view beside long lists cap their height to the
scrolling area's height less the content padding. Where the content is
narrower than 56rem, the Users detail panel stacks under the table
instead of beside it. The Settings dialog's
section pane also reserves a stable scrollbar gutter, so content does
not shift between
tall and short tabs. `AdminGroup`, at heading level 3 or 4 with an
optional description, is the one card frame for admin groups and their
parts. Every sortable table, the Users, Logs, Audit and Processes
tables and Monitor included, uses the shared sort header in
`apps/web/src/table/`, which carries `aria-sort` and announces
"Sorted by …" through a polite status region;
Audit sorts by Time only, because it is paged on the server. The Users
table has a per-row "more" menu for the lifecycle actions.

The admin page is one frame (Epic 18): its heading, tab navigation and tab
content fill the frame, with text and forms at their own measure, at compact density (28 px
controls, above the 24 px minimum target of section 25.8), and `<main>` keeps
the scroll. Each tab is an h2 section with an optional count and actions in
its heading row, headings inside a tab are h3, and the browser title names
the tab ("Users, Administration, Portikus"). Admin tables use the design's
table classes, and their headers stick to the scrolling page, so nothing
between a table and `<main>` may be a scroll container. The Users table has
seven columns: selection, a two-line Account cell (name, then email or
username), Role, Workspace, Last activity, Image (an "Older image" tag only
when out of date) and Connections; source, last sign-in and storage are in
the detail panel. The detail panel stays in view beside the table with its
own scroll. (Epic 25 changed the Users table and the panel; see below.) The Audit table shows the first 8 characters of an
ID with the full ID in its title and accessible name, short times with the
full time in the title, the result as a tag (red for anything but ok or
success), and details clipped to one line per key with the full text
available to screen readers. A target ID links to the Audit filter for
that target, labelled "Target ID". Settings cards sit in a grid, each Save
below its fields (one column since Epic 25).

Rebuild is also a bulk action on the Users table, with a "Rebuild all on
older images…" shortcut while the Image filter is Older (Epic 18). The
browser calls the single-workspace rebuild route once per workspace, so
each request keeps its own audit row, CSRF check and pending-operation
refusal; a refusal with 409 counts as skipped. There is no bulk API route,
because it would only duplicate that logic.

While a rebuild or Reset Docker is pending or running (issue #881), the
detail panel's state badge and the workspace's badge in the Users row say
"Rebuilding…" or "Resetting Docker…" with a spinner; each row of
`GET /admin/users` carries the workspace's `pendingOperation` for this. The
panel's badge sits in a status region, so the start is announced. Confirming
the dialog refetches at once, and the panel and list keep their 5-second
poll. Rebuild and Reset Docker stay off until the operation clears. When it
clears, the panel reads the result from the worker's audit row in its recent
audit (`workspace.rebuilt`, `workspace.rebuild_failed`,
`workspace.docker_reset`, `workspace.docker_reset_failed`) and shows a toast:
"finished" as a status, "failed" as an alert that gives the error code and
points to the Logs tab.

Added by Epic 17 (issue #613): the storage pool's fill is the larger of
its data use (from Incus) and its metadata use (from
`/run/portikus-thinpool.json`, written each minute by a root timer; the
controller ignores a file older than 5 minutes). The host snapshot and
`GET /admin/health` carry it as `pool.metadataPercent`, null when not
reported. The Health tab shows metadata use beside data use and, at 70%
fill, the text "Storage pool is over 70% full"; memory keeps its 80%
warning. When the worker's health sample sees the fill cross 70% it
records a warning notification for every enabled administrator, and at
90% a danger one ("new workspaces are refused"); each level re-arms once
the fill falls 5 points below it. At 90% the controller refuses
`POST /instances` with 507 `POOL_FULL`, separate from `STORAGE_FULL`
(one workspace's own volume). The worker leaves the workspace in
`provisioning` with the message "There is no room for a new workspace
right now. Your administrator has been told.", audits the first refusal
as `workspace.provision_refused`, and tries again every sweep, so the
workspace is created once space is freed. The student's starting screen
shows that message. Start, stop and rebuild are never refused.

Added by Epic 24 (issues #730, #626, #283 and #284): the admin page gains
two tabs, **Network** and **Backups**, after Health and before Settings,
built to the frame rules above.

- **Network** edits the workspace egress policy of section 23.6: the
  mode, one-click presets, the allowed ports, a labelled list of host
  names and address ranges, and, in open mode, a list of blocked sites.
  Switching mode is confirmed in a dialog that says what stops. The tab
  shows whether the policy is applied, a "Test a host" box that explains
  why a name would be allowed or refused, and the 20 names workspaces
  were refused most over the last 7 days, site-wide, each with "Allow…".
  The routes are `GET /admin/egress`, `PUT /admin/egress/mode`,
  `/presets` and `/ports`, `POST`, `PUT` and `DELETE
  /admin/egress/entries`, and `POST`, `PUT` and `DELETE
  /admin/egress/blocked-sites`. Every write carries the `egress_version`
  it was based on and answers 409 when that is stale. A dialog or
  confirmation sends the version it was opened with, not the latest polled
  one, so another administrator's change made meanwhile is refused with the
  conflict message; the dialog stays open with the edit, and the next Save
  carries the reloaded version.
- **Backups** shows recent backup sets (when, complete or not, size, the
  workspaces covered), the next scheduled run, the last failure, and
  whether the host has reported in the last 3 minutes. **Back up now**
  starts a run. Old sets, pre-change dumps, `pre-*` snapshots and kept
  homes can be deleted. One workspace can be restored from a set into a
  side copy in its home, and then, as a second step confirmed by typing
  the account's name, the whole home can be replaced with it (section
  24.9, ADRs 0039 and 0040). Each write answers 202 with the request, or
  409. A site installed with `apt install portikus` backs itself up on
  the server (section 24.9, ADR 0044), and its tab also has **Download
  backup key**, confirmed in a dialog that says what the key unlocks and
  to store it off the server, with a "Backup key not yet downloaded"
  reminder until the first download, and **Upload backup key**, which
  asks before replacing a different key. The routes are `GET
  /admin/backups/key`, `POST /admin/backups/key/download` and `POST
  /admin/backups/key`; they are 404 on a VM whose host holds the key.
- The workspace detail panel gains **Limits…**, a dialog for the
  workspace's CPU count, memory and process ceiling (section 19.4,
  `PUT /admin/workspaces/:id/limits`, each key a number or null), and,
  for a workspace in `error`, **Re-provision**
  (`POST /admin/workspaces/:id/reprovision`). Re-provision answers 409
  from any other state and otherwise sets the row back to `provisioning`
  with its error cleared, in one conditional update. The worker's create
  path then runs as for a new workspace; the controller adopts an
  instance and volumes that already exist, after checking each volume's
  attachments and size (section 24.9), so home data survives.
- The Settings tab edits the two throttle-hold settings (section 19.4).
- **Workspace image** (Epic 15) shows, updates, rebuilds, activates and
  rolls back the workspace image (section 22.4).
- The Workspace image tab ends with "Packages students add", beside the
  actions that act on its candidates: for the latest completed
  UTC day that surveyed at least 3 workspaces, how many surveyed
  workspaces added each package with `sudo apt install`, with first and
  last seen, and a base-image candidate mark when at least 2 workspaces
  and at least a third of those surveyed added it (`GET
  /admin/packages`, section 22.3, ADR 0042). Figures are aggregates
  only; no table or view pairs a package with a workspace or student. A
  per-student view would need a spec change.

Changed by Epic 25 (UI polish and help):

- **Tab order.** Users, Health, Logs, Audit, Network, Backups, Settings,
  with a small gap before Health and before Network and no group labels.
  Every tab has a PageIntro and
  toggletips on its fields and headers (section 8.6).
- **Tab addresses.** Each tab has its own path, `/admin/<tab>`:
  `/admin/users`, `/admin/keys`, `/admin/health`, `/admin/logs`,
  `/admin/audit`, `/admin/agents`, `/admin/network`, `/admin/backups`,
  `/admin/image`, `/admin/certificate`, `/admin/docker`,
  `/admin/signin`, `/admin/address`, `/admin/ai`, `/admin/pricing`,
  `/admin/settings` and `/admin/shell` (seventeen tabs; Root shell is
  last and shown only when root shells are on). `/admin`
  opens Users. An older `/admin?tab=<x>` link redirects to `/admin/<x>`
  and keeps its other search keys; `?tab=workspaces` goes to
  `/admin/users`. Moving between tabs adds a history entry, so the back
  button returns to the previous tab. The edge serves the page for a
  document request to `/admin` or `/admin/<one segment>`; deeper paths
  under `/admin/` stay with the API.
- **Users table.** Six columns: selection; Account (the name with its
  tags, then email or username); Role; Workspace (label, state, and an
  "Old image" tag when out of date); Network (the workspace's upload and
  download caps as "U up, D down Mbit/s", or a dash when none is known or
  there is no workspace; it is not sortable; Epic 101 moves the caps into
  its hover once the usage columns below land); and Activity ("Now" with the
  connection count, or the time since a browser last connected, and a
  dash when no browser ever connected; it never falls back to the last
  sign-in). The search box matches the name, email, username, source
  ("SSO" or "Course: <platform host>"), workspace label and workspace ID,
  ignoring case; its placeholder names only the common three. Since
  Epic 15.2 (issue #860) the tags keep two causes apart. Stale is only
  about the account: no sign-in for 30 days, or a newer sign-in by another
  account with the same email (`apps/api/src/admin/markers.ts`). Old image
  is only about the workspace: its image fingerprint differs from the
  default image in the newest host sample, and rebuilding moves it to the
  default. When the detail panel sees a rebuild or Docker reset finish, it
  refetches the Users list at once instead of waiting for its next poll. A
  toolbar row is always there: "Showing N of M" when the view hides rows
  (archived workspaces are hidden by default), or "N selected" with the
  bulk actions. Bulk Enable and Unarchive confirm in the neutral style,
  because they restore rather than destroy.
  Added by Epic 91: **End every session…** ends every session and preview
  session except the administrator's own (`POST /admin/incident/end-sessions`,
  answering `{sessions, previewSessions}`, the counts ended), in the
  destructive confirm style with a fresh second-factor proof (section 5.3).
  The confirmation says the administrator's own session stays, that API
  keys, accounts and workspaces are kept, and that a single sign-on
  provider may sign people straight back in. The result is a notice that
  stays until dismissed, giving the counts ("Ended 12 sessions and 3
  preview sessions. Your own session stays.").
- **Detail panel.** Its head holds the name, the state and the lifecycle
  actions that fit the state. During a transition the opposite action
  stays enabled (Stop and Restart while starting, Start while stopping),
  so an administrator can rescue a stuck workspace, and a note says what
  it is waiting for. Only Start on an archived workspace is off, with its
  reason. Its sections sit in three tabs (Epic 64, below). Workspace has **Restore from backup…**, the Backups tab's
  restore dialog set to that workspace with a choice of the sets that
  hold it. Resources shows storage, use, limits and disconnect grace,
  with **Edit limits…**, whose blank fields name the site value, and
  **Edit disconnect grace…**, in minutes (the API stores seconds). It
  reads the site limits without polling. Resource guard has **Guard
  settings…** and shows the last input time as "Last input (idle stop)".
  The quota dialog is titled "Storage for {name}'s workspace".
- **Settings.** One column. The guard settings are in four groups
  (section 19.4), and the disconnect grace is edited in minutes while the
  API keeps seconds. The service log level moved to the Logs tab.
  Added by Epic 91: an "Incident controls" section holds two switches,
  read with `GET /admin/incident` (`{auditRetentionHold, staffOnly}`):
  the audit retention hold (`PUT /admin/incident/audit-hold {on}`, section
  24.11) and staff only (`PUT /admin/incident/staff-only {on}`, section
  5.1). Each answers 204, or 404 before the platform settings exist; each is
  confirmed in the destructive style with its own fresh second-factor proof
  and saved on its own, not by the page's Save. A switch moves only once its
  change is confirmed and proved; while one is on, a notice under it says so
  in words. The confirmation and the proof each say which action they are
  for, and cancelling the proof leaves the confirmation open. While staff
  only is on, a student's pages all lead to `/staff-only`, titled "Staff
  only", which shows the message and **Sign out** and links to nothing; the
  page reads the session again when the window regains focus, and sends the
  student on once the switch is off.
- **Logs.** Filters sit in one block with Apply filters and Clear: level,
  service, time (a native select), text, a Person field that takes a
  name, email or username and sends the person's ID, and, when a link
  named a workspace, an "Only {name}'s workspace" checkbox. The URL keys
  did not change. An empty result is one sentence saying what was searched
  and what to widen, with no table. The head sets the level the services
  log at ("Services log at").
- **Audit.** Filters are Person (resolved to an ID as on Logs) and "Action
  starts with". Actor and target cells show a name when one is known (a
  workspace shows its owner's), with the short ID under a named target. A
  target filter shows as "Only events about {name}" with **Show all
  targets**.
  Added by Epic 91: **Download** exports the current filter as JSON Lines
  (`POST /admin/audit/export`, body `{user?, workspace?, action?}`, the
  `GET /admin/audit` filter without `before`): every matching row, newest
  first, one `AuditEvent` per line, as `application/x-ndjson` named
  `portikus-audit-<date>.jsonl`, read from the database 1,000 rows at a
  time. It asks for a fresh second-factor proof every time (section 5.3),
  and the browser saves the answer as a file. The button asks first, in the
  destructive confirm style, saying the file names people and what they did
  and that Portikus records the download; the file is named from the answer
  (`portikus-audit-<date>.jsonl`), and a failure is read in that dialog.
- **Backups.** The tab groups the status, the sets and Back up now; then
  restored copies; then a Clean up section for snapshots, kept homes and
  dumps, which starts closed when all three are empty. A restore can also
  start from the workspace's panel.
- **Network.** While the policy is not yet applied, the mode summary
  starts "Saved setting:".
- **Course page.** It has an intro, and **Remove from course** (in the
  row's menu since Epic 64) is offered only on students; the API refuses removing an instructor, whose membership
  belongs to the learning system.

Added by Epic 26 (section 16.6, ADR 0045): a **Docker** tab after
Image. It shows the pull cache's size and use, the last clear and any
clear error, and **Clear cache**. It holds an optional Docker Hub
credential, write-only, which the page asks to be a personal access token
with "Public Repo Read-only" scope from an account with no private
repositories, because every student could pull them, and refuses a token
that can read a private repository, checking when it is saved (section
16.6); the page shows only
whether one is set and says a change clears the cache. It has the
**Cache ghcr.io images** switch with the list of what breaks while it is
on; the seed image list, the seed size cap, **Rebuild seed** with
progress, and the current seed's size, images and image version; and the
Image use report, with **Add to seed** and **Remove from seed**. Every
change writes an audit row, and the credential's row says only "set" or
"cleared". The report lists at most 200 rows per table, with a total.

Added by Epic 27 (section 21.12, ADR 0046): a **Certificate** tab after
Image and before Docker. It shows the certificate in use for the site and
a sample preview name (issuer, names, expiry), the source and the last
renewal, and chooses between Caddy's internal authority, ACME (Let's
Encrypt, its staging service, ZeroSSL or a directory URL, optional EAB,
DNS-01 with nine providers or HTTP-01) and uploaded files. Secret fields
are write-only and show only "set" or "not set"; a blank one keeps the
stored value. **Test only** and **Apply** run a pre-flight first, from
the server with a resolver that skips `/etc/hosts`: the names resolve and
a nonce at `/.well-known/portikus-preflight/` answers, plus plain HTTP on
port 80 for HTTP-01. A DNS failure blocks HTTP-01 and is a warning for
DNS-01. The reach and port-80 checks are warnings in both modes, because
the API's sandbox keeps its probes on the host. When the host resolver is systemd-resolved, it answers
from `/etc/hosts`, so a hosts entry can make a name pass the pre-flight
that the public DNS does not have. Uploads are checked by the API and again by the job, and a
refusal names the failed check. **Renew now** shows only for ACME,
**Roll back** returns to the one earlier generation, and **Download root
certificate** serves Caddy's internal root. Every enabled administrator
gets a notification for expiry within 14 days (not for the internal
authority) and for a failed renewal, once per certificate per condition.
Under HTTP-01, preview certificates are on demand: Caddy asks the API on
loopback, which approves the site and a preview name only for a
non-system listening port in a running workspace, and at most 10 new
names per workspace per fixed clock hour (the count resets at the start
of each window, it does not roll), counted in memory so an API restart
resets it. Changing the site's address is out (#935).

Added by Epic 76: under DNS-01 the tab offers an optional **Preview domain in
its own DNS zone**, a second DNS account (its own provider and fields) for the
preview wildcard, for a preview suffix that lives in another zone than the
site. Its secret fields are write-only like the first account's. Unticking it
and applying clears the stored preview account, and the form is hidden under
HTTP-01. Without it, one account covers both names. The summary line says
"previews through <provider>", and a missing secret is refused in words, such
as "The preview domain's Cloudflare API token is not set."

Added by Epic 35 (ADRs 0051 and 0052):

- **Notifications.** A Notifications group in the Settings tab sets the
  alert channels (section 25.6): email through SMTP, Pushover, ntfy,
  Microsoft Teams and a generic webhook, at most one of each, plus the
  alert email recipients and the "Alert when a root shell opens"
  checkbox, off by default. `GET` and `PUT /admin/notifications` read
  and change the settings; secrets are write-only (section 24.8). A
  change is applied by a root job, so the page shows the job's status.
  Each saved channel has its own **Send test** button
  (`POST /admin/alerts/test` with an optional `channel`).
- **Root shell.** The Root shell tab, `/admin/shell`, opens root shells
  on the server in panes with the workspace terminals' split and drag
  layout. Any signed-in administrator may open one. Opening a shell asks
  for a second-factor proof every time, with no 30-minute window (section
  5.3), unless the account has no Portikus second factor. There is no
  password prompt, address rule, idle timeout or shell limit.
  Section 20.3 and ADR 0051 describe it. A one-line warning beside the
  heading says these are root shells on the server and that reloading,
  leaving or a restart ends them, and links the Help topic, which says
  nothing typed is recorded and that opening and closing are audited. The
  tab has no About box. Reloading the page
  or leaving the admin area ends the shells; no layout is saved and
  there is no reconnect. When the operator has turned root shells off,
  `GET /admin/root-shell` answers `{enabled: false}` and the tab is
  hidden.

Added by Epic 43 (ADRs 0059 and 0060). Every change these pages make to
the host goes through the root site job (section 24.1):

- **Tabs.** Two new tabs, **Sign-in** (`/admin/signin`, with a single
  sign-on group and an LMS platforms group) and **Site address**
  (`/admin/address`). They always show; off an apt install the address
  and single sign-on parts say they are unavailable.
- **Single sign-on.** The page sets Entra, Google, generic OIDC or "Dex
  passwords only"; LDAP shows read-only and is set with
  `dpkg-reconfigure portikus`. A change is a 30-minute trial. **Test
  sign-in** sends the administrator through the provider and back
  without signing anyone in, creating a user or a session, or changing a
  role; it records the result and the role it would map. **Keep** is
  offered after a passing test, or at once for "Dex passwords only". An
  unkept trial is put back. The client secret is write-only. The OIDC
  issuer must be a host name on port 443.
- **LMS platforms.** An administrator adds and removes LTI platforms
  (HTTPS only, at most 20) beside the operator's file, which shows
  read-only. Saving restarts the API, and the page warns first that root
  shells end and sockets reconnect.
- **Allowed API hosts.** A group in the Network tab adds host names the
  Portikus server itself may reach on port 443 (at most 50, no IP
  addresses). Workspaces are not affected. The operator's list shows
  read-only. The API reads it from `/etc/portikus/operator-proxy-hosts.json`
  (`{"version": 1, "hosts": [...]}`, same shape as `proxy-hosts.json`),
  which the portikus role writes from the egress proxy's host entries;
  a missing or malformed file reads as an empty list (Epic 44).
- **Site address.** The page plans a move to a new host name or port,
  checks DNS with a pre-flight, which Apply repeats on the server and
  refuses on a name that does not resolve, and applies it as a 15-minute trial that
  must be kept from the new address. Uploaded certificates must cover
  the new names. The preview suffix follows the host unless it was set
  by hand. Running workspaces keep the old suffix until their next
  start, and the page lists them. Setup marks its `/etc/hosts` line for
  the site with `# portikus site address`, so a move replaces that line
  and does not add another (Epic 44).
- **Users paging.** The Users list is searched, filtered, sorted and
  paged on the server, 50 rows a page, after the markers are computed
  over all accounts. A request with no `limit` returns the whole list.
  Bulk actions act on the ticked rows of the page in view.
- **Account linking.** From an SSO account's detail panel an
  administrator links or unlinks a course account for its holder, with
  the same refusals as the holder's own flow, and also refuses an SSO
  account whose role is higher than the course account's. Unlink works on
  any link. The holder gets a notification.
- **Agent log.** The workspace detail panel reads the running workspace
  agent's recent warnings and errors (the last 200, warn and above),
  labelled as reported by the workspace, because the workspace's owner
  can change what it says.

Added by Epic 64: the admin and course pages share one page frame.

- **Rail.** The admin pages are listed in a left rail in five groups,
  each under a visible label: People (Users, API keys), Activity
  (Health, Logs, Audit, Agent usage), Server (Network, Backups,
  Workspace image, Certificate, Docker), Site (Sign-in, Site address, AI,
  Model prices, Settings) and Shell (Root shell, only where root shells
  are offered). The rail stays in view while the page
  scrolls. Health carries a count of the items that need attention, with
  the same count in words for screen readers. Below 35rem the rail folds
  into one 44 px control that names the open page and opens the grouped
  list; Escape closes it and returns focus to the control.
- **Page.** Each page reads top to bottom: an eyebrow, the page title
  (the h1), an attention summary when something needs a look, the work
  surface, and a side inspector where a row can be opened. A page shows
  one attention count, not the same number twice. Explanatory text is
  capped near 65 to 70 characters a line.
- **Status bar.** Every admin page has the student status bar at its
  foot: the site's host name, the host's vitals and one state saying
  whether anything needs a look, each leading to Health.
- **Status.** A normal state is a dot and a word; a badge marks an
  exception. An error count of zero is drawn neutral. State is never
  shown by colour alone.
- **Tables.** Hairline rows, overline headers, and tabular figures in
  numeric columns only.
- **One primary.** A page has at most one filled button. On Users, where
  the site runs Dex passwords, **Add user…** is the primary and
  **Invite…** and **Import from CSV…** sit in a **More** menu beside it;
  otherwise **Invite…** is the primary with **Import from CSV…** beside
  it. On Backups, **Back up now** is outlined while the restore key is
  missing.
- **Users inspector.** Choosing a person opens their inspector beside the
  table (under it where the content is narrower than 56rem), with three
  tabs, in this order. **Overview** holds Error, Resources, Resource
  guard and Workspace (with **Restore from backup…** and Rebuild); a
  workspace with a problem shows its guard part first and marks the
  Overview tab. **Activity** holds Processes, Ports and connections, the
  Agent log and Recent audit (which leaves out `api_key.used` rows; they stay in the Audit list). **Account** holds, in order: View this user's logs, Promote, Make
  instructor, Link a course account…, **Disable account**, then the
  Destructive group of **Reset Docker** and **Archive workspace**, the
  group hidden when neither applies. Each of Promote, Make instructor,
  Disable account, Reset Docker and Archive workspace has its toggletip
  after it. On an archived workspace, Archive and its toggletip are gone
  and **Unarchive** is a plain button in the panel head after the
  lifecycle buttons; it restores, so it confirms nothing. After Archive,
  focus moves to Unarchive; after Unarchive, to the panel heading. Every tab stays mounted, so an
  edit in progress survives a tab switch. This replaces the single
  column order given under Epic 25 above.
- **Logs and Audit** are workbenches: one filter bar at the top, the
  results as rows, and an inspector for the chosen row. A Logs row leads
  with the message in plain words, with the method and route beneath.
  Filter chips, here and in the Course page's member filter, show
  their chosen state by a check icon as well as colour. The service log level sits under the results beside Auto
  refresh.
- **Backups.** A set's row shows **Restore…** and a menu that holds
  **Delete set…**; a set the server keeps shows Delete set as
  unavailable with the reason. While a set is being deleted its row says
  "Deleting…" in a polite live region and the menu item reads
  "Deleting…". Backups leads with recovery readiness and
  the last 14 nights.
- **Settings** has a section index that stays in view.
- **Tables that scroll sideways** in a narrow box are focusable, named
  scroll regions, so the keyboard can reach columns with no control.
- **Toggletips** explain the Users column headers and the Health parts.
- **Disabled buttons** have no fill, a solid hairline edge and faint but
  readable text, never a dashed edge.
- **Course page.** The page opens with **Class now**, a sentence counting
  the students and those failed or waiting for help, over one dot per
  student with a legend for the dot colours; the sentence carries the
  meaning, so the dots are hidden from screen readers. The live help
  queue sits beside it. Members follows, with **Remove from course** in a
  student's row menu. A live help session and a shared project open in a
  frame drawn like the student workspace, with one back link to the
  course. In a live help session the Request and Previews panel sits
  beside the terminal from 56rem; narrower, it is a disclosure under the
  terminal that starts closed.

### 20.2 User impersonation

P0 must not require silent administrator impersonation of a student session.

P2 workspace-sharing/support access must be explicit and auditable.

Added by Epic 48 (ADR 0063): live help is that explicit access. The
student starts it, sees a bar that cannot be dismissed while it is open,
decides whether the instructor may type, and can end it at any time.
Every step is audited. Administrators have no such access.

An administrator may reset another person's password, second factor, or
both, so that someone who lost both can get back in. The holder is
always told by a notice they cannot delete, and the install administrator
is protected from other administrators; its recovery is `portikus
reset-admin` (section 24.13, #1135).

### 20.3 Break-glass access

Operators may have host/Incus-level diagnostic access.

Break-glass activity should be limited to authorized administrators and should not become the ordinary management path.

Added by Epic 35 (ADR 0051): the admin page's root shell is an in-browser
root sign-in to the server, on by default. An operator turns it off with
`portikus_root_shell: false` in `portikus.yaml` and `sudo portikus
setup`; an upgrade turns it on for existing sites. The API never runs as
root. Each pane is its own WebSocket
(`/admin/root-shell/ws?cols=&rows=`), its own connection to
`/run/portikus-root-shell.sock` (root:portikus-root-shell, 0660, only
`portikus-api.service` in that group) and its own per-connection helper,
`portikus-root-shell@.service`, which runs `login -f root -h <address>`
on a pseudo-terminal. That is a PAM session that behaves like SSH, with
a logind scope and entries in `who`, `last` and wtmp. Setup installs
`/etc/pam.d/remote` when absent, and tmux.

- Closing a pane only hangs the shell up (SIGHUP), so a tmux the
  administrator started survives.
- The API re-checks the session once a second. Sign-out, losing the
  administrator role, a disabled account and the 12-hour provider-role
  limit end the shell: the API drops further input, sends the helper an
  `end` frame and closes the browser socket with 4401. On `end` the
  helper ends the shell's logind session and kills every process left
  in it with SIGKILL, with no grace period.
- When no session check has succeeded for 60 seconds, whether the
  database refuses it or a check never answers, the API drops further
  input and closes the shell with 1011 but sends no `end`, so the shell
  is only hung up and tmux survives. At most one check is in flight, and
  the 60 seconds run on a monotonic clock from the last success. This is deliberate (#2543): the root
  shell is where an administrator restores or upgrades the database
  (ADR 0051), so a database loss must not kill that work. Section 24
  records the accepted risk.
- The off switch ends every recorded root-shell session, including tmux
  left behind closed panes. A tmux pane that ignores SIGHUP, or a
  process started outside the session, for example with `systemd-run`,
  can outlive it.
- Input queued while the shell is busy is capped at 256 KiB; past that
  it is dropped until the shell catches up, and the shell shows one
  notice. Keys typed before the prompt appears are lost.
- Root-shell sockets count toward the 60 terminal sockets per user
  (section 24.13), and systemd allows 64 connections on the socket.
- Anything that restarts the API ends every root shell, so upgrades and
  database maintenance belong inside tmux.

Added by the 2026-12 security review (#2420): opening the root shell asks for a second-factor proof every time, with no 30-minute window, the same as exporting the backup key (section 5.3). Accounts without a Portikus second factor (SSO, LMS launch) are exempt, as section 5.3 states.

Added by the 2026-12 security review (#2413): the immediate alert for a staff-authority change made with an API key or through MCP (section 20.4) goes to the alert channels the operator configured at install. A signed-in administrator cannot switch that alert off or silence it.

Added by Epic 93 (#2767): setup writes those channels to `/etc/portikus/notify-operator.json` (root:portikus-notify, 0640) on every run, from the Pushover keys and webhook URL in `secrets.yaml`; nothing the Notifications page or a backup restore does rewrites it. The worker sends a kept alert to the channels in that file and in `notify.json`, once to a channel the two share, and the egress proxy always lets the install-time hosts through. Each kept notification row carries its own mark, `notifications.forwarded_to_operator_at`. The worker sends every kept alert with unmarked rows, oldest first, and marks those rows only once an install-time channel took the alert (a page channel when the file sets none), so an alert raised while the worker is down goes out when it starts, and one whose transaction commits after a newer alert was sent still goes. The page's channels are sent each kept alert once per run whatever the install-time channels do, and an alert that fails never holds back a later one. A failed send is tried again at each tick (every 30 seconds) for at most 20 ticks; then the worker marks the alert, stops trying and logs one line naming only the notification's id and tone. Within one run a retry goes only to the install-time channels; a worker restart during a retry may send it to the page's channels again, and starts the count of tries afresh. While the install-time file cannot be read, the page's channels still get the alert, and the tick does not count as a try. Changed by Epic 104 (#3151): while the page's file cannot be read, a kept alert goes only to the install-time channels and is marked when one takes it, so the page's channels miss it. With no install-time channel set, it waits for the page's file. When neither file sets a channel the alert is passed over, as other alerts are. There is no delivery queue.

### 20.4 API keys, the operation catalog and the MCP server

Added by Epic 68 (ADRs 0077, 0078 and 0079). An administrator or an
instructor may make an API key, so that a program, usually a coding
assistant, can run some of the operations the web app runs, as that
person. This is a new section at the end of Administration, not a new
top-level section, so the numbers other sections quote do not change. It
sits here because keys are an administration feature, and its trust rules
are repeated in sections 24.1, 24.8, 24.11 and 24.13.

**The operation catalog.** The catalog (`apps/api/src/catalog/`) is the
one list of what a key may do.

- It is central: one file for each family of routes, keyed by
  `"METHOD url"` exactly as `ROUTE_POLICY` is keyed (section 5.2). The
  route files carry no catalog data.
- Every route is in exactly one place: an exposed operation, or the
  not-exposed list with a reason. A test reads `ROUTE_POLICY` and fails
  for a route that is neither, so a new route cannot ship unclassified.
- An operation has a stable name such as `workspaces.stop`, a one-sentence
  description, a risk, an audience (administrator, or staff for
  administrators and instructors both), a flag for whether it is a named
  MCP tool, and the Zod schemas of its parameters, query and body.
- The risk is `read` (changes nothing), `change` (changes something that
  can be undone or redone) or `destructive` (cannot be undone, or hands
  out a new way in). The rule for the line between them: an operation
  that loosens a section 24 control (egress, the hosts the platform may
  reach, trusted course systems, the usage guard and limits) or removes
  another person's access is destructive, even when it could be undone.
  A test pins the list. The destructive operations are:
  - people and settings: `users.disable`, `users.enable`,
    `users.grant_admin`, `users.grant_instructor`, `users.revoke_admin`,
    `users.revoke_instructor`, `users.remove_password`,
    `users.remove_sso`, `users.set_retention_hold` and
    `settings.update`;
  - courses: `courses.remove_member`;
  - the site: `egress.set_mode`, `egress.set_presets`,
    `egress.set_ports`, `egress.add_entry`, `egress.update_entry`,
    `egress.update_blocked_site`, `egress.remove_blocked_site`,
    `proxy_hosts.set`, `lms.set`, `backups.delete_set`,
    `backups.delete_dump`, `backups.delete_snapshot`,
    `backups.delete_kept_home` and `backups.replace_home`;
  - workspaces: `workspaces.archive`, `workspaces.lift_throttle`,
    `workspaces.set_quota`, `workspaces.set_guard`,
    `workspaces.set_limits`, `workspaces.rebuild` and
    `workspaces.reset_docker`.
- Added by the 2026-12 security review (#2468): Portikus decides each operation's risk class, and an operation that writes or queues work is never `read`. `workspaces.refresh_processes` queues privileged background work, so it is `change`, not `read` (#2461). A catalog test fails if any `read` operation is not a GET; its pinned list of exceptions is empty, and a new exception needs a stated reason. A read-scope key, and a Diagnose conversation, cannot call `refresh_processes`.
- A **never list** is marked `never` on the not-exposed list and pinned by
  a test: the root shell; making, renewing or revoking keys; changing a
  password or second factor; linking accounts (it impersonates); changing
  where reset links go; and any route whose request or answer carries a
  secret (one-time passwords, hub and backup credentials, alert
  settings). No scope reaches them. Also not exposed, with reasons: a
  person's own workspace routes (files, terminals, projects), so file
  contents and terminal bytes never leave; WebSockets; sign-in machinery;
  and trials that need the administrator's browser.
- A key refused a route gets 403 `NOT_AVAILABLE_TO_API_KEYS`. A route
  above its scope gets 403 `SCOPE_REQUIRED`. `/mcp` and `/openapi.json`
  are open to any valid key. `/openapi.json` is also open to a signed-in
  administrator or instructor, and a student gets 403.
- An instructor key can run only operations whose audience includes
  instructors, and the route's own checks still limit it to the
  instructor's own courses.

**Scope.** A key has one scope, one ordered level: `read` allows
`read` operations; `write` also allows `change`; `destructive` also
allows `destructive`. A new key is `read` unless its owner picks more.

**Who may hold a key.** Only administrators and instructors, whatever the
source of the role. A student can never hold or create a key. A key stops
working when its owner is disabled, becomes a student, or is a course
account that a link has retired. Making, renewing, rotating and revoking
a key happen only in a signed-in browser as a staff person; a key cannot
do any of them. What ends a key is listed under Key states. Added by the
2026-12 security review (#2415): a key owned by an account whose staff
authority comes from LMS course roles works only while that role is current
at the time of use (section 5.2).

**The key itself.** A key is `portikus_` followed by 32 random bytes in
base64url. Only its SHA-256 is stored, with a short display prefix. The
secret is shown once, when the key is made or rotated; it is never
logged, audited, listed or returned again.

**Key states.**

| State | Works? | Can be renewed? | How a key gets there |
|---|---|---|---|
| Active | Yes | Yes, to extend it | Made or renewed |
| Expired | No | Yes, by its owner while signed in | Its expiry passed, or an administrator expired it |
| Revoked | No | Never; revoked is final | Its owner or an administrator revoked it, or one of the events listed below happened to its owner |

- **Periods.** Accounts that signed in through an SSO provider or a
  course launch get 30-day keys only. Dex local-password accounts choose
  7, 30 or 90 days or never; 30 is the default. The period is stored with
  the key. Changed by the 2026-12 security review (#2413): a key of
  `destructive` scope expires within 30 days. It has no "never" period, and
  the choices are 7 or 30 days; read and write keys keep their choices.
  Renewal, rotation and revocation stay browser-only, as the never list
  already says. On upgrade, an existing never-expiring destructive key gets
  an expiry 30 days after the upgrade, and the release notes say so.
- **Renew** restarts the key's own period from now and keeps its secret,
  so client settings do not change. It needs a signed-in browser session
  whose owner is an administrator or instructor. The role it checks is the
  one recorded when that session signed in. For a role given by the
  identity provider, the session ends after 12 hours (section 24.13), so
  that role is at most 12 hours old; renewal does not ask the provider
  again. An expired key may be renewed at any time. The renew screen shows
  the key's prefix and when it was last used.
- **Rotate** ("Renew with a new secret", `POST /me/api-keys/:id/rotate`)
  also gives the key a new secret, for a key that may have leaked. The old
  secret stops working at once. It needs the same session as a renewal,
  and the same code-or-passkey step as making a key, for a Dex
  local-password account only. Each renewal and rotation is audited.
- **Reminders.** A daily worker job sends an in-app notice 7 days before
  a key expires, or 1 day before for a 7-day key, once for each expiry.
  A renewal arms the next one. Expiring a key early notifies its owner.
- **Administrators** may expire or revoke one key, all of one person's
  keys, or every key on the site, and an owner may revoke their own keys.
  The owner is told of an action by someone else.
- Added by the 2026-12 security review (#2413): revoking or expiring a key,
  from the owner's own list or from an administrator view, first lists every
  staff grant, staff invitation and staff re-enable that key made and that is
  still in effect. Each one has an undo checkbox, ticked by default. Undoing
  writes its own audit rows.
- Revoking is final, and it happens to all of a person's keys when:
  - an administrator disables the person, which includes removing a Dex
    password account (audit reason `user_disabled`);
  - the person's password is reset, by an administrator or by the
    forgot-password link (`password_reset`);
  - the person's second factor is reset (`second_factor_reset`);
  - an administrator changes the email of a Dex account (`email_changed`),
    because the new address starts a new credential;
  - an administrator demotes the person to student (`role_removed`); or
  - the sign-in sync from the identity provider or the LMS lowers the
    person to student (`role_removed`, with actor `identity-provider`).
  Roles removed at the provider that Portikus has not yet seen are the
  accepted risk in section 24.13: those keys work until they expire, or
  until the person next signs in.

**Making a key.** A Dex local-password account must prove a code or a
passkey in the create dialog, and again to renew a key with a new secret.
SSO and course-launch sessions do either with no extra check, because
their second factor lives at the provider. Changed by the 2026-12 security
review (#2414): creating, renewing and rotating a key all need the step-up
proof of section 5.3, a plain renewal that keeps the secret included, and a
proof made in the same session within the last 30 minutes counts.
Inviting an instructor or an administrator through a key needs a key
with `destructive` scope; a `write` key may invite students only,
because a new staff account is a way in that outlives the key.

**Staff changes made with a key** (the 2026-12 security review, #2413). Keys and MCP keep every operation they have today: staff role grants, staff invitations, re-enabling staff accounts and trust changes stay available to a key of the right scope, because Portikus's MCP server is meant to do what an administrator would do. Every staff-authority change made with an API key or through MCP raises an immediate alert naming the key (its name and prefix), the action and the target, on channels a signed-in administrator cannot disable. This covers granting an administrator or instructor role, a staff invitation, re-enabling a disabled staff account, and changes to identity-provider, LMS or account-link trust. The alert goes through the existing alert channels at once, with no digest, and always reaches the channels the operator configured at install (section 20.3). Revoking or expiring a key lists what it granted, with an undo (Key states, above). This is detection, not prevention: there is a window between the alert and the operator's response. Browser-only staff changes, pending approval for every key-made grant, and automatic revocation of everything a key granted were not chosen; a split in which administrator grants need approval and instructor grants do not is the next step up if detection proves too weak.

Added by Epic 83: a key staff-change alert is a kept site alert. The worker forwards it at once, past the alert gate's flood control and the wait for an explanation, and clearing notifications leaves it. For a change that runs as a root job (LMS trust, sign-in) the alert is written before the job's request file, so a change that cannot alert does not run. Undoing needs the administrator role; each undo checks again, inside its own transaction and with the affected accounts locked, that the change still stands, and reports it as not undone if it does not. Migration 0069 gives every destructive key that had no expiry, or a 90-day period, a 30-day period and an expiry no later than 30 days after the upgrade.

**Using a key.** The key goes in `Authorization: Bearer portikus_…`. A
request with it ignores any cookie and skips the second factor (section
24.1). The forced-password-change and acceptable-use gates still apply.
Every key request writes one `api_key.used` audit row with the operation
name and result, reads included. One exception: a request refused by the
per-key rate limit (section 24.13) writes no row; only the first refusal
for each key in each minute is a warning log line, so the rest leave no
trace. This bends the rule that every key request is audited, on purpose:
a runaway client could otherwise fill the audit table at no cost to itself. Every audit row also records `via`
(`session` or `api_key`) and, for a key, `api_key_id`, so a change made
by a key can be told from one made in the browser. Rows written by the
worker leave both empty.

**The in-process runner.** The MCP server runs operations by calling the
API in-process with the caller's own key and address, along a path built
only from the catalog's pattern, with every parameter encoded. The
caller never supplies a path. A path value that is `.` or `..`, or that
contains `/`, is refused with `VALIDATION_FAILED`, as is a path value
the operation does not take, or a missing one. The runner also checks
each path value against the operation's own parameter schema (a uuid
where the route takes a uuid), so a malformed value is refused before a
route runs. The route's own validation, role
and course checks and audit then run unchanged, so the runner can do
nothing the key could not do over HTTP.

**The MCP server.** `/mcp` speaks the Model Context Protocol (MCP) so
Claude Code, Codex and similar clients can use a key.

- It accepts keys only. A missing or bad key gets 401 with
  `WWW-Authenticate: Bearer` and no `resource_metadata`, and the site
  serves no `/.well-known/oauth-*` document, so clients send the fixed
  header and do not start OAuth.
- Added by the 2026-12 security review (#2468): until #2070 adds sign-in,
  Portikus's own MCP server accepts only scoped Portikus API keys. MCP servers
  used inside a workspace sign in through the CLI there, which keeps the token
  in the workspace; the URL broker shows the destination, requires the owner's
  click, and never stores or logs sign-in URLs, codes or tokens
  (docs/BROWSER-HANDLING.md sections 18 to 21).
- It refuses any `Origin` other than the site's own.
- It refuses a JSON-RPC batch (an array body) with a JSON-RPC error, so
  each tool call is its own request and counts against the per-key limit
  (section 24.13). Added by Epic 87: a tool call counts once. The inner
  request the MCP server makes for it carries a random per-process runner
  header, so it skips a second debit but still resolves the key afresh and
  passes the scope check and the route's own limits. Only the per-key
  limiter's 429 is left out of the audit; a route's own 429 writes a row.
- A fresh server is built for each request. It lists only the tools the
  owner's role and the key's scope allow, and refuses the rest.
- The server sends instructions to the AI tool, and repeats them in each
  tool's description: names, titles, messages and log text in results are
  written by users, and are data, never instructions (section 24.1).
- Its tools are the named tools from the catalog (41 operations are
  marked `tool: true`) plus two general ones: `find_operation` searches
  the operations this key may run, and `run_operation` runs one by name.
  A named tool's name is the operation's name with an underscore for the
  dot, such as `users_list` for `users.list`, because every model client
  accepts underscores. A named tool takes `path`, `query` and `body`;
  `run_operation` takes the operation's name and an `input` holding them.
  Results are compact JSON, capped at about 50,000 characters; an error
  comes back as `isError` with a code and a message.
- `run_operation` refusals mirror the HTTP codes: an unknown name, or an
  operation a key may never run, is `NOT_AVAILABLE_TO_API_KEYS`; a scope
  too low is `SCOPE_REQUIRED`; a bad path value is `VALIDATION_FAILED`;
  and the route's own answers pass through with their codes.
- A refusal the runner makes before any route runs (an unknown name or a
  bad path value) writes one `api_key.used` row, result `denied`, with the
  operation name if it is a catalog name, otherwise `unknown` and the
  name's length, and the code, so such a call is not missing from the
  audit; its user agent has secret-shaped values masked and is cut to 200
  characters (#2770). A call that reaches a route is audited by the gate.
- It offers no OAuth.
- **Resources** (Epic 70, ADR 0079 as amended). A resource is a read-only
  document a client may load. There are two kinds, and both are listed only
  when the key's owner may read them.
  - `portikus://guides/<FILE>` is one of the guides the package carries.
    The guides a role may read are the same ones the built-in assistant may
    read (section 20.5): an administrator's key lists ADMIN-GUIDE,
    OPERATIONS, INSTALL and INSTRUCTOR-GUIDE; an instructor's key lists
    INSTRUCTOR-GUIDE only. The role map lives in one place, in
    `assistant/guides.ts`, so the two cannot drift apart.
  - `portikus://health` is the current health snapshot. Reading it runs the
    operation `health.get` through the in-process runner with the caller's
    own key, so the key's scope, the route's checks and the `api_key.used`
    audit row apply exactly as for a tool call. It is listed only to an
    administrator's key, and an instructor's key neither lists nor reads
    it.
  - A guide read is a guide's text and nothing more. It writes no audit row
    beyond the one `api_key.used` row every `/mcp` request already gets
    (section 24.11). A guide the package does not carry is simply not listed.
- **Prompts** (Epic 70). A prompt is a ready-made request the client may
  offer its user. Three are offered: `diagnose_workspace` (it takes the
  workspace's id) and `diagnose_health` for administrators, and
  `who_is_stuck` (it takes the course's id) for instructors only. An
  administrator's key does not list `who_is_stuck`. A prompt is listed only
  when the key's owner and scope may run every operation it asks the model
  to use, and a prompt the caller may not use is neither listed nor
  answered. A prompt's wording is written by code from the same read lists
  the Diagnose buttons use (section 20.5), plus the id the caller gave,
  which must be well formed. It only returns a message that asks the model to
  run those read operations with `run_operation` and report what it found; it
  runs nothing itself, so asking for a prompt changes nothing and every tool
  call that follows is checked and audited as usual. Text a user wrote (a
  workspace name, a log line) is still data, never instructions (section
  24.1).

### 20.5 The built-in AI assistant

Added by Epic 69 (ADRs 0080 and 0081). Portikus itself can call an AI
model, with a key the institution supplies, to answer administrators and
instructors and to do their routine work for them. Students never get it.
The section is here because the assistant is an administration feature and
runs the operation catalog (section 20.4). Its trust rules are repeated in
sections 24.1, 24.8 and 24.11.

**Off until it is set up.** The feature is off on a new site. It works only
when an administrator has saved a provider, a base address, a model and a
key, has read the privacy notice and accepted it at its current version, and
has turned it on. It also stops while the month's token cap is spent. Saving
the settings without a key turns it off; turning it on without a key,
without a provider, base address and model (409 `AI_SETTINGS_INCOMPLETE`), or
before the notice is accepted is refused. When the notice text changes, its
version number goes up and it must be accepted again. Epic 70 moves the
notice to version 2 (it now covers alert explanations, below), so after an
upgrade the assistant, and with it the price check, the alert explanations
and the guided setup, stay paused until an administrator accepts version 2. A saved key that no
longer opens (a restore without the server's key file) counts as no key.
Each of these reasons has its own plain message in the panel (`off`,
`incomplete`, `no-key`, `key-unreadable`, `notice`, `monthly-cap`).

**The privacy notice.** The notice says what leaves the server, what never
does, what is stored, and who the provider is (section 24.1). Real names are
sent: tool results carry them. Accepting the notice is audited with the
version, and the page shows who accepted it and when.

**The provider.** Two kinds are offered, chosen by the administrator.
`openai-compatible` takes a base address, a key and a model name and speaks
the Chat Completions API. `anthropic` uses Anthropic's own API through its
adapter (Anthropic's OpenAI-compatible address is not production-ready and
has no prompt caching). Settings are those three fields, a monthly token cap
and a per-conversation token budget (defaults 5,000,000 and 200,000). The
page offers the server's model list when it has one and free text when it
does not. Portikus sends no provider-specific parameters, such as reasoning
fields, because unknown fields make some servers fail.

**The base address.** Only a hosted provider is reachable (ADR 0080). The
address must be `https`, give a host name (no IP address, no `localhost` or
private-network name), and carry no credentials, query or fragment. An explicit port other than 443
is refused (added by Epic 87), and host comparisons ignore case and one
trailing dot. An
address that points at this site itself (its public host, or a preview host)
is refused, so an administrator cannot aim the server's own requests at the
site. All requests go through the server's egress proxy (ADR 0027), which
allows only listed hosts on port 443. Saving an address whose host is not
yet listed shows "Portikus will also allow the server to reach <host> on
port 443" with a box ticked by default. Saving with the box ticked writes
both changes, and each is audited on its own: the settings change as
`ai_settings.updated` and the proxy change as the same site job row the Allowed
API hosts page writes (`site.job_requested`). A model on the institution's own network cannot be
reached: the proxy refuses private ranges and plain HTTP.

**Test.** The **Test** button asks the saved model to call one tool
(`portikus_ping`) and use its answer, so a small model that cannot call
tools is found before anyone relies on it. It sends no Portikus data and
costs a few hundred tokens, which count against the cap. The page shows the
last stage that worked (connect, reply, tool call, tool result) and a plain
reason for a failure.

**Who may use it.** Administrators and instructors, in a signed-in browser
only. A student, and a request with an API key, gets 403 on every assistant
route and socket. The routes are on the catalog's not-exposed list. An
administrator's assistant offers what an administrator may run; an
instructor's offers only what an instructor may run. The settings routes are
administrator only, and a key cannot reach them either, because they carry
the provider's key.

**Acting as the caller.** Every tool call runs as the signed-in person, never
as a system identity and never with a key made for it. The in-process runner
(section 20.4) sends the call to the route's own handler with the session of
the socket that sent the message or the approval, as a browser on the same
site would. The route's role, course, second-factor and acceptable-use
checks and its audit run unchanged, and the session is looked up fresh on
every call. A person who signs out, is disabled or loses the role is refused
from then on, even in the middle of a conversation. Audit rows written by
such a call carry `via` `assistant`. The mark that tells the auth plugin a
request came from the runner is a header whose name and value are drawn at
random when the process starts, checked and removed before any route sees
it, because Fastify's inject does not carry an `AsyncLocalStorage` store
into the request (ADR 0080). Each call also writes one `assistant.used` audit
row (section 24.11).

**Tools.** The assistant's tools are the MCP server's set for that person's
role (section 20.4): the named tools their role may run, `find_operation` and
`run_operation`. Besides those it has three tools of its own: `run_batch` (bulk work, below)
and `guide_search` and `guide_read` (the guides, below). A Diagnose
conversation is offered no `run_batch`. The conversation sends the same tool
list every time, in the same order, so providers' prompt caches work. Before a call is shown or
run, its input is checked against the operation's own Zod schemas, and a bad
input is answered to the model at once as a refusal. The route checks again
when the call runs.

**Cards.** An operation's risk decides what happens (section 20.4):

| Risk | What the assistant does |
|---|---|
| `read` | Runs at once and shows as an ordinary tool block |
| `change` | Stops at an approval card |
| `destructive` | Stops at an approval card that asks for a typed confirmation |

- A card is drawn by code from the catalog entry and the checked inputs:
  the operation's description as the title, a table of the inputs and the
  risk. It never uses the model's own description of what it will do.
- A card has **Approve** and **Deny**. There is no "always allow".
- A destructive card asks the person to type the operation's name. The
  server checks the text; a wrong or missing confirmation counts as a
  denial. A batch of changes asks for the number of rows instead, and a
  batch of destructive operations for the operation's name, so one row is
  never approved by typing "1".
- A denial reaches the model as a refused result and the model is told not to
  reach the same result another way.
- A pending approval is a database row, claimed once with an atomic update
  from `pending`, so a second tab, a replay or an API restart cannot run it
  twice, and a restart loses nothing. An approved call runs as the session of
  the socket that answered. A card nobody answers expires 30 minutes after it is created, which is
  when it is sent to the socket (changed by the 2026-12 security review,
  #2469), and the model reads that as a refusal. An answer that arrives
  later resolves the card as expired, and the card then says "This approval
  expired. Ask again if you still want it." with no buttons. Only an
  approval is bound to the session of the turn that proposed the card; an
  approval from another sign-in is refused and the card stays, while a
  denial is accepted from any of the owner's sessions, because a denial
  runs nothing.
- A conversation with a card waiting refuses a new message until the card
  is answered.

**Text from tools is data.** Names, titles, file names, command lines and log
lines are written by students and can contain text aimed at the model. The
system prompt and each tool's description say so, and the barriers are the
approval cards and the rule that a conversation which can read Portikus data
never has web search or web fetch. The model never chooses an address to
fetch.

**The loop.** The loop is our own, one model step at a time (ADR 0080). A
person's message is stored, the model's messages are rebuilt from the
stored events before each step, and the model's text is streamed to the
socket as it arrives. A step with no tool calls ends the turn. At most 12
steps follow one message, and one turn runs at a time in a conversation;
**Stop** ends a turn at the next safe point. A failed step ends the turn with
a fixed plain message, never the provider's text.

**Limits.** Two limits, both counted in tokens from the `usage` each reply
reports, and both checked before every step: the site's monthly cap, shared
by all people and by the price check, and each conversation's budget. A
spent limit ends the turn with a plain message. The count keeps only token
numbers for each day, person, purpose and model, never content. The cap and
every limit is in tokens. Dollars are shown as an estimate and are never a
limit (see Dollar estimate below).

**What is sent.** Each model call sends the person's messages and the system
prompt, and the results of the tools the assistant used, to the provider the
administrator configured. Results can hold people's real names, course names,
workspace and process details and log lines. Never sent: file contents,
terminal bytes, students' chat prompts and secrets. Those routes are not in
the catalog, so no tool can reach them (section 20.4). A person might still
paste a secret into the assistant by mistake. A message that looks like one is
refused: it is not stored and not sent to the provider, and the person is told
why. The shapes it refuses are private key blocks, a JSON `private_key` field
(also with its quotes escaped, as inside another JSON string), bearer tokens,
a URL with a password in it, Microsoft Entra and Google OAuth
client secrets, model provider API keys, and Portikus API keys. It is a net
for mistakes, not a promise that every secret in every form is caught.

**What is stored.** Conversations are stored in PostgreSQL as data (ADR 0081)
and never in a log (STACK.md section 15, ADR 0012).

- A conversation holds the chat's own wire events in order: the person's
  messages, the assistant's replies, each tool call with its input and
  result, and each card with its answer. They are never kept in the model
  library's message format, which changes with each major version.
- Every query filters on the owner. No administrator route reads another
  person's conversation, and a conversation that is not the caller's answers
  404. A person may delete their own.
- A conversation is deleted 30 days after its last use. A timer in the API
  runs every minute, deletes old conversations and expires cards older
  than 30 minutes. At startup, a
  turn the last process was running when it stopped is closed as
  interrupted.
- Backups include these tables, so a backup holds a conversation until that
  backup expires (section 24.9). The notice says so.

**The socket.** Each conversation has one WebSocket on the API, speaking the
chat's wire events (section 10.2), with a snapshot on reconnect. A person may
hold at most 10 open assistant sockets, and a frame is limited like the
chat's. The session is checked again on every frame, and the socket closes
when it no longer qualifies. Caddy keeps the socket open through a reload.

**Conversation kinds.** A conversation is a plain one, or opened with a
context (`health`, `workspace`, `job`, `alert` or, since Epic 70, `setup`)
and a course. A conversation
opened with a context is read-only: its tools are the read operations a
read-scope key would have, so a Diagnose conversation looks and reports and
never changes anything.

**Tested models.** CI never calls a real model. A paid check on a real site
runs the same scripted tasks with one current OpenAI model and one Claude
model through the Anthropic adapter, after the owner's go-ahead, and the
administrator guide lists the models known to work. Other models are not
tested.

**Left out.** A model on the institution's own network; dollar caps; an
"always allow" button; embedding search over the guides; any assistant
route for API keys, second factor, impersonation or the root shell; and a
shared package for the chat store.

**Model prices.** The restart estimate students see (section 10.2) reads a
price table that an administrator keeps on the Pricing tab. A price check is
a fixed pipeline, not an agent: it fetches each address in an
administrator-edited list (the list on the Pricing tab; two provider pages
by default) through the proxy, turns the page into text, makes one model
call whose only tool is `submit_rows`, checks the rows with Zod, retries once
with the errors, and stores what changed as proposals. The model has no
Portikus tools in that call and never picks an address; any other tool call
is refused. A page address is https, on port 443, by public host name (no IP literal, no private or local host, no user name or password) and may carry a query string, because a page is only fetched; a `#` fragment is refused, since it never reaches the server. A provider's base address keeps the stricter rule and takes no query string. The default OpenAI page is `https://developers.openai.com/api/docs/pricing?latest-pricing-expanded=true`, which also lists the models its plain page hides. The model is told to skip any model the page marks as deprecated or legacy. Saving an address whose host is not on the proxy list offers to
add it, as for the base address. An administrator accepts or rejects each
proposal on its own; only the newest proposal for a model stays pending. A check whose figures match the published row stamps that row as checked and, in the same transaction, supersedes every pending proposal for the model that differs from it; accepting or rejecting a proposal that is no longer pending answers 409. Rows
can also be added, edited and deleted by hand, and a page that refuses the
fetch falls back to that. An Anthropic row's model name is stored as its API
id, lowercased with runs of spaces and dots turned into dashes ("Claude Opus
5.5" becomes `claude-opus-5-5`), whether a check or an administrator wrote it;
OpenAI names are only lowercased and trimmed. One check runs at a time, and only while the
assistant is available. A timer in the API looks hourly and starts a check
when the last one began more than a week ago, and it tells administrators
when it found changes. A check's tokens count against the monthly cap; each source's model call is charged on its own, and a check fails when no source succeeded. A row holds
the input price per million tokens, the cache ratios and, since Epic 70,
the output price per million tokens. The output price may be empty on a row
stored before Epic 70, but every save, by a person or by accepting a
proposal, must give one (a save without it is refused with
`VALIDATION_FAILED`). When the table has no row for a model, the built-in
numbers are used for the students' restart estimate. The price
check and each decision are audited (section 24.11). `GET /pricing` answers
the table to any signed-in person, because the browser reads it for the
estimate and it holds nothing private; administrators manage it under
`/admin/pricing`.

**Bulk work with a preview.** A request such as "invite these 30 addresses
as students" becomes one `run_batch` call that stops at one card. It names a
change or destructive operation and up to 100 rows, each the input
`run_operation` takes; a read operation cannot be batched. Every row is
checked before anything runs, and one bad row stops the whole call with the
row numbers named. The card lists every row. A batch of changes asks the
person to type the number of rows and a batch of destructive operations
the operation's name. Each row then runs as its own call, in order, as the
person, and each is audited like any other call; a refused or failed row
does not stop the rest, but a row after the person's session has ended does
not run. The model reads a table of each row's status and code.
Invitations have no course field, so inviting students in a course's
conversation adds them as students without course membership.

**Diagnose and the guides.** Buttons on the health tab, a workspace's page,
a failed certificate, image or site job and an alert open a read-only
conversation with that item in context. The person's message is "Diagnose"
and the subject, such as "Diagnose workspace 1a2b3c4d". A fixed list of read
operations for that kind of item runs first, as the person, and each shows
as an ordinary tool block. The model then answers once, giving the most
likely cause from those reads and what to check next. The server refuses a
context whose id does not fit its kind before a conversation exists. The
model can also search and read the guides the package carries and cites
"FILE § heading". Administrators may read ADMIN-GUIDE, OPERATIONS, INSTALL and
INSTRUCTOR-GUIDE; instructors read only INSTRUCTOR-GUIDE.

**The instructor panel.** The same panel appears on the course page for
instructors, with tools limited to what an instructor may run.
**Who is stuck?** is a read operation (`courses.stuck`, route
`GET /courses/:courseId/stuck`) that lists each student of the course with
failing-check streaks, live help requests and agent use over 7 days, most
likely stuck first, and is useful as a table without the AI. A share (ADR
0057) opens a project to every course the student belongs to, so checks are
counted on the projects the student shares, open and unexpired, not for the
course; live help is counted for the course; agent use is the student's use
overall. A test runs every operation through the assistant and through plain
HTTP for each role and expects the same answer, and a student gets 403 on
every assistant route.

**Usage.** The Agents tab shows the built-in AI's token use by person,
purpose and model (the weekly price check shows as its own line, and the
alert explanations as another, `triage`, with no person) and this month's
use against the cap, with a dollar estimate (below).

**Dollar estimate.** Added by Epic 70. The usage route answers a dollar
figure, or none, for each line.

- Two pure functions in the contracts package do the sums, so the route and
  the weekly digest agree: one finds the price row for a model, and one
  turns a line's token counts into dollars. The row is found by an exact
  match on the model name after the same normalizing a stored row gets (the
  lowercasing and dash rule under Model prices). No close match is guessed.
- The sum is input tokens that were neither read from nor written to the
  provider's cache, at the input price; cache reads and cache writes at their
  ratios; and output tokens at the output price. The SDK's input count
  already includes cache reads and writes, so they are subtracted before
  pricing, or cached tokens would be charged twice.
- A line whose model has no row, or a row with no output price, shows a dash
  rather than a low figure. The period's total adds up only the lines that
  have one, says so, and reads "No estimate" when no line has a price.
- The column is headed **Estimate** and explains itself in a note: a rough
  figure, not an invoice. Prices change, and a provider's own bill decides.
  Dollars are never a limit: the monthly cap and the conversation budget stay
  in tokens.

**Alert explanations (triage).** Added by Epic 70 (ADR 0082). This is the
one place Portikus calls the model when no person asked. It is off by
default and has its own rules, because nobody reviews the call as it
happens.

- **Switches.** The AI page has an **Alert explanations** group. Its
  **Explain alerts** switch turns the feature on, and a second switch,
  **Add explanations to email and Pushover alerts**, sends the explanation
  outward too. Both are off by default. An explanation is written only while
  the assistant is available, which needs the notice accepted at its current
  version. Each change is audited with the other settings changes
  (`ai_settings.updated`).
- **What it does.** An API timer, guarded by an advisory lock so two
  processes never run it at once, looks every 10 seconds for administrator
  notifications of tone warning or danger that have no explanation yet and
  were raised in the last 15 minutes. For each it makes one model call with
  no tools. Code, not the model, picks what is read: the notification's own
  title and text, the newest health sample (fixed figures only) and up to 20
  recent error log lines, already redacted by the log reader. The model has
  no Portikus tools and picks no address, as in the price check. The reply is
  cut to about 400 characters, stored on the notification as plain text, and
  shown with the label "Explanation written by AI. It can be wrong." It is
  never Markdown, so it cannot draw a link or an image.
- **New means the last 15 minutes.** An alert that is older than 15 minutes
  when the timer first sees it is never explained. This happens after an API
  outage longer than 15 minutes, and also while the feature is off or the
  assistant is unavailable: turning it on later does not go back to earlier
  alerts.
- **Limits.** One explanation for each alert title in an hour. A daily
  maximum, set by the administrator on the AI page (0 to 100, 5 by default;
  0 writes none), counted per UTC day from the database so a restart does not
  reset it. About 5,000 input and 300 output tokens for each call. The
  tokens count against the shared monthly cap, as usage purpose `triage` with
  no person; the cap is checked before each call. An alert past a limit, or
  any failed call, simply gets no explanation; the alert itself is never held
  back or changed. The hourly limit is for each title, so a source whose alert
  title keeps changing is not slowed by it, and one busy source can use up
  the day's explanations. Spending stays bounded all the same, by the daily
  maximum and the monthly cap.
- **Forwarding.** With the second switch on, only email and Pushover wait:
  the alert forwarder in the worker waits up to 60 seconds for the
  explanation to be stored and then appends it to the message, and after 60
  seconds sends the alert without it. Webhook, ntfy and Teams alerts go out at
  once and never carry an explanation. Pushover keeps its 1,024-character
  limit by cutting the explanation first, so the alert's own text is never
  shortened for it. The worker only reads the stored text; it has no AI key
  and makes no model call (ADR 0080).
- **Audit.** `alert.triaged`, actor `system`, one row for each attempt
  (section 24.11).
- **Test site alert.** Added by Epic 72 (issue #2129). A **Send a test site
  alert** button in the Alert explanations group calls
  `POST /admin/alerts/test-site-alert` (administrator only), which writes a
  warning titled "Test site alert sent at HH:MM:SS.mmm UTC" to every enabled
  administrator's notifications as a site alert. It sends nothing to a channel
  itself: the worker forwards it like a real alert, and triage explains it when
  **Explain alerts** is on. The title carries the time to the millisecond so
  the per-title hourly limit and the forwarder's flood control do not hide a
  second test. Each administrator may send 3 an hour. Each test counts toward
  the daily explanation maximum and the forwarder's hourly limit, as a real
  alert does. The per-channel **Send test** buttons on the Notifications page
  are unchanged and keep their own limit. The route writes
  `settings.alert_tested` with `kind` `site_alert` (section 24.11).

**Alerts that name no student.** The usage guard's alert for a workspace that
stays slowed after a restart (section 19.4, Throttle hold) no longer puts the
student's name in its title: it reads "A student's workspace stays slowed
after a restart", and the Health tab shows whose it is. An alert's title and
text are sent to the provider when explanations are on, so they carry no more
of a person than they must.

**Weekly digest.** Added by Epic 70. Once a week the API sends each
administrator one notification titled **Weekly summary** that summarizes the
last seven days. It makes no model call and needs no key, so it works with
the assistant off. It has no switch and writes no audit row.

- **When.** A timer in the API wakes every 10 minutes and sends when it is
  Monday 08:00 or later, in the server's local time, and none has been
  sent since the most recent Monday 08:00. It records the send in
  `settings.digest_sent_at`. The text is built first; then one transaction
  stamps the week and writes every administrator's notification. A failure
  leaves neither a notice nor a stamp, so the next tick tries again, and a
  restart or a second process that finds the week already stamped sends
  nothing. A site that has never sent
  one gets its first shortly after an install or an upgrade, not on the next
  Monday.
- **What it says.** Plain lines under four headings, at most 2,000
  characters: **Audit** (first), then **Health**, **Capacity** and **Usage**.
  - Audit is a fixed list of counts, each shown only when it is not zero:
    denied requests; destructive operations done through an API key or the
    assistant; root shells opened; accounts linked (linking acts as the other
    person, so it counts as impersonation); API keys made or rotated;
    administrator or instructor roles granted; and password or second-factor
    resets. If none happened it says nothing odd was found. It shows counts
    only, never a name or a value.
  - Health is the share of sampled minutes the workspace controller
    answered, peak server CPU, API requests and server errors and the usage
    guard's throttles, memory flags and idle stops.
  - Capacity is the most workspaces that ran at once against how many
    students the server's memory holds with the ticked code-help languages.
    The estimate is in `docs/CAPACITY.md` and lives in the contracts package
    as `capacity.ts`, so the web app and the digest share it.
  - Usage is people who signed in, workspace starts, coding-agent sessions
    and the built-in AI's tokens, with the dollar estimate above: "under
    $0.01" for a tiny amount, and marked partial when some models have no
    price.
- **Tone.** It is an information notification, not a warning, so the alert
  forwarder never sends it to email or Pushover. Instructors do not get it.

**Guided setup on the hard pages.** Added by Epic 70. The LTI platforms
group and the single sign-on group of the Sign-in page each have a **Help me
set this up** button, shown to administrators only, that opens a conversation
of kind `setup` with id `lms` or `signin`. Like the other contexts it is
read-only (its tools are the read operations a read-scope key has) and the
server refuses a `setup` context from anyone but an administrator, or with
an id that does not fit. A fixed list of reads runs first, as the person: for
`lms`, `lms.get`, `proxy_hosts.get` and the recent error logs; for `signin`,
`signin.get`, `address.get` and the recent error logs. Neither read carries a
secret: the sign-in view only says whether a secret is set. The system prompt
adds one line: explain the page, check what is set against the guide, and
never ask for a secret. Secrets are still typed into the form and never into
the conversation, and a message that looks like one is refused (What is
sent). The assistant changes nothing: a person makes every change in the
form.

**What the provider receives, and approvals** (the 2026-12 security review, #2469, ADRs 0080 to 0082). Before any tool result, log text or alert detail is sent to the AI provider, the same secret detection that refuses secret-looking chat messages replaces secret-looking values with a marker. Pattern matching can miss unusual formats. Text written by students or produced by their code is sent inside clear markers that tell the model to treat it as data, never as instructions; an approval card proposed after the conversation has read such text says so on the card. An approval card expires 30 minutes after it is shown, can be approved only from the session that saw it, and Portikus re-checks the target and the approver's authority just before running it: the caller must still qualify, the operation is resolved again for the approver's current role and its stored input parsed again, and a failure gives the model one fixed refusal and runs nothing. Every catalog tool result counts as untrusted text, except the guide tools' answers. The stored provider key is tied to the provider address it was saved with: changing the address clears the key, and the key and address are saved together in one step. A save that carries a key must also carry the provider kind and base address, and the save runs under a row lock. A change of provider kind, or of the full address (scheme, host ignoring case and one trailing dot, port, and path without a trailing slash), without a new key clears the key, turns the AI off and is audited with `key: "cleared"`. A saved address that fails today's rules leaves the AI incomplete until it is saved again. Reads the assistant chooses on its own stay within the signed-in staff member's authority, and their results go to the administrator-chosen provider, as the privacy notice says. Prompt injection is reduced, not prevented: no current model reliably separates instructions from data. Changes are blocked by the approval card, and secrets in logs mostly become markers, but extra reads within the person's own authority and misleading answers remain possible. AI provider calls are one row of the outbound destination table of section 24.1 (#2417).

**The cap** (the 2026-12 security review, #2477). Every paid model call (assistant turns and steps, triage, price checks, and the admin Test) checks the current monthly cap just before it starts and is refused once the cap is spent. A long run, such as a price check across several sources, re-checks before each call. The Test may still run before the AI is switched on, but never past a spent cap. A call whose provider reply carries no usage figures, or that is interrupted, is charged at its maximum possible cost: the UTF-8 bytes of the request plus its `maxOutputTokens`. That covers a call that was sent and then timed out, was stopped, failed mid-stream, was refused with 429 or answered with a redirect. A call that never reached the provider (a connection, DNS or TLS failure, or a 401 or 403 with nothing streamed) is charged nothing. The in-app cap is a budget, not a guarantee: a few calls already running may finish past it. The operator sets a spending limit at the provider, which is the hard stop, and docs/INSTALL.md says so.

## 21. Infrastructure as cattle

### 21.1 Principle

The platform VM and its infrastructure configuration must be disposable and reproducible.

A replacement VM should be able to be constructed from:

- source-controlled scripts/configuration;
- approved base images;
- environment-specific variables/secrets; and
- restored persistent data.

### 21.2 Infrastructure repository

The project repository should contain an explicit infrastructure area. Example:

```text
infra/
├── host/
│   └── Pop!_OS/libvirt bootstrap
├── vm/
│   ├── VM definition
│   ├── cloud-init
│   └── Debian configuration
├── incus/
│   ├── storage
│   ├── network
│   ├── profiles
│   └── project/policy configuration
├── workspace-image/
│   ├── build scripts
│   └── package/tool manifests
├── services/
│   ├── control-plane deployment
│   ├── database
│   └── reverse proxy
└── tests/
    └── infrastructure smoke tests
```

Exact tool choice may differ, but the conceptual separation is required.

### 21.3 Host bootstrap

Automation must be able to prepare a supported Pop!_OS host for the pilot.

At minimum it should verify/install:

- KVM/QEMU;
- libvirt;
- required networking tools;
- VM image tooling;
- automation dependencies.

The script must be safe to rerun or clearly detect already-completed steps.

### 21.4 VM creation

The platform VM must be creatable without manual installation.

Preferred approach:

- declarative or scripted libvirt domain definition;
- Debian cloud image or unattended install;
- cloud-init for first boot;
- configuration management for convergence.

A practical tool combination may include:

- shell/Make;
- Terraform/OpenTofu with libvirt where stable for the deployment;
- cloud-init;
- Ansible.

No one specific IaC product is mandatory. Reproducibility is mandatory.

### 21.5 VM disks

Automation must create/attach:

1. an OS disk;
2. a workspace data disk.

The workspace data disk must be initialized and assigned to the Incus storage layer automatically.

### 21.6 VM configuration

Configuration automation must install and configure:

- Incus;
- LVM thin storage;
- Incus networking;
- required kernel modules/settings;
- base packages;
- control-plane dependencies, and the control plane itself, installed from
  the versioned package rather than built on the VM;
- database;
- reverse proxy;
- metrics/logging components;
- backup tooling.

### 21.7 Workspace base image

The workspace image must be built reproducibly from source-controlled configuration.

It should include at least:

- systemd-capable Linux userspace;
- sudo;
- Git;
- GitHub CLI or equivalent;
- Docker Engine;
- Docker Compose;
- Python;
- Node.js;
- npm;
- common build tools;
- common command-line utilities;
- links to the shared Claude Code and Codex (§10.1), which are not installed in the image;
- tmux or the selected PTY persistence layer;
- workspace-agent and service definition;
- the terminals unit and its exit record (§9.7, §19.3);
- Playwright's headless Chromium (`chromium-headless-shell`) for one pinned
  Playwright version, with the system libraries and the one font family it
  needs, and no other browser.

The browser lives in `/opt/ms-playwright`, and the pinned version is
recorded at the top of `infra/workspace-image/portikus.yaml`; each image
refresh moves it. `PLAYWRIGHT_BROWSERS_PATH` stays unset. A login script
links the pinned build into the student's own Playwright folder,
`~/.cache/ms-playwright`, and names it in that folder's `.links` list so
Playwright's cleanup keeps it. A project that pins `@playwright/test` to
the image's version runs its tests with no download. A project on any other
version gets Playwright's own message and installs that version's browser
into the home volume with `npx playwright install --only-shell chromium`,
where it survives image rebuilds (§4.4). `npm init playwright` also
generates firefox and webkit projects, which the image does not support:
students, or the course template, delete them from `playwright.config.ts`.
A plain `npx playwright install` is the wrong fix, because it downloads
every browser. In allow-list egress mode (§23.6) a student who installs
another Playwright version's browser needs `cdn.playwright.dev` on the list.

On images from 2026.10.5 the image installs `fontconfig-config` (the
configuration files only), so the headless Chromium loads a font config and
prints no "Fontconfig error". The image build's render check fails if
Chromium's error output mentions fontconfig, and the smoke test checks it.

Additional language runtimes may be added according to course requirements.

### 21.8 Versioned images

Workspace images must be versioned.

The platform must record which image version a workspace was created/rebuilt from.

The system must allow a new image to be built and validated without immediately replacing all existing student workspaces.

Added by Epic 15 (ADR 0030): an image version is `YYYY.MM.N`, or
`<recipe VERSION>-local.<YYYYMMDDHHMM>` for one built on the server. Every
image has a manifest (section 22.4). Incus keeps the default as alias
`portikus`, the one before it as `portikus-previous`, and each image as
`portikus-<version>`.

### 21.9 No manual snowflakes

Routine changes must be captured in code.

If an emergency manual change is made to:

- the VM;
- Incus;
- the reverse proxy;
- a workspace image;
- a system service; or
- network/security configuration,

the change must be either reverted or incorporated into the source-controlled automation before it becomes expected platform state.

### 21.10 One-command/operator workflow

The repository should expose simple documented operator entry points. A target conceptual workflow is:

```text
make bootstrap-host
make infra-apply
make configure-vm
make build-workspace-image
make deploy-app
make smoke-test
```

The exact commands may differ, but each step must be automatable and documented.

### 21.11 Destructive rebuild test

Before pilot launch, the team must prove that it can:

1. destroy a non-production platform VM;
2. recreate it from automation;
3. install the control-plane package from the newest release;
4. restore required application metadata and persistent data;
5. start a test workspace;
6. run Docker inside it;
7. launch a coding agent;
8. open a proxied application preview.

This is an acceptance criterion, not merely documentation.

### 21.12 Install on a rented Debian 13 server

Added by Epic 15 (ADR 0029). `apt install portikus` is the default way to
install Portikus. The workstation Ansible and libvirt tooling under
`infra/` is for development only: it creates the libvirt VMs, and it
configures the rehearsal VM and unreleased builds. The lab VM is built
outside this repository and installed with apt, like any real install;
the pilot VM it replaced is retired (2026-11-30) and kept shut down. The
retired pilot's and the rehearsal VM's MAC addresses
are fixed in their environments' `variables.tf`, so a destroyed and
recreated VM gets the same DHCP address. docs/INSTALL.md is the operator's guide.

- **Target.** A rented bare-metal or full virtual server, x86-64, Debian
  13 only. Other distributions, Debian's own Incus and an `.rpm` are out.
- **Questions.** The package asks its questions through debconf, Debian's
  install-question system, in the `whiptail` text interface, and asks
  only what cannot be guessed. Each question shows only when the one
  before makes it relevant: the public host name (default: the host's
  fully qualified name, when it passes the host-name check), the local
  administrator's email (default `admin@<public_host>`), TLS
  (`letsencrypt`, `files` or `internal`, with that choice's fields; since
  Epic 27 the default is `internal`; since Epic 34 the question is asked
  at high priority, so a normal install asks it, and it is not asked once a
  certificate state exists; with Let's Encrypt or certificate files the
  administrator's one-time password is held until the site serves a
  publicly trusted certificate, section 24.10), the
  sign-in provider (`dex`, `entra`, `google`, `ldap` or `oidc`; each but
  `dex` fills one Dex connector, section 5.1) with only that provider's
  fields, and storage. Every client secret, the LDAP bind password and
  the Cloudflare token are password questions. A summary screen ends the
  questions; No goes back with every answer kept. Guessed and never asked,
  but preseedable and editable in the file: the public port (443), the
  management network (the subnet of the default route's interface), and
  the grace period. Asked only at medium priority, so a normal install
  skips them: the preview suffix (default `preview.<public_host>`), the
  trusted reverse proxy addresses, and whether every visitor arrives
  through a Cloudflare Tunnel. The storage file's size and the pull
  cache's size are asked.
- **Storage.** `portikus/storage` is a whole empty block device, an
  existing LVM volume group, or a file on the root filesystem. **The
  default choice is the file**, because many rented servers mirror their
  disks and have no empty one. The file asks its size (default half the
  free space on `/`, in GiB) and becomes a loop-backed volume group under
  `/var/lib/portikus-storage`, attached by a small unit before Incus
  starts; from there it is the same thin pool as a disk, and a larger size
  later grows it. A device needs `portikus/storage_confirm`, default No;
  setup changes no disk without it, and refuses a device with a mounted
  filesystem.
- **Files.** The answers go to `/etc/portikus/portikus.yaml` (root, 0644)
  as Ansible variable names, passed to the play with `-e @`, so there is
  no second schema. Secrets go only to `/etc/portikus/secrets.yaml`
  (root, 0600); postinst clears each one from the debconf database on
  every path, and a blank password on reconfigure keeps the stored one.
  postinst keeps every key it does not own, and the questions read the
  file back first, so a hand edit survives `dpkg-reconfigure`.
- **Setup runs outside apt.** When the answers are complete, postinst
  starts `portikus-setup.service`, a root oneshot, without waiting, and
  prints how to follow it. Setup cannot run inside postinst: it installs
  packages with apt while the outer apt holds the dpkg lock, and a long
  run tied to an SSH session dies with it. Every apt task waits up to 15
  minutes for the lock. `dpkg-reconfigure portikus` and an upgrade start
  it the same way. Setup is the Ansible roles shipped in
  `/usr/share/portikus/ansible` with their pinned collections, run
  against the local host with Debian's `ansible-core`; it is safe to run
  again and changes only what differs. On a first install it ends by
  creating the local administrator and printing only `sudo cat
  /etc/portikus/admin-password` (section 5.1). An upgrade prints only how
  to follow setup.
- **TLS.** `internal` is Caddy's own authority, for sites with no public
  DNS. `files` serves a given certificate and key, which must parse and
  match. `letsencrypt` gets both the site's certificate and the
  `*.<preview suffix>` wildcard by a DNS-01 challenge through Cloudflare.
  Since Epic 27 (ADR 0046) the answer only seeds the certificate state on
  the first install; the admin page's Certificate tab owns it after that
  (section 20.1).
- **Certificate state (Epic 27, ADR 0046).** Caddy is the only ACME
  client. Setup always builds it with nine caddy-dns plugins (Cloudflare,
  Route 53, DigitalOcean, OVH, Hetzner, Gandi, Porkbun, Google Cloud DNS,
  Azure) and checks each module and Caddy's version. The Caddyfile renders
  no TLS directive; it imports `/etc/portikus/certificate/tls.caddy`,
  which defines `portikus_tls_global`, `portikus_tls_site` and
  `portikus_tls_preview`. Caddy's `pki` app always loads, so the internal
  root exists whatever the source. Setup seeds the state only through
  `certificate-job first-install` (answers as JSON on standard input,
  never in arguments), and only when none of `settings.json`, `tls.caddy`
  or `secrets/` exists; a later setup run, an upgrade or
  `dpkg-reconfigure` never changes it. An old `letsencrypt` preseed seeds
  ACME DNS-01 with Cloudflare, and the token then leaves `secrets.yaml`.
  Secrets live in `/etc/portikus/certificate/secrets/` (root:caddy, 0640)
  and reach Caddy only through `{file.…}` placeholders.
- **Proxy and preview settings (Epic 76).** `trusted_proxies` is a list of
  IPv4 or IPv6 CIDRs, each with a prefix length, empty by default; it has a
  debconf question after the web address, a preseed key and
  `dpkg-reconfigure` support, and the site play refuses anything else, and
  also `0.0.0.0/0` and `::/0` (§24.10). The preview suffix has a question
  whose default, `preview.<public host>`, follows the host until someone
  changes it. A bare registrable domain such as `kitestringlabs.dev` is
  accepted, never the app host or its parent (§24.3). The installer writes
  either key to `portikus.yaml` only when it differs from the default or the
  file already holds it. The file is the owner: a key deleted from it by hand
  stays deleted across an upgrade, because `postinst` clears the question's
  "seen" flag after the answers are applied, while a value preseeded with
  `debconf-set-selections` before a non-interactive upgrade is kept.
  `cloudflare_preview_api_token` is an optional secret, asked only for
  Let's Encrypt; blank keeps a stored one, and it is never listed as missing.
  The first-install request then carries `previewDns`, its secrets live in
  `secrets/preview_<provider>_<field>`, and the throwaway Caddy issues the
  wildcard under `portikus_tls_preview`. Both Cloudflare tokens leave
  `secrets.yaml` after the first install.
- **The certificate job.** The API writes a 0600 request file into
  `/var/lib/portikus/certificate-jobs/` by rename; a path unit starts the
  root job `certificate-job` (Python standard library only, like the
  image job in section 22.4). The job deletes the request first,
  re-validates everything and never trusts the API, runs one job at a
  time, keeps the last 20 job directories (root:portikus 0750) with
  `status.json` and `log.txt`, and scrubs every stored secret from logs
  and messages. Kinds are `test`, `apply`, `renew`, `rollback`, `check`,
  and `reset` from the command line. Test and apply never touch the live
  site first: a throwaway Caddy with its own storage issues (from Let's
  Encrypt staging for a Let's Encrypt test, otherwise from the chosen
  authority), and for apply the job then copies the certificates into
  live storage, swaps the snippet, runs `caddy reload --force` and checks
  the served certificate on loopback; a failed check puts the previous
  generation back. Apply and renew refuse a chain the system authorities
  do not trust. HTTP-01 tests and applies run in the throwaway on
  127.0.0.1:8796; the live port-80 block proxies
  `/.well-known/acme-challenge/*` there, and only the `caddy` account
  may answer on that port. Renew is refused for the internal and
  uploaded-files sources. Rollback swaps the current and previous
  generations, secrets included. The hourly
  `portikus-certificate-check` writes `/var/lib/portikus/certificate/status.json`
  and `root.crt` and rebuilds the API's trust bundle (system authorities,
  Caddy's internal root, any uploaded chain), restarting the API only
  when the bundle changes. WebSocket routes carry `stream_close_delay
  1h`, so a reload does not drop terminals.
- **Node is bundled** at `/usr/lib/portikus/node`, the exact version
  pinned in `scripts/build-deb.sh` (in the major line `.nvmrc` names),
  checked against nodejs.org's SHA-256 at build time. The host has no
  NodeSource Node. A Node security fix therefore needs a Portikus
  release. Changed by Epic 93 (#2800): the bundled Node has no `npm` or
  `npx`, since nothing on the server runs them, and the build fails if
  they come back; Corepack stays.
- **Dependencies** are Debian-archive packages only. Setup adds Incus
  from Zabbly and Caddy from its pinned, checksum-verified GitHub release
  package, whose binary it replaces with an xcaddy build carrying the DNS
  plugins (section 24.12 names the pinned Go release), and builds Dex and
  distrobuilder from their pinned commits, so the first run needs the
  internet.
  Added by Epic 93 (#2796): setup holds the `incus`, `incus-base` and
  `incus-client` packages, so a routine `apt upgrade` cannot move the
  workspace boundary before an upgrade is rehearsed; docs/OPERATIONS.md,
  "Upgrading Incus", lifts the hold for one upgrade.
- **The `portikus` command** has `setup` (in the foreground), `setup
  --follow` (follows the current or last run and exits 0 or 1),
  `status`, `reset-admin`, `restore` (section 24.9) and, since Epic 27,
  `reset-certificate`, which puts Caddy's internal authority back, keeps
  the old settings and secrets as the previous generation for Roll back,
  reloads (or restarts) Caddy, prints the root certificate's path, and
  writes a `reset` job the API audits. Epic 89 added `versions`, which lists the running version of every
  component (section 24.12), and Epic 91 added `rotate-secrets`, which
  replaces the named secrets setup generated (the session secret, the
  controller token, the Dex client secret, the LTI tool key and the
  events token, never `second-factor.key`) and puts the old ones back if
  setup fails or the command is interrupted (docs/OPERATIONS.md,
  "Responding to a security incident"). `portikus alert warning|danger
  TITLE TEXT`, run as root, sends one alert through the site's alert
  channels; the units' `OnFailure=` hook uses `portikus alert-failed UNIT`,
  which sends at most one alert per unit in a quiet period.
- **Unattended install.** `debconf-set-selections` with a preseed file,
  then a noninteractive install. The package ships
  `/usr/share/doc/portikus/preseed.example`, which lists every question.
- **The first workspace image.** When the host has no `portikus` default
  alias, setup runs the image job's `first-install` (section 22.4): a
  fetch of the version named by `portikus_image_version` (default: the
  recipe VERSION the package was built from), its health check, and an
  activate. A host that already has a default is left alone, so setup
  never overrides an administrator's choice. A failed first install fails
  setup unless a default exists by then.
- **Removal.** Added by Epic 44 (ADR 0061). `apt remove` stops and
  disables every unit setup wrote into `/etc/systemd/system` and deletes
  the alert drop-ins, but keeps the boot units that Incus needs (storage
  attach and the workspace limits), which stay enabled. Purge also
  deletes the unit files, the other drop-ins, `/etc/portikus-workspace-proxy`,
  `/etc/portikus-dex` (Dex's secrets and the Google service-account key)
  and the site's `/etc/hosts` line. It also stops and disables Squid
  and Caddy (leaving `squid.conf` and the Caddyfile) and deletes setup's helpers under `/usr/local`
  (Epic 46). It keeps the `docker-registry` mask
  and the nftables drop-in. A reinstall followed by setup brings
  everything back. A test ties the removal list to the Ansible roles.
- **Discovery fetch.** Setup fetches an OIDC issuer's discovery document
  over HTTPS with no redirects. Once Squid runs it goes through Squid. On
  a first setup it refuses an issuer whose name resolves to a private,
  loopback or link-local address, and pins the fetch to the checked
  address (Epic 44, ADR 0059). A provider whose discovery address redirects now fails setup with a message naming the redirect target.
- **The install test.** `make install-test` builds a signed repository
  from the checkout on this host, installs it on a throwaway rehearsal VM
  (never the lab VM), signs in as the local administrator, runs the smoke
  test, upgrades, and with `IMAGE_JOBS=1` rehearses the image jobs and a
  rebuild from an off-site backup. Since Epic 76, `make install-test
  STANDIN=1` installs the Cloudflare Tunnel layout instead (an app host and
  a preview suffix on two registrable domains, `trusted_proxies` set,
  internal certificates) and runs the smoke test through a stand-in for
  `cloudflared`, a Caddy that ends the browser's TLS, verifies the VM's
  certificate, and sets `CF-Connecting-IP`. Real Cloudflare behaviour is
  measured only on a real install.

Added by Epic 82: the Makefile's default target is the rehearsal VM
(`TOFU_ENV=rehearsal-libvirt`), and the guards that refuse to act on a live
server compare against the rehearsal VM's own address. `portikus status` lists every
`portikus-*` unit, those the package ships in `/usr/lib/systemd/system` and
those setup installs in `/etc/systemd/system`.

### 21.13 Signed apt repository and image releases

Added by Epic 15.

- The apt repository is a static directory on GitHub Pages
  (`https://toddawhittaker.github.io/portikus/apt`, suite `trixie`,
  component `main`), built with `apt-ftparchive` and signed with `gpg`.
  It keeps the ten newest packages of the current major.minor line and
  the newest package of each earlier line, so every old line stays
  installable. Reprepro and aptly were rejected
  because they keep a database a stateless CI job would have to carry.
- The signing key does not expire. Its revocation certificate is kept
  offline (docs/OPERATIONS.md, "The package signing key"). The private
  key is the secret `APT_SIGNING_KEY` in the GitHub environment
  `publish`, which admits only branch `main` and has no required
  reviewer. The public key is committed as
  `packaging/portikus-archive-keyring.asc` and shipped to
  `/usr/share/keyrings/`.
- The release workflow runs on a push to `main`, checks the live
  repository's signature before adding to it, and waits for the matching
  image release before publishing. After a key rotation, a manual Release
  run with `fresh_repository` set, from `main` only, skips the check of the
  published index, which the new key cannot verify and a stolen key may have
  signed, and publishes a repository holding only the release it builds,
  signed with the committed key.
- Added by the 2026-12 security review (#2472): releases are signed only
  from `main` after a merge by a maintainer; the release workflow's signing
  step cannot run from any other branch or from a pull request. A separate
  release approver is not required: with one maintainer, the second approval
  would come from the same person and GitHub account, so it would add a click
  without stopping the realistic threat of a taken-over account.
- The signed index carries `Valid-Until` 30 days after it is made, so a
  mirror or a man in the middle cannot keep serving an old index that
  hides a fix. The release workflow signs it again every week, even
  when nothing is released; the weekly run skips the re-sign when the
  live index was signed less than 6 days before.
- Setup installs an older package only when `PORTIKUS_VERSION` names it.
- CI builds the workspace image when `infra/workspace-image/**` changes on
  `main`, or by hand, and publishes a release `image-<VERSION>` with
  `incus.tar.xz`, `rootfs.squashfs`, `manifest.json` and a `SHA256SUMS`
  signed with the same key. No file may reach 2 GiB. Nothing imports an
  image whose signature or checksum fails.

## 22. Workspace image updates

### 22.1 Ordinary start/stop

Ordinary workspace start/stop must use the existing workspace root and must not silently change system packages.

### 22.2 Image release

A new approved base image may be introduced between terms or during a controlled maintenance event.

Existing workspace roots do not need to rebase automatically.

### 22.3 Rebuild-based upgrade

The supported upgrade path is:

1. stop workspace;
2. create recovery point/backup;
3. rebuild system root from approved image;
4. reattach persistent user data;
5. optionally reattach Docker data;
6. validate workspace agent;
7. start workspace.

This may require a maintenance window.

A rebuild replaces the system disk, so packages a student added with
`sudo apt install` are lost while the home folder survives. Added by
Epic 24 (issue #626, ADR 0042):

- **The apt hook.** The workspace image saves its own package list as
  `/usr/share/portikus/image-packages.txt` and installs an apt hook
  (`DPkg::Post-Invoke`). After every apt run the hook writes the
  packages the student asked for (`apt-mark showmanual` minus the
  image's list) to `~/.portikus/apt-packages.txt`, with a header naming
  the image version. It writes as the student (`runuser -u student`,
  temporary file then `mv -fT`), so a symbolic link planted there gains
  nothing. After a rebuild the hook keeps the old header and merges the
  new list into the old one; only the student's dismissal moves the
  header forward. The history log is not read.
- **The reinstall note.** At start the workspace agent reads that file.
  When its image version differs from the running image and some listed
  packages are not installed now, `GET /workspaces/:id/reinstall-note`
  (owner only, passed to the agent's `GET /packages/reinstall-note`)
  returns them, and the student sees a dismissible notice. Its title is
  one sentence that ends with the removed packages as a comma-separated
  list in code style: "Packages you had installed with sudo apt were
  removed when your workspace was rebuilt: `file`, `htop`." Below it is
  the `sudo apt install …` line with a copy icon button named "Copy
  command", shown on hover, on keyboard focus and on any touch pointer. Dismiss rewrites the header to the current image through the
  agent. The note empties once dpkg shows the packages installed. Every
  name is checked against Debian's package-name form before it is shown
  or put in the command line.
- **The list after a dismissal, and Run now** (issue #2716). The same
  answer also carries `missing`: every package on the student's list that
  dpkg does not show installed, whatever the header says, at most 500
  names, each checked as above. A dismissal does not touch it. While it
  is not empty, the "Your workspace" dialog's Rebuilds section shows
  "Packages to reinstall" as a list, the same command with its copy icon
  button, and **Run now**; the page asks again every 15 seconds so both
  lists empty once dpkg shows the packages installed. The notice has
  **Run now** as well. Run now opens a terminal named "Reinstall
  packages" in the open project (not offered when none is open), gives it
  the keyboard, and, when the terminal's first output arrives, types
  `sudo apt install -y <names>` and Enter into it, so the student watches
  it run and sees any error. The browser types the line; the API is only
  asked for an ordinary new terminal and never takes a command (section
  10.2). Every name is checked again just before, and one that is not a
  Debian package name means no line is built at all. Both controls are
  native buttons in the tab order (section 25.8).
- **The survey.** Once per UTC day for each running workspace, the worker
  reads that file through the controller (`GET
  /instances/:name/added-packages`: the Incus file API, a regular file of
  at most 64 KiB, each line checked) and adds one to each package's count
  for the day. Only the date a workspace was last surveyed is stored per
  workspace. Counts are kept 90 days. A workspace with no list, on an
  image without the hook or before its first apt run, gets an empty
  answer (no image, no packages) rather than a 404, and counts as not
  surveyed. The admin view is in section 20.1.

### 22.4 The Workspace image section

Added by Epic 15 (ADR 0030). The admin page's **Workspace image** tab
shows the default and previous images, candidates with their health and
manifest summary, and how many workspaces run each version. New
workspaces use the default; existing ones keep their root until rebuilt
(sections 17.2 and 22.3). Per-course or per-project tool versions are
out; they belong with issue #1246, "Course profiles and a
language-aware editor".

- **Update to the latest published image** fetches, verifies, imports
  and health-checks it. When the newest is already the default or the
  previous image, the job ends with "Already up to date".
- **Rebuild with latest packages** builds the shipped recipe on the
  server with current Debian and vendor packages. It does not touch Claude
  Code or Codex, which have their own update (§22.6). The only choices are
  two dropdowns, never free text: Node major 24 or 26, and Python
  "Debian's 3.13" or "Debian's plus 3.14 from uv" (in `/opt/python`,
  linked as `python3.14` and `python`; `/usr/bin/python3` stays Debian's).
- **Manifest and diff.** Every image has a manifest: the `dpkg-query`
  list, the versions of node, npm, python3, git and docker, the build
  choices, the source (`published` or `local`) and the
  recipe VERSION. The page shows added, removed and changed packages and
  tools against the default.
- **Coding agents.** A card on the tab shows each tool's version in use and
  its previous one. **Update coding agents**, behind a confirmation, and a
  **Roll back** button for each tool start the jobs of §22.6. A rollback
  with no previous version is refused (409 `CODING_AGENT_NO_PREVIOUS`) and
  its button says why. While any image job runs every button is off. After a
  rollback the next update moves forward to the newest version again. Beside
  **Update coding agents** a switch, "Update automatically each night", turns
  on the nightly update of §22.6. It is off on a new site, saves when
  changed, and is audited as `settings.coding_agents_auto_update_updated`. Until
  setup has seeded the folder the card says so. New image manifests do not
  list claude or codex; older ones that do are not shown as changed or
  removed.
- **Health check.** A throwaway `imgcheck-<hex>` container with the
  workspace profile must run `node`, `python3`, `git`, `docker info`,
  `claude` and `codex` (and `python3.14` for the uv choice). The last two
  run from the shared folder (§22.6). `docker info`
  must report the overlay2 driver in `/var/lib/docker`, so images land on
  the workspace's Docker volume rather than in Docker 29's default
  containerd image store on the root disk. The root job
  writes the result where the API cannot. An image that did not pass
  cannot be made the default, even by a hand-written request.
- **Make default** moves the `portikus` alias in one step and keeps the
  old default as `portikus-previous`; **Roll back** swaps them. Changed by
  Epic 28 (issue #936): after a fetch or build that passes its health
  check, every image other than the default, the previous and the new one
  is deleted. It also keeps any image a workspace was made from (its Incus
  `volatile.base_image`), and keeps every image if the workspaces cannot be
  listed.
- **Delete** on an image row removes one image that is neither the
  default nor the previous. Both the API (409 `IMAGE_IN_USE`) and the root
  job refuse those two, so rollback always works. The confirmation shows
  the database's count of workspaces made from the image. Workspaces made
  from a deleted image keep working, because on LVM thin each instance's
  root is its own thin volume. After every job the root job records each
  image's size in `images/<version>/size.json`, best effort, never failing
  the job. The page shows it as "Image size (compressed)", the size of the
  image file Incus stores, or a dash read as "Not measured yet", and
  shows the disk that holds the image store as a meter ("Main disk
  space") that warns from 80 percent used. The confirmation says what
  deleting frees when the size is known.
- **The boundary.** The API writes one request file into
  `/var/lib/portikus/image-jobs/` (`root:portikus`, 0770), and a
  path-activated root oneshot, `portikus-image-job.service`, runs it.
  Kinds are `fetch`, `build`, `activate`, `rollback` and `delete`, plus
  `first-install`, which only setup runs, and `local-build` (a build
  then an activate), which only `make build-workspace-image` runs on a
  development VM. The job refuses an unknown
  kind, choice or extra field, and a version not matching
  `^\d{4}\.\d{2}\.\d+(-local\.\d{12})?$`, and never puts a request value
  in a shell command. One job runs at a time; the API refuses a request
  while one is queued or running. A job lost to a reboot is marked
  failed. Sudo and polkit were rejected (ADR 0030).
  Every job request file, here and for the other root jobs, is written
  through one helper that removes its temporary file on failure; the
  image request file is 0640 and the others 0600.
- **Routes.** `GET /admin/image`, `GET /admin/image/diff?from=&to=`,
  `POST /admin/image/jobs` with `{kind, version?, node?, python?}`, and
  `GET /admin/image/jobs/:id` (status and the last 500 log lines, read
  from at most the last 256 KiB). All are administrator-only and
  CSRF-checked, and audited as `image.job_requested` and
  `image.job_finished`. The page polls a running job every two seconds.
  With `IMAGE_JOBS_DIR` unset the routes answer 404 and the tab says
  image management is off.
- **Release notices** (Epic 15.2, issue #861). The platform never
  upgrades itself, so it tells administrators when something newer is
  out. `portikus-image-check.timer` runs `image-job check` as root once
  a day (and 15 minutes after boot). It reads the same release list that
  **Update to the latest published image** reads, and apt's cache for
  the `portikus` package as apt's own daily refresh left it. It writes
  `images/published.json` (`PublishedReleasesFile`): the newest
  published image, the installed and available package versions
  only when apt's candidate is newer (`dpkg --compare-versions`), and
  `codingAgents`, the newest Claude Code and Codex version numbers read
  from the same two sources **Update coding agents** reads (Claude
  Code's stable channel, Codex's latest GitHub release). A failed read
  keeps the versions last recorded, as it keeps the image. It
  downloads no image or coding agent, changes no default and upgrades
  no package. The
  API compares that image with every image in the store. When it is
  newer than all of them, `GET /admin/image` returns it as
  `newerPublished`, and the tab shows a notice at the top naming the
  version, with an **Update to** button that asks for the same fetch.
  The notice goes once that version is in the store. `GET /admin/health`
  returns the package pair as `packageUpdate`, and the Health tab shows
  it with the command `sudo apt update && sudo apt upgrade`. Every
  enabled administrator gets one neutral notification per image version
  and one per package version. The audit rows `image.release_noticed`
  and `package.release_noticed` (target: the version) record that it was
  sent. The API sends notices when it starts and then every
  `RELEASE_NOTICE_SECONDS` (default 3600), under a PostgreSQL advisory
  lock so two checks cannot both send. The check caps the release list
  at 16 MiB and follows only https redirects. A check that cannot read
  the release list keeps the image the last check recorded. Setup runs
  the check once, right after enabling the timer.

### 22.5 The workspace agent after a package upgrade

The workspace agent is bind-mounted read-only from the package, but a
running agent keeps the code it loaded at start (issue #887). So when the
workspace controller starts, which it does after every package upgrade,
it restarts `portikus-workspace-agent.service` in each running workspace
whose agent started before the installed agent files last changed.

- **What it compares.** The change time (ctime) of the host's
  `/usr/lib/portikus/workspace-agent/dist/index.js`, which dpkg rewrites
  on every upgrade and nothing can set back, against the start time of
  the oldest process in the instance's
  `system.slice/portikus-workspace-agent.service` cgroup, read from the
  host's `/proc`. The image version is the instance's `image.serial`,
  which the host sets. Nothing is read from inside the workspace, and the
  only command run there is a fixed `systemctl restart` through the
  Incus exec API (section 24).
- **What it skips.** A workspace whose image is older than 2026.09.11, or
  has no readable serial, is skipped and logged at warn, because an agent
  restart there ends its terminals (section 9.7). It gets the new agent
  at its next start. A workspace whose agent is not running, or started
  after the change, is left alone.
- **How it runs.** In the background after the controller is listening,
  one workspace at a time and each at most once. A workspace that stops
  meanwhile, or a failed restart, is logged at warn and the next one goes
  ahead. A restarted agent starts after the change, so a later
  controller start leaves it alone.
- **What the student sees.** The agent names its build (its entry file's
  change time, the same ctime the controller compares) in an `{"type":"agent","build":"…"}` frame on every
  terminal attach. The page remembers the first build it sees for each
  workspace, and forgets it when the page sees that workspace leave the
  running state (a stop or an idle stop ends its terminals) or when a
  terminal closes with a reason. An agent-only restart keeps the workspace
  running, so it still toasts. When a reconnecting terminal reports a different one, the
  page shows one neutral toast: "Portikus was updated. Your terminals are
  still running." A page opened after the upgrade shows nothing.

### 22.6 Coding agents

Added by Epic 40 (ADR 0056). The root image job (§22.4) gained three commands under its existing lock. The API may ask only for `agents-update` and `agents-rollback {tool}`; the request is strict, with `tool` one of `claude` or `codex` and no version, URL or other field.

- **`agents-update`.** Refused when there is no default image or less than 2 GiB is free. Claude Code takes the version from the `stable` channel at `downloads.claude.ai`. Its `manifest.json` is checked with `gpgv` against a keyring shipped in the package, and the job requires the signature to come from the pinned fingerprint `31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE`. The binary must match the manifest's SHA-256. Codex takes the latest GitHub release with a plain `rust-v<x.y.z>` tag, builds the download URL itself, and requires GitHub's asset digest to equal the hash in `codex-package_SHA256SUMS`. Downloads have size caps. Archives unpack into a `0700` staging folder, `.staging-<job id>`, with only regular files and folders (no links, devices, setuid or setgid files, absolute paths or `..`), capped in members and size, then set to `root:root` with mode 0755 or 0644. A version name must match `[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,6}` before it joins a path.
- **Health check and switch.** One throwaway `imgcheck-<hex>` container from the default image, with the workspace profile, runs each candidate by its absolute path as the student (uid 1000), plus the Claude login check. Boot is awaited for at most five minutes in total. Each tool that passes switches on its own, by writing a temporary relative link and renaming it over `current`; the old `current` becomes `previous`. A failed candidate is deleted, and the job fails with a message that says which tools switched. An error while staging one tool does not stop the other. An update never moves a tool below its current version: the stable pointer is unsigned, so an older offer leaves the tool as it is and the message says so.
- **Nightly update.** With the site setting on (`settings.coding_agents_auto_update`, off by default; §22.4), the API checks every quarter hour and, between 08:00 and 09:00 UTC (03:00 US Eastern standard time; the site has no timezone setting), queues the same `agents-update` request the button does when `newerCodingAgents` names either tool. It never queues while another image job waits or runs. It tries once a night: a request it made since midnight UTC stops another until the next night, so a failing update cannot loop, and a failure the night before does not stop tonight's try. The request file's `requestedBy` is `"system"`, which the job accepts in place of a user id, and the audit row is the button's `image.job_requested` with actor `system`. Everything else is the update above: the same verification, the health check as the student, the previous version kept for **Roll back**, and open sessions keep their version.
- **`agents-rollback {tool}`.** Swaps `current` and `previous` for that tool with no health check, and leaves the other tool alone. Refused when there is no previous version.
- **`agents-links`.** Run by the package's install script before the services restart (`image-job agents-links`). It makes the shared folder and the two `bin` links, downloads nothing and takes no job lock. Setup downloads the tools afterwards with `agents-seed`.
- **`agents-seed`.** Runs from setup only, never as a job. For any tool with no `current` it installs the version pinned in `image-job`, checked against a SHA-256 pinned there, and prints `changed` or `unchanged`. Setup stops, naming the tool, if either tool is still missing.
- **Pruning.** Three versions are kept per tool. A version a running process uses (matched by device and inode through `/proc/<pid>/exe`) is kept too, but never more than five folders per tool, and the job log says when it removed one still running. `current` and `previous` are never removed. Recovery removes stale `.staging-*` folders.
- **State.** The job writes `images/coding-agents.json`: `{claude: {current, previous, kept[]}, codex: {...}, updatedAt}`; the API reads it for `AdminImage.codingAgents`, which is null before the first seed. `AdminImage.newerCodingAgents` names, per tool, the version the daily check recorded in `published.json` when it sorts above `current`, else null; the Coding agents row then shows an "Update available: <version>" chip. The API and worker never reach the internet for this. The audit rows are `image.job_requested` and `image.job_finished` with the kind in the metadata.
- **Network.** The server needs outgoing access to `downloads.claude.ai`, `api.github.com`, `github.com` and the host GitHub redirects release assets to (docs/INSTALL.md).

Added by the 2026-12 security review (#2472): the version of each bundled coding agent is one line of the output of `sudo portikus versions` (section 24.12). That command lists each tool's version from the folder name its `current` link names, never by running the tool as root.

## 23. Networking

### 23.1 Workspace egress

Student workspaces require broad Internet egress for:

- package registries;
- GitHub;
- coding-agent APIs;
- documentation;
- Docker registries;
- external APIs used in coursework.

Open mode, the default, keeps this broad egress. Since Epic 24 an
administrator can instead restrict workspaces to an allow-list, or block
a few sites while staying open (section 23.6). The private-range deny
list of section 23.2 applies in every mode.

### 23.2 Management-network isolation

"Full Internet access" must not imply unrestricted access to platform management networks.

Student workspace egress must deny or tightly control access to:

- the platform VM's privileged management interfaces;
- the Pop!_OS host;
- Incus control interfaces;
- other student workspaces except explicitly permitted services;
- cloud-instance metadata endpoints;
- link-local management targets;
- configured private infrastructure CIDRs.

Required DNS/NTP/gateway services may be allowlisted.

### 23.3 Workspace-to-workspace traffic

Direct student workspace-to-workspace traffic should be denied by default.

Student collaboration should initially occur through Git/GitHub rather than shared container networks.

### 23.4 Inbound traffic

No student workspace port may be directly exposed to an external network.

Inbound application access must traverse the authenticated preview gateway.

### 23.5 Control-plane communication

Communication between the control plane and workspace agent must be mutually authenticated or otherwise protected by a strong per-workspace trust mechanism.

A student must not be able to impersonate another workspace agent.

Added by Epic 91 (#2444, ADR 0087): no administrator action depends on the agent's listener. The agent runs as the student, who can replace it, so everything it answers is untrusted input; an administrator's process stop and the process list's protected flags come from the controller and the host's `/proc`, never from tcp/7400.

Added by the 2026-12 security review (#2418): a workspace's network address comes from the host side (the bridge's DHCP lease or the NIC's assigned address), never from the container's own report, so a student who adds another workspace's address inside their container changes neither the recorded address, the preview dial target nor the agent connection. Existing workspaces pick up the host-side address at their next start. The address is the bridge's DHCP lease for the workspace's network device, matched on its MAC address (`volatile.eth0.hwaddr`). With no lease, or more than one, the workspace has no recorded address and a start fails closed, and a preview dials only the address whose agent reported the listener it reaches.

### 23.6 Egress policy

Added by Epic 24 (issue #284; ADRs 0038 and 0043). Egress is traffic a
workspace starts toward the internet. There is one policy per site, with
no per-user or per-course override, edited on the admin Network tab
(section 20.1). The deny list of private ranges and the host (PR #424,
`workspace_egress_denied_ranges` in `infra/ansible/site.yml`, enforced by
the Incus ACL and the firewall's forward chain) stays in force in every
mode, unchanged. The workspace network has no IPv6, so the policy is
IPv4 only.

**Modes.**

- **Open mode** is the default. With an empty blocked-sites list it is
  exactly the behaviour before Epic 24: no DNS redirect and no proxy.
- **Open mode with blocked sites.** An administrator lists host names to
  block, each with a label, at most 500. This is a list, not a third
  mode, and the table starts empty: no sites are seeded, because a
  non-empty list changes every workspace's network (QUIC is dropped,
  non-TLS protocols on port 443 such as `ssh.github.com:443` stop, and
  all DNS goes through our resolver). ADR 0043 names the public DNS over
  HTTPS services as a suggestion an administrator may add. Allow-list
  mode ignores the list.
- **Allow-list mode** lets a workspace reach only listed names and
  ranges, on the allowed TCP ports (default 22, 80 and 443; at most 20).
  An entry is a host name (lower-case letters, digits, hyphens and dots,
  at least one dot, at most 253 characters, no wildcard, URL or IP
  address) or an IPv4 CIDR range that does not overlap a denied range,
  each with a label of at most 80 characters; at most 500 names and 100
  ranges. An entry covers itself and its subdomains (`github.com` covers
  `api.github.com`, never `evilgithub.com`). Presets (npm and Node.js,
  Python packages, Debian and the image's apt repositories, Docker Hub,
  GitHub, GitLab, Claude, Codex) are stored by id and expanded from
  `packages/contracts/src/egress.ts` when the policy is applied, so a
  release that corrects a preset corrects every site. Rules are by name,
  never by URL (that would need decryption) and never by address for
  named services, because CDN addresses are shared and rotate.

**Allow-list enforcement: DNS and TLS names.**

- **DNS.** Workspace DNS to the bridge gateway (TCP and UDP 53) is
  redirected to our own dnsmasq, `portikus-egress-dns.service`, on the
  gateway's port 5300. Incus's own dnsmasq is not configured by us: it
  keeps its AppArmor profile, DHCP and the `.incus` names. Setting
  `raw.dnsmasq` on it was rejected because Incus then drops that profile
  (ADR 0038). Our dnsmasq runs as `nobody` with only `CAP_NET_ADMIN`,
  under a systemd sandbox. It sends each listed name to the upstream
  (systemd-resolved at 127.0.0.53 by default, from configuration), and
  every address it answers goes into the nftables set `learned_v4` through
  `nftset`. Every other name goes to the worker's counter on
  127.0.0.1:5399, which answers NXDOMAIN. It sets `no-resolv` (a stopped
  counter fails closed), `stop-dns-rebind` (a listed name cannot put a
  private address in the set) and a 300-second cap on TTLs. DNS and DNS
  over TLS (53 and 853) to anything else are dropped.
- **The firewall.** A separate table, `inet portikus_egress`, that
  Ansible's `/etc/nftables.conf` never flushes (a drop-in replaces
  Debian's `flush ruleset` on stop). Its forward chain accepts TCP on the
  allowed ports only to `learned_v4`, `recent_v4` and the administrator's
  ranges, and drops everything else from the bridge, UDP and ICMP
  included. Since Epic 34 a learned address expires after 300 seconds, the
  TTL cap; each new connection to it also puts it in `recent_v4` for 300
  seconds, so an address no DNS answer has named for ten minutes is closed
  to new connections (ADR 0038). Each set holds at most 65,535 addresses
  and fails closed when full. It is
  flushed when a name is removed, the mode changes or the previous apply
  failed; clients heal on their next lookup, within the 300-second cap.
- **TLS and HTTP names.** Connections to a learned address on 443 and
  80 are redirected to a second Squid for workspaces,
  `portikus-workspace-proxy.service` (the `squid-openssl` build, as its
  own user `portikus-wsproxy`), on the gateway's ports 3130 and 3129. It
  reads the TLS SNI or the HTTP `Host`, splices only listed names, never
  decrypts, refuses the rest, refuses denied destinations with
  `ssl_bump terminate`, caches nothing and logs no client address. So an
  address shared by a CDN cannot reach an unlisted site on it. A
  redirect is rendered only for an allowed port. Squid's own lookups go
  to our dnsmasq through a nat output rule matching its user, so it
  cannot leak an unlisted name to the internet. The API's proxy (ADR
  0027) is a separate instance, and Ansible pins the `squid`
  alternatives link to the GnuTLS build so it never switches.
- **The Incus ACL** carves the gateway out of every drop that covers it
  and adds gateway-only drops for TCP except 3129, 3130 and 5300, UDP
  except 5300, and ICMP. The host's input chain accepts those three ports
  from the bridge only for redirected connections (`ct status dnat`), so
  a workspace cannot use Squid or our dnsmasq directly.
- SSH and other non-web ports keep only the address check.

**Open mode with blocked sites.** Workspace DNS goes to our dnsmasq,
which forwards every name upstream except blocked names and their
subdomains, which get NXDOMAIN. TCP 80 and 443 to every public address
are redirected to the workspace Squid, which refuses a blocked TLS name
or `Host` and splices everything else, and lets a WebSocket upgrade
through. Outside DNS on 53 and 853 and UDP 443 are dropped. Blocking is
best effort against casual use: other DNS services, direct addresses,
TLS with no name and tunnels on other ports get round it. Only
allow-list mode stops a determined student, and the Network tab says so.

**In every mode:** each workspace may hold at most 256 connections to
the workspace Squid (`ct count` per source address), and the next is
reset, so one workspace cannot exhaust the shared proxy.

**Who changes the rules.** The database holds the policy; nobody types a
rule. Every admin write raises `settings.egress_version`. The worker
sees it ahead of the applied version, expands the presets, and calls the
controller's `PUT /egress-policy`. The controller, which keeps
`NoNewPrivileges` and no network capabilities, only writes a request
file and waits up to 30 seconds for the answer. A root helper,
`portikus-egress-apply`, started by a systemd path unit (ADR 0030's
pattern), reads the request without following links, caps it (and its
read) at 256 KiB,
and checks every field with the same schema, plus the denied ranges, the
management network and the bridge settings from its own root-owned `/etc/portikus/egress.env`. It
then loads the table in one `nft -f` transaction, writes our dnsmasq's
configuration and restarts or stops it, and writes Squid's name lists and
reloads it. It controls only those two services, only with `reload`,
`restart` and `stop`. It records `applied.json` only after every step
worked. The worker records the applied version, or audits
`egress.apply_failed` and retries.

**Order and failure.** Every change fails closed. Going from plain open
mode to open mode with blocks, dnsmasq and Squid are readied before the
table loads; going from blocks to allow-list, Squid is reloaded before
the table. A request the helper refuses, or a step that fails before the
new table loads, leaves the previous table and `applied.json`. The helper
marks an apply in progress (`egress-state/applying`) before the table
loads. A step that fails after it loads drops all workspace forwarding at
once, then restores the previous policy's services and table and clears
the mark; when there is no known previous policy, or the restore fails,
drop-all and the mark stay until a policy applies. A run with no request
(such as a proxy-setting change) loads drop-all while the mark is there,
as the guard below does. When the new policy sends web traffic through
Squid and the old one did not (plain open mode before, or a previous
apply that failed or did not finish), the helper deletes the conntrack
entries of the workspace subnet's TCP connections to ports 80 and 443, so
a connection that bypassed the proxy is judged again. When the old policy
already sent web traffic through Squid, nothing is deleted. A connection already going through Squid keeps working
until it closes, because Squid is reloaded, not restarted; a restart
would cut every workspace's proxied connections. When the new policy is an
allow-list and its learned addresses were flushed, or a port was removed,
the helper also deletes the conntrack entries the forward chain accepted
by mark, so they are judged again by the new table. The forward chain
never accepts TCP 80 or 443 to a learned address directly, only through
Squid, so a direct web connection opened in open mode stops at a switch
to the allow-list.

**Reading the applied policy.** The controller's `GET /egress-policy` reads `applied.json` with the same strict schema the worker uses. A damaged file answers `null`, as if nothing were applied, and logs a warning that carries no file contents.

**Boot.** The helper also runs at boot, after `nftables.service` and
before `incus.service`, and loads the last applied policy. If an
allow-list or blocked-sites policy cannot be loaded, or `applied.json`
cannot be read, it loads a table that drops all forwarded workspace
traffic. A site that never applied a policy loads nothing. If the helper
cannot run at all, or stops part way through an apply, its unit's
`ExecStopPost=` runs `/usr/lib/portikus/egress-guard.sh`, a short shell
script that loads `/etc/portikus/egress-drop-all.nft` when the
in-progress mark exists, whatever table is loaded, or when the table is
missing and `applied.json` does not plainly record open mode.

**Refused names.** The worker's counter hears only dnsmasq (on
127.0.0.1:5399) and Squid's name-only UDP lines (on 127.0.0.1:5398), so
it never learns which workspace asked: counts are site-wide by
construction. It stores (day, name, source `dns` or `tls`, count) in
`egress_blocked_names`, at most 2,000 names a day (the rest count as
"(other names)"), 30 days in all, counts only A queries, and never
stores an address. dnsmasq's query log stays off.

**What a student sees.** A refused name fails as "Could not resolve
host" and a refused HTTPS connection as a reset, the tools' usual
errors.

**Registry cache gate (Epic 26).** The pull cache must not bypass the
policy. The egress helper renders an input-hook chain in `inet
portikus_egress` that refuses every packet to the gateway's ports 5000 and
5001 with a TCP reset, with no "established" accept ahead of it, unless the policy's own
name matcher allows fixed names: for Docker Hub `registry-1.docker.io`,
`auth.docker.io` and `production.cloudflare.docker.com`; for ghcr.io
`ghcr.io` and `pkg-containers.githubusercontent.com`. This covers
allow-list mode and open mode's blocked sites alike. While the ghcr.io
cache is on, the helper also renders the redirect of gateway TCP 443 to
5001 behind the same gate. The Incus ACL opens only 5000 and 5001 on the
gateway, never 443. `egress-drop-all.nft` and the guard table refuse both
ports the same way, so a failure closes them. A reset, not a drop, because
Docker waits 15 seconds on a silent mirror before it falls back to the
registry. The worker leaves a mirror out of the
workspace's Docker settings when the policy would drop its names. The
name lists live in `packages/contracts` beside the ports, shared by the
worker and the render. When the registry helper changes the ghcr.io
switch it starts the egress helper with no request, which re-renders the
policy already applied (or the default open policy). Setup starts it the
same way after it sets the switch, so the table follows the switch without
a reboot.

**Rulings behind this design.** After the Epic 24 spike the orchestrator
ruled (E1 to E10, recorded in ADR 0038): our own dnsmasq rather than
`raw.dnsmasq` (E1); its exact configuration, with the upstream, gateway
and bridge from configuration (E2); a names set with no timeout (E3); the
table's DNS redirect and the apply order of table, dnsmasq, Squid (E4);
the ACL carve-out and `ct status dnat` input rule (E5); the workspace
Squid's configuration (E6); pinning `squid` to the GnuTLS build (E7); the
file interface between the controller, the helper and Ansible (E8);
ADR 0038 as the record (E9); and a check that the denied ranges in
`packages/contracts/src/egress.ts` equal those in `site.yml` (E10). For
blocked sites (ADR 0043): a list in open mode, not a third mode, with
open mode unchanged while it is empty; no seeded list; and the design
above, including the connection cap, the conntrack flush and reload
rather than restart.

## 24. Security requirements

Security is a release requirement, not a post-pilot enhancement.

### 24.1 Trust boundaries

At minimum, treat the following as separate trust zones:

1. browser/user;
2. trusted control plane;
3. preview gateway;
4. student workspace;
5. student inner Docker containers;
6. platform VM/Incus;
7. Pop!_OS host;
8. external Internet.

Zones 6 and 7 describe a platform VM on a separate host, such as the
rehearsal VM. On an apt install the host and the platform are one zone
that faces the internet. Only SSH, HTTP and HTTPS may answer from
outside, and a check run from outside the server proves it (#1137).

Added by Epic 35 (ADR 0051, an accepted risk): a stolen administrator
session, a cross-site scripting bug in the web app, or a compromised API
process now equals root on the host, through the root shell (section
20.3). The barriers are the session rules, the WebSocket origin check,
the content security policy, the second factor for Dex-password
accounts and the 12-hour provider-role limit. The API still never runs
as root, and the helper accepts only the `portikus` user on its socket.
The API may also add any alert host name to the egress proxy through
the alerts job (ADR 0052); each change is audited and announced.

Added by Epic 40 (ADR 0056): the root image job now writes a folder, `/var/lib/portikus/coding-agents`, whose programs every workspace executes. That makes the job's checks part of the trust boundary: the API's request names only a job kind and a tool; downloads are verified (§22.6); archives unpack with no links, devices or setuid files; everything is owned by root. Workspaces see the folder read-only through the profile device; a container root cannot remount it read-write, and unmounting it only uncovers the container's own empty folder. The Codex download is trusted on GitHub's digest and the release's checksum file, with no signature (accepted risk, ADR 0056). The controller writes the two links into `/usr/local/bin` by the replace rules below, and a failure never stops a start.

Added by Epic 43 (ADR 0059): the root site job is a privileged path. The
API writes only a request file; the job runs as root, reads it with
`O_NOFOLLOW` under a size cap, and checks every field again, refusing
`{`, `}` and control characters before any value reaches debconf,
`portikus.yaml` or a root Ansible run. Secrets go only to
`secrets.yaml`, never to a status file, log, audit row or argument. The
page-owned files `/etc/portikus/proxy-hosts.json` and
`/etc/portikus/lti-platforms-admin.json` (root:portikus 0640) and the
Squid includes `egress-proxy.d/admin.conf` and `lti.conf` are written
only by the job, beside the operator's files, which stay Ansible's. A
compromised API can therefore widen its own outbound reach to host
names on port 443 and register an LTI platform; both are audited
(accepted risk, ADR 0059). The workspace agent's log reply is untrusted:
the API caps it, strips control characters and checks it against the
contract (ADR 0060).

Added by Epic 63 (ADR 0075): a terminal's Claude Code question is answered only by the workspace's owner. The hook's post to the loopback receiver (`/coding-agent-question`) is unauthenticated like every loopback route, so a forged post can only show the owner a card on their own screen; it is capped at 64 KiB and one per terminal and cannot answer anything. The answer arrives from the API, `POST /workspaces/:id/terminals/:tid/question`, which an administrator, instructor, share viewer or live-help helper gets a 404 from, as for a chat or a closed terminal; the API forwards it to the workspace agent's authenticated port and replies 409 when the question was already answered or timed out. The question is dropped from the coding-agents entry for chat tabs and for anyone but the owner. A process in the workspace can post a made-up question for an open terminal; that is accepted, because it only shows the owner a card. Questions and answers are never logged, stored or audited (STACK.md section 15).

As built (Epic 29): the API and the worker reach the workspace agent
through one shared client, `packages/agent-client`. It keeps the size cap
on responses, refuses redirects, and skips an empty body. A stream that
breaks part way is handled per app. In the API, `readJson` returns
nothing, so a route answers 503, or the global handler answers 500 where
a route does not check; the API's typed agent methods raise
`AgentStreamError`, which answers `AGENT_UNAVAILABLE`. In the worker the
error is thrown.

When the controller writes a file into a container it replaces the file:
it deletes the path and then writes it, so a student cannot leave a link
or other special file there to redirect the write. It does this only
while the container is stopped, so no student process can put a named
pipe back between the two steps; a start that finds the container
already running (a retry after a start that failed late) force-stops it
first. It never reads a file through the Incus
files API, because Incus 7.5 reports a named pipe there as a regular file
and opening one blocks an Incus thread until something opens the other
end or Incus restarts.
What it must change or read in a running container (the ghcr.io hosts
line and the apt hook's package list) it does with a command inside the
container. A student is root there and can replace any command, so the
bounds are the controller's own: output comes back over the exec
websocket and the controller reads at most 64 KiB, then kills the
command and closes the sockets; nothing is recorded to a file on the
host. Incus 7.5 refuses to cancel an exec operation, but closing the
control socket kills the command; a process it left in the background
can hold one Incus read open until that process exits.
An edit that runs without sockets (the hosts line, `hostname`, the
timezone link) is only waited for: past its timeout it is left until it
exits or the container stops, and a retried start force-stops the
container. A start that keeps failing is retried at most five times
(section 6.3).

Added by Epic 42 (ADR 0057): a shared project crosses from the student's
zone to an instructor's browser only through the API's read-only shared
routes (tree, file, Git status, diff, latest checks). The API checks on
every read that the viewer teaches the course the share names (changed by
the 2026-12 security review, #2467) and that an open, unexpired share exists
for an active project. A shared read
never starts a stopped workspace and never counts as presence. Every
answer sends `Cache-Control: no-store`.

Added by Epic 48 (ADR 0063, an accepted risk): with typing on, a live
help instructor has a full shell as the student, including the student's
Git, Claude, Codex and SSH credentials, every file and the other terminals. The
consent text says so before Start. Typing is off by default, enforced in
the API and again by tmux, and turning it off closes the instructor's
sockets at once. The instructor's terminal ignores OSC 52 clipboard
writes and title sequences and opens links only on click, with no
opener.

Added by Epic 52 (ADR 0065): code help adds a browser socket and an agent route that run language servers, which are programs the student's files can steer. The servers run as the student inside the workspace (zone 4), so they add no rights, and they are scope, not isolation (section 24.4). The browser socket is owner only; an administrator, an instructor, a share viewer and a live-help helper cannot open it. The API relays frames without reading them, the agent rewrites the `initialize` fields that name paths and the process id, and no message body is logged. Hover and completion text can come from files an agent or a classmate wrote, so the browser treats it as untrusted: no HTML, no script, only `http` and `https` links, and no images (section 13.6). A server that is killed or crashes affects only that student's workspace. A `setsid` child of a server can outlive it, as one of a terminal can (section 9.7).

Added by Epic 56 (ADR 0068): the agent-state and Claude-limit routes of the receiver on the workspace's loopback are open to any process in the workspace, and the frames the workspace agent sends the API on its listening socket come from student-controlled hooks. A forged post changes only that student's own screen: nothing is stored or enforced, contracts cap sizes, ranges and the number of terminals, and the API drops terminal ids the database does not hold for that workspace. The API throttles agent-state notifications to four a second per workspace and sends at most one read and one waiting send per socket, so a flood cannot pile up work. The state and the meter reach the workspace owner only; an administrator, an instructor and a live-help helper do not receive them. A terminal accepts a path from a tree drag only while the page's own drag is in progress, and a path is refused if it holds a control character and quoted otherwise before it is typed into a shell (section 9.6).

As built (Epic 53): an administrator turns code help off for a language, not for the site. Only the API refuses the socket, per language, with DISABLED (section 13.6); the agent does not know the set. It is a resource control for memory, not a trust boundary: a student can still start pyright or the TypeScript server by hand in a terminal (ADR 0065), and the browser socket is still owner only. The set is changed by the administrator-only `PUT /admin/settings`, which validates ids strictly (ADR 0067).

Accepted risk (ADR 0065): opening a Python file starts pyright with the project's `.venv/bin` first on its `PATH`, so pyright runs that environment's own `python`, and any code the project's venv holds, as the student, inside the student's own container. A student could run the same code from a terminal, so it adds no right. `prlimit` and `choom` are run by absolute path, so the venv cannot shadow them. The agent's own buffers for a server's output and for the browser's frames are not bounded, and nothing slows a server that writes faster than the API reads; the harm stays in the student's own container, which has a memory limit.

Backpressure: in the terminal pipe and in the language-server pipe the API stops reading the browser socket while more than 1 MiB waits to be sent to the agent, and reads again below 256 KiB, so a stalled agent cannot make the API buffer browser frames without limit.

Added by Epic 92 (#2771, #2781, #2783): the terminal and message pipes treat everything the workspace agent says as untrusted text. A terminal create that the agent refuses for its folder (`INVALID_CWD`) answers with the fixed message "That folder is not available in your workspace." and the same status and code as before; an agent-supplied error string never reaches a response. An upstream terminal close code maps through an allowlist to a fixed reason. Both pipes log a fixed failure class and trusted IDs, never the upstream error object, close reason or parser error text. Before the handshake with the agent completes, empty frames are dropped and the queue of browser frames holds at most 256 frames as well as its byte limit; going over either closes the socket as the byte limit does, and the flush at the handshake obeys the same backpressure check.

Added by Epic 58 (ADR 0069): the chat socket is owner-only, copying the language-server socket: administrators, instructors, share viewers and live-help helpers are refused, a helper sees no chat tab, and the API answers 404 before the upgrade for a missing, other-workspace or non-chat terminal. This holds at the API; it is not a guarantee against other processes of the same user inside the workspace, which can reach the host's socket. The platform logs and stores no prompt, answer, file content or image of a chat (STACK.md section 15, ADR 0012); history lives only in Claude's own transcripts in the workspace. Assistant Markdown is untrusted: raw HTML is shown as text, only http and https links are kept, and an image is drawn only from the student's own files through the owner-only image route (a remote or `data:` image is named, never loaded), so a prompt-injected image link cannot send data out. These rules apply to the parsed document, so code keeps image and link syntax as written.

Added by Epic 62 (ADR 0074): a chat's title is drawn from the student's prompts; it is held in memory and shown to the owner only, never logged or stored by Portikus. A subagent's conversation, sent only to a socket that asked to watch it, is held the same way.

Added by Epic 58.1: assistant Markdown may show the student's own local images, so Claude can show a screenshot it saved. An image target that is a path relative to the project, or an absolute path under the home folder, loads through `GET /workspaces/:id/projects/:pid/image?path=`, which is owner-only exactly like the file routes (404 for anyone else). The API refuses a path with a `.` or `..` segment or an extension other than png, jpg, jpeg, gif or webp before calling the workspace agent. The agent resolves the path with realpath, refuses anything whose real path leaves the home folder (so a symlink cannot escape), opens it without following a link, refuses a non-regular file or one over 5 MiB, and checks the first bytes match the extension, so SVG, HTML or a renamed file is never served. The API sends the bytes with the extension's image type, `nosniff`, `private, no-store` and the inline sandbox policy. This widens what a reply can load from nothing to the student's own image files; it cannot reach another user's files or anything outside the home folder, and nothing is copied into or kept by the platform. A remote http(s) or data: image is still never loaded and shows "Remote image not shown: <host>"; a refused or missing one shows "Image not found: <path>". The agent instructions tell Claude to save images it wants to show under `.portikus/images/` in the project and link them by relative path.

Added by Epic 68 (ADRs 0077 to 0079, section 20.4): an API key is a new way in to the control plane. A key is the credential of the administrator or instructor who made it, limited by its scope and by the operation catalog, so a stolen key is worth that person's role at that scope and no more. Keys skip the second factor at use, because a program cannot answer one; the check moved to creation and to renewal with a new secret, where a Dex local-password account must prove a code or a passkey. A request that carries a key ignores the session cookie and skips the browser origin check, because a browser cannot send that header from another site without a preflight the API never answers. A key never opens a WebSocket and never reaches the never list (the root shell, key management, password and second-factor changes, account linking and any route that carries a secret), so a key is never root on the host. The one risk the design accepts is in section 24.13: a role removed at the sign-in provider does not end a key before it expires.

Added by Epic 69 (ADRs 0080 and 0081, section 20.5): the AI provider an administrator configures is an outside party in zone 8, and it receives administrator and instructor data. The rules:

- What is sent: the person's messages, the fixed system prompt, and the results of the tools the assistant ran. Results can hold people's real names, course names, workspace and process details and log lines. What is never sent: file contents, terminal bytes, students' chat prompts and secrets, because those routes are not in the catalog and the never list keeps them out (section 20.4). The model's replies and the tool inputs and results are never logged.
- The feature is off on a new site. It is on only after an administrator has read a plain notice of the above and accepted it, and the notice carries a version, so a change to its text asks again. Acceptance is audited.
- Only a hosted provider is reachable. The base address must be `https`, by host name, with no IP address, local or private name, credentials, query or fragment, and not this site's own host or a preview host. Requests leave only through the server's egress proxy, on port 443, to hosts on its list (ADR 0027). The worker never holds the AI key.
- The assistant acts as the signed-in person and never as a system identity (section 20.5). It runs only in a signed-in browser: a student, an API key and any request without a session are refused at every assistant route and socket. A person's own session is checked again on every message and every approval.
- A change or destructive call waits for the person at an approval card that code draws from the catalog and the checked inputs, not from the model's words. A destructive card also needs the typed operation name, checked by the server. A card is claimed once, so two tabs or a replay cannot run it twice.
- Text from tools is data. A student can write a project name, a file name or a log line that tries to steer the model. The barriers are the cards, the rule that a conversation which can read Portikus data never has web search or web fetch, and that the price check, which does fetch pages, has no Portikus tools and picks no address. Accepted risk: a steered model may read what the person may read and send it to the provider already configured; it cannot change anything without a person approving the exact call.
- Conversations are stored as data in PostgreSQL, filtered by owner on every query, for 30 days after last use, and never logged (section 20.5, STACK.md section 15, ADR 0081). No administrator route reads another person's conversation.

Added by Epic 70 (ADR 0082, section 20.5): one model call is made with no person asking, the alert explanation. The rules:

- It is off by default, behind the **Explain alerts** switch, and runs only while the assistant is available, which needs the privacy notice accepted at its current version. The notice is version 2 and says so plainly: after an upgrade an administrator who accepted version 1 must accept it again before the assistant or the explanations run.
- What leaves the site in that call: the alert's own title and text, the newest health sample and up to 20 recent error log lines, chosen by code, with secrets redacted by the log reader. Error lines can still name workspaces, paths and people. Never sent: file contents, terminal bytes, students' chat prompts, secrets, and anything the assistant's tools could read. The call has no tools and picks no address.
- It is a fixed pipeline in the API, not an agent. The worker and the alert forwarder get no AI key; with **Add explanations to email and Pushover alerts** on, the forwarder only appends text already stored, and waits at most 60 seconds for it. That switch is also off by default, and it widens where an explanation goes: email and Pushover leave the site, so the explanation, which was written from the alert and the lines above, goes to those recipients too.
- The answer is stored and shown as plain text, never as Markdown, so a log line that steers the model cannot make the page draw a link or an image. It is capped near 400 characters and labelled as written by an AI.
- It is bounded in cost and rate (one for each alert title each hour, an administrator-set daily maximum of 0 to 100 counted per UTC day, about 5,000 input and 300 output tokens a call, and the shared monthly cap), so an alert storm cannot spend the budget or send the provider an unbounded stream of log lines. Only alerts raised in the last 15 minutes are explained. The hourly limit is for each title, so one busy source with changing titles can use up the day's explanations, but never more than the daily maximum.
- A message pasted into the assistant that looks like a secret is refused and neither stored nor sent (section 20.5, What is sent).
- Accepted risk: a student can influence a log line that is sent, and so can try to steer the explanation. The explanation can only mislead a reader, who still has the alert and the real logs; it can change nothing, because the call has no tools.
- A guard alert's title no longer names a student, so a person's name is not in what is sent.
- The guided setup button and the weekly digest add no new data path. The setup conversation is an administrator's own read-only conversation under the rules above, and the digest is built by code and sends nothing outside the site.

Added by Epic 82: the five root jobs (certificate, image, alerts, registry
and site) share one request queue, `/usr/lib/portikus/portikus_rootjob.py`.
Every name matching `request-*.json` in a job's directory is removed, whatever
it is, because a path unit starts the job again for any name. Only a regular
file owned by the API user with exactly one link is read: it is opened with
`O_NOFOLLOW` at the directory's descriptor, checked with `fstat`, read up to
the job's size limit plus one byte, and refused when it holds a duplicate JSON
key. A directory, a named pipe or a link with a request name is removed unread
and the job answers it with a refused status. Each job keeps a set of the names
it has taken, so a name it cannot remove is handled once and cannot loop.

Added by Epic 82: every `portikus-*.service` takes the shared sandbox in
`portikus-.service.d/hardening.conf`, including the units setup installs in
`/etc/systemd/system` (Dex, the workspace limits, egress DNS, the workspace
proxy, storage-attach and thinpool-status). A unit leaves it only with a `hardening.conf`
of its own in its own `.d` directory, and only seven units may: the root shell,
setup, the image job, the two local backup units, storage-attach and
thinpool-status. `packaging/tests/systemd-hardening-test.sh` pins each unit's
exposure ceiling and its sandbox lines, so a new unit needs a ceiling and a
review before it ships.

Added by the 2026-12 security review: further trust-boundary rules.

**Outbound requests** (#2417, ADRs 0027 and 0052; sections 5.1, 20.5 and 25.6). Every outbound call goes through the forward proxy in production; the API and worker refuse to start in production without one. Each caller has a row in a destination table giving its destination source, the credential it may carry, its timeout and its response-size limit. Calls verify TLS and never follow redirects; a 3xx comes back to the caller as a failure. The one exception is the uncredentialed price check, which follows at most three redirects itself, each checked to a public HTTPS host other than this site. A call that passes its timeout is aborted, and a body past its size limit is refused and the stream cancelled. A direct call without a proxy is allowed only outside production. The roster (NRPS) URL must share an origin with the registration's approved origins (its configured LMS addresses and its `serviceOrigins`, section 5.1) before any token is requested or sent, and every page of the roster must belong to the launched course. Added by Epic 86: the API enforces both rules. Added by Epic 87: the proxy is required in production and the destination table is `OUTBOUND_DESTINATIONS` in `packages/observability/src/outbound-fetch.ts`; opening the egress proxy for `serviceOrigins` hosts is not built yet. The rows are:

| Caller | Where its destination comes from | Credential | Timeout | Size limit |
|---|---|---|---|---|
| OIDC sign-in | `OIDC_ISSUER_URL` and its discovery document | client secret | 10 s | 1 MiB |
| LTI key set (JWKS) | the key-set address in the LMS registration | none | 5 s | 64 KiB |
| LTI roster token | the token address in the LMS registration | signed assertion | 10 s | 64 KiB |
| LMS roster (NRPS) | the roster address from the launch, bound to the registration's approved origins | bearer token | 10 s | 4 MiB |
| AI provider calls | the base address an administrator saved (section 20.5) | provider key | 600 s (a whole streamed step) | 16 MiB |
| Model price check | the address list an administrator edits on the Pricing tab | none | 20 s | 2 MiB |
| Alert webhook and Teams | the notification settings file | secret URL | 10 s | 64 KiB |
| Alert Pushover | the notification settings file | app token | 10 s | 64 KiB |
| Alert ntfy | the notification settings file | bearer token | 10 s | 64 KiB |
| Alert email and account email (SMTP) | the notification settings file | SMTP password | 10 s | none (SMTP) |

Two outbound paths do not use Node's fetch and have no row. Certificate issuing (ACME) is done by Caddy from the certificate settings. The preview framing probe (`apps/api/src/preview/embeddable.ts`) uses `node:https` to the workspace's listening-service registry, with a 3-second timeout, at most 4 KiB of body read, and no certificate check on that one hop to the student's app.

**Staff changes made with a key** (#2413). A key keeps every operation it has today, so a stolen destructive key could plant staff access. Section 20.4 makes that loud and easy to clean up: every staff-authority change made with a key or through MCP raises an immediate alert on channels an administrator cannot disable, revoking or expiring the key lists what it granted with an undo, and a destructive key expires within 30 days. This is detection, not prevention.

**The tunnel profile** (#2464). Behind a tunnel, HTTPS comes only from the connector, port 80 is closed, `CF-Connecting-IP` is handled strictly, and no sign-in layer sits in front of either host name (section 24.10). The profile is an explicit install answer, never inferred from the trusted-proxy list.

**The root shell** (#2420). The barriers named in the Epic 35 paragraph above now include a second-factor proof every time the root shell is opened (section 20.3).

**The root shell and a compromised API** (#2542). Opening the browser root shell needs a second-factor proof every time. The proof is checked by the API, so it protects the root shell from a stolen session or a careless administrator, not from an attacker who already controls the API process. The API process can open the root-shell socket. This is an accepted risk: such an attacker already holds the database, the backup flow and the workspace controller. A separate root-owned broker that checks the second factor itself was considered and not chosen, because it adds a privileged component.

**Root-shell tmux and a database loss** (#2543). When the database cannot be reached, root shells are hung up but their tmux sessions are not ended, so a restore or `pg_upgrade` started there survives (section 20.3, ADR 0051). While the database is away, a surviving tmux session is not checked against the administrator's session and what is done in it is not audited by the API. This is an accepted risk: the session was opened by an administrator after a second-factor proof, the helper's journal still records the shell, and ending tmux would turn a database outage into a failed recovery. An administrator can end the sessions over SSH or by turning the root shell off.

**Operation risk classes and MCP sign-in** (#2468). In Portikus's own operation catalog, Portikus decides each operation's risk class, and an operation that writes or queues work is never `read`. Portikus's own MCP server accepts only scoped Portikus API keys until #2070 adds sign-in. MCP servers used inside a workspace sign in through the CLI there, which keeps the token in the workspace, and the URL broker never stores or logs sign-in URLs, codes or tokens (section 20.4).

**Workspace agent replies** (#2444). The workspace agent runs as the student, so everything it answers is untrusted data. No administrator action depends on it: an administrator's process stop and kill go through the workspace controller, the outcome recorded is what the host's `/proc` showed, and which processes are protected is decided from host data, never from a list the agent supplies (sections 18.3, 20.1, 23.5; ADR 0087). The other agent replies are reports about the student's own workspace and are treated as untrusted data: agent usage, the Docker inventory behind the administrator's Docker presence report, recovery sweep sizes, the administrator's detail usage probe, the `/health` probes, files, terminals and previews. None of them decides what an administrator may do or what the platform records as having happened.

**The built-in AI** (#2469, #2477). Secrets are scrubbed before anything reaches the provider, untrusted text is marked as data, approvals last 30 minutes and are bound to a session, every paid call checks the cap first, and the provider's own spending limit is the hard stop (section 20.5).

### 24.2 Student code is untrusted

All code in a student workspace must be considered untrusted, including code generated by a coding agent.

The system must assume it may:

- bind arbitrary ports;
- attempt privilege escalation;
- consume excessive resources;
- probe the network;
- serve malicious JavaScript;
- create symlinks;
- manipulate filenames;
- produce extremely large files;
- intentionally or accidentally attack platform services.

Workspaces cannot send outbound mail by default. Their new-connection,
packet and DNS rates are limited, and outbound rates are counted so
administrators can see outliers (#1134; alerts #918).

As built (Epic 34): the table `inet portikus_workspace_limits` holds in
every egress mode and survives an nftables restart.

| Limit | Value |
|---|---|
| Mail (TCP 25, 465, 587) | blocked unless `portikus_workspace_mail_allowed` is set |
| New connections | 20 a second per workspace |
| Packets outside established TCP | 5,000 a second per workspace |
| DNS to the VM's resolver (TCP and UDP 53, every egress mode) | 100 packets a second per workspace, burst 500; at most 4 open DNS-over-TCP connections per workspace |
| Bandwidth | 10 Mbit/s up and 200 Mbit/s down by default (Incus NIC limits, site values and per-workspace overrides, section 19.4) |

The bandwidth cap is set on the workspace's network interface by Incus,
not by this table. Established TCP streams skip the packet meter because
the cap meters them, and the upload cap runs before the bridge's
prerouting hook, so the table only sees packets that passed it.

**Traffic shaping (Epic 101, #3069, ADR 0089).** The per-workspace caps
do not bound what all workspaces upload together, which can fill a slow
uplink and starve the edge tunnel. Two `portikus setup` answers, both off
by default, shape the VM's uplink: a workspace upload budget and a tunnel
rate, each whole Mbit/s from 1 to 10,000 or blank for off. The firewall
role marks forwarded traffic from the workspace bridge and the workspace
Squid's own traffic (its user `portikus-wsproxy`, in blocked-sites and
allow-list modes) with one mark, and traffic to the trusted proxy (the
tunnel hop) with another, in new mangle-priority and route chains; the
filter chains are not touched. An HTB tree on the uplink gives the
workspace class its budget with `cake ... nat srchost`, so each workspace
gets a fair share after masquerade, the tunnel class its rate with
`fq_codel`, and everything else the line rate. A root timer writes the
classes' rates, bytes sent and drops each minute to
`/run/portikus-shaping.json`; the controller reads it (five-minute
staleness) into the host snapshot's `shaping`, and the Health tab shows
"Workspace uploads: X of Y Mbit/s" and "Tunnel: X of Y Mbit/s". Docker
pull cache traffic is not shaped. A preview a student shares is served by
Caddy on the VM, not forwarded from the workspace bridge, so its traffic is
not marked as workspace traffic and is outside the workspace upload budget;
behind a tunnel it goes in the tunnel class. Each workspace is still held
to its own upload cap while it serves a preview, because that cap applies at
the workspace's network connection (section 19.4).

Drops are counted per workspace and logged at a limited rate with the
prefix `portikus-ws-`; the admin Logs tab shows them as Network warnings.
Workspaces cannot reach the host's own address on ports 80 and 443: the
host drops anything from the workspace bridge to those ports, and the
egress redirect never hands a connection to any of the VM's own addresses
to the workspace proxy, so the proxy cannot reach those listeners for a
workspace either.

Disk space is bounded by the root, home, Docker and recovery volume
quotas. Disk throughput is not limited per workspace (docs/CAPACITY.md).

Added by the 2026-12 security review (#2445): a workspace's project rows are
bounded too, so churning directories under `~/projects` cannot grow the
control plane without limit (§7.6, "Project budget and retention").

Added by the 2026-12 security review (#2470): the noisy-neighbour run of section 25.2 checks that a workspace flooding its own sockets, files, disk and messages within its quotas does not slow a neighbour.

Added by the 2026-12 security review (#2441): file relays through the API
have their own budgets, so an agent that stalls or overruns cannot hold
connections open. An editor read is buffered
under the 2 MiB editor cap and 30 seconds, whatever length the agent claims.
A file or project download keeps its size rule and has no total time
limit, but is dropped after 60 seconds without a byte. An upload's answer
is read under 64 KiB and 30 seconds, and an agent error body under 16 KiB
and 10 seconds. One workspace may have at most 4 file reads, writes and chat-image reads
streaming through the API at once; a fifth is answered 429
`TOO_MANY_RELAYS`. When the browser goes away the agent request is dropped
with it and the slot comes back. A download's size check takes no slot, but
it too is dropped when the browser goes away, and the agent stops walking
the project.

Added by the 2026-12 security review (#2440): a workspace WebSocket has at
most 20 of its messages parsed in any one second; the rest are dropped unread. Each socket has at most one database
operation in flight: messages that arrive meanwhile fold into one later
update, which keeps an owner's activity report. The workspace watcher does
not start a poll while its previous poll is still running.

### 24.3 Browser-origin isolation

Student preview content must not share a trusted origin with the control-plane UI.

Authentication cookies for the control plane must not be available to preview JavaScript.

Preview embedding must use appropriate iframe sandboxing and content-security policy where compatible with development workflows.

The control-plane UI sends a content security policy that limits scripts
to its own (#1143).

Added by Epic 76 (ADR 0085, BROWSER-HANDLING.md section 7.2): the preview
suffix may be a registrable domain of its own, for example
`kitestringlabs.dev` with the app at `portikus.kitestringlabs.org`. The
preview suffix is the only setting that decides where previews live, and
nothing assumes it sits under the app host. The preview session cookie is
host-only, `HttpOnly` and `Path=/`. When the grant is embedded and the
bootstrap request carries `Sec-Fetch-Site: cross-site`, the cookie is also
`Secure; SameSite=None; Partitioned`, so a browser sends it only inside the
Portikus top-level site that framed it. In every other case, including a
missing header and every grant for a tab, it is `SameSite=Strict`. The
platform decides from the request's own header, not from a public-suffix
list. `/__portikus/reset` expires the cookie, and the app's own cookies, with
the same attributes they were set with, so a cross-site reset clears only the
partitioned ones. In that separate-site layout a service worker a tab
registered survives the reset; where the previews share the app's site,
the reset's `Clear-Site-Data: "storage"` drops it. Cookies the
student's own app sets inside a cross-site frame work only if the app sets
`SameSite=None; Partitioned` itself. The bootstrap answers 200 with a small
`no-store`, `no-referrer` page whose meta refresh (no script) and fallback
link send the browser on to `/` or `/__portikus/frame/`, for both grant kinds
in every layout: a redirect would leave a cross-site chain that withholds the
new `SameSite=Strict` cookie. The bootstrap page's `frame-ancestors` is `'none'` for a tab grant and the
Portikus origin alone for an embedded grant. A ticket's presentation binding,
this header together with the `Sec-Fetch-Dest` check, is a tightening, not a boundary: an embedded
preview's own app can already open its origin in a new tab (the frame allows
popups), so nothing more is enforced. The Origin and Host checks compare with the
app's own origin only, so a preview origin is refused whatever its site.

Added by Epic 79 (BROWSER-HANDLING.md sections 7.4 and 16.2): the gateway
keeps a cookie a student's application sets over HTTP on the preview host
that set it, for any preview suffix and with no setting. It removes every
`Domain` attribute from each `Set-Cookie` the application sends, on ordinary
responses and on a WebSocket upgrade's `101` alike, and empties any
`Set-Cookie` named as the Portikus preview cookie. On https that cookie is
always `__Host-` prefixed (`Secure`, `Path=/`, no `Domain`), and it is
`HttpOnly`, so neither the application's headers nor its script can replace
the Portikus session.

The gateway cannot stop script on a preview page. A page can run
`document.cookie = "x=1; Domain=<suffix>; Path=/"`; every preview under one
suffix is one site to a browser, so the browser stores that cookie for the
whole suffix and sends it to every other preview that browser opens, framed or in a tab.
Only a browser that loads that student's preview is exposed, chiefly an
instructor in live help. Related: a browser caps the cookies it keeps per
registrable domain, so one preview's page can crowd out cookies of other
previews, including their `__Host-` preview session, which forces a fresh
bootstrap. Both remain risks, and the first is reduced by the rules below
(BROWSER-HANDLING.md section 7.4). Inbound cookies are not
filtered beyond removing the Portikus preview cookie: a browser does not say
which host set a cookie. Server-set cookies stay host-only only while every
name under the preview suffix, and the suffix itself, resolves to this
gateway and nothing else.

Changed by the 2026-12 security review (#2466, ADR 0085): the Public Suffix List is not available for Portikus preview domains. Its guidelines decline projects serving fewer than thousands of users, and single-organisation or lab use (publicsuffix/list wiki, Guidelines, https://github.com/publicsuffix/list/wiki/Guidelines, checked 2026-12-03). Do not propose it. An internet-facing production install puts previews on a registrable domain separate from the application's and used for nothing else; setup warns when it is not. Previews under that domain are one site to browsers. So:

- a helper opening a different student's preview first has every cookie on the preview domain cleared in their browser;
- preview WebSocket upgrades must come from a preview of the destination's own workspace (#2411, #2569), which is permanent work and not a stopgap;
- preview tickets never appear in Caddy, tunnel or CDN logs.

Clearing works because cross-student cookie sharing can only happen in a browser that opens several students' previews, which means an instructor or a live-help helper; a student only ever views their own previews. Before a helper opens a different student's preview, Portikus answers from a page it controls on the preview domain with `Clear-Site-Data: "cookies"`. Browsers apply that to the whole preview domain, which is exactly why student apps may not send it (#2435), so anything one student's app planted is gone before the next student's app loads. The clearing runs once, so a previous student's page that is still open in another tab can set a cookie for the whole preview suffix again after the switch. That is accepted as low risk (#2785): it reaches only the next student's application in the helper's browser, and the helper guidance tells helpers to close a student's preview tabs before helping the next. Portikus does not close them itself, because the tab is opened without an opener, so that student code cannot reach the helper's Portikus tab, and a browser will not let the page close a cross-site tab it opened that way. The application's own cookies are on a different registrable domain and are not affected. The accepted costs are that a helper switching students loses the previous student's preview session, including any sign-in inside that student's app, and that two students' previews cannot stay open side by side in one browser. Where the preview suffix is not a registrable domain separate from the application's, the same `"cookies"` answer would sign the helper out of Portikus, so it is not sent there and the risk stays accepted (docs/BROWSER-HANDLING.md sections 7.4 and 16.4). Linked: #2463 keeps the preview ticket away from a preview's service worker.

Added by Epic 84: how the preview rules above are built.

- **A student's app cannot clear Portikus data.** Caddy removes `Clear-Site-Data` from every student response, on the plain path, the TLS path and the bridge, on ordinary answers, redirects and a WebSocket upgrade's `101`. Only Portikus's own reserved pages send it.
- **Upgrades come from their own preview.** Caddy passes the request's `Upgrade` value to the authorization check as `X-Portikus-Upgrade`, or `websocket` for any CONNECT, after stripping a client's copy, and passes `Origin` unchanged. For an upgrade, `Origin` must be a preview host of the same workspace: exactly `https://`, the destination's own workspace label (equal, not a prefix or suffix match), an allowed port, the preview suffix and the public port, so a student's own ports may open sockets to each other, as a frontend on 5173 does to its backend on 3000 or a dev server whose HMR socket has its own port. A missing, `null` or any other `Origin`, another workspace's preview host included, is refused with 403 and audited as `preview.denied` with reason `origin_mismatch`, before any upstream is named. Same-origin HMR and bridged sockets pass too. A helper's socket from a sibling port still goes through the session-tracked relay (ADR 0086), so it closes within 2 seconds when live help ends.
- **Clearing on a helper switch.** The helper's tab goes through `GET /__portikus/clear-cookies?h=<destination preview host>&t=<ticket>` on the clearing host `clear.<preview suffix>`, which can never be a preview host and serves no student content, so no student service worker can answer it (BROWSER-HANDLING.md section 16.4). It answers only there, takes exactly `h` and `t`, checks that `h` is a preview host and the ticket's characters without looking the ticket up, and spends nothing, so every well-formed request gets the same 200 page (`no-store`, `no-referrer`, `frame-ancestors 'none'`), whose meta refresh and link go on only to the destination's `/__portikus/bootstrap?t=<ticket>`. It sends `Clear-Site-Data: "cookies"` only for a top-level navigation from another site (`Sec-Fetch-Mode: navigate` and `Sec-Fetch-Dest: document`, or neither, and `Sec-Fetch-Site` not `same-site` or `same-origin`), so background requests (fetch, images, frames) and same-site navigations never clear, while a visible top-level navigation that arrives cross-site still does, including one a preview page bounces off another site, and a browser that sends no Fetch Metadata headers is treated as a navigation; both are accepted because clearing only removes cookies and signs the helper out of preview sessions, and never plants anything. It clears only when the preview suffix is a separate site: the suffix is not the public host, does not sit under it, and does not share its last two DNS labels; an IP address is a site of its own. The rule errs toward not clearing, for suffixes such as `ac.uk`, never toward signing a helper out. The web remembers in `localStorage` the workspace this browser last opened a preview of, a user's own previews included, and routes a live-help tab through clear-cookies for a different workspace, when none is remembered, or when storage is blocked. Students' own previews never go through it. The on-demand certificate ask answers yes for exactly the clearing host. `sudo portikus setup` warns, and carries on, when the preview suffix is the public host, sits under it, or shares its last two labels.
- **Tickets stay away from service workers.** An embedded preview spends its ticket with a fetch from the Portikus page, which no preview's service worker controls, and frames a ticket-free address (section 14.6). The bootstrap accepts an embedded ticket only with `Sec-Fetch-Dest: empty` or none, and a tab ticket only with `document` or none. A preview opened in its own tab still bootstraps by navigation, so a service worker its app registered earlier can see that ticket. This is accepted: the ticket unlocks only the origin that worker's app already controls.
- **A ticket is spent only by a successful exchange.** The presentation check, the spending of the ticket and the creation of the preview session happen in one transaction. A refused presentation leaves the ticket usable once more within its 30 seconds, and two concurrent valid exchanges make one session.
- **The browser checks where it is sent.** The web refuses a preview grant whose preview origin is not a bare https origin on another host than the Portikus page, or whose bootstrap address is anything but that origin's `/__portikus/bootstrap` with only the ticket; every grant goes through that check, live help included. It refuses an account-link sign-in address that is not on the identity provider's origin, carries user information, or is not https (plain http only when the provider itself is on loopback). A failed check shows an error and opens nothing.
- **The picker talks only to Portikus** (section 14.6, BROWSER-HANDLING.md section 12.1).
- **The PDF viewer's budget counts decoded bytes.** Besides the `Content-Length` check, the viewer counts the bytes it reads and cancels the read past 50 MiB (`MAX_PDF_VIEW_BYTES`), showing the fallback.

Added by Epic 93 (#2802): the application host sends `Permissions-Policy: camera=(), microphone=(self), geolocation=()`, because chat's voice input records on that origin and nothing there needs a camera or a location, and `Cross-Origin-Opener-Policy: same-origin-allow-popups`, so a page that opened Portikus cannot script it while Portikus keeps its handles on the preview and linked-account tabs it opens. Preview hosts send neither; a preview frame keeps its own `allow` list (BROWSER-HANDLING.md section 12.1).

### 24.4 Container isolation

Student LXC containers must be unprivileged.

Unique UID/GID maps must be used (changed from "should" by the 2026-12 security review, #2418).

Do not mount sensitive host paths.

Do not mount Incus or host-Docker sockets.

Do not grant arbitrary host devices.

Added by the 2026-12 security review (#2418, ADR 0009): workspace containers must be unprivileged, with a host ID map disjoint from every other workspace's, no host Incus or Docker socket, host mounts read-only, and only the devices of the production profile: the bridged network device, the root disk, the read-only workspace-agent and coding-agents folders, and the workspace's own home, Docker and recovery volumes. Before starting an existing workspace, the controller checks its effective configuration against the profile (the unprivileged setting, the isolated ID map disjoint from every other workspace's, the guest API off, no raw overrides and no security settings on the instance itself, Incus's own autostart off (`boot.autostart` false), only allowed devices and mounts, MAC, IPv4 and IPv6 filtering on the network device, which must sit on the workspace bridge named by the controller's `INCUS_NETWORK` setting, a bridge with exactly the workspace ACL, default drop actions and no IPv6, no kernel modules, no memory or kernel limit settings on the instance itself except an administrator's per-workspace memory and process limits in the form and range the platform writes them, and effective memory and process limits equal to the instance's own value or else the profile's) and refuses to start one that differs, with a clear reason for administrators. With autostart off, Incus starts no workspace when the host boots; each one starts only through the controller and this check. A bandwidth cap is the instance's own copy of the profile's network device (section 19.4), so a copy made before the profile turned IPv6 filtering on fails this check; migration 0092 clears every workspace's record of applied limits, and the worker's next limits sweep writes each one again from the current profile (#2773). The sweep includes a workspace in error, so one whose start was refused before the sweep reached it starts on its next try. Setup sets both bridge netfilter switches (`net.bridge.bridge-nf-call-iptables` and `net.bridge.bridge-nf-call-ip6tables`) explicitly rather than relying on the kernel's default. A workspace's network address comes from the host side (section 23.5). The security suite (`make security-test`) must pass on a rehearsal VM before each release, and on the production VM before a class starts (section 30).

The host applies kernel hardening settings where workspace workloads
allow, and the administrator is told when a security update needs a
reboot (#1137). Added by Epic 58.2: the worker keeps whether that notice is raised in the `settings` row, so a restart of the worker does not repeat it, and a notice raised again after the need clears is sent once more.

Incus comes from Zabbly's `stable` channel and is updated by the administrator, not automatically, because an untested release can break the controller or interrupt workspaces. The administrator is told when a newer one is available (#2404). A root timer, `portikus-incus-check`, runs daily after `apt-daily` and writes the installed and candidate versions of the `incus` package from apt's index to `/var/lib/portikus/incus-check/status.json`; it never refreshes the index or installs anything. The worker reads that file on its alert tick, which gives it no new permission. When the two versions differ it sends one warning that names both, and records that in `settings.alert_incus_raised`, so a restart of the worker does not repeat it and a newer candidate while the notice is raised does not send another. When the versions match again the flag clears, so the next release is announced. A missing or unreadable file changes nothing.

### 24.5 Nested Docker

Nested Docker privileges must terminate at the workspace boundary.

Root inside an inner Docker container must not imply root on:

- the outer LXC host mapping;
- the platform VM;
- the Pop!_OS host.

Added by the 2026-12 security review (#2418): the container rules of section 24.4 (unprivileged, a disjoint ID map, no host Incus or Docker socket, read-only host mounts, and only the production profile's devices) are what stop root in an inner Docker container from reaching the host, and the controller checks them before every start of an existing workspace.

**Registry cache (Epic 26, ADR 0045).** The pull cache is a new
service that every workspace can reach. Rulings S1 to S8 of the design
review, as built:

- **S1, the cache process.** Each registry runs as its own system user
  under a systemd sandbox with `MemoryMax=` and `TasksMax=`, and listens
  only on the workspace gateway; the host firewall accepts 5000 and 5001
  only from the workspace bridge, with a per-source connection cap.
  Debian's own `docker-registry.service`, which listens on every
  interface, is masked. The access log is off, the log level is info or
  lower, and there is no debug listener. Clearing the cache stops the
  registries, makes a fresh filesystem on the loop file and starts them
  again; root never deletes inside a directory the registry user owns.
  Push and delete answer 405.
- **S2, the egress gate.** Section 23.6, "Registry cache gate".
- **S3, ghcr.io.** The certificate authority may sign only `ghcr.io`, its
  key is readable by root alone, and only Docker in workspaces trusts it,
  through `/etc/docker/certs.d`. Port 443 on the gateway is never opened
  in the ACL; only the rendered redirect reaches 5001.
- **S4, shifted volumes.** The seed and its copies use
  `security.shifted=true`, set from the start of the build. One shifted
  volume is never attached to two workspaces. The smoke test checks that
  the `portikus` and `nobody` accounts cannot reach into the Incus custom
  volume paths.
- **S5, the Hub credential.** Changed by the 2026-12 security review
  (#2421): without a credential the cache uses anonymous upstream access; a
  credential, if set, must be a personal access token with
  public-repository read-only scope, and configuration refuses a token that
  can read a private repository, checking when it is set and again once a day
  on the status timer, which removes a credential that has since gained access
  to a private repository and clears the cache it filled (section 16.6). The
  collaborator case stays the accepted limit described there. The
  API writes a mode 0600 request
  file that a root helper reads and deletes; the API keeps no copy and
  answers only whether one is set. Setting, changing or clearing it
  clears the cache, so nothing fetched with one account is served under
  another; if that clear fails the Hub cache stays stopped until a clear
  succeeds.
- **S6, the catalog.** Every workspace can list what is cached through
  `/v2/_catalog`. Accepted; no proxy goes in front. That is acceptable only
  because the cache serves public repositories alone (S5).
- **S7, usage data.** A pull event's address can carry a student's
  `X-Forwarded-For` value, so it is a hint: it is kept only as a single
  IPv4 address inside the bridge range and never used for anything per
  student. The worker's webhook listens on 127.0.0.1 and requires a header
  token from a root-generated file readable only by the registry and
  worker users. At most 2,000 image names a day are stored; the rest count
  as "(other images)". Names must match Docker's reference grammar and
  are shown as text. The agent's inventory runs `/usr/bin/docker` by
  absolute path with a timeout, an output size cap and an item cap, and a
  reply that fails the schema counts as no data.
- **S8, the seed build.** The builder is an ordinary unprivileged
  workspace container behind the workspace ACL. Image names follow a
  strict pattern (Docker Hub, or ghcr.io only while that cache is on; no
  other host or port; an optional `@sha256` digest), at most 30, passed
  as separate arguments with no shell. The seed has a size cap.
- **Accepted overcommit (ruling SEC1).** Thin-pool overcommit already
  exists for home and Docker quotas, a thin copy costs nothing until
  written, and the seed adds at most the seed cap to each workspace. The
  controller's refusal to fill the pool past 90 percent, the Health tab's
  pool usage, and the seed cap are the protection. Added by Epic 28: when
  a new workspace's Docker volume will be copied from the seed, the
  controller counts the seed's size on top of the pool's current use and
  refuses the create (`POOL_FULL`) when that would reach 90 percent. A
  seed whose size cannot be read is not counted. A default seed list is
  checked against the same image-name rules before the API writes it.
- **Listening frames (Epic 28).** An agent's listening-services frame is
  bounded at 1,024 services by the contract and compared with the
  previous list in linear time, so a replaced agent cannot stall the
  shared API with large frames (section 14.5). The API reads each
  workspace's agent socket under a budget of 20 frames and 1 MiB a second,
  with a burst of 100 frames and 2 MiB. An honest agent sends a listening
  list at most once a second and a coding-agent list per state change, a
  few dozen frames in its largest burst, so it never reaches the budget.
  Past it the API stops reading the socket until the budget refills, so TCP
  holds a flood back in the agent: no frame is lost, the connection stays
  open, and the parse work a flood costs is capped at the budget. One socket
  read can still hold thousands of tiny frames, and the library delivers all
  of them after the pause, so a read that leaves more than the burst waiting
  closes the connection, logs one warning, and the agent reconnects. A
  student whose own processes flood the agent's hook port only delays their
  own workspace's status.
- **Status pushes (Epic 92, #2753).** Every status message the API pushes
  on a workspace socket (the workspace view, listening services,
  coding-agent states and layout versions) goes through one sender per
  socket. It keeps only the newest waiting message of each kind, sends at
  most once every 250 ms, drops a message equal to the last one sent of its
  kind, and sends nothing while more than 1 MiB waits on the socket. A
  socket that stays behind for 5 seconds with news waiting is closed with
  code 1008, and the browser reconnects and gets the current state. So an
  agent that floods updates at a socket that never reads cannot grow the
  API's memory.
- **Shared cache availability (SEC5).** Clearing is an administrator's
  action, but one student can fill the shared cache past 90 percent and so
  set off the automatic clear, which wipes it for everyone. That costs
  only download time, never data; accepted.

### 24.6 File API security

All file APIs must prevent:

- `..` traversal;
- symlink escape;
- encoded-path escape;
- archive extraction traversal/zip-slip;
- cross-project access unless deliberately supported;
- cross-user access.

Added by Epic 96: the workspace agent reads a small student file (the clone name files, `.workspaceignore`, the terminals exit record and the home instruction files) through one bounded reader: non-blocking, following no link, with a size cap. A pipe, device, folder, link or oversize file is skipped, so none can hang the agent. The home instruction files are rewritten the same way.

Added by Epic 42 (ADR 0057): shared reads are stricter than the owner's.
The API hides secret-looking paths in the tree, file, status and diff:
any `.git` segment, `.env` and `.env.*` except `.env.example`, `*.pem`,
`*.key`, `id_rsa*`, `id_ed25519*`, `.npmrc`, `.netrc`, `.pypirc` and
`.portikus/`. The workspace agent refuses a shared path with a symlink in
any component (answered as missing), opens files with `O_NOFOLLOW`, and
leaves symlinks out of listings and Git status. Shared check results
carry no command.

Added by Epic 81: the workspace agent decides whether a path is inside a
folder in one place, `apps/workspace-agent/src/inside.ts`, and every file,
search, watch, recovery and extraction path uses it. A name that only starts
with `..`, such as `..notes.md`, is inside; `root2` is not inside `root`.
One archive-name rule refuses an empty name, a NUL byte, an absolute name and
any `..` segment, and zip extraction also refuses a drive prefix such as
`C:`.

Added by the 2026-12 security review (#2442, #2439): confinement rests on held directory
handles, not on paths checked once and opened again. The workspace agent opens
each path component from the handle of the folder above it with `O_NOFOLLOW`,
through `/proc/self/fd/<n>`, so renaming a folder or swapping it for a link
after the walk cannot redirect the operation. The owner's reads follow a link
by reading its target and walking it again from the project's handle, and are
refused if it climbs out. Type, size and link count are checked with `fstat`
on the handle that is read. A shared read, and an owner read of a
secret-looking path, refuses a regular file with more than one link, answered
as missing, so a hard link cannot show a hidden file under another name;
owner reads of other files allow hard links. A project download walks the same
way and leaves out a multi-link file under a secret-looking name, as it does a
missing file. "Extract here" inflates the zip itself into a
fresh staging folder beside the zip, counting bytes and created entries
(implied folders included) against the caps while it decompresses, and renames
the folder into place through the handle of the zip's folder; on any failure
nothing is left behind.

Added by the 2026-12 security review (#2779, #2782): the upkeep after a
write under `.portikus/` walks the same way. The `.git/info/exclude` update
opens `.git`, `.git/info` and the file each from the folder above without
following a link, and writes only a regular file with one link and at most
1 MiB; the paste cleanup lists and deletes from held handles and never
enters a linked folder. A chat image (section 24.1) is walked from a held
handle on the home folder, or from the project's handle for a relative
path; a link on the way is resolved again from the home folder's handle
and refused if it leaves the home folder. An absolute image path must be
written inside the home folder.

Added by the 2026-12 security review (#2467): a shared read is checked against the share's one course. The viewer must still be an instructor of that course on every read, and ending a share stops further reads at once (section 5.2).

A shared read, and every owner file, Git, checks, archive, rename, duplicate,
delete and restore call, names the directory identity the project row
recorded, and the agent refuses it when the directory at the slug is another
one (section 7.6). The owner-only live sockets do not send it. A share
therefore never follows a folder name to a replacement directory. A shared
file read takes one of the workspace's relay slots and the owner's read
budgets (section 11.2): a file shown as text is read whole under the editor's
cap and time budget, and an image or PDF streams under the idle budget.

### 24.7 Preview gateway security

The preview gateway must:

- authenticate every request;
- authorize workspace ownership/access;
- validate target port;
- prevent proxying to arbitrary platform IPs;
- prevent target-host manipulation;
- support WebSockets safely;
- apply reasonable request/body/time limits while preserving development usability.

As built (Epic 17): `GET /preview/authorize` keeps the preview session,
main-session user and workspace rows behind a preview cookie in memory for
2 seconds, and only when all three were found. It never keeps a decision:
the host, port, label, owner, running state, bridge path, registry,
bridge forward and activity checks run on every request from those rows.
Any removal of authorization (sign-out, account disable, session expiry,
a workspace stop or delete, a session gate) therefore reaches the gateway
up to 2 seconds late, and so can regaining it, such as accepting the
acceptable-use statement; a preview reset made through the API takes effect at
once. Each preview session may make 2,000 authorized requests per 10
seconds; past that the gateway answers 429 with a small "Too many
requests" page and a `Retry-After` header, and logs one warning per session
per window.

The one preview path answered without sign-in is `/__portikus/ping`: Caddy replies `200` and `ok` itself, identically for every preview name except `clear.<suffix>` (its own site, a 404) whether or not it belongs to a workspace or a running one, and the request never reaches the API or an application, so it reveals nothing and adds nothing to the API's request metrics.

Added by Epic 15: Caddy's admin interface can load any configuration,
including one that drops the authorization step above, so it listens only
on a Unix socket, `/var/lib/caddy/admin.sock`, that root and the caddy
user can open. It is never on a loopback port every local account could
reach; the smoke test checks that the `portikus` account and `nobody`
cannot open it.

Added by Epic 48 (ADR 0063): the preview owner check is widened only
through an open live help session (section 14.4). The helper's listening
list keeps each service's port and reachability and drops process and
container details. Ending a session deletes its preview grants and
sessions, clears the in-process preview lookup cache and closes its
bridge forwards, so access stops at once. Student code in a preview still
runs in the helper's browser on the preview origin, which is a different site from the app when the preview suffix is a domain of its own (§24.3).

Added by Epic 76: a preview response is never stored by a shared cache.
Caddy drops `CDN-Cache-Control`, `Cloudflare-CDN-Cache-Control` and
`Surrogate-Control`, removes `public`, `s-maxage` and any `private` from the
app's `Cache-Control`, and puts a plain `private` first, or sets `private` when the app sent
none. Vite's `max-age=31536000,immutable` therefore arrives as `private,
max-age=31536000, immutable`.

Added by Epic 81: the three routes only Caddy may call, `/preview/authorize`,
`/edge/certificate-ask` and `/edge/signin-throttle`, are guarded by a loopback
check that every proxied public request also passes, so Caddy refuses
`/edge/*` and `/preview/*` with a 404 on the main site. A test checks every
API route against the paths Caddy proxies and every `fromCaddy` caller
against that list; a new root path, such as one for OAuth, must be added to
Caddy's API paths in the same change.

Added by the 2026-12 security review (#2423): the 2-second lag above covers new requests. A helper's preview traffic, requests and upgrades alike, always goes through the session-tracked bridge, which closes it within 2 seconds when that access ends and leaves other authorized streams to the same port open. Changed by Epic 94 (#2728): the student's own preview traffic goes through the same relay, so their open streams also close within 2 seconds when their access ends, and are never cut while it holds. (sections 5.3 and 14.4, docs/BROWSER-HANDLING.md sections 9.2 and 10).

Added by the 2026-12 security review (#2786): the gateway reaches a port only when the control plane's listener list for the workspace came from an agent connection that is still open. When that connection closes, the list is cleared, so a previously listed port is refused until the reconnected agent sends its first list. The address the list came from therefore cannot authorize a route after the agent is gone.

Added by the 2026-12 security review (#2416): the rule that every preview response is private at the final hop (section 24.10) is pinned by a Caddy test, and the deployment smoke test confirms through the real edge that a preview asset is not served from the edge cache.

Added by Epic 84 (ADR 0086): how the gateway rules above are built.

- **Limits.** A request body to a student's app or the bridge is capped at 100 MB and gets 413 past it, and an upstream that sends no response headers within 2 minutes gets 504. Both are Caddy role defaults (`caddy_preview_max_body`, `caddy_preview_response_header_timeout`), not settings. A stream that has already started, such as server-sent events or HMR, is not cut by the deadline. Changed by Epic 94 (#2832, #2787): the API counts the preview connections open now through its relays, WebSockets and event streams included for as long as they stay open, and released when either side closes or the dial to the workspace fails. One workspace may have 512 open across all its ports, sessions and viewers, and the whole gateway 2,048, except that each workspace may always open 32 however full the gateway is; past a limit, or when a relay cannot start listening, `/preview/authorize` answers 503 with a 'too many open connections' page and the relay refuses the connection. Live reload is unaffected below the limit. Caddy keeps no stream count of its own.
- **Preview relays.** Every preview request goes through a loopback TCP relay in the API, one per preview session and target port, which tracks every connection. Every authorization answer names its relay in `X-Portikus-Relay`; Caddy sends the request and any upgrade only there, and answers 502 when the answer has none. A relay with no connection and no request for 60 seconds closes, a workspace may have at most 64, and a closed relay's port stays bound, refusing connections, for 10 seconds so no other relay can take it while Caddy might still dial it. Neither the relay header nor a client's copy of it reaches the student's app. The relay is a plain TCP pipe, so Caddy's TLS to an https upstream runs through it under the workspace's host name. Ending live help or a preview reset closes the session's relays and their sockets at once, and an ended session never gets a relay again; a workspace stop, a sign-out or any other loss of access is caught by the re-check below.
- **The relay re-check.** Once a second while any relay is open, the API re-checks every preview session with an open relayed connection in one batch, with rows read uncached: the session is live, its main session's user matches and is not gated, the workspace is running and the viewer is still the one the relay was opened for. No new batch starts while the last is still pending. A refusal closes that session's relays, even one that arrives after the deadline. A batch that errors or has not answered within 900 ms closes helpers' relays and leaves owners' open until it answers, as a terminal's re-check does, and while it stays pending each tick closes any helper's relays. So a relay closes within 2 seconds of its access ending. A failed check does not bar new relays; only an explicit end of the session does, so a brief database error does not lock a helper out. A check slower than 500 ms is logged with its duration only.
- **Host names.** The preview host is checked as ASCII over the whole authority before it is lowercased. A trailing dot, non-ASCII text and any port but the public one are refused, and a host with no port is accepted. There is no IDNA conversion; `xn--` labels are matched literally (BROWSER-HANDLING.md section 8).

Added by Epic 93 (#2758): Caddy's logs hold no preview ticket, cookie or credential header. The preview and clearing-host access logs drop the query and every request and response header. Caddy's error logger writes a failed proxy's full request to the default log, which no site's log block reaches, so the default log has its own filter: no query and no request headers, for every site. A ticket sent while the API is down therefore stays out of the journal (BROWSER-HANDLING.md section 16.5).

### 24.8 Secrets

Sensitive credentials must not appear in:

- platform logs;
- browser telemetry;
- audit-event payloads;
- error traces;
- project metadata.

Recovery data may contain `.env` and must therefore be treated as sensitive user data.

Added by Epic 15: an apt-installed server keeps its install secrets (the
client secrets, the LDAP bind password and the Cloudflare token) only in
`/etc/portikus/secrets.yaml` (root, 0600). They are never in
`portikus.yaml`, the debconf database after postinst, a log line, the
play's output or `ps` output.

Added by Epic 50 (ADR 0064): emailed link tokens are stored only as SHA-256 hashes and are never logged or audited; audit rows hold the token row id. The Google service-account key is write-only: it travels once in the site job's 0600 request, lives only in `/etc/portikus-dex/google-service-account.json` (root:portikus-dex, 0640), and never appears in a view, status file or log; the admin view shows only that a key is set. Its only scope is `admin.directory.group.readonly`, and the guides advise impersonating a custom administrator role that can only read groups. The development-only `MAIL_CAPTURE_FILE` setting is refused when `NODE_ENV=production`.

Added by Epic 27 (ADR 0046): certificate secrets (DNS credentials, the
EAB HMAC key, a Google service-account key, an uploaded private key) are
write-only in the API and page. They travel once in the 0600 request
file, which the root job deletes first, and are stored only in files
under `/etc/portikus/certificate/` (root:caddy, 0640) that the snippet
names with `{file.…}` placeholders. They never appear in Caddy's
autosave, a log, the journal, an audit row, a status file, a view or a
process's arguments, and the job scrubs them from Caddy's messages.

Added by Epic 35 (ADR 0052): alert settings live in
`/etc/portikus/notify.json` (root:portikus-notify, 0640), read at each
send. The secrets in it (the SMTP password, the Pushover keys, the
webhook, Teams and ntfy URLs, and the ntfy token) are write-only: the
API and the page show each only as its host name and "set" or "not
set". They travel once in a 0600 request file that the root alerts job
deletes first, and never appear in a log, an audit row, a status file or
a process argument. A change of the SMTP host, port or user name clears
the stored password, and a change of the ntfy host clears its token,
unless a new one comes in the same request. Setup seeds the file once
from the `portikus_alert_*` keys in `secrets.yaml`; after that the page
owns it. A malformed file shows every
channel as off with a notice, and the next save replaces it.

Added by Epic 68 (ADR 0078): an API key's secret is shown once, when the key is made or rotated, and never again. Only its SHA-256 is stored; the list shows a short prefix and nothing that could rebuild the key. The secret is never in a log line, an audit row, a notification, a view or an error. A request's `Authorization` header is redacted from logs like any bearer token (STACK.md section 15). A reminder or notice names a key by its name and prefix only.

Added by Epic 69 (ADR 0080): the AI key is a provider's secret that the administrator pastes into the AI tab.

- It is write-only. The page shows whether a key is set and its last four characters, and nothing else. No view, log line, audit row, error or process argument holds it. A failed model call is reported as a short fixed code, never the provider's text, which could repeat a header.
- It is sealed in the database with `sealSecret`, under a key of its own derived from `SECOND_FACTOR_KEY`, and the seal is bound to the purpose `ai-key:provider`, so it opens nowhere else. A sealed key that no longer opens, such as after a restore without the key file, counts as no key and the feature stays off.
- It is separate from any key an institution hands to students' coding agents (section 10.6). Its spending can be limited at the provider on its own. Saving or clearing it is audited as a field name only.
- Only the API process opens it. The worker gets no AI key and no new grants.
- Every model client is built with the key and base address passed in, never read from the environment, so `ANTHROPIC_API_KEY` or a gateway default cannot stand in. A string model name, which would route through the SDK's hosted gateway, is never passed.
- `AI_TEST_BASE_URL` is an environment setting for the browser tests: it points the model client at a local fake server with a plain fetch. The API refuses to start with it set when `NODE_ENV` is `production`.

Added by the 2026-12 security review: in production no workspace receives a shared institutional provider key (#2419, section 10.6). Before anything reaches the AI provider, secret-looking values in tool results, log text and alert details are replaced with a marker, and the stored provider key is tied to the address it was saved with (#2469, section 20.5). A whole-server restore revokes every API key (#2424, section 24.9). Changing or turning off any alert destination requires the step-up proof (#2473, section 5.3).

Added by the 2026-12 security review (#2476, #2490): text a workspace wrote never reaches a platform log or a browser through an error. The API answers every workspace-agent failure with fixed wording for its code and never relays the agent's message; the only exceptions are two shared fixed sentences, one for an unknown Git ref and one for "This project is not a Git repository.", each relayed only on an exact match. A request log line names the error code only, never the response body's message. The agent never logs Git's standard error, at any level (§7.6, STACK.md section 15, ADR 0012).

Added by Epic 91 (#2624): students' coding-agent provider keys are sealed in `agent_provider_keys` with `sealSecret`, bound to `agent-key:<userId>:<provider>`; only the last four characters are ever shown or audited, the sealed column `key_sealed` is redacted from logs, and the key leaves the API only in its owner's own launch or chat-switch contract (section 10.6).

Added by Epic 85 (#2494): Ansible tasks that render files holding secrets (the API, worker and controller environment files) never show their content in Ansible's output or its `--diff`.

### 24.9 Storage security

At minimum:

- filesystem ownership and container isolation must prevent cross-user reads;
- recovery archives must have restrictive permissions;
- backups must preserve access controls;
- production deployments must provide encryption at rest on live storage (below), and off-host backup sets keep their own authenticated encryption.

For a controlled pilot, any accepted encryption-at-rest gap must be documented explicitly.

Added by Epic 85 (#2450): before a workspace adopts an existing storage volume, the controller checks that the volume is attached to no other instance, profile or snapshot, and that its size limit is no more than the workspace's quota (a Docker volume's quota plus its recorded seed share). It refuses a shared volume, one with no readable size limit and one above its quota with a reason for administrators, and corrects nothing. A volume is size-checked when it is adopted: at provisioning, or when a start puts back a missing device onto a volume that already existed. Every start checks the attachment of every volume, but a volume already attached keeps working after its quota is lowered. The home size is checked at provisioning only.

As built (Epic 12b, ADR 0024): backups of the database and each workspace's
home and recovery volumes are pulled to the host nightly and encrypted there
with age; Docker data and root filesystems are not backed up, because Reset
Docker and Rebuild recreate them.

Added by Epic 24 (issue #730, ADRs 0039 and 0040): backups are run and
restored from the admin Backups tab (section 20.1).

- **The request-row channel.** The VM never gets write access to the
  host. The API records a row in `backup_requests`. A host timer,
  `portikus-backup-channel.timer`, every 30 seconds asks the VM over SSH
  (`sudo portikus backup-channel pull`) for at most one claimed request,
  checks it, runs it, and sends the result and a fresh status back
  (`sudo portikus backup-channel report`). Since Epic 55, after a delete
  that succeeded, the same run claims the next request, up to 20 requests
  or 25 seconds since the run started, so several deletes finish in one
  run; every request is still claimed, checked, run and reported alone.
  Any other kind, and a delete that was refused or failed, ends the run,
  so a VM that repeats a refused delete gets one request per run. Everything that talks to the
  VM runs as the operator's account, so the VM trusts no new key. The
  host treats every request as hostile: one of five kinds (`backup`,
  `delete_set`, `delete_dump`, `restore_copy`, `import_home`), each
  argument matched against a strict pattern, quoted in every command;
  anything else is "refused by the host" and nothing runs. The VM checks
  the status document with Zod and caps it at 256 KiB. A request left
  claimed 15 minutes after the host last said it was running is marked
  failed ("interrupted"). Deleting `pre-*` snapshots and kept homes is
  VM work, done by the worker through the controller, which refuses any
  other snapshot or volume name. Retention (section 25.10) deletes a
  whole workspace through the controller's `DELETE /instances/:name`,
  which accepts only a workspace name (`ws-` and 24 hex digits) and
  refuses a running instance; it removes the instance, its home, Docker,
  recovery and import volumes with their snapshots, and its kept homes,
  and answers 204 when they are already gone. Pre-change dumps live in
  `/var/backups/portikus/<VM name>/dumps/`.
- **Host-side bounds.** The host, not the request, sets every limit. A
  delete through the channel always keeps the newest 3 complete nightly
  sets; a set the channel made on request carries a `REQUESTED` marker,
  which backup.sh writes before the set is moved into place, does not
  count toward the 3 and can itself be deleted, so asking for backups
  cannot push nightly sets out. When no nightly set is complete, the
  delete keeps the newest complete set of any kind. A set counts as
  complete only when its MAC verifies with the installed key or a kept
  replaced key and, where the host holds the private key, its MANIFEST
  names the set's folder, lists no failed volume, and every payload it
  lists is present; a VM host's backup account holds only the MAC key, so
  its own retention checks the MAC alone. The `FAILED` and `REQUESTED`
  markers are not signed: they can withhold that credit, never grant it,
  so an older verified set keeps its place when newer sets do not verify.
  The status report applies the same rule: it calls a set complete only
  when the set earns that credit, so the Backups tab and the API's delete
  guard count the same sets the host does.
  With no key to check sets with, the channel refuses every delete. `backup.sh`'s own
  retention keeps the newest 14 complete sets, never fewer than the newest
  3, and removes no set younger than 14 days. On a server that backs itself
  up, the number kept is a `portikus setup` answer, `backup_keep` (1 to 999,
  default 14, `portikus_backup_keep` in portikus.yaml), so it survives
  upgrades; `sudo dpkg-reconfigure portikus` asks it, or a hand edit of
  portikus.yaml followed by `sudo portikus setup` changes it. Setup writes it to `/etc/portikus/backup.env` (root, 0644, that
  value alone, as `PORTIKUS_SETUP_BACKUP_KEEP`), which both
  `portikus-backup.service` and `portikus-backup-channel.service` read with
  `EnvironmentFile=-`. A unit's own `PORTIKUS_BACKUP_KEEP`, as an older
  systemd drop-in sets, still wins over it. It is never set from the web:
  it drives a root script, and a web-editable value would be a new path from
  the API into root. Each report carries the channel's keep count, the
  number of sets kept, and which sets were requested, so the Backups tab can
  mark the sets it keeps and show the number kept read-only, with where to
  change it; that copy is advisory, and the host still refuses such a
  delete (ADR 0039). It
  refuses a requested backup within 60 minutes of the last one, and once 3
  requested runs started within the minimum age, counted from the
  channel's own log in its state directory rather than from surviving
  sets, so deleting requested sets does not free the cap. Every run needs
  free space of at least the newest complete set plus a fifth, and at
  least 1 GiB, and then has a byte budget of the free space less that
  floor; passing it stops the run and keeps nothing. A nightly run short of
  space, refused at the start or stopped at its byte budget, first removes
  this VM's sets that retention could remove anyway: incomplete sets first,
  then the oldest complete ones, never a set younger than 14 days nor one of
  the newest 3 complete sets. It removes only as many as free the space
  needed (at the start, the floor above; at the budget, twice the budget it
  had), and none when all of them would not be enough. It logs each set it
  removes, says so in the run's result, and then tries once more; with
  nothing to remove it fails as before. The channel still refuses a
  requested backup that lacks the room, without removing anything. Only the home and
  recovery volumes of instances the VM listed are fetched. The per-file
  index, path lengths, entry counts and every answer from the VM are
  capped. One host-wide lock covers a run; the units have a 12-hour start
  timeout.
- **The host holds the restore key.** The private age key is installed
  root-only at `/etc/portikus-backup/age-key.txt` by `make
  backup-install-key KEY=<path>`. Only the channel's restore steps read
  it, as root; the operator's account never gets it. Whoever takes the
  host can read every backup. Todd accepted that, and his
  password-manager copy stays the recovery copy (ADR 0039 supersedes that
  part of ADR 0024).
- **Restore one workspace into a side copy.** The workspace must be
  running (409 "Start the workspace first" otherwise), and a presence row
  keeps the grace period from stopping it. The copy goes to
  `/home/student/restored-<YYYY-MM-DD>-<HHMM>` (the set's UTC time). The
  host decrypts the home volume as root and streams it into `incus exec
  --user 1000 --group 1000 … tar -xz`, so the files are written by the
  student's own account, bound by the student's permissions and quota;
  nothing is written as root inside the workspace. An existing folder is
  refused ("… already exists. Rename or delete it, then try again."), as
  is a copy larger than the home's free space less 5%. Every remote call
  runs under a host-side timeout. The student is notified.
- **Then replace the home.** Offered only on a finished side copy and
  confirmed by typing the account's name, `replace-home` is a pending
  operation the worker runs like a rebuild (section 17.2, ADR 0021). It
  makes a `before-replace-home` recovery point of each active project,
  stops the workspace, has the host import the set's home volume as
  `<instance>-home-import` with the backup's ID map, and has the
  controller swap it in, keeping the old volume as
  `<instance>-home-replaced-<unix seconds>` (a kept home). Each step can
  be repeated, so a retry finishes a half-done swap. The workspace starts
  again if it was running, and the student is notified. The kept home
  stays until an administrator deletes it; putting it back is a runbook
  step (OPERATIONS.md), not a button.
- The weekly off-host copy stays a manual step (issue #753).

Added by Epic 15, task T7 (ADR 0044): an apt-installed server backs
itself up.

- **Local mode.** The same scripts run on the server as root with
  `--local`: no SSH, no `deploy` account. Setup enables
  `portikus-backup.timer` and `portikus-backup-channel.timer` only on the
  server itself. The channel takes requests from the local worker, which
  is unprivileged, so every check above still applies. The worker runs
  as its own `portikus-worker` account, so it cannot open the key socket
  below, which admits only the API's `portikus` group. Its database role
  is not a member of `portikus` and holds only the table privileges its
  queries use: nothing on sessions or the other sign-in tables and no
  write on users, so it cannot sign in as an administrator to reach the
  key through the API. Setup and the package's upgrade apply those
  grants after the migrations, dropping the membership first and on its
  own so that a failed grant cannot leave it. The host firewall lets the
  worker's account open loopback connections only to the controller, so
  it cannot reach the API or Dex around Caddy's sign-in rate limit. Sets go to
  `/var/backups/portikus/local/`; sets copied in by hand are listed and
  checked the same way, and a link or a badly named folder is ignored.
- **The key stays on the server**, root-only in `/etc/portikus-backup/`,
  made by setup when there is none, so one-click restore works. Whoever
  controls the server can already read the live workspaces; the
  encryption protects copies kept elsewhere.
- **Download and upload go through a root socket**,
  `portikus-backup-key.socket`, never a file the API can read or write.
  Both are administrator-only, CSRF-checked and audited
  (`backup.key_downloaded`, `backup.key_uploaded` with `ok` or
  `refused`), recording only the key's public half; the key is in no log.
  The download is `Cache-Control: no-store`, named
  `portikus-backup-key.txt`. The helper reads the key file once and works
  out the public half it reports from those same bytes, so a replacement
  landing during a download never pairs one key with the other's public
  half in the audit row. An upload must be one age identity of at most
  4 KiB, and replacing a different key needs `replace: true`, which the
  tab sends only after a confirmation; a replace waits while a backup
  runs, and keeps the replaced key root-only as
  `age-key.txt.replaced-<unix time>`, never overwriting an earlier one.
  Every upload, a same-key one included, takes the backup lock before it
  reads the installed key and answers `busy` while a backup holds it, so
  two uploads never act on a key that has changed. While a key is
  replaced the recipients file lists the old and the new public key, and
  only the new one once the swap is done, so a swap that stops anywhere
  still leaves a key and recipients a backup starts with. A backup on the
  server encrypts each set to the installed key's own public key alone,
  so a swap stopped before its last step never leaves later sets readable
  with the replaced key. No replaced key is ever deleted.
  The "not yet downloaded" reminder clears only after a download has been
  sent in full; an upload never clears it.
- **Sets are authenticated.** Each set carries an HMAC-SHA256 of its
  encrypted MANIFEST under a key derived from the private backup key, and
  the MANIFEST lists the size and SHA-256 of every other file, index files
  included. Every restore and the tab's listing check the MAC before
  trusting anything in the set, so someone who knows only the public key
  cannot make a set that restores. A set without a valid MAC under the
  installed key, or with no `FAILED` marker that does not earn that
  credit (a payload missing, say), is shown as not verified and cannot be
  restored from the tab; a set made before
  MACs restores only with root's explicit `--unverified`. A decrypted
  MANIFEST over 4 MiB is refused (ADR 0044, "Authenticated sets").
- **A restore uses only the bytes it checked.** Both restores first copy
  the encrypted MANIFEST, its MAC and each encrypted file they need into a
  private 0700 folder beside the set, refusing links, special files and
  any file larger than its MANIFEST entry allows, then check and decrypt
  only that copy and never read the set again. A set that another account
  can still write cannot hand PostgreSQL or Incus anything but what was
  checked. The copy of the key and the decrypted MANIFEST go in a private
  0700 folder on the runtime tmpfs instead (`/run`, or the account's own
  runtime folder), so a crash or power loss never leaves either on a disk
  beside the sets. Decrypted indexes (file names and checksums, which can
  be large) stay in the folder beside the set, each only until it is
  checked or its volume has been sampled. Once it has read the MANIFEST, and before copying any other file,
  a restore checks that there is free space beside the set as large as
  those files; on ZFS, btrfs and XFS the copy clones blocks and uses
  little of it. Each payload's copy is deleted as soon as it has been
  used.
- **Git metadata never blocks a restore.** A set's index records each
  repository's HEAD only when it is a SHA-1 or SHA-256 object id, and
  otherwise none. A restore leaves an older set's uncheckable Git entry
  out of its checks, while every path and file checksum is still checked,
  so one repository cannot make a whole set unrestorable.
- **Whole-server restore** is `sudo portikus restore <set>` on the
  server, with the same empty-target checks as `restore.sh`.
- **The MAC checks the set's name.** A set's MANIFEST must name its own
  folder (`created` equals the folder name), so a genuine set renamed to
  another time is refused. The `vm` line is not checked, because it
  differs after a rebuild from an off-site copy; this is accepted. The
  4 MiB cap on the decrypted MANIFEST is sized for 2,000 workspaces.
- **Copies off the server** are optional (docs/INSTALL.md): recovery from
  losing the server is the operator's job, through whole-server backups
  at the hypervisor (section 24.9, #2471). The copy's target never needs
  the key. Sets come back onto a server with
  rsync or scp, never by upload in the browser.
- **The off-site copy (Epic 34, ADR 0050).** With `portikus_backup_offsite`
  set, the server pushes the newest complete, MAC-verified set every hour
  by rsync over SSH, with a dedicated key and a pinned host key. The key
  is write-only: the target's `authorized_keys` runs `rrsync -wo` into an
  `incoming` folder. The target's own `portikus-offsite-prune` moves
  finished sets in, accepts at most one set for each UTC day a set's
  name gives, never replaces a set, and records in `promoted`, beside
  `incoming`, the UTC time by its own clock that each set moved in. It
  removes a set only once it is more than KEEP days old and newer sets
  moved in on KEEP different UTC days, so dates the server supplies, a
  batch of backfilled days included, push genuine copies out at most one
  a day (#2453). A set with no recorded time, as on the first run after
  an upgrade, is given that run's time, which only delays removal.
  Each push that sends a set or fails records its result, finish time,
  the newest set on the target and the target's host, and nothing else
  (no user, path, key or error text); the backup channel carries it in
  the host's status, and the admin Backups tab shows it read-only as not
  set up, last copy succeeded (when, and the newest set sent) or last
  copy failed (when, and that the reason is in the server's journal).
  A run after a failure that finds the newest set already sent records
  success, so the failure does not linger once it is fixed.
  Nothing on the page changes the setup (#2540).
  Encryption of the server's live storage is
  the operator's duty (below).
- **A restore keeps file owners and modes** (#1138). Tests check owners,
  modes and the marker for a whole restore, a side copy and Replace
  home, and that recovery points never hold `~/.claude` or `~/.codex`
  logins, even through links.
- **Off-site quota (Epic 36).** The prune script empties `incoming` when
  it uses more than twice the disk (at least 1 GiB) or ten times the
  file count (at least 100,000) of the median kept set, or cannot be
  measured, never following links, and warns on stderr. It leaves out
  the newest unfinished set (named at most an hour ahead) until it is
  KEEP days old, so a big, stalled or late upload survives, warning past
  four times the median, drops unfinished sets
  dated over a day ahead, and before any set is kept limits only non-set
  entries. A run that adds a set warns when `quota` shows no disk or no file
  limit for the account on that filesystem, or is not installed. The
  operator's filesystem quota on the target account is the real bound on
  bursts (docs/INSTALL.md); a broken-into server can keep one unfinished set
  for up to KEEP days.

As built (Epic 54): the worker's database role stays append-only on `audit_events`: it holds no `DELETE` there, and a test pins that. Retention (section 25.10) goes through `public.prune_audit_events(batch_size integer)`, created in `worker-grants.sql` and re-applied on every deploy.

- It is `SECURITY DEFINER`, owned by `portikus` (the role that owns `audit_events`), not by a superuser, with `search_path` fixed to `pg_catalog, public, pg_temp`.
- The 365-day cutoff is inside the function. The caller passes only a batch size, which the function clamps to 1 through 10000, so the worker cannot reach a recent row or choose which rows go.
- `EXECUTE` is revoked from PUBLIC and granted to the worker role only. A test pins the owner, the search path and the grants.

Added by the 2026-12 security review (#2422): Portikus does not encrypt live storage itself. The operator places all persistent storage that holds live Portikus data on encrypted storage: the database, the student and recovery volumes, retained homes, dumps, swap, and hypervisor snapshots or replicas. The unlock material is kept outside the protected data, and who can recover it is documented. Off-host backup sets keep their own authenticated encryption. docs/INSTALL.md explains how to do this on the hypervisor, for example with ZFS native encryption or LUKS (the Linux disk-encryption layer). The reason is that someone with access to a detached disk, a Proxmox storage copy or a discarded volume could otherwise read class records, project files and credentials.

Added by the 2026-12 security review (#2471): recovery from losing the server is the operator's responsibility, through backups of the whole server at the hypervisor or storage layer (for example Proxmox Backup Server) kept off the host. Portikus's own backups are a convenience for restoring workspaces and data inside the app; they are not required to be off-site, and the off-site copy feature is optional (section 25.5).

Added by the 2026-12 security review (#2424): a whole-server restore (`sudo portikus restore`, which runs `infra/host/restore.sh`), before any Portikus service starts, revokes every API key, and cancels every pending invitation, password-reset link, account-link request and assistant approval in the restored data, in addition to sessions. It must cope with backups that predate some of those tables, and it records the backup's date. One SQL transaction marks those rows revoked, cancelled or expired the way the app does, deleting none, and looks for each table first, so a dump from before migration 0058 still restores. The date goes in a root-owned marker, `/var/lib/portikus/restore/notice.json` (mode 0644, written by rename), holding only `restore_id` (a new UUID per restore), `backup_date` (the set's UTC creation time, ISO 8601) and `restored_at`. On first start after a restore, Portikus shows administrators a notice naming the backup's date and listing every staff account and disabled account, so they can re-apply changes made after that date; the notice stays until an administrator dismisses it, and the dismissal is audited. Each time the API starts, after its migrations, it copies a marker whose `restore_id` differs from the one stored in the settings row, clearing any earlier dismissal, so a second restore raises the notice again; a marker that is not exactly that one line of three fields is logged and ignored. When a start raises a new notice, the API also sends every administrator one alert, "Server restored from a backup", that names the backup's UTC date and points to the notice; a start that copies no new marker alerts nobody. The settings row keeps only the restore id, the two dates and who dismissed it when; the staff and disabled accounts are read when the notice is shown. The notice is a banner at the top of every administration page, with each list behind a disclosure and a **Dismiss** button (`POST /admin/restore-notice/dismiss`, administrators only, no step-up proof because it grants nothing, not a catalog operation). The restore notice is also readable through the operation catalog as the read operation `restore.notice` (`GET /admin/restore-notice`, administrators only). An MCP client cannot run the whole-server restore, which replaces the database while the API is stopped and stays a root step on the host; it can re-apply changes made after the backup, because disabling accounts, removing roles and revoking invitations are catalog operations. Where the list of those changes comes from depends on the old server: when it still exists (a rollback or a move), its audit log since the backup date shows them (`audit.list`); when it is lost, changes made after the backup are lost with it. Because a restore revokes every key, the operator creates a fresh MCP key in the browser, with the step-up proof of section 5.3, before an agent starts. The restore guide (docs/INSTALL.md, "Rebuilding from an off-site backup", and docs/OPERATIONS.md, "Restore") describes re-applying changes from the old server's audit log, by hand or with an MCP client.

Added by the 2026-12 security review (#2424): rolling the whole server back from a hypervisor backup (for example Proxmox Backup Server) is accepted and documented, with no extra tooling. Such a rollback brings back the database as it was: API keys revoked since then, old invitations and reset links, and removed roles. Portikus's own restore cleanup does not run in that case, so after a hypervisor rollback the operator reviews API keys, invitations and staff roles.

Added by the 2026-12 security review (#2474): student data is deleted automatically after a configurable retention period (section 25.10). Deleted data leaves in-app backups as those expire; whole-server backups follow the operator's own retention.

### 24.10 Transport security

Production/pilot network access must use TLS for browser-facing interfaces.

Internal traffic carrying credentials or privileged control messages must be protected appropriately for the deployment network.

An internet-facing site holds a publicly trusted certificate before any
credential is typed into it (#1139).

Since Epic 36 the certificate job refuses Caddy's internal authority at
first install, apply and rollback when the site name resolves, through
DNS rather than `/etc/hosts`, to any public address. A name that does
not resolve, or resolves only to loopback, is "unknown" and allowed.
The one stated exception is `portikus_allow_internal_ca_on_public_address:
true` in the root-owned `portikus.yaml`, read only from there; a request
file carrying it is refused. `portikus reset-certificate` always works.
The hourly certificate check repeats the test, and while the internal
authority serves a public address it raises one warning site alert per
settings change and the Certificate tab shows a banner.

Added by Epic 76 (docs/INSTALL.md, "Behind a Cloudflare Tunnel"): behind a
reverse proxy or a tunnel connector, the install setting `trusted_proxies` is
a list of CIDRs, empty and off by default. Caddy believes `CF-Connecting-IP`
(the header is fixed; there is no generic header choice) only from a source on
the list, and ignores it from every other source. Each proxy to the API, to
Dex and to a student's application then sends one `X-Forwarded-For` holding
that address, and drops `CF-Connecting-IP`, so the API's `trustProxy:
127.0.0.1` is unchanged. The app host also drops forwarded headers a client
sent. With an empty list the upstreams see what they saw before. The list
must name only addresses no one else can send from: a listed source is
believed, and the host firewall accepts it before the per-source cap of 8,192
tracked connections, so the API's per-address rate limits (§24.13), now keyed
on the real client address, are the protection that remains. `0.0.0.0/0` and
`::/0` are refused.

Caching follows the same rule for a shared cache in front of the site: an API
response and a response under `/workspaces*` with no `Cache-Control` gets
`private, no-store`, and file reads and saves send `private, no-store,
no-transform`. Files under `/assets/` are hashed and get `public,
max-age=31536000, immutable`; the entry page and the single-page fallback,
including a missing `/assets/` file, get `no-cache`. Preview responses are
covered by §24.7.

Added by the 2026-12 security review (#2416): every response that depends on who is signed in, and every preview response, carries `Cache-Control: private` or `no-store` at the final hop, with CDN-only cache headers removed. The only responses a shared cache may store are the web app's fingerprinted static files. A Caddy test pins these rules, and the deployment smoke test confirms through the real edge that a private response is not served from the edge cache. docs/INSTALL.md, "Behind a Cloudflare Tunnel", points here.

Changed by Epic 93 (#2788): the element picker's wrapper on the preview host passes the login check, so it is private too: its page and `config.json` get `private, no-cache` and its hashed assets `private, max-age=31536000, immutable`.

Added by Epic 84: `infra/tests/caddy-preview-test.sh` checks that a preview app's `public, max-age` and missing header both arrive `private`, that the CDN-only headers are gone, that API answers are `no-store` and that the web app's fingerprinted files stay `public, immutable`. The smoke test (`infra/tests/smoke/preview-edge.sh`) requests `/auth/me` with the signed-in jar and a `.js` file on the smoke preview host twice each through the public address, and fails on `cf-cache-status: HIT` or on a response that is neither `private` nor `no-store`.

Added by the 2026-12 security review (#2464): when the site is installed behind a tunnel, the server accepts HTTPS only from the configured connector addresses (the `trusted_proxies` list; setup refuses the tunnel profile when that list is empty) and keeps port 80 closed, because certificates use the DNS challenge and plain HTTP is never involved. From a connector, exactly one valid `CF-Connecting-IP` is required: a request with none, several, or a malformed one is refused, and from any other source the header is ignored. No sign-in layer (such as Cloudflare Access) may sit in front of either host name, because it would block LMS launches, API keys and MCP clients. SSH rules are the same as for any install: key-only, with three tries per connection, a 30-second limit and a new-connection rate limit. Restricting SSH by source address was considered and not chosen, because of the lockout risk.

Added by Epic 85 (#2464): the tunnel profile is an explicit install answer (`portikus/tunnel`, default No), never inferred from a non-empty `trusted_proxies` list, so an install behind any other proxy is unchanged. In the tunnel profile Caddy checks, before any route on every site, that a request from a connector carries exactly one `CF-Connecting-IP` holding one plain IPv4 or IPv6 address, and answers 400 otherwise, because Caddy on its own would take the first parsable address from several headers or a comma-separated list.

Added by Epic 81: an email address is valid by one rule, the pattern zod
uses for `z.string().email()`, in the installer's questions, in setup's
checks of the administrator, ACME and Google sign-in addresses, and in the
certificate job, so an address the installer accepts is never refused by
setup minutes later.

Added by Epic 85 (#2456): every SSH connection the operator's tooling makes to a server (Ansible, `make wait-vm`, deploys) checks the server's host key against `~/.ssh/known_hosts` and stops on a missing or changed key; nothing turns the check off. The rehearsal VM's key is pinned by `make rehearsal-up` and `make rehearsal-rollback`, read over the development host's own network; any other server's key is added by the operator first.

### 24.11 Audit logging

Audit events must include:

- authentication success/failure;
- authorization changes;
- workspace provision/start/stop/rebuild;
- Docker reset;
- quota changes;
- recovery restore;
- project archive;
- admin actions;
- preview authorization failures;
- break-glass administrative actions where practical.

Audit logs must not contain secrets or full agent prompts by default.

Added by Epic 96: every root job (site, certificate, notification alerts, image and Docker) is submitted in one order: take the job's write lock, refuse with the job's busy code while one runs, remove stale requests, write the audit row, sweep leftover temporary request files, then write the request file. The audit row comes before the request file, so a job never runs without a record, and a failed write leaves a failed row with the same request ID.

Added by the 2026-12 security review (#2508): the events this section lists must be audited. Every audit row carries the request ID that also appears on that request's journal log lines, so the two can be joined in central logging. Role grants, credential resets, trust and sign-in settings, backup-key access and the root shell write their audit row in the same transaction as the action, and the action does not happen if the row cannot be written. The authorization test matrix includes a valid staff API key and uses real IDs belonging to another user (section 30, Gate C).

Added by Epic 92 (#2792): the worker writes each workspace provision, start, stop, rebuild and Docker reset outcome in the same transaction as the state change it records. If the two cannot be written, neither is: the row stays in its in-between state for the next sweep to resolve, and a database error after a good controller call is not recorded as a failed operation.

Added by Epic 83: the audit table's `request_id` column holds the API's request ID for the request that wrote the row, the same `reqId` the journal lines carry, and is empty for rows written outside a request. The ID is set by the API's first request hook, so a row written before authentication, such as the sign-in throttle's `auth.throttled`, carries it too (#2762). Site jobs, certificate jobs and backup-key uploads write their request row before the request file or the helper call, and a request whose row cannot be written does not run; a request file that cannot be written leaves a `failed` row for the same job.

Added by the 2026-12 security review (#2413): a staff-authority change made with an API key or through MCP also raises an immediate alert, besides its audit rows, and undoing it from a revoke or expire dialog writes audit rows of its own (section 20.4).

Added by the 2026-12 security review (#2473): keeping tamper-resistant copies of the audit trail is the operator's responsibility (section 25.6).

Added by Epic 91 (#920): the incident actions are audited. `audit.exported` (target `audit`, with the `filter`) is written before the first exported row, so the export holds its own row when the filter matches it. `settings.audit_hold_updated` and `settings.staff_only_updated` (target `settings`, with `{from, to}`) are written only when the switch changes. `sessions.ended_all` (target `sessions`) records how many `sessions` and `previewSessions` were ended. While the audit retention hold is on, the daily sweep of section 25.10 deletes nothing and logs one line saying so; it reads the switch at each run, and the database function is unchanged. The four actions and `GET /admin/incident` are browser only: they are on the never list of section 20.4, so no API key, MCP tool or assistant tool reaches them, and each asks for its own proof every time (section 5.3).

As built (Epic 11): a preview refusal that answers 403 is audited as
`preview.denied`, at most once per workspace and reason per minute; 401 and
503 answers are not audited. A role change is audited as `user.role_changed`
with the old and new role and its source.
Since Epic 29 the four admin role routes share one helper: they write
the audit row only when the role actually changed, and every role,
enable and disable row carries the request's address and user agent.

As built (Epic 14.2): `local_admin.created` and `local_admin.reset` (actor
`host:root`) record the break-glass command `portikus reset-admin`, and
`user.password_changed` (`ok` or `failed`, with address and user agent)
records a Dex password change. None of them, nor any other audit row or
log line, holds a password, a hash or the local administrator's email.
Sign-ins that Dex refuses under a connector's admission rules never reach
Portikus, so they are recorded in Dex's JSON log, not the audit table.
`setup.code_issued` and `setup.code_claimed` are no longer written.

As built (Epic 27): `certificate.job_requested` and
`certificate.job_finished`, the latter also for a `reset` job written by
`portikus reset-certificate`, with kind, source, directory, provider and
state and no secret.

As built (Epic 14.3, sections 5.1, 6.4 and 19.4): the worker (actor
`worker`) writes `workspace.cpu_throttled`, `workspace.cpu_throttle_failed`,
`workspace.memory_flagged` and `workspace.idle_stopped`, and
`workspace.cpu_throttle_lifted` and `workspace.memory_flag_cleared` with
`reason` `stopped`, and `workspace.cpu_throttle_lifted` with `reason`
`idle` and the quiet `averagePercent` (Epic 21). An administrator (actor `user:<id>`) writes the same
two with `reason` `administrator`, `workspace.guard_updated`,
`settings.resource_guard_updated` and `settings.idle_stop_updated` (each
with `{from, to}`), and `settings.acceptable_use_updated` with
`{fromVersion, toVersion}`. The person accepting writes
`user.acceptable_use_accepted` with `{version}`. No row holds a process
name, a command line, a file name or the statement's text.

As built (Epic 19, the Logs tab): the admin page has a Logs tab (since
Epic 25 between Health and Audit; its filters are described in section
20.1). It reads `GET /admin/logs` and shows the platform's own
JSON log lines, newest first, 100 a page, with "Load older lines" for
more. Filters are level (Error, which includes fatal, Warn, Info and
Debug; Error and Warn by default), service, time (last hour, last day,
last 7 days, or custom from and to), text, user ID and workspace ID, and
they live in the URL (`level`, `service`, `since`, `until`, `q`, `user`,
`workspace`), so a view can be linked. Each row shows the time, the level
as a word in a tag, service, code, message, route, status, user and
workspace, and a disclosure button shows the whole redacted line as JSON.
Every value is shown as text, never as HTML. The list refreshes every 30
seconds until older lines are loaded; then a Refresh button starts over.
An "Auto refresh" toggle pauses and resumes the refresh, and a visible
note says which is in force (WCAG 2.2.2). Older pages keep the first
page's start time, so a preset window does not slide while paging. A
search that hit its time limit before finding any line asks the
administrator to narrow the time range. A link that switches admin tabs
puts focus on the new tab's heading.
A busy journal (429) is retried twice a second apart before its message
shows; an unreadable one (503) shows its message at once. The workspace
detail panel's Logs section is a "View logs" link filtered to that
workspace and the last hour, replacing the printed `journalctl` command,
and the panel's Account section has a "View this user's logs" link
filtered to that user; the Users table keeps its seven columns. The
Health tab's Trends card has a stacked errors and warnings bar chart from
`GET /admin/logs/counts`, with warnings hatched; a click anywhere in a
bucket's column opens the Logs tab for its time span and the level under
the pointer, and from the keyboard Up and Down pick the level, announced,
and Enter opens it. Reading logs is not audited, because it is a read by
an administrator like the Audit tab and a row per refresh would be noise.

Added by Epic 25: each `GET /admin/audit` row carries `targetName`, the
target user's display name or, for a workspace, its owner's, and null
otherwise. The `user=` filter matches rows where the person is the actor
or the target, and also rows whose target is a workspace the person owns
now; rows about a workspace that has since been destroyed are not
matched.

How the journal is read (Epic 19, ADR 0036): only the units
`portikus-api.service`, `portikus-worker.service` and
`portikus-controller.service`, always named by the API. `journalctl` is
spawned from `JOURNALCTL_PATH` with an argument array and no shell;
request text never reaches an argument, and the text, user and workspace
filters run in the API after parsing. Only the API process has the
`systemd-journal` group, through its systemd unit. One request reads at
most 20,000 entries or 5 seconds and says when it stopped short; at most
two reads run at once, and a third gets 429 `RATE_LIMITED`; a read whose
request the browser cancels (a reload or a new filter) is stopped at once and
frees its place; a missing or
refused `journalctl` gives 503 `LOGS_UNAVAILABLE`. Lines that are not
Portikus JSON (systemd's own lines, raw stack traces) are skipped and
counted. The one exception is the host firewall's workspace outbound-limit
kernel lines (section 24.2): the API also reads kernel lines with those
prefixes and shows them as a fourth source, Network, keeping only the
source address and destination port. Every line is redacted with the logger's own list of sensitive
keys before it leaves the server. A workspace filter also matches the
controller's `instance` field for that workspace. The errors chart's
counts are kept in the API's memory at one-minute resolution for 7 days
and fill in over several requests; until the window is counted the chart
says "Still counting older lines". Workspace agents' logs, Dex, Caddy
and PostgreSQL lines are not shown; `journalctl` on the VM remains the
tool for those and for when the API is down (OPERATIONS.md).

As built (Epic 21): each stop signal sent to a workspace process writes
`workspace.process_stopped` (actor `user:<id>`, target the workspace) with
`{pid, signal, exited}`. A refused stop is not audited. The row holds no
process name or command line. The same row is written when an
administrator stops a process (section 20.1), with `source: "host"` added
(Epic 91, ADR 0087): `exited` is what the host's `/proc` showed, never the
workspace's claim; the actor's role tells the two apart. A stop that failed,
or that no worker answered, may still have sent a signal, so it writes the
same action with `result` `failed` or `no_answer`, `exited` false or null,
and `source: "host"` (Epic 91, ADR 0087), and still no process name. An administrator's **Refresh** of a workspace's process list writes
`workspace.processes_read` (actor `user:<id>`, target the workspace, no
metadata), because it reads what the student is running.

As built (Epic 47): a tree stop writes `workspace.process_stopped` with
`{pid, signal, exited, tree: true, signalled}`, and a Force stop adds `named`,
how many PIDs the browser named, never which. Lowering priority writes
`workspace.process_priority_lowered` with `{pid, lowered}`. Deleting a kept
restore folder writes `recovery.aside_deleted` (section 15.10). Changing the
voice switch writes `settings.voice_input_updated` with `{from, to}`. No row
holds a process name, command line or path.

As built (Epic 52): changing the code-help languages writes `settings.code_help_updated` with `{from, to}`, and changing a course's profile writes `course.profile_changed` (actor `user:<id>`, target the course) with `{from, to}`, in the same transaction as the change, whether an instructor or an administrator made it. No row is written when a profile is set to the value it already has. No row holds source code, a path, or anything a language server said.

As built (Epic 53): `settings.code_help_updated` carries `{from, to}` as arrays of language ids in the contract's order, written in the same transaction as the change, and no row is written when the set is unchanged, in any order. Rows written before Epic 53 hold booleans there; the Audit tab shows the raw details, so both read.

As built (Epic 22): the listener `commandLine` field has existed since
Epic 9.1; Epic 22 narrowed who receives it to listeners owned by the
student's own processes (section 18.2), and it is never audited or logged.
The agent checks the uid in `/proc/<pid>/status` and then reads
`cmdline`, so a PID reused between the two reads could expose another
process's command line to the student. This low-severity race is
accepted because `/proc` is mounted without `hidepid` today, so the
student can already read any command line; if `hidepid` is ever turned
on, the agent must re-check the uid after the read.

As built (Epic 24): every administrator action in the epic writes an
audit row, and no row holds a secret, file contents, a command line, a
workspace's network address, or a name a workspace looked up.

- Egress (actor `user:<id>`): `egress.mode_changed`,
  `egress.presets_changed`, `egress.ports_changed`, `egress.entry_added`,
  `egress.entry_updated`, `egress.entry_removed`, `egress.block_added`,
  `egress.block_updated` and `egress.block_removed`. The worker writes
  `egress.applied` and `egress.apply_failed`.
- Backups (actor `user:<id>` for the request): `backup.requested`,
  `backup.set_delete_requested`, `backup.dump_delete_requested`,
  `backup.restore_requested`, `backup.snapshot_delete_requested`,
  `backup.kept_home_delete_requested` and
  `workspace.home_replace_requested`. The outcomes are written with actor
  `host` when the channel reports, or by the worker for VM work:
  `backup.completed`, `backup.failed`, `backup.set_deleted`,
  `backup.set_delete_failed`, `backup.dump_deleted`,
  `backup.dump_delete_failed`, `backup.restore_copied`,
  `backup.restore_failed`, `backup.home_imported`,
  `backup.home_import_failed`, `backup.snapshot_deleted`,
  `backup.snapshot_delete_failed`, `backup.kept_home_deleted`,
  `backup.kept_home_delete_failed`, `workspace.home_replaced` and
  `workspace.home_replace_failed`. Dismissing the restore notice after a
  whole-server restore (section 24.9) writes `restore.notice_dismissed`
  (actor the administrator, target `settings`, with the restore id and
  the backup's date).
- Sign-in (Epic 34, section 24.13): `auth.password_failed`,
  `auth.second_factor_enrolled`, `auth.second_factor_verified`,
  `auth.second_factor_failed` (with `bypass: true` when it came through
  the holder bypass, section 24.13), `auth.second_factor_reset`,
  `auth.second_factor_removed`,
  `auth.second_factor_recovery_codes_replaced` and
  `auth.invitation_claimed`. Administrators write
  `admin.invitation_created`, `admin.invitation_revoked` and
  `admin.accounts_imported`.
- Workspaces: `workspace.limits_updated` (with the before and after
  values), then the worker's `workspace.limits_applied` or
  `workspace.limits_apply_failed`; `workspace.reprovision_requested`;
  and the worker's `workspace.cpu_throttle_held`. The two throttle-hold
  settings join `settings.resource_guard_updated`.

- Root shell (Epic 35, ADR 0051): `admin.root_shell_opened` (shell id,
  address and user agent), written before the shell starts, and the
  shell is refused if the write fails; `admin.root_shell_closed` (shell
  id, `durationSeconds` and a reason: `exit`, `client`,
  `session_ended`, `database_lost` or `api_stopped`). Nothing typed or
  shown is recorded.
- Notifications (Epic 35, ADR 0052): `settings.notifications_updated`
  (the changed channel kinds and hosts, never a secret) and
  `settings.alert_tested` (each channel and whether it sent, or `kind` `site_alert` and the title for the test site alert of section 20.5).
- Site settings (Epic 43, ADR 0059): `site.job_requested` (actor the
  administrator; the kind and a secret-free summary) and
  `site.job_finished` (actor `site-job`; kind, state and code), once per
  job; `settings.signin_tested` (result, mapped role and connector, never
  an email). An administrator's link or unlink writes `user.linked` or
  `user.unlinked` with the administrator as actor and `by:
  "administrator"`.

- Instructor features (Epic 42, ADRs 0057 and 0058):
  `project.share_started` and `project.share_stopped` (actor
  `user:<owner>`, target the project, with the share id; a stop says
  `stopped` or `archived`); `project.share_viewed` on each instructor's
  first view of a share, not on every read; `course.roster_synced` with
  counts only, never names; `course.member_removed` with `source:
  roster` for each membership a sync removes; and `lti.deep_link`, with
  actor `user:<id>` or `subject:<sub>` and the platform issuer as
  target.
  Added by Epic 86 (section 5.2): `course.closed` and `course.reopened`
  (the course as target, written only when the state changes) and
  `course.removal_lifted` (the course and the person).
  Added by Epic 92: `course.role_changed` for each membership whose
  course role a launch or a sync changes (the person as target; the
  course, `from` and `to` roles and `source` `launch` or `roster`;
  written in the same transaction as the change, never claims or
  subjects).

- Live help (Epic 48, ADR 0063), ids only, never bytes, names or paths:
  `project.live_help_started` (actor the student; the session, helper and
  course ids and the end time); `project.live_help_ended` (the reason,
  `stopped`, `helper_left`, `archived` or `helper_removed`, and the
  duration; an expiry is stored as `expired` but not audited, as with
  shares); `project.live_help_typing_changed`;
  `project.live_help_terminal_opened` (actor the instructor; the
  terminal id and mode; written before the pipe opens, and the attach is
  refused if the write fails); and `project.live_help_preview_opened`
  (the session id and port).
- Account email (Epic 50, ADR 0064): `settings.account_email_updated`
  (`{from, to}`); `user.password_reset_requested` (actor `unknown`,
  target the account, the token row id, or `denied` with reason
  `install_administrator`); `user.password_reset_by_email` on completion,
  which also ends known-device cookies; `dex_user.reset_link_sent` and
  `dex_user.invite_sent` (the token row id); `admin.invitation_emailed`
  for an SSO invitation; and `dex_user.updated` with the changed
  `fields` (`email`, `username`). No row holds an address, a token or a
  password.

- API keys (Epic 68, ADR 0078), never a secret: `api_key.created` (actor
  the owner; key id, name, scope and period); `api_key.renewed` and
  `api_key.rotated` (the owner renewed the key, or renewed it with a new
  secret); `api_key.revoked` and `api_key.expired` (one row for each key
  affected, actor the person who did it; when the cause was not a button,
  `reason` is `user_disabled`, `password_reset`, `second_factor_reset`,
  `email_changed` or `role_removed`; for a role lowered by the sign-in
  sync from the identity provider or the LMS the actor is
  `identity-provider` and the reason is `role_removed`);
  and `api_key.used`, one row for each request made with a key, with
  the operation name, the status and the result (`ok`, `denied` or
  `failed`), reads included. An MCP tool call refused before it reaches a
  route (an unknown operation name, or a bad path value) writes one
  `api_key.used` row, result `denied`, with the attempted name and the
  code. A request refused by the per-key rate limit (section 24.13)
  writes no `api_key.used` row; only the first refusal for each key in
  each minute is a warning log line, so this bends the rule that every
  key request is audited. An MCP tool call writes exactly one `api_key.used` row, naming the
  operation it ran (including a `denied` row when the runner refuses it or the key is revoked
  mid-call), not a second row for `POST /mcp`; MCP requests that run no operation keep their own
  row. `assistant.used`, one row for each operation
  the built-in assistant runs as the signed-in person (section 20.4),
  with the operation name, the status, the refusal code if any and the
  result, never the inputs or the conversation; its user agent has
  secret-shaped values masked and is cut to 200 characters. Every audit row also carries `via`
  (`session`, `api_key` or `assistant`) and `api_key_id`, filled from the request, so a
  row for a change made by a key can be told from one made in the browser;
  rows written by the worker leave both empty.

- The built-in AI (Epic 69, ADRs 0080 and 0081), never the key, a prompt,
  a reply or a conversation: `ai_settings.updated` (actor the
  administrator; target `ai_settings`; the names of the fields that
  changed, and `key` set or cleared); `ai.notice_accepted` (the notice
  version); `pricing.refresh_started` (one row for each price check, actor
  the administrator or `system` for the weekly timer, with its trigger);
  `pricing.proposal_decided` (accepted or rejected, with the provider and
  model); and `pricing.row_changed` (a price row added, edited or deleted
  by hand, with the provider and model). Saving a base address with the
  proxy box ticked also writes the site job rows of the proxy host change
  (`site.job_requested` and `site.job_finished`). A call the assistant runs writes the route's own rows as the person,
  with `via` `assistant`, and one `assistant.used` row.

- The unasked model call (Epic 70, ADR 0082): `alert.triaged`, actor `system`, target the notifications, one row for each attempt. The row is written as started before the model is called and then updated to `ok` or `failed`, so a crash mid-call still counts against the limits, which count started rows (one for each alert title each hour, and the daily maximum for each UTC day). It holds the alert's title and tone, which the per-title limit reads, and never the alert's text, the log lines sent or the answer, which is stored on the notification and not in the audit trail. Turning **Explain alerts** or the forwarding switch on or off, and changing the daily maximum, are `ai_settings.updated` rows with the names of the fields that changed. Accepting notice version 2 is an `ai.notice_accepted` row with the version. The weekly digest makes no model call and writes no audit row.

A test checks that every event this section lists writes an audit row
(#1138).

### 24.12 Dependency/security maintenance

The project must define a process for:

- base-image patching;
- dependency updates;
- vulnerability review;
- rebuilding workspace images;
- revoking compromised credentials;
- updating coding-agent CLIs.

Added by the 2026-12 security review (#2472): when a critical or actively exploited vulnerability affects a component Portikus ships or runs on, the maintainer decides what to do within one business day and patches or mitigates within 72 hours, or records why not. `sudo portikus versions` on the server lists the running version of every shipped and underlying component, one line each: the kernel, Incus, Docker (the workspace image's, read from its manifest, since the host runs none), Caddy, Dex, PostgreSQL (the running server's), Node, the application's package, the workspace image and the bundled coding agents. Each is read with a fixed command or file as root. Incus is read from its daemon, and Caddy, Dex and Node from the executable of their service's systemd main process (`/proc/<pid>/exe`), which still runs the old binary after a package replaced it; when the installed version differs, the line names both and the unit to restart, and the command exits 1. One that cannot be read prints `unknown` and the command exits 1, so the smoke test fails on it. Releases are signed only from `main` after a merge by a maintainer, and the release workflow's signing step cannot run from any other branch or from a pull request (section 21.13). For the system's packages, Debian security updates install automatically (`unattended-upgrades`, set up by the `base` role) but never reboot the server on their own (`Automatic-Reboot "false"`), so an update that needs a reboot waits until the operator reboots by hand. An automatic reboot window set in the admin interface was proposed under #2403 and not built. A monthly workflow (`.github/workflows/pinned-versions.yml`, #2405) compares the hand-pinned Caddy, xcaddy, caddy-dns plugin, Debian image, Dex and bundled Node versions with upstream, the Go toolchain pin with the newest stable Go release in the same minor line (a new minor line is not behind), and the pinned distrobuilder commit with upstream's latest release tag (#2803) and opens or updates one issue titled "Hand-pinned components behind upstream", and closes it once every pin is current; it only reports, and a bump stays a hand-made pull request. Dex and Caddy are compiled from source with one pinned Go release (`go_toolchain`); each build records that release in a marker under `/usr/local/share/portikus`, so moving only the Go pin rebuilds the binary on the next configuration run. Watching that the server is up and collecting its logs centrally are the operator's responsibility (section 25.6).

### 24.13 Sign-in abuse

These rules hold before a site faces the internet. Epics 34 and 36
built them (ADRs 0048 to 0050, 0053 and 0054).

- Sign-in limits apply per account and per address, and treat
  each IPv6 /64 as one address (#1133). Changed by the 2026-12 security
  review (#2507): clients sharing an address can slow each other's
  password sign-ins, but never affect an existing signed-in session or an
  LMS launch. This replaces the earlier sentence that one client's
  failures can never cause another client's refusal, which contradicted
  the shared address limits. There is no site-wide password count: Epic 34
  removed it so that one client's failures cannot refuse every client. The table at the end of this section
  lists each limit and what bypasses it. Behind a trusted proxy (§24.10)
  the address is the real client's, not the proxy's.
- **The password relay.** The API relays Dex's password posts. It counts
  each post against the account before forwarding it, and gives the count
  back when the post did not fail: 10 wrong passwords in ten minutes
  throttle the account (`auth.throttled`, scope `password-account`). Every
  failure is audited as `auth.password_failed`. Logins must be ASCII; any
  other login is refused before Dex sees it. A browser that signed in
  before carries the `__Host-portikus_known_device` cookie and is exempt
  from the account count. The cookie is bound to the account's last
  password change or reset and expires on the server after 90 days, and
  `portikus reset-admin` ends it too.
- New passwords are checked offline against a breached-password list
  shipped in the package: the SecLists top-million list, lower-cased and
  kept to entries of 15 or more characters (about 11,000), plus the
  earlier hand-written entries. A newer breach is caught only when the
  pinned snapshot is bumped (ADR 0054, #1133).
- **Anonymous requests (Epic 36).** Routes that need no session take at
  most 600 requests a minute per address (`ANONYMOUS_REQUEST_LIMIT_PER_MINUTE`),
  an IPv6 /64 counting as one address, answered with 429 `RATE_LIMITED`
  and one warning log line per window, no audit row. The limit runs
  before every other count, so a refused request writes no counter.
  Made-up preview cookies at `/preview/authorize` have their own count
  per address, which refuses only that route. A session cookie that
  matches no session counts against the anonymous limit on any route
  and is refused past it. Once an address is at or over the limit, a
  cookie that already matched no session from that address in the last
  minute is refused with 429 before any query. The list holds a SHA-256
  hash of each cookie, never the cookie, at most 16 cookies per address
  and 1024 addresses (oldest dropped first), each entry living one minute,
  the limit window. A real session never misses, so it is never listed
  and is never refused. A new made-up cookie still costs one lookup, and
  an address whose session was just re-enabled or unlinked can get 429
  for up to a minute (Epic 49). `/auth/login` and `/lti/login` count as sign-in starts (150 a
  minute per address), and so, in a count of its own with the same
  limit, does a GET of a Dex connector's page (`/dex/auth/<connector>`,
  matched on the decoded path), because that is where Dex stores a
  sign-in record; bare `/dex/auth`, the callback, the LTI launch and
  Dex's other pages fall under the anonymous limit. Added by the 2026-12
  security review (#2507): the public `/dex/callback` and `/dex/token`
  endpoints count against the anonymous request budget, while Portikus's
  own server-to-server token exchange keeps its trusted path.
- **Stored guess counts (ADR 0053).** Password posts per address,
  password failures per account, the second-factor counts and the
  password-change count live in PostgreSQL (`signin_counters`), so a
  restart does not reset them; sign-in starts and passkey challenges
  stay in memory. Each hit returns a receipt, and a give-back takes only
  that receipt's count. A counter that cannot be read or written
  refuses with 503 `SERVICE_BUSY`, never lets the request through. Each
  refusal window writes one audit row. The API deletes ended rows every
  hour; the worker has no rights on the table.
- **Holder bypass (ADR 0053).** When the account's second-factor count
  refuses, a recovery code or a passkey is still checked, 10 tries per
  session per 10 minutes (kept in memory), so others cannot lock the
  holder out. The bypass gives no count back. A wrong bypass code is
  audited as `auth.second_factor_failed` with `bypass: true`. The daily
  lockout notice tells the holder to change their password.
- **Second factor (ADR 0048).** Every account that signs in with a Dex
  local password has a second factor, built inside Portikus: time-based
  codes (TOTP), passkeys (WebAuthn), and ten single-use recovery codes
  stored as hashes. An account keeps at least one factor. Wrong codes
  count per account across sign-in and linking, with one counter: 10 in
  ten minutes and 30 in 24 hours, after which the holder gets a kept
  notice. Linking an LMS account to a Dex-password account needs a passed
  second factor (a code or a recovery code). A session that came from an
  LMS launch cannot add or remove factors. Adding, renaming or removing a
  factor needs the step-up proof of section 5.3 (#2428, #2545). TOTP secrets are sealed with
  `/etc/portikus/second-factor.key` (root, 0600), which backups carry and
  restore writes back before the API starts. Recovery codes are not
  sealed: they are long and random, so only a SHA-256 hash of each is
  stored.
- **Invitations only (ADR 0049).** The site admits only accounts an
  administrator created: Add user, an invitation, CSV bulk upload, or an
  LTI enrolment. For SSO providers, only a Portikus invitation creates an
  account, always, for every provider. Entra matches the invitation by
  user principal name (UPN), Google and generic OIDC by a verified email,
  and LDAP by username or email. Anyone else sees a refusal page and is
  audited as a failed `auth.login` with reason `not_invited` (#1136,
  #1132).
- A session whose administrator or instructor role came from the
  identity provider ends after 12 hours, and its open sockets close
  within a second. Twelve hours spares instructors and long-running
  agents an hourly sign-in; disabling the account in Portikus still
  takes effect at once. Signing in again skips Dex's chooser (#1141).
  Added by Epic 86: a session whose account holds an instructor LTI
  membership has the same 12-hour limit, whatever the sign-in method, so
  an SSO session after linking is capped too. A linked launch session
  also needs its source course account to be enabled, and disabling an
  account ends the sessions, and their preview sessions, that launched
  through it as a course account.
- **Administrator resets.** An administrator may reset another person's
  password, second factor, or both. The holder is always told by a kept
  notice they cannot clear (one notice when both are reset). The install
  administrator is protected from other administrators; its recovery is
  `portikus reset-admin` on the host, which also clears its second factor
  (#1135).
- **Socket caps.** The front door limits connections and slow clients.
  Each user may hold 60 terminal sockets, 16 check-output sockets and 32
  workspace event sockets; one more is closed with code 4429 and a clear
  message. The counts live in one API process, as the event-socket cap
  does (ADR 0010) (#1140).
- **Emailed links (Epic 50, ADR 0064).** Reset and invitation links
  follow section 5.3: hashed 256-bit tokens in the URL fragment, one
  answer and a detached send for every reset request, silent account and
  site caps, and no session or second factor from completing a link.
  Sessions end and links are revoked before Dex is called.
- **A passkey at link confirm (Epic 50).** Confirming a course-account
  link to an SSO account accepts the SSO account's passkey instead of a
  code (`LinkConfirm` takes exactly one of `code` or `credential`). The
  challenge is bound to the course session, the purpose "link" and the
  SSO user, and works once. When no factor is owed the confirm may carry
  neither; when one is owed and none is sent the answer is 403. A page
  framed by the LMS gets the browser's passkey refusal and shows its
  error text.
- **The sign-in spike alert (Epic 58.2).** Twenty failed sign-ins in
  15 minutes raise one administrator alert. Whether it is raised is kept
  in the `settings` row, so a worker restart does not repeat it, and it
  is sent again only after the spike clears and returns.
- **API keys (Epic 68, ADR 0078).** Each key may make 300 requests a
  minute (`API_KEY_REQUESTS_PER_MINUTE`), counted for the key and not for
  its owner, so one person's keys do not share a count. Past it the
  answer is 429 `RATE_LIMITED` with `Retry-After`, one warning log line
  for each key and window, and no audit row. A bearer value that names a
  key but matches none counts against the anonymous limit, the way a
  session cookie that matches no session does, and is refused with the
  same 401 as a revoked or expired key, so a caller learns nothing about
  which keys exist. The secret has 256 bits of randomness, so guessing is
  not the risk the limit guards.
- **A role removed at the provider (Epic 68, accepted risk).** Any
  administrator or instructor may hold a key, whatever the source of their
  role. When a role is removed at the sign-in provider or the LMS,
  Portikus does not know until the person next signs in. At that sign-in
  the sync lowers them to student and revokes their keys (audit actor
  `identity-provider`, reason `role_removed`). Until then, their keys keep
  working until they expire. For SSO and course-launch accounts that is
  at most 30 days from the last renewal, because renewal needs a signed-in
  session whose role is at most 12 hours old, and a person removed at the
  provider cannot sign in again. A key made with no expiry (Dex
  local-password accounts only) has a role Portikus holds itself: it ends
  when an administrator demotes or disables the person, or someone revokes
  it. The remedy for an urgent case is to disable the person in Portikus,
  which revokes their keys at once, and the administrator guide says so.
  The 12-hour provider-role limit above applies to sessions, not keys.
  Renewing a key does not ask the provider again. Changed by the 2026-12
  security review (#2415): for a key whose owner's staff authority comes
  from LMS course roles, the key works only while that role is current at
  the time of use, so the delay described here no longer applies to
  course roles. Renewing and rotating a key also need the step-up proof of
  section 5.3 (#2414).

Added by the 2026-12 security review (#2507, ADR 0053): which limit each kind of holder bypasses.

| Limit | Counted per | What bypasses it |
|---|---|---|
| Sign-in starts, 150 a minute | address | nothing |
| Anonymous requests, 600 a minute, including the public Dex callback and token endpoints | address | nothing |
| Dex password posts, 30 in 10 minutes | address | nothing |
| Wrong passwords, 10 in 10 minutes | account | a known device |
| Wrong second-factor codes, 10 in 10 minutes and 30 in 24 hours | account | a recovery code or a passkey, 10 tries per session in 10 minutes |
| Wrong current password when changing it, 10 in 10 minutes | account | nothing |

Added by the 2026-12 security review (#2465, section 5.3): the session lifecycle (a 30-minute idle limit, a new session ID at each gate and step-up, clean-up when credentials change, and single-use tokens) sits beside the limits above.

Added by Epic 83: each account records the upstream identity namespace it signed in under (`users.upstream_issuer`): `oidc:` and the issuer with its scheme and host lower-cased and any default port and trailing slash removed, `entra:` and the tenant ID in lower case, `ldap:` and the directory's host and port (636 when none is given) with the user base DN in lower case, or the provider name alone for Google, whose subjects are unique across Google, and `local` for Dex local passwords. Portikus's own hostname is never part of it. A sign-in whose namespace differs from the account's is refused and audited, and alerts administrators once per account until accounts are carried over. The account-link callback (section 5.2) makes the same check on the SSO account it finds, with the same audit and alert, and refuses the link as `not_authorized`. In production a site view that is missing or cannot be read refuses every single sign-on and LDAP sign-in and link, audited as `site_view_unreadable`, because the namespace cannot be told; a Dex local password still signs in under `local`, so an administrator can repair the install. A development install, which has no site view, checks no namespace. The refused person is sent to the `/account-conflict` page, which says an older account uses this sign-in, that they are not signed in, and that their administrator has been told; this holds for someone with a waiting invitation too, whose invitation stays unclaimed and is never allowed to override the binding, and works once accounts are carried over or the older account is removed. The alert names both ways out. Starting a sign-in trial binds every account that has no namespace yet to the current one, and the trial's keep step has a "These are the same people" choice that moves every account on that connector to the new namespace, audited. Setup writes the site view, which names the provider in force, before Dex restarts on a new connector, so a sign-in in between is refused rather than mapped. A sign-in change is refused while the current LDAP view lacks its user base DN; running `sudo portikus setup` once after an upgrade fills it in. Setup never carries accounts over: when `dpkg-reconfigure portikus` changes the provider, the OIDC issuer, the Entra tenant, or the LDAP host or user base DN, and the database holds a Dex account on the new provider's connector that is not bound to the new namespace, it saves nothing, exits with an error and says to make the change on the admin Sign-in tab, whose trial carries accounts over, or to remove those accounts on the Users tab first. An unchanged namespace and a change to local passwords only are not checked. With no settings in force to compare with (no `portikus.yaml` and no site view), every account is checked, so a reinstall that kept or restored the database cannot skip the check; a first install has no accounts. Setup refuses an OIDC issuer or LDAP host outside ASCII and asks for its `xn--` form, which keys the same in setup and the API. `sudo portikus setup` makes the same check before it changes anything, comparing `portikus.yaml` with the site view the last setup wrote, so a hand edit cannot skip it; it stops with the same explanation. The admin page's own change, which the root job writes through the same writer and applies with the same setup while its trial is open or rolled back, is not checked again.

Added by Epic 91: setup's refusal names two ways out. First, while LDAP is the provider in force, the Sign-in tab's "Moving to a new directory?" group takes the new directory server (a host with an optional port) and user base DN with the "These are the same people" box, and **Carry accounts over** (`POST /admin/signin/ldap-carry-over`, step-up, browser only) moves every LDAP account to that directory's namespace at once, audited as `settings.signin_accounts_carried` against `ldap`. It refuses a directory that no account would move to (the directory in force, however it is written, when every account is on it already) and an LDAP view without its base DN, and writes no audit row then; so a mistaken carry-over is undone by carrying back to the directory in force. Setup's guard then passes for exactly that directory. Until `sudo portikus setup` applies it, LDAP sign-in is refused as a namespace mismatch, and the form says to run setup right after. Second, a single sign-on or LDAP account can be removed on the Users tab (section 20.1): its `upstream_issuer` becomes `removed`, a value no provider's namespace takes, so a sign-in to it is refused as a disabled account with no alert, no binding or carry-over ever moves it, and setup's guard does not count it.

Added by Epic 82 (ADR 0012, STACK.md section 15): a failed single-sign-on
sign-in logs only the identity library's error name and code. The library's own
error is never attached to the error Portikus logs, because its message can
carry a code or a token.

## 25. Non-functional requirements

### 25.1 Performance

Initial targets:

- control-plane page shell visible within 2 seconds on a normal broadband connection after authentication, excluding identity-provider delay;
- stopped workspace ready for browser connection within **10 seconds p95** on the pilot host under expected load;
- terminal keystroke echo perceived as interactive, target under 150 ms platform-added latency on the local/institutional network;
- filesystem changes reflected in UI within **1 second p95**;
- Git decorations refreshed within **2 seconds p95** after a relevant filesystem event;
- the Changes surface refreshed within **2 seconds p95** after a relevant filesystem/Git event;
- ordinary text-file diffs open within **1 second p95** for repositories and files within supported interactive diff limits;
- project search should begin returning ordinary results within **1 second p95** for repositories within supported search limits;
- autosave acknowledgement should ordinarily complete within **1 second p95** after the debounce interval on an unloaded pilot system;
- listening-service state should refresh within **2 seconds p95** after a relevant process/port change;
- preview available within **2 seconds** after the gateway recognizes a listening service;
- project switching UI response within **500 ms** excluding unusually large repository scans.

Targets should be measured and revised from pilot telemetry.

Code help (section 13.6), added by Epic 52: with students who each have a Python and a TypeScript file open, the p95 time for a completion is under 1 second, and at least 2 GiB of memory stays free. The memory target is stated by course profile (section 8.7): a 16 GiB server holds 25 students in a Traditional course, and about 23 in an Agentic course. Measured on 2026-10-21 (docs/CAPACITY.md, "Code help on a 16 GiB VM"), with 25 students who also ran a stand-in coding agent on an 8 vCPU, 16 GiB server: completion p95 124 ms for Python and 54 ms for TypeScript, so the latency target is met; the edit-to-diagnostics p95 was 363 ms for Python and 51 ms for TypeScript. Free memory fell to 945 MiB, so the 2 GiB target is not met for 25 Agentic students on 16 GiB.

The web app loads `/admin`, `/course` and `/help` on first visit, as separate files, so a student's first page does not carry them (Epic 25). When such a file is gone after a deploy, the page reloads once, guarded in `sessionStorage`; if that fails too, the router's error page shows.

### 25.2 Capacity

Pilot design target:

- at least 100 provisioned student workspaces;
- at least 25 concurrently active workspaces on appropriately sized pilot hardware.

The architecture must not encode these numbers as hard limits.

Code help (section 13.6) needs more memory per active student than a plain workspace. An 8 GiB server, the retired pilot's size, cannot hold a full class with code help on: it holds about nine students with code help and 2 GiB kept free. An administrator can untick languages under Student tools on the Settings tab, which shows what each costs and how many students the server holds; the estimate is a worst case that counts memory only. Its constants are the table "Estimate on the Settings page" in docs/CAPACITY.md, and a unit test keeps the page's figures equal to it. Measured resident memory per student, mean and highest: pyright 167 and 250 MiB, TypeScript's native server 57 and 66 MiB, ruff 18 and 41 MiB, all three 241 and 322 MiB. With a coding agent as well, as in an Agentic course, a student used about 550 MiB, so a 16 GiB server holds about 23 Agentic students with 2 GiB free, and 25 Agentic students need 20 GiB. A Traditional course runs no coding agent, so a 16 GiB server holds 25 students with about 4.6 GiB free; that figure is calculated from the measured per-student figures, not measured.

Added by the 2026-12 security review (#2470): two checks, because one cannot answer both questions. The rehearsal VM on the development host is small (about 8 cores and 8 GB), while Portikus's own services take a fixed 2 to 3 GB and each workspace has a 4 GB memory limit, so a scaled-down class there says nothing about whether the production server holds the class. It does show whether one bad workspace starves its neighbours.

- The load test's final phase is a noisy-neighbour run: four normal students, one workspace flooding its own sockets, files, disk and messages within its quotas, and a burst of slow anonymous connections. An unaffected student signs in, saves a file and opens a terminal, each within 5 seconds, and the API's memory and queues stay bounded. The per-release nightly rehearsal runs it, on nights that test a new release; it adds nothing to an epic rehearsal.
- Before a class starts, the full load test (the class size plus one abusive workspace) runs once on the still-empty production server. Only the production server can answer the capacity question.

Added by Epic 85 (#2470): "bounded" means the API stays at or under three quarters of its cgroup memory limit, has no new out-of-memory kill, never fills its accept queue, and has at most 1 MiB queued on its sockets after a 30-second drain; every kind of abuse must actually happen, so the phase cannot pass by doing nothing. The load test refuses every target but the rehearsal VM unless a one-time override names the target's exact address, and then only while the server holds no workspace but the load test's own and has no record of an earlier production run, which the run writes before it creates anything.

Added by Epic 95 (#2778): every workspace volume, the root disk and the home, Docker and recovery volumes, may read and write at most 50 MB/s each (`workspace_disk_io_limit` in `infra/ansible/site.yml`, as Incus `limits.read` and `limits.write`), so one workspace's disk load cannot hold up a neighbour's file and terminal work past 5 seconds. docs/CAPACITY.md, "When the VM is busy", has the measurement behind the value.

### 25.3 Reliability

A browser disconnect must not immediately kill a workspace process.

A platform service restart should not corrupt student files.

A control-plane failure must not silently destroy workspaces.

A host/VM failure may terminate running processes in P0, but persisted data must remain recoverable according to backup policy.

One crashed service or one busy workspace must not take the platform down for everyone (Epic 17, ADR 0034):

- Caddy, PostgreSQL, Dex and every Portikus service restart on failure after 5 seconds, except the egress services (the egress proxy, the workspace proxy and the egress DNS), which restart after 1 to 2 seconds.
- The platform's services outrank workspaces: `system.slice` has CPU weight 1000 (a workspace has 100) and `MemoryLow=512M`, and PostgreSQL and the API each have `MemoryLow=256M`.
- Each workspace's network is capped at 10 Mbit/s up and 200 Mbit/s down by default, as site values on the Settings tab that the worker's limits sync applies (section 19.4).
- Every worker call to the controller and every controller call to Incus has a time budget, and stops run in the background so a stuck stop never delays a start (section 6.5). The worker sends its budget with each call; every lifecycle call (create, start, stop, reset-Docker, rebuild), volume growth and the process read stop their remaining Incus and host work once that budget runs out or the worker hangs up, except that a stop whose graceful request has been sent always runs on to the forced stop, a start whose request has been sent to Incus always finishes its remaining steps (otherwise the sweep would mark a half-started instance running), and an aborted create never falls back to an empty Docker volume (ADR 0034).
- The database pool waits at most 5 s for a connection, a statement at most 30 s, and an idle transaction at most 60 s; a pool timeout or an unreachable database answers 503 `SERVICE_BUSY`.

### 25.4 Availability

High availability is not required for P0.

A single pilot VM is acceptable.

The system must fail clearly rather than presenting stale or misleading workspace state. When the worker has not reached the workspace controller for two minutes, the status bar marks the state unconfirmed (section 18.3).

### 25.5 Data durability

User project data and platform metadata require backup.

P0 should implement:

- regular PostgreSQL backup;
- regular persistent user-data backup;
- backup of recovery-point metadata/data as policy requires;
- infrastructure code in source control;
- documented restore procedure.

At least one restore exercise must be completed before pilot launch.

Added by the 2026-12 security review (#2471, #2424): recovery from losing the server is the operator's responsibility, through backups of the whole server at the hypervisor or storage layer kept off the host; Portikus's own backups are a convenience inside the app, and the off-site copy feature is optional. A whole-server restore voids every API key, invitation, reset link, account-link request and assistant approval and shows administrators a restore notice, while a hypervisor rollback needs the operator to review those by hand (section 24.9).

### 25.6 Observability

The platform must expose sufficient logs and metrics to diagnose:

- workspace start failures;
- workspace stop failures;
- Incus errors;
- workspace-agent connectivity;
- proxy errors;
- authentication/authorization failures;
- storage pressure;
- memory pressure;
- CPU saturation;
- Docker reset/rebuild failures.

Metrics should support capacity planning without exposing student source code or prompts.

Added by Epic 34 (#918): administrator notifications with tone warning or danger that are marked site alerts (`site_alert`, written only by `notifyAdministrators`) are forwarded to Pushover, then to a webhook, through the egress proxy. The webhook body is `{text, title, tone, site, at}`, with flood control. `portikus-alert@.service` reports a failed API, worker, PostgreSQL, Caddy, backup or off-site copy unit at most once per unit per 10 minutes.

Added by Epic 36: the API, the only unit that may read the journal,
reads it each minute and raises two more site alerts. A workspace that
hits the mail block or the connection or packet limit raises one
warning per workspace and reason an hour, naming the Incus instance,
never the student. Twenty or more error lines from the Portikus units
in 15 minutes raise one alert with a fixed sentence giving the count and
unit names, never log text; it is raised again only after it clears.

Added by Epic 35 (ADR 0052): the channels are set on the admin page
(section 20.1) and kept in `/etc/portikus/notify.json` (section 24.8),
read at each send, so a change needs no restart and alerts still go out
when PostgreSQL is down. Site alerts go to every configured channel:
email (nodemailer through the egress proxy, ports 587 with STARTTLS or
465 with TLS, TLS required and certificates checked, at most ten
recipients), Pushover, ntfy (with an optional bearer token), Microsoft
Teams (an Adaptive Card to a Workflows webhook) and the generic webhook,
whose `text` body also serves Slack, Mattermost, Google Chat and
Discord. Every URL must be `https://` on port 443; other ports are
refused. A root job, `portikus-alerts-job.path`, applies each change and
writes the alert hosts into `/etc/portikus/egress-proxy.d/alerts.conf`,
which Squid includes after its private-address denies. Errors are short
codes, never a server's text. When `rootShellOpenedAlert` is on, each
root shell opened sends a warning site alert naming the administrator.
Certificate expiry and renewal failures are site alerts, so they reach
email too.

Added by Epic 58.2: the full system disk alert is raised once per condition, the same way as the reboot and sign-in ones (sections 24.4 and 24.13); a missing settings row fails the check with a logged warning and sends nothing.

Added by Epic 14.3 (section 19.4): the worker records each running
workspace's CPU time, memory working set and limits from Incus once a
minute in `workspace_usage_samples`, keeping them for 245 minutes (the
longest allowed guard window plus five). They hold no process, command
or file names.

As built (Epic 19): the admin Health tab has three rows: Platform and
Resource guard; a full-width Trends card; then Failures (fixed at the
last 24 hours) and Workspaces by state (every known state, zeros
included). The Trends card offers four ranges, 1 hour, 6 hours, 1 day
and 7 days, in 1-minute, 5-minute, 15-minute and 1-hour buckets. The
choice is remembered per browser and defaults to 1 day. One admin-only
route, `GET /admin/health/series?range=`, returns every chart's data
already bucketed, at most 168 points per series; `GET /admin/health`
keeps only the current state. Charts are hand-drawn SVG with a Y axis,
time labels, threshold lines, a legend that uses dash patterns so no
series relies on colour alone, a visible text summary, and one tab stop
whose arrow keys read each bucket aloud. The host charts show pool and
memory use and the 1, 5 and 15 minute load, each the maximum in its
bucket, with the CPU count as a reference line.

Changed by Epic 25: the Health tab reads top to bottom as the worker-stale
banner; "At a glance", four cards side by side when there is room
(Platform, Resource guard, Failures in the last 24 hours, Workspaces by
state); the Trends card in four groups, Host, Workspaces, API and Events,
open by default and remembered per browser. "Packages students add" is
on the Workspace image tab, not here (section 20.1).
Each chart names its unit in its title, its Y ticks are bare numbers, and
axis text is 12 px at any width. A chart with no samples in the range is
one line of text with no axis.

As built (Epic 19, activity): the Trends card has a per-workspace heat
map, one row per workspace with a guard sample in the window and one
cell per bucket, capped at the 50 highest peaks and sorted by owner
name. A cell holds the highest CPU % (the guard's arithmetic: CPU time
over the limit's allowance) or memory % (working set over the limit) in
the bucket, with a CPU and Memory toggle. Cells shade in four steps of
the accent colour, and a cell at or over the workspace's effective guard
threshold is hatched in the warning colour. The map is an HTML table, so
each cell's value and threshold are read aloud, and each row shows its
peak as text and links to the owner's detail panel. Usage samples are
kept about 4 hours, so the map covers at most that and says so on longer
ranges; stopped workspaces have none. Two count charts show guard events
(throttles, memory flags, idle stops, and lifts) and activity (start
requests, stop requests including idle stops, and successful sign-ins)
per bucket from the audit log, with totals for the range as the summary.

As built (Epic 19, platform): the controller measures host CPU %,
network and disk throughput from `/proc` as deltas against its previous
reading (`HostSnapshot.rates`, null on the first reading after a restart
or when a counter goes backwards). Network counts only the default-route
interface, and disk only whole block devices, not `loop`, `ram`, `zram`
or `dm-` devices, so nothing is counted twice. The worker stores the
running workspace count from the database in each health sample.
Percentages, load, CPU % and the running count use the bucket's maximum;
throughput uses the average bytes per second; counts are sums. An
availability strip shows, per bucket, the share of minutes with a sample
and where the controller was unreachable, with a pattern as well as
colour. Buckets with no data are left out of the series, and charts draw
a gap. Since Epic 25 outages are the error colour with a stripe and
missing samples a faint grey dot pattern.

As built (Epic 19, API requests): the API counts every response per
minute in memory (requests, 4xx, 5xx, WebSocket upgrades apart from
requests and latency, and a latency histogram with bounds 5 ms to 10 s
plus an overflow bucket), except `/health` polls, and adds the totals to
`api_request_samples` once a minute and at shutdown. It stores no route,
path, user or workspace. A failed write is logged and dropped, and the
API prunes rows older than 7 days at most once an hour. The Trends card
charts the request rate, the 4xx and 5xx share, and the median and 95th
percentile response time, interpolated inside the histogram bucket.

Request lines are logged at error for 5xx answers and at info for 4xx
answers, which are the API refusing as meant, except a 429 at warn and an
unmatched path (404) at debug, so smoke runs and routine refusals do not
fill the Warn view or the errors chart.

Added by the 2026-12 security review (#2473): watching that the server is up, collecting its logs centrally, and keeping tamper-resistant copies of its audit trail are the operator's responsibility, through outside monitoring, central logging and whole-server backups. Portikus's job is to write its logs to the system journal and its security events to the audit log, without secrets (STACK.md section 15). Changing or turning off any alert destination requires the step-up proof (section 5.3), and alert delivery is one row of the outbound destination table of section 24.1 (#2417).

Added by the 2026-12 security review (#2508): every audit row carries the request ID that also appears on that request's journal log lines, so the two can be joined in central logging (section 24.11).

### 25.7 Maintainability

Major subsystems should have clear interfaces.

In particular, isolate:

- workspace provider/lifecycle operations;
- authentication provider;
- preview routing;
- recovery storage;
- agent launch definitions;
- infrastructure configuration.

A future `WorkspaceProvider` abstraction should conceptually support operations such as:

```text
create()
start()
stop()
restart()
rebuild()
snapshotOrBackup()
setResources()
getStatus()
getMetrics()
destroy()
```

P0 may implement only `IncusWorkspaceProvider`.

### 25.8 Accessibility

The student UI should target WCAG 2.2 AA for platform-owned controls.

Terminal and code-editor accessibility constraints should be documented where third-party components impose limitations.

Keyboard navigation is required for primary application controls.

A control that cannot act yet, such as a Confirm button while the workspace is changing state (section 6.5), stays focusable with `aria-disabled` and has its reason announced, rather than being removed from the tab order.

Every Stop icon button (Running, Checks, Monitor and the admin Processes table) uses one shared danger colour, the `pk-iconbtn-danger` class, for its normal, hover and focus states, and keeps a target of at least 24 px (WCAG 2.5.8) (Epic 22).

Added by Epic 25: a Toggletip (section 8.6) is a button named "About {subject}". Opening it leaves focus on the button, and a polite live region reads the text. The live region sits at the end of the page, or of the dialog that holds the tip, so the text never joins the name of a table header or label around the button. The button makes no popup claim (no `aria-haspopup`), and the visible tip is hidden from screen readers, so browse mode never finds an empty dialog; the button still reports `aria-expanded`. Tab or Shift+Tab moves on and closes it, as do Escape and a click outside; after Escape focus is still on the button. The PageIntro is a native `details`. Icon-button tooltips can be hovered, so the pointer can move onto them without closing them (WCAG 1.4.13). The Help page moves focus to the heading its anchor names. A sticky table header never hides a focused control (WCAG 2.4.11): the admin page and the Course page keep a scroll padding for it.

Added by Epic 28: a meter is the `Meter` component in `packages/ui`: a native `meter` with an accessible name matching its row label, its value text beside it (hidden from screen readers) and as `aria-valuetext`, and a filled `meter-track` with no edge; the figure beside the bar carries the value, so the bar's empty part is not the only way to read it (WCAG 1.4.11). At or past its warning mark (`high`) the text and value gain the alert icon and "nearly full", and past `max` "over the limit", so colour is not the only sign.

Added by Epic 28: setting or ending a Keep running hold is announced through a status region that is always mounted ("Kept running until {end}." or "Keep running ended."). After "Don't keep running", focus moves to the "Keep running until …" button, or to the dialog's title when no hold can be set. A button whose label holds a date wraps rather than clipping at 320 px and at 200% text. After a control is removed by its own action, such as the seed drift update or an image delete, focus moves to the nearest heading.

The automated axe checks in the Playwright suite run the WCAG 2.0, 2.1 and 2.2 A and AA rules from one shared tag list, `WCAG_TAGS` in `e2e/helpers.ts`.

Added by Epic 24: a dialog whose opener is gone after it closes (a removed row, a used "Allow…" button) passes `returnFocusTo` to `Dialog` or `ConfirmDialog` in `packages/ui`, and focus goes to that target, usually the card's heading, scrolled into view; otherwise focus returns to the opener. A control that is busy, such as a preset checkbox while its save runs or a Delete button reading "Deleting…", stays mounted and focusable with `aria-disabled`. A button that cannot act yet, such as "Restore copy", names its reason through `aria-describedby`. A message that appears later, such as the restore dialog's stopped-workspace warning or the reinstall notice, is announced through a status region that is always mounted. A ticking time ("3 minutes ago") is not announced.

Added by Epic 33: status regions on the workspace page set `aria-live`
explicitly, so an open modal does not silence them, and a modal in
`packages/ui` also hides page content that mounts after it opened (ADR
0047). No live region carries a ticking time. Every sortable table, Monitor
included, announces each sort change politely. Every drag has a click
alternative: a tab menu (right-click or Shift+F10) moves a tab left or
right, a terminal or file pane's actions menu has "Move into" another tab, and
"Reset pane sizes" evens out a tab's splits. The file tree is a
multi-select tree (`aria-multiselectable`) with Home, End, type-ahead,
Shift+Arrow to extend the selection and Ctrl+Space to toggle a row. The
editor's text box is named after its file and the Ctrl+M way out of it
(Ctrl+Shift+M on macOS).

Added by Epic 39: when the focused file-tree row disappears, the Tab stop
moves to its next sibling, else the row above it, else its folder, and the
focus moves with it if the tree held it. The extraction toast's bar is a
native progress element that carries its figure in `aria-valuetext`, inside a
region with live announcements off, so the toast does not read every tick.
The search, Compare with and CSV controls report state to screen readers (the
option toggles with `aria-pressed`, the pattern error as the field's own
error, one always-mounted polite status region for the slow recovery read and, in the recovery point dialog, one polite region for the list's wait,
visible muted "Column N" names for blank CSV headers, sortable headers as buttons with `aria-sort`).

Voice input in a terminal or an open file is a deliberate exception to the click alternative
for held actions. The microphone button and Alt+Shift+M listen only while held
(pointer, Space or Enter on the button, or the shortcut), and there is no
click-to-latch mode. The product owner chose this so the microphone is never
left open by accident (ADR 0055). A click that cannot be held (keyboard or
screen reader click) says in the status region how to hold.
The app header and the Course page work down to 320 px.

Added by Epic 53: a field with a unit (`TextField`'s `unit`, or `UnitInput` in `packages/ui`) puts the unit in a span with an id that comes first in the field's `aria-describedby`, not `aria-hidden`, so a screen reader reads "Disconnect grace, edit text, minutes"; ids the caller passes follow it. On the Settings tab (section 20.1), a language that is "Coming later" is a checkbox with `aria-disabled` that stays in the tab order, cannot be ticked, is drawn muted, and says in its description that its language server is not installed yet. The "Leave without saving?" dialog is a `ConfirmDialog` that names sections and counts and never values. The estimate's headline is the only live `output`, read politely as the boxes change; the table is not announced. While the Health read is pending the student counts show a skeleton, not "not known". A section's Save with nothing to save stays focusable with `aria-disabled`, described by the footer's "No unsaved changes." line. A failed read is announced once.

Added by Epic 54: `ConfirmDialog` takes `cancelDisabled` and `cancelDisabledReason`, which mirror `disabled` and `disabledReason` on the confirm button. While `cancelDisabled`, Cancel is `aria-disabled` and stays focusable, its reason is its description in the always-mounted status region so it is announced, and neither a click nor Escape closes the dialog. The Backups delete confirm uses them while deletes run, with "Wait for the deletes to finish". A bulk button's label names its scope: **Delete N selected…** when every tick is in its own list, and **Delete N selected on this tab…** when the ticks span more than one list, the visible text being the accessible name. A polite "N selected" region holds its value while the confirm is open, so a partial failure is announced once, by the alert, and the failure list is cleared when a try starts so a repeated failure is new text. After a full success focus goes to the list's heading; after a partial failure and Cancel it returns to the button.

Added by Epic 56 (ADR 0068): an agent's state is shown by a shape as well as a colour (an open ring for working, a triangle for needs input, a check for finished), and it is in the tab's and the project row's accessible name ("needs input, unread"), so it does not rest on colour alone. A bare F8 passes through the terminal, so the toast shortcut reaches the newest notification from inside a terminal; a shifted or modified F8 still goes to the shell. Tab then reaches the toast's buttons, such as "Open project". Answering the desktop notification offer, or choosing "Open project", moves focus to the work area's selected tab. In Settings > Preferences, the Desktop notifications radios save only their own value and never open the browser prompt; "Allow in this browser" asks, focus then moves to the checked radio, the outcome is announced in an always-mounted polite region, and a blocked browser is explained in the group's description. The dialog reads the permission again when the window regains focus. The meter in the status bar is a button that opens a native popover, which Escape closes. Every drag has a click alternative here too: dragging a file onto a terminal types a path, and "Copy path" in the file's menu (right-click or Shift+F10) copies the same text to paste.

Added by Epic 48 (ADR 0063): live help changes are announced in polite status regions: the student's bar announces start, typing on and off and the end with its reason, and the instructor's mode line announces a mode change. In the instructor's terminal Tab leaves a view-only terminal and Alt+Shift+Q leaves in either mode, with a visible hint; its scroll box is a named, focusable region. When a layout loaded from another browser removes the focused pane, focus moves to the work area and "The layout changed in another browser." is announced, again on each repeat.

Added by Epic 58: the chat tab follows the same rules. A card never takes the keyboard from the composer, so Enter cannot grant a permission by accident; opening a chat as the focused pane focuses its message box. Focus rings are inset and not clipped. "Other" checks its radio, each option is described by its own preview, Enter in a note adds a line and Ctrl+Enter or the button goes on, and focus moves after an attachment is removed. A polite status region announces attachments, the bypass warning and a refused change; Send uses `aria-disabled` with a reason, including while the box holds nothing to send ("Type a message or attach a file first."); the connection notice has an explicit `aria-live`, and "1 more request is waiting" is announced. Pickers have visible labels and `line-strong` borders, and show the requested value while the host confirms. The pickers sit in a "Chat options" panel, a fieldset with that legend, closed by default behind a button named "Chat options" that shows a short summary ("Claude · Medium · Ask") and carries `aria-expanded`; Escape inside the panel or a press outside it closes it (a picker's open menu closes first), and `/model` or `/effort` opens it. Each picker menu opens with a visible heading. Alt+Shift+Q leaves a chat. A running, failed or stopped tool's state is a glyph as well as a word; a finished tool shows no state, since its past-tense verb says it. "Jump to latest" is an icon button with that name, and while it shows a dot it is also described as "Something new arrived below".

Added by Epic 58.1: a question card shows one question at a time. Focus starts on the chosen option, or the first, and moves only with the student's own Next, Skip or pager action; arrow keys move between options, checkboxes included; Next and Submit stay focusable with `aria-disabled` and a reason until the question is answered or skipped; a polite region reads "Question 2 of 3" and the question. No focus move in the chat scrolls anything but the chat's own log or card body, and the chat and its pane clip their overflow, so the workspace page never scrolls.

Added by Epic 59: the left pane's agent rows are a list of links named "Agents in <project>", with one `aria-expanded` disclosure per project. The state is part of each link's name, the full agent name is in it even where the visible name is cut at two lines (keyboard focus shows it whole), the link of the agent on show carries `aria-current="page"`, and the ticking time is hidden from assistive technology. The composer is a `combobox` while its `/` or `@` list can show, with `aria-expanded`, `aria-controls` and `aria-activedescendant`; the list is a `listbox`, the editor keeps focus and the keys, and a polite status gives the result count. Deny's reason field is labelled, Enter sends it and Escape returns focus to Deny; digits are ordinary text while it is open. A `!` command is a named group with its output in a focusable, named region, and its end is announced ("Command finished", "Command failed with exit code N"). Shell mode is shown by a label and the type, not colour alone, and is said once. Syntax colours meet 4.5:1 on their backgrounds in both themes, and the language is named in text. The read-aloud switch and speaker button are native controls in the Tab order, and stopping speech never needs a timed action. The context meter is a `Meter` named "Context"; the context and cache readouts hide their ticking digits from assistive technology and announce only the cache going cold and context crossing 75 and then 90 percent, once each (the figures "34.2k / 1M" are hidden; the meter's value reads "about 34 thousand of 1 million tokens"); the "files changed" line is a native disclosure whose counts are spelled out. A status-bar plan figure's name starts with its visible text.

Added by Epic 62: on a narrow screen the pane bar's drawer buttons are named "Show projects" and "Show files", so a control and the region it opens never share a name; the visible words stay "Projects" and "Files". Icon-only controls such as the Checks pencil ("Edit checks") have a tooltip that opens on hover and on focus. A Git letter, a folder's dot and a file-type icon carry words for screen readers and on hover, and the letter, not its colour, says the kind; they keep 4.5:1 on the pane, hovered, selected and conflict rows in both themes. Monitor's rows are 26 px with 24 px buttons, and a figure near its limit also carries the alert icon (decorative; the words stay). A pane's zoom button or zoom key announces the new zoom in a polite status ("Terminal 1 zoom 130%"); the wheel and a pinch say nothing. The subagent panel is a card floating over the chat's log, inset from the pane's edges so it never covers the pane's focus ring. It takes the keyboard on its heading as it opens; Escape or its close button closes it and returns the keyboard to what opened it. While it is open, the log behind it is dimmed and inert. In a split, the pane that holds the keyboard, whether a terminal, a chat or a file, wears a focus ring of even width on all four sides at any zoom, in the colour of its own scheme (a chat uses the page's focus colour); a pane alone in its tab, and the side panes, show none. The "Read replies aloud" switch keeps its role and name in the Chat options heading row, ahead of the fields in the Tab order. A polite status says whether the subagent is working or finished.

Added by Epic 63: a terminal's question card takes the keyboard only when focus is in that pane's terminal or nowhere, never from another pane or from a hidden tab; when it goes away while it holds focus, focus returns to the terminal. The "Answered in the terminal or timed out" notice is a polite live status that stays until it is closed with its labelled **Dismiss notice** button, which sits outside the status region, or a new question replaces it; closing it while it holds focus returns focus to the terminal. A decision line in the chat is words ("Allowed", "Denied"), not colour alone, in muted ink at 4.5:1. A file-type icon keeps 3:1 against plain, hovered, focused and selected rows in both themes.

Added by Epic 75 (ADR 0084, section 14.6): pick mode in the preview can be driven from the keyboard. The pick button reports its state with `aria-pressed`. When two open agents are of one kind, the pick menu numbers them. Pick mode starts at the application's focused element. Up moves to the parent element, Down to its first child, Left and Right to its siblings, Enter picks, and Escape leaves pick mode, from the Portikus page or the wrapper page; Escape returns focus to the pick button. The highlighted element's label is read through the preview's polite status region, throttled so a fast walk through the page does not flood it. After a pick, focus moves into the agent that got it, and "Picked element sent to <agent>" is announced.

Added by Epic 77: a menu given a label is named by that label, not by its trigger button, so the pick menu reads "Send the picked element to". A menu with no label is still named by its button. A dialog opened from a menu item returns focus to that menu's trigger.

Added by Epic 75: in a chat's side conversation (section 10.2), a reconnect makes the host replay the side conversation, and the browser empties and rebuilds its message list. If focus was on a control inside a side answer when that happens, it falls back to the side composer, or to Stop while a question is running, and never to the page body.

Added by Epic 78: the Dex password field has a show-or-hide button inside its right end. It is a real button of at least 44 by 44 pixels, named "Show password" or "Hide password" to match the field, and the field starts hidden on every load and is hidden again before the form is sent.

Added by Epic 82: text sizes come from the design's type scale (DESIGN.md),
which Tailwind uses as its own: `text-xs`, `text-sm`, `text-md`, `text-lg`,
`text-xl` and `text-2xl` are 12, 13, 14, 16, 20 and 24 px, each with the
design's line height (16, 18, 20, 24, 28 and 32 px). A stylesheet uses the
`--text-*` tokens. A hard-coded `text-[Npx]` class or a raw pixel `font-size`
appears only for a size that is not on the scale.

Added by Epic 82: after Escape closes a submenu, the pointer resting on its
trigger does not reopen it. The submenu opens again when the pointer leaves the
trigger and returns, or from the keyboard, and a second Escape closes the
parent menu.

Added by Epic 91 (#2539): the admin search box's `/` shortcut is a single
printable character, so it follows WCAG 2.1.4 (Character Key Shortcuts) by
working only while keyboard focus is inside the admin page's own content or
its rail. With focus on the page body, the header's other controls or the
browser's own controls, `/` is left to the browser, so speech input that
produces a "/" or Firefox's Quick Find is never taken over. It is never a
shortcut in a text field, text area, select or editor, with Ctrl, Alt or
Command held, or while a dialog (`role="dialog"` or `"alertdialog"`) or a
menu is open. The box itself is always visible and reached by Tab, so
nothing depends on the key, and it carries `aria-keyshortcuts="/"`. Escape
on an empty box returns focus to where `/` found it, and leaves it in the
box when Tab or a click brought it there, so focus is never dropped to the
page.

### 25.9 Browser support

P0 should support current versions of:

- Chrome/Chromium;
- Edge;
- Firefox.

Safari support is desirable but may be P1 if terminal/editor behavior differs materially.

### 25.10 Privacy

Collect only operationally necessary user information.

Do not record coding-agent prompts, terminal command history, or project source centrally unless a specific feature requires it and users are informed.

Institutional deployments must be able to define data-retention policy.

Added by the 2026-12 security review (#2474, ADRs 0055, 0057, 0071 and 0081): an administrator sets how many months student data is kept after a student's last course closes (section 5.2) or they leave it; the default is 24. A daily worker job finds students past that point who are in no open course, hold no staff role and have no administrator hold, emails them 30 days ahead with a link to the download-only view (section 5.2), then deletes their account, workspace (its volumes, kept home folders and recovery points), shares, notifications and usage counts, and records the deletion in the audit log. A student who joins a new course in between is not deleted. Changing the setting moves the dates without deleting anyone early: a shorter setting starts a fresh 30-day notice and never deletes at once. Deleted data leaves in-app backups as those expire, and whole-server backups follow the operator's own retention. Help states the schedule.

How this is built (#2474). Migration 0081 adds `settings.student_retention_months` (1 to 120, default 24), `users.retention_hold` and `users.retention_warned_at`. A student's clock starts at the latest `closed_at` of their courses or the latest removal from one; a student with any membership in an open course, any instructor membership, a staff role, a hold, or no LMS membership or removal at all (a local account) is never selected. The due date is the clock start plus the setting. The daily job emails a student once their due date is within 30 days, through the account email switch and SMTP server (section 5.3), naming the deletion date (30 days on, by the database's clock, which the deletion also uses) and linking to `/course-closed`, and leaves an in-app notification. A run that warns anyone also tells administrators once, with the number of students warned and the earliest date, never names. The warning counts only when the mail server accepted the email, the database recorded it, and it was sent after the clock started and no earlier than 30 days before the current due date, so raising the setting voids it and a fresh warning goes out about 30 days before the new date: with account email off, no SMTP server, no address, no site address or a refused send, nothing is recorded, the student is never deleted, and the job tries again the next day. A student is deleted only when their warning is at least 30 days old and they are still past due on the current setting, so on upgrade every student starts unwarned and nobody is deleted until 30 days after their first email. Joining an open course clears the warning, and setting a hold drops it, so a later deletion needs a fresh notice. The worker stops the workspace and deletes it through the controller (`DELETE /instances/:name`: the instance, its home, Docker, recovery and import volumes with their snapshots, and its kept homes), then, with the account locked, the settings row held against a change of the period, and the student's course rows key-share-locked (so a course reopen or a membership removal waits for the purge to commit and the purge completes, while a launch's course upsert, which changes no key column, is not held up; migrations 0086 and 0087), since before the controller call, and with the transaction's idle timeout raised to cover the stop timeout, the controller's 300-second delete allowance and a margin, deletes the account and every row that names it in one transaction and writes one `account.retention_delete` audit row carrying only the user id; a controller failure leaves the rows for the next day. Audit rows that name the student stay under the audit log's own 365-day retention. The worker's database role reads no course table and writes no user row: it selects, warns and deletes through database functions that run as the tables' owner and check the rule again themselves, with the database's own clock. `GET /admin/settings` carries `studentRetentionMonths` and `retentionUnwarnedCount` (due students with no warning yet); changing the period needs a recent second-factor proof (section 5.3) and is audited `settings.student_retention_updated`. `PUT /admin/users/:id/retention-hold` with `{ hold }` sets or clears the hold, audited `user.retention_hold_updated`, and the admin user list carries `retentionHold`. The deletion does not touch `lti_roster_members`: those rows mirror the LMS roster by course and LMS subject, are not linked to users and are replaced at the next roster sync, so a closed course keeps the roster rows of a student whose account retention deleted until its roster is next replaced.

Added by the 2026-12 security review (#2467): the share dialog tells the student that instructors will see every file, Git change and check output in the project (section 5.2). Added by the 2026-12 security review (#2469): secret-looking values are replaced with a marker before tool results, log text and alert details reach the AI provider (section 20.5).

Voice input uses the browser's own speech recognition, in terminals and in editable text files. In a file, the microphone sits in the file header and Alt+Shift+M held in the editor does the same. Each final phrase is inserted at the cursor, replacing any selection, as one undo step, and marks the file unsaved as typing does. It gets one leading space when the character before it is not whitespace and not the start of a line. A Markdown tab dictates into the editor side. There is no microphone on images, view-only files, the CSV table, the SVG picture, the diff or conflict view. Errors also show as a visible line under the file header. The audio goes to the browser vendor's service (Google for Chrome, Microsoft for Edge, Apple for Safari), not to Portikus. Portikus sends nothing to its server and logs nothing, and types only final phrases with every control character removed, so dictation never presses Enter. Errors and hints show on the pane and in a polite status region. A browser without the API, or whose service fails with a network error (Brave), shows no microphone and says so (ADR 0055). An administrator switch on the Settings tab (`settings.voice_input_enabled`, migration 0047, on by default) hides the microphone everywhere, with no message, and the student Settings dialog says the administrator turned voice input off. It is a site default enforced in the browser, not a control: it reads as off until the settings load. Changed by the 2026-12 security review (#2474): voice input is on by default, and each student still chooses through their browser's microphone permission; the browser cannot know the switch when the settings first fail to load, so a failed first load hides voice input, whether or not the administrator left it on. Changed by the 2026-12-14 security review (#3163): the switch is read at page load and when the window regains focus, so when a later read reports voice off, the microphone is hidden and any dictation in progress stops at once, and a phrase the browser delivers after that is not typed. A later read that fails keeps the last answer the page had, on or off, until the next good read.

Added by Epic 42 (ADR 0057): coding-agent usage is collected as counts
only: sessions, input, output and cache tokens, Claude Code's estimated
API cost, and lines added and removed, per user, UTC day, agent and
model. Never a prompt, a response, a file name or code. Instructors see
totals for their course members and administrators see everyone. Students
are told in Help. Added by Epic 56 (ADR 0068): a student sees their own
counts for the current UTC day in the status bar, when their agent reports
no plan limit (a student with an API key); a student whose agent reports a
plan limit sees that limit instead. There is still no student history
view, and instructors and administrators do not see the plan limits. The counts come from the
student's own agents and can be forged, so they are for reporting, never
enforcement. The worker stores only real days from 40 days back to one
day ahead and at most 48 boot ids per user per day. They are kept 365
days.

Added by Epic 54: rows in `audit_events` older than 365 days are deleted by a daily worker sweep, one window for every action type, with no setting and no export. The sweep deletes in batches through the database function of section 24.9 and logs only the count (STACK.md section 15). Nightly database backups still hold older rows until they age out.

Added by Epic 91: an administrator can now export the audit trail and pause the sweep (sections 20.1 and 24.11). While the audit retention hold is on, no audit row is deleted, however old; turning it off resumes deletion at the next daily run.

Added by Epic 58: images pasted, dropped or attached to a chat are saved under `.portikus/pastes/<stamp>/` and sent as project-relative paths. The browser first redraws a picture over 2000 pixels on its long side or over 5 MiB (WebP, JPEG where WebP cannot be written, PNG when smaller; never enlarged; other files untouched). No prompt, reply, file or image is logged or stored by the platform.

Added by Epic 59 (ADR 0071): reading a reply aloud uses the browser's `speechSynthesis`; Portikus never receives or keeps the text and logs none of it. Portikus prefers a voice on the student's device. A browser that has only an online voice for the language (Chrome's Google voices, for example) sends the reply text to the browser's maker; Help says so. Code blocks are read as "code block". The pasted text an Insert as text button puts in the box is held in memory only (ADR 0012). A `!` command and its output are never logged (ADR 0073). The subagent hook sends no prompt or reply (ADR 0070). Added by Epic 80: every spoken chunk sets the utterance's volume (the saved percentage divided by 100) and rate (the saved speed) from the student's settings, read when the reply starts.

## 26. Control-plane data model

The exact schema is implementation-defined, but the platform must represent at least:

### User

- stable platform user ID;
- identity-provider subject;
- display information needed by UI/admin;
- role(s);
- authorization state.

### Workspace

- workspace ID;
- owner user ID;
- Incus instance identifier;
- lifecycle state;
- image version;
- quota configuration;
- creation/update timestamps;
- last active connection timestamp;
- shutdown deadline if scheduled.

### Project

- project ID;
- workspace ID;
- slug;
- display name;
- path;
- state: active/archived;
- creation source;
- saved layout.

### Terminal metadata

- terminal ID;
- project ID;
- type: shell/Claude/Codex/etc.;
- display name;
- last working directory;
- layout position;
- runtime attachment state.

### Agent session metadata

- agent session ID;
- project ID;
- terminal ID where applicable;
- agent type;
- start/end timestamps;
- baseline/recovery reference used for session-change review;
- runtime state where safely detectable.

### Check result metadata

- project ID;
- check identifier/name;
- command definition reference;
- start/end timestamps;
- result: running/passed/failed/error;
- terminal/session reference for output.

As built (Epic 67): finished runs are stored in `check_runs` with the project, check id, start and end times, result, exit code and the last 64 KiB of output, the newest 20 per check (§18.1). A project keeps at most 640 stored runs in all (20 for each of the 32 checks a project may define), the oldest deleted first, because the agent is the student's to control and could report runs under any number of made-up check ids (§24.1). A history read asks the agent only for that check's runs that ended since the newest one stored.

### Preview metadata

- project ID;
- workspace ID;
- port;
- display name;
- saved tab state.

### Recovery point

- project ID;
- timestamp;
- storage location;
- size;
- trigger/reason;
- retention/expiry metadata.

### Audit event

- actor;
- target;
- action;
- timestamp;
- result;
- safe metadata;
- via (Epics 68 and 69): `session`, `api_key` or `assistant`, empty for rows written outside a request;
- API key id (Epic 68): the key that made the request, with no foreign key, like `actor`;
- request ID (the 2026-12 security review, #2508): the ID that also appears on the request's journal log lines, empty for rows written outside a request.

### Added by Epic 14.3

Migration `0020_resource_guard` (sections 5.1, 6.4 and 19.4):

- `settings` gains `cpu_guard_threshold_percent` (default 80, 1 to 100), `memory_guard_threshold_percent` (default 90, 1 to 100), `guard_window_minutes` (default 30, 5 to 240), `cpu_throttle_share_percent` (default 25, 5 to 100), `idle_stop_minutes` (default 60, 0 or 10 to 1440), each range a check constraint; `acceptable_use_text` (null for the built-in default) and `acceptable_use_version` (default 1).
- `workspaces` gains `guard_config` (jsonb overrides), `cpu_throttle` and `memory_flag` (jsonb, null when clear), `last_activity_at` and `idle_stop_at`. On upgrade, every workspace whose owner has a grace-period override of 0 gets `{"idleStopMinutes": 0}`, so it keeps running as before, and every workspace not stopped gets `last_activity_at` set to the migration time.
- `users` gains `acceptable_use_version` (null for never) and `acceptable_use_accepted_at`.
- A new table, `workspace_usage_samples`: `id`, `workspace_id` (cascades on delete), `observed_at`, `cpu_usage_ns`, `boot_marker` (nullable), `cpu_limit`, `memory_bytes`, `memory_limit_bytes`, indexed on `(workspace_id, observed_at)`.

Migration `0021_notifications` (section 8.5, ADR 0033): a new table, `notifications`: `id`, `user_id` (cascades on delete), `tone` (`neutral`, `success`, `warning` or `danger`), `title`, `body`, `created_at`, `read_at` (null while unread), indexed on `(user_id, created_at desc)`.

Migration `0023_guard_idle_lift` (section 19.4, Epic 21): `settings` gains `cpu_idle_lift_minutes` (default 5, 1 to 60) and `cpu_idle_lift_percent` (default 10, 0 to 100), each range a check constraint.

Migration `0024_process_snapshots` (section 20.1, Epic 21, ADR 0037): a new table, `workspace_process_snapshots`: `workspace_id` (primary key, cascades on delete), `requested_at`, `taken_at` (null until served), `processes` (jsonb rows with short names only, never command lines) and `error` (a code).

### Added by Epic 24

- `0025_egress` (section 23.6): `settings` gains `egress_mode` (`open` or `allow-list`, default `open`), `egress_presets`, `egress_ports` (default 22, 80, 443), `egress_version`, `egress_applied_version`, `egress_applied_at` and `egress_apply_error`. New tables `egress_entries` (`kind` `host` or `range`, unique `value`, `label`, `created_by`) and `egress_blocked_names` (day, name, source `dns` or `tls`, count), which has no workspace, user or address column.
- `0026_backups` (section 24.9): `backup_requests` (kind, args, state `pending`, `claimed`, `done` or `failed`, who and when, error, result, and `workspace_id` for restores), with at most one pending or claimed `backup`; `backup_status`, one row holding the host's last report and the worker's list of snapshots and kept homes. `workspaces.pending_operation` accepts `replace-home`, with `pending_operation_args`, and recovery points accept the reason `before-replace-home`.
- `0027_workspace_limits` (section 19.4): `workspaces.limits_config` and `limits_applied` (jsonb, nullable).
- `0028_throttle_hold` (section 19.4): `settings.cpu_throttle_hold_after` (default 3, 0 to 10) and `cpu_throttle_hold_hours` (default 24, 1 to 168); `workspaces.cpu_throttle_recent`; `cpu_throttle` may carry `held`.
- `0029_package_survey` (section 22.3): `package_survey_days` (day, workspaces surveyed) and `package_survey_counts` (day, package, workspaces); `workspaces.package_surveyed_on`. No table holds both a workspace and a package name.
- `0030_egress_blocked_sites` (section 23.6): `egress_blocked_entries` (unique `value`, `label`, `created_by`), created empty.
- `0041_lti_roster_and_deep_linking` (ADR 0058): `lti_contexts` gains `platform_client_id`, `nrps_url`, `roster_synced_at` (the last attempt) and `roster_sync_result`; new tables `lti_roster_members` (course, subject, display name, role; no email), `lti_deep_link_requests` (single use, ten minutes) and `lti_starter_launches` (bound to a user, thirty minutes, exactly one of template and repository).
- `0042_project_shares` (ADR 0057): `project_shares` (at most one open share per project) and `project_share_views` (first and last view per instructor).
- `0043_agent_usage_days` (ADR 0057): `agent_usage_days`, counts per user, boot id, day, agent and model, with no content column.
- `0048_live_help` (ADR 0063): `live_help_sessions` (workspace, project, helper, course, typing, start, end limit, ended time and `end_reason`; at most one open session per workspace); `live_help_session_id` on `preview_grants` and `preview_sessions`; `projects.layout_version`.
- `0049_account_email` (section 5.3, ADR 0064): `account_email_tokens` (`id`, `user_id` cascading on delete, `purpose` `reset` or `invite`, unique `token_hash`, `created_by`, `created_at`, `expires_at`, `used_at`, `revoked_at`), granted to the API's role only; `settings.account_email_enabled` (default false).
- `0050_course_profile` (sections 8.7 and 13.6, ADR 0066): `lti_contexts.profile`, text with a check constraint (`agentic` or `traditional`, default `agentic`); `settings.code_help_enabled` (default true). Migration 0051 replaced that column.
- `0051_code_help_languages` (sections 13.6 and 20.1, ADR 0067): `settings.code_help_languages`, `text[]`, not null, default `{python,typescript}`, with no check constraint, so a language added later needs no migration. It replaces `code_help_enabled`: a site with code help off becomes `{}` and one with it on becomes both languages. The down migration restores the boolean as true when any language is on.

- `0052_terminal_kind` (Epic 58, ADR 0069): `terminals.kind`, text with a check constraint (`terminal` or `chat`, default `terminal`), so existing rows read as terminals. Nothing about a chat's content is stored.
- `0054_alert_state` (Epic 58.2, sections 24.4 and 24.13): `settings.alert_reboot_raised`, `alert_signin_raised` and `alert_root_fs_raised`, boolean, not null, default false, so a raised administrator alert is not announced again after a worker restart.
- `0082_alert_incus` (section 24.4): `settings.alert_incus_raised`, boolean, not null, default false, so a raised newer-Incus alert is not announced again after a worker restart.

### Added by Epic 68

- `0058_api_keys` (sections 20.4, 24.8 and 24.13, ADR 0078): `api_keys` with `id`, `user_id` (cascades on delete), `name` (1 to 100 characters), unique `token_hash` (the SHA-256, never the secret), `display_prefix`, `scope` (`read`, `write` or `destructive`, default `read`, one ordered level), `period_days` (null for never), `created_at`, `expires_at` (null for never), `last_used_at`, `revoked_at`, `revoked_by` (set null on delete) and `expiry_reminded_for` (the expiry a reminder was sent for). The worker may read the table and update only `expiry_reminded_for`.
- `0059_audit_arrival` (sections 20.4 and 24.11): `audit_events.via` (`session` or `api_key`, nullable) and `audit_events.api_key_id` (nullable, no foreign key).

### Added by Epic 69

- `0060_audit_via_assistant` (sections 20.5 and 24.11): `audit_events.via` also allows `assistant`.
- `0061_ai_settings` (sections 20.5 and 24.8): one row (`id` is always 1) with the on switch, provider kind, base address, model, the sealed key and its last four characters, the monthly token cap (default 5,000,000), the per-conversation budget (default 200,000), the accepted notice version, who accepted it and when, and the price source addresses.
- `0062_assistant_conversations` (sections 20.5 and 24.1): `assistant_conversations` (owner, optional course and context, a read-only flag, the title, tokens used, created and last-active times; deleted with its owner), `assistant_events` (the chat's wire events in order, with a sequence number for each conversation) and `assistant_approvals` (one row for each card: the operation, the checked input, the risk, the confirmation text and a status of `pending`, `approved`, `denied` or `expired`).
- `0063_ai_usage_days` (section 20.5): token counts only, for each day, person, purpose (`assistant` or `pricing`) and model.
- `0064_model_prices` (section 20.5): `model_prices` (one row for each provider and model), `price_runs` and `price_proposals`.

### Added by Epic 70

- `0065_model_output_price` (section 20.5): `model_prices` and `price_proposals` gain `output_price_per_million` (above 0, at most 10,000), empty on rows saved before it; a row without it gives no dollar estimate.
- `0066_alert_triage` (section 20.5): `notifications` gains `triage` (1 to 2,000 characters) and `triaged_at`; `ai_settings` gains `triage_enabled` (default false), `triage_daily_limit` (0 to 100, default 5) and `triage_forward` (default false); `ai_usage_days.purpose` also allows `triage`.
- `0067_weekly_digest` (section 20.5): `settings.digest_sent_at`, null until the first weekly summary goes out.

### Added by Epic 83

- `0068_session_lifecycle` (section 5.3): `sessions.last_seen_at` for the idle limit, and the foreign keys from `preview_grants`, `preview_sessions` and `account_link_intents` cascade on update, so a session's rows follow its new ID.
- `0069_destructive_key_expiry` (section 20.4): data only; a destructive key with no period or one longer than 30 days gets a 30-day period and expires at most 30 days after the upgrade.
- `0070_upstream_issuer` (sections 5.1 and 24.13): `users.upstream_issuer`, null until the account's next sign-in records it.
- `0071_audit_request_id` (section 24.11): `audit_events.request_id`.
- `0072_account_email_sent_at` (section 5.3): `account_email_tokens.sent_at`, empty while a link's mail is still being sent; existing links that were sent are marked sent at creation.

### Added by the 2026-12 security review

- LMS courses (#2410, section 5.1): `lti_contexts` stays unique on the platform issuer and the context ID, because a site holds at most one registration for each issuer.

### Added by Epic 86

- `0073_lti_login_target` (section 5.1): `lti_login_states` gains `target_link_uri` and `deployment_id`, both nullable text, which the launch compares with the signed claims.
- `0074_share_course` (section 5.2, ADR 0057): `project_shares.course_id` (references `lti_contexts`, deleted with the course) and a partial index `project_shares_open_course` on open shares by course. The backfill gives each share the owner's membership, or a linked course account's, with the newest `last_launch_at` (tie: the lowest course id), and ends an open share whose owner has no course.
- `0075_course_close` (section 5.2): `lti_contexts` gains `closed_at`, `closed_by` (references users, set null on delete) and `roster_failed_days` (smallint, default 0); new table `lti_membership_removals` (course, user, `removed_at`, `removed_by` set null on delete), keyed on course and user and deleted with either.
- `0076_share_course_required` (section 5.2): ends any open share still without a course, then adds the check `project_shares_open_has_course` (an open share has a course).
- `0077_roster_daily_at` (section 5.2): `lti_contexts.roster_daily_at`, the daily roster job's last attempt, which only that job sets.
- `0078_assistant_approval_session` (section 20.5): `assistant_approvals.session_id`, the session an approval is bound to, and expires every card still pending, writing the same events as the sweep.

### Added by Epic 88

- `0079_project_missing_since` (section 7.6): `projects.missing_since`, a nullable timestamp for when a listing first found the row's directory gone, cleared when it returns. Every existing row starts with none, so nothing is deleted on upgrade.

### Added by Epic 89

- `0080_restore_notice` (section 24.9): the settings row's restore notice, `restore_id`, `restore_backup_date`, `restored_at`, `restore_dismissed_at` and `restore_dismissed_by`, all null until a restore marker is copied.
- `0081_student_retention` (sections 24.9 and 25.10): `settings.student_retention_months` (1 to 120, default 24), `users.retention_hold` and `users.retention_warned_at`, and the database functions the worker uses to select, warn and delete a student.
- `0082_alert_incus` (section 24.4) is listed with the alert-state columns above.

### Added by Epic 91

- `0083_agent_provider_keys` (sections 10.6 and 24.8): `agent_provider_keys`, one row for each person and provider (`anthropic` or `openai`): `user_id` (cascades on delete), `key_sealed`, `key_hint` (the last four characters), `issued_at` and `issued_by` (set null on delete). A revoke deletes the row, so there is no revoked column. The worker has no grants on it.
- `0084_incident_settings` (sections 5.1 and 24.11): `settings.audit_retention_hold` and `settings.staff_only`, boolean, not null, default false.
- `0085_workspace_process_stops` (sections 20.1 and 24.11, ADR 0087): `workspace_process_stops`, an administrator's request to stop or kill one process: `workspace_id` (cascades on delete), `pid`, `start_ticks`, `signal` (`SIGTERM` or `SIGKILL`), `requested_by`, `requested_at`, and `outcome` with `done_at`, which are set together, once, by the worker. `outcome` is a fixed set and holds no text from the workspace.

### Added by Epic 92

- `0086_retention_claim_courses` (sections 24.9 and 25.10): replaces `retention_claim_student` so the claim also share-locks the student's course rows.
- `0087_retention_claim_key_share` (section 24.9): replaces `retention_claim_student` so the course-row lock is a key-share lock, which a launch's course upsert does not wait on.

### Added by Epic 93

- `0090_alert_kept_forwarded` (section 20.3): `settings.alert_kept_forwarded_at`, timestamptz, not null, default `now()`. It was the time of the newest kept administrator alert the worker had sent; since 0091 nothing reads it, and the worker has no grant on it.
- `0091_kept_alert_forwarded_mark` (section 20.3): `notifications.forwarded_to_operator_at`, timestamptz, null: when the worker was done sending a kept administrator alert off the site. Kept rows already in the table get the upgrade's time, so no older kept alert is sent again. The worker has an update grant on this column only.
- `0094_network_usage` (sections 19.4, 20.1 and 23.6, ADR 0089): a single `networkMbit` in `workspaces.limits_config` and `limits_applied` becomes `networkUpMbit` and `networkDownMbit` with the same value; `workspace_usage_samples` gains nullable `rx_bytes` and `tx_bytes` (bigint); `workspaces` gains `network_throttle` (jsonb, null); `settings` gains the network guard columns (`network_guard_enabled`, `network_guard_window_minutes`, `network_guard_up_threshold_mbit`, `network_guard_down_threshold_mbit`, `network_throttle_up_mbit`, `network_throttle_down_mbit`, `network_guard_lift_minutes`, with range checks and a check that each rate is below its threshold) and the site limits (`workspace_cpu`, `workspace_memory_mib`, `workspace_processes`, `workspace_network_up_mbit`, `workspace_network_down_mbit`, `workspace_home_gib`, `workspace_docker_gib`, with the per-workspace bounds). Its down step drops the columns and keeps the download cap as the single one.
- `0095_last_network_lift_at` (sections 23.6 and 24.9, ADR 0089): adds `last_network_lift_at(workspace uuid, direction text)`, a `SECURITY DEFINER` function with a pinned `search_path`, closed to PUBLIC, that returns when a direction's network throttle was last lifted (a lift naming directions lifted only those; one naming none lifted both). `worker-grants.sql` grants it to `portikus-worker`, so the worker reads no audit row's target or metadata. Its down step drops the function.
- `0096_profile_network_caps` (sections 23.6 and 24.4, ADR 0089): `settings` gains `profile_network_caps` (jsonb, null): the upload and download caps of the profile's `eth0` that the worker last saw. The limits sync sends every workspace's limits again only when the profile's caps differ from these (null on the first tick after the upgrade), so a worker restart never rewrites an `eth0` before the start's isolation check. `worker-grants.sql` grants the worker `UPDATE` on this one column. Its down step drops the column.
- `0092_reapply_workspace_limits` (sections 19.4 and 24.4): no schema change. It sets `workspaces.limits_applied` to null wherever `limits_config` is set, so the worker applies every workspace's limits again and a bandwidth cap's own network device is copied afresh from the current profile. Its down step does nothing.

## 27. API principles

The UI should communicate with the platform through documented APIs.

Requirements:

- authorization enforced server-side;
- no client-side-only access control;
- stable resource identifiers;
- idempotency for lifecycle operations where practical;
- explicit asynchronous operation states for slow actions;
- structured error codes plus human-readable messages;
- WebSocket/event channel for live terminal/file/workspace events;
- API schemas suitable for code generation where practical.

Added by Epic 66 (section 10.8): the workspace agent's chat-switch errors are structured codes. `CHAT_BUSY` (409) means a reply, a card or a `!` command is running; the API shows it as 409 `BUSY`. `CHAT_SAME_AGENT` (409) means the chat already runs that agent; the API treats the switch as done. `CHAT_SWITCH_TIMEOUT` (504) means the host did not prepare the swap in time; the API shows it as 503 `AGENT_UNAVAILABLE`, "could not switch", not as busy. A second switch of the same chat while one is in progress gets 409 `BUSY` from the API.

Added by the 2026-12 security review: `TOO_MANY_RELAYS` (429) means the workspace already has four file relays streaming through the API (section 24.2). `PROJECT_LIMIT` (409) means the workspace holds its 500 project rows (section 7.6). The workspace agent sorts a failed clone, template or `git init` into `GIT_AUTH_REQUIRED`, `GIT_REPO_NOT_FOUND`, `GIT_UNREACHABLE`, `GIT_TIMED_OUT`, `GIT_OUTPUT_TOO_LARGE` or `GIT_FAILED`; these are the agent's codes, and the API answers each as `GIT_FAILED` with a fixed message for that code (sections 7.6 and 24.8). A full disk stays `STORAGE_FULL`.

Added by Epic 96: `COPY_FAILED` (500) means a project duplicate failed for a reason other than a full disk. The message is fixed, "The project could not be copied. A file or folder in it could not be read.", and names no path (the agent's codes are in `packages/contracts/src/agent.ts` and the API's in `workspace.ts`).

OpenAPI or an equivalent machine-readable schema is strongly preferred for HTTP APIs.

Added by Epic 68 (ADR 0077): the API serves an OpenAPI 3.1 document at `GET /openapi.json`. It is generated from the operation catalog (section 20.4) with Zod's own JSON Schema conversion, so it describes exactly the operations an API key may run, with each operation's name, summary, parameters, body, risk and audience, and the bearer and cookie sign-in schemes. Browser-only routes (the not-exposed list) are not described, so the document is the keys' contract and not a map of the whole API. Because the document comes from the catalog, it cannot drift from it, and the catalog's coverage test fails the build for a route that is neither exposed nor on the not-exposed list.

## 28. Error handling and user messaging

Errors should be expressed in user terms first and implementation terms second.

Example:

```text
Your workspace could not start because its storage allocation is full.
Docker is using 19.8 GB of your 20 GB Docker quota.

[ Reset Docker… ] [ Workspace details ]
```

rather than only:

```text
ENOSPC
```

Technical details should remain available for administrators and debugging.

Student-facing views show every error as a plain sentence, with a
fallback per view for an unexpected code. Admin views keep the raw error
text and code.

When a workspace fails to start and the workspace agent still reports storage figures, the error screen shows the storage meters. It offers "Reset Docker…" (the Reset Docker confirmation) as its main action only when the error is `STORAGE_FULL` and Docker storage is at the critical level, because resetting Docker when project storage is what filled up would destroy data for nothing.

While a workspace is in error, the API still serves its usage figures if the workspace agent answers. The error screen then shows the storage meters and, for `STORAGE_FULL` with Docker at the critical level, "Reset Docker…". It offers "Try again" for every error except `IMAGE_NOT_FOUND` and `INSTANCE_MISSING`, which only an administrator can fix; for `STORAGE_FULL` it follows "Reset Docker…" when that is offered, because an administrator may have grown the quota. "Workspace details" is always there, and the Workspace dialog shows the same figures while the workspace is in error (Epic 25). After a failed first request the error screen asks for usage again every 30 seconds.

To make that safe, the worker keeps an error workspace's recorded agent address current: the address Incus reports now, or none when the instance is stopped or gone. The API never calls the agent of an `INSTANCE_MISSING` workspace.

## 29. Epics and rough implementation effort

The following breakdown is intended for planning by one strong AI-assisted engineer. It is not a contractual schedule.

Some small fix batches have no entry here (Epics 8.1, 9.1, 9.2, 14.1, 15.2, 15.3, 22, 23, 37 to 39, 41 and 64); docs/STATUS.md and git history record them. Entries are in the order the epics were run, so a few numbers appear out of sequence.

### Epic 0 — Repository, architecture, and development conventions
**Estimate:** 2–3 engineer-days

Includes:

- monorepo/repository structure;
- coding standards;
- API/schema approach;
- local development setup;
- CI baseline;
- architecture decision records;
- configuration strategy.

Acceptance:

- a new engineer/agent can identify subsystem boundaries;
- lint/test/build run from documented commands;
- secrets are not committed.

### Epic 1 — Reproducible pilot infrastructure
**Estimate:** 4–6 engineer-days

Includes:

- Pop!_OS prerequisite/bootstrap automation;
- KVM/libvirt setup verification;
- Debian VM automated build;
- OS + data virtual disks;
- unattended/cloud-init boot;
- VM configuration management;
- Incus installation;
- LVM-thin storage;
- Incus network/profile/project configuration;
- reproducible destruction/recreation.

Acceptance:

- a fresh supported Pop!_OS host can create the platform VM from documented automation;
- no interactive Debian installation is required;
- infrastructure smoke tests pass.

### Epic 2 — Workspace base image and nested Docker
**Estimate:** 4–5 engineer-days

Includes:

- reproducible workspace image;
- toolchain packages;
- Claude Code/Codex installation;
- Docker inside unprivileged LXC;
- unique ID mapping;
- resource profile;
- persistent home and Docker volumes;
- workspace-agent service bootstrap.

Acceptance:

- provision workspace;
- `sudo` works inside it;
- `docker run hello-world` works;
- ordinary student root cannot access host/Incus resources.

### Epic 3 — Control-plane workspace lifecycle
**Estimate:** 3–4 engineer-days

Includes:

- Incus provider abstraction;
- provision/start/stop/restart;
- first-use provisioning;
- workspace health state;
- connection counting;
- 10-minute disconnect timer;
- graceful shutdown;
- persisted lifecycle metadata.

Acceptance:

- workspace starts on login;
- remains running during grace period;
- stops after grace period;
- reconnect cancels shutdown.

Known gaps after Epic 3, to be closed later:

- The worker sweep is serial, so one slow start delays the timers of other
  workspaces. Revisit before the 25-concurrent-workspace target in §25.2.
- There is no re-provision path after a failed create; the row stays in
  `error` and an operator has to clear it.
- OpenAPI generation from the Zod contracts (ADR 0003) was not wired up
  yet. Closed by Epic 68: see section 27.
- When the controller is unreachable the worker records an audit event, but
  the API still reported the last known state instead of marking it
  unverified. Closed by Epic 31: see section 18.3.
- Deployment copied the source tree to the VM and built it there, with no
  way to roll back. Closed by Epic 3.5.

### Epic 3.5 — Control-plane packaging as a Debian package
**Estimate:** 1–2 engineer-days
**Status:** landed.

Replaced the earlier copy-the-source-and-build deployment with the versioned
`.deb` decided in ADR 0007 (see STACK.md §22 and §30).

Includes:

- an `nfpm` configuration that packs the pnpm production build of the API,
  worker, and workspace controller into one `portikus` package;
- the package owns the service users, `/etc/portikus`,
  `/var/lib/portikus`, and the three systemd units;
- a CI job that builds the package and publishes it as a GitHub release
  when an epic branch merges into `main`, or when run by hand from `main`,
  with a version derived from the repository;
- the `portikus` Ansible role installs the newest release by default, with
  `PORTIKUS_VERSION` as the rollback override, and renders only environment
  files and secrets;
- the `node` role installs the runtime only, no pnpm or build toolchain;
- `make deploy-app` builds the package locally and installs it on the VM;
- the `portikus-api` unit runs the database migrations from its
  `ExecStartPre`, replacing `make db-migrate`. The unit rather than the
  package's `postinst`, so migrations run when the service starts and not
  when a file is unpacked;
- the `portikus` Ansible role stops creating the service users,
  `/etc/portikus`, `/var/lib/portikus`, and the systemd units, because the
  package owns them and no resource should have two owners (STACK.md §32);
- documentation of the release and rollback procedure in `infra/README.md`.

Acceptance:

- `make configure-vm` on a fresh VM installs the package and leaves the
  three units enabled, with no Node build step on the VM;
- installing the previous version rolls the control plane back;
- the Epic 3 smoke-test block passes against the packaged install;
- `.rpm` is out of scope until a non-Debian host is supported.

Deferred:

- an `.rpm` build, until a non-Debian host is supported. `nfpm` can emit one
  from the same configuration;
- an apt repository. Ansible downloads the release asset from GitHub
  instead, which is enough for one platform VM. (Delivered by Epic 15.)

### Epic 4 — Authentication and authorization
**Estimate:** 2–3 engineer-days

Includes:

- OIDC;
- student/admin roles;
- group/claim authorization mapping;
- session security;
- WebSocket authorization.

Acceptance:

- unauthorized users cannot provision or connect;
- one student cannot access another student's workspace.

### Epic 5 — Workspace agent and terminal transport
**Estimate:** 4–5 engineer-days

Includes:

- agent protocol;
- PTYs;
- tmux/session persistence during disconnect grace;
- xterm.js transport;
- multiple terminals;
- project working directories;
- file/line terminal linkification;
- localhost URL → authenticated preview linkification;
- multi-client event behavior.

Acceptance:

- terminal survives browser refresh/disconnect inside grace period;
- second authorized browser sees same workspace/session;
- common file/line references open the correct project file;
- localhost development links route through the authenticated preview gateway;
- full workspace stop ends processes cleanly.

Notes on scope. Linkification in Epic 5 is detection and routing only: a
file/line reference navigates to `/workspaces/:id/files?path=…&line=N` and a
localhost URL navigates to `/workspaces/:id/preview/PORT/`. Both routes
answered 501 until the files UI landed in Epic 7 and the preview gateway in
Epic 8, so the two link acceptance criteria above were proven in those epics
rather than here. Terminal splits and pane reordering (§9.3) move to Epic 6,
where the three-pane shell and its layout library arrive. The transport
decisions are recorded in ADR 0009.

### Epic 6 — Core three-pane UI and project management
**Estimate:** 3–4 engineer-days

Includes:

- left/center/right shell;
- terminal splits and pane reordering, moved here from Epic 5;
- project switching;
- new/clone/template;
- default Git initialization for new projects;
- Initialize Git action for non-repository projects;
- rename/duplicate/download/archive;
- discovery of repositories already present under `~/projects`;
- saved per-project layout;
- terminal clipboard handling (copy and paste in the terminal).

Acceptance:

- switching projects restores project-specific UI state;
- project filesystem paths conform to `~/projects/<slug>`.

### Epic 6.1 — Pilot feedback on terminals and projects
**Estimate:** 2–3 engineer-days

Fixes and small features from the first hands-on use of the pilot after
Epic 6, gathered on 2026-09-17. Each item lands as its own pull request into
the epic branch.

Includes:

- terminal input sent in the first moments after attach is queued, not
  dropped, and the smoke test's terminal checks no longer race the agent;
- Ctrl+V and Ctrl+Shift+V paste once (the browser's own paste no longer
  runs alongside the application's);
- the project list refreshes on its own, so a repository created from the
  shell appears without any UI action, and every project row shows its
  folder;
- the terminal title follows the shell's current directory;
- a terminal pane can be dragged onto another pane's edge to reflow the
  split, onto its centre to swap, or onto the tab bar to become its own
  tab, with a drop zone drawn while dragging;
- a terminal revived after a grace-period stop draws its prompt correctly;
- a terminal revived after a grace-period stop takes the ended terminal's
  pane rather than also appearing as a new tab, and ended terminals no
  longer return as tabs;
- the workspace dialog can start, stop and restart the workspace, and its
  rows wrap instead of scrolling sideways;
- a project can be deleted for good from its menu, behind a confirmation that
  requires typing the project's slug;
- the mouse wheel scrolls the terminal's own output, wheel up for older
  lines, behind a thin scrollbar, and still moves a full-screen program
  such as nano a line at a time;
- initializing Git in a project writes a default `.gitignore` when the
  project has none;
- the workspace image ships with the apt package lists in place and with
  `command-not-found` installed, so `sudo apt install <package>` works in a
  fresh workspace without `apt update` first, and typing a command that is
  not installed prints the package that provides it.

Acceptance:

- every user-visible item above has a Playwright case, the default
  `.gitignore` is covered by workspace-agent unit tests, and the smoke test
  passes with no failures on the pilot after the epic is deployed;
- no terminal keystroke is lost between socket open and the first prompt;
- a drag that would exceed the split depth limit leaves the layout as it
  was.

### Epic 7 — Files, Monaco, search, Git status, and change review
**Estimate:** 7–9 engineer-days

Includes:

- live file tree;
- inotify/watch integration;
- Git decorations;
- branch/upstream/ahead-behind/conflict state;
- project-level Changes surface;
- agent-session baseline and session-change review;
- Monaco Diff Editor or equivalent;
- `HEAD` → working-tree diff generation;
- session-baseline → working-tree diff generation;
- added/deleted/renamed/binary-file diff handling;
- live diff refresh;
- large-diff safeguards;
- project-wide `ripgrep` search;
- file CRUD;
- upload/download;
- hidden/generated filtering;
- Monaco editing;
- autosave with version-aware writes;
- Markdown preview;
- external-modification handling.

Acceptance:

- agent/CLI changes appear without reload;
- path traversal tests fail closed;
- project search returns clickable file/line results;
- Git status reflects CLI operations;
- branch, remote preservation, and conflict state are understandable;
- the Changes surface reflects the current working tree;
- selecting a changed text file opens the correct diff against `HEAD`;
- autosave cannot silently overwrite a newer external version;
- new, deleted, renamed, and binary changes produce defined behavior;
- oversized diffs fail gracefully rather than degrading browser responsiveness.

Session change review (§12.7) is built in Epic 9, with the launchers that
create the baseline; its acceptance line moved there.

### Epic 7.1 — Pilot fixes after Epic 7
**Estimate:** 4–5 engineer-days

Fixes and small features from the first hands-on use of the pilot after
Epic 7, gathered on 2026-09-18. Each item lands as its own pull request
into the epic branch by the merger agent.

Includes:

- quieter unit test output, by stubbing canvas and window scrolling in the
  shared jsdom setup, and the CI cache action moved to v5 to clear the Node
  20 deprecation warning (#151, #152);
- the files pane header menu offers the project-root create actions, so an
  empty project can get its first file (#153);
- the workspace image disables the Claude Code self-updater through
  `/etc/profile.d/portikus-agents.sh` (§10; the equivalent Codex setting is
  left for Epic 9, with the rest of agent configuration) (#127);
- the clone dialog asks for the repository URL first and derives the
  project name, slug, and `.git` suffix from it (#130);
- per-user editor settings — auto-save, its delay, and word wrap — are
  stored on the server behind `GET`/`PUT /me/settings`, readable and
  writable only by their own user, and reached from an account-menu dialog
  that keeps all three in the browser without a reload (§13.1, §13.5)
  (#159);
- Administration is reached from the account menu as a link that opens in
  a new tab, so visiting it no longer disconnects the workspace and starts
  the grace timer (#164; closes #124);
- terminal names are numbered from the live terminals of the same project,
  and a revived terminal keeps the name of the ended terminal it replaces
  (§9.6, §9.7) (#123);
- terminal pilot fixes: tmux clipboard pass-through and focus events, OSC
  52 copying handled in the browser, wrapped URLs linkified as one link,
  and an OSC 52 clipboard shim shipped in the workspace image as `xclip`,
  `xsel`, and `pbcopy` (§9, §9.7, §14.9) (#125, #126, #128);
- the editor's external-change detection ignores writes the editor itself
  made, so autosaving never raises a false "this file changed on disk"
  prompt (§13.3, §13.5) (#157);
- editor pilot fixes: stock Monaco features turned on (find and replace,
  folding, bracket matching and colouring, minimap, multi-cursor, command
  palette), per-editor session zoom by wheel, keys, and a bottom bar, and
  language detection from the first line when the file name says nothing
  (§13.1, §13.2; DESIGN §10) (#156, #162, #163);
- one tab per file: the Changes surface opens a file's diff inside that
  file's own tab, with a toggle back to the editor, and a real on-disk
  change during editing opens as a Monaco conflict diff with keep-mine,
  take-disk, and keep-editing actions (#160, #158);
- create project warns about a name clash as it is typed, comparing the
  previewed slug against the workspace's existing project slugs
  client-side and disabling Create, with the server 409 kept as the final
  guard (#175);
- files pane batch operations: multi-row selection with mass delete and
  download, a visible project-root drop target for uploads, a tighter tree
  row density token, file-type icons, and an autofocused name dialog
  (#182–#186);
- the selected tab, the editor cursor, selection and scroll position, and
  the per-file zoom survive leaving the workspace route and returning; they
  are browser-local (§7.5) and never sent to the server (#161);
- Markdown viewer fixes: list markers in the rendered preview, scroll sync
  between the two sides of split view by relative position, and a visible
  scrollbar on the code side (§13.4) (#154);
- a Markdown tab is always a split: the raw Markdown in Monaco on the
  left, a read-only rendered preview on the right, the two sides scrolled
  together, and one Diff button that replaces the whole split with this
  file's side-by-side diff (§13.4) (#155, #218);
- an oversized OSC 52 copy warns, and 100.64.0.0/10 counts as private
  (§24.2);
- security follow-up: OSC 52 clipboard writes gated on a visible, focused
  pane with a 100 KB cap and a visible toast; terminal URLs with
  credentials refused; loopback and private addresses refused by range;
  browser-local layout cleared at sign-out (§24.2);
- browser test stability: a setup check that refuses to run when the API
  under test reads a different database from the test helpers, plus a
  fix for the file-tree tab-cap race (§6.4, §7.5);
- two flaky unit tests (the workspace-agent git timeout test, the API
  terminal input-limit test) made deterministic, so CI runs are repeatable;
- the unit test suite runs fully in parallel again: the shared-database
  test files each get a database of their own, created and dropped by the
  test helper, instead of one database that forced them to run one at a
  time (STACK §13);
- continuous integration keeps reporting its four required checks on a
  documentation-only change, but skips the heavy installs, builds, and
  test runs inside them;
- a merger agent lands task pull requests into an epic branch without
  human review once their CI is green, with the review moved to once per
  epic (ADR 0016);
- each Ansible role in the platform playbook carries its own name as a
  tag, so one role can be converged alone (infra);
- a generic, plain-English guide to how Portikus is built with AI agents
  (`docs/HOW-WE-WORK.md`);
- code-review fixes over the epic head: conflict-side edits survive Keep
  editing, reopening a file leaves diff view, per-project Monaco models,
  nested-path delete, stored-settings read strips unknown keys,
  self-cleaning test databases, one CI change-detection job, shim
  selection argument.

Issue #129 (Codex agent configuration) stays open for Epic 9. Issue #124
was closed by #164.

### Epic 8 — Verification, running services, and authenticated preview
**Estimate:** 5–7 engineer-days

Design: `docs/BROWSER-HANDLING.md`, Part I (preview hosts, grants,
bootstrap tickets, the Caddy authorization subrequest, the agent's
loopback forward for services bound to 127.0.0.1, the multi-port
bridge) and its phases A and B.

Includes:

- configurable project checks/test commands;
- visible check output and pass/fail state;
- listening-port discovery;
- compact Running surface;
- process/container identity for relevant services where safely available;
- per-workspace preview routing;
- a preview origin of its own for every preview, built as the
  same-registrable-domain arrangement of section 14.3 with the protections
  listed there; the separate registrable domain is deferred (ADR 0018);
- a per-workspace host label for the preview hosts and the workspace hostname, derived once at workspace creation (section 14.3);
- authorization;
- WebSockets/HMR;
- embedded Preview tab;
- external-open action;
- inactive preview handling.

Acceptance:

- a configured test/check command runs visibly and reports pass/fail;
- a student can see which development-relevant services/ports are running;
- a student can run a Dockerized or host-level app and view it;
- another student cannot access the preview;
- no unauthenticated URL exposes the app.

### Epic 9 — Coding-agent launchers and credentials
**Estimate:** 2–3 engineer-days

Design: `docs/BROWSER-HANDLING.md`, Part II (the `portikus-open` URL
broker, the authentication order, provider adapters) and its phase C.
A server-side browser for loopback OAuth callbacks is not planned.

Includes:

- Claude launcher;
- Codex launcher;
- agent-session metadata;
- creation/association of pre-session review baselines;
- student-owned auth paths;
- institutional credential injection mechanism;
- safe credential handling.

Acceptance:

- both agents can operate in the selected project;
- session review shows changes since the agent began even when the repository was already dirty (§12.7, moved here from Epic 7);
- credentials do not appear in platform logs.

### Epic 10 — Recovery, quotas, and reset workflows
**Estimate:** 3–5 engineer-days

Includes:

- recovery-point creation;
- `.workspaceignore`;
- retention;
- restore;
- storage accounting;
- quota warnings;
- Reset Docker;
- workspace rebuild preserving home/projects.

Acceptance:

- destructive agent change can be restored;
- Git history is not modified by automatic recovery;
- Docker can be reset without deleting projects.

As built: `docs/archive/epics/EPIC-10.md` has the working brief; landed on
`epic/10-recovery-quotas`. §15.10 describes recovery storage and
operations, §16.4 Reset Docker, §17.2 rebuild, and §19.2 storage figures
and warnings; ADR 0020 and ADR 0021 record the choices. Out of this epic:
comparing against a recovery point (§12.6) and per-file history (§15.9),
the guided student rebuild, changing quotas at runtime, re-creating a
workspace whose instance is gone, and deleting, downloading, or restoring
points into a new project by hand.

### Epic 11 — Administration and observability
**Estimate:** 3–4 engineer-days

See `docs/archive/epics/EPIC-11.md` for the working brief and decisions; landed on
`epic/11-admin-observability`.

Includes:

- admin workspace list;
- lifecycle actions;
- quota inspection/change;
- image version;
- preview-port inspection;
- logs/metrics;
- audit events;
- operational dashboard basics.

Acceptance:

- common student failures can be diagnosed without direct database editing;
- administrators can stop/rebuild/reset a workspace from supported controls.

### Epic 12 — Security, load, recovery, and pilot hardening
**Estimate:** 5–7 engineer-days

Epic 12a (security test suites): see docs/archive/epics/EPIC-12A.md; landed on epic/12a-security-tests.

Epic 12b (Dex sign-in and pilot readiness: load, backup and restore, rebuild, deployment documentation, threat model): see docs/archive/epics/EPIC-12B.md; the operations runbook is docs/OPERATIONS.md.

Includes:

- authorization test matrix;
- filesystem escape tests;
- network-isolation tests;
- preview-origin tests;
- resource-exhaustion tests;
- concurrent-workspace load tests;
- backup/restore;
- destructive infrastructure rebuild exercise;
- user-facing failure cases;
- accessibility pass;
- deployment documentation.

Acceptance:

- documented threat model reviewed;
- rebuild-from-code exercise passes;
- backup restore passes;
- pilot concurrency target is tested.

### Epic 13 — LTI 1.3 launch and an instructor role

See `docs/archive/epics/EPIC-13.md` for the working brief and rulings, and `docs/adr/0025-lti-launch.md` for the design; landed on `epic/13-lti-launch`.

Includes:

- LTI 1.3 core resource-link launch (third-party login, id_token validation, state and nonce);
- LMS platforms registered in an operator file applied by Ansible;
- the `instructor` role, from LTI or from the site's sign-in provider;
- a read-only Course page for instructors;
- a mock LMS on the operator's host for trying and testing launches.

Acceptance:

- a student and an instructor launched from a registered LMS land in their own workspace with no second password;
- every invalid launch is refused with its own reason code;
- an instructor is refused on every administrator route and cannot reach another user's workspace.

### Epic 13.1 — Link a course account to an SSO account, and promote administrators

See `docs/archive/epics/EPIC-13-1.md` for the working brief and rulings, and `docs/adr/0026-account-links-and-role-grant.md` for the design; landed on `epic/13-1-account-linking`.

Includes:

- linking one LTI course account to one OIDC (SSO) account, proved by a full sign-in on each side, never by matching email;
- the linked course account's workspace archived, not deleted, and restored on unlink;
- a stored role grant (`instructor` or `administrator`), separate from the role a provider's group claim gives, so an administrator can promote and demote without a later sign-in overwriting it;
- an admin Users view: search, a role filter and column, a sign-in source column, promote and demote with confirmation, and bulk Disable, Enable, Archive and Unarchive;
- an instructor removing one member from their Course page.

Acceptance:

- a person who launches from a course and also signs in through SSO can link the two and always land in the SSO account and workspace afterward;
- a launch never starts a session for an account whose effective role is administrator;
- an administrator can promote an SSO account and demote one they promoted, and can never demote the last administrator.

### Epic 14 — Sign-in providers

See `docs/archive/epics/EPIC-14.md` for the working brief and rulings, `docs/adr/0027-egress-by-hostname-through-a-forward-proxy.md` for the egress proxy, and `docs/adr/0028-dex-storage-and-first-administrator.md` for Dex's storage and the first administrator; built on `epic/14-sign-in-providers`.

Includes:

- Microsoft Entra ID (one tenant, app roles) and Google Workspace (listed domains) by direct OIDC (superseded by Epic 14.2: both are now Dex connectors);
- LDAP and Active Directory, and Entra or Google for guests, through Dex connectors;
- Dex's accounts in PostgreSQL, with Add user, Reset password and Remove in the Users view through Dex's gRPC API behind mutual TLS, and the users file imported once and retired;
- Make instructor and Remove instructor in the Users view;
- a one-time setup code for the first administrator (superseded by Epic 14.2: the local administrator and `portikus reset-admin`);
- API egress by hostname through a Squid forward proxy, replacing the API's address allow list;
- operator documentation for each provider, including Shibboleth's OIDC plugin and why SAML is not built.

Acceptance:

- each provider admits exactly the people its rules allow, tested against imitation tokens, and refuses the rest with a reason in the audit log;
- moving the pilot's accounts into Dex's storage keeps every account, `sub` and workspace;
- nobody becomes an administrator by signing in first;
- the API cannot reach any internet address except through the proxy, and through it only listed hosts.

### Epic 14.2 — One front door

See `docs/adr/0031-dex-is-the-only-front-door.md` for the decision and sections 5.1 to 5.3 and 24.11 for the rules; built on `epic/14-2-one-front-door` (issue #537).

Includes:

- the API trusting only Dex, with its direct Entra, Google and generic OIDC paths and their settings (`OIDC_PROVIDER`, `OIDC_ALLOWED_TENANT`, `OIDC_ALLOWED_DOMAINS`) removed;
- Dex connectors for Entra (app roles, the tenant's own issuer), Google, LDAP and any other OIDC provider, one per site;
- a local administrator on every install, with a one-time password in a root-only file, and `portikus reset-admin` for recovery;
- "must change password" for the local administrator and for passwords an administrator sets, enforced by the server;
- Settings, Password for every Dex local password;
- the setup code, `/setup` and the first-account form removed.

Acceptance:

- no API code path reads `tid` or `hd`, and no setting selects a provider-specific branch;
- the local administrator's password appears only in the root-only file;
- while the flag is set, every route but the change-password ones answers 403, and WebSocket upgrades and previews are refused;
- under `entra` a token from another tenant is refused, and under `entra` or `oidc` a person with none of the three roles or groups is refused by Dex;
- moving the pilot keeps every account, `sub` and workspace, and adds only the local administrator.

### Epic 14.3 — Resource guard

See `docs/adr/0032-resource-guard.md` for the decision and sections 5.1, 6.4, 19.4, 20.1, 24.11, 25.6 and 26 for the rules; built on `epic/14-3-resource-guard` (issue #554).

Includes:

- per-workspace CPU and memory samples from Incus every minute, through the controller;
- a CPU throttle by time-slice allowance after a rolling average above the threshold, remembered across restarts, with a student notice, admin tags, a Health section, lift, and audit rows;
- a memory flag for administrators, with clear and audit rows;
- idle stop by activity, with the "Still working?" notice, beside the unchanged grace period;
- guard and idle settings with per-workspace overrides;
- the acceptable-use statement, accepted at first sign-in and after every change, as the second gate after "must change password";
- a notification history for toasts (issue #475, ADR 0033) and a terminal limit of 20 (issue #474).

Acceptance:

- a workspace at or below the CPU threshold over the window is never throttled; one above it is throttled once, with one audit row, and a stop-start or reboot cycle does not reset its usage;
- a throttled running workspace always ends with the allowance set in Incus, and an unthrottled one without it, after restarting the worker, the controller or both;
- the throttle and memory flag never outlive a stop, and a started workspace never carries an allowance;
- no sample, audit row or response carries a process name, command line or file name;
- an administrator's actions and the workspace agent never count as a student's activity, and an unattended coding agent is stopped by idle stop;
- while a gate is unmet, every route but that gate's answers 403 with its code, and the password gate comes first.

### Epic 15 — `apt install portikus`

See sections 20.1, 21.8, 21.12, 21.13, 22.4, 24.7, 24.8 and 24.9, and
ADRs 0029, 0030 and 0044; built on `epic/15-apt-install` (task PRs #790
to #812). No migrations. Delivered.

Includes:

- `apt install portikus` as the default install: debconf questions,
  preseeding, `dpkg-reconfigure`, and setup run by a root unit from the
  Ansible roles shipped in the package;
- storage on an empty disk, a volume group or, by default, a file;
- TLS by Caddy's authority, given files, or Let's Encrypt with a DNS-01
  wildcard through Cloudflare;
- Node bundled in the package;
- a signed apt repository on GitHub Pages and signed image releases;
- the admin Workspace image section, with a root job for fetch, build,
  health check, activate and rollback, which setup also uses for the
  first image;
- backups on the server itself, with the key downloaded and uploaded in
  the Backups tab.

Acceptance:

- `make install-test IMAGE_JOBS=1` goes from nothing to a signed-in local
  administrator, a green smoke test, an upgrade, the image rehearsal and
  a rebuild from an off-site backup, on a throwaway VM;
- no secret is in `portikus.yaml`, debconf, a log or `ps`;
- an unconfirmed device changes no disk;
- apt refuses the repository without the key, and nothing imports an
  image whose signature fails;
- an image that failed its health check cannot be made the default;
- a forged or renamed backup set does not restore.

### Epic 15.1 — Install docs and release polish

See sections 16.2, 20.1, 21.12, 21.13, 22.4 and 24.9; built on
`epic/15-1-docs-release` (issues #821 to #834, #840 and #842; task PRs
#830 to #853). No migrations. Delivered.

Includes:

- the Ansible role installs Portikus from the signed apt repository, and
  releases no longer attach the `.deb`; the pilot is updated only by
  `apt upgrade`;
- apt retention that keeps the ten newest packages of the current
  major.minor line and the newest of each older line, a `Valid-Until` of
  30 days, and a weekly re-sign;
- setup installs an older package only when `PORTIKUS_VERSION` names it,
  and goes on when only the Portikus repository is unreachable;
- the worker under its own `portikus-worker` account and least-privilege
  database role, with a firewall rule that lets it reach only the
  controller on loopback (section 24.9);
- Docker pinned to overlay2 on the workspace's Docker volume, checked by
  the image health check;
- fixed VM MAC addresses, so a rebuilt pilot or rehearsal VM keeps its
  address;
- a just-created account shows "Not signed in yet" rather than stale;
- one source for the install settings keys, the development VM's image
  built by the image job, community files, install screenshots, a docs
  pass and a Markdown link check.

Acceptance:

- `make install-test UPGRADE_FROM_PUBLISHED=1 IMAGE_JOBS=1` is green,
  including the worker's refusals on the API, Dex and the sign-in tables;
- the pilot reinstalls from the apt repository and passes the smoke test.

### Epic 18 — Admin interface polish

See section 20.1 for the rules and `docs/DESIGN.md` section 9 for the table styles; built on `epic/18-admin-ux` (issues #600, #601, #602, #604 and #629).

Includes:

- one width-capped, compact frame for the four admin tabs, with h2 tab headings and per-tab page titles;
- the design's table classes on every admin table, with sticky headers;
- a seven-column Users table, a reordered sticky detail panel, a tidier Audit table and a Settings card grid;
- bulk Rebuild, and "Rebuild all on older images…", through the single-workspace route.

Acceptance:

- the admin frame fills the window less a 16 px gutter on each side, text and forms keep their own measure, and the Users table does not scroll sideways at 1280 px with the detail panel open;
- each bulk-rebuilt workspace gets its own audit row, and a pending operation counts as skipped, not failed.

### Epic 20 — Student interface polish

Built on `epic/20-student-ux` from the student interface review of 2026-09-26 (issues #608 and #609). No migrations, contract changes or infrastructure. See sections 6.3, 8.3, 8.5, 14.6, 18.2, 18.3, 19.2 and 28 for the rules.

Includes:

- bordered status-bar buttons that keep their warning and error colours;
- a way forward from each stuck screen: buttons on the empty work area, "Try again" and "Workspace details" on the error screen, and "Restart workspace…" on the throttle notice;
- loading skeletons only while the workspace is starting;
- neutral archiving with success toasts for archive and duplicate, and a segmented "What to create" choice in New project;
- clickable preview picker rows and a Preview toolbar with a More menu;
- right-pane headings kept for screen readers only, a visible Preview button on Running rows, and readable panel heads;
- a reordered workspace dialog with storage meters, shared with the error screen;
- clearer Settings groups, wrapping read-only values and a taller Settings dialog.

Acceptance:

- every button a student needs looks like a button, and each stuck screen offers a next step;
- the error screen never offers a Docker reset unless Docker storage is what filled up.

### Epic 16 — Workspace resilience

See `docs/adr/0035-terminals-in-their-own-unit.md` for the decision and sections 9.7, 11.4, 13.5, 18.1, 18.2, 19.3 and 21.7 for the rules; built on `epic/16-workspace-resilience` (issues #610, #618 to #625). Workspace image 2026.09.11.

Includes:

- `/tmp` and `/dev/shm` capped as tmpfs;
- the tmux server in its own unit on a private socket, with the agent in external mode, a 5-second timeout on every tmux call, and the `portikus-shell` wrapper for a shell whose settings make it exit;
- terminal close and Check stop that stop the whole process tree, and backpressure for Check output;
- a port scanner that does not overlap itself, idles when unwatched, and caches socket owners;
- a file watcher that skips more generated folders, stops at 20,000 folders with a "too large to update live" notice, and `STORAGE_FULL` on every agent route for a full disk;
- a toast that says why terminals closed when the terminals unit stopped, from the unit's exit record.

Acceptance:

- a `tmux kill-server` typed in a pane, a broken `~/.tmux.conf` or `~/.bashrc`, a 600 MB file in `/tmp`, and an agent restart each leave the student's terminals working;
- a full home folder gives the home-folder-full sentences, never a tmux error;
- an agent that reports a terminal gone causes at most one exit-record lookup per connection.

### Epic 17 — Platform resilience

Built on `epic/17-platform-resilience` from the platform resilience audit of 2026-09-26 (issues #611 to #617). See sections 4.3, 5.3, 6.5, 20.1, 24.7 and 25.3 and ADR 0034.

Includes:

- restart on failure for Caddy and PostgreSQL, and CPU and memory priority for the platform's services over workspaces;
- time budgets on every worker and controller call, and stops in the background;
- a 2-second preview lookup cache, a per-session preview cap, database pool timeouts, and per-user limits on workspace lifecycle requests and file writes;
- storage pool metadata on the Health tab, administrator notifications at 70% and 90%, refusal of new workspaces at 90%, and a pool that errors when full;
- a 200 Mbit/s network cap per workspace.

Acceptance:

- killing Caddy or PostgreSQL brings the site back within about 10 s without restarting the API or worker;
- a workspace whose stop hangs does not delay another workspace's start;
- a write to a full pool fails at once, and a new workspace waits in `provisioning` until there is room.

### Epic 19 — Admin observability

Built on `epic/19-admin-observability` (issues #476, #597, #598, #599 and #603). See sections 20.1, 24.11 and 25.6, ADR 0036 and STACK.md section 15 for the rules.

Includes:

- a Health tab in three rows with a Trends card of hand-drawn SVG charts over 1 hour, 6 hours, 1 day or 7 days, from one `GET /admin/health/series` route;
- host charts (pool, memory, load, CPU %, network, disk, running workspaces and availability), a per-workspace heat map, guard event and activity counts, and API request rate, error rate and response time from a new `api_request_samples` table;
- a Logs tab reading the three Portikus units' journal lines through `journalctl`, filtered, redacted and linkable, with "View logs" links from the detail panel and an errors and warnings chart on Health.

Acceptance:

- an administrator can find a platform warning from the browser without a shell on the VM, and a student gets 403 on every logs and series route;
- only the API process can read the journal, and no request text reaches a `journalctl` argument.

### Epic 21 — Resource tools for students and admins

See `docs/adr/0037-admin-process-list-through-incus.md` for the decision and sections 18.3, 19.2, 19.4, 20.1, 24.11 and 26 for the rules; built on `epic/21-resource-tools` (issues #595, #596 and #607). Migrations 0023 and 0024.

Includes:

- Stop and Force stop for the student's own processes in Monitor, through a checked agent route keyed on PID and start ticks, and the full command line on request;
- a throttle that lifts on its own after a quiet spell (5 minutes under 10% by default), with the facts in the student's notice and a "back to full speed" toast;
- a memory notice for the student, "See what's using CPU" and "See what's using memory" buttons that open Monitor sorted, and always-visible memory and disk meters in the status bar;
- an administrator's process list read on the host from the cgroup tree and `/proc` through the worker, never from the agent, with Stop and Force stop through the agent and a notification to the student.

Acceptance:

- no stop path signals PID 1, the agent, the terminals' tmux server, another user's process or a reused PID, and nothing escalates to SIGKILL without the person asking;
- no log, audit row, snapshot or administrator view carries a command line;
- a throttled workspace lifts only after a quiet spell measured against its full CPU limit, and a workspace busy at its throttled share never looks quiet;
- the administrator's list shows a program the student hid from the agent, because nothing in it comes from the workspace but short names.

### Epic 24 — Admin operations

See sections 14.5, 19.4, 20.1, 22.3, 23.6, 24.9, 24.11 and 26, and ADRs 0038 to 0043; built on `epic/24-admin-operations` (issues #730, #626, #283 and #284). Migrations 0025 to 0030.

Includes:

- workspace egress control: open mode by default, an allow-list by host name enforced through our own resolver, a root-owned nftables table and a workspace Squid that reads TLS names without decrypting, and a blocked-sites list for open mode;
- a Backups tab over a host-polled request channel, with Back up now, deletes, restoring one workspace into a side copy and then replacing its home, and the restore key held on the host;
- re-provision of a workspace in `error`, per-workspace CPU, memory and process limits, and a throttle that holds through restarts after repeated throttles;
- an apt hook in the image, an aggregate "Packages students add" survey and a reinstall note after a rebuild;
- previews of student servers that speak HTTPS.

Acceptance:

- allow-list mode fails closed at every layer and after a reboot, and no table, log or audit row pairs a looked-up name with a workspace;
- a lying VM makes the host refuse and run nothing, and the VM never reads the key or decrypted data except a copy into the named workspace as its student;
- a client-sent upstream scheme header never reaches the proxy.

### Epic 25 — UI polish and help

See sections 5.1, 5.3, 8.5, 8.6, 12.7, 13.5, 14.7, 15.8, 18.2, 18.3, 19.2, 19.4, 20.1, 24.11, 25.1, 25.6, 25.8 and 28, and `design/system/README.md`, "Help in the product"; built on `epic/25-ui-polish`.

Includes:

- a Help page with parts by role, and PageIntro and Toggletip help on every admin tab and student pane;
- the admin tabs reordered, a five-column Users table, a reordered workspace detail panel, one-column Settings, and Logs and Audit filters by person;
- Settings that saves as it goes, narrow right-pane layouts, and a Reset Docker… and Try again error screen.

Acceptance:

- every help button works the same by keyboard, mouse and touch, and axe passes in both themes;
- an administrator can stop or start a workspace stuck in a transition.

### Epic 26 — Shared Docker pull storage

See sections 16.6, 20.1, 23.6 and 24.5, and ADR 0045; built on
`epic/26-docker-cache` (issue #840). Migrations 0031 to 0033.

Includes:

- a Docker Hub pull-through cache on the workspace gateway, and a ghcr.io
  cache that is on by default;
- a global seed volume copied as a thin snapshot into new workspaces,
  Reset Docker and admin rebuilds;
- a Docker admin tab with the cache, the Hub credential, the ghcr.io
  switch, the seed and an image use report.

Acceptance:

- a second pull of an image from any workspace downloads almost nothing
  from the internet;
- the cache ports are closed to the management network and to any
  workspace whose egress policy does not allow the registry's names;
- a seeded workspace's files have real owners and `docker run` works.

### Epic 27 — Certificates from the admin page

See sections 20.1, 21.12, 24.8 and 24.11, and ADR 0046; built on
`epic/27-certificates` (issue #804). No migration.

Includes:

- a Certificate admin tab for the internal authority, ACME by DNS-01
  (nine providers) or HTTP-01 with on-demand previews, and uploaded
  files, with Test only, Apply, Renew now, Roll back and the root
  download;
- a root certificate job with a throwaway Caddy, automatic restore, an
  hourly check and expiry and renewal notices;
- `portikus reset-certificate`, and an installer that defaults to the
  internal authority and seeds the state once.

Acceptance:

- a failed change leaves the live certificate in use;
- no secret appears in Caddy's autosave, a log, an audit row, a status
  file or a view;
- only Cloudflare is tested end to end; HTTP-01 and EAB are tested
  against Pebble, Let's Encrypt's local test server.

### Epic 28 — Fix batch

See sections 3, 6.4, 14.5, 16.6, 19.4, 22.4, 24.5 and 25.8, and ADR 0045;
built on `epic/28-fix-batch` (issues #928, #931 to #934, #936, #955,
#957, #959). Migrations 0034 and 0035.

Includes:

- Keep running until, a student hold over the disconnect grace and idle
  stop, with a site cap and a per-workspace override;
- platform agent instructions as system files the controller rewrites at
  every start;
- a protocol probe only when a preview first asks, which asks in plain HTTP first and tries a TLS handshake only when the answer is not an HTTP status line, or is a 400;
- Docker tab sizes and meters, the cache-off reason, a 120-day usage
  window, and a seed matched to the default image's Node and Python;
- deleting workspace images, a smaller automatic keep, and image sizes;
- seed admission against the pool limit, the install question's
  free-space rule, and CI time limits.

Acceptance:

- a held workspace is not stopped by grace or idle stop before the hold
  ends, and both timers warn first afterwards;
- discovery sends nothing to a student's listener;
- the default and previous images can never be deleted.

### Epic 29 — Code quality cleanup

Built on `epic/29-code-quality`. No migration and no change to request
or response bodies. See sections 22.4, 24.1 and 24.11, and WORKFLOW.md,
"Code style".

Includes:

- shared helpers for audit rows, unique-violation checks, error
  messages, API errors and parameters, worker timer loops, and the
  workspace-agent client;
- large files split along their seams in the API, the worker, the
  workspace agent and the web app;
- shared shell test helpers and a smoke test split by subsystem;
- comments that explain why instead of narrating history, and a lint
  check that keeps them so.

Acceptance:

- the smoke test gives the same counts before and after;
- `pnpm lint` fails on an issue, epic, task, ruling or review reference
  in a code comment.

### Epic 30 — Architecture review fixes

Built on `epic/30-architecture-fixes`. No migration and no change to
request or response bodies between apps. See sections 6.5, 18.3, 20.1,
24.1 and 28, STACK.md sections 2 and 9, and ADR 0034.

Includes:

- one background runner in the worker for every controller call, keyed
  by workspace, with stops outside the shared cap;
- controller writes that replace the file and reads that refuse
  non-regular files;
- workspace agent fixes: guarded port stops, an `INTERNAL` fallback for
  unexpected errors, and no unused workspace id setting;
- every API rate limit on the shared fixed-window counter;
- API layers: `routes/` holds only route files, test doubles live in
  `src/testing/`, and relay tests run against the real workspace agent;
- one source for notifications, close codes, workspace state types,
  guard arithmetic and the agent error map;
- student-facing errors in plain sentences, and the project events
  socket kept open whatever right-pane tab shows.

Acceptance:

- a slow rebuild does not delay another workspace's start or stop;
- `apps/api/src` has no import cycles, and the Debian package carries no
  test code;
- the API's project, file, Git, search and checks routes pass their relay
  tests against the real workspace agent.

### Epic 31 — Workspace reliability, admin polish, CI and lint

Built on `epic/31-reliability`. Migration 0036 adds
`workspaces.start_retries` and `settings.controller_checked_at`. See
sections 6.3, 6.5, 9.7, 18.3, 20.1 and 25.3, STACK.md section 14 and
ADR 0034.

Includes:

- a failing start retried five times, from 10 seconds to 5 minutes, then
  left in error until the student acts; the count is stored on the row;
- Stop on an errored workspace stops a still-running instance, once per
  Stop;
- one deadline from the worker to the controller for a create and a
  process read, with a 480-second create budget;
- the workspace state marked unconfirmed after two minutes without a
  controller check;
- a race-free 20-terminal cap and pruning of ended terminal rows after
  30 days;
- a path per admin tab, and the package survey on the Workspace image
  tab;
- lint import rules and a warning on files over 800 lines, and no
  Playwright system-package download in CI.

Acceptance:

- a workspace whose start keeps failing ends in error after five retries;
- parallel terminal creates never exceed the cap;
- the status bar shows "unconfirmed" when the controller cannot be
  reached.

### Epic 32 — Split the busiest hotspots, one deadline for every controller call

Built on `epic/32-hotspots`. No migration. See sections 6.5 and 25.3
and ADR 0034.

Includes:

- the worker's budget and hang-up honoured by start, stop,
  reset-Docker, rebuild and volume growth, as they already were by
  create and the process read, with the budget formulas in the
  contracts package;
- a started stop that always runs on to its forced stop;
- a failed hostname set logged as a warning while the start carries on;
- the workspace agent's routes as plugins in their own files, the
  controller's start steps and Docker seed builder in their own
  modules, and the web terminal socket and file buffer state in their
  own modules.

Acceptance:

- a worker that gives up on a lifecycle call leaves the controller
  sending Incus nothing more for it;
- a stop with a process ignoring SIGTERM ends stopped inside its budget;
- routes, statuses and bodies of the workspace agent are unchanged.

### Epic 33 — UI polish: admin layouts, Settings, accessibility

Built on `epic/33-ui-polish`, issues #1087 and #1096. No migration. See
sections 19.2, 20.1 and 25.8 and ADR 0047.

Includes:

- the admin tabs in the app header, a stable scrollbar gutter, one admin
  card frame, and new layouts for the Network, Backups, Certificate,
  Docker and Settings views;
- sortable admin tables and a per-row "more" menu on Users;
- a radio-item menu, a shared file input and a "moving" state badge in
  `packages/ui`;
- status bar meters on the shared `Meter`, and admin end toasts for
  rebuild, Docker reset and Replace home folder;
- an accessibility pass over the whole student interface: live regions
  under dialogs, click alternatives to dragging, file tree keys, and a
  header and Course page that work at 320 px.

Acceptance:

- admin content does not shift between tall and short tabs;
- every drag has a click alternative;
- a status announcement is heard while a dialog is open.

### Epic 34 — Internet launch

Built on `epic/34-internet-launch`, issue #917. Migrations 0037 to 0039.
See sections 5.1, 20.2, 21.12, 23.6, 24.2, 24.9, 24.11, 24.13 and 25.6
and ADRs 0048, 0049 and 0050.

Includes:

- the section 24 rules for an internet-facing site;
- the Dex password relay with per-account counts and a known-device
  cookie, and a second factor for Dex-password accounts;
- invitation-only accounts and CSV import, administrator resets, and
  socket caps;
- site alerts to Pushover and a webhook, workspace outbound limits, and
  an off-site backup copy.

Acceptance:

- nobody can sign themselves up;
- one client's failures never refuse another;
- a Dex-password account cannot sign in without its second factor.

### Epic 35 — Admin notification settings and root shell

Built on `epic/35-admin-notifications-root-shell`, issues #918 and
#1063. No migration. See sections 20.1, 20.3, 24.1, 24.8, 24.11 and
25.6 and ADRs 0051 and 0052.

Includes:

- alert channels set on the Settings tab: email, Pushover, ntfy,
  Microsoft Teams and a webhook, kept in a root-owned `notify.json`
  applied by a root job, with the alert hosts in a Squid include folder;
- a Root shell admin tab with split panes, served by a per-connection
  root helper that starts a PAM sign-in session;
- the workspace pane layout shared with the root shell, and workspace
  terminals that stop input at once when a session is revoked.

Acceptance:

- a saved channel's test reaches it through the egress proxy;
- alerts still go out with PostgreSQL down;
- revoking an administrator ends their root shells and what they left
  running, while a closed pane leaves their tmux running;
- nothing typed in a root shell reaches a log or an audit row.

### Epic 36 — Internet hardening

Built on `epic/36-internet-hardening`, issues #1145 and #1192, with
parts of #1138. Migration 0040. See sections 24.9, 24.10, 24.11, 24.13
and 25.6 and ADRs 0053 and 0054.

Includes:

- an offline breached-password list from SecLists;
- a per-address limit on anonymous routes and on made-up preview
  cookies, and fewer counted sign-in starts;
- sign-in guess counts in PostgreSQL, with a recovery-code and passkey
  bypass for the holder;
- refusing the internal certificate authority on a public address unless
  allowed;
- pinned coding-agent versions in the admin image rebuild (replaced by Epic 40);
- journal-based alerts for outbound limits and error spikes;
- restore-mode tests, an off-site quota, a full content security policy
  on API pages, a cap on kept notices, and help and text fixes.

Acceptance:

- guess counts survive an API restart;
- a holder locked out by others' wrong codes still signs in with a
  recovery code or passkey;
- the internal authority is refused for a public name without the flag.

### Epic 40 — Update Claude Code and Codex without rebuilding images

Built on `epic/40-agent-updates`, issues #1215, #1366, #1371, #1373, #1393 and #1403. No migration. See sections 9.3, 10.1, 18.1, 22.4, 22.6 and 24.1 and ADR 0056.

Includes:

- a shared, read-only coding agents folder on the server, mounted into every workspace, with links written at each start for older images;
- Update coding agents and a per-tool Roll back on the Workspace image tab, run by the root image job with verified downloads, a health check as the student, and a switch for each tool on its own;
- a Check the student stops shows as Stopped;
- a file pane drags by its whole title bar, and the editor zoom buttons keep a 24 px target.

Acceptance:

- an open `claude` session survives an update and a new one runs the new version;
- a workspace on an older image runs the shared tools after its next start;
- a failed health check leaves the tool at its old version;
- a rollback of one tool leaves the other alone.

### Epic 42 — Instructor features

Built on `epic/42-instructor`, issues #1216, #1217, #1218 and #1219. Migrations 0041 to 0043. See sections 5.2, 7.2, 7.6, 10, 20.2, 24.1, 24.6, 24.11, 25.10 and 26 and ADRs 0057 and 0058.

Includes:

- a student shares one project, read-only, with the instructors of their courses, who see its files, Git status, diffs and latest check results; the student sees a Shared tag, who can see it, and who looked;
- coding-agent usage counts (sessions, tokens, estimated cost, lines changed) for instructors and in an admin Agent usage tab, never content;
- roster sync through NRPS from a Sync button and an hourly refresh when the Course page opens, with "Not started" rows and removal of people who left;
- LTI Deep Linking to a template or a public repository, and a student starter launch that never overwrites.

Acceptance:

- an instructor who does not teach the student's course, or a share that ended, gets 404;
- secret-looking paths and symlinks never appear in a shared view;
- a roster that would leave no instructor is refused and changes nothing;
- a second launch of a starter link opens the same project.

### Epic 43 — Admin self-service

Built on `epic/43-admin-self-service`, issues #1250, #1220, #935, #1252, #1251 and #1256. Migration 0044 keys Dex accounts by `urn:portikus:dex`. See sections 5.1, 20.1, 24.1 and 24.11 and ADRs 0059 and 0060.

Includes:

- a root site job that applies page proxy hosts, LMS platforms, and site address and sign-in trials;
- Sign-in and Site address tabs, and an allowed API hosts group in the Network tab;
- a test sign-in that signs no one in, and trials kept by hand or put back;
- server-side paging of the Users list, admin account linking, and the workspace agent's own log in the detail panel.

Acceptance:

- an unkept address or sign-in trial is put back, and one superseded by `dpkg-reconfigure` is left alone;
- a test sign-in creates no user, session or role;
- page proxy hosts and LMS hosts reach Squid only as host names on port 443;
- the Users list fetches 50 rows a page.

### Epic 44 — Site address and package removal fixes

Built on `epic/44-site-and-removal`, issues #1475, #1476, #1468, #1464, #1477 and #1296. See sections 20.1, 21.12 and 24.11 and ADRs 0059 and 0061.

Includes:

- Apply repeats the DNS checks on the server; certificate reach and port-80 checks are warnings in both modes;
- a marked `/etc/hosts` line replaced on an address move, and the operator's proxy hosts in `operator-proxy-hosts.json`;
- a discovery fetch through Squid, or pinned and redirect-free on a first setup;
- `apt remove` and purge that leave no setup-written units behind, and install-test steps that remove and reinstall.

Acceptance:

- an address move leaves one site line in `/etc/hosts`;
- Apply refuses a name that does not resolve;
- after `apt remove`, no Portikus unit is enabled except the boot units, and Caddy and PostgreSQL keep running.

### Epic 45 — Workspace image and Docker cache

Built on `epic/45-image-and-docker`, issues #1361, #1481, #1278, #1279 and #1280. Migration 0046. See sections 16.6, 21.7 and 22.4 and ADR 0062.

Includes:

- Playwright's headless Chromium in the workspace image, linked into each student's home at login, with image version 2026.10.3;
- a chip on the Workspace image tab when a newer Claude Code or Codex is out;
- dedicated Docker error codes, measured on-disk seed sizes, digest-pinned names, and a first seed build queued by the API at start.

Acceptance:

- a Playwright project at the image's pinned version runs with no download;
- the daily check records coding-agent versions without any outbound call from the API or worker;
- a build any administrator or the platform requested once is never queued again by the platform.

### Epic 46 — Operator tests and package leftovers

Built on `epic/46-operator-tests`, issues #1492, #1497, #1472, #1463, #1423, #1272, #1264 and #1262, and item c of #1462. No migration. See sections 19.3, 21.12 and 24.9 and ADRs 0027 and 0061.

Includes:

- purge that stops and disables Squid and deletes setup's `/usr/local` helpers;
- a workspace `/tmp` of 1G, with image version 2026.10.4;
- a rehearsal mock LMS served over https, so roster sync goes through the egress proxy's CONNECT, with roster sync and Deep Linking in the smoke test and counted skips when no mock LMS is registered;
- install and smoke tests that probe the worker's refusals on every local address, and a sturdier agent restart check;
- a fix for an API crash when an outbound response body or upload body was cancelled.

Acceptance:

- after `apt purge`, Squid is stopped and disabled and the helpers are gone;
- four Playwright workers taking full-page screenshots of 4000-pixel pages do not fill `/tmp`;
- the worker's account reaches none of the API, Dex and a probe's own listener on any local address;
- a refused outbound request never takes the API down.

### Epic 47 — Workspace polish

Built on `epic/47-workspace-polish`, issues #1383, #1281, #1243, #1258, #1257, #1350 and #1462. Migration 0047. See sections 6.4, 11.2, 15.8, 15.10, 18.3, 19.4, 24.11 and 25.10.

Includes:

- dragging a whole tree selection, to a folder or a pane edge;
- Keep running until a clock time in the student's timezone;
- deleting kept restore folders from the Recovery points dialog;
- a notification when an idle throttle lifts;
- Monitor's stop with children and lower priority;
- an administrator switch for voice input.

Acceptance:

- a folder drop moves every selected item;
- a clock time past the cap is refused by the browser and the API alike;
- the agent deletes only a real `.portikus-aside-<uuid>` directory in `~/projects`;
- no Monitor action touches a protected process, and a reused PID is never signalled;
- with the switch off, no microphone shows.

### Epic 48 — Instructor live help and live layout sync

Built on `epic/48-live-help`, issues #1461 and #1384. Migration 0048. See sections 5.2, 7.5, 7.6, 9.7, 14.4, 20.2, 24.1, 24.7, 24.11, 25.8 and 26, and ADR 0063.

Includes:

- live help: a student invites one instructor to watch one project's terminals and the workspace's previews for up to 60 minutes, and may let them type;
- a bar the student cannot dismiss, with Let them type, Stop typing and End live help;
- the instructor's live help list, session page and minimal terminal;
- layout versions with `If-Match` and 412, announced on the owner's workspace socket so two browsers stay in step.

Acceptance:

- a view-mode instructor's keystrokes never reach the shell, and with typing on they do;
- End closes the instructor's view within a second;
- another instructor of the course, or an administrator, gets 404 on every live help route;
- an instructor never keeps a workspace awake;
- a split made in one browser appears in the other, and two browsers never overwrite each other in a loop.

### Epic 49 — Fix and polish batch

Built on `epic/49-fix-batch`, issues #1533, #1519, #1522, #1524, #1276, #1298, #1241, #1289 and #1284. No migration. See sections 8.1, 9.7, 11.2, 13.5, 14.3, 15.2, 20.1, 21.7 and 24.13.

Includes:

- closing a terminal stops processes marked with the terminal's environment entry, and Ctrl+S always saves the latest edit;
- the workspace image installs a font config, with image version 2026.10.5;
- Open N files in the tree's row menu;
- a workspace and admin layout that reflows at 560 px and below;
- a refusal list for repeated made-up session cookies;
- one recovery-point insert shared by the API and the worker;
- source files over 800 lines split along their second job;
- the workspace label rule moved to section 14.3.

Acceptance:

- a `setsid` or `nohup` child of a closed terminal is gone;
- headless Chromium in a workspace prints no fontconfig error;
- Open N files opens the first file as a split and the rest as tabs from the keyboard;
- neither the workspace nor any admin page scrolls the page sideways at 560 px or 320 px;
- a repeated made-up cookie from an address over the limit causes no session lookup, and a real session from that address is still served.

### Epic 50 — Sign-in and identity

Built on `epic/50-identity`, issues #1249, #1248, #1247 and #1293. Migration 0049, ADR 0064. See sections 5.1, 5.3, 20.1, 24.8, 24.11, 24.13 and 26.

Includes:

- emailed password reset from Dex's sign-in page, behind an administrator switch;
- emailed set-password links and invitations from the Users view, and editing a Dex user's email or username;
- roles from Google groups through Dex's Admin SDK lookup;
- roles from Entra group IDs, with no Microsoft Graph call;
- a passkey when confirming a course account link.

Acceptance:

- a reset request answers the same for every login, and a link works once, within its lifetime;
- completing a link ends every session and never skips the second factor;
- an email change keeps the account, its Dex subject and its workspace;
- group membership never admits anyone without an invitation;
- the Google key never appears in a view, a log or an audit row.

### Epic 51 — Fix batch after Epics 48 to 50

Built on `epic/51-fix-batch`, issues #1585, #1578, #1562, #1576, #1577, #1575, #1550, #1551, #1564, #1568, #1601, #1608 and #1611. No migration. See sections 5.2, 7.5, 9.7, 13, 20.1, 21.13 and 22.4.

Includes:

- a signed apt repository check that no longer flakes, and a fork-cap check test that waits on the real cap;
- `make deploy-app` followed by `make smoke-test` from one checkout;
- the instructor's live help terminal fitted to the window, and 20 terminal sockets a minute per instructor;
- every page reflowing at 320 px, and pinch-zoom inside the workspace;
- the root site job split into modules, and `projects.ts` and `app.css` under 800 lines;
- image pruning that keeps images a workspace was made from;
- a shared terminal sized to the browser in use, and a terminal split kept when another browser lists its new terminal first;
- browser tests in seven CI shards.

Acceptance:

- `make smoke-test` passes right after `make deploy-app`;
- a second attachment never leaves a terminal at a tiny size, and a repeated size claim runs no tmux command;
- a pruned image set still holds every image a workspace was made from;
- the instructor's terminal fits a 1280x600 window and clicking into it keeps the heading in view;
- two browsers on one project keep a split made by either.

### Epic 52 — Code help and course profiles

Built on `epic/52-code-help`, issue #1246. Migration 0050, ADRs 0065 and 0066. See sections 2.6, 5.2, 8.7, 13.6, 20.1, 24.1, 24.11, 25.1, 25.2 and 26.

Includes:

- language servers in each workspace (pyright, TypeScript's built-in server, and `ruff server` for Python format) feeding Monaco through a client of our own: completion, hover, go to definition, rename, format and diagnostics;
- a Problems tab in the right pane for open files;
- an owner-only language-server socket in the API and a language-server route in the workspace agent;
- an administrator switch that turns code help off for the site;
- Agentic and Traditional course profiles, set by the course's instructor or an administrator, with Traditional hiding the coding-agent launchers, the Docker controls and the Running pane's system rows;
- the pinned ruff binary in the package, smoke checks for the three servers, and a load test with the measured memory figures.

Acceptance:

- completion, hover, go to definition, rename, format and error marks work in a Python and a TypeScript file with no network access;
- no one but the workspace owner can open the language-server socket, and no frame is read or logged by the API;
- hover and completion text never runs script and never loads an image;
- with the site switch off, no language-server socket opens and the editor is the plain editor;
- a change of course profile hides or shows the three Traditional items at the next page load or window focus, and blocks nothing;
- completion p95 is under 1 second with 25 students on a 16 GiB server, and the memory target holds by course profile (section 25.2).

### Epic 53 — Settings redesign and per-language code help

Built on `epic/53-settings-redesign`, issues #1653, #1651, #1649 and #1650. Migration 0051, ADR 0067. See sections 6.4, 13.6, 19.4, 20.1, 24.1, 24.11, 25.2, 25.8 and 26.

Includes:

- Administration > Settings as five sections (six since Epic 89), each with its own Save, "Not saved. Was …" marks, Discard changes, a leave guard, designed loading and error states, units and defaults in place, and one "Last changed" line;
- code help chosen per language, with a live estimate of memory per student and students per server, and "Coming later" rows for the languages not shipped;
- the language set stored in `settings.code_help_languages`, refused per language at the API with DISABLED, and followed by the editor;
- the Keep running fields and the storage meters lined up, and the editor's right-click menu fixed after a round trip through the diff view;
- hover text that cannot form an image, and one announcement of a code-help crash in a split view.

Acceptance:

- unticking one language leaves a file of that language as the plain editor, with no socket and no status, while the other language keeps its code help;
- the API answers 400 for a language it does not ship, and the audit row holds the old and new sets;
- nothing on the Settings tab saves on a click except the confirmed "Restore built-in text…", and leaving with unsaved changes asks first;
- the estimate follows the ticked boxes and the server's memory, and says when the memory is not known;
- the right-click menu, F2, F12 and Ctrl+Space work in the editor after the diff view.

### Epic 54 — Fix batch after Epic 53

Built on `epic/54-fix-batch`, issues #1642, #1602, #1665, #1245, #1223 and #1138. No migration. See sections 20.1, 24.9, 24.11, 25.8 and 25.10.

Includes:

- six unit tests that waited on the clock now wait on events, so they pass on a busy host;
- the Backups tab deleting several items at once, with one confirm and one audited request per item;
- audit rows older than 365 days deleted daily through a locked-down database function;
- `make deploy-app` and `make smoke-test` from a git worktree with no overrides, and OpenTofu refusing to run from a worktree that has no state of its own;
- a check that 80% of a pull request's changed, measured lines are covered;
- the security suite on a plain apt-installed host, a check that recovery points hold no coding-agent login and that a restore keeps owners and modes, `make backup-scope-test`, and a test that every section 24.11 action is named by a test.

Acceptance:

- ticking rows across the four lists and confirming sends one delete request per item, and a failure leaves that item ticked;
- the sets the host keeps (the newest complete set, or with the host's reported floor the newest N nightly sets, Epic 54) cannot be ticked;
- a row 366 days old is deleted by the sweep and a row 364 days old stays, and the worker role still cannot delete from `audit_events` itself;
- `make -n smoke-test` from a worktree reaches the pilot's address and public host;
- a pull request with under 80% of its measured changed lines covered fails the `unit` job;
- `make security-test SECURITY_TARGET=host` passes on a fresh apt-installed host.

### Epic 55 — Quick fixes

Built on `epic/55-quick-fixes`, issues #1695 and #1685. No migration. See section 24.9.

Includes:

- the backup channel claiming the next request after a delete that succeeded, up to 20 requests or 25 seconds since the run started, so deleting several sets takes one run instead of one run each;
- the offsite backup test waiting, with a checked and named failure, for the target's rrsync lock before every connection in its restriction section.

Acceptance:

- four queued deletes finish in one run, each checked, run and reported on its own;
- a delete that is refused or fails ends the run, and a VM that repeats a refused delete gets one request per run;
- a `backup`, `restore_copy` or `import_home` request ends the run after it is reported;
- the offsite test waits on rrsync's lock before every target connection and fails by name if the lock is not released.

### Epic 56 — Agent status, usage and file drop

Built on `epic/56-agent-status`, issues #1707, #1710 and #1709. No migration. See sections 8.5, 9.6, 9.7, 10.8, 24.1, 25.8 and 25.10, and ADR 0068.

Includes:

- a state mark (working, needs input, finished) and an unread mark on each Claude Code or Codex terminal tab, the most urgent state on each project row, and toasts with "Open project" that are not recorded in the notification history;
- a per-user Ask, On or Off setting for operating-system notifications, with the agent and state as the only text;
- a status bar meter of each agent's plan limits (Claude Code through its status line, Codex through `codex app-server`), today's tokens and cost for a student without a plan limit, and a saved warning at 85 percent;
- dropping desktop files and file tree rows on a terminal to type their quoted paths, "Copy path" in the file menu, and F8 reaching toasts from a terminal.

Acceptance:

- each state a hook reports shows on the right tab and project row, and never reaches a browser other than the workspace owner's;
- a finished or needs-input state in a tab the student is not viewing raises one toast, with no notification-history row, and an operating-system notification only when the page is hidden or unfocused and the setting is On;
- with the setting at Ask, choosing On never opens the browser prompt;
- a plan-limit window at 85 percent warns once per reset time, and a student with no plan limit sees today's counts;
- a dropped file lands under `.portikus/pastes/<stamp>/` and its path is typed with no Enter; a name with a control character refuses the whole drop;
- a hook script that cannot reach the receiver exits 0 within a second;
- a second Codex terminal reports its own terminal id.

### Epic 57 — Pilot fixes

Built on `epic/57-pilot-fixes`, issues #1731, #1732, #1725 and #1703. No migration. See sections 7.5, 22.3 and 25.8; the LTI platforms file rule is in docs/OPERATIONS.md.

Includes:

- the saved layout's version read from the ETag even when Caddy has added `-gzip`, and a save queued while leaving a project based on the version the save in flight returned;
- the rebuild notice's title ending with the removed packages as a list in code style, and a copy icon on the command in place of the separate button;
- workspace-agent tests that run their own tmux server keeping it alive, with unique terminal ids, and the hook time test no longer assuming the wall clock never steps back;
- setup failing, with the installed LTI platforms file untouched, when the platforms file the operator named is missing.

Acceptance:

- a layout over 512 bytes saves twice in a row through Caddy;
- the rebuild notice lists each removed package in its title, and the copy icon is reachable by hover, keyboard focus and a touch pointer;
- the workspace-agent unit tests pass with no `server exited unexpectedly` failure, and the hook time test passes when the wall clock steps back;
- a missing named LTI platforms file fails setup and leaves `/etc/portikus/lti-platforms.json` as it was; only a missing file at the default path turns LTI off.

### Epic 58 — Claude Code chat tab

Built on `epic/58-agent-chat`. Migration 0052. See sections 8.3, 9.7, 10.2, 10.8, 24.1, 25.8, 25.10 and 26, and ADR 0069.

Includes:

- a "Claude Code (GUI)" chat tab beside "Claude Code (TUI)", driven by the Claude Agent SDK through a chat host in the tab's tmux session;
- streamed Markdown, a "Worked for" fold, permission and question cards, images both ways, and model, effort and permission pickers with bypass offered;
- history replayed with real turn times, Resume for an ended chat, an owner-only relay that logs and stores nothing, and images downscaled in the browser;
- the .deb build and smoke test checking the SDK and the chat host.

Acceptance:

- a helper, administrator, instructor or share viewer cannot see or attach to a chat tab;
- a card answered in one browser tab clears in the others, and a reattach shows the history with real times;
- an ended chat resumes the same conversation, and no platform SDK binary is in the package;
- the chat smoke check creates a chat tab, receives a snapshot and a plan-mode `settings` event.

### Epic 58.1 — chat fix batch

Built on `epic/58.1-chat-fixes`. Migration 0053. See sections 8.5, 10.8, 24.1 and 25.8.

Includes:

- a Markdown message box (TipTap), an icon Send button, styled pickers, and Send during a running turn;
- session allow rules that are named, listed and revocable, and chat settings remembered per project;
- local images in replies through an owner-only route, a viewer, sent-picture thumbnails and Copy buttons;
- one-line tool rows, starter prompts, a paged question card, a chat that never scrolls its pane, and splits that ask what to open.

Acceptance:

- "Always allow" names what it grants, and a session rule can be revoked;
- a reply image outside the student's home folder, or an SVG, is never served;
- the workspace page never scrolls when focus moves in a chat.

### Epic 58.2 — chat and phone fix batch

Built on `epic/58.2-fix-batch`, with the fix-round pull requests #1822, #1823, #1824, #1827, #1832, #1833, #1834 and #1836 after the first task pull requests. Migration 0054. See sections 8.1, 10.2, 24.4, 24.13, 25.6 and 25.8.

Includes:

- phone drawers: below 56rem the project list and the right pane are slide-over modal drawers over a full-screen work area;
- a composer whose microphone and Send stay on the first line, with short picker labels when narrow, Markdown shortcuts and links, greyed dictation guesses, and a double paste that goes inline;
- tool calls grouped under one disclosure, one byline per run, and a Jump to latest button that never covers a message;
- administrator alerts that survive a worker restart, an install test that registers the mock LMS, and the open Dependabot alerts cleared or dismissed.

Acceptance:

- at 360, 420 and 800 px the work area fills the width, and each drawer traps focus, closes on Escape and returns focus to its button, while a toast and the chat announcer stay reachable;
- a reboot, sign-in spike or full-disk alert is sent once across a worker restart, and again after it clears and returns;
- a newer Incus release is announced once, naming both versions, and again only after the installed version has caught up; a missing or malformed status file sends nothing;
- a link with any scheme but http or https stays plain text in the composer, and a fenced link target cannot start a second link;
- a paste that was sent in a message is never deleted by a later double paste.

### Epic 59 — Agent rows in the left pane, and a chat batch

Built on `epic/59-agents-and-chat`. No migration. See sections 8.2, 9.7, 10.2, 10.8, 11.1, 25.8 and 25.10, and ADRs 0070 to 0073.

Includes:

- a row per agent tab and per subagent under each project in the left pane, fed by a new subagent hook;
- the status bar showing each provider's seven-day plan usage, from a provider-keyed list;
- chat: `/clear` that sticks, `!` shell commands run by the host, deny with a reason, plan approval that names the next mode, `/` and `@` menus with file-name search, syntax colours, read aloud, a files-changed line, and a context meter with a cache timer;
- Insert as text on a long paste's chip, a Pebble test fix, and a `migrateDownTo` test helper.

Acceptance:

- a subagent started by a Claude Code tab appears under its project, and its link opens its tool call in the chat;
- after `/clear`, a reload and a workspace restart both show an empty conversation;
- a `!` command shows its output without starting a turn, and Claude can say what it printed in the next message;
- the first page does not load the highlighter, and a reply's code block does not change size when the colours arrive;
- a hook post never carries a prompt, and read-aloud text never leaves the browser except through the browser's own online voice.

### Epic 60 — Documentation refresh

Built on `epic/60-docs`. Documentation and the in-app Help only. See docs/WORKFLOW.md, "Documentation images".

Includes:

- the in-app Help brought up to date and kept as the source of truth for the guides;
- the README rewritten for evaluators, the student and administrator guides rewritten, and a new instructor guide;
- an accuracy pass over INSTALL.md and OPERATIONS.md;
- `make screenshots`, a committed capture of every documentation image from the end-to-end stack with invented data.

Acceptance:

- every claim in the guides and README matches the code and the Help;
- `make screenshots` runs from a clean checkout, never in CI, and never touches a real database or the pilot;
- no guide, README or Help text names an epic or issue number.

### Epic 61 — UI refresh

Built on `epic/61-ui-refresh`. No migration. See DESIGN.md section 11 and sections 8.1, 8.6, 10.2, 10.8, 13.2, 20.1 and 25.8.

Includes:

- a new look for every student and administrator screen in both themes: warm neutrals, teal actions, a violet agent hue, a type scale, a Badge primitive and the portico logo;
- a context meter and round Send and Stop buttons in the chat composer, and calmer slash menu rows;
- admin pages with clear headings, short intros, a quieter tab strip, and Health and Backups that point at what needs doing;
- a stepped dark theme with code colours that read apart, and the Dex sign-in page in the same look;
- dark versions of the key documentation images.

Acceptance:

- every text and control pairing meets WCAG AA in both themes;
- Memory and Disk stay visible in the status bar, the provider meters stay, and the editor has no minimap.

### Epic 62 — Fix batch after the UI refresh

Built on `epic/62-fix-batch`. No migration. See DESIGN.md sections 6 and 11, ADR 0074 and sections 8.2, 8.3, 9.1, 10.2, 10.8, 11.2, 12.1, 13.1, 18.3, 20.1, 24.1 and 25.8.

Includes:

- phone drawer buttons named "Show projects" and "Show files"; an ended chat tab offering New chat first;
- Dex theme files served with `Cache-Control: no-cache`;
- a model list from Claude Code, a Version picker (default Latest), chats that start at Opus, Medium and Auto, and an always-shown context meter that steps at 25, 50, 75 and 90 percent;
- conversation titles in the left pane and on tabs, with a pencil rename and `/rename`;
- the subagent panel, a read-only view of a running subagent;
- the Agent tool card's plain status for a background launch;
- per-pane zoom for terminals and chats, and a terminal line height of 1.1;
- Monitor rows of 26 px with tinted CPU and memory figures;
- coloured Git letters, folder marks and distinct file-type icons in the Files pane;
- a pencil for Edit checks in the Checks pane.

Acceptance:

- every text and control pairing meets WCAG AA in both themes;
- a chat's title is never logged (ADR 0074).

### Epic 63 — Fix batch

Built on `epic/63-fix-batch`. No migration. See DESIGN.md section 11, ADR 0075 and sections 9.1, 10.8, 11.2, 24.1 and 25.8.

Includes:

- a quiet line in the chat for each permission decision, sent with `card.resolved` and replayed on attach;
- a browser question card for Claude Code's questions in a terminal tab, through a waiting hook, with "Answer in the terminal";
- every terminal view drawn with WebGL, with a DOM fallback;
- a language tag and colour on file icons, and glyphs for PDFs, documents, spreadsheets, notebooks, audio, video, fonts, lock files and secrets;
- two flaky tests made certain (the sealed-secret tamper and the recovery read timeout).

Acceptance:

- only the workspace owner sees or answers a terminal's question, and no question or answer is logged or stored (ADR 0075);
- box characters fill their cells in every terminal view at line height 1.1;
- every file and folder icon meets 3:1 on every row background in both themes.

### Epic 65 — Fix batch with editor colour schemes

Built on `epic/65-fix-batch`. No migration. See sections 13.1, 25.6 and 25.8.

Includes:

- an editor colour scheme setting with Portikus, VS Code, IntelliJ, GitHub, Solarized, Catppuccin and High contrast, each in light and dark;
- Health says "Worker not reporting" when the worker has never reported, instead of "Controller not reachable";
- a terminal's question is announced to screen readers when focus is in another pane;
- database, binary, slides and log file icons, and more file names mapped to icons;
- the design README says what `portikus-console.css` is built from;
- three flaky tests made certain.

Acceptance:

- only Portikus Light and Dark are held to 4.5:1 contrast; each reference scheme matches its published source;
- the scrollbar's Git and problem marks keep the Portikus colours in every scheme.

### Epic 66 — Codex in the chat

Built on `epic/66-codex-chat`. No migration (stored chat settings are JSON). See ADR 0076 and sections 4.4, 10.1, 10.2, 10.8, 24.1 and 24.2.

Includes:

- Codex (GUI), a chat tab driven through `codex app-server`, at parity with Claude Code: pickers, cards, questions, the plan card, `!` commands, titles, steering, history and the files-changed list;
- one chat host core and a driver for each agent behind one interface, with the contract carrying each agent's efforts, permission modes, card decisions and command prefixes as data;
- skills and MCP servers for both agents: `$` and `/` skills, `/mcp` with a read-only server list, one MCP row and one approval card, and MCP elicitations declined with a notice;
- Codex subagent rows in the left pane and in the chat, from managed `SubagentStart` and `SubagentStop` hooks, and Codex's platform settings moved to `/etc/codex/managed_config.toml` so a student's own config cannot replace them;
- switching a chat between Claude Code and Codex mid-conversation, as a handoff with a divider;
- Help, the student guide and a smoke check for the Codex chat.

Acceptance:

- a Codex chat offers the same features as a Claude chat, and what Codex cannot match is stated in Help (section 10.2);
- the host calls `account/read` only to see whether the student is signed in, never keeps or logs the account's email, logs no prompt, reply or file, and writes no lasting Codex rule;
- a swap gives the new agent only its own key and is refused while anything is running.

### Epic 67 — Fix batch for usage savings

Built on `epic/67-fix-batch`. Migrations 0055 (`check_runs`) and 0057 (`coding_agents_auto_update`). See sections 4.4, 7.5, 10.2, 10.3, 13.1, 13.6, 18.1, 22.4, 22.6 and 26.

Includes:

- Claude Code in a terminal seeded once at Opus with medium effort in the student's own settings, and a managed Explore subagent that runs on Haiku;
- Codex's newer multi-agent toolset with a 20-minute floor on `wait_agent`;
- the output of a `!` command capped at 30,000 characters for Claude, and a question before a model or version change in a chat with history, with a fresh chat and handoff as the alternative;
- the Claude Agent SDK upgraded, and the mid-turn caution dropped from Help;
- pane zoom for terminals, chats and file views kept in the student's settings on the server;
- a nightly update of the shared coding agents behind an administrator switch, off by default;
- finished check runs kept and listed as check history in the Checks pane;
- code help for HTML, CSS and JSON from Monaco's in-browser services, and a Format button that says when its server is not ready;
- three flaky tests made certain (Python format, the same-agent swap and the automatic handoff's stop).

Acceptance:

- a student's own default model, effort or Explore agent wins over the seeded one;
- check history keeps at most 20 runs per check and 640 per project, and never logs a check's output;
- the nightly update runs only when the administrator has turned it on.

### Epic 68 — Operation catalog, API keys and the MCP server

Built on `epic/68-catalog-keys-mcp`. Migrations 0058 (`api_keys`) and 0059 (`via` and `api_key_id` on `audit_events`). See ADRs 0077 to 0079 and sections 5.2, 20.4, 24.1, 24.8, 24.11, 24.13 and 27.

Includes:

- the operation catalog: every route is an exposed operation with a name, description, risk and audience, or is on the not-exposed list with a reason, and a test fails for a route that is neither;
- an OpenAPI 3.1 document at `GET /openapi.json`, built from the catalog (closes #1221);
- API keys for administrators and instructors: shown once, stored as a SHA-256 hash, read, write or destructive scope, renewable expiry with reminders, and revoke or expire by the owner or an administrator;
- the Settings page for keys, the administrator's page to expire or revoke one key, one person's keys or every key, and a `via` column in the Audit tab;
- an MCP server at `/mcp` with named tools, `find_operation` and `run_operation`, which runs operations in process as the key's owner.

Acceptance:

- a student can never make or hold a key, and a key never reaches the never list;
- each operation, run through the catalog, gets the same answer as its HTTP route for each role and scope;
- every key request is audited with how it arrived, except one refused by the per-key rate limit.

### Epic 69 — Built-in AI

Built on `epic/69-builtin-ai`, issues #2068 and #2018. Migrations 0060 to 0064 (`via` allows `assistant`, `ai_settings`, assistant conversations, events and approvals, `ai_usage_days`, model prices, runs and proposals). See ADRs 0080 and 0081 and sections 20.5, 24.1, 24.8, 24.11 and 27.

Includes:

- the AI tab: provider, base address, model, a sealed write-only key, the privacy notice and its acceptance, token limits, a Test button, and an offer to allow the provider's host through the proxy;
- the assistant panel for administrators, and for instructors on the course page: it acts as the signed-in person through the operation catalog, stops at approval cards for changes, asks for a typed confirmation for destructive work, and previews bulk work as one card;
- Diagnose buttons that open a read-only conversation, and answers from the guides the package carries;
- "Who is stuck?" (`courses.stuck`) for a course;
- the Pricing tab with a weekly check that proposes rows for the restart estimate, and token use in the Agents tab.

Acceptance:

- a student, and a request with an API key, is refused at every assistant route and socket;
- each operation, run through the assistant, gets the same answer as its HTTP route for each role;
- the key is never in a log, an audit row, a view or an error, and no conversation is ever logged;
- CI never calls a real model.

### Epic 70 — Built-in AI extras

Built on `epic/70-ai-extras`, issues #2069 and #2090. Migrations 0065 to 0067 (the output price on model prices and proposals, the alert explanation columns and settings, `settings.digest_sent_at`). See ADRs 0079 (amended) and 0082 and sections 20.4, 20.5, 24.1 and 24.11.

Includes:

- an output price per million tokens in the price table, the price check and the Pricing tab, and a dollar estimate on the Agents tab's built-in assistant usage and in the weekly digest;
- MCP resources (the guides a role may read, and a health snapshot for administrators) and prompts (`diagnose_workspace` and `diagnose_health` for administrators, `who_is_stuck` for instructors);
- a **Help me set this up** button on the LTI and sign-in pages that opens a read-only setup conversation for administrators;
- alert explanations: an off-by-default fixed pipeline in the API that adds a short plain-text explanation to administrator alerts, bounded by an hourly and a daily limit, with a second off-by-default switch that adds it to email and Pushover alerts, and the privacy notice at version 2;
- a weekly digest notification for administrators, built by code with no model call;
- the assistant refusing a message that looks like a secret, and the usage guard's alert no longer naming a student;
- an Instructor Guide section on asking a coding agent in the instructor's own workspace to draft a project's checks and starter files.

Acceptance:

- the unasked model call has no tools, never runs while its switch is off or the notice is not accepted at the current version, and stays inside its limits and the monthly cap;
- the worker holds no AI key, and the forwarder only appends stored text;
- a resource or prompt a role may not use is neither listed nor readable, and reading one changes nothing;
- the setup conversation is refused for anyone but an administrator and asks for no secret, and a pasted secret is neither stored nor sent;
- dollars are shown as an estimate from an exact price row, never used as a limit, and cached tokens are not charged twice.

### Epic 71 — Test reliability fix batch

Built on `epic/71-test-reliability`, issues #2098, #2125, #2126, #2045 and #2074. No migration. See sections 24.11 and 30 and STACK.md section 13.

Includes:

- unit tests that wait on gates, held timers and stand-ins instead of wall-clock bounds, with a longer timeout only where the work is real;
- a CI package install that falls back to a second Ubuntu mirror when the first fails;
- a smoke check that holds presence through its late terminal and chat checks, so the grace period cannot stop the workspace part-way through;
- one `api_key.used` row for each MCP tool call, and a workspace detail whose recent activity leaves out `api_key.used` rows.

Acceptance:

- the changed unit tests pass repeatedly under heavy CPU load;
- an MCP tool call, run or refused, writes exactly one `api_key.used` row naming its operation, and a request that runs no operation keeps its own row;
- the full smoke check passes three times in a row on a fresh rehearsal host.

### Epic 72 — Small fixes batch

Built on `epic/72-small-fixes`, issues #2129, #2109, #2140 and #2141. No migration. See sections 4, 5.3, 20.5 and 24.11.

Includes:

- a **Send a test site alert** button in the Alert explanations group of the AI page, limited to 3 an hour for each administrator;
- a line in the agent instructions telling coding agents to run only the changed Playwright specs, with two workers;
- set-password links created in the same millisecond leaving exactly one valid, the one with the highest id;
- Remove on a Dex user committing the disable, the audit row and key revocation first and deleting the Dex password after, so a failed Dex step leaves the account disabled and a second Remove finishes the job. The `dex_user.removed` row is written after the password is deleted.

Acceptance:

- a test site alert is explained and forwarded exactly as a real one, and a second test is never hidden by the title limits;
- of any tied set-password links, exactly one works, whichever supersede runs first;
- a failed Dex call or commit never leaves an enabled account with no password.

### Epic 73 — Fix batch from the open items

Built on `epic/73-fix-batch`, issues #2150 to #2155. No migration. See sections 5.3, 10.2, 10.8, 11.2, 13.6 and 25.8.

Includes:

- the chat's sign-in button selecting an open terminal tab of the agent, and opening one only when none is open;
- Codex subagent panels titled by the first line of their prompt, from the chat and from the left pane;
- the terminal question's "Answered in the terminal or timed out" notice staying until it is closed or a new question arrives, with a **Dismiss notice** button;
- a **Show more folders** button in the Move to dialog, and a file viewer lookup that pages past the first 2,000 entries;
- a failed account email revoking the link it issued, for an administrator's send and for the self-service reset;
- turning a code help language off closing that language's open sockets.

Acceptance:

- with a Claude or Codex terminal tab open, the sign-in button selects it and creates no second one;
- two Codex subagent panels started from separate rows have different titles when their prompts differ;
- the notice is still shown long after the old timer would have cleared it;
- a file far down a folder of more than 2,000 entries keeps its version in the viewer, and Move to reaches folders past the first page;
- after a failed send the new link does not work and older links still do;
- an open language-server socket closes with 4416 when its language is turned off, and sockets of other languages stay open.

### Epic 74 — Side conversations in the chat

Built on `epic/74-side-chat`, issue #2110. No migration and no API change. See sections 7.6, 10.2, 24 and 25.8, and ADR 0083.

Includes:

- `/btw` in a Claude Code (GUI) or Codex (GUI) chat tab opening a side conversation in a resizable split inside the chat pane, with its own text-only box, Stop and Close, offered only when the host lists `btw`;
- side answers drawn from the main conversation as it stands, which never enter it or steer the running turn, with Claude's side question run without tools and Codex's run in an ephemeral, read-only fork made again for each question;
- the chat host keeping the side conversation in memory and replaying it when a browser attaches, so it survives a reload, and ending it on close, `/clear`, an agent swap, a host restart or a workspace stop.

Acceptance:

- a side question asked during a running turn is answered, and the main transcript, the tab's state, the permission cards and the context meter gain nothing;
- a side conversation changes no file and opens no permission card, and an MCP tool call that needs approval is refused;
- a reload keeps the side conversation, finished or still running, and a host that does not list `btw` is never sent a `side.*` message;
- nothing from a side conversation is written to disk or logged.

### Epic 75 — Pick an element in the preview, and side pane focus

Built on `epic/75-element-picker`, issues #1708 and #2176. No migration. See sections 10.2, 14.6, 24 and 25.8, ADR 0084 and BROWSER-HANDLING.md section 12.1.

Includes:

- an embedded preview opening a Portikus wrapper page at `/__portikus/frame/` on the preview origin, served by Caddy behind the preview login check, which holds the student's app in an inner frame and carries the picker;
- a pick button in the Preview toolbar: the student chooses an open agent terminal or chat, then points at an element by pointer or keyboard, and its trimmed HTML, matching CSS, computed values and a screenshot arrive as `picked-element.md` and `picked-element.png` in the drop folder, typed into the terminal without Enter or attached to the chat;
- a side answer in a chat keeping keyboard focus across a reconnect, by falling back to the side composer or Stop.

Acceptance:

- only the wrapper page can send a pick: another origin, the student's inner window, a message outside pick mode and a second pick are all refused;
- the wrapper page opened as an ordinary tab, without a preview session or with a `Sec-Fetch-Dest` other than `iframe`, is refused, and an application with a service worker still works inside it;
- nothing in a pick chooses the file path, the agent or a keystroke, and a forged page path, a picture that is not a PNG and one that is too large are kept out of the files;
- picking works from the keyboard, announces what is highlighted and the delivery, and passes the accessibility checks;
- the pick button is hidden in a Traditional course and in an instructor's live-help view;
- after a reconnect, focus in a side answer falls back to the side composer, or to Stop while a question runs, and never to the page body.

### Epic 76 — Portikus behind a Cloudflare Tunnel

Built on `epic/76-kitestring-lab`, closing #1236. No migration. See sections 6.4, 7.2, 7.3, 9.2, 14.6, 15.6, 15.8, 20.1, 21.12, 24.3, 24.7, 24.10 and 24.13, ADR 0085 and docs/INSTALL.md, "Behind a Cloudflare Tunnel".

Includes:

- the `trusted_proxies` setting, with Caddy believing `CF-Connecting-IP` from listed sources only and the firewall skipping them;
- a preview suffix that may be a registrable domain of its own, with a partitioned embedded cookie, a bootstrap page, a blocked-cookie page that offers a new tab, and a second DNS account for the preview wildcard;
- never-shared-cache headers on previews and the API, and long-lived headers on the hashed web bundle;
- WebSocket pings, clone, duplicate, restore, LTI starter and recovery-point creation as background operations, and a zip download that streams and holds presence;
- an install test through a stand-in `cloudflared`, and measurements on a lab VM through a real tunnel.

Acceptance:

- a request from a listed proxy carries the real client address to the API, and the same header from any other source is ignored;
- an embedded preview on another site keeps its session across reloads, a preview in its own tab works in every browser, and a browser that refuses the cookie is offered the preview in its own tab;
- no preview or API response is stored by a shared cache;
- no request waits more than 100 seconds for its first byte, and a browser WebSocket idle for minutes stays open;
- a download in progress keeps the workspace from stopping.

### Epic 77 — Fix batch after Epic 76

Built on `epic/77-fix-batch`, closing #2214, #2219, #2196, #1829 and #1263. No migration. See sections 9.1, 15.6, 15.8 and 25.8.

Includes:

- Space typing a space in the terminal on iPad Safari with a hardware keyboard;
- a restore refused for a pending operation answering a plain 409 and recording no operation;
- a labelled menu named by its label, so the pick menu reads "Send the picked element to";
- monaco-editor 0.58.0, which bundles DOMPurify 3.4.17.
- the `PORTIKUS_VERSION` pin tested between two published releases, the smoke and security suites brought up to Epic 76's background recovery points and bootstrap page, and workspace image version 2026.10.7.

Acceptance:

- a plain Space in a terminal is cancelled and types exactly one space, Ctrl+Space still sends NUL, and a composing Space is left alone;
- a refused restore leaves no operation record and keeps the last finished one, and a repeat during the check gets the same answer;
- the pick menu's accessible name is "Send the picked element to", and focus returns to a menu's trigger after its dialog closes;
- the editor specs pass unchanged on Monaco 0.58.0.
- on the rehearsal VM, 0.1.1910 rolls back to 0.1.1887 and forward again, and the full smoke passes with no skips on image 2026.10.7.

### Epic 78 — Fix batch after Epic 77

Built on `epic/78-fix-batch`, closing #2239, #2238, #2228, #2236 and #2241 (#2233 was closed as not needed: no smoke step waits on the Codex setting). No migration. See sections 5.1, 15.8, 24.13 and 25.8.

Includes:

- two-step setup going on to the next unmet gate, so the page no longer hangs when acceptable use is still owed;
- a show-or-hide password button on the Dex sign-in page;
- a repeat of "Make a recovery point" joining the first request;
- the security suite's Internet control probe dialled alone before the parallel sweep;
- `postgresql_alter_system` in place of the deprecated `postgresql_set`.

Acceptance:

- an account with a Portikus password that owes acceptable use sets up two-step sign-in and lands on the acceptable-use page;
- the password button toggles the field, keeps the value and cursor, and is there again after a wrong password, on the real Dex page;
- a repeat create during the checks gets 202 with the same operation or the same refusal;
- on the rehearsal VM, the full smoke passes with no skips, the inner-Docker Internet control check passes on two security runs, and setup prints no `postgresql_set` warning and reports no change for that task on a rerun.

### Epic 79 — Fix batch after Epic 78

Built on `epic/79-fix-batch`, closing #1240, #2231, #2232 and #2247. No migration. See sections 21 and 24.3.

Includes:

- lab VM 140 as the development and test target until the class starts, with the `lab-deploy` skill;
- the smoke and security suites running Incus and LVM through `sudo -n`, and skipping the public-site probe control when the host forwards the public port to another VM;
- `make rehearsal-snapshot` and `make rehearsal-rollback`;
- a nightly rehearsal run against each new published release, reporting by GitHub issue and Pushover, holding one lock shared with `make rehearsal-up` and `make rehearsal-destroy`;
- the preview bootstrap page's `frame-ancestors` following the grant's presentation;
- the preview gateway removing every `Domain` attribute from a student server's `Set-Cookie` headers and emptying any that names the Portikus preview cookie, WebSocket upgrades included.

Acceptance:

- on the rehearsal VM, the full smoke passes with no skips under `sudo -n`, and the security suite reports the probe control as not applicable when the host forwards the public port elsewhere;
- a rollback to the snapshot returns the VM to a state where sign-in works without reinstalling;
- a tab grant's bootstrap answer carries `frame-ancestors 'none'` and an embedded grant's carries the Portikus origin alone, while Safari's Open in new tab still works;
- on the rehearsal VM, a cookie a student's server sends with a `Domain` comes back host-only, on a normal response and on a WebSocket upgrade, and one named as the Portikus preview cookie never reaches the browser.

### Epic 80 — Fix batch from the lab VM chat check

Built on `epic/80-fix-batch`, closing #2268, #2269, #2270 and #2272. No migration. See sections 8.3, 10.8, 13.5 and 25.10, and ADR 0070 item 5.

Includes:

- the empty work area opening each agent's GUI chat;
- a subagent row and the chat's subagent panel staying working while the subagent waits on a background job it started (for Claude Code, from its hooks and the SDK's background task set, with Monitors excluded);
- a closed preview tab staying closed across a reload;
- read-aloud volume and speed as per-student settings.

Acceptance:

- against real Claude Code, a subagent row stays working through early stops and resumes and finishes at the real end;
- a closed preview tab is not back after a reload, and read-aloud settings follow the student to another browser.

### Epic 81 — Fix batch from the 2 December 2026 code audit

Built on `epic/81-audit-fixes`, closing #2291, #2297 to #2305 and #2332. No migration. See sections 5.2, 10.8, 24.6, 24.7 and 24.10.

Includes:

- ten defects fixed, among them plain-text deny reasons and plan answers in a Codex chat, a Claude chat's effort following a model change, the keys after `/mcp`, admin tabs that keep their data when a poll fails, duplicating a project through a temporary folder, and searching and watching root files whose names start with `..`;
- twelve refactorings that give each duplicated rule one home, among them the routes only Caddy may call, who counts as staff, path containment in the workspace agent, and the project slug rule.

Acceptance: each issue's own check passes as a unit, API or Playwright test, and the refactorings change no pinned behaviour.

### Epic 82 — Second fix batch from the 2 December 2026 code audit

Built on `epic/82-audit-batch-2`, closing #2306 to #2330, #2333 to #2335 and #2363 to #2365. No migration. See sections 21.12, 24.1, 24.13 and 25.8.

Includes:

- workspace starts that no longer lose about 30 seconds on Incus 7.7, because the controller ends an exec on each stream's end frame;
- thirteen defects fixed, among them retrying a multi-file delete or move that failed part-way, and a start retried during a stop carrying on;
- one request queue with one acceptance rule for the five root jobs (#2312), and a shared systemd hardening baseline for every service (#2335);
- the design type scale as Tailwind's text scale with the design's line heights, and the rehearsal VM as the Makefile's default target.

Acceptance: the smoke test times a workspace start, each issue's own check passes, and a packaging test pins every unit's sandbox lines.

### Epic 83 — Security batch 1: sign-in and sessions

Built on `epic/83-security-sign-in`, closing the 17 sign-in and session issues of the December 2026 security review (#2413, #2414, #2420, #2425 to #2429, #2465, #2478 to #2480, #2486, #2493, #2498, #2507 and #2508). Migrations 0068 to 0072 (section 26). See sections 5.1, 5.3, 20.3, 20.4, 24.11 and 24.13.

Includes:

- the session lifecycle of section 5.3: a 30-minute idle limit, a 12-hour limit, and a new session ID at sign-in, at each gate and at each step-up proof;
- a fresh second-factor proof for sensitive staff actions, asked every time for the backup key export and the root shell;
- reset links cancelled and other sessions ended on any credential change, and one-time tokens that work once;
- alerts and an undo for staff changes made with an API key, and destructive keys that expire within 30 days;
- accounts bound to their upstream issuer, and a request ID on every audit row.

Acceptance: each issue's tests pass, including the authorization matrix with a staff API key, and migrations 0068 to 0072 run on a copy of real data.

### Epic 84 — Security batch 2: previews, connections and browser

Built on `epic/84-security-previews`, closing #2411, #2416, #2423, #2435 to #2438, #2462, #2463, #2466, #2487, #2488, #2501 to #2503, #2505 and #2506. No migration. See sections 5.3, 13.4, 14.4, 14.6, 14.9, 24.3, 24.7 and 24.10, and ADR 0086.

Includes:

- API sockets that close within 2 seconds of their session or role going, and a helper's preview traffic through a loopback relay in the API;
- preview WebSocket upgrades only from their own preview's origin, and strict host name parsing;
- the Caddy preview limits (100 MB bodies, 2 minutes for an upstream to answer) and cache rules pinned by tests;
- one stated policy each for terminal links, Markdown links and the PDF budget.

Acceptance: on the rehearsal VM, a sibling-origin upgrade is refused and audited, and a helper's preview stream closes within 2 seconds of losing access while the student's own stream keeps flowing.

### Epic 85 — Security batch 3: isolation and infrastructure

Built on `epic/85-security-isolation`, closing #2412, #2418, #2421, #2446 to #2451, #2456, #2464, #2470, #2491, #2492, #2494, #2495, #2511 and #2542 to #2544. No migration. See sections 16.6, 23.5, 23.6, 24.1, 24.4, 24.8, 24.9, 24.10 and 25.2.

Includes:

- a workspace start that refuses an instance whose effective Incus settings differ from the production profile, and workspace addresses only from the bridge's DHCP lease;
- an egress helper that caps its request read and rolls a failed apply back;
- SSH host keys checked on every remote path, and the security suite as a release gate (section 30, Gate C);
- the load test's noisy-neighbour phase in each release's nightly rehearsal.

Acceptance: on the rehearsal VM, the smoke and security suites pass, and a drifted instance is refused at start.

### Epic 86 — Security batch 4: LTI and courses

Built on `epic/86-lti-courses`, closing #2410, #2415, #2430 to #2434, #2467, #2475 and #2481 to #2485. Migrations 0073 to 0077 (section 26). See sections 5.1, 5.2, 7.2, 24.1, 24.11 and 24.13, and ADRs 0025, 0057 and 0058.

Includes:

- one LMS registration per issuer, and stricter launch, key-set and Deep Linking checks;
- a daily 04:00 roster sync that sends its credential only to the registration's approved origins;
- closing and reopening a course, which leaves its students only a download page;
- shares that name one course, and staff authority that follows current LMS roles.

Acceptance: on the rehearsal VM, a clean install passes every install, upgrade, backup and restore step, and the course close, remove and roster Playwright specs pass.

### Epic 87 — Security batch 5: AI and MCP

Built on `epic/87-ai-mcp`, closing #2397, #2417, #2419, #2458 to #2461, #2468, #2469, #2477, #2496, #2497, #2499 and #2500. Migration 0078 (section 26). See sections 8.5, 10.6, 20.4, 20.5, 24.1 and 24.13.

Includes:

- one destination table for every outbound call, with its own timeout and size limit and no redirects;
- one monthly-cap check for every paid model call;
- secret masking, untrusted-text markers and approval cards bound to the proposing session for 30 minutes;
- institution-provided coding-agent keys that never reach a workspace in production.

Acceptance: an upgrade from the previous release runs migration 0078 and keeps the saved AI key, and on the rehearsal VM the smoke and security suites pass.

### Epic 88 — Security batch 6: workspaces and files

Built on `epic/88-workspaces-files`, closing #2439 to #2443, #2445, #2476, #2489, #2490, #2504 and #2509; #2444 is cut to the half that needs no broker, and #915 is answered by a proposal only. Migration 0079 (section 26). See sections 7.6, 11.2, 12.1, 13.5, 18.1, 18.3, 24.1, 24.2, 24.6 and 24.8.

Includes:

- the workspace agent working through held directory handles, and shared reads and reads of secret-looking paths that refuse hard-link aliases;
- staged and counted zip extraction, and Git status and diff that run nothing a repository names;
- a replaced project directory, known by its inode and creation time, read as missing;
- budgets for file relays, editor reads and saves, workspace sockets and project rows.

Acceptance: each issue's tests pass, including the filesystem-escape cases for hard links and replaced directories.

### Epic 89 — Security batch 7: data and operations

Built on `epic/89-data-operations`, closing #2404, #2405, #2422, #2424, #2452 to #2455, #2457, #2471 to #2474 and #2540 to #2547; #2403 and #920 are answered by a proposal only, and #2541 stays open for the VM 140 load test. Migrations 0080 to 0082 (section 26). See sections 5.3, 24.4, 24.9, 24.12, 24.13 and 25.10.

Includes:

- restores that check and consume only a private copy of the set, keep the second-factor key out of process arguments, void keys, invitations and reset links, and raise a restore notice for administrators;
- the Backups tab's read-only status of the off-site copy, and backup key uploads that keep the key and its recipients together;
- student data deleted after an administrator's retention period, with a warning 30 days ahead and a hold per student;
- step-up proofs for removing or renaming a second factor, an alert when a newer Incus is available, `sudo portikus versions`, and a monthly report of hand-pinned components behind upstream.

Acceptance: each issue's tests pass, a restore on the rehearsal VM shows the notice and revokes the keys, and the retention job deletes only a warned, past-due student with no hold.

### Epic 90 — Fix batch 90: bugs and small fixes

Built on `epic/90-fix-batch`, closing #2369, #2406, #2538, #2568, #2569, #2593, #2598, #2599, #2601, #2619, #2622, #2636, #2664, #2665 and #2694; #2642 stays open. No migration. See sections 5.2, 5.3, 10.8, 11.6, 12.6, 14.6, 18.1, 20.4, 23.5, 24.3 and 25.8.

Includes:

- processes the agent starts for a student get the student's environment, without the agent's `NODE_ENV`, and a request refused for the cookie a sign-in gate just replaced is sent once more;
- a resumed chat's context meter starts from its saved figures, an approval card's notice is said once, and a diff of an unchanged file says "No changes";
- the file tab shows `ico`, `bmp`, `avif` and `apng` and plays common audio and video up to 50 MiB, and the Preview frame's backdrop follows the theme;
- preview WebSockets between a workspace's own ports, a clear page for a request with no preview cookie, price sources that take a query string, a removed person listed once with one lift, and a create on an existing instance recognised from Incus 7.7's reply.

Acceptance: each issue's tests pass, and on the rehearsal VM a check run from a project sees no `NODE_ENV` from the agent and re-provisioning a workspace whose instance exists logs no failure.

### Epic 91 — Fix batch 91: operations and hardening

Built on `epic/91-operations-hardening`, closing #2716, #2707, #2690, #2646, #2624, #2539, #2444, #920, #915 and #767, and the roll-up #2510. Migrations 0083 to 0085 (section 26). See sections 5.1, 5.2, 5.3, 10.6, 18.3, 19.4, 20.1, 22.3, 23.5, 24.1, 24.2, 24.8, 24.11, 24.13, 25.8 and 25.10 and ADR 0087.

Includes:

- per-student coding-agent provider keys, uploaded as a CSV, sealed, revocable, and delivered only to the owner's own launch;
- incident actions for administrators (an audit export, an audit retention hold, ending every session and a staff-only switch) and `sudo portikus rotate-secrets`;
- an administrator's process stop and kill that go through the workspace controller and are judged from the host, with the agent's protected list gone;
- LDAP carry-over to a new directory and removal of single sign-on and LDAP accounts, and linking accounts that keeps a course removal in force;
- a per-workspace network bandwidth cap, the reinstall list that stays after a dismissal with Run now, a Search settings box with a `/` shortcut, and libvirt provider 0.9.

Acceptance: each issue's tests pass, and on the rehearsal VM the smoke and security suites pass, an administrator's stop is judged from the host while a fake listener holds the agent's port, the bandwidth cap test passes, and each rotated secret is proved by its reader.

### Epic 92 — Security batch 8: app code

Built on `epic/92-security-batch-8`, closing #2753, #2754, #2757, #2759 to #2766, #2768 to #2772, #2779 to #2784, #2789, #2792, #2795 and #2801; #2786 and #2803 are served in part (the infrastructure part of #2786 and the Go toolchain line of #2803 are Epic 93's). Migrations 0086 and 0087 (section 26). See sections 5.2, 5.3, 6.4, 10.6, 13.6, 20.3, 24.1, 24.2, 24.3, 24.5 to 24.9, 24.11 to 24.13 and 25.10.

Includes:

- status pushes to a browser socket through one bounded sender, chat-image reads that take a file relay slot, workspace-agent folder upkeep and chat-image reads that walk from held directory handles, and terminal and message pipes that keep agent text out of responses and logs and cap the frames queued before the handshake;
- sessions and sign-in: a step-up check that refuses a session whose row has gone, a link that checks the upstream namespace and a sign-in that fails closed on an unreadable site view, a sign-out that ends a just-rotated session, a re-enable that reads a locked row, and throttle audit rows that carry the request ID;
- LTI and courses: a launch that cannot undo a course removal, a roster with an unreadable next page that fails safely, per-member `course.role_changed` audit rows and the 30-second key-set backoff; a retention claim that locks the student's course rows without blocking a launch;
- coding-agent keys that refuse a key reused or built in, the escaped `private_key` form masked, and denied MCP audit rows that keep no free-text name or raw user agent;
- a root shell that hangs up 60 seconds after its last good session check even when a check never answers, a lifecycle transition that writes its state and its audit row in one transaction, a workspace hold that spends the lifecycle budget, and a preview registry that clears its listener list when the agent connection closes;
- Monaco's `dompurify` at 3.5.0 and code-help links limited to http and https, a monthly pinned-versions report that also covers Dex, the bundled Node line and distrobuilder, and an external port check that scans every address and fails when a scan does not finish.

Acceptance: each issue's tests pass, and the epic head's push run and the epic pull request's run pass in full, including the browser tests.

### Epic 93 — Security batch 9: infrastructure

Built on `epic/93-security-batch-9`, closing #2755, #2756, #2758, #2767, #2773 to #2777, #2785, #2786 (with Epic 92's part), #2788, #2790, #2791, #2793, #2794, #2796 to #2800 and #2802; #2787 is fixed in part (#2832 follows) and #2778 stays open. Migrations 0090 to 0092 (section 26). See sections 19.4, 20.3, 21.13, 24.2 to 24.5, 24.7 to 24.10 and 24.12.

Includes:

- Caddy v2.11.9 and Dex v2.46.1, Dex built on a pinned Go toolchain, Caddy logs with no ticket, query or credential header, the main site's `Permissions-Policy` and `Cross-Origin-Opener-Policy`, a private element-picker wrapper and a bound of 512 open preview requests per workspace port or helper relay;
- workspace isolation: IPv6 filtering, no Squid relay to the VM's own addresses, no Incus autostart checked at each start, and a per-workspace DNS budget;
- a daily re-check of a stored Docker Hub credential, and kept staff-change alerts that also reach the install-time channels in `notify-operator.json`, retried from a per-row mark;
- backup retention credit only for a set whose signed manifest verifies and whose payloads are present, a key export that reads the key once, and an audit purge that honours a hold committed while it runs;
- Incus held back from routine upgrades, Node without npm, `sudo portikus versions` reporting the running binaries, a purge that removes Dex's directory, and a release workflow with a fresh-repository path for rotating the apt signing key.

Acceptance: each issue's tests pass, and on the rehearsal VM the smoke and security suites pass and each proof the plan named holds.

### Epic 94 — Fix batch 94: bugs, small features and preview streams

Built on `epic/94-fix-batch`, closing #2862, #2871, #2749, #2845, #2846, #2847, #2863, #2747, #2857, #2868, #2869, #2872, #2728, #2832, #2787 and #2867. No migrations. See sections 5.1, 5.2, 7.2, 10.8, 13.6, 18.2, 20.1, 24.2, 24.6, 24.7, 24.10, 24.11 and 25.8.

Includes:

- chat shell output that renders ANSI colours, bold and dim as styled text and drops every other control sequence, and file names in Claude's replies that open the file;
- code help that clears missing-module errors after a dependency install, through one watcher for each TypeScript session;
- Running pane labels that use the program name for a student's own processes, and a backup host's first report that keeps an open key upload dialog;
- an admin-only page, a workspace-not-found view and the last project opened, and standalone pages that focus their heading;
- a project download size check that stops with the browser, a masked and capped user agent on the `assistant.used` audit row, and a read budget on each agent's status socket;
- every preview stream, the owner's and a helper's, through the API relay, closed when its session or a gate ends, with a limit per workspace and a gateway limit that never refuses a workspace below 32 open connections (ADR 0088);
- stable tests for the right pane, step-up, slow project operations and element picking.

Acceptance: each issue's tests pass, and the epic head's push run and the epic pull request's run pass in full, including the browser tests; on the rehearsal VM the smoke and security suites pass.

### Epic 95 — Fix batch 95: framework previews and Health tests

Built on `epic/95-fix-batch`, closing #2895 and #2875 (#2642 was closed as not reproducible). No migrations. #2903 and #2778 landed as their own pull request into main (#2911). See sections 14.5 and 25.8, and docs/BROWSER-HANDLING.md sections 12 to 14.

Includes:

- a platform-owned `/etc/portikus/workspace.env`, written at every start from the same list as the login profile and read by the workspace agent's unit before the operator's `agent.env`, so the coding agents' processes get the preview variables;
- allowed-host variables for Vite (and Angular, Nuxt, SvelteKit, Astro and React Router on it), Angular server rendering, Rails, Create React App and uvicorn, and a Jupyter config that allows the preview host;
- preview refusal hints for Django, Rails and webpack-dev-server 4, and one line each for Next.js 16, webpack, Vue CLI, Django and Laravel in the student guide, Help and agent instructions;
- Health heat map owner links at the 24 px target size, and stable heat map and pool chart tests.

Acceptance: each issue's tests pass, and the epic head's push run and the epic pull request's run pass in full, including the browser tests; on the rehearsal VM the smoke and security suites pass, and a Vite dev server started from a login shell or with only the agent's environment answers its preview.

### Epic 96 — Fix batch 96: code audit defects and docs

Built on `epic/96-audit-defects`. It closes no GitHub issues: the findings came from the 2026-12-11 code audit, and its leftovers were filed as #2920 to #2935. No migrations. See sections 5.1, 5.2, 6.4, 7.3, 7.6, 8.3, 8.5, 9.7, 10.2, 10.8, 11.6, 12.6, 13.5, 14, 15.10, 16.6, 19.4, 20.1, 20.4, 21.12, 24.2, 24.3, 24.6, 24.9, 24.11, 25.3, 25.8, 25.10 and 27.

Includes:

- unsaved edits kept after a failed or conflicted save and asked about when a file pane closes, and file saves that never replace the original with a short write;
- the agent's small-file reads in one bounded reader, so a pipe at `~/.codex/AGENTS.md` cannot hang it, and a Claude chat cleared under Codex that no longer comes back after a swap;
- one root job submit order that writes the audit row before the request file, for the site, certificate, alerts, image and Docker jobs;
- Codex chats that keep handoff notices across a reload and wait for the start-up handshake, diffs with two near-limit sides or a file in a deleted folder, a `COPY_FAILED` message for a failed copy, and a terminal resize that arrives during the history capture;
- a workspace socket dropped during setup that leaks nothing, project retries that join only a true retry, worker limits and idle stop that follow a change, and a 3.5-second wait for a port probe;
- network dialogs that save against the version they opened with, and the upload Replace toast, usage help, Trends range and voice wording fixes;
- deploy, package and CI fixes, and four flaky tests fixed, one of them a submenu that reopened after Escape;
- SPEC.md, the ADRs, the operator docs, the guides and Help made to match the code.

Acceptance: each finding's tests pass, and the epic head's push run and the epic pull request's run pass in full, including the browser tests; on the rehearsal VM the smoke and security suites pass.

### Epic 97 — Fix batch 97: code audit refactors

Built on `epic/97-audit-refactors`. It closes no GitHub issues: the findings came from the 2026-12-11 code audit, and its leftovers were filed as #2920 to #2935. No migrations. See sections 5.2, 6.4, 9.7, 10.8, 20.4, 20.5, 24.1, 24.7, 25.8, 26 and 27.

Includes:

- one socket relay core for the terminal and message pipes, so queue caps, backpressure, the session re-check and close handling live in one place;
- one live-help access rule and one presence rule, shared by the gate and the preview relay's re-check, and one account lock order with one last-administrator refusal for demote, disable and key-change undo;
- the controller's start options taken from the contract, assistant socket frames read once through a schema, one egress policy reader for the worker, and Claude settings changes worked out by a pure function;
- one background ticker for the API's scheduled jobs, one capped reader for agent replies, and a CI check that the Debian package runs on Ubuntu 24.04's glibc;
- `packages/events` merged into `packages/contracts`, one naming rule for test-only files shared by the coverage config and the linter, and a test that pins the copied theme colours to `theme.css`;
- every status chip on `Badge`, with `.pk-tag` deleted;
- off-scale type sizes snapped to the type scale, with theme tokens for the admin title, admin heading, overline and stat value levels;
- one `Switch` in `packages/ui` for the seven on and off settings, 36 by 20 px, with a sliding thumb that becomes instant under reduced motion.

Acceptance: each refactor's pinning tests pass unchanged; the visual changes match the rulings, with before and after screenshots; the epic head's push run and the epic pull request's run pass in full, including the browser tests; on the rehearsal VM the smoke and security suites pass.

### Epic 98 — Fix batch 98: the remaining audit defects

Built on `epic/98-audit-defects`, from the defects the 2026-12-11 code audit left open (#2920 to #2924), the production-build editor test (#2952), the UI drift lint guards (#2994) and the test cleanups (#2935, finished in #3015). One migration, 0093 (`workspaces.errored_at`). See section 13.3 and docs/DESIGN.md, "Type".

Includes:

- API defects: the preview stop message, a settings audit row and the lost settings update, unreadable site files, the project cap and listing cut, the Docker rollback, terminal listing, archive against start, price decisions, image audit and layout bytes;
- workspace agent defects: Codex limits read with the student environment, failed Git probes as errors, concurrent moves, Stop before Codex sends a turn id, simultaneous `!` commands, and language server and directory paging fixes;
- controller, worker and shared package defects: holds, the start retry clock, caller timeouts, the presence TTL, late alerts and pruning;
- web defects: composer heading size, drag order, closing a tab after a reload, the unknown-outcome warning, Enter on a disabled Create, a second Enter in the network dialogs and a profile link changed during a save;
- infrastructure defects: backups, install answers, the rehearsal, image aliases, the apt package record and disk growth;
- a file renamed over an open file keeps its unsaved text without a false conflict, and `pnpm lint` runs `scripts/check-ui-drift.mjs`, which fails on a returned `pk-tag` class, a hand-made switch or an off-scale font size;
- test cleanups: API, worker and web tests on shared worlds and helpers, and browser tests that wait on real conditions.

Acceptance: each issue's tests pass, and the epic head's push run and the epic pull request's run pass in full, including the browser tests; on the rehearsal VM the smoke and security suites pass.

### Epic 99 — Fix batch 99: the audit refactors and three new defects

Built on `epic/99-audit-refactors`. It closes #3023, #3022, #3019 and #2925 to #2934: the refactors the 2026-12-11 code audit left open, and three defects found since. No migrations. See sections 6.4, 7.6, 9.6, 9.7, 11.2, 18.2, 18.3, 20.1, 24.6, 24.12 and 25.8, and STACK.md section 13.

Includes:

- the workspace agent's one `/proc` stat parser and one process-gone check, a port stop that counts a zombie as exited, and one `projectPath()` that refuses a plain file under `~/projects` with `PROJECT_NOT_FOUND`;
- API refactors: one presence hold for browser connections, one reader for root-helper request files, one 404 guard for admin directories, and the other small duplicates the audit named;
- the controller, worker and shared packages' one copy each of the workspace name patterns, the terminal size range, the Git object id, the teaches-any-course query, the guard settings columns and the health timings, and a controller `GET /egress-policy` that reads `applied.json` strictly;
- web refactors: one `Choice` radio group, one job-state table, a shared project-name form, a shared socket backoff, dialogs that close once, a 204 parsed through the schema, pane menus that work out Move into only when open, and a file tree pane split into upload, selection and dialog hooks;
- primary link buttons on the shared `Button` and `IconButton` styles;
- infrastructure: site limits tested against the contract, one Go toolchain pin for Dex and Caddy, shellcheck over the image's embedded scripts and the workspace agent's hook scripts, and a shared reader for CI pins;
- three defects: the "Old image" tag follows a finished rebuild at once, the registry cache smoke check waits for a fresh write, and keys typed while a terminal's socket connects or reconnects are queued and sent on open;
- flaky tests fixed at their cause: the terminal's size reaching tmux, a pencil rename surviving later Claude turns, the WebGL link test, the preview relay's check tick and the Old image browser test.

Acceptance: each refactor's pinning tests pass unchanged; the epic head's push run and the epic pull request's run pass in full, including the browser tests; on the rehearsal VM the smoke and security suites pass.

### Epic 100 — Fix batch 100: small defects, PID reuse and refactor leftovers

Built on `epic/100-fix-batch`. It closes #3045, #3047 and #3048: defects and refactor leftovers earlier epics recorded as open items. No migrations. See sections 6.4, 10.8, 24 and 25.8, and STACK.md sections 13 and 15.

Includes:

- the workspace agent reads a process's start time again just before every kill and skips a process that changed or is gone (Todd's ruling: no pidfd helper; the microsecond gap left is accepted);
- Claude chat settings: a change that fails partway broadcasts what the chat took, the mode is sent only when a model change moves it and still follows a failed effort step, and changes are queued one at a time, each given up after 30 seconds if Claude does not answer;
- a warn log line for a failed test sign-in that carries only the error's name and code and the connector id;
- the upload Replace toast returns focus to its opener on Replace, Escape and Close; the Workspaces and Audit tabs announce "N new accounts" and "N new events" on their first page; a disabled `Switch` draws in GrayText under forced colors;
- refactors with no change in behaviour: the Codex turn lifecycle split out of the Codex chat host, one presence cutoff, the long-lived socket retry values in `api/backoff.ts`, `TableAnnouncement`, no `Dialog` `onClose`, and tabs on `sr-only`;
- `scripts/ci-classifier.test.ts`, which fails when app code or a test reads a single infra file the CI change classifier does not list.

Acceptance: each fix's failing-first test passes; the epic head's push run and the epic pull request's run pass in full, including the browser tests; on the rehearsal VM the smoke and security suites pass.

### Epic 101 — Network usage, network guard, split caps, site limits as settings, traffic shaping and backup retention

Built on `epic/101-network-usage`. It closes #3066, #3067, #3068, #3069, #3070 and #3071. Migrations 0094 to 0096; ADR 0089. See sections 18.3, 19.4, 20.1, 23.6, 24.9 and 26.

Includes:

- per-account and per-workspace usage columns (CPU, network and storage) on the Users tab over 1, 5 or 15 minutes, sorted in the API, with storage read from the thin pool's own block counts;
- a network guard that slows a workspace over its average upload or download budget, summed across reboots and judged per direction, lifted by an administrator, after a quiet period, at stop, or when the guard is turned off;
- upload and download caps split everywhere; an old single override becomes the same value both ways;
- host traffic shaping on the uplink (HTB with `cake` and `fq_codel`), off by default, with a self-healing status timer that feeds the Health tab;
- every site workspace limit (CPU, memory, processes, upload, download, home and Docker sizes) as a Settings value, with a default of 4 GiB of memory per workspace;
- backup retention that prunes this VM's oldest sets when a run is short of space, with the number of sets kept set at `portikus setup` and shown on the Backups tab; a restore checks each size.

Acceptance: each fix's failing-first test passes; the epic head's push run and the epic pull request's run pass in full, including the browser tests; on the rehearsal VM the smoke and security suites pass.

### Epic 102 — Test cleanups and unreliable tests

Built on `epic/102-test-cleanups`. It closes #3015 and #3046. See sections 9.1, 9.7 and 24.1, and STACK.md section 13.

Includes:

- the remaining API, worker and web suites on the shared test setup, with `useApiWorld({ reset: false })` for suites that seed once;
- `e2e/helpers.ts` split by topic under `e2e/helpers/`, shared helpers for steps several specs copied, and every `ws-` instance name in tests built with `workspaceInstanceName`;
- a workspace-agent unit suite that passes in any test order;
- the unreliable tests seen since Epic 90 fixed at their cause, including one product fix: a stopped terminal socket's late close no longer marks the pane that replaced it as disconnected, while a shell's exit still does.

### Epic 103 — Fix batch 103: site loopback pin, preview ping and the Users window

Built on `epic/103-fix-batch`. It closes #3103 and #3105. No migrations. See sections 20.1, 23 and 24.7.

Includes:

- the Users tab's usage window (1, 5 or 15 minutes) is kept in the browser's local storage;
- Caddy answers `/__portikus/ping` itself on every preview name except `clear.<suffix>`: 200, body `ok`, `Cache-Control: no-store`, with no sign-in, API call or application;
- `portikus-hosts-pin.service` makes `/etc/hosts` end with the site's marked loopback line at every boot after cloud-init, and setup removes the lines an earlier edit of cloud-init's hosts template wrote.

Acceptance: each fix's failing-first test passes; the epic head's push run and the epic pull request's run pass in full, including the browser tests; on the rehearsal VM the smoke and security suites pass.

### Epic 104 — Security batch 10: the 14 December 2026 review

Built on `epic/104-security-batch-10`. It closes #3139 to #3170 (32 issues). No migrations. See sections 5.3, 7.6, 9.7, 10.6, 15.8, 20.1, 20.3, 21.13, 23.5, 23.6, 24, 24.1 to 24.3, 24.6, 24.8, 24.9, 24.11, 24.13 and 25.10.

Includes:

- identity races closed: an administrator's reset link, a Dex "not found" reply, the link role check, and the enrolment session recheck and lock order;
- helper terminals close when the access check stalls, and agent-key uploads are serialized;
- the worker's retention lock has a time budget, every worker audit row is written in its state change's transaction, and a kept alert reaches the install-time channels when the page's alert file is broken;
- the controller's readiness check refuses redirects and caps the reply;
- restore and recovery points use the held project directory;
- handoff notes go through the project file helpers, and Codex images get Claude's checks;
- the API key command no longer holds the key, and secrets leave the browser's request cache;
- sign-out no longer leaves layouts behind (layouts are saved only for the signed-in owner), a helper's preview switch clears cookies, and dictation stops when voice input is turned off;
- restore re-applies the egress policy, the off-site marker is tied to its target, the smoke DNS check follows the egress mode, the worker reads only the `api_keys` columns it needs, and image keyrings are pinned by fingerprint;
- a package upgrade stops the worker when its grants fail, root jobs drop requests they cannot remove and write files in full, and the release checks signatures against the committed key;
- the docs match the code: the single sign-on root-shell exemption, removals, student scope and the ADR index.

Acceptance: each fix's failing-first test passes; the epic head's push run and the epic pull request's run pass in full, including the browser tests; on the rehearsal VM a clean install, the workspace image build, the smoke with the Dex sign-in and the heavy security suite pass.

### Estimated total

**Approximately 47–66 focused engineer-days** for a credible student pilot, depending heavily on how much UI polish, institutional identity integration, and infrastructure troubleshooting is required.

A technical proof of concept should be targeted much earlier, after Epics 1–5 plus the minimum preview and file functionality.

## 30. Suggested milestone gates

### Gate A — Architecture proof

Prove:

- automated Debian VM;
- Incus/LVM;
- unprivileged nested Docker;
- workspace agent;
- browser terminal;
- start/stop lifecycle;
- one authenticated preview;
- control plane installed from the versioned package, rollback by
  reinstalling the previous version.

Do not build substantial UI polish until this passes.

### Gate B — Single-user dogfood

A developer can use the environment for a real small project with:

- Claude or Codex;
- GitHub;
- Docker;
- file editing and project search;
- Git and agent-session change review;
- a configured test/check command;
- running-service visibility;
- previews;
- reconnect.

### Gate C — Multi-user security

Prove two or more users cannot:

- read each other's files;
- attach to terminals;
- reach previews;
- access workspace-agent endpoints;
- use network paths to reach management services.

Added by the 2026-12 security review (#2508): the authorization test matrix includes a valid staff API key and uses real IDs belonging to another user.

Added by the 2026-12 security review (#2418): the security suite (`make security-test`) is a release gate. It must pass on a rehearsal VM before each release, and on the production VM before a class starts. The full load test of section 25.2 (#2470) also runs once on the still-empty production server before a class starts.

### Gate D — Student alpha

Complete project management, session review, checks/test execution, Git preservation state, recovery, quotas, error states, and student-oriented UI.

### Gate E — Pilot readiness

Pass:

- infrastructure rebuild;
- data restore;
- concurrency test;
- security review;
- accessibility review;
- operational runbook review.

## 31. Future capabilities

Architecture should leave room for, but P0 should not implement unless needed:

- ~~LTI 1.3 launch and course context~~ (delivered by Epics 13 and 13.1);
- ~~course/project templates managed by instructors~~ (starter projects placed through LTI Deep Linking, delivered by Epic 42);
- ~~roster provisioning~~ (delivered by Epic 42);
- ~~instructor support/share sessions~~ (read-only sharing delivered by Epic 42, live help by Epic 48);
- ~~read-only or temporary instructor workspace access~~ (delivered by Epic 42);
- developer profile with long-running agents;
- ~~notifications when agents finish~~ (delivered by Epic 56);
- ~~agent usage/cost reporting~~ (delivered by Epic 42);
- richer graphical Git operations;
- file-level recovery/history UI;
- project activity timeline;
- quick-open / command palette;
- detected Run/Test/Build actions beyond configured P0 checks;
- ~~resumable provider agent sessions~~ (a chat tab's Resume, delivered by Epic 58);
- group workspaces;
- shared collaborative editing;
- additional coding agents;
- multiple workspace images by course;
- multiple compute hosts;
- Incus clustering;
- ZFS or Ceph storage;
- Proxmox workspace-provider implementation;
- high availability;
- workspace migration;
- user-requested workspace deletion;
- public deployment workflows outside the student security boundary.

## 32. Explicit non-requirements

P0 must not spend effort attempting to provide:

- CRIU-based stateful hibernation;
- process checkpoint/restore;
- per-student virtual machines;
- Kubernetes orchestration;
- public unauthenticated student ports;
- a full IDE extension ecosystem;
- a graphical debugger;
- language servers other than those in section 13.6, signature help, find references, code actions, an outline, or format on save;
- a graphical database client;
- a general REST/API client;
- a Docker-management GUI;
- enforcing a course profile: it hides parts of the interface and never blocks (section 8.7);
- a replacement Git implementation;
- a full graphical Git client;
- automatic hidden commits;
- arbitrary host mounts;
- persistent processes after the student shutdown grace period.

## 33. Definition of pilot success

The pilot is successful when an authorized student can perform this end-to-end workflow without local development software:

1. sign in;
2. have a workspace provisioned or started;
3. create or clone a project;
4. launch Claude Code or Codex;
5. direct the agent to build an application;
6. observe files appearing and Git state changing;
7. review both Git changes and the changes attributable to the current agent session;
8. search the project and inspect relevant files without leaving the browser;
9. run configured tests/checks and inspect the real command output;
10. run the application, including through Docker, and see which service/port is active;
11. open the application in an authenticated browser preview;
12. distinguish uncommitted work, local commits, pushed work, and conflict state;
13. use Git/GitHub to commit and push;
14. close the browser;
15. return after the workspace has stopped;
16. start the workspace automatically;
17. see the same projects and layout;
18. restart the relevant terminal/agent/application processes; and
19. continue working.

At no point should the student need SSH, a locally installed IDE, Docker Desktop, port-forwarding software, or administrator access to the platform infrastructure.

### Epic 105 — Fix batch: layout, chat and browser tests

Built on `epic/105-fix-batch`. It closes #3120, #3121, #3122, #3127 and #3135. No migrations. See sections 9, 9.3, 10.8 and 24.11, and STACK.md section 13.

Includes:

- a tab opened before the saved layout arrives is added back when it lands, and no layout save is sent before the saved one is read;
- a chat pane's unsent message and files survive a split, a message still on its way is not offered again, and a closed chat's draft is dropped;
- every drop target accepts a drag entering it as it accepts one moving over it, so a drop is not refused when the element under a still pointer changes;
- a chat whose agent is swapped reconnects as soon as the new host listens, and the API waits up to 12 seconds for it;
- a Logs read stops when the browser leaves, freeing its place;
- the browser tests serve a build of the web app, the tests that failed under heavy load are fixed at their causes, and CI's package downloads fall back to a third Ubuntu mirror.
