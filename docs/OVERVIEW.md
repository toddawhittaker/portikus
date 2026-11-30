# Portikus Overview

A one-page orientation for humans and agents. The authoritative sources are
`docs/VISION.md` (product intent), `docs/SPEC.md` (implementation
requirements), and `docs/STACK.md` (technology choices). This page
summarizes them so a reader knows where to look. To install Portikus on a
server, follow `docs/INSTALL.md`.

## Current state

`docs/STATUS.md` holds a one- or two-sentence summary of each epic and
the open items. Epics 0 through 13.1, with their fix batches, have
landed on `main` and ran on the pilot VM (retired 2026-11-30 for the
lab VM, docs/OPERATIONS.md), including backups and restore,
the operations runbook (`docs/OPERATIONS.md`), signing in by an LTI 1.3
launch from a learning management system with an `instructor` role and a
read-only Course page (`docs/archive/epics/EPIC-13.md`, ADR 0025), and linking a course
account to a single-sign-on (SSO) account, with administrator grants and
an admin Users view (`docs/archive/epics/EPIC-13-1.md`, ADR 0026). Epic 14 added
Dex's own passwords managed from the Users view and API egress by host
name through a forward proxy (`docs/archive/epics/EPIC-14.md`, ADRs 0027
and 0028). Epic 14.2, on its epic branch until it merges, makes Dex the
only sign-in front door (ADR 0031):
an institution's provider (Microsoft Entra ID, Google Workspace, LDAP or
Active Directory, or any other OpenID Connect provider) is one Dex
connector, and every install has a local administrator with a one-time
password, recovered with `sudo portikus reset-admin` on the host
(SPEC.md section 5.1). Epic 15 packages the platform
for `apt install portikus` (SPEC.md sections 21.12, 21.13 and 22.4). Epic 24 added
administrator control of workspace internet access (an allow-list, or
blocked sites in open mode), backups and single-workspace restores from
the admin page, per-workspace limits, and HTTPS previews (SPEC.md
sections 23.6 and 24.9, ADRs 0038 to 0043). Epic 42 added instructor
features: a student can share one project read-only with their
instructors, instructors and administrators see coding-agent usage as
counts only, and the Course page syncs its roster from the LMS and offers
starter projects through LTI Deep Linking (ADRs 0057 and 0058). Epic 43 lets an administrator
change the sign-in provider, the site address, LMS platforms and the
server's allowed internet hosts from the admin page, through one root site
job with trials that are put back unless kept (SPEC.md section 20.1, ADRs
0059 and 0060). Epic 52 gave the editor real code
help (completion, hover, go to definition, rename, format and error marks) for
Python, TypeScript and JavaScript, from language servers that run inside each
student's workspace, with a Problems tab (SPEC.md section 13.6, ADR 0065). It also added course profiles: an
instructor or administrator can set an LTI course to Traditional, which hides
the coding-agent launchers, the Docker controls and the Running pane's system
rows without blocking anything (SPEC.md section 8.7, ADR 0066). Epic 53
redesigned Administration > Settings into five sections with one Save each
and a warning when leaving with unsaved changes, and replaced the code-help
switch with one box per language and a memory estimate, so an administrator
can run code help for one language only (SPEC.md sections 13.6 and 20.1,
ADR 0067).

## Planned architecture

```
Pop!_OS host  ->  KVM/libvirt  ->  Debian platform VM  ->  Incus
   VM runs: control plane, PostgreSQL, Caddy reverse proxy / preview gateway
   Incus runs one unprivileged LXC system container per user, with Docker nested inside
```

Components, each a separate trust zone (SPEC.md section 24.1):

- **Control plane** (`apps/api`): Fastify, reached through Caddy rather
  than directly; it listens on loopback only. OIDC auth, authorization,
  project metadata, UI layout state, audit, recovery metadata. SPEC.md
  section 2.8, STACK.md section 4.
- **Worker** (`apps/worker`): owns delayed shutdown, provisioning,
  rebuilds, and recovery-point creation. Lifecycle timers must survive a
  control-plane restart, so they live in the database, never in memory.
  Today it is a one-second reconcile loop over PostgreSQL (ADR 0006); a job
  queue arrives when rebuild and recovery work needs retries. STACK.md
  section 7.
- **Workspace controller** (`apps/workspace-controller`): the only process
  that talks to Incus. STACK.md section 9.
- **Workspace agent** (`apps/workspace-agent`): runs inside each user
  container. PTYs, filesystem watching, file operations, Git status, port
  discovery. It is not a coding agent. SPEC.md section 2.6, STACK.md
  section 10.
- **Preview gateway**: Caddy plus per-request authorization, on a separate
  browser origin. It is configuration rather than a TypeScript app, so it
  lives in the `caddy` Ansible role under `infra/`. Epic 4 added that role
  to put the control plane behind HTTPS; the per-request authorization for
  previews arrives with the preview epic. SPEC.md section 14, STACK.md
  section 12.
- **Browser UI** (`apps/web`): three panes. Project list, tabbed work
  surfaces (xterm.js terminals, Monaco, Markdown, preview), live file tree
  with Git decorations. SPEC.md section 8.

Coding agents (Claude Code, Codex) run as ordinary processes in user-visible
terminals inside the workspace, on the same files the UI shows.

## Rules that shape every design decision

- **Real tools, not simulations.** Real Git, Docker, shells, and agent CLIs.
  A project is a directory under `~/projects/<slug>`; a preview is a running
  TCP service. VISION.md, "Design principles".
- **Student code is untrusted**, including agent-generated code. Previews
  never share the control plane's origin or cookies. No unauthenticated
  public preview mode. SPEC.md sections 24.2, 24.3, 14.3.
- **Never touch Git automatically.** Recovery points are compressed
  archives (`tar.zst` initially, SPEC.md section 15.3) stored outside the
  working tree. No hidden commits, branches, tags, or stashes. Displayed
  Git status is real Git status. SPEC.md sections 12.2, 12.5, 15.
- **Persistent data, ephemeral processes.** Files, Git, dotfiles, Docker
  state, and UI layout survive a stop. Processes do not. A workspace stops
  10 minutes after the last browser disconnects. Terminal processes outlive
  the WebSocket during that grace period (tmux). No CRIU, no hibernation.
  SPEC.md section 6.
- **Infrastructure is cattle.** VM, Incus config, images, and services are
  rebuildable from automation under `infra/`. User data is not cattle and
  lives on separate volumes. SPEC.md section 21, STACK.md Part II.
- **Isolate provider-specific code.** Incus, LVM thin storage, the OIDC
  provider, preview routing, recovery storage, and agent launch definitions
  each sit behind an interface. P0 implements only an Incus provider.
  SPEC.md section 25.7, STACK.md section 32.
- **Server-side authorization only**, denied by default. HTTP APIs carry an
  OpenAPI schema generated from Zod. Live events go over WebSocket.
  SPEC.md sections 5.2, 27; STACK.md section 5.
- **Errors in user terms first**, technical detail kept for admins.
  SPEC.md section 28.
- **Priorities:** unlabeled spec requirements are P0 (pilot). P1 is
  post-pilot, P2 is future. The student experience is a profile over a
  shared core, not a separate product. SPEC.md section 3.
