# Portikus Technology Stack

**Status:** Draft technical stack  
**Audience:** Humans and software-development agents  
**Related documents:** `VISION.md`, `SPEC.md`, `OVERVIEW.md` (all under `docs/`)

## Purpose

This document defines the preferred technology stack for **Portikus**, including both the application and the infrastructure used to run it.

The stack is intentionally conservative. Portikus is an infrastructure-adjacent, security-sensitive, browser-based development environment with long-lived WebSocket connections, PTYs, file-system events, nested containers, authenticated application previews, and a control plane that manages user workspaces.

The primary goals of the stack are:

- strong end-to-end type safety;
- easy reasoning for a small engineering team and coding agents;
- minimal operational dependencies;
- mature libraries for terminals, WebSockets, OIDC, and Linux integration;
- explicit privilege separation;
- reproducible infrastructure;
- portable deployment;
- clear boundaries between platform infrastructure and runtime student resources;
- low dependency and tooling overhead;
- straightforward testing.

The default rule is:

> Prefer boring, mature technology with explicit interfaces over framework magic.

# Part I — Application stack

## 1. Language and runtime

### TypeScript end to end

Portikus should use **TypeScript** for the browser application, control-plane services, workers, workspace controller, and the initial workspace agent.

Use TypeScript in strict mode.

The main reason is not simply reuse of one programming language. Portikus has a large number of shared contracts crossing process boundaries:

- workspace lifecycle events;
- terminal events;
- filesystem events;
- Git status;
- preview metadata;
- project metadata;
- recovery-point metadata;
- quota/resource data;
- coding-agent session state;
- WebSocket messages;
- API request/response schemas.

Keeping these contracts in one strongly typed ecosystem allows schema changes to propagate through the browser, server, controller, and workspace agent with compile-time feedback.

For a small, AI-assisted engineering team, this reduces cognitive boundaries and makes refactoring safer.

### Node.js

Use the current **Node.js LTS** release.

Do not target Bun or Deno for production P0.

Reasons:

- excellent support for TypeScript tooling;
- proven compatibility with `node-pty`;
- mature WebSocket libraries;
- mature OIDC support;
- broad OpenTelemetry support;
- predictable Debian deployment;
- strong compatibility with native modules;
- coding agents and developer tooling already assume Node availability;
- low operational surprise.

The exact Node LTS version should be pinned in the repository and workspace image.

## 2. Repository model

Use a **pnpm workspace monorepo**.

Recommended structure:

```text
portikus/
├── apps/
│   ├── web/
│   ├── api/
│   ├── worker/
│   ├── workspace-controller/
│   └── workspace-agent/   # Fastify service that runs inside each workspace
│
├── packages/
│   ├── agent-client/
│   ├── auth/
│   ├── config/
│   ├── contracts/            # Zod schemas and types, including the WebSocket messages (src/sockets.ts)
│   ├── db/
│   ├── mock-lms/
│   ├── observability/
│   └── ui/
│
├── e2e/                   # Playwright tests; demo/ records the walk-through video,
│                          # doc-images/ takes the documentation images
├── infra/
│   ├── ansible/
│   ├── cloud-init/
│   ├── host/
│   ├── incus/
│   ├── scripts/
│   ├── secrets/
│   ├── tests/
│   ├── tofu/
│   └── workspace-image/
├── packaging/             # the Debian package (nfpm) and its root helpers
├── scripts/               # repository scripts used by CI and Make
├── mk/                    # Make fragments the Makefile includes
├── design/                # the design system and mockups (docs/DESIGN.md)
│
├── docs/
│   ├── OVERVIEW.md
│   ├── VISION.md
│   ├── SPEC.md
│   └── STACK.md
├── CLAUDE.md
├── package.json
├── pnpm-workspace.yaml
└── Makefile
```

All five apps hold real code. `apps/workspace-agent` is built and shipped
with the control plane but does not run on the platform VM: the Debian
package installs it and the workspace profile bind-mounts it into each
container, where it runs as the `student` user (section 10, ADR 0009).

Inside `apps/api/src`, `routes/` holds only route files. Domain code
lives in folders such as `workspaces/`, `sessions/`, `admin/` and
`users/`, and test doubles live in `src/testing/`, which the Debian
package build strips.

A monorepo allows:

- one TypeScript version;
- one dependency policy;
- one lint/format configuration;
- one test toolchain;
- shared schemas;
- atomic changes across server/client/agent boundaries;
- easier AI-assisted repository navigation.

Do not split Portikus into multiple repositories during P0 unless there is a concrete operational requirement.

## 3. Frontend

### React

Use **React** for the browser application.

Portikus behaves more like a browser-hosted desktop application than a conventional content website. The application contains:

- persistent panes;
- tabs;
- terminals;
- file trees;
- editor surfaces;
- diff views;
- previews;
- drag/drop;
- split layouts;
- live WebSocket state.

React is a strong fit for this model and has excellent ecosystem support for Monaco, xterm.js, TanStack Query, and accessible component primitives.

### Vite

Use **Vite** for frontend development and production builds.

Do **not** use Next.js for P0.

Portikus does not require:

- server-side rendering;
- SEO;
- static site generation;
- React Server Components;
- route-level server rendering.

Next.js would introduce deployment and runtime machinery without helping with Portikus's difficult problems.

### Router

Use **TanStack Router**.

Reasons:

- strongly typed routes;
- good TypeScript ergonomics;
- suitable for a complex SPA;
- explicit route/search parameter behavior.

React Router is acceptable if there is a concrete implementation reason to prefer it, but TanStack Router is the default choice.

### Server-state management

Use **TanStack Query**.

Use it for server-owned state such as:

- workspace status;
- projects;
- Git state;
- changes;
- recovery points;
- quotas;
- preview metadata;
- admin data.

Do not duplicate server state into a client-only state store unless there is a specific reason.

### Local UI state

Use **Zustand** for ephemeral browser/UI state such as:

- active tabs;
- selected files;
- pane widths;
- expanded tree nodes;
- drag/drop state;
- split geometry;
- temporary UI preferences.

Important layout state should be persisted to the control plane periodically, but Zustand remains the local interaction store.

### Styling and UI primitives

Use:

- **Tailwind CSS** for styling;
- accessible headless primitives such as **Radix UI** or equivalent;
- optionally shadcn-style composition patterns.

Do not build custom accessible primitives for dialogs, menus, tabs, popovers, and similar controls when mature accessible primitives already exist.

### Editor

Use **Monaco Editor**.

Supported uses include:

- text editing;
- configuration files;
- Markdown;
- `.env`;
- source files;
- diff/change review.

Use Monaco Diff Editor for file diffs.

Do not attempt to reproduce the complete VS Code extension system.

Code help (SPEC.md section 13.6, ADR 0065) comes from real language servers
in the workspace, not from Monaco's own language services, except for HTML,
CSS and JSON. Those three use Monaco's services in the browser, registered by
name (`apps/web/src/editor/features.ts`) so their code and workers load only
when such a file opens. Monaco's TypeScript service stays out: its
diagnostics do not know the project's configuration. The browser talks
to them through a thin Language Server Protocol client of our own in
`apps/web/src/lsp/` (about 800 lines: a socket, one client per project and
server, the providers for the six features, and a zustand store for problems
and server state). Protocol types come from `vscode-languageserver-protocol`
3.18.7 as a type-only dev dependency, so no protocol code ships to the
browser. Monaco's MIT adapters were read as reference. The editor loads the
suggest, hover, go to symbol, rename, format and go to error features, and
turns word-based suggestions off. Hover and completion content is untrusted
(SPEC.md section 13.6), so `isTrusted` and `supportHtml` stay false.

### Markdown editing and rendering

Use **react-markdown** (pinned at 10.1.0) with **remark-gfm** for tables,
task lists and strikethrough, and **remark-frontmatter** so a metadata block
at the top of a file never renders as Markdown. A Markdown tab is always a
split: Monaco holds the raw Markdown on the left and this renders a read-only
preview on the right (SPEC.md section 13.4). The file itself is the only
truth, so no editor can rewrite it in a different Markdown dialect.

Raw HTML in the file is rendered as text, never as markup: react-markdown
without `rehype-raw` does that by itself, which keeps the promise that a tag
a coding agent wrote never becomes markup in the control-plane origin. Link
and image addresses go through react-markdown's own URL check, so a
`javascript:` address loses its href. The preview is loaded lazily, the way
Monaco is.

Rejected: a rich what-you-see Markdown editor (MDXEditor, TipTap, Milkdown).
Portikus shipped the MDXEditor version in Epic 7.1 and took it out again in
the same epic (issue #218): it added a second editing surface over the same
buffer, its own Markdown dialect on the way out, and failure modes of its own
for constructs it could not parse, and the students who tried it wanted the
raw text beside a preview instead. ADR 0015 covers Monaco; ADR 0017 described
the MDXEditor step and no longer describes what ships. TipTap is used
only for the chat's message box (SPEC.md section 10.2), never to edit
files.

### Terminal

Use **xterm.js** in the browser.

The browser terminal is a view onto an actual PTY inside the student's workspace.

xterm.js must not own the server process lifetime.

### Dragging and layout

Use a mature drag/drop library such as **dnd-kit** for tab/pane rearrangement.

Use a mature resizable-panel implementation rather than writing split-pane resizing from scratch.

## 4. Backend API

### Fastify

Use **Fastify** for the primary HTTP/WebSocket application API.

Reasons:

- strong TypeScript support;
- low framework overhead;
- mature plugin ecosystem;
- schema-oriented design;
- good WebSocket support;
- easy OpenAPI integration;
- suitable for a small team without introducing NestJS-style ceremony.

The API should manage:

- authentication/session state;
- authorization;
- project metadata;
- saved UI state;
- recovery metadata;
- quota metadata;
- workspace lifecycle requests;
- preview authorization decisions;
- admin operations;
- API/event coordination.

The API process should **not** hold direct administrative control over Incus.

### MCP server

The API serves a Model Context Protocol (MCP) endpoint at `/mcp` so that coding assistants such as Claude Code and Codex can run the operations an API key allows (SPEC.md section 20.4, ADR 0079). It uses `@modelcontextprotocol/server` 2.4.0, pinned exactly in `apps/api/package.json`.

- The software development kit (SDK) is version 2. Version 1 of the SDK pulls in Express, a second web framework Portikus does not otherwise run; version 2's `createMcpHandler` takes a Web `Request` and returns a Web `Response`, with nothing else attached.
- The handler is mounted on the existing Fastify app through a small bridge of our own, under 50 lines, from a Fastify request to `handler.fetch` and back. `@modelcontextprotocol/node` is not used because it needs the raw request body, which Fastify has already read, and `@modelcontextprotocol/fastify` is not used because it builds a separate app.
- Sign-in is a fixed API key in the `Authorization` header, not OAuth, which the MCP specification makes optional.
- Since Epic 70 the server also offers MCP resources (the guides a role may read, and a health snapshot) and prompts (`diagnose_workspace`, `diagnose_health`, `who_is_stuck`), registered with the same SDK in `mcp/resources.ts` and `mcp/prompts.ts` and listed only to a key whose owner and scope may use them (SPEC.md section 20.4, ADR 0079 as amended). They add no dependency.

### AI model client

The built-in assistant and the price check call an AI model with a key the institution supplies (SPEC.md section 20.5, ADRs 0080 and 0081). The API uses the server half of the Vercel AI SDK, pinned exactly in `apps/api/package.json`:

| Package | Version | What it is for |
|---|---|---|
| `ai` | 7.0.184 | Streaming a model call and turning its parts into text, tool calls and token counts |
| `@ai-sdk/openai` | 4.0.125 | OpenAI's own API, through its Responses interface |
| `@ai-sdk/openai-compatible` | 3.0.96 | Any server that speaks the Chat Completions API: a base address, a key and a model name |
| `@ai-sdk/anthropic` | 4.0.111 | Anthropic's own API, with prompt caching and its usage figures |

All four are Apache-2.0 and need Node 22 or later. `ai` accepts the repository's Zod 4.

- **One module.** Only `apps/api/src/ai/model.ts` imports `ai` or `@ai-sdk/*`, and a Biome `noRestrictedImports` rule fails the build for any other file. The module's interface is one streamed step: a system prompt, messages and tools in; text, tool calls and a token total out; and `listModels()`. A fake client of the same interface replays scripted steps in unit tests.
- **We use a small part.** Our own loop (ADR 0080) decides what runs and when to ask a person. We do not use the SDK's tool loop, its approval option, its message format or its React package (`@ai-sdk/react`): nothing waits in memory, conversations are stored as our own events, and the browser reuses the chat store.
- **Never a string model.** Model objects are built with the key and base address passed in. A plain string model name would route through Vercel's hosted gateway, and the Anthropic adapter would otherwise read `ANTHROPIC_API_KEY` and `ANTHROPIC_BASE_URL` from the environment. The SDK's console warnings are off.
- **Outbound fetch.** Every request goes through `createOutboundFetch`, the server's own egress proxy (ADR 0027), and an error is reduced to a fixed code so no request or reply text travels with it.
- **Upgrades.** The SDK has a breaking major version about every six months (4.0 in November 2024, 5.0 in July 2025, 6.0 in December 2025, 7.0 in June 2026) and many small releases. Upgrade deliberately, at most every six months, by changing `model.ts` and its tests only; pin each package exactly and read the changelog first. If an upgrade ever proves too costly, the same interface can be rewritten on the `openai` package.
- **Why the SDK.** It is mature, supports both provider kinds behind one stream shape, reports usage for each reply and takes plain JSON Schema for tools, which our catalog already produces. It is a library that makes outbound calls only, so it adds no process.

## 5. API contracts and validation

### Zod

Use **Zod** as the primary runtime-schema and TypeScript contract library.

Schemas should define:

- HTTP request/response bodies;
- WebSocket/event payloads;
- workspace-agent protocol messages;
- controller requests/responses;
- configuration objects;
- important persisted JSON fields.

Where practical, schemas should be defined once and reused across:

```text
browser
  ↕
API
  ↕
workspace-controller
  ↕
workspace-agent
```

### OpenAPI

The HTTP API must expose an **OpenAPI** specification.

The OpenAPI document is built from the operation catalog (SPEC.md section 20.4, ADR 0077) with Zod 4's own `z.toJSONSchema`, no extra library. It is served at `GET /openapi.json` and describes the operations an API key may run. No Zod-to-OpenAPI package is used: the catalog already names each operation's schemas, because routes validate by hand, so a package that reads schemas off route definitions would see nothing to read.

OpenAPI is required because Portikus may eventually have:

- a CLI;
- instructor tooling;
- non-TypeScript clients;
- external integrations;
- additional workspace providers.

Do not use tRPC as the primary external API contract.

tRPC may feel convenient in a TypeScript-only system, but it unnecessarily couples service boundaries to TypeScript function calls.

### REST vs WebSocket

Use **REST/HTTP** for durable resource operations:

```text
POST /workspaces/:id/start
POST /workspaces/:id/stop
POST /workspaces/:id/projects
GET  /workspaces/:id/projects/:pid/git/status
POST /workspaces/:id/projects/:pid/recovery-points
```

Use **WebSockets** for continuous event streams:

- terminal I/O;
- workspace lifecycle updates;
- filesystem events;
- Git-state changes;
- listening-port changes;
- agent-session events.

Do not introduce GraphQL.

## 6. Database

### PostgreSQL

Use **PostgreSQL** as the primary persistent application database.

Expected data includes:

- users;
- roles;
- workspaces;
- projects;
- layouts;
- terminal metadata;
- preview metadata;
- recovery-point metadata;
- audit events;
- agent-session metadata;
- lifecycle jobs;
- configuration/version metadata.

PostgreSQL should be the only required stateful application service in the pilot if practical.

### Query layer

Use **Kysely** as the default query layer.

Reasons:

- strongly typed SQL;
- small runtime footprint;
- no heavy runtime engine;
- SQL remains visible and understandable;
- good fit for coding agents;
- easy to reason about migrations and query behavior.

Drizzle is an acceptable alternative if its stable release line is preferred at implementation time.

The important requirement is to avoid a heavy ORM abstraction that obscures SQL or introduces a large runtime engine.

### Migrations

Database schema migrations must be:

- source controlled;
- forward-applicable through deployment automation;
- tested in CI;
- compatible with backup/restore procedures.

## 7. Background jobs

Keep durable lifecycle state in PostgreSQL rows that the worker's
reconcile loop acts on (ADR 0006). The disconnect grace timer, for example,
is a `shutdown_deadline` column. A job queue such as pg-boss was deferred
until a job needs its retries.

Initial jobs include:

- delayed workspace shutdown;
- workspace provisioning;
- workspace rebuild;
- recovery-point creation;
- recovery retention cleanup;
- image-related maintenance;
- retryable lifecycle operations.

Example:

```text
last browser disconnect
        ↓
set shutdown_deadline 10 minutes ahead
        ↓
student reconnects?
   yes → clear the deadline
   no  → the worker stops the workspace
```

Do not use in-memory timers for lifecycle behavior that must survive a control-plane restart.

Do not introduce Redis in P0 solely for jobs or timers.

Redis may be introduced later if concrete scale or latency requirements justify it.

### Runtime settings

A value an administrator changes while the platform runs is a database row, not an environment variable. The disconnect grace period is the first of these: it lives in a single `settings` row, with an optional per-user override, and the worker reads it on every sweep. The environment variable of the same name only seeds that row on the worker's first start, so a restart never overwrites what an administrator set. See ADR 0011.

## 8. Authentication

Use **OIDC Authorization Code Flow** with a mature library such as `openid-client`.

The browser should not store institutional OAuth access tokens when this can be avoided.

Preferred model:

```text
Browser
   ↓
Portikus API
   ↓
OIDC provider
   ↓
Portikus server session
   ↓
secure HttpOnly cookie
```

The authentication implementation must remain provider-neutral enough to support:

- Microsoft Entra ID;
- institutional OIDC;
- Okta;
- Keycloak;
- LDAP-backed OIDC gateways.

Avoid Passport unless a future requirement makes its abstraction useful.

## 9. Workspace controller

The **workspace controller** is a separate trusted service/process.

Its job is to broker privileged lifecycle operations against Incus.

Conceptual API:

```text
createWorkspace()
startWorkspace()
stopWorkspace()
restartWorkspace()
rebuildWorkspace()
setQuota()
getStatus()
getMetrics()
destroyWorkspace()
```

The workspace controller should initially be written in TypeScript/Node for consistency.

### Privilege boundary

Only the workspace controller receives Incus administrative access.

The primary Fastify API must not directly possess the Incus admin socket or equivalent administrative credentials.

Architecture:

```text
Browser
   ↓
API  ── writes rows ──>  PostgreSQL  <── reads rows ──  worker
                                                          ↓ narrow authenticated internal API
                                                   workspace-controller
                                                          ↓
                                                        Incus
```

The API never calls the workspace controller. It records what should
happen as rows: a workspace's desired state, a pending operation such as
Rebuild or Reset Docker, or a request row such as a backup or restore.
The worker reads those rows and carries them out through the controller.

This separation limits the blast radius of an application-layer compromise.

## 10. Workspace agent

The **workspace agent** runs inside each student LXC workspace.

Initial implementation: TypeScript/Node, built with Fastify and
`@fastify/websocket` like the main API.

Responsibilities include:

- PTY creation;
- terminal attach/detach;
- filesystem watching;
- file operations;
- Git status;
- Git diff support;
- project-wide search;
- listening-port detection;
- process/service information;
- workspace health;
- selected Docker health/status;
- coding-agent launch support;
- project discovery;
- hosting language servers for code help.

### Transport and delivery

The agent runs as the unprivileged `student` user inside the container and
listens on TCP port **7400** on the workspace bridge (`10.200.0.0/24`). The
API dials it directly; the workspace controller is not in the terminal path.
See ADR 0009 for why we did not tunnel through the Incus `exec` websocket.

Every request carries a per-workspace bearer token. The control plane writes
it into the container at `/etc/portikus/agent.token`, owned by uid 1000 with
mode 0600, and the agent re-reads that file on each request and compares
with `timingSafeEqual`. Incus address and MAC filtering on the profile nic,
plus a network ACL that isolates peers and allows tcp/7400 from the gateway
only, are what keep one workspace from receiving another's token.

The agent is not baked into the workspace image. The control-plane Debian
package (ADR 0007) ships the built agent tree at
`/usr/lib/portikus/workspace-agent`, and the workspace profile bind-mounts
it read-only at `/opt/portikus/workspace-agent`, where the image's
pre-enabled systemd unit expects `bin/workspace-agent`. Upgrading the
package upgrades every agent.

### File, Git, search, and event routes

Beside the project routes of SPEC.md section 7.6, the agent serves, all of
them under one project and all confined to it (ADRs 0013 and 0014):

| Route | What it does |
|---|---|
| `GET /projects/:slug/tree` | One directory listing, at most 2,000 entries, saying when it was truncated |
| `GET /projects/:slug/file` | Streams one file out with a content-hash ETag |
| `PUT /projects/:slug/file` | Conditional write: `If-Match` to overwrite, `If-None-Match: *` to create |
| `DELETE /projects/:slug/file` | Removes one file or an empty directory |
| `POST /projects/:slug/mkdir` | Creates one directory |
| `POST /projects/:slug/move` | Moves or renames inside the project, both ends confined |
| `GET /projects/:slug/git/status` | Branch, upstream, ahead and behind, conflicts, and one entry per changed path |
| `GET /projects/:slug/git/diff` | One file, `HEAD` against the working tree, each side capped at 1 MiB |
| `GET /projects/:slug/search` | ripgrep over the project, at most 500 matches |
| `GET /projects/:slug/events` (WebSocket) | Batched filesystem changes, with a ready frame first |
| `GET /projects/:slug/language-servers/:server` (WebSocket) | One language server's LSP messages, one per text frame (SPEC.md section 13.6) |

### Language servers

The agent hosts the language servers of SPEC.md section 13.6 (ADR 0065). They
ship in the Debian package's agent tree and are bind-mounted read-only with
the rest of the agent, so adding or upgrading one needs no image rebuild. The
agent has one table entry per server: id, how it is counted, command,
`initializationOptions` and client capabilities.

| Id | Program | Pinned at |
|---|---|---|
| `python` | `pyright` | 1.1.414 |
| `typescript` | TypeScript's built-in language server, `tsc --lsp --stdio` | `typescript` 7.0.2 with `@typescript/typescript-linux-x64` |
| `ruff` | `ruff server`, format only | 0.16.10, a release binary checked by sha256 in `scripts/build-deb.sh` |

TypeScript 7 is the Go port and ships its own language server, so no
`typescript-language-server` and no TypeScript 6 are bundled. The agent finds
the native binary with `typescript/lib/getExePath.js`, and `make build-deb`
fails if that lookup cannot find an executable binary inside the deployed
agent tree. The server asks the client for pull diagnostics
(`textDocument/diagnostic`), and automatic type acquisition is off. The build
keeps `.d.ts` and `.pyi` files when it prunes, because the servers read them.
Pyright runs with `--max-old-space-size=1024`, and TypeScript's native server
with `GOMEMLIMIT` 1024 MiB. Each server is spawned under `prlimit` and
`choom` (by absolute path), as the Checks route does, and stopped with
`killProcessTree`. The stdio framing lives in a module named
generically, `stdio-messages.ts`, but nothing else uses it yet.

### PTY implementation

Use **node-pty** for actual PTYs.

Use **tmux** for terminal persistence during the 10-minute browser-disconnect grace period.

The browser WebSocket must not determine process lifetime.

Conceptual path:

```text
xterm.js
   ↓ WebSocket
workspace-agent
   ↓
node-pty / tmux
   ↓
shell / claude / codex
```

The packages chosen for that path, at exact versions pinned in
`package.json` as every dependency is:

| Package | Side | Role |
|---|---|---|
| `node-pty` | agent | real PTYs |
| `@xterm/xterm` | browser | terminal emulator |
| `@xterm/addon-fit` | browser | size the terminal to its pane |
| `@xterm/addon-web-links` | browser | detect links for §14.9 linkification |
| `@xterm/addon-webgl` | browser | draw box and block characters to fill the cell, so borders have no gaps |

`@xterm/xterm` is the maintained scope of the package STACK calls xterm.js;
the old `xterm` package name is not used.

### Search

Use `ripgrep` (`rg`) inside the workspace for project-wide text search rather than implementing search in JavaScript.

### Git

Use the actual `git` CLI as the source of truth for repository state.

Do not implement a competing Git model.

### Future Go rewrite

If profiling later shows that the Node workspace agent uses excessive memory or has operational limitations, it is a good candidate for an isolated rewrite in Go.

Do not introduce Go in P0 without a measured reason.

### Chat host, the Claude Agent SDK and Codex app-server

The chat tab (SPEC.md section 9.7, ADR 0069) uses `@anthropic-ai/claude-agent-sdk`, pinned exactly in `apps/workspace-agent/package.json`. It is pointed at the shared CLI with `pathToClaudeCodeExecutable=/opt/portikus/coding-agents/bin/claude`, so the tested CLI runs. `ignoredOptionalDependencies` in `pnpm-workspace.yaml` keeps the SDK's per-platform CLI binaries out of the lockfile and the package, and the .deb build fails if one appears.

Since Epic 66 (ADR 0076) the chat host is one agent-neutral core (`apps/workspace-agent/src/chat/core.ts`) with a driver for each agent behind the `ChatAgent` interface (`chat/agent.ts`); the Claude driver is `chat/host.ts` and the Codex driver is `chat/codex/`. Codex is driven through `codex app-server`, a mode of the unmodified shared CLI (`/opt/portikus/coding-agents/bin/codex`) that speaks JSON-RPC over standard input and output. The driver starts one per chat tab over a private stdio pipe, so there is no network port, no WebSocket listener, no shared daemon and nothing to authenticate. It uses no SDK: the JSON-RPC client is a small file of our own (`chat/codex/app-server.ts`) with narrow Zod schemas for only the fields it reads, on the spawn pattern `codex-limits.ts` already uses. Recorded Codex 0.167.1 traffic in `chat/codex/test-fixtures/` is replayed by the tests (section 13), and a live check against a real Codex runs by hand, since CI has no sign-in. A third harness that speaks the Agent Client Protocol (ACP) would be a new driver behind the same interface.

## 11. Coding agents

P0 supports:

- Claude Code;
- Codex.

Both should remain ordinary CLI tools visible in terminal sessions.

Portikus may provide launchers that create appropriately labeled sessions:

```text
+ Terminal
+ Claude Code
+ Codex
```

But the underlying tool must remain real and observable.

Do not create hidden coding-agent execution environments separate from the project filesystem.

## 12. Preview proxy and edge

### Caddy

Use **Caddy** as the external TLS terminator and reverse proxy.

Caddy should own:

- TLS;
- browser-facing HTTP;
- WebSocket forwarding;
- preview-host routing;
- forwarding traffic to the API's relay for the workspace.

### Preview authorization

Caddy asks the API whether each preview request is allowed, and the API answers with the relay Caddy must use:

```text
Browser
   ↓
Caddy
   ↓
authorization subrequest → Portikus API
   ↓ allowed, with X-Portikus-Relay: 127.0.0.1:<port>
Caddy
   ↓
the API's loopback relay (apps/api/src/preview/bridge.ts)
   ↓
workspace:port
```

The API answers the authorization question and names the relay.

Caddy carries the browser-facing traffic and dials only that relay; an answer with no loopback relay is a 502.

The relay is a plain loopback TCP pipe in the API process. It gives the API an open count and a way to close one session's streams the moment its access ends; it parses no application bytes. Every stream, the owner's as well as a helper's, goes through it (ADR 0086, ADR 0088). Because every student's preview bytes pass through the Node process, the API caps open connections at 512 for each workspace and 2,048 in all (with a floor of 32 for each workspace), and answers 503 past them.

### Origin separation

Use separate origins for:

```text
workspace.example.edu
*.preview.example-dev.net
```

Student preview JavaScript must not share control-plane cookies or trust boundaries.

### Traefik

Traefik is an acceptable alternative if infrastructure requirements later favor it, but Caddy is the preferred default because of its simplicity and strong TLS/proxy model.

## 13. Testing

### Unit and integration tests

Use **Vitest**.

Use it across shared packages and Node services where practical.

`vitest.config.ts` sets the coverage floors: 80% of lines and 70% of
branches overall, and 85% of lines in `apps/api` and
`apps/workspace-agent`. CI runs the suite in two shards and checks the
floors once, on the merged report.

`scripts/check-changed-coverage.mjs` fails a pull request when under 80%
of its added or changed lines that the vitest coverage config measures are
covered. It runs in the `unit` job on pull requests only, against the merge
commit's first parent, and push runs skip it.

`scripts/check-ui-drift.mjs`, which `pnpm lint` runs (section 14), keeps the unified chip, switch and type scale from drifting back: it fails on a font size off the type scale, in a stylesheet, an arbitrary Tailwind size or an inline `fontSize` style, on a returned `pk-tag` class and on a hand-made switch. `scripts/check-ui-drift.test.ts` pins each rule.

### Browser end-to-end tests

Use **Playwright**.

This is mandatory for Portikus because important behavior crosses many subsystem boundaries.

The tests drive a production build of the web app, served by
`vite preview` with the dev server's API proxy, not the Vite dev server:
its on-demand transforms made page loads stall for seconds under load.
Each run builds the app from the current source before serving it
(docs/WORKFLOW.md, "Browser end-to-end tests").

`playwright.config.ts` leaves out `e2e/demo/`, the walk-through video's
recorder, which runs only through `make demo-check` and `make demo`
against the rehearsal VM (section 31).

Representative E2E scenario:

```text
authenticate
→ workspace starts
→ open project
→ launch terminal
→ modify file
→ filesystem event appears
→ Changes view updates
→ run application
→ preview opens
→ disconnect/reconnect
→ verify lifecycle behavior
```

### Language-server tests

The agent's tests run against the real `pyright` and the real TypeScript
native server from the package tree, because a mocked server
cannot show that the wiring works. The API's tests and the end-to-end tests
use a scripted LSP responder in the fake agent, patterned on its events
route. The route is an owner-only entry in the route policy, so the
WebSocket authorization matrix probes it. The load test in
`infra/tests/load/` measures completion latency and memory with 25 simulated
students (SPEC.md sections 25.1 and 25.2).

### Infrastructure smoke tests

Infrastructure tests should validate:

- VM availability;
- Incus availability;
- workspace provisioning;
- nested Docker;
- workspace agent, including that each language server starts from the installed package and answers `initialize`;
- terminal connectivity;
- preview routing;
- control-plane health.

## 14. Linting and formatting

Use **Biome** for TypeScript/JavaScript linting and formatting where possible.

Reasons:

- one tool rather than ESLint + Prettier + plugin collection;
- lower dependency count;
- fast execution;
- straightforward CI;
- easier environment for coding agents.

If a framework/library requires ESLint-specific rules that materially improve safety, ESLint may be added narrowly rather than replacing Biome wholesale.

`pnpm lint` runs, in order, and fails on any finding:

- **Biome**, with its recommended rules plus cognitive complexity at a limit of 30 for product code (tests, e2e and the test fakes are exempt), and import rules: no import cycles (`noImportCycles`); no app or package importing an app; no server-side package (`db`, `auth`, `config`, `observability`) in `apps/web`; and test helpers (`testing` modules) imported only from tests (`noRestrictedImports` in the `biome.json` overrides). A relative import cannot reach into another package because each TypeScript project sets `rootDir`, so matching `@portikus/...` names covers the boundaries. Biome was chosen over dependency-cruiser because it needs no new dependency and runs in the same pass; dependency-cruiser cannot parse TypeScript 7 sources without adding `@swc/core` or a second TypeScript;
- `scripts/check-comment-history.mjs`, a small in-repo check that code comments and test titles carry no project history (issue, epic, ruling references); it also prints a warning, never a failure, for a source file over 800 lines (tests, test scripts and `.d.ts` files are exempt);
- `scripts/check-ui-drift.mjs`, a small in-repo check that fails when a stylesheet or component brings back a shape that was unified on purpose: the removed `pk-tag` chip class, a hand-made switch (`role="switch"` outside `Switch`, or a checkbox with `appearance: none`), or a font size off the type scale (a `font-size`, arbitrary Tailwind `text-[...]` size or inline `fontSize` style that is not a `--text-*` token, `inherit` or `em`); it scans `apps`, `packages` and `e2e`, and the design mockups under `design/` are left alone;
- **Knip**, for unused files, exports and dependencies across the workspace — Biome cannot see across package boundaries;
- **jscpd**, for copied blocks of 70 tokens and 8 lines or more; a deliberate copy carries an ignore comment with its reason.

Each is an exact-pinned root dev dependency (the comment check needs none) and the whole run takes a few seconds. They were added after a code-quality review found drifted copies, history comments and unused exports that review alone kept missing.

## 15. Observability

Operational metrics live in PostgreSQL, not in OpenTelemetry (ADR 0022). The
worker writes one host snapshot a minute to `health_samples`, kept 7 days, and
failures are counted from `audit_events`. The API counts its own responses
per minute in memory and writes the totals to `api_request_samples`, kept 7
days: requests, 4xx and 5xx counts, WebSocket upgrades and a latency
histogram, with no route, user or workspace. `GET /admin/health/series` reads these and
the administrator page shows them. There is no OpenTelemetry SDK and no
metrics endpoint until a second VM or an external monitor needs one.

What is observed:

- workspace lifecycle failures, forced stops and controller outages, from the
  worker's audit rows;
- workspace-agent connectivity, probed when the health page is read;
- preview authorization refusals, audited as `preview.denied` at most once
  per workspace and reason per minute;
- sign-in failures and role changes, from the sign-in audit rows;
- host load, memory and storage-pool use, from the snapshots.

Structured logs are pino JSON lines carrying `service`, `level`, `time`, and
`msg`, written by the shared logger in `packages/observability`. `LOG_LEVEL`
sets each service's default level and the `settings.log_level` row overrides it
at runtime without a restart (ADR 0012). `pino-pretty` is used only when
`NODE_ENV=development`.

The workspace agent keeps a small in-memory ring of its own warning lines,
with allowlisted fields only, and the API pulls it on demand for the admin
page (ADR 0060). It is never written to disk or to the platform's logs.

Do not log:

- API keys;
- OIDC secrets;
- coding-agent prompts;
- project source code;
- `.env` contents;
- raw terminal history;
- language-server messages, which carry source code. The agent drops each server's standard error, and the API relays frames without reading them (SPEC.md section 13.6).

The preview routes log the user id, the workspace id, the port, the request
method, the class of path, the status and the timing, which is what makes a
refused preview diagnosable. They never log a bootstrap ticket, a preview
session cookie, a query string, a request or response body, an authorization
header, or a cookie belonging to the student's own application. Caddy's preview
access log applies the same rule at the edge with its `filter` encoder, because
a bootstrap ticket travels in a query string (`docs/BROWSER-HANDLING.md`
section 16.5).

Audit metadata follows the same rule as the logs: no tokens, command lines,
prompts or file contents. Logs stay in journald.

Assistant conversations (SPEC.md section 20.5, ADR 0081) are data, not logs:
they are stored in PostgreSQL as the chat's own events, filtered by owner on
every query and deleted 30 days after last use. Nothing from a prompt, a
reply, a tool input or result, or the AI key reaches a log line: the loop and
the model module log only conversation ids, counts and fixed error codes, and
`globalThis.AI_SDK_LOG_WARNINGS` is off. The token count is kept as numbers
for each day, person and model in `ai_usage_days`. Audit rows name the
operation, never its inputs.

The administrator page reads them back through `GET /admin/logs` and
`GET /admin/logs/counts` (ADR 0036). The API runs `journalctl` itself, found at
`JOURNALCTL_PATH`, with a fixed argument list and no shell: JSON output, the
three Portikus units only, dates it computed, a cursor checked against
journald's syntax, and a level pattern from a fixed map. Text, user and
workspace filters run in the API, so request text never reaches an argument.
One request reads at most 20,000 entries or 5 seconds, and at most two
`journalctl` processes run at once; a read that reaches 5 seconds frees its
slot even if the killed process never exits. `journalctl` starts with only
`PATH` and `LANG` in its environment, so a core dump of it holds no secret.
Only Portikus JSON lines are shown, and each is redacted before it leaves
the server: the logger's own key list, matched in any letter case, plus
bearer tokens and URL credentials found inside any string. A request for
an unknown route is logged at debug, not warn, and a logged path is cut to
200 characters, so anyone on the Internet cannot fill the warn lines. The
API closes cleanly on SIGTERM, so the partial minute of request metrics is
written at shutdown.
The unit gives the API process, and no other, the `systemd-journal` group.

Alerts (ADR 0052): site alerts go to the channels in
`/etc/portikus/notify.json`, read at each send so they work with
PostgreSQL down. The senders live in `packages/observability/src/alerts.ts`:
Pushover, a generic webhook, ntfy, Microsoft Teams, and email through
`nodemailer` (exact-pinned, `logger` and `debug` off, TLS required on
port 587 or 465). Every send goes through the egress proxy; the alerts
root job writes the allowed hosts to `/etc/portikus/egress-proxy.d/`.
A send error is a short code, never the server's text, and the secret
field names are in the logger's redaction list. Root shells (ADR 0051)
log only to the journal and the audit table: the helper's standard
error carries fixed codes, and nothing typed or shown is ever logged.

Log alerts (SPEC.md section 25.6): because only the API may read the
journal, `apps/api/src/alerts/log-alerts.ts` reads it each minute from
its last cursor, at warn and error levels. Kernel outbound-limit lines
are matched to a workspace by its address and raise one alert per
workspace and reason an hour, kept in memory, so a restart may repeat
one. An error spike (20 lines in 15 minutes) raises one fixed-text
alert. A busy or missing journal skips the minute.

# Part II — Infrastructure stack

## 16. Infrastructure philosophy

Portikus infrastructure must be treated as **cattle, not pets**.

The platform VM, Incus configuration, storage configuration, system packages, Caddy configuration, systemd units, networks, workspace images, and application deployment must all be reproducible from source-controlled automation.

Routine state must never depend on remembered SSH commands.

If an emergency manual change is made, it must either:

1. be reverted; or
2. be captured in the infrastructure code before it becomes expected state.

Persistent user data is different. User project data, database state, recovery data, and backups are valuable state and must be handled explicitly.

## 17. Deployment portability and reference development host

Portikus must not depend on a specific host operating system, hypervisor, cloud provider, or host storage technology.

The primary portability boundary is the **Debian platform VM**. Everything below that boundary should remain materially the same across supported deployments:

```text
host / hypervisor / cloud
          ↓
Debian platform VM
          ↓
Portikus platform
├── Incus
├── PostgreSQL
├── Caddy
├── API / workers / controller
└── student LXC workspaces
```

The initial **reference development deployment** is:

- Pop!_OS host;
- KVM/QEMU;
- libvirt;
- no ZFS requirement.

That combination exists because it matches the initial developer workstation. It is not a Portikus platform requirement.

Equivalent future deployment targets may include, for example:

```text
Ubuntu / Debian + KVM/libvirt
Proxmox → Debian VM
VMware → Debian VM
Hyper-V → Debian VM
Azure → Debian VM
AWS → Debian VM
other suitable virtualization/cloud platforms → Debian VM
```

Portikus does not need first-class automation for every provider in P0. It does need an architecture that does not make libvirt, Pop!_OS, ZFS, or any one cloud provider an application assumption.

The reference development topology is therefore:

```text
Pop!_OS
   ↓
KVM/QEMU + libvirt
   ↓
Debian platform VM
   ↓
Incus
   ↓
unprivileged LXC workspace per student
   ↓
Docker inside each workspace
```

## 18. Reference development-host bootstrap

Use a small, explicit bootstrap script for the reference development environment.

Recommended location:

```text
infra/host/dev-libvirt/bootstrap.sh
```

For the Pop!_OS/KVM/libvirt reference deployment, it should verify or install:

- KVM/QEMU;
- libvirt;
- required libvirt networking utilities;
- OpenTofu;
- Ansible;
- cloud-image tooling;
- age/SOPS;
- Make or required build tooling.

The script should be safe to rerun or clearly report already-satisfied prerequisites.

This bootstrap script is **development-provider specific**. It must not be treated as a prerequisite for Portikus itself.

Future provider-specific bootstrap or operator documentation may live alongside it, for example:

```text
infra/host/
├── dev-libvirt/
├── proxmox/
├── vmware/
└── cloud/
```

Only the providers actually supported by the project should be implemented. Do not build unused provider integrations merely for theoretical portability.

## 19. Infrastructure provisioning

### OpenTofu

Use **OpenTofu** for infrastructure resource declaration.

OpenTofu owns the stable platform-compute resources through a **deployment-specific provider**.

The required logical resources are:

- Debian platform VM;
- OS virtual disk;
- workspace-data virtual disk;
- CPU allocation;
- RAM allocation;
- network interface(s);
- cloud-init seed/configuration;
- provider-specific network resources required to make the VM reachable.

For the reference development environment, OpenTofu uses the **libvirt provider** (`dmacvicar/libvirt` 0.9.9, pinned exactly in the module and both environments) and therefore owns resources such as the libvirt network and VM definition.

A future deployment may use a different provider without changing the Portikus application architecture.

Conceptual repository structure:

```text
infra/tofu/
├── modules/
│   └── platform-vm/
└── environments/
    ├── dev-libvirt/          # the retired pilot; validated, never applied
    └── rehearsal-libvirt/    # the rehearsal VM
```

Future environments may be added only when needed, for example:

```text
infra/tofu/environments/
├── dev-libvirt/
├── proxmox/
├── azure/
└── aws/
```

The module/provider boundary should preserve the basic contract:

```text
Portikus needs:
- a Debian-compatible VM
- CPU
- RAM
- OS disk
- workspace-data disk
- network connectivity
```

How those resources are implemented is deployment-specific.

Conceptual workflow:

```text
tofu plan
tofu apply
```

OpenTofu should **not** manage runtime student workspaces.

Student workspaces are application runtime resources and are created through the Portikus control plane using the Incus API.

Do not represent every student LXC instance in OpenTofu state.

### Terraform

Terraform syntax and provider concepts are compatible with this architecture, but **OpenTofu is preferred** unless a deployment environment requires Terraform specifically.

## 20. OpenTofu state

OpenTofu state is sensitive infrastructure metadata.

Requirements:

- do not commit plaintext state to Git;
- use state encryption where practical;
- back state up;
- use locking/remote state when deployment grows beyond a single administrator;
- document state recovery.

For the pilot, encrypted local state with reliable backup may be sufficient.

A future deployment can move to an S3-compatible remote backend or another supported state service.

## 21. cloud-init

Use **cloud-init** only for minimal first-boot bootstrap.

cloud-init is part of the portability strategy because it gives provider-specific VM creation a common handoff into the Debian platform VM.

The intended flow is:

```text
deployment-specific provider creates VM
               ↓
           cloud-init
               ↓
            Ansible
               ↓
      common Portikus platform
```

cloud-init responsibilities should include only what is necessary for Ansible to take over, for example:

- hostname;
- deployment user;
- SSH authorized key;
- Python;
- sudo configuration;
- initial network configuration if required.

Do not put the full Portikus server configuration into cloud-init.

Reason:

cloud-init is primarily first-boot provisioning.

Ansible is the repeatable convergence mechanism.

## 22. Debian configuration management

### Ansible

Use **Ansible** to configure the Debian platform VM.

Ansible owns desired operating-system/service state and should be largely **hypervisor-independent**.

Once Ansible can connect to the Debian VM over the supported management path, it should not need to know whether the VM runs under libvirt, Proxmox, VMware, Hyper-V, or a cloud provider.

This makes Ansible the common configuration layer below the deployment-provider boundary.

The roles, as they are in the repository:

```text
infra/ansible/
├── roles/
│   ├── base/
│   ├── firewall/
│   ├── lvm/
│   ├── incus/
│   ├── incus_network/
│   ├── portikus_workspace_profile/
│   ├── caddy/
│   ├── go_build/                # a pinned Go toolchain for building Caddy and Dex
│   ├── dex/
│   ├── postgresql/
│   ├── portikus/                # installs the .deb, renders environment files
│   ├── egress_proxy/
│   ├── workspace_egress/
│   ├── registry_cache/
│   ├── image_builder/
│   ├── workspace_image/
│   └── backup/
└── site.yml
```

Ansible configures:

- apt repositories;
- OS packages;
- users/groups;
- kernel/sysctl requirements;
- LVM thin pool;
- Incus;
- Incus networks;
- Incus profiles;
- Incus projects/policies;
- UID/GID mapping prerequisites;
- firewall policy;
- Caddy;
- PostgreSQL;
- Portikus services, installed from the versioned `.deb` described in
  ADR 0007. The package ships its own Node runtime under
  `/usr/lib/portikus/node`, so Ansible installs no Node and the VM has no
  pnpm and no build toolchain (the package owns the service users, `/etc/portikus`,
  `/var/lib/portikus`, and the systemd units; Ansible renders the
  environment files and secrets);
- systemd units;
- backup jobs;
- logging/monitoring;
- security hardening.

The `portikus` role installs the newest release by default: it adds the
signed apt repository with the committed key, the same way docs/INSTALL.md
does, installs the newest version found there with apt, and renders only
the controller token and the three environment files. On a VM configured
this way, rolling back is `make configure-vm PORTIKUS_VERSION=<previous>`,
which installs that version from the repository with `--allow-downgrades`.
An apt-installed server, the lab VM included, rolls back with
`sudo apt install --allow-downgrades portikus=<previous>`. For local development,
`make deploy-app` builds the package on the developer's machine, copies it
to the VM, and installs it the same way; `make build-deb` builds it without
deploying.

Playbooks should be idempotent.

Running the same playbook repeatedly should converge the VM toward desired state without causing unnecessary destructive changes.

## 23. VM storage

Portikus must not require a particular **host** storage technology.

The host may use ext4, XFS, ZFS, VMFS, SAN-backed storage, cloud block storage, or another suitable implementation.

The preferred Portikus VM contract is:

```text
host storage implementation
          ↓
virtual block device
          ↓
Debian platform VM
├── OS disk
└── workspace-data disk
        ↓
     LVM thin pool
        ↓
     Incus storage pool
```

For the initial reference deployment, the Pop!_OS host does not use ZFS. That fact must not appear as an application assumption.

Using a separate virtual block device for Incus/workspace data provides a useful storage portability boundary. Portikus sees a block device; the underlying host storage implementation may differ by deployment.

Reasons:

- clean separation of OS and workspace data;
- easier quota/storage management;
- thin provisioning;
- cheap snapshots/clones;
- avoids unnecessary nested copy-on-write assumptions;
- easier future storage migration;
- keeps host storage choices outside the application architecture.

A simple Incus `dir` storage pool is acceptable for an early proof of concept, but LVM thin is the preferred reference VM storage backend.

A future bare-metal or specialized deployment may intentionally use another Incus storage driver such as ZFS or Ceph. Application code must not depend on LVM-specific details.

The thin pool is overcommitted, so it can fill before any volume reaches its quota. The `lvm` role therefore makes a full pool fail writes at once (`lvchange --errorwhenfull y`) rather than hold them for about 60 seconds, which would freeze every workspace and can hang Incus. It also installs a root timer that writes the pool's data and metadata use every minute to `/run/portikus-thinpool.json`, because Incus reports data use only. The controller reads that file as plain JSON and treats a missing or stale file as unknown, so it still depends on nothing LVM-specific. The administrator is warned from 70% full, and new workspaces are refused from 90% (docs/CAPACITY.md, "When the storage pool fills").

## 24. Incus

Use **Incus** to manage student system containers.

Student workspace model:

```text
Incus
   ↓
unprivileged LXC
   ↓
systemd Linux environment
   ↓
student sudo
   ↓
Docker
```

Requirements:

- unprivileged containers;
- isolated UID/GID mapping where supported;
- nesting enabled only as needed;
- no host Docker socket;
- no Incus admin socket inside student workspaces;
- resource limits;
- separate workspace networking;
- restricted management-network access.

Incus handles:

- workspace creation;
- start/stop;
- quotas;
- profiles;
- storage attachment;
- networking;
- image versioning;
- lifecycle state.

The Portikus workspace controller interacts with Incus programmatically.

## 25. Workspace base images

### distrobuilder

Use **distrobuilder** to create reproducible Incus/LXC workspace images.

Suggested directory:

```text
infra/workspace-image/
├── portikus.yaml
├── files/
└── scripts/
```

The image should include:

- systemd-capable Linux base;
- sudo;
- Git;
- GitHub CLI;
- Docker Engine;
- Docker Compose;
- Python;
- Node.js;
- npm;
- common build tools;
- ripgrep;
- tmux;
- required service definitions, including the workspace agent's unit.

The image does not hold Claude Code, Codex or the workspace agent itself.
The coding agents live in a shared read-only folder that every workspace
mounts (section 11, ADR 0056), and the agent is bind-mounted from the
platform (section 10), so each can change without a new image.

Workspace images must be versioned.

Example:

```text
portikus-2026.09
portikus-2026.10
portikus-2026.11
```

Existing student workspaces do not automatically rebase onto a new image.

Upgrades occur through an intentional workspace rebuild operation.

The package's image job is the one way an image reaches a host: setup's
first install fetches a published release, the admin page fetches or
builds one, and `make build-workspace-image` asks the job on a
development VM to build the shipped recipe and make it the default
(SPEC.md section 22.4).

## 26. Why not Packer initially?

Do not introduce Packer for the pilot unless VM convergence time becomes a real problem.

The Debian platform VM can be reproduced with:

```text
Debian cloud image
   +
cloud-init
   +
Ansible
```

This is sufficient for P0.

Packer becomes useful later if the platform VM itself should boot from a pre-baked Portikus image to reduce provisioning time.

Do not use Packer merely because it is commonly associated with immutable infrastructure.

## 27. Secrets

### SOPS + age

Use **SOPS** with **age** for source-controlled encrypted secrets.

No encrypted secrets file is committed today. `infra/secrets/.sops.yaml`
holds a commented-out rule for `*.enc.yaml` and `*.enc.json` files, and
an apt install generates its own secrets on the server (for example the
Dex client secret, in the `dex` Ansible role). A committed file such as
`infra/secrets/<environment>.enc.yaml` may contain:

- OIDC client secret;
- PostgreSQL credentials;
- preview authorization secrets;
- institutional coding-agent credentials;
- backup credentials;
- encryption keys.

Never commit plaintext secrets in:

- `.tfvars`;
- Ansible `group_vars`;
- `.env`;
- cloud-init;
- source code.

Deployment automation should decrypt secrets only at the point required.

### Runtime secrets

Runtime application secrets should be delivered to services through:

- protected environment files;
- systemd credentials;
- secure mounted files;
- another documented secret-injection method.

Do not expose platform secrets to student workspaces unless the specific feature requires a carefully scoped credential.

## 28. Edge/network infrastructure

Use **Caddy** on the Debian platform VM for:

- TLS;
- trusted Portikus application origin;
- preview wildcard origin;
- reverse proxy;
- WebSocket forwarding;
- preview authorization integration.

Network policy must prevent student workspaces from reaching:

- Incus management interfaces;
- host management services;
- the Pop!_OS host;
- other students' workspaces by default;
- cloud metadata endpoints;
- private management CIDRs not required for application use.

Student applications must not be directly Internet-addressable.

All inbound preview traffic passes through Caddy authorization.

## 29. Firewall

Use host/VM firewall rules managed by Ansible.

The firewall configuration is infrastructure code.

Required policy:

```text
Internet
  → Caddy ports only

student LXC
  → Internet egress allowed (open mode), or only listed names (allow-list mode)
  → management networks denied
  → peer workspaces denied by default

control plane
  → workspace-agent/control interfaces permitted

workspace-controller
  → Incus administrative interface permitted

worker
  → loopback: the controller only (not the API or Dex; SPEC.md 24.9)
```

No firewall rule should exist solely because an administrator once typed it manually.

Workspace egress rules are the one set that changes at runtime (Epic 24, SPEC.md section 23.6, ADR 0038). They still come from a record, not a person: the policy lives in PostgreSQL, edited on the admin Network tab and audited, and a root helper, `portikus-egress-apply`, renders it into its own nftables table, `inet portikus_egress`, and the configuration of our egress dnsmasq and the workspace Squid. Ansible owns everything static around it (the units, `/etc/portikus/egress.env`, the Incus ACL carve-out, the input rules and the drop-all fallback) and never flushes that table. Nobody edits those rules by hand.

The Docker pull cache (Epic 26, SPEC.md section 16.6, ADR 0045) is Debian's `docker-registry` 2.8 in proxy mode, one unit for Docker Hub and one for ghcr.io, on its own loop-file filesystem. Its admin requests go through a root helper, `/usr/lib/portikus/registry-job`, started by a path unit on the ADR 0030 pattern. The egress helper renders the cache's port gate in the same `inet portikus_egress` table.

## 30. CI/CD

### GitHub Actions

Use **GitHub Actions** for repository validation.

Application checks:

```text
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm test:e2e
```

`ci.yml` also builds the control-plane `.deb` with `nfpm` (ADR 0007) on
every pull request that changes application code, as a build-only check; the
package is not kept. A separate `release.yml` publishes a release when an
epic or task branch merges into `main`, or when the workflow is run by hand
from `main` for a hotfix. It also signs the apt repository's index again each
week, because the signed index expires after 30 days.
It builds the same package from the merge commit on `main`, adds it to the
signed apt repository, and creates a tagged GitHub release with notes and
no files.

Infrastructure checks:

```text
tofu fmt -check
tofu validate
ansible-lint
ansible-playbook --syntax-check
shellcheck
distrobuilder validation/build checks
```

Security checks may include:

- dependency audit;
- Trivy or equivalent filesystem/image scan;
- IaC checks;
- secret scanning.

### Production/pilot apply

For the initial pilot, CI should validate infrastructure but should **not automatically control the developer's Pop!_OS host**.

The lab VM, which replaced the retired pilot VM on 2026-11-30, is
installed with apt like any real install. Until the class starts,
`make deploy-app` also installs repository builds on it (docs/OPERATIONS.md,
"The lab VM"). `make configure-vm` and `make deploy-app` serve the
rehearsal VM and unreleased builds.

A later institutional deployment may move to controlled automated deployment if appropriate.

## 31. Operator interface

Use **Make** as the primary documented operator entry point.

A `justfile` is acceptable, but Make is preferred because it is ubiquitous and requires little additional tooling.

Example targets:

```text
make check

make bootstrap-host

make infra-plan
make infra-apply

make configure-vm

make build-workspace-image

make build-deb
make deploy-app

make smoke-test

make backup
make restore
```

`make rehearsal-oidc-mock` and `make rehearsal-oidc-mock-remove` put the mock
OIDC provider on the rehearsal VM at `https://<site>/oidc-mock`, or take it
away, for the smoke test's sign-in trial. The address comes from the
rehearsal state only, and each reruns setup.

`make demo-setup`, `make demo-check` and `make demo` prepare, check and
record the student walk-through video on the rehearsal VM, and `make
demo-narration` and `make demo-narration-final` voice its script
(e2e/demo/STORYBOARD.md). The build needs ffmpeg; the draft voice is a
free local Kokoro voice, and the final voice is paid ElevenLabs narration
whose clips are committed so that none is bought twice
(e2e/demo/narration/README.md).

Underlying tools remain independently usable, but humans and coding agents should prefer the repository's documented Make targets.

`CLAUDE.md` explicitly instructs coding agents not to invent deployment commands when a Make target already exists.

## 32. Infrastructure ownership and portability boundaries

Each layer owns a specific category of state.

| State | Owner |
|---|---|
| Reference development-host prerequisites | provider-specific bootstrap |
| VM/network/disks | OpenTofu + deployment-specific provider |
| First boot | cloud-init |
| Debian desired state | Ansible |
| Incus host configuration | Ansible |
| Workspace image | distrobuilder |
| Application build | pnpm/TypeScript, in CI |
| Installed control plane (binaries, users, directories, units) | Debian package built in CI, installed by Ansible from the newest release |
| Application DB migrations | application deployment |
| Secrets | SOPS + age |
| Runtime student LXCs | Portikus control plane → workspace controller → Incus |
| TLS/reverse proxy | Caddy + Ansible-managed configuration |
| Validation | GitHub Actions |
| Operator workflow | Make |

Do not allow two systems to compete for ownership of the same resource.

Two portability boundaries should remain explicit:

### Platform-compute boundary

```text
deployment-specific OpenTofu provider
               ↓
        Debian platform VM
```

Anything above this boundary may vary by deployment.

### Workspace-provider boundary

```text
Portikus control plane
          ↓
WorkspaceProvider
          ↓
Incus
```

Initially, the only application-level workspace provider is `IncusWorkspaceProvider`.

In particular:

> OpenTofu owns the stable platform compute through a provider-specific implementation. Portikus owns runtime student workspaces through the workspace-provider abstraction.

## 33. Destructive rebuild acceptance test

The infrastructure is not considered reproducible until a non-production environment passes a destructive rebuild exercise.

Required procedure:

```text
1. destroy the Debian platform VM;
2. recreate it with OpenTofu;
3. allow cloud-init to bootstrap it;
4. converge it with Ansible;
5. rebuild/import the current workspace image;
6. install the control-plane package from the newest release;
7. restore/reconnect persistent data as designed;
8. provision a test student workspace;
9. verify sudo;
10. verify nested Docker;
11. verify workspace agent;
12. verify terminal;
13. verify Claude/Codex availability;
14. run a test web application;
15. verify authenticated preview access;
16. reinstall the previous package version and confirm the control plane
    still works, proving rollback.
```

If any step requires undocumented manual intervention, the infrastructure automation is incomplete.

# Part III — Explicit technology decisions

## 34. Preferred stack summary

### Application

```text
TypeScript
Node.js LTS

React
Vite
TanStack Router
TanStack Query
Zustand
Tailwind
Radix-style accessible primitives
Monaco
An LSP client of our own over Monaco
react-markdown
TipTap (chat message box only)
xterm.js

Fastify
Zod
OpenAPI (built from the operation catalog with z.toJSONSchema)
@modelcontextprotocol/server
ai (the Vercel AI SDK, server half only)
@ai-sdk/openai
@ai-sdk/openai-compatible
@ai-sdk/anthropic

PostgreSQL
Kysely
a worker reconcile loop on PostgreSQL rows (no job queue)

openid-client
nodemailer

node-pty
tmux
pyright
typescript (native language server)
ruff server
chokidar
ripgrep
git CLI

Vitest
Playwright
Biome
Knip
jscpd
pino (structured logs to journald)
operational metrics in PostgreSQL (no OpenTelemetry, ADR 0022)
```

### Infrastructure

```text
Deployment-specific host / hypervisor / cloud
OpenTofu + provider

Reference development provider:
  Pop!_OS
  KVM/QEMU
  libvirt

cloud-init
Ansible

Debian platform VM
LVM thin (reference VM storage backend)
Incus/LXC

distrobuilder

Caddy
Squid (egress proxy, with an include folder)
Python standard library root helpers (jobs and the root-shell helper)
PAM login sessions for root shells

SOPS + age

GitHub Actions
Make
nfpm-built Debian package for the control plane
```

## 35. Technologies intentionally not selected for P0

### Next.js

Not selected because Portikus is a stateful SPA and does not benefit materially from SSR, SEO, RSC, or static generation.

### NestJS

Not selected because its abstraction/ceremony is unnecessary for the initial team size and architecture.

### GraphQL

Not selected because REST + WebSockets better matches Portikus's resource and streaming model.

### tRPC as the API contract

Not selected because service boundaries should remain usable by non-TypeScript clients and external integrations.

### Zod-to-OpenAPI packages

Not selected because routes here validate input by hand, so there are no route schemas for such a package to read. The OpenAPI document is built from the operation catalog with Zod's own `z.toJSONSchema` (ADR 0077).

### OAuth for the MCP endpoint

Not selected because the MCP specification makes OAuth optional and Claude Code and Codex both accept a fixed bearer header. An expiring, scoped, revocable API key does the job with fewer parts (ADR 0079).

### The AI SDK's React package and its own loop

Not selected: `@ai-sdk/react`, and the SDK's tool loop, `toolApproval` option and message format (ADR 0080). The assistant reuses the chat store and its components, runs its own loop one step at a time, and stores our own events, so the SDK's parts that change with each major version stay inside one module.

### Prisma

Not selected because Portikus benefits from a thin SQL-oriented query layer rather than a heavier ORM/runtime abstraction.

### Redis

Not selected because PostgreSQL-backed durable jobs are sufficient for the pilot.

### Bun/Deno

Not selected because Node LTS provides the least-surprising compatibility for native modules, PTYs, OIDC, and Linux tooling.

### Kubernetes

Not selected because Incus directly matches the system-container workspace model and Kubernetes would add substantial operational complexity without solving a current requirement.

### Per-student virtual machines

Not selected because they are too heavyweight for the intended workspace density and are unnecessary for the initial threat model.

### Docker/Sysbox as the outer workspace runtime

Not selected for the current baseline because Incus/LXC more naturally models a persistent Linux system container with sudo and nested Docker.

### CRIU/stateful container hibernation

Not selected because student process state does not need to survive the 10-minute post-disconnect shutdown.

### Packer

Deferred because cloud-init + Ansible already provide sufficient reproducibility for the Debian platform VM.

### Docker or other containers for the control plane on the platform VM

Not selected because Docker rewrites the host packet filter, blurs the Incus
socket boundary, and is awkward for the preview gateway. The control plane
ships as a Debian package instead (ADR 0007).

### `.rpm` packaging

Deferred until a non-Debian host is supported. `nfpm` can emit one from the
same configuration when that day comes.

### Terraform-managed student containers

Explicitly prohibited.

Student workspaces are runtime application resources, not static infrastructure resources.

### Monaco's in-browser TypeScript service

Not selected for code help. It has no Python, it runs in the browser where it
cannot see the project's configuration or installed types, and it would show
wrong errors (ADR 0015). Real servers in the workspace see the real project
(ADR 0065).

### monaco-languageclient

Not selected. Version 11 replaces `monaco-editor` with about 30 packages of
its own, against ADR 0015's single pinned Monaco. A thin client of our own
(about 800 lines) does the six features we need.

### Monaco's built-in LSP client

Not selected. In Monaco 0.57 it syncs every model to every server, sends
`pk:/` URIs unchanged and lowercases URIs, which is wrong for paths on Linux.

### openvscode-server

Not selected. It is a second full editor and extension host per student, where
Portikus keeps one editor, Monaco, and does not build an extension ecosystem
(SPEC.md sections 13.2 and 32).

### LTI grade passback (AGS)

Not selected: sending scores to the LMS gradebook through the LTI Assignment and Grade Services (AGS) is not built, because grading never happens in Portikus (Todd, 2026-10-05).

### Other ways to drive Claude Code for the chat tab

Not selected (ADR 0069): Claude Code's raw stream-json mode, because we would re-implement its undocumented permission control protocol; ACP through `claude-agent-acp`, a third-party layer on the same SDK; and a hook-only question card, which cannot render a full chat. The hook-based card remains a possible addition for terminals.

### Other ways to drive Codex for the chat tab, and ACP adapters for Claude and Codex

Not selected (ADR 0076): the Codex TypeScript SDK, because it has no approvals, so a permission card, a question or a plan card cannot work; the app-server WebSocket listener and shared daemon, because a network port needs authentication and a shared daemon keeps the environment of the first terminal that started it; and ACP adapters (`claude-agent-acp` and a Codex adapter) for Claude and Codex, because ACP's common protocol loses features Portikus ships (revocable session rules, plan limits, the cache countdown, titles, `!` commands, `/review` and the handoff between agents) and the Codex adapter runs about two weeks behind Codex releases. ACP stays the path for later harnesses (Oh My Pi, DeepSeek Harness, Kimi Code, OpenCode and Gemini CLI all speak it), as a new driver behind the `ChatAgent` interface.

## 36. Portability requirement

Portikus must remain portable across reasonable VM-capable deployment environments.

Portability means:

- the application does not depend on Pop!_OS;
- the application does not depend on libvirt;
- the application does not depend on host ZFS;
- the application does not depend on a particular cloud;
- the Debian platform VM provides the main infrastructure portability boundary;
- provider-specific provisioning is isolated above that boundary;
- Ansible, Incus, Caddy, PostgreSQL, and Portikus services remain materially consistent below it.

Portability does **not** mean that every provider must be implemented or tested in P0.

The project should maintain one well-tested reference development deployment and add additional provider integrations only when there is a concrete deployment requirement.

## 37. Guiding rule for future stack changes

A new technology should be introduced only if it clearly improves one or more of:

- security;
- operational simplicity;
- reliability;
- maintainability;
- developer productivity;
- student experience;
- measured performance.

Do not add technology because it is fashionable or because it makes the architecture look more sophisticated.

Every additional stateful service, programming language, deployment system, or framework creates another operational boundary.

Portikus should remain understandable by one strong engineer and their coding agents for as long as practical.
