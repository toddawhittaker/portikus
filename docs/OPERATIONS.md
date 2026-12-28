# Operations runbook

This is the runbook for the one operator of Portikus. It says how to
deploy, manage accounts, back up and restore, and check the lab VM. How
the infrastructure is built the first time is in `infra/README.md`. What
each part of this runbook rests on is in the ADRs (architecture decision
records) it cites.

Names used throughout:

- **The host** is the Pop!_OS machine that runs libvirt, the virtual
  machine manager. Every `make` command runs here, from a checkout of the
  repository.
- **The lab VM** is VM 140 on the Proxmox host pve1.kitestringlabs.org, at
  `10.20.30.30`, served at https://portikus.kitestringlabs.org ("The lab
  VM", below). It is the development and test target until the class
  starts. The old pilot VM `portikus` (`10.100.0.120`) is retired.
- **The rehearsal VM** is `portikus-rehearsal`, a second VM on the same
  host (`TOFU_ENV=rehearsal-libvirt`). It is for testing unreleased
  builds, rebuilding a whole machine or a disaster-recovery drill, a
  from-scratch install, and load tests bigger than the lab VM.
  No real students use it. Every account and workspace on it is a test
  account, so it can be changed at any time.

## The lab VM

The lab VM is installed with apt from the preseed in docs/INSTALL.md,
"Behind a Cloudflare Tunnel". Keep those answers: never run
`dpkg-reconfigure portikus` or preseed the tokens again, and never print the
Cloudflare DNS token. It is the development and test target until the
Franklin class starts, about the end of February 2027. Once the class
starts, it holds real students and is changed like any real install
("Deploying", below).

- **Its address** is https://portikus.kitestringlabs.org. Student
  previews are on `*.kitestringlabs.dev`. Both names are reached through a
  Cloudflare Tunnel, so the VM has no public address.
- **How to reach it.** The SSH user is `todd`, who has passwordless sudo
  and is in `incus-admin`. From linux-dev (the host), `ssh 10.20.30.30` goes through
  pve1 by `~/.ssh/config` (ProxyJump `pve1-lab`). pve1 itself is look-only
  for agents.
- **Deploying a repository build.** Run
  `make deploy-app VM_IP=10.20.30.30 SSH_USER=todd`. Then wait for
  `portikus-setup.service` to leave `activating`, check `Result=success` and
  the `PLAY RECAP` in `journalctl -u portikus-setup`, and run
  `curl -s https://portikus.kitestringlabs.org/health`. The `lab-deploy`
  skill has the full steps.
- **The Make targets aimed at it** need the VM named on the command line:
  `VM_IP=10.20.30.30 SSH_USER=todd PORTIKUS_PUBLIC_HOST=portikus.kitestringlabs.org PORTIKUS_PUBLIC_PORT=443
  PORTIKUS_PREVIEW_SUFFIX=kitestringlabs.dev`.
  There is no OpenTofu state for it, so `make` cannot find it alone.
- **The VM cannot reach linux-dev** (the host), so register LTI keysets
  inline, not by URL.
- **To roll back,** install the earlier release with
  `sudo apt-get install --allow-downgrades portikus=<version>`. If a
  development migration ran, only a Proxmox snapshot rollback undoes it.
  Snapshots are taken on pve1, and only Todd rolls one back. Going back past
  the CPU time limit needs one more step ("Before a change: a database dump").
- **It holds Todd's own workspace.** The smoke test skips its lifecycle
  checks while a workspace it did not create exists. That is expected.

## Rules that hold for every lab VM change

1. Deploy only when Todd asks.
2. Record `ssh todd@10.20.30.30 dpkg -s portikus | grep Version` before
   and after the change.
3. Take a database dump first (next section).
4. Until the class starts, a deploy runs `make smoke-test` with the
   variables above, and `make security-test` may run too. Its
   wrong-password tries can send Pushover alerts to the administrator. Reading
   the database, hand fixes and workspace rebuilds, resets and restarts
   are allowed on the lab VM too, after a dump. Load tests go to the
   rehearsal VM, with one exception before the class starts: run the full
   load test (24 students plus 1 abusive workspace) once on the lab VM
   while it holds no workspace ("Security test and load test", "Before a
   class starts").
5. Once the class starts, never run the smoke test or the security test
   on the lab VM, and change it only through apt, `portikus setup` or a
   Make target, never by hand.

## Before a change: a database dump

Every deploy takes a `pg_dump` (a PostgreSQL export) of the platform
database to the host. Name it after the change, for example `upgrade`.

```
install -d -m 0700 /var/backups/portikus/portikus/dumps
ssh todd@10.20.30.30 'sudo runuser -u postgres -- pg_dump -Fc portikus' > /var/backups/portikus/portikus/dumps/portikus-pre-CHANGE-$(date +%F).dump
```

Write `CHANGE` in lower-case letters, digits and hyphens. The dump stays
on this host, so the admin page's Backups tab, which lists files on the
server, does not show it; delete old dumps here by hand.

**Incus volume snapshots only when the change touches workspace
volumes**: rebuilding workspaces on a new image, a volume migration, a
restore, or replacing a home. Snapshot each workspace's home, Docker and
recovery volume first:

```
ssh todd@10.20.30.30 'for v in $(sudo incus storage volume list workspace-data --project portikus -f csv -c n | grep -E "^ws-.*-(home|docker|recovery)$"); do sudo incus storage volume snapshot create workspace-data "$v" pre-CHANGE --project portikus; done'
```

Delete them the same day, once the change checks out, from the Backups
tab or by hand. No script deletes them on its own.

Do not take whole-VM libvirt snapshots for a routine deploy. They pin old
blocks inside the VM's disk file, so it only grows ("VM disk files on the
host").

To undo a bad change, install the previous package from the apt
repository on the server with
`sudo apt install --allow-downgrades portikus=<old version>`. Only if the
database itself is wrong, load the dump with `pg_restore --clean`.
`apt-cache madison portikus` lists the versions the repository holds; it
keeps the ten newest of the current major.minor line and the newest
of each earlier line.

**Going back to a version where a CPU limit was a set of CPUs** (before the
2026-12-27 amendment of ADR 0032) needs one more step. The old worker removes
the time limit and leaves the workspace with twice the CPUs. Once the
downgrade's setup has finished, run this on the server, and the worker writes
each workspace's limits again within seconds:

```
sudo runuser -u postgres -- psql -d portikus -c 'UPDATE workspaces SET limits_applied = NULL;'
```

Run it once more after upgrading again. Otherwise a workspace whose CPU limit
was changed on the old version keeps the limit it had before.

## Deploying

**A server installed with apt** (docs/INSTALL.md), the lab VM included, is
upgraded with `sudo apt update && sudo apt install --only-upgrade portikus`,
which installs the new release and reruns setup on its own. Setup holds the
Incus packages, so a general `sudo apt upgrade` leaves Incus where it is
("Upgrading Incus"). `sudo dpkg-reconfigure portikus`
changes the install answers, and `sudo portikus setup` reapplies them.
Until the class starts, follow an upgrade of the lab VM with `make smoke-test`
from the host, with the variables in "The lab VM".

**Running workspaces get the new workspace agent without a stop.** The
agent is bind-mounted from the package, but a running agent keeps the
code it loaded. So when the workspace controller starts, which it does
after every package upgrade, it restarts `portikus-workspace-agent` in
each running workspace whose agent started before the installed agent
files last changed (SPEC.md section 22.5). It does this in the
background, one workspace at a time. Terminals survive and students see
a short "Portikus was updated" notice. A workspace on an image older than
2026.09.11 is skipped, because the restart would end its terminals; the
controller logs it at warn with "runs the old workspace agent", and it
gets the new agent at its next start. A `make deploy-app` or
`configure-vm` restarts the controller too, so the same applies there.

**After a host reboot, Incus starts no workspace by itself.** The workspace
profile sets `boot.autostart` to `false`, and the controller refuses to
start a workspace whose effective value is anything else. Each workspace
starts only through the controller's checked start (SPEC.md section 24.4),
which verifies its isolation first. A workspace whose desired state was
still "running" is started again by the worker's next sweep. Any other
workspace starts when its student opens it or an administrator starts it.
A workspace whose configuration drifted stays stopped, and administrators
see the isolation error. Right after a reboot, `sudo incus list --project
portikus -c ns` therefore shows workspaces stopped for a short while.

**Claude Code and Codex are updated from the admin page, not by an image.**
They live in `/var/lib/portikus/coding-agents` on the server, which setup
creates and fills (ADR 0056, SPEC.md section 22.6). The Workspace image tab
has **Update coding agents** and a **Roll back** button for each tool. The
server needs outgoing access to `downloads.claude.ai`, `api.github.com`,
`github.com` and `release-assets.githubusercontent.com`, where GitHub
redirects release downloads (the job follows the redirect).
Workspace images 2026.10.2 and later no longer contain the tools, so they
need a current Portikus package, which supplies them: install the package
first, then the image. Workspaces on older images run the shared tools after their
next start. The package makes the folder's `bin` links before it restarts
the services, so a workspace that starts while setup is still downloading
the tools gets its links, which work once the download ends. The folder is
not backed up; setup or an update downloads it again.

**Releases.** The signed apt repository (SPEC.md section 21.13) carries
the ten newest versions of the current major.minor line and the newest
version of each earlier line. A GitHub release carries the tag and the release
notes, with no `.deb` file. Workspace images are GitHub releases of their
own, named `image-<version>`, with the image files as assets.

**The rehearsal VM and unreleased builds** are deployed from a
workstation with Ansible:

```
git fetch origin && git checkout origin/main
nvm use
make build-deb
make configure-vm TOFU_ENV=rehearsal-libvirt PORTIKUS_DEB=dist/deb/portikus_<version>_amd64.deb
make smoke-test TOFU_ENV=rehearsal-libvirt PORTIKUS_PUBLIC_PORT=443
```

- `make build-deb` builds the control-plane Debian package into `dist/deb`.
- `make configure-vm` runs the whole Ansible play. With `PORTIKUS_DEB` it
  installs that local package. Without it, it adds the signed apt
  repository and installs the newest package there, and
  `PORTIKUS_VERSION=<version>` installs an older one. Only a named
  version may move the server to an older package, so a server running a
  newer local build needs `PORTIKUS_VERSION` to go back to a release.
- Run `configure-vm` when no workspace is being created. A controller
  restart in the middle of a create used to leave the workspace in
  `error`. The worker now retries the create, but it is still better not
  to race it (docs/CAPACITY.md, "Limits observed").
- `make deploy-app` builds and installs the package without Ansible. It
  is quicker for a small application fix, but it skips everything else.
- Ansible and `make wait-vm` check the server's SSH host key; for any
  server but the rehearsal VM, it must be in ~/.ssh/known_hosts first
  (`ssh-keygen -F <address>` shows it).

On such a VM, every site signs in through Dex. `PORTIKUS_DEX_UPSTREAM`
connects an institution's provider to it: `none` (the default), `entra`,
`google`, `ldap` or `oidc`. "Sign-in providers", below, says how to set
up each one. Pass the same connector settings on every `configure-vm`.
On an apt-installed server the same choices are install answers
(docs/INSTALL.md, "5. How people sign in").

**After a change to `infra/host/backup.sh`, rerun
`make backup-install-timer` on the host if a workstation-deployed VM uses
the host timers.** The timer runs an installed copy of the script, not
the checkout. The lab VM does not use them ("Backups").

## Sign-in providers

Every site signs people in through Dex, the small OpenID Connect (OIDC)
provider that runs on the VM beside the API (ADR 0031, SPEC.md section
5.1). Opening Portikus from a course (LTI) works beside it. Dex's own
passwords are always on. An institution's provider is added to Dex as
one **connector** (an upstream source of people), chosen with
`PORTIKUS_DEX_UPSTREAM`; a site has at most one. An account is always
keyed by Dex's issuer and the `sub` claim Dex gives (a permanent ID for
the person), never by email.

| Provider | `PORTIKUS_DEX_UPSTREAM` | Who may sign in | Role comes from | No role matched |
|---|---|---|---|---|
| Dex's own passwords only | `none` (the default) | people an administrator added | grants in the Users view | student |
| Microsoft Entra ID | `entra` | the site's tenant, with a Portikus app role or in one of the three groups | Entra app roles, or the three groups | refused by Dex |
| Google Workspace | `google` | the listed domains; with group checks, members of the three groups | grants in the Users view, or the three Google groups | student (with group checks, refused by Dex) |
| LDAP or Active Directory | `ldap` | people the user filter admits | directory groups, or grants | student |
| Another OIDC provider | `oidc` | members of one of the three groups | the provider's groups claim | refused by Dex |

**Every provider also needs an invitation.** Nobody signs themselves up
(ADR 0049): the first sign-in through a connector makes an account only
when an administrator has already invited that person, in the Users view
with **Invite…** or **Import from CSV…** ("Managing users", below). The
invitation is matched by user principal name under Entra, by username or
verified email under LDAP, and by verified email otherwise. Someone with
none is refused and the attempt is an `auth.login` audit row with the
reason `not_invited`. A role from a connector's groups can raise the
invited role but never replaces the invitation.

Dex's own passwords, the local administrator among them, work beside
every connector. Dex's sign-in page then offers two buttons: "Log in with
Email" for its own passwords, and one for the connector ("Microsoft",
"Google", "LDAP" or "Active Directory", or "Single sign-on").

A "grant" is the stored role an administrator sets with Make instructor
or Promote in the Users view. It lasts across sign-ins.

**Someone Dex refuses never reaches Portikus.** They see Dex's own error
page, and the refusal is in Dex's log (`journalctl -u portikus-dex`), not
in Portikus's audit table.

The API's client is always the one the play makes in Dex.

Every setting below is an environment variable read by `make
configure-vm`. Keep secrets off the command line, where shell history
keeps them. Export them from a prompt instead:

```
read -rs PORTIKUS_DEX_UPSTREAM_CLIENT_SECRET && export PORTIKUS_DEX_UPSTREAM_CLIENT_SECRET
```

Every connector that speaks OIDC (`entra`, `google` and `oidc`) is
registered with the provider as Dex, not as Portikus, with the redirect
URI `https://<public host>:<port>/dex/callback` (leave out `:<port>` when
it is 443). Its client ID and secret go in
`PORTIKUS_DEX_UPSTREAM_CLIENT_ID` and `PORTIKUS_DEX_UPSTREAM_CLIENT_SECRET`;
the secret must be at least 16 characters.

After changing the connector, run `make smoke-test` and `make
security-test`, then do one real sign-in with the connector and one as
the local administrator ("The local administrator", below).

**Dex reaches a provider by name, through the egress proxy.** Ansible
reads the connector's discovery document while it runs and allows the
hosts it names. Nobody types address ranges. The API itself reaches no
provider. See "The egress proxy", below.

**Changing the issuer of a site that already has accounts** gives
everyone a new, empty account. Adding, changing or removing a Dex
connector does not change the issuer, which is always Dex's, but a
person who signed in through one connector gets a new account when they
sign in through another. The Sign-in tab carries accounts over when you
switch provider (ADMIN-GUIDE.md, "Sign-in"), and "LDAP and Active
Directory", above, covers a new directory.
The mock-to-Dex carry-over the
pilot used once, on 2026-09-23, was removed with the users file, so a
backup from before that date restores accounts that only the mock can
sign in to. Once the site uses Dex, every play run ends the sessions of
the mock's accounts.

### Microsoft Entra ID

Only people from one Entra tenant (one organisation's directory) who hold
one of the three Portikus app roles can sign in, and each needs a Portikus
invitation. (Roles can come from three groups instead; see "Roles from
Entra groups instead of app roles", below.) Guests invited into that
tenant are checked like anyone else. Dex uses its generic `oidc`
connector, held to the tenant's own issuer,
`https://login.microsoftonline.com/<tenant ID>/v2.0`, so a token from any
other tenant fails validation. It reads the ID token's `roles` claim as
the person's groups and refuses anyone with none of the three app roles.
It never calls Microsoft Graph, so no Graph permission and no
administrator consent is needed. One tenant per site.

In the Microsoft Entra admin center:

1. **App registrations, New registration.** Name it Portikus. For
   supported account types, choose "Accounts in this organizational
   directory only (Single tenant)". Add a redirect URI of platform **Web**:
   `https://<public host>:<port>/dex/callback`.
2. On the registration's **Overview**, copy the **Application (client) ID**
   and the **Directory (tenant) ID**.
3. **Certificates & secrets, New client secret.** Copy its **Value**, not
   its ID. Note when it expires: sign-in stops working that day unless a
   new secret is deployed first.
4. **App roles, Create app role**, three times. Allowed member types:
   Users/Groups. The values must be exactly `Portikus.Student`,
   `Portikus.Instructor` and `Portikus.Administrator`.
5. **Token configuration, Add optional claim**, token type ID, `email`.
   Dex needs an `email` claim in the ID token and refuses a sign-in
   without one. Entra sends it only for accounts with a mailbox unless
   this optional claim is added, so add it whenever some accounts have no
   mailbox. This step has not yet been tried against a real tenant.
6. **Enterprise applications, Portikus, Properties.** Set "Assignment
   required?" to **Yes**, so only assigned people can get a token.
7. **Users and groups, Add user/group.** Assign each person, or a group,
   one of the three roles. Assigning groups needs an Entra ID P1 licence
   or higher. **Assign a role only to a group whose membership
   administrators control**: never a group people can join themselves,
   and never a dynamic group built from attributes users can edit, or a
   student could give themselves a role.

Then deploy:

```
read -rs PORTIKUS_DEX_UPSTREAM_CLIENT_SECRET && export PORTIKUS_DEX_UPSTREAM_CLIENT_SECRET
make configure-vm PORTIKUS_DEX_UPSTREAM=entra PORTIKUS_ENTRA_TENANT_ID=<tenant ID> \
  PORTIKUS_DEX_UPSTREAM_CLIENT_ID=<application ID>
```

The play refuses a tenant ID that is not a GUID. `PORTIKUS_OIDC_STUDENT_GROUP`,
`PORTIKUS_OIDC_INSTRUCTOR_GROUP` and `PORTIKUS_OIDC_ADMIN_GROUP` change
the three app role values if a tenant already uses other names. Grants
in the Users view still raise a role. The first Entra administrator can
be given the `Portikus.Administrator` app role, or invited as a student or
instructor and promoted by the local administrator after their first
sign-in.

#### Roles from Entra groups instead of app roles

A site that already keeps three security groups for Portikus can use them
in place of app roles. Entra then puts the groups' object IDs (their
GUIDs) in the ID token's `groups` claim, and Dex reads that claim instead
of `roles`. There is still no Microsoft Graph call and no extra
permission.

1. Do steps 1 to 3 and 5 to 6 above. Skip step 4, the app roles.
2. **Token configuration, Add groups claim.** Choose **Groups assigned to
   the application**, and for the ID token, **Group ID**. With only the
   assigned groups sent, a token carries at most the three, so Entra never
   drops the claim for someone in many groups.
3. **Enterprise applications, Portikus, Users and groups.** Assign the
   three groups to the application (this needs Entra ID P1 or higher).
   Assigning people one by one does nothing here: only group membership
   counts.
4. Copy each group's **Object ID** from its Overview page.

**Use only groups that administrators control**: never a group with
self-service membership, a Microsoft 365 group anyone can join, or a
dynamic group built from attributes users can edit. Whoever can join one
of these groups gets its role.

Then deploy with the three object IDs:

```
make configure-vm PORTIKUS_DEX_UPSTREAM=entra PORTIKUS_ENTRA_TENANT_ID=<tenant ID> \
  PORTIKUS_DEX_UPSTREAM_CLIENT_ID=<application ID> PORTIKUS_ENTRA_ROLE_SOURCE=groups \
  PORTIKUS_OIDC_STUDENT_GROUP=<object ID> PORTIKUS_OIDC_INSTRUCTOR_GROUP=<object ID> \
  PORTIKUS_OIDC_ADMIN_GROUP=<object ID>
```

The play refuses a group that is not an object ID. Only members of the
three groups can sign in, and each still needs a Portikus invitation:
group membership never admits anyone on its own (ADR 0049). Membership is
read again at each sign-in, so removing someone from a group takes
effect at their next sign-in. This mode has not yet been tried against
a real tenant.

### Google Workspace

Only accounts from the listed Google Workspace domains can sign in; Dex's
`google` connector checks the domain. A personal Gmail account is
refused. Unless group checks are turned on (below), Google sends no
groups, so everyone starts as a student, and an administrator uses Make
instructor or Promote in the Users view. Each person needs a Portikus
invitation.

In the Google Cloud console, in a project owned by the organisation:

1. **Google Auth Platform** (formerly the OAuth consent screen). Choose
   the audience **Internal**, so only the organisation's accounts are
   offered.
2. **Clients, Create client.** Type: **Web application**. Add the
   authorised redirect URI `https://<public host>:<port>/dex/callback`.
3. Copy the client ID and the client secret.

Then deploy:

```
read -rs PORTIKUS_DEX_UPSTREAM_CLIENT_SECRET && export PORTIKUS_DEX_UPSTREAM_CLIENT_SECRET
make configure-vm PORTIKUS_DEX_UPSTREAM=google PORTIKUS_GOOGLE_DOMAINS=example.edu,students.example.edu \
  PORTIKUS_DEX_UPSTREAM_CLIENT_ID=<client ID>
```

A whole domain is admitted. Without group checks Portikus does not ask
Dex for groups under Google, and a play that sets `PORTIKUS_OIDC_SCOPES`
with `groups` stops with an error, because a groups claim there could
only come from somewhere a student controls.

#### Roles from Google groups

Dex can read each person's groups from Google's Admin SDK at sign-in,
admit only members of three groups, and pass those on as roles. It reads
them with a Google service account that acts as a Workspace
administrator. Group membership never admits anyone on its own: each
person still needs a Portikus invitation (ADR 0049).

1. **In the Cloud project above, APIs & Services, Enable APIs.** Enable
   the **Admin SDK API**.
2. **IAM & Admin, Service accounts, Create service account.** Give it no
   project roles. On its **Keys** tab, **Add key, Create new key, JSON**,
   and keep the downloaded file safe: it is a credential. Copy the
   account's **Unique ID** (its client ID).
3. **In the Google Admin console, Security, Access and data control, API
   controls, Manage domain-wide delegation, Add new.** Give the client ID
   and only this scope:
   `https://www.googleapis.com/auth/admin.directory.group.readonly`.
4. **Account, Admin roles, Create new role.** Give it only the Admin API
   privilege **Groups, Read**, and assign it to a dedicated user, such as
   `portikus-groups@example.edu`. Dex acts as this user, so it should be
   able to do nothing else. Avoid a super administrator.
5. Make the three groups, such as `portikus-students@example.edu`.
   **Use only groups people cannot join by themselves**: under the
   group's settings, "Who can join the group" must be "Only invited
   users", and no one outside administrators may manage members. Whoever
   can join one of these groups gets its role. Members of groups inside
   them count too, because Dex reads nested membership, so every group
   inside one of the three must also be one only administrators can
   change.

Then, on the VM, put the key where Dex reads it, readable by Dex only, and deploy:

```
sudo install -d -m 0750 /etc/portikus-dex
sudo install -m 0640 -o root -g portikus-dex service-account.json \
  /etc/portikus-dex/google-service-account.json
make configure-vm PORTIKUS_DEX_UPSTREAM=google PORTIKUS_GOOGLE_DOMAINS=example.edu \
  PORTIKUS_DEX_UPSTREAM_CLIENT_ID=<client ID> \
  PORTIKUS_GOOGLE_ADMIN_EMAIL=portikus-groups@example.edu \
  PORTIKUS_OIDC_STUDENT_GROUP=portikus-students@example.edu \
  PORTIKUS_OIDC_INSTRUCTOR_GROUP=portikus-instructors@example.edu \
  PORTIKUS_OIDC_ADMIN_GROUP=portikus-administrators@example.edu
```

On a server installed with apt, upload the key on the **Sign-in** admin
page instead, or copy it as above and answer the administrator question
in `sudo dpkg-reconfigure portikus`. The `portikus-dex` group exists
after the first setup; before that, leave the `-g` option out and setup
fixes the owner.

The play checks the key before Dex sees it: it must be a `service_account`
key with a private key, and a `token_uri`, if any, of
`https://oauth2.googleapis.com/token`. A bad key would break every Google
sign-in; local passwords keep working. The group emails must be in lowercase, as Google returns
them. With group checks on, the egress proxy also lets Dex reach
`admin.googleapis.com`, and only then. Membership is read again at each
sign-in, so removing someone from a group takes effect at their next
sign-in. This mode has not yet been tried against a real Workspace.

To turn group checks off, clear `PORTIKUS_GOOGLE_ADMIN_EMAIL` (or the
administrator box on the page) and delete the key file.

### LDAP and Active Directory

Dex checks the password against the directory and passes the person's
groups on. Portikus itself never talks to the directory.

```
read -rs PORTIKUS_LDAP_BIND_PASSWORD && export PORTIKUS_LDAP_BIND_PASSWORD
export PORTIKUS_LDAP_USER_FILTER='(&(objectClass=user)(memberOf=CN=Portikus Users,OU=Groups,DC=example,DC=edu))'
make configure-vm PORTIKUS_DEX_UPSTREAM=ldap \
  PORTIKUS_LDAP_HOST=ldap.example.edu:636 PORTIKUS_LDAP_SCHEMA=ad \
  PORTIKUS_LDAP_BIND_DN='CN=svc-portikus,OU=Service,DC=example,DC=edu' \
  PORTIKUS_LDAP_USER_BASE_DN='OU=People,DC=example,DC=edu' \
  PORTIKUS_LDAP_GROUP_BASE_DN='OU=Groups,DC=example,DC=edu' \
  PORTIKUS_LDAP_IP_ALLOW=192.0.2.10/32,192.0.2.11/32
```

| Setting | What it is |
|---|---|
| `PORTIKUS_LDAP_HOST` | `host` or `host:port`. Always over TLS (LDAPS), port 636 by default. |
| `PORTIKUS_LDAP_SCHEMA` | `ad` or `openldap`. It picks the attribute names (below). |
| `PORTIKUS_LDAP_BIND_DN`, `PORTIKUS_LDAP_BIND_PASSWORD` | A read-only service account Dex searches with. |
| `PORTIKUS_LDAP_USER_BASE_DN` | Where people are searched for. |
| `PORTIKUS_LDAP_USER_FILTER` | **Required**, in parentheses. It is the only gate: without it every account in the directory could sign in. |
| `PORTIKUS_LDAP_GROUP_BASE_DN` | Optional. Where groups are searched for. Without it everyone signs in as a student. |
| `PORTIKUS_LDAP_ROOT_CA` | Optional. A CA certificate file on the machine that runs Ansible, when the directory's certificate is not signed by a public authority. |
| `PORTIKUS_LDAP_IP_ALLOW` | **Required.** The directory's addresses, as CIDRs. Dex's unit may reach only these; LDAP does not go through the egress proxy. |

The schema picks these attributes. People sign in with the username
attribute. Group members are matched by their full distinguished name
(DN) in the group's `member` attribute.

| Schema | Username | ID | Display name | Groups searched |
|---|---|---|---|---|
| `ad` | `sAMAccountName` | `sAMAccountName` | `displayName` | `(objectClass=group)` |
| `openldap` | `uid` | `entryUUID` | `cn` | `(objectClass=groupOfNames)` |

The ID becomes the person's Portikus identity, and their workspace hangs
off it. OpenLDAP's `entryUUID` is never reused, so a new person who is
later given an old username gets a new, empty account. Active Directory
has no text attribute like that: its `objectGUID` is binary, and Dex
v2.46.1 copies it into the token's subject as raw bytes, which fail to
encode for most accounts. So under AD the ID is the username, and **a
reused username inherits the old account, its workspace and its role.**
Disable a departed person's AD account; never delete it and give the
name to someone else. Under either schema, groups name their members by
DN, which a reused name shares, so also take a departed person out of
the Portikus groups. An earlier version used `uid` as the OpenLDAP ID. No
site used LDAP then, but a site that did would find everyone's next
sign-in making a new, empty account.

The role comes from groups whose `cn` is `portikus-students`,
`portikus-instructors` or `portikus-administrators`. Change the names with
`PORTIKUS_OIDC_STUDENT_GROUP`, `PORTIKUS_OIDC_INSTRUCTOR_GROUP` and
`PORTIKUS_OIDC_ADMIN_GROUP`. Someone in none of them is a student. Group
search does not follow nested groups.

**User filters.** Admit only the people who should use Portikus, usually
the members of one group:

- Active Directory, enabled members of one group:
  `(&(objectClass=user)(memberOf=CN=Portikus Users,OU=Groups,DC=example,DC=edu)(!(userAccountControl:1.2.840.113556.1.4.803:=2)))`.
  The last part leaves out disabled accounts.
- Active Directory, members of a group or of any group nested inside it:
  use `memberOf:1.2.840.113556.1.4.1941:=` in place of `memberOf=`.
- OpenLDAP, members of one group (needs the `memberof` overlay):
  `(&(objectClass=inetOrgPerson)(memberOf=cn=portikus,ou=groups,dc=example,dc=edu))`.

Test a filter with `ldapsearch` from a machine that can reach the
directory before deploying it. Bad or missing settings stop the play
before anything on the VM changes.

**Moving to a new directory.** Accounts belong to the directory server and
user base DN they signed in through. After people have signed in, setup
refuses to change either one, so nobody from the new directory can reach
an account that is not theirs. If the new directory holds the same people,
carry their accounts over first, then apply the new directory:

1. On the admin page's **Sign-in** tab, open **Moving to a new directory?**
   (shown only while LDAP is the provider in force and no trial is open).
   Enter the new host (with its port, if not 636) and user base DN, tick
   **These are the same people**, and choose **Carry accounts over**.
   Confirm with your second factor. Every LDAP account moves to the new
   directory, and the audit log records `settings.signin_accounts_carried`.
2. Right after, give setup the new values (`sudo dpkg-reconfigure
   portikus`, or edit `/etc/portikus/portikus.yaml`) and run
   `sudo portikus setup`.

Between the two steps LDAP sign-in is refused, because the accounts now
belong to a directory the server does not use yet. The local
administrator's password always works. A carry-over to the wrong host or
base DN can be carried back: run it again with the directory in force.
It is refused only when no account would move.

If the new directory holds different people, do not carry over. Remove the
old accounts instead.

**Removing a single sign-on or LDAP account.** In **Users**, an account
from Entra, Google, LDAP or another provider has **Remove user…** last in
its menu, as a Portikus password account does. Type the account's name to
confirm. The account is disabled for good: it signs the person out
everywhere, ends their previews, revokes their API keys, and can never be
enabled again. Their workspace stays, to be archived like any other, and
the audit log records `user.removed`. The install administrator, your own
account, the last administrator and course (LTI) accounts cannot be
removed. Use it when someone else now has the account's sign-in ID.

**A removed account's sign-in ID can never come back**, even from a new
directory or provider. Setup's check does not count removed accounts.

**When setup refuses** a new directory because accounts of the old one
remain, it saves nothing and names two ways out: carry the accounts over
on the **Sign-in** tab (the steps above), or remove them on the **Users**
tab with **Remove user…**. Run `sudo portikus setup` again afterwards.

### Dex's own passwords only

The default, for a site with no institutional provider. Dex runs on the
VM and keeps its own passwords in its PostgreSQL database, `dex`. Nothing
needs setting. The first person to sign in is the local administrator
("The local administrator", below), who then adds everyone else from the
Users view ("Managing users", below).

The Users view reaches Dex through Dex's gRPC API (a remote procedure
call interface) on `127.0.0.1:5557`. It accepts only a client
certificate signed by a small certificate authority that Ansible keeps in
`/etc/portikus/dex-grpc/`. The API's client key there is `root:portikus`,
mode 0640. The certificates last 825 days, and every `make configure-vm`
issues new ones when fewer than 30 days are left. A site that goes two
years without a deploy would find the Users view's Dex buttons, Settings,
Password and `portikus reset-admin` failing; a `make configure-vm` fixes
it.

### Another OIDC provider: Okta, Keycloak and others

Any provider that speaks OIDC and can put group names in a claim works
through Dex's generic `oidc` connector. Its button on Dex's page reads
"Sign in with Single sign-on". Register a client for Dex with the
redirect URI `https://<public host>:<port>/dex/callback`, then:

```
read -rs PORTIKUS_DEX_UPSTREAM_CLIENT_SECRET && export PORTIKUS_DEX_UPSTREAM_CLIENT_SECRET
make configure-vm PORTIKUS_DEX_UPSTREAM=oidc PORTIKUS_DEX_UPSTREAM_ISSUER=https://idp.example.edu \
  PORTIKUS_DEX_UPSTREAM_CLIENT_ID=portikus
```

- The issuer must be an `https` URL.
- The group names default to `portikus-students`,
  `portikus-instructors` and `portikus-administrators`. **If the
  provider uses other names, set `PORTIKUS_OIDC_STUDENT_GROUP`,
  `PORTIKUS_OIDC_INSTRUCTOR_GROUP` and `PORTIKUS_OIDC_ADMIN_GROUP`**:
  Dex admits only people in one of the three, and passes on only those.
- `PORTIKUS_OIDC_UPSTREAM_GROUPS_CLAIM` names the claim that holds the
  groups (default `groups`).
- Dex asks for `openid profile email`. `PORTIKUS_OIDC_UPSTREAM_EXTRA_SCOPES`
  adds more, separated by commas; Okta, for one, sends groups only when
  asked for a `groups` scope.
- Dex calls the provider's userinfo endpoint, so its host is on the allow
  list too.
- The provider must send the `email_verified` claim, true, or Dex's
  generic connector refuses the sign-in. Portikus itself keys accounts on
  the issuer and subject, and shows the email only for display.
- **The groups claim must contain only groups whose membership a student
  cannot create or join**, so not GitLab groups and not self-service
  Microsoft 365 groups, or a student could make themselves an
  administrator.
- For Microsoft Entra use `PORTIKUS_DEX_UPSTREAM=entra`; the play refuses
  a `login.microsoftonline.com` issuer here.

### Shibboleth, and why not SAML

Portikus speaks only OIDC. A campus that signs people in with Shibboleth
or another SAML (Security Assertion Markup Language) identity provider
uses the Shibboleth identity provider's own OIDC support:

1. Install the **OIDC OP** plugin on the Shibboleth identity provider
   (version 4.1 or later).
2. Register Dex as an OIDC relying party, with a client ID, a client
   secret of 16 characters or more, and the redirect URI
   `https://<public host>:<port>/dex/callback`.
3. Release `sub`, `email` and `name`, and a `groups` claim holding the
   three Portikus group names, for example from `isMemberOf` or
   `eduPersonEntitlement`.
4. Configure it as "Another OIDC provider", above.

Why not SAML directly: one sign-in protocol keeps the security-sensitive
code, its tests and its identity rule in one place. SAML would add XML
signature checking, a common source of sign-in bypasses, for sites that
can already turn OIDC on. Dex does have a SAML connector, but its own
documentation warns that it is not maintained, so it is not built.

### First checks with a real provider

The tests prove the connectors against imitation tokens from the in-repo
mock provider, not how a real provider behaves. The first time a site
uses Entra, Google, another OIDC provider or Active Directory, check
these, and record each result as one line in the open items of
docs/STATUS.md (or remove the open item it settles):

- Entra's ID token carries `roles`, `name` and `email` for this
  registration, and a guest (B2B) account's token comes from the tenant's
  issuer.
- Someone with no Portikus app role (Entra) or in none of the three groups
  (another OIDC provider) is refused on Dex's page.
- The allow list the play built covers every host the sign-in uses,
  including key rotation: a sign-in a day or two later still works.
- Linking a course account (Settings, Profile) forces a password prompt
  at the provider.
- Dex's sign-in page reads well with its two choices, "Log in with Email"
  and the institution's.
- The LDAP connector against real Active Directory.

## Managing users

Administrators manage accounts in the Users view of `/admin` (ADR 0028).
Dex keeps its own passwords in its PostgreSQL database, `dex`, and the
nightly backup holds them as `dex.dump`.

- **Invite…** admits someone who will sign in through your single sign-on
  provider. It takes a name, an email, a role (student or instructor) and,
  for Entra or LDAP, the sign-in name (the user principal name or
  username) to match instead of the email. Nobody can sign up on their
  own, so the person's first sign-in with a matching identity creates the
  account with that role. Invited people show in the table with an
  **Invited** tag; **Revoke…** withdraws an invitation, and **Resend**
  emails it again when account email is on.
- **Import from CSV…** adds many people at once: a file with the columns
  `name`, `email`, `username`, `role` and `kind`, up to 500 rows (the
  dialog offers a sample). Kind `password` adds a Dex account with a
  generated one-time password, kind `invite` makes an invitation. The
  dialog checks every row first, and only confirmed rows are made. After
  a confirm, download the one-time passwords as a CSV file; they are not
  shown again. Administrators are added one at a time.
- **Account email.** Under **Settings**, **Email and alerts**, **Account
  email**, the box "Email password reset and invitation links" lets
  Portikus email links through the mail server on that page. It is off by
  default. When on, **Add user…**, **Invite…** and the CSV import offer to
  email each person (a link to choose a password, or the invitation), and
  a Dex account's **Send reset link…** emails a reset link. Reset links
  last 30 minutes, invitation links 7 days, and each works once. Dex's
  sign-in page then also has "Forgot your password?".

- **Add user…** takes a name, an email, a username and a role: student,
  instructor or administrator. Portikus makes a 20-character password and
  shows it once, with a Copy button. Give it to the person privately, in
  person or by a private message in the learning system, never by plain
  email. The account exists in Portikus straight away, so an instructor
  or administrator role is a stored grant from the start. The person must
  choose their own password when they first sign in; until then every
  page sends them to **Set a new password**. With account email on, they
  can instead get a link to choose it, and no password is shown.
- **Reset password** makes a new password, shows it once, and ends the
  account's sessions and preview sessions. It too must be changed at the
  next sign-in.
- **Settings, Password** lets anyone with a Dex password change it: the
  current password, then a new one of at least 15 characters. A change
  ends the account's other sessions. Ten wrong current passwords from one
  address in ten minutes are allowed; the eleventh is refused for a while.
- **Remove** deletes the Dex password and disables the account, which
  ends its sessions. The workspace stays; archive it from the same page
  when it is no longer needed.
- **Edit email or username…** changes a Dex account's email or username
  without losing anything: the account, its Dex subject and its workspace
  stay the same. A username change keeps the password. An email change ends
  the person's sessions and makes them choose a new password: they must
  set one at their next sign-in, or, with account email on, get a link at
  the new address while the old address gets a notice. It is not offered
  for your own account, the install administrator or a disabled account.
- To stop someone at once without removing them, **Disable** the account.

With a connector, the password buttons manage only Dex's own accounts;
the passwords of people from the directory, Microsoft, Google or the other
provider are managed there. Under any connector, **Make instructor**, **Remove instructor**,
**Promote** and **Demote** set or clear a stored grant. None of them ends
sessions; the next request reads the new role.

Portikus never stores or logs a password. Each action writes an audit row
(`dex_user.created`, `dex_user.password_reset`, `dex_user.removed`,
`user.password_changed`) with no password, hash or email in it.

**The users file is retired.** Early versions kept Dex's accounts in a
users file on the host and managed them with `make users-*`. The first
`make configure-vm` of a later release imports that file once, when it
exists (`PORTIKUS_USERS_FILE`; `~/.config/portikus/users.json` only
under `TOFU_ENV=dev-libvirt`, the retired pilot's environment, because the
default rehearsal environment sets it to `/nonexistent` and imports
nothing) and Dex's storage holds no passwords. It
keeps each password's hash and user ID, so every account keeps its `sub`
and its workspace, and an administrator or instructor in the file becomes
a stored grant. A later run prints "Dex already holds N passwords;
nothing imported." The pilot's import ran on 2026-09-24. Once the nightly
backup holds `dex.dump`, delete the file, so a later play on an empty
Dex cannot bring old passwords back.

## The local administrator

Every site has one local administrator: a Dex password with the username
`admin`, the display name "Local administrator" and the administrator
role (ADR 0031). Nobody becomes an administrator by signing in first. It
works whatever connector the site uses, so it is the way in when the
institution's sign-in is broken.

**Made by the play.** The first `make configure-vm` creates it with a
random one-time password and prints only:

```
Made the local administrator, admin@<public host>.  Read the local administrator's one-time password with: sudo cat /etc/portikus/admin-password
```

The password is in `/etc/portikus/admin-password`, owned by root with
mode 0600, and nowhere else: not in the play's output, the journal, a log
or the audit table. Dex stores only its hash. The email is
`admin@<public host>` unless `PORTIKUS_ADMIN_EMAIL` names another; it is
set only when the account is created, so changing it later changes
nothing (to change it, remove the account in the Users view and run
`sudo portikus reset-admin --email <new address>`). Creation fails, and
says so, if another Dex password already has that email.

**Not before a public certificate.** When setup seeds a Let's Encrypt or
certificate-files certificate, it writes the administrator's email to
`/etc/portikus/certificate/admin-pending` and makes the account only once
the site serves a certificate the system's authorities trust for its name
(`certificate-job public-trust`), so no password is typed into a site the
browser cannot check (SPEC.md section 24.10). If setup ends first, the
hourly `portikus-certificate-check` and every successful certificate job
make it as soon as the certificate is served, and the journal says where
the password is. `sudo portikus status` says when it still waits. While
that file exists the install answers, not the Certificate tab, own the
certificate: `dpkg-reconfigure portikus` asks the certificate questions
again, every setup run seeds from them, and the Cloudflare token stays in
`secrets.yaml` until the administrator is made. With Portikus's own
authority the account is made at once, and setup warns that the site is
meant for a private network.

**First sign-in.** Read the file, open the site, choose "Log in with
Email" on Dex's page, and sign in with that email and the password.
Portikus shows only **Set a new password** until a new one is chosen;
every other page, WebSocket and preview is refused until then. Once it is
changed, the one-time password no longer works, and the next play run
deletes the file. While it is still unchanged, every play run prints the
"Read … with" line again.

**Recovery.** If every administrator is locked out, or the institution's
sign-in is down, run on the VM:

```
ssh todd@10.20.30.30 'sudo portikus reset-admin'
```

It gives the local administrator a new one-time password in the same
file, re-enables the account, gives the administrator role back, and ends
every session of that account; the next sign-in must set a new password
again. If the account or its Dex password was removed, it makes them
again with the same identity, so the same account and workspace come
back. It must run as root, on a Dex site.

The play runs `portikus reset-admin --if-missing`, which does nothing to
an account that exists, even one an administrator removed in the Users
view. The command's exit status:

| Status | Meaning |
|---|---|
| 0 | a new one-time password is in the file |
| 10 | `--if-missing`: the account exists and its one-time password is still unchanged |
| 11 | `--if-missing`: the account exists and has chosen its own password |
| 1 | it failed: not root, no Dex on this site, Dex unreachable, or the email already taken |
| 2 | bad arguments or missing settings |

Each run that changes something writes `local_admin.created` or
`local_admin.reset`, with the actor `host:root` and no password or email.

**Two-factor recovery.** Every Dex-password account, the local
administrator included, has a second factor that Portikus keeps (ADR
0048). Someone who lost their factor uses a recovery code. Someone who
lost both password and factor asks an administrator, who may reset the
password, the factor, or both from the Users view; the holder always
gets a notice about it that they cannot delete. No other administrator
can reset the install administrator. If it loses its factor, run `sudo
portikus reset-admin`, which also clears its second factor, so the next
sign-in sets a new password and then a new factor.

## The Dex cutover and the storage move

The pilot moved from the mock provider to Dex on 2026-09-23. Its
accounts moved into Dex's storage on 2026-09-24. Both kept every account, `sub` and workspace. docs/archive/STATUS-HISTORY.md
records each run and its snapshots and dump.

A move like these follows the same steps:

1. Record `dpkg -s portikus` on the lab VM.
2. Take a `pg_dump` to the host ("Before a change"). Take volume
   snapshots too if the move touches workspace volumes.
3. Rehearse on the rehearsal VM with the lab VM's newest backup restored
   ("Restore"), and check with SQL that every account still owns its
   workspace.
4. Upgrade the lab VM (`sudo apt install --only-upgrade portikus`, or `sudo portikus setup` for a
   settings change).
5. Check the same SQL on the lab VM. Until the class starts, run
   `make smoke-test` and `make security-test`, and have people sign in.
6. Record `dpkg -s portikus` again.
7. If anything fails, install the previous package
   (`sudo apt install --allow-downgrades portikus=<previous version>`),
   and load the `pg_dump`.

**Signing out of Portikus does not end a Dex session, and none is needed.**
Dex's password login keeps no browser session, so the next sign-in always
asks for the password again. That suits shared lab computers: the next
person at the machine cannot sign in as the last one. The `entra`,
`google` and `oidc` connectors are different: the provider keeps its own
session, so on a shared computer people must also sign out of Microsoft,
Google or the other provider.

## The egress proxy

The API may reach only loopback and the workspace bridge; its systemd unit
denies every other address. It reaches each LMS's keyset through Squid,
a forward proxy on `127.0.0.1:3128`, which allows only named hosts (ADR
0027). The API reaches no sign-in provider: its one issuer is Dex, on the
same VM. Dex uses the same proxy for an `entra`, `google` or `oidc`
connector. Nothing else goes through it; the workspaces have their own
egress rules.

- **What it allows.** A host name is reached only over HTTPS (a
  `CONNECT` tunnel) on port 443, or on the port listed with it, and never
  at a private, loopback or link-local address. An IPv4 address listed
  with a port is allowed exactly, plain HTTP included. Any other address
  given directly, IPv4 or IPv6, is refused; names are matched as
  written, never through reverse DNS. Squid caches nothing and never
  sees inside the TLS connection.
- **Where the list comes from.** Every `make configure-vm` rebuilds it
  from the connector's discovery document (fetched while the play runs;
  under `entra` without the userinfo host, so `graph.microsoft.com` is not
  listed), the keyset URL of every registered LMS, and
  `PORTIKUS_EGRESS_EXTRA_HOSTS`. The site's own
  name is allowed at `127.0.0.1` only, because the API reaches its issuer
  through Caddy on the same VM. The play prints the list, and it is in
  `/etc/squid/squid.conf` on the VM. The Network page reads the same list
  from `/etc/portikus/operator-proxy-hosts.json`.
- **The loopback pin and cloud-init.** Setup pins the site name to
  `127.0.0.1` in `/etc/hosts` with the marker `# portikus site address`.
  Where cloud-init manages `/etc/hosts` (`manage_etc_hosts: true`, which
  Proxmox's generated user data sets; it is not cloud-init's default), it
  rebuilds the file at every boot and drops the line. The name then falls
  back to cloud-init's `127.0.1.1` entry, which the proxy refuses, so
  sign-in fails with "identity provider discovery failed". The unit
  `portikus-hosts-pin.service` puts the line back at every boot, last,
  because the proxy keeps a name's last entry. It runs after cloud-init
  and before Squid, Caddy, Dex, the API and the worker, and it reads the
  site name from `/etc/portikus/hosts-pin.env`, which setup rewrites when
  the site address moves. Portikus does not edit cloud-init's template,
  `/etc/cloud/templates/hosts.debian.tmpl`, because it is a conffile of
  the `cloud-init` package: an edit would stop a cloud-init update at a
  prompt, and unattended upgrades would hold the package back. Setup
  removes the lines an earlier version wrote there, which restores the
  package's text. `apt purge` removes the unit, the script and the line.
- **Adding a host.** List it with its port if that is not 443, separated
  by commas, and run the play again:
  `make configure-vm PORTIKUS_EGRESS_EXTRA_HOSTS=keys.example.edu,192.0.2.10:8443`.
  Each host added is a place a compromised API could send requests, so
  add only what a sign-in or launch needs.
- **When it fails.** If Squid stops, sign-ins through the `entra`,
  `google` or `oidc` connector, and every LMS launch, stop too; Dex's own
  passwords and LDAP do not use it. systemd restarts it after a failure.
  Refusals are in `/var/log/squid/access.log` as `TCP_DENIED/403` with
  the host that was refused:

  ```
  ssh todd@10.20.30.30 'systemctl status squid; sudo tail -20 /var/log/squid/access.log'
  ```

  The smoke test checks that the proxy runs, listens on loopback only,
  reaches the site's issuer and refuses an unlisted host. The security
  test's egress module checks that the API's own user, under the API
  unit's address rules, cannot reach the internet directly.

## Workspace egress

Workspaces reach the internet in one of two modes, chosen on the admin
page's Network tab (ADR 0038). **Open mode**, the default,
lets a workspace reach any public address, as before. **Allow-list mode**
lets it reach only the host names and address ranges an administrator
listed, on the allowed ports. The private ranges in
`workspace_egress_denied_ranges` (site.yml) stay blocked in both modes.
The policy lives in the database; nothing in this section needs a play to
change it.

- **How allow-list mode works.** A workspace's DNS lookups go to a
  resolver of our own (`portikus-egress-dns`, a dnsmasq on the bridge
  gateway, port 5300). It answers only listed names and puts each answer's
  address in a firewall set; every other name gets "no such name". The
  firewall lets workspace traffic out only to those addresses and to the
  listed ranges. HTTPS and plain HTTP to a listed name's address pass
  through the workspace proxy (`portikus-workspace-proxy`, a Squid built
  with OpenSSL, on the gateway's ports 3129 and 3130, running as its own
  user `portikus-wsproxy`). It reads the name the client asked for, and
  when that name is listed the connection is passed on; the proxy never
  decrypts anything. The proxy's own lookups of those names also go to our
  resolver, so a name a workspace sends in a request cannot leak out
  through DNS. Incus's own dnsmasq still hands out addresses and answers
  `.incus` names.
- **Who changes what.** The worker sees a new policy, and the controller
  writes a request file. `portikus-egress-apply.path` then starts the root
  helper `portikus-egress-apply.service`, which loads the firewall table
  `inet portikus_egress`, writes the resolver's configuration and the
  proxy's name list under `/var/lib/portikus/egress-state/`, and restarts,
  reloads or stops the two services. Its settings (bridge, gateway,
  upstream resolver, denied ranges) are in `/etc/portikus/egress.env`,
  which Ansible writes; the helper refuses the file if anyone but root
  could change it. The Network tab shows whether the last change applied,
  and `status.json` in the state directory says why one did not.
- **Limits that hold in both modes.** A workspace's connection to any of
  the VM's own addresses is never handed to the workspace proxy, so the
  proxy cannot reach the VM's listeners for it; the firewall drops it.
  Each workspace may send 100 DNS packets a second (burst 500) and hold 4
  DNS-over-TCP connections to the VM's resolver; the excess is dropped and
  logged as `portikus-ws-dns-limit` (docs/CAPACITY.md, "Network
  bandwidth"). The workspace's network device also filters IPv6
  (`security.ipv6_filtering`), because the bridge carries none, and the
  controller's start check refuses a workspace without it.
- **At boot** the helper runs before Incus starts any workspace and loads
  the last applied policy from `applied.json`. If that was an allow-list
  and it cannot be loaded, it drops all workspace traffic to the outside
  instead of opening it. If the helper cannot run at all (it crashes, or
  Node fails), a small shell guard that runs after it does the same, from
  `/etc/portikus/egress-drop-all.nft`, which Ansible writes. A site that
  has never saved a policy stays open.
  The resolver and the workspace proxy start once Incus has given the
  bridge its gateway address.
- **When something fails, it fails closed.** If the resolver stops, lookups
  from workspaces fail; if the workspace proxy stops, HTTPS and HTTP fail.
  Both restart themselves after a failure. The API's own proxy, `squid`,
  is a separate process and is not affected; the play keeps it on the
  GnuTLS build (`update-alternatives --query squid` shows
  `/usr/sbin/squid-gnutls`).
- **To get everything flowing again quickly,** switch the Network tab back
  to Open. Nothing else is needed.
- **What students see.** A refused name fails as "Could not resolve host";
  a refused HTTPS connection is closed; a refused plain-HTTP request gets a
  403. A name looked up just before a switch may still resolve inside the
  workspace until the answer's DNS lifetime runs out, which after a switch
  from open mode can exceed five minutes; its connections are dropped all
  the same.
- **Logs hold names, never addresses.** The proxy writes no access log;
  each refused name goes to the worker's site-wide counts, which the
  Network tab lists. Its `cache.log` in `/var/log/portikus-workspace-proxy/`
  holds only start-up messages and serious warnings, never a workspace's
  address. The resolver's query log is off.
- **Checking it:**

  ```
  ssh todd@10.20.30.30 'systemctl status portikus-workspace-proxy portikus-egress-dns portikus-egress-apply.service --no-pager; sudo nft list table inet portikus_egress; cat /var/lib/portikus/egress-state/status.json'
  ```

  The smoke test checks that the workspace proxy runs as
  `portikus-wsproxy` on the gateway and loopback only, that the API's proxy stays on GnuTLS, and that
  the helper is armed. The security test's `workspace-egress` module
  checks both modes from a workspace and from Docker inside it; it switches
  to allow-list only when its own workspaces are the only ones, and with
  `PORTIKUS_SECURITY_HEAVY=1` it also reboots the VM in allow-list mode.
  Run the security test again after an Incus or Squid upgrade, since both
  sit on this path.
- **Restarting the firewall is safe.** Stopping or restarting `nftables`
  removes only the firewall's own tables (a drop-in replaces Debian's
  "flush everything"), so the egress table and Incus's table stay. While
  `nftables` is stopped, though, the host's input chain is gone, and with
  it the host-side check on traffic to the gateway: Incus's network ACL
  still blocks TCP, UDP and ICMP to the gateway except the redirect
  targets, but not other protocols. Keep such a stop short.
- **When the play changes the helper's settings** (`egress.env`), it
  writes a request for the last applied policy, so the helper loads the
  table again with the new settings. Nothing needs doing by hand.

## The sign-in throttle

Dex has no lockout, so the API slows repeated sign-ins from one address
(`apps/api/src/signin-throttle.ts`):

- Sign-in starts: 150 a minute per address. `/auth/login` and
  `/lti/login` each count one start. A second count of the same size
  covers the page Dex shows for a connector (such as `/dex/auth/local`),
  which Caddy asks the API about before it forwards the request. Each
  sign-in begins at exactly one of them, and a lecture of 100 behind one
  address fits.
- Anonymous requests: 600 a minute per address on every route that needs
  no session, including the callback, the LTI launch and each Dex page
  (an IPv6 /64 is one address). One sign-in makes about five, so a class
  of about 120 arriving in the same minute fits; more are told to retry a
  minute later. Raise it with `ANONYMOUS_REQUEST_LIMIT_PER_MINUTE` in a
  drop-in, as below. Made-up preview cookies at `/preview/authorize` have
  their own count of the same size, which refuses only that route.
- Dex password posts, to Dex's own form or the LDAP connector's: 30 per
  10 minutes per address. Caddy asks the API before each post reaches
  Dex. There is no count for everyone together, so one address's
  failures never refuse another.
- Wrong passwords: 10 per account in 10 minutes, whatever address they
  come from. A browser that has signed in to the account before carries
  the known-device cookie and is exempt from this count (the address
  count above still applies to it). A post that was not a wrong password
  is given back and does not count.

Caddy also lets only the Dex paths a sign-in uses reach Dex: `/dex/auth*`,
`/dex/token`, `/dex/userinfo`, `/dex/keys`, `/dex/.well-known/*`,
`/dex/static/*`, `/dex/theme/*` and `/dex/callback*`. Anything else under
`/dex` is a 404, a URI longer than 1024 bytes is a 414, and a method other
than GET on `/dex/auth` is a 405, apart from the two password forms.

A refusal answers 429 with `RATE_LIMITED` and writes one `auth.throttled`
audit event per address per window. The anonymous limit logs a warning
instead of an audit row.

Guess counts (password posts and failures, second-factor codes and
password changes) live in the `signin_counters` table, so restarting
`portikus-api` does not clear them (ADR 0053). Sign-in starts and the
anonymous limit live in memory and do clear. The API deletes ended rows
every hour. If PostgreSQL cannot be read or written, these routes answer
503 `SERVICE_BUSY` (the Dex password form shows "Sign-in is unavailable")
instead of letting guesses through; they recover by themselves once the
database is back. To clear one account's count by hand, delete its rows
from `signin_counters`.

A person whose second-factor codes are locked by someone else's wrong
guesses can still sign in with a recovery code or a passkey, 10 tries
per session per 10 minutes.

If many students share one address behind a campus network, raise the
limits with `SIGNIN_START_LIMIT_PER_MINUTE` and
`PASSWORD_ATTEMPT_LIMIT_PER_10_MINUTES`. Set them in a systemd drop-in, not
in `/etc/portikus/api.env`: Ansible rewrites `api.env` on every
`make configure-vm`, and it leaves a drop-in alone. On the VM:

```sh
sudo systemctl edit portikus-api
```

In the editor, add the values you need, then save:

```ini
[Service]
Environment=SIGNIN_START_LIMIT_PER_MINUTE=300
Environment=PASSWORD_ATTEMPT_LIMIT_PER_10_MINUTES=60
```

Then run `sudo systemctl restart portikus-api`. A value in an
`EnvironmentFile` beats a drop-in's `Environment=`. That is not a problem
here, because `api.env` does not set these two variables. Check the result
with `sudo systemctl show portikus-api -p DropInPaths`. To go back to the
defaults, delete `/etc/systemd/system/portikus-api.service.d/override.conf`,
then run `sudo systemctl daemon-reload` and restart the API. Do not use
`systemctl revert`: it deletes every drop-in, including any a later
release adds.
This was tested on the rehearsal VM on 2026-09-23. With a start limit of
400, 160 starts from one address in a minute all got through, where the
default refuses the last 10.

## Per-user limits on workspace actions and file writes

The API limits each signed-in user, counted in the API's
memory per minute (SPEC.md section 5.3, ADR 0034):

- `WORKSPACE_LIFECYCLE_LIMIT_PER_MINUTE`, default 20: workspace start,
  stop and restart requests together.
- `FILE_WRITE_LIMIT_PER_MINUTE`, default 600: every request other than a
  read (GET) to the files and projects APIs, such as saves, uploads,
  renames and deletes. Recovery points and check runs are not counted.

Administrator routes are not limited. A request over a limit gets 429
`RATE_LIMITED`, "Too many requests just now. Try again in a minute.", with
a `Retry-After` header, and the API logs one warning per user per minute.
Restarting `portikus-api` clears the counts.

To change a limit, use a systemd drop-in, as for the sign-in throttle
above (`sudo systemctl edit portikus-api`), for example:

```ini
[Service]
Environment=FILE_WRITE_LIMIT_PER_MINUTE=1200
```

Then run `sudo systemctl restart portikus-api`.

## Signing in from a learning management system (LTI 1.3)

A learning management system (LMS), such as Canvas or Moodle, can open
Portikus from a course. LTI 1.3 (Learning Tools Interoperability) is the
standard for this. The LMS signs a token that names the person, their
role and the course. Portikus checks it and signs the person in with no
second password. Students land in their own workspace. Instructors,
teaching assistants and course designers land in their own workspace too,
and also get a read-only **Course** page. The design is in ADR 0025.

LTI is off until at least one LMS is registered. Every `/lti/*` route then
answers 404.

### What Portikus tells the LMS

Use the public URL of the site, shown here as `https://<site>`, for the
lab VM `https://portikus.kitestringlabs.org`.

| What the LMS asks for | Value |
|---|---|
| Login initiation URL | `https://<site>/lti/login` |
| Redirect URI and target link URI | `https://<site>/lti/launch` for the redirect, `https://<site>/` for the target link |
| Public keyset URL (JWKS, the tool's public keys) | `https://<site>/lti/jwks` |

**Canvas.** An administrator opens Admin, Developer Keys, and adds an
**LTI Key**. Set:

- Redirect URIs: `https://<site>/lti/launch`.
- Target Link URI: `https://<site>/`.
- OpenID Connect Initiation Url: `https://<site>/lti/login`.
- JWK Method: **Public JWK URL**, with `https://<site>/lti/jwks`.
- Placement: Course Navigation (or Link Selection), with the privacy level
  at least "Public" so the name is sent.
- Turn the key on, and note its client id (the number under Details).
  Add the tool to the account or course by that client id, and note the
  deployment id Canvas shows for it.
- Custom Fields: `username=$Canvas.user.loginId`, so each student's
  workspace is named after their login (see "The workspace name" below).
- Ask Canvas to **open in a new window**: in the placement's settings, set
  the window target to `_blank` (in the configuration JSON,
  `"windowTarget": "_blank"`).

For Canvas cloud, the platform values are always the issuer
`https://canvas.instructure.com`, the auth login URL
`https://sso.canvaslms.com/api/lti/authorize_redirect`, and the keyset URL
`https://sso.canvaslms.com/api/lti/security/jwks`.

**Moodle.** An administrator opens Site administration, Plugins, Activity
modules, External tool, **Manage tools**, and configures a tool manually:

- Tool URL: `https://<site>/`.
- LTI version: **LTI 1.3**.
- Public key type: **Keyset URL**, with Public keyset `https://<site>/lti/jwks`.
- Initiate login URL: `https://<site>/lti/login`.
- Redirection URI(s): `https://<site>/lti/launch`.
- Default launch container: **New window**.
- Under Privacy, share the launcher's name (and email if wanted) with the tool.
- Custom parameters: `username=$User.username`, so each student's
  workspace is named after their login (see "The workspace name" below).

After saving, the tool's "View configuration details" shows the platform
ID (the issuer), client ID, deployment ID, public keyset URL and
authentication request URL. Those go in the platforms file.

**The workspace name.** A student's workspace name starts every preview
address and the terminal prompt. LTI 1.3 has no standard username, so
Portikus reads the `preferred_username` claim if the LMS sends one, else
the custom parameter `username` set above. Without either, the name is
the part of the student's email before the `@` (`ivy@example.edu` gives
`ivy`), if the LMS shares the email. Without that, the name is made from
the LMS's user ID, which is often a long opaque string. The tool must be
allowed to see the login (in Canvas, a privacy level that shares it). A
variable the LMS leaves unfilled, such as a literal `$User.username`, is
ignored and the next fallback is used instead. The name
is fixed when the workspace is created, so add the custom parameter before
students first launch.

"Open in a new window" matters. Inside a frame, the browser often blocks
the cookie the launch needs. Portikus then shows a page with an **Open
Portikus in a new tab** button, which works, but costs the student a click.

### The platforms file

The registered platforms live in a file on the host, named by the
Makefile's `PORTIKUS_LTI_PLATFORMS_FILE`. Under the default rehearsal
environment (`TOFU_ENV=rehearsal-libvirt`) that is
`~/.local/state/portikus/rehearsal-libvirt/lti-platforms.json`, which
`make rehearsal-up` writes; `~/.config/portikus/lti-platforms.json` is the
retired pilot's default (`TOFU_ENV=dev-libvirt`). On a server installed
with apt, the file is the one `portikus.yaml` names (below). It holds no
secret.

```json
{ "version": 1,
  "platforms": [
    { "name": "Canvas",
      "issuer": "https://canvas.instructure.com",
      "clientId": "10000000000001",
      "authLoginUrl": "https://sso.canvaslms.com/api/lti/authorize_redirect",
      "keysetUrl": "https://sso.canvaslms.com/api/lti/security/jwks",
      "authTokenUrl": "https://sso.canvaslms.com/login/oauth2/token",
      "deploymentIds": ["1:8865aa05b4b79b64a91a86042e43af5ea8ae79eb"],
      "mock": false } ] }
```

- `name` is 1 to 60 characters and unique. It shows on the Course page and
  in audit rows.
- `issuer`, `authLoginUrl`, `keysetUrl` and `authTokenUrl` must be HTTPS.
- `authTokenUrl` is optional. It is where Portikus asks the LMS for an
  access token to read the course roster. Without it, roster sync is
  unavailable for that platform and the Course page says so.
- `deploymentIds` lists every deployment id the LMS may send. Re-adding
  the tool in the LMS can make a new one.
- `serviceOrigins` is optional: up to 10 more origins the LMS's services
  use beyond the addresses above, for example a roster host. Each is
  `https://host` (a port only for a mock) with no path, written in lower
  case with no `:443` and no trailing slash. Portikus sends the roster
  credential only to the origins of `issuer`, `authLoginUrl`, `keysetUrl`
  and `authTokenUrl` and these; a roster address anywhere else is refused
  and the Course page's sync reports it.
- Each issuer appears once, in this file and across this file and the
  admin page's platforms; issuers compare exactly, so a trailing slash
  makes a different one. Unknown keys and an empty `platforms` list are
  refused.

A site that already held two registrations for one issuer before this
rule still starts. The API loads the first entry for the issuer in each
file and skips a later one, and skips an admin-page entry whose issuer
this file holds. It logs each skip, naming both entries and the one to
remove, and never deletes or rewrites either file. Remove the duplicate it
names; the egress proxy opens hosts only for the entries the API loads.

Apply it with `make configure-vm` (after "Before a
change"). Ansible copies the file to `/etc/portikus/lti-platforms.json`
and checks it with the API's own parser before installing it, so a bad
file stops the run with the problem named. To turn LTI off, delete the
file and run `make configure-vm` again. That works only for the default
path: with no file there, setup removes the installed list and LTI is off.
A file named in `PORTIKUS_LTI_PLATFORMS_FILE` that is missing does not turn
LTI off. Setup fails, naming the path, and leaves the installed list as it
was. Copy the platforms list back to that path, or unset
`PORTIKUS_LTI_PLATFORMS_FILE` and delete the default file.

**On a server installed with apt** (docs/INSTALL.md), setup runs on the
server itself, so the file lives there. Put it somewhere other than
`/etc/portikus/lti-platforms.json`, which setup writes, for example
`/etc/portikus/lti-platforms.source.json`. Name it in
`/etc/portikus/portikus.yaml`:

```
portikus_lti_platforms_file: /etc/portikus/lti-platforms.source.json
```

Then run `sudo portikus setup`. Setup checks and installs the file the
same way. If the named file is missing, setup fails with a message naming
the path and leaves `/etc/portikus/lti-platforms.json` unchanged, so
deleting the source file alone does not turn LTI off. To turn LTI off,
remove the `portikus_lti_platforms_file` line from
`/etc/portikus/portikus.yaml`, delete the source file, make sure
`/root/.config/portikus/lti-platforms.json` does not exist (that is the
default path when setup runs as root), and run setup again. With no file at
the default path, setup removes `/etc/portikus/lti-platforms.json` and LTI
is off. To keep LTI on, copy the platforms list back to the named path. The
pilot was set up this way on 2026-09-29.

### Changes made from the admin pages

Four admin pages change the server for you: the single sign-on group and the
LMS group on **Sign-in**, **Allowed API hosts** on **Network**, and **Site
address** (design in ADR 0059). The API never runs as root, so each change is
a request file that a root job, `site-job`, picks up.

**Files.** Pages write their own files beside the operator's and never touch
the operator's:

- `/etc/portikus/proxy-hosts.json` holds the hosts added on the Network page.
- `/etc/portikus/lti-platforms-admin.json` holds the LMS platforms added on
  the Sign-in page. It is removed when the list is empty.
- `/etc/portikus/egress-proxy.d/admin.conf` and `lti.conf` are the matching
  Squid includes.
- `/etc/portikus/site-view.json` is written by setup. It tells the pages what
  the server is set to now. It never holds a secret, only whether a client
  secret exists. In production, if it is missing or unreadable, every single
  sign-on and LDAP sign-in is refused with "Sign-in is unavailable: the
  install's sign-in settings cannot be read. Tell your administrator." and
  audited as `site_view_unreadable`. A Portikus password still signs in, so
  the install can be repaired.

The operator's Squid list and `portikus_lti_platforms_file` stay yours, and
the pages show them read-only. Page files are root:portikus, mode 0640.

**The job and its units.** `portikus-site-job.path` watches
`/var/lib/portikus/site-jobs/` and starts `portikus-site-job.service`. The
request file is deleted first, whatever the outcome. Each job writes
`status/<id>.json` and `status/<id>.log` there. Neither holds a secret; the
log is setup's output. Read the service with
`journalctl -u portikus-site-job`. A job that has been queued or running for
more than 45 minutes counts as dead and no longer blocks a new one. Sign-in
and address changes work only where `/etc/portikus/portikus.yaml` exists
(apt installs). Elsewhere the job refuses and the pages say so.

**Trials.** A sign-in or address change is a trial. Opening one starts a
transient systemd timer that runs `site-job expire <id>` and puts the old
answers back at the deadline: 30 minutes for sign-in, 15 for an address. Keep
and roll back end a trial early. If setup fails during a trial, the job puts
the old answers back and runs setup again. A reboot loses the deadline timer,
so `portikus-site-job.service` also runs once at boot and puts back a trial
that is already overdue. If something else, such as `dpkg-reconfigure
portikus` or an upgrade, wrote different answers while a trial was open, the
job does not put the trial back: it marks it failed with `trial_superseded`
and keeps the newer answers. Only one trial can be open. See the running
timers with `systemctl list-timers`.

A sign-in provider's discovery document may name endpoints on other hosts.
The egress proxy allows those only as host names on port 443; list any
endpoint on another port in `egress_proxy_hosts`.

**An address that is unreachable after Keep.** Keep ends the safety net. If the
new address does not work after all, sign in over SSH and run:

```
sudo dpkg-reconfigure portikus
```

Correct the web address and say Yes on the summary. If the port is the problem,
edit `portikus_public_port` in `/etc/portikus/portikus.yaml` and run
`sudo portikus setup`. A certificate problem on its own is fixed as in "The
site certificate". A sign-in provider that is wrong after Keep is fixed the
same way, or by signing in with the local administrator's Dex password, which
always works, and using the Sign-in page again.

### Egress to the LMS

Portikus fetches each platform's keyset to check a launch's signature, and
asks its token URL for the access token that reads a course roster. It
reaches both through the egress proxy, and setup adds the host of every
keyset URL and token URL in the platforms file to the proxy's allow list,
so a cloud LMS needs nothing more. A keyset URL that names an IP address, such
as the mock LMS's, is allowed at that address and port only. If a launch
fails with `keyset_unavailable`, see "The egress proxy".

### Roles and the Course page

- LTI gives `instructor` for the LMS membership roles Instructor,
  TeachingAssistant and ContentDeveloper (and their sub-roles), and for
  Administrator under the institution, system or membership vocabularies.
  A bare `Administrator` short form gives `student`, as does everything
  else, including an institution-level Instructor. LTI never gives `administrator`.
- The role is refreshed on every launch, and a change is audited.
- An SSO account can be an instructor too: from its provider's groups or
  app roles, or from **Make instructor** in the Users view, which stores
  a grant that later sign-ins do not overwrite.
- An instructor sees a **Course** link in the header. The Course page lists
  everyone who has opened Portikus from that course, with name, role, last
  launch and whether their workspace is running. An instructor can remove
  one member. The removal is sticky: the account, its workspace and files
  stay, but a later launch from the LMS signs the student in without adding
  them back, and roster syncs skip them, until someone chooses **Lift
  removal** (the instructor, on the Course page, or an administrator under
  the course in **Courses**). They return at the next launch or roster
  sync after the lift. One lift clears both accounts of an unlinked pair
  that were removed together. An instructor cannot see anyone else's files and
  is refused on every administrator page.
- Someone removed from the course in the LMS, and not also removed from
  the Course page by the instructor, stays there with their old last-launch
  time.
- An LTI user and an SSO user are separate accounts, even with the same
  email, unless someone links them (see "Linking a course account to an
  SSO account", below).

### When a launch fails

The student sees a refusal page. The reason is in the `auth.login` audit
rows on the admin page (method `lti`, with a reason code such as
`unknown_deployment` or `keyset_unavailable`), and in the API log:

```
sudo journalctl -u portikus-api -o cat --since -1h | grep -i lti
```

A missing state cookie or a framed launch is only in the log, not the
audit. The usual fix for `unknown_deployment` is to add the new deployment
id to the file. For `keyset_unavailable`, check the egress allow list.

### Trying it with the mock LMS

A mock LMS runs on the host, never on the VM. Anyone who can reach it can
launch as anyone, so it is trusted only while it is registered.

Under the default rehearsal environment (`TOFU_ENV=rehearsal-libvirt`) the
mock is served over https on port 8766, bound to `127.0.0.1` and the
host's address on the rehearsal network (`MOCK_LMS_BRIDGE_IP`, the first
address of that network). `make rehearsal-up` registers it in the
rehearsal's own platforms file (`make rehearsal-lti`). Its https
certificate comes from the VM's Caddy root, so `make mock-lms` does not
run there: it exits at once, saying that `make smoke-test
TOFU_ENV=rehearsal-libvirt` starts the mock. The smoke test's LTI block
starts it, launches through it, and stops it when the run ends. Run that
block to see a launch; there is no hand-driven walk-through on the
rehearsal VM.

The older hand-driven walk-through, with `make mock-lms` running in a
terminal over plain http on port 8765 at the host's LAN address
(`MOCK_LMS_HOST`, `HOST_IP` by default), belongs to the retired pilot
VM and works only with `TOFU_ENV=dev-libvirt`.

On a server installed with apt, `make lti-mock-register` needs the
`portikus_lti_platforms_file` line in `/etc/portikus/portikus.yaml`
(see "On a server installed with apt" above) and stops with a message
naming it when it is missing. `make install-test` adds the line and
registers the mock itself before its smoke test, so a rehearsal run needs
no manual step for the LTI checks.

While the mock is registered, `make security-test` prints a warning
naming it, and the smoke test reports it. Users created by mock launches
stay in the database, under the issuer `lti:` followed by the mock's URL, `https://<MOCK_LMS_BRIDGE_IP>:8766`
on the rehearsal VM.

## Linking a course account to an SSO account

A person who signs in both by an LTI launch and through single sign-on
(SSO) can link the two from Settings, Profile, so every later launch lands
in the SSO account. The design is in ADR 0026. There
is no operator step to make linking available; it works once both an LMS
and the OIDC provider are configured.

- **The course account's workspace is archived, not deleted**, when it
  links, and unarchived automatically if the person unlinks. If it stays
  linked, an administrator who needs the old files back can unarchive it
  by hand from the account's page in the Users view, the same **Unarchive**
  button used for any other archived workspace; the account itself stays
  retired (it cannot sign in), only its workspace becomes reachable again.
- **A role grant is separate from the provider's role.** Each sign-in
  sets the role the provider gives (`provider_role`), from its groups or
  app roles. Promote and Make instructor in the Users view set a stored
  grant (`granted_role`) that a later sign-in cannot overwrite; the
  account gets the higher of the two. A grant change does not end
  sessions; the next request reads the new role. To see which is in play,
  open the account in the Users view: the Role column says, for example,
  "Administrator (from SSO)" for a provider role and "Administrator
  (granted)" for a stored grant.
- **Under Microsoft Entra ID, roles come from app roles or from three
  groups.** App roles arrive in the `roles` claim however many groups a
  person is in. In group mode the three groups' object IDs arrive in the
  `groups` claim; send only "Groups assigned to the application", so the
  claim holds at most the three and is never left out. No Microsoft Graph
  lookup is made.
- **Bulk actions and instructor member removal need no operator step.**
  The Users view's ticked-row Disable, Enable, Archive and Unarchive call
  the same single-row routes as clicking each one, so nothing here differs
  operationally. An instructor removing someone from their Course page
  writes an audit row (`course.member_removed`) and does not touch the
  account or its workspace; the removal holds until **Lift removal**, so
  asking the student to launch again does nothing (lifting writes
  `course.removal_lifted`).

## Backups

There are two ways backups run. A server installed with `apt install
portikus`, the lab VM included, backs itself up, which the next part
covers. A VM configured from a workstation with `make configure-vm` is
backed up by the separate host that runs it, which the rest of this
section covers.

### On an apt-installed server

The same backup scripts run on the server itself, as root, in a local
mode (ADR 0044). docs/INSTALL.md, "Backups: copying them off the server"
and "Rebuilding from an off-site backup", is the operator's guide; this is
what is where.

- **Timers.** `portikus-backup.timer` runs `portikus-backup.service` at
  02:30. `portikus-backup-channel.timer` runs
  `portikus-backup-channel.service` every 30 seconds, which takes the
  Backups tab's requests from the local worker, checks them as strictly as
  a VM's (ADR 0039), and runs them. Setup's `backup` role enables both
  only on the server itself, never on a VM configured from a workstation.
  Check them with `systemctl status portikus-backup.service
  portikus-backup-channel.service` and `journalctl -u
  portikus-backup.service`.
- **Sets kept, and running short of space.** The number of complete sets
  the nightly clean-up keeps is the `backup_keep` setup answer (1 to 999,
  14 by default, `portikus_backup_keep` in `portikus.yaml`). Setup writes it
  to `/etc/portikus/backup.env` as `PORTIKUS_SETUP_BACKUP_KEEP`, which both
  services read with `EnvironmentFile=-`. It has a different name from the
  scripts' own `PORTIKUS_BACKUP_KEEP` on purpose: a unit's own
  `PORTIKUS_BACKUP_KEEP`, such as one set in a drop-in, still wins. It
  is not editable from the admin page, because it drives a root script; the
  Backups tab shows it as **Sets kept**, with the command to change it
  (`sudo dpkg-reconfigure portikus`, which asks the question; a plain
  `portikus setup` only applies the file). A nightly run short of space,
  refused at the start or stopped at its byte budget, removes this server's
  old sets that retention could remove anyway (incomplete first, then the
  oldest complete, never younger than `MIN_AGE_DAYS` or among the newest
  `KEEP_COMPLETE`) and tries once more; it logs each removal and ends its
  result line with "made room by removing N old set(s)". If all of them
  would not be enough it removes none and fails. A requested backup
  (**Back up now**) never removes anything. A backup folder on a share needs
  `RequiresMountsFor=` and an immutable empty mount point (docs/INSTALL.md,
  "Backups: copying them off the server", "A backup folder on a share").
- **Deleting sets.** The Backups tab deletes one set or dump per request,
  and ticked rows send one request each. After a delete that worked, the
  channel takes the next request in the same run, up to 20 requests or 25
  seconds, so ticking many rows finishes within a few runs. Any other kind
  of request ends the run. The host decides what may go, whatever the page
  sends (ADR 0039): it refuses the newest 3 nightly sets
  (`PORTIKUS_BACKUP_KEEP_COMPLETE`), or the newest complete set of any
  kind when no nightly set is complete, and the page marks those rows as
  unavailable with the reason. A set counts as complete, here and in the
  nightly clean-up, only when it has no `FAILED` marker and earns credit:
  its `MANIFEST.mac` verifies with the current key or a kept
  `age-key.txt.replaced-<unix time>`, its MANIFEST names the set's own
  folder and lists no failed volume, and every payload it lists is
  present. A set copied in by hand with a payload missing, or without its
  MAC, therefore never pushes a verified set out of the newest three or
  out of the 14. A set made before MACs existed earns no credit. On a VM
  with a separate backup host, the backup account holds only the derived
  MAC key, so its own clean-up checks the MAC alone, and the channel on the
  server checks the whole set. With no key at all the channel refuses every
  delete. Sets made with **Back up now** do not count
  toward the 3 and can be deleted. The nightly clean-up keeps the newest
  14 complete sets (or `backup_keep`) and never removes a set younger than
  14 days.
- **Requested backups.** **Back up now** is limited by a log the host
  keeps (`/var/lib/portikus-backup-channel/requested-runs`), not by the
  sets that survive: at most 3 in 14 days
  (`PORTIKUS_BACKUP_MAX_REQUESTED`), an hour apart, and only with 1 GiB
  free. A set's `REQUESTED` marker records that it was requested.
- **Sets.** `/var/backups/portikus/local/<timestamp>`, root-only, the same
  form as a host's. Sets an administrator copies in by hand, with rsync or
  scp, are listed on the tab within 30 seconds and get the same checks: a
  symbolic link or a badly named folder is not listed, and a restore
  checks every file of the set before using it.
- **The key.** `/etc/portikus-backup/age-key.txt` and `recipients.txt`
  (root, 0600, in a 0700 directory), made by setup when there is no key.
  The tab's **Download backup key** and **Upload backup key** reach it
  only through `portikus-backup-key.socket`, which starts a root helper
  for each request (`/usr/lib/portikus/backup/portikus-backup-key`). Each
  download and upload is in the audit log with the key's public half,
  which a download derives from the same single read of the key file it
  sends, so the audited recipient is always the key's own; the key itself
  is in no log. The "not yet downloaded" reminder clears
  only once a download has been sent in full; an upload never clears it.
  An upload of a different key replaces it only after a confirmation, and
  only while no backup runs. An upload of the key already installed also
  waits while a backup runs. The key it replaces is kept beside it as
  `age-key.txt.replaced-<unix time>`, root-only, so sets made with it can
  still be opened: restore one with `sudo portikus restore --key
  /etc/portikus-backup/age-key.txt.replaced-<unix time> <timestamp>`
  (add `--check` first to prove the key opens the set). Delete a kept key by hand once no set needs it. A
  backup on the server encrypts only to the public key derived from the
  installed `age-key.txt`, not to `recipients.txt`, so a key swap that was
  killed part-way never leaves later sets readable with the replaced key.
  `recipients.txt` can then be stale until the helper's next upload puts it
  right; it is harmless, and the backup service cannot rewrite it because
  `/etc` is read-only there. If the tab
  says the helper did not answer, check `systemctl status
  portikus-backup-key.socket`.
- **Whole-server restore.** `sudo portikus restore --check <timestamp>`
  proves the key opens a set; `sudo portikus restore <timestamp>` restores
  it onto a server with no workspaces, projects or users besides the local
  administrator (`--start-check` also starts one workspace and checks it).
  It pauses both timers while it runs, and removes the set's `REQUESTED`
  marker, so a set copied back in does not count against the limit on
  requested backups. It needs free space beside the set about the size of
  the set, and says how many MiB it lacks if there is not enough ("Restore",
  below).
- **Off-server copies of the sets are optional.** Recovery from losing the
  server is the operator's job, through whole-server backups at the
  hypervisor (docs/SPEC.md section 24.9). With
  `portikus_backup_offsite` set, `portikus-backup-offsite.timer` pushes
  the newest verified set every hour with a write-only key: the target
  runs it through `rrsync -wo` into `incoming`, and the target's own
  `portikus-offsite-prune` moves sets in, at most one per UTC day, and
  counts a set as newer for retention only once per UTC day it moved in,
  by the target's clock, in its `promoted` file (ADR 0050). After an
  upgrade, copy the new script to the target (docs/INSTALL.md, "Upgrading
  the target's prune script"). Watch a run with `journalctl -u portikus-backup-offsite.service`;
  a failure sends an alert. docs/INSTALL.md, "Backups: copying them off
  the server", has the setup, and also shows a manual rsync or object
  storage copy. The target never needs the key.
- **Off-site status.** After each push that sends a set or fails,
  `backup-offsite.sh` writes `/var/lib/portikus-backup-offsite/result` (root,
  0600): `result` (success or failed), `finished_at`, `newest_set` and
  `host`, the target's host name only, never a user, path, key or reason.
  `portikus-backup-channel` adds it to its report, and the Backups tab
  shows it as **Off-site copy**: not set up (no target configured), set up
  with no copy sent yet, last copy succeeded, or last copy failed, which
  points to the unit's journal. A run that finds the newest set already on
  the target changes nothing, except that it records success after a
  failure. An old result is not shown while the copy is off. The row
  appears only on a server that backs itself up, not on a dev host's VM.
- **Restoring from the off-site copy.** The server's key cannot read the
  target, so pull sets back from a machine that can log in there. Copy
  the set folders from the target's folder (not `incoming`) onto the
  server, as INSTALL.md's "Rebuilding from an off-site backup", step 5,
  shows, then prove the key opens one with `sudo portikus restore --check
  <timestamp>` before restoring it.

### Authenticated sets

Anyone who knows a key's public half can encrypt a set to it, so a set
copied in from elsewhere could have been made by someone else, and a
whole-server restore loads its database as the database superuser. Each
set therefore carries `MANIFEST.mac`: an HMAC-SHA256 (a keyed checksum) of
its encrypted MANIFEST, under a key derived from the private backup key
(ADR 0044, "Authenticated sets"). The MANIFEST lists the size and SHA-256
of every other file in the set, so the MAC covers them too. The public
half alone cannot make one, and no second key needs keeping: the one
private key opens and checks every set.

- `restore.sh`, `restore-copy.sh` and the channel's listing check the MAC
  before they read anything else in the set. The Backups tab shows a set
  without a valid MAC as **Not verified**, and it cannot be restored from
  the tab.
- A set whose MAC is wrong is always refused. A set with no MAC, such as
  one made before this change, is refused unless root asks for it:
  `sudo portikus restore --unverified <timestamp>` on an apt-installed
  server, or `sudo ... restore.sh --unverified` on a host. Only do that
  for a set whose origin you know.
- On a host, whoever holds the private key can sign an older set it
  trusts, so it can be restored from the tab again:
  `python3 infra/host/portikus-backup-mac sign <private key> <set dir>`.
- On a host, the nightly backup runs as your account, which never holds
  the private key. It signs with `~/.config/portikus/backup-mac-key.txt`,
  which `make backup-setup` and `make backup-install-key` derive from the
  private key. That file can sign sets but not read them, and it can
  always be derived again. A backup whose signing key does not match the
  recipients file stops before it starts.
- `portikus-backup-mac verify <key> <set dir>` checks one set by hand: exit
  0 is genuine, 3 means it has no MAC, 4 means the MAC is wrong.

### On a VM with a separate backup host

These host timers are for VMs deployed from a workstation with
`make configure-vm` only. They were turned off for the pilot on
2026-09-29, when it moved to its own timers as an apt-installed server
("On an apt-installed server", above). `make backup-install-timer` and
`make backup-install-channel` refuse any VM whose own
`portikus-backup.timer` is enabled, as it is on every apt-installed
server, so they cannot be reinstalled for such a server by mistake. A host
has one of each timer, so installing them with `TOFU_ENV=rehearsal-libvirt`
points them at the rehearsal VM instead.

A backup is pulled from the VM to the host and encrypted there with age, a
small file-encryption tool (ADR 0024). It only reads from the VM: a
`pg_dump` of the platform database and of Dex's `dex` database, and an
Incus export of each workspace's home and recovery
volume, each taken from a short-lived snapshot.

- **When.** Nightly at 02:30 host time, by the host timer
  `portikus-backup.timer`. Install or update it with
  `make backup-install-timer` (rerun after `backup.sh` changes). The timer
  does not catch up: a host that was off at 02:30 skips that night, so a
  backup never starts during class. `make backup` runs one by hand.
- **Where.** `/var/backups/portikus/<hostname>/<timestamp>`, mode 0700,
  for example `/var/backups/portikus/portikus/20260924T023000Z`. Each set
  holds the database dump, Dex's accounts (`dex.dump`, when Dex is the
  provider), one file per volume, a per-file index, and a `MANIFEST`, all
  encrypted. The 14 newest complete sets
  per VM are kept. The directory is outside the libvirt pool, so
  `make destroy-pilot` never touches it.
- **A failed set.** If a volume's export fails, the others are still saved,
  the set gets a `FAILED` file, and the run exits non-zero. Check
  `systemctl status portikus-backup.service` on the host.
- **The key.** `make backup-setup` (run by `make backup`) makes the age key
  pair once: the public half at `~/.config/portikus/backup-recipients.txt`
  and the private half at `~/.config/portikus/backup-age-key.txt`. Backing
  up needs only the public half and the signing key derived from the
  private half ("Authenticated sets" above). Restoring from the admin page
  needs the private half on the host, root-only (ADR 0039):

  ```
  make backup-install-key KEY=~/.config/portikus/backup-age-key.txt
  ```

  This checks that the key matches the recipients file, installs it as
  `/etc/portikus-backup/age-key.txt` (owner root, mode 0600, in a 0700
  directory), and derives the signing key. **Keep your password-manager copy** as the recovery copy,
  and delete the one in your home directory afterwards. Accepted risk:
  **whoever takes the host can read every backup.** Without any copy of
  the key no backup can be read.
- **The admin page's channel.** The Backups tab does not reach the host.
  It records a request, and a host timer, `portikus-backup-channel.timer`,
  asks the VM for one every 30 seconds over SSH as your account, runs it,
  and sends back the result and a fresh status (the sets, the dumps, the
  nightly timer, whether the key is installed). It runs Back up now,
  deletes a set or a pre-change dump, and restores one workspace. The
  host checks every value the VM sends against a strict pattern and runs
  nothing it does not recognise. `make backup-install-timer` installs it
  with the nightly timer; `make backup-install-channel` installs it alone.
  There is one channel per host: `make backup-install-channel
  TOFU_ENV=rehearsal-libvirt` points it at the rehearsal VM.
  Check it with `systemctl status portikus-backup-channel.service` and
  `journalctl -u portikus-backup-channel.service`. When the page says
  the host has not reported for more than 3 minutes, look there first.
- **Off-host copy, weekly.** The sets sit on the same physical disk as the
  VM, so they protect against losing the VM or a mistake, not against
  losing the disk. Once a week, copy `/var/backups/portikus` to external
  storage. Automating this is a later task.

What is not backed up: Docker volumes and container root filesystems.
Reset Docker and Rebuild recreate them, and SPEC.md section 17.3 says
packages a student installs are not kept.

## Restore

Start every restore drill by proving the key still opens the newest set.
This touches no VM:

```
PORTIKUS_BACKUP_IDENTITY=<path to the private key> \
  bash infra/host/restore.sh --check /var/backups/portikus/portikus/<timestamp>
```

With the key installed on the host, the path is
`/etc/portikus-backup/age-key.txt`, and the command needs `sudo` in front.

**One workspace, from the admin page.** On the Backups tab, open a set
and choose "Restore a workspace…". The workspace must be running. The
channel checks that the set holds that workspace's home, that
`~/restored-<date>-<time>` (the set's UTC time) does not exist yet, and
that the home has room for the copy with 5% of its free space to spare.
It then decrypts the home on the host, as root, and unpacks it inside the
workspace as the student (uid 1000), into that new folder beside the live
files. Nothing is merged or overwritten, and the copy counts against the
student's home quota. The student is told where it is. A copy that fails
part way is removed, so the request can simply be repeated.

"Replace home…" on a finished copy is a second, confirmed step. The
worker makes a `before-replace-home` recovery point of each project and
stops the workspace. The channel imports the set's home volume as
`<instance>-home-import`, and the controller swaps it in. The previous
home is kept, untouched, as `<instance>-home-replaced-<unix seconds>` and
listed on the Backups tab until an administrator deletes it
(ADR 0040).

**Putting a kept home back.** There is no button for this. With the
workspace stopped from the admin page, on the VM (`X` is the instance
name, `N` the kept home's number):

```
sudo incus config device remove X home --project portikus
sudo incus storage volume rename workspace-data X-home X-home-replaced-$(date +%s) --project portikus
sudo incus storage volume rename workspace-data X-home-replaced-N X-home --project portikus
sudo incus config device add X home disk pool=workspace-data source=X-home path=/home/student --project portikus
```

The home it replaced becomes a kept home in turn, so this too can be
undone. Start the workspace from the admin page and ask the student to
check it.

**Onto the rehearsal VM** (a drill, or the cutover rehearsal):

```
make rehearsal-up
make configure-vm TOFU_ENV=rehearsal-libvirt PORTIKUS_DEX_UPSTREAM=<as the backup's server>
make restore TOFU_ENV=rehearsal-libvirt BACKUP=/var/backups/portikus/portikus/<timestamp> START_CHECK=1
```

`make restore` refuses the retired pilot VM's environment (`dev-libvirt`) and any VM whose hostname
is not the one in the state. It refuses a target that already has any
workspace volume, workspace, project, or user other than the local
administrator, so it can never overwrite a live VM. A freshly configured
VM holds only that one account, and the restore treats it as empty. The
restore replaces the whole database with the backup's, so the target's
local administrator goes with it. If the backup has its own local
administrator, that one comes back, with its password when the set holds
a `dex.dump`. If it has none, the next `make configure-vm` makes a new one
and prints where its one-time password is. The restore loads the
database, imports each volume under its original name, and leaves every
restored workspace stopped. `START_CHECK=1` then
starts one workspace, checks its files and Git commits from inside it, and
stops it. When the exercise is over, run
`make restore TOFU_ENV=rehearsal-libvirt BACKUP=<same set> REMOVE=1` and
then `make rehearsal-destroy`.

**Onto an empty server, for a real disaster recovery.** If an
apt-installed server is lost, follow docs/INSTALL.md, "Rebuilding from an
off-site backup", on a new server with the same web address and port, so
the database's recorded Dex issuer still matches.

**What a whole-server restore needs and does.** It first copies the set
into a private folder beside it and works only from that copy. The disk
therefore needs free space about the size of the set (every dump, volume
and index it holds); if there is not enough, it stops before changing
anything and says how many MiB it needs. Each copied file is deleted once
it has been used. Only encrypted files go beside the set: the key's copy,
the decrypted MANIFEST and the indexes live in a private 0700 folder in
memory, under `/run` for root or `$XDG_RUNTIME_DIR` for an operator
account, and the same exit trap removes it. An operator run with neither
stops with a message instead of using the disk. A crash can leave that
folder until the next reboot, in memory only. Before any service starts, it revokes every API key and
cancels every pending invitation, password-reset and invitation email
link, account-link request and assistant approval, as it ends every
session. Nothing is deleted, so the audit trail stays readable. A backup
made before API keys existed restores the same way. It is a root step on
the host that no key or MCP client can run. Afterwards, make a fresh API
key in the browser, with the second-factor check the page asks for, before
an agent starts.

**The restore notice.** On restart the API copies a small marker the
restore leaves at `/var/lib/portikus/restore/notice.json` into the
settings. The marker holds a restore id, the backup's date and the restore
time, and nothing else. The next time an administrator opens **Admin**, a
notice at the top of every page says "Restored from a backup of" that date,
and lists every staff account (administrators and instructors) and every
disabled account, as they are at that moment. It stays until an
administrator chooses **Dismiss**; the notice then goes for all
administrators, and `restore.notice_dismissed` is written to the audit log
with who dismissed it. Dismissal asks for no second-factor check, because
it grants nothing. A second restore raises a new notice. The marker is
never changed or deleted, and a marker that is not exactly one line of the
three expected fields is logged and ignored. An MCP client reads the same
notice with the `restore.notice` operation (administrator keys only); use a
fresh key, because the restore revoked every older one. Dismissing is not
an MCP operation. Tell the administrators to read the lists against the
old server's audit log before dismissing (docs/SPEC.md section 24.9).

**After a restore.** Changes made after the backup are not in the restored
data. If the old server still exists, read its audit log since the
backup's date, on its **Audit** tab or through `audit.list` with a
read-scope key made there, and re-apply the changes on the restored server:
disable accounts, remove roles and revoke invitations again, by hand or
through an MCP client that uses a fresh key made on the restored server. If
the old server is lost, those changes are lost with it. Review the API
keys, the invitations and the staff roles.
docs/INSTALL.md, "Rebuilding from an off-site backup", has the steps.

**After a hypervisor rollback.** Putting the whole server back from a
hypervisor backup (for example Proxmox Backup Server) is accepted, with no
extra tool. It brings back revoked API keys, old invitations and reset links,
and removed roles, and Portikus does not clean up after it. Review the API
keys, the invitations and the staff roles afterwards (docs/SPEC.md section
24.9).

## The rehearsal VM

`TOFU_ENV=rehearsal-libvirt` selects the rehearsal VM: `portikus-rehearsal`,
on its own network `10.101.0.0/24`, with its own disk pool and its own
OpenTofu state under `~/.local/state/portikus/rehearsal-libvirt/`. It
shares nothing with the retired pilot VM beside it.

- `make rehearsal-up` creates or updates it and waits for it. It refuses
  when the host has less free memory than the VM needs.
  `REHEARSAL_VCPUS`, `REHEARSAL_MEMORY_MB` and `REHEARSAL_DATA_DISK_GB`
  size it (8 vCPUs and 8 GiB by default). The libvirt provider cannot
  change a VM that has a snapshot, so before changing `REHEARSAL_VCPUS`
  or `REHEARSAL_MEMORY_MB` on a kept VM, delete its snapshot
  (`virsh -c qemu:///system snapshot-delete portikus-rehearsal ready`) and
  take a new one afterwards. `make rehearsal-destroy` deletes the snapshot
  itself. It pins the VM's SSH host key
  in ~/.ssh/known_hosts, read over the host's own network, and `make
  rehearsal-rollback` pins the snapshot's key again; every connection to
  it checks that key.
- Pass `TOFU_ENV=rehearsal-libvirt` to every target aimed at it.
- Configure it with the `PORTIKUS_PUBLIC_HOST` and port of the server
  whose backup it restores, so the restored database's issuer matches. The VM resolves that name to itself.
- **It is never published.** `make publish-vm` refuses it, because port
  8443 belongs to the retired pilot VM.
- **Destroy it after an exercise that restored student data** with
  `make rehearsal-destroy`. Otherwise it may be kept between runs:
  `make rehearsal-snapshot` saves it as "ready" after install, first
  sign-in and `make build-workspace-image`, and `make rehearsal-rollback`
  puts it back to that snapshot before the next smoke run.
- **`make install-test`** rehearses the operator's install
  (docs/INSTALL.md) on a fresh rehearsal VM and destroys it at the end
  (`infra/tests/install-test.sh`). It makes a throwaway signing key,
  builds the package from the checkout so that it trusts that key, serves
  a local signed apt repository and signed workspace image releases from
  this host, preseeds a Dex-only install with Caddy's own certificate
  authority, runs `apt install portikus` and follows setup, signs in with
  `/etc/portikus/admin-password` and changes the password, runs the smoke
  test, and then upgrades to a second version from the same repository.
  `UPGRADE_FROM_PUBLISHED=1` installs the newest published release first
  and upgrades from it to the local build instead.
  `IMAGE_JOBS=1` adds the workspace image rehearsal
  (`infra/tests/image-job-rehearsal.py`, about 90 minutes more), and
  `KEEP_VM=1` leaves the VM for debugging, with the apt source for the
  test's own repository removed, since that repository stops being
  served when the test ends. It refuses to start when a
  rehearsal VM already exists. The image comes from the newest CI build
  of `infra/workspace-image/`, downloaded once into
  `~/.cache/portikus/rehearsal-image/`; CI keeps that build for one day,
  so after the cache is lost, give `REHEARSAL_IMAGE_DIR=<dir>` holding
  `incus.tar.xz`, `rootfs.squashfs` and `manifest.json`.

## The package signing key

One OpenPGP key signs the apt repository and every workspace image
release (docs/SPEC.md section 21.13). Its fingerprint is
`9F6FD4CD5CC5C43AB5125705015D38802EF8D0F4`, and it does not expire.

- **The public half** is committed as `packaging/portikus-archive-keyring.asc`.
  The package installs it as
  `/usr/share/keyrings/portikus-archive-keyring.gpg`, and the repository
  publishes it beside itself. That file is an ordinary package file, not
  a configuration file, so every upgrade writes it again (measured by
  `make install-test`: the file's time and inode change on upgrade).
- **The private half** exists only as the GitHub Actions secret
  `APT_SIGNING_KEY` in the `publish` environment, which only the release
  and image publish jobs can read, and in the maintainer's offline copy,
  kept with the key's **revocation certificate**. Neither is on this host's
  checkout or on any server.
- **Rehearsals never use it.** `make install-test` makes a throwaway key
  and builds a package that trusts it instead
  (`PORTIKUS_ARCHIVE_KEYRING=<public key file> scripts/build-deb.sh`).
  Such a package must never be published.

**If the key is stolen or the secret leaks:**

1. Delete the `APT_SIGNING_KEY` secret, so no workflow signs with it.
2. On an offline machine, import the public key and the revocation
   certificate (`gpg --import portikus-archive-keyring.asc
   revocation-certificate.asc`), then export the revoked public key.
3. Make a new key pair that does not expire, and its revocation
   certificate, on the same offline machine. Put the new private key in
   `APT_SIGNING_KEY`.
4. Commit the new public key as `packaging/portikus-archive-keyring.asc`
   by pull request and merge it. The release run that the merge starts
   stops at "Download the published packages", because the new key cannot
   verify the index the old key signed. That is expected. The old index is
   never checked with the old key, since a stolen key may have signed it.
5. In GitHub, open Actions, Release, Run workflow. Choose `main` and tick
   "Publish a repository holding only this release". The run builds from
   `main`, skips the download step, signs with the new key, and replaces
   the whole site, so it holds only that release. The run refuses any ref
   but `main`.
6. Check it from a machine that trusts only the new key: `apt update` shows
   no signature error and `apt install portikus` installs the new version.
   The weekly re-sign then works against the new repository without a
   change.
7. Sign each workspace image release still in use again too: sign its
   `SHA256SUMS` with the new key (`gpg --armor --detach-sign`) and replace
   `SHA256SUMS.asc` with `gh release upload <tag> SHA256SUMS.asc --clobber`.
   Then publish the revoked old key beside the new one, and announce both,
   with the new fingerprint, on the project's GitHub page.

A fresh repository holds one version, so servers cannot install an older
one from it. Normal releases never use the option.

Operators then move to the new key by hand, as docs/INSTALL.md, "If the
signing key is ever compromised", says. That is deliberate. Servers trust
only the key file they hold, and a release signed with the stolen key
could replace that file on upgrade, so a new key must come from the
announcement, checked by its fingerprint, not from a package.

## VM disk files on the host

Each VM's OS and data disks are qcow2 files under
`/var/lib/libvirt/images/<vm>/`. When the guest frees space (its
`fstrim` timer, a deleted workspace), the host file shrinks too. Two
settings in `infra/tofu/modules/platform-vm` (libvirt provider 0.9) make
that work:

- Both volumes are created as qcow2 compat 1.1 (`target.compat`) and
  sparse (`allocation = 0`). libvirt's default is compat 0.10, where a
  discard frees nothing on a disk with a backing file.
- Both domain disks set `discard = "unmap"` and `detect_zeros = "unmap"`
  on their driver. Without them QEMU drops the guest's discards, and the
  files only grow. The pilot's data disk once reached 122 GB on the host
  while Incus used 14 GB.

The domain attaches the disks as plain files, not pool volumes, because
libvirt's AppArmor helper on Ubuntu and Pop!_OS does not resolve pool
volumes and would deny QEMU its disks.

The retired pilot's `dev-libvirt` state was written by provider 0.8 and is
not migrated: its code is upgraded so `tofu validate` passes, but it is
never planned or applied. A VM made by 0.8 is not converted; recreate it.

Check a disk with `sudo qemu-img info -U <file>` (look for `compat: 1.1`)
and `sudo du -h <file>`.

**If a file grew anyway**, for example because libvirt snapshots hold old
blocks, compact it while the VM is off:

1. Delete snapshots you no longer need (`virsh snapshot-list <vm>`,
   `virsh snapshot-delete <vm> <name>`). They are stored inside the files.
2. Run `sudo fstrim -av` in the guest, then `virsh shutdown <vm>`.
3. For each disk, `sudo qemu-img convert -O qcow2 <file> <file>.new`. For
   the OS disk add `-B <vm>-base.qcow2 -F qcow2` to keep its backing file.
4. Check with `qemu-img check <file>.new` and
   `qemu-img compare <file> <file>.new`. Then rename the original to
   `<file>.orig` and `<file>.new` to `<file>`, owned by `libvirt-qemu:kvm`
   with mode 0644.
5. Start the VM, run `make smoke-test`, and confirm `make infra-plan`
   replaces nothing. Only then delete the `.orig` files.

## The resource guard and idle stop

The worker slows a workspace that keeps its CPUs busy, marks one that
keeps its memory near its limit, and stops one nobody has used for a
while (SPEC.md sections 6.4 and 19.4, ADR 0032). Every value is a
runtime setting; nothing is set in Ansible or an environment file.

**Settings** (admin area, Settings tab). The first five are in the
**Resource guard** section, saved with **Save resource guard**. **Idle stop**
is in **When workspaces stop**, saved with **Save stop times**.

| Setting | Default | Allowed |
|---|---|---|
| Heavy CPU use | 80% | 1 to 100 (100 turns the CPU check off) |
| High memory | 90% | 1 to 100 (100 turns the memory check off) |
| Measuring period | 30 minutes | 5 to 240 minutes |
| Speed while slowed | 25% of the CPU limit | 5 to 100 (100 means the throttle changes nothing) |
| Idle stop | 60 minutes | 0 (never) or 10 to 1440 minutes |

A change takes effect within a minute. Lowering the idle time never
stops a workspace at once; its owner first sees "Still working?" for
five minutes.

**One workspace.** Open the workspace on the Users tab. Its detail
panel has a "Resource guard" section with the current state, the last
activity time, and an overrides dialog for the same five values. An
empty field uses the platform value. Use it to raise the CPU threshold
for a course that runs long builds, or set idle stop to 0 for a
workspace that must run an unattended job.

**Lifting a throttle or clearing a flag.** Throttled and flagged
workspaces show **Throttled** or **High memory** in the Workspaces
table and are listed under "Resource guard" in the Health tab. In the
workspace's detail panel, choose **Lift throttle** or **Clear memory
flag**. The row clears at once, the workspace's usage history is
dropped so it gets a full new window, and the worker restores full CPU
within a minute. If the load is still there, the throttle returns one
window later. A student can also restore full speed themselves by
stopping and starting the workspace. Each throttle, lift and flag is in
the audit log; look there for a workspace that is throttled again and
again.

A CPU limit of 2 means 2 CPUs' worth of time, not two particular CPUs. The
workspace sees 4 CPUs (twice the limit, or all the VM's if it has fewer),
and its cgroup shows `cpu.max` as `200000 100000`. In Incus these are
`limits.cpu` (4), `limits.cpu.allowance` (`200ms/100ms`) and
`user.portikus.cpu_limit` (2). A program that sizes itself by the CPU count
starts twice as many workers as the limit.

With 2 CPUs per workspace, the default 25% share is an
allowance of `50ms/100ms`, and the workspace's cgroup shows `cpu.max` as
`50000 100000`. The average recorded with a throttle can be above 100%
after the student rebooted the workspace from inside: the guard counts
up to a minute before each restart as full use of every CPU, because
that use is never seen.

Memory is counted without page cache, but files in the workspace's
`/tmp` live in memory (it is a tmpfs) and cannot be reclaimed, so large
files there can raise the memory flag.

**The acceptable-use statement.** Every account, administrators
included, accepts it at first sign-in and again after any change to its
text. Edit it in the Settings tab, "Acceptable use": plain text, blank
lines between paragraphs, at most 10,000 characters. **Restore built-in
text…** returns to the built-in text, after a confirmation, and saves at
once. Saving any change sends
everyone, including people signed in right now, to the statement at
their next request; their workspaces keep running. Make changes outside
class time where you can.

### The network guard

The same worker loop also watches each running workspace's network
(SPEC.md section 19.4, ADR 0089). Every minute it stores the byte counters
Incus keeps for the workspace's network connection, and it slows a
direction (upload or download) that averaged over its limit for the
whole averaging period, to a lower rate, in that direction only. The
values are in the **Network guard** section of the Settings tab (defaults:
15 minutes, 5 Mbit/s up, 100 Mbit/s down, slowed to 2 up and 10 down, lifted
after 15 quiet minutes), and a tick box turns it off for the site. Turning it
off lifts every slowdown the next time each workspace is checked.

- **Each direction on its own.** A direction trips, is audited and lifts
  separately from the other. The audit actions are
  `workspace.network_throttled` and `workspace.network_throttle_lifted`;
  the lift's reason is `idle`, `stopped` or `administrator`.
- **What lifts it.** A quiet period (the direction averaged below half its
  slowed rate), the workspace stopping, an administrator's **Lift throttle**,
  or the guard being turned off. A throttle is kept in its own column
  (`workspaces.network_throttle`), apart from an administrator's cap. The
  worker's limits sync is the only thing that writes a workspace's network
  limits, and it applies the lower of the cap and the throttle, so a lift
  restores the cap.
- **Docker pulls count.** Incus limits a network connection, not a
  destination, so traffic to the Docker pull cache, Squid and the DNS
  service on the server counts like any other. A 15-minute average at 100
  Mbit/s does not trip on ordinary pulls.
- **If the byte counters stop.** A sample with no counters adds no bytes. If
  a workspace's samples stop carrying them (an Incus that no longer reports
  `bytes_received` and `bytes_sent`), the guard reads that as no traffic: it
  cannot trip a new throttle, and an existing one lifts at the end of its
  quiet period whatever the workspace is doing (ADR 0089). A running
  workspace whose Network figure on the Users tab stays a dash for several
  minutes is the sign.
- **Who is told.** The owner, and every administrator once per slowdown,
  without the student's name. Logs and audit rows hold no addresses.

### Site workspace limits: tune them on the Settings tab

CPUs, memory, processes, upload, download, and the home and Docker volume
sizes of new workspaces are columns on the settings row, under **Workspace
limits** on the Settings tab. They are no longer Ansible variables that
need a redeploy. Every ten seconds the worker's limits sync works out
what each workspace with an instance must have (its own override, else the site
value, lowered by a network throttle), compares it with what it last applied,
and writes any difference, so a changed value reaches running workspaces
without a restart.

- **Do not change the Ansible values.** `workspace_cpu_limit`,
  `workspace_memory_limit`, `workspace_process_limit`,
  `workspace_network_upload_limit` and `workspace_network_download_limit` in
  `infra/ansible/site.yml` set the Incus profile once, at install, and are
  what an instance has before its first sync. Keep the two network values
  at 10 and 200 Mbit/s, the Settings defaults: a workspace whose caps equal
  the profile's keeps no network device of its own and follows the profile,
  so a later change to the Ansible value would quietly override the Settings
  value for those workspaces. `make configure-vm` no longer applies a
  network change to running workspaces; the Settings tab does.
- **The home and Docker sizes** are read when a workspace is created.
  Existing volumes keep their size and can only grow, from **Edit quotas**.
  The root disk size and disk speed stay in Ansible.
- **Memory and CPUs are checked against the host.** A value above the
  server's own is refused. While the server has not reported its size
  (right after a start), a change to the site CPUs or memory is refused
  until it has.
- **The first sync after the upgrade writes every workspace's limits once.**
  A workspace's stored record of what was applied lacks the new keys, so each
  instance gets one write at the first tick, even though most values are
  unchanged. Expect it in the Incus log, and do not read it as a fault. The
  profile's memory is now `4GiB`, to agree with the 4,096 MiB setting, a
  small increase over the old `4GB` (4,000,000,000 bytes).

### Traffic shaping on the uplink

Off by default, and set by two `portikus setup` answers, `portikus_shaping_workspace_upload_mbit`
and `portikus_shaping_tunnel_mbit` (docs/INSTALL.md, "Traffic shaping",
says how to choose them; SPEC.md section 23.6 has the design). Set them
again when the uplink changes.

- **What runs.** `portikus-traffic-shaping.service`, a oneshot unit, builds
  the tree on the default route's interface at boot and when a value
  changes, reading `/etc/portikus/shaping.env`. `portikus-shaping-status.timer`
  writes each limit's rate, bytes sent and drops to `/run/portikus-shaping.json`
  every minute; the controller reads it (a file over five minutes old counts
  as missing), and the Health tab shows the Platform card's "Workspace
  uploads" and "Tunnel" lines. The file holds counts only, no address.
- **Look at it.** `sudo tc -s qdisc show dev <uplink>` and `sudo tc -s class
  show dev <uplink>` show the tree and what each class has sent;
  `sudo nft list ruleset` shows the marks in the mangle chains. Both limits
  blank removes the tree.
- **Preview traffic.** A student's preview goes out through Caddy, not
  forwarded from the workspace, so it is outside the workspace upload
  budget; it goes in the tunnel class behind a tunnel. Each workspace is
  still held to its own upload cap while it serves one (SPEC.md section 23.6).
- **Checking it.** `infra/tests/shaping.sh`, on the rehearsal VM, runs four
  workspaces under a budget, checks that Squid's traffic counts, that a
  terminal echo stays fast with the tunnel class full, and that the tree
  survives a reboot.

### The storage timer and the thin pool's metadata snapshot

`portikus-thinpool-status.timer` (from the `lvm` role) runs every minute
and, as root, writes `/run/portikus-thinpool.json` (the pool's data and
metadata use) and `/run/portikus-thin-volumes.json` (the blocks each thin
volume holds, which feeds the Storage column on the Users tab). For
the second file it reads the pool's metadata from a snapshot. A thin pool
allows only **one** metadata snapshot at a time, and the timer owns it: each
run releases a snapshot it finds, reserves its own, runs `thin_ls`, and
releases it again, also when it is stopped part-way (the unit has a 50-second
start limit, so it never overlaps the next run).

So another tool that holds the pool's metadata snapshot, such as a `thin_dump`
or `thin_delta` run by hand, a backup tool for thin volumes, or a monitoring
agent, loses it within a minute, and its own reserve fails while the timer
holds it. Do not use the snapshot for anything else on this server. To
read the metadata by other means, stop the timer first
(`sudo systemctl stop portikus-thinpool-status.timer`), and start it again
afterwards. If `thin_ls` fails, the pool file is still written, and only the
volumes file goes stale (the Storage column shows dashes after five minutes);
`journalctl -u portikus-thinpool-status.service` says why.

## First deploy with the resilience limits

The first deploy that includes the platform resilience limits restarts
Caddy once and PostgreSQL once, because their systemd drop-ins change and
a new memory protection only takes effect on a restart. The API and worker
restart with PostgreSQL. Expect a few seconds of errors during the play.
Later deploys restart neither unless those drop-ins change again. Changing
the workspace limits, the network caps included, does not need workspaces
stopped: they are set on the Settings tab ("Site workspace limits", above).

## Capacity and resizing

docs/CAPACITY.md has the load test results, the cost of each workspace,
the size a class server needs, and how memory pressure is handled. In
short: for 25 active workspaces and 100 provisioned ones, a server needs
8 vCPUs, 16 GiB of memory and a 200 GiB
data disk, or 20 GiB when all 25 students run a coding agent with code
help on. Resizing is done in a window you choose, after a backup.

### Host hardware for a class of about 24

The 16 GiB figure is a floor, not a comfortable size. It was worked out
from a load test that used a 150 MB stand-in for the coding agent, and a
real agent, a dev server and a Docker container can double a workspace's
memory (docs/CAPACITY.md, "The size a class server needs"). Give the
class VM 24 to 32 GiB of memory and 12 or more vCPUs, so a whole class can build
at once without waiting on each other.

The host needs room for that VM, its own operating system, the nightly
backups, and the rehearsal VM (8 GiB by default) so that a restore drill
or load test does not mean stopping the class.

| | Minimum | Recommended |
|---|---|---|
| CPU | 8 cores, 16 threads | 12 to 16 cores |
| Memory | 32 GB | 64 GB |
| Disk | 1 TB NVMe SSD | 2 TB NVMe SSD |
| Network | Wired gigabit | Wired gigabit |

- **Memory.** 32 GB runs the class VM but not the rehearsal VM beside it.
  64 GB runs both, and leaves room for the editor's code help (its
  language servers), which adds about 240 MiB per active student with all
  three languages on (docs/CAPACITY.md, "Code help on a 16 GiB VM").
  Languages can be turned off under **Student tools** on the Settings tab.
- **Disk.** The VM takes a 20 GiB system disk and a 200 GiB data disk.
  The host also keeps the 14 newest backup sets under
  `/var/backups/portikus/`, which grow with student files and Docker
  images. NVMe matters because many students running `npm install` or
  Docker builds at once are limited mostly by disk speed.
- **Virtualisation.** Hardware virtualisation (KVM) must be on in the
  BIOS or UEFI (infra/README.md).
- **Off-host backups.** An external drive or network storage for the
  optional off-host copy of the backups. An apt-installed server can push
  it there itself every hour; a workstation-deployed VM's host copies it
  by hand (see "Backups" above).

A desktop or small tower workstation is enough; server hardware is not
needed at this size. Before a class starts, confirm the size you chose
with the one-time full load test on the production VM ("Security test and
load test", "Before a class starts"); the rehearsal VM is too small to
answer that question.

To rent a host instead of buying one, docs/HOSTING.md compares providers
and prices for this size, dated 2026-09-23.

## Security test and load test

- **`make security-test`** runs the VM security suite through the real
  edge. It makes its own users and two workspaces, touches nothing else,
  checks every other workspace and setting is unchanged, and cleans up.
  Run it on the lab VM after every deploy until the class starts, never
  after. `SWEEP=1` removes the leftovers
  of a run that was killed. `PORTIKUS_SECURITY_HEAVY=1` adds tests that
  push a workspace past its memory limit; they need a VM with no other
  workspace running, so stop or delete the VM's test workspaces first.
  On a host installed straight from the apt package, with no VM, run
  `make security-test SECURITY_TARGET=host` on that host from a checkout,
  as a user with sudo. Checks that need a libvirt host in front are
  listed as not applicable (infra/README.md, "Security test"). So are the
  heavy checks that reboot the host or kill Caddy and PostgreSQL, since
  the suite would be acting on the host it runs on. Among its
  checks, a recovery point made in the suite's own workspace must hold no
  Claude Code or Codex login, and restoring it must bring back every
  owner and mode.
- **`make backup-scope-test`** checks what the backup and restore scripts
  may touch, with fake Incus and SSH commands and no VM. `make
  infra-check` runs it too.
- **`make load-test TOFU_ENV=rehearsal-libvirt N=25`** runs the load test
  (`infra/tests/load-test.sh`) on the rehearsal VM. The script refuses
  the retired pilot VM, a VM Ansible or a restore is using, and a VM without memory
  or disk room for N workspaces. It removes only the users and workspaces
  it made. N counts one abusive workspace for the final noisy-neighbour
  phase, so it is at least 2. Destroy the rehearsal VM afterwards if it held restored data.
- **Before a class starts** (docs/SPEC.md sections 25.2 and 30), on the
  production VM while it is still empty: run `make security-test`, then
  the full load test once, with the class size plus one abusive workspace
  (`N=25` for the Kitestring class's 24 students). The rehearsal VM is
  small on purpose (about 8 cores and 8 GB) and cannot say whether the
  production VM holds the class; only a run on the production VM can. The
  load test refuses any target but the rehearsal VM unless
  `PORTIKUS_LOAD_PRODUCTION_ONCE` names the target's address, and then
  only while the server holds no workspace (delete your own first) and has
  no `/var/lib/portikus/load-test-production`. The run writes that file
  before it creates anything, so the override works once; to allow
  another run, remove the file by hand. On the lab VM:
  `PORTIKUS_LOAD_PRODUCTION_ONCE=10.20.30.30 PORTIKUS_SSH_USER=todd PORTIKUS_PUBLIC_HOST=portikus.kitestringlabs.org bash infra/tests/load-test.sh 10.20.30.30 25`.
  The load test's last phase is the noisy-neighbour run: the last
  workspace floods its own sockets, files, disk and messages, slow
  anonymous connections hold the edge, and every other student must sign
  in, save a file and open a terminal within 5 seconds each, while the
  API stays under three quarters of its memory limit, is not killed, and
  drains its queues. Each release's scheduled rehearsal runs this phase
  with four students and one abusive workspace after the security suite
  (`infra/host/rehearsal-nightly.sh`).

## The site certificate

After install, the administrator chooses the HTTPS certificate on the
admin page's **Certificate** tab (docs/ADMIN-GUIDE.md, "The site
certificate"; ADR 0046). Setup, upgrades and `dpkg-reconfigure` never
change it.

### Where certificate state lives

| Path | What it holds |
|---|---|
| `/etc/portikus/certificate/` | The settings in use (root-owned, readable by Caddy). `settings.json` has no secrets; `secrets/` holds DNS tokens, the EAB key and a Google service-account key, one file each (root:caddy, 0640), which Caddy reads through `{file.…}` placeholders in the snippet; `files/` holds uploaded certificates and keys; `tls.caddy` is the snippet Caddy's site blocks import; `previous/` is the one earlier generation that Roll back and the reset command restore. |
| `/var/lib/portikus/certificate/` | `status.json`, written each hour by the check: issuer, names and expiry in use, and whether the last renewal worked. `root.crt` is Caddy's internal root certificate, readable by anyone. |
| `/var/lib/portikus/certificate-jobs/` | One directory per job (the last 20), each with `request.json` (secrets replaced by "set" flags), `status.json` and `log.txt`. |

The page writes a request file and the root job `portikus-certificate-job`
does the work. Do not edit these files by hand; Caddy and the job assume
what they wrote. The job and the hourly check log to
`sudo journalctl -u portikus-certificate-job -u portikus-certificate-check`.
Caddy's own messages about getting and renewing certificates are in
`sudo journalctl -u caddy`.

### Renewal failures and expiry warnings

Caddy renews ACME certificates on its own, about 30 days before they
expire. The hourly check reads the certificate in use and Caddy's log.
When a renewal fails, or the certificate expires within 14 days, every
enabled administrator gets a notification in Portikus, once per
certificate per condition. There is no email yet.

On a warning, open the Certificate tab, read the error, and fix the cause:
usually an expired or narrowed DNS token, a changed DNS record, or port 80
blocked for HTTP-01. Then choose **Renew now**. Uploaded certificates are
never renewed; upload new files before the old ones expire.

### Own authority on a public address

The certificate job refuses Caddy's internal authority when the site name
resolves to a public address, unless
`portikus_allow_internal_ca_on_public_address: true` is set in
`/etc/portikus/portikus.yaml` (docs/INSTALL.md). The hourly check repeats
the test; while the internal authority serves a public address, it sends
a warning alert and the Certificate tab shows a banner.

The test asks the host's own upstream DNS server, not `/etc/hosts`. Two
consequences: if the only server it can find is the systemd stub at
127.0.0.53, every name reads as "unknown", which is allowed; and
split-horizon DNS, where the host's server gives a private answer for a
name that is public outside, reads a public site as private.

### Recovering an unreachable site: `portikus reset-certificate`

Use this when the site cannot be reached in a browser because of its
certificate, so the Certificate tab cannot be used either. For example,
an uploaded certificate expired, or a change left Caddy without a
certificate it can serve.

```
sudo portikus reset-certificate
```

It switches the site back to Portikus's own certificate authority, keeps
the settings it replaced as the previous generation, reloads Caddy, and
prints the path of the internal root certificate:

```
The site now uses Caddy's internal certificate authority.
Browsers must trust its root certificate: /var/lib/portikus/certificate/root.crt
The earlier settings are kept; Roll back on the Certificate tab returns to them.
```

It also records a `reset` job, so the reset appears in the admin audit
log. If Caddy will not reload, the command restarts it; if it still does
not start, the job is marked failed and points at `journalctl -u caddy`.

Browsers then warn, because they do not trust the internal authority.
Either accept the warning once, or install the printed root certificate
(infra/README.md, "Browser access"). Then sign in, open the Certificate
tab, and either choose **Roll back** to return to the settings the reset
replaced, after fixing what broke them, or set up a new certificate. Any
secrets the old settings used are kept with them, so Roll back does not
ask for them again.

## The root shell

The admin page's **Root shell** tab (`/admin/shell`) gives any signed-in
administrator a root shell on the server, in split panes (ADR 0051). It
is on by default, and an upgrade turns it on for an existing site.
Opening each shell asks a Portikus-password administrator for a second
factor every time (`stepUp: "every_time"` in `apps/api/src/route-policy.ts`).
An administrator who signs in through single sign-on is not asked: Portikus
holds no factor for that account, and its identity provider handles
multi-factor sign-in (SPEC.md section 5.3, ADR 0051). Before going live,
confirm the provider's sign-in and multi-factor policy for every single
sign-on administrator, because a stolen session of theirs can open a root
shell without a prompt.

- **Turning it off.** Set `portikus_root_shell: false` in
  `/etc/portikus/portikus.yaml` and run `sudo portikus setup`. Setup
  disables `portikus-root-shell.socket`, ends every recorded root-shell
  session, tmux left behind closed panes included, and hides the tab.
  It also kills every process that left one of those sessions but kept
  its audit session id, such as one started with `systemd-run --scope`.
  That is best effort against a cooperative administrator: root can give
  a process a new audit session id, for example by writing
  `/proc/self/loginuid`, and such a process survives.
  A service started with plain `systemd-run` carries nothing that ties it
  to a root shell, so setup only names the running `run-*` units in its
  output; stop any you do not expect with `systemctl stop`.
- **How it runs.** The API never runs as root. Each pane connects to
  `/run/portikus-root-shell.sock`, which starts one
  `portikus-root-shell@.service` helper. The helper runs
  `login -f root -h <address>`, so each shell is a PAM sign-in session
  like SSH: it shows in `who`, `last` and `loginctl`, and PAM logs it.
  Setup installs `/etc/pam.d/remote` when it is missing, and tmux.
- **Records.** The audit rows `admin.root_shell_opened` and
  `admin.root_shell_closed` hold the shell id, address, user agent,
  duration and close reason. The helper's journal lines
  (`journalctl -u 'portikus-root-shell@*'`) hold the shell id,
  administrator id, address, process id and duration. Nothing typed or
  shown is recorded anywhere. If the API crashes, an opened row has no
  closed row, and the journal line is the record. An optional alert on
  each open is the "Alert when a root shell opens" box under
  Settings, Email and alerts.
- **When a shell ends.**
  - Closing a pane, reloading the page or leaving the admin area hangs
    the shell up (SIGHUP). A tmux you started keeps running.
  - Sign-out, losing the administrator role, a disabled account or the
    12-hour provider-role limit end the shell's whole session with
    SIGKILL and no grace period, tmux included. The close reason is
    `session_ended`.
  - A database outage of about 60 seconds hangs up root shells but does
    not end their session, so tmux survives. The close reason is
    `database_lost`. This is deliberate (#2543): a restore or
    `pg_upgrade` run inside tmux while the database is down must not be
    killed. Until the database is back, nothing typed in a surviving tmux
    session is checked against the platform's session or audited by the
    API; the helper's journal lines still record the shell. To cut such
    access off, end the sessions over SSH (`loginctl terminate-session`)
    or turn the root shell off (see "Turning it off" above).
  - Anything that restarts the API (an upgrade, `systemctl restart
    portikus-api`) ends every root shell. The close reason is
    `api_stopped`. A Caddy reload does not.
- **Run upgrades inside tmux.** `apt install --only-upgrade portikus` typed straight
  into a root shell would cut dpkg off when the API restarts. Start
  `tmux` first, and do database maintenance inside it too. Reattach with
  `tmux attach` from a new pane.
- **Typing.** Keys typed before the prompt appears are lost. Input over
  256 KiB queued while the shell is busy, such as a huge paste, is
  dropped, and the shell shows a notice saying so.
- **Limits.** Root shells count toward the 60 terminal connections per
  person, and the socket takes at most 64 connections at once.

## Alert settings

Alert channels are set on the admin page, Settings, Email and alerts, and
kept in `/etc/portikus/notify.json` (root:portikus-notify, 0640). The
API and worker read it at each send, so changes need no restart and
alerts still go out when PostgreSQL is down. A root job,
`portikus-alerts-job.path`, applies each change: it checks the
settings, writes the file, and writes the alert hosts into
`/etc/portikus/egress-proxy.d/alerts.conf` for Squid. Its status is on
the page.

- Setup fills the file only when it is missing, from the
  `portikus_alert_*` keys in `secrets.yaml`. After that the page owns the
  file.
- Those same keys are also the install-time channels. Setup writes them to
  `/etc/portikus/notify-operator.json` (root:portikus-notify, 0640) on every
  run, and neither the page nor a restore changes that file. A staff change
  made with an API key or through MCP is a kept alert: it goes to the
  install-time channels and to the page's channels, and the egress proxy
  always allows the install-time hosts, so turning every page channel off
  cannot silence it. The worker tries again every 30 seconds, also after a
  restart, until an install-time channel takes it, and gives the alert up
  after 20 failed tries (about ten minutes), logging "kept alert given
  up". If the worker journal
  says "install-time alert channels could not be read", that file is
  unreadable or invalid. Kept alerts are held, not lost, until `sudo portikus
  setup` writes it again. A revoked Pushover token or dead webhook in
  `secrets.yaml` fails each try, so the alert is given up after 20 of
  them; fix it and run setup before the next staff change. To change these channels, edit `secrets.yaml`
  and run `sudo portikus setup`.
- A malformed `notify.json` does not break the page. It shows every
  channel as off, with a notice, and the next save replaces the file.
- Backups carry `notify.json`.
- Changing or turning off any alert destination asks an administrator
  with a Portikus password for the second-factor check first, unless one
  was made in the last 30 minutes (docs/SPEC.md section 5.3). Sending a
  test alert changes nothing and asks for none.

**Uptime check for previews.** Point an external uptime check at
`https://<any name>.<preview suffix>/__portikus/ping` and expect 200 with the
body `ok`. It covers the wildcard DNS record, the tunnel's wildcard rule,
the preview certificate and Caddy's preview block, but not the API's
preview sign-in. Do not use `clear.<suffix>`: it answers 404.

## Logs

The platform never logs secrets, prompts, source code or terminal bytes
(ADR 0012). On the VM (`ssh todd@10.20.30.30`):

| Unit | What it is |
|---|---|
| `portikus-api` | The API: requests, sign-in, audit write errors |
| `portikus-worker` | Starts, stops, creates, recovery points, health samples |
| `portikus-controller` | The only process that talks to Incus |
| `portikus-dex` | Dex sign-in |
| `caddy` | The edge and preview gateway |
| `portikus-certificate-job` | Certificate changes from the admin page |
| `portikus-certificate-check` | The hourly certificate check |
| `postgresql` | The database |
| `incus` | Containers and storage |

```
sudo journalctl -u portikus-api -u portikus-worker -u portikus-controller -o cat --since -1h
```

The journal is capped at 2 GB. The nightly backup logs to
`journalctl -u portikus-backup.service`.

**The audit table** (the admin page's Audit tab) keeps each row for 365
days. A daily worker job deletes older rows, for every action, with no
setting and no export, and logs only how many it removed. The worker's
database role cannot delete rows any other way. Nightly backups still
hold rows older than 365 days until those backups are pruned.

**Student data retention.** A second daily worker job warns students whose
data is past the retention period set on **Settings** (24 months by
default), and deletes it at least 30 days after an accepted warning email
(docs/ADMIN-GUIDE.md, "Student data"). The warning's link comes from
`PUBLIC_URL` in `/etc/portikus/worker.env`, which setup writes; until the
worker has one, it warns and deletes no one. In-app backups lose the data
as they are pruned, and whole-server backups follow your own retention.

## The model check

The model check runs about 30 scripted tasks through the built-in assistant
on a live site, once with an OpenAI model (`gpt-6-luna`) and once with a
Claude model (`claude-haiku-5-5`) through Anthropic's own interface, and
reports each task as pass or fail (SPEC.md section 20.5, "Tested models").
The models are small on purpose: if they pass, larger ones will. A task
passes on facts, never on the model's wording: which operations it called,
which approval cards appeared, what ran (from the `assistant.used` audit
rows), and the state of the site afterwards. The tasks are in
`scripts/model-check/tasks.ts`. Each task's final reply, cut to 2,000
characters, is kept in the `reply` field of the results and shown in the
`.md` file. The batch-invalid-row task also passes when the model refuses
the bad row itself: no invitation was created and its final reply names the
bad address.

**When to run it.** Run it when the assistant's loop, tools, cards or model
client change, or when a model the administrator guide lists is retired.
It costs real money at both providers, so it runs only with the owner's
go-ahead. CI never runs it.

**What it changes.** It saves each provider's settings on the AI tab,
accepting the offer to add the provider's host to the proxy list, and
presses **Test** first; a provider whose Test fails is skipped. It makes
throwaway accounts, invitations and a course, all named `modelcheck-<run>`,
and removes them at the end: invitations are revoked, accounts lose their
Dex password and are disabled (Portikus has no delete), and the course rows
are deleted. It deletes every conversation it made. It never changes a
real account or workspace. At the end it puts the AI settings back as it
found them, using the Anthropic key file, since a saved key cannot be read
back. If the provider it found was not Anthropic, it leaves the assistant
off and says so; enter that key on the AI tab.

**How to run it.** Put each key in a file of mode 0600 and name the files
in the environment. The script reads a key only at the moment it saves it,
and never logs or writes it.

```sh
export MODEL_CHECK_SIGNIN_FILE=~/.config/portikus/smoke-signin   # email, password, TOTP secret if any
export MODEL_CHECK_OPENAI_KEY_FILE=~/.config/portikus/openai-key
export MODEL_CHECK_ANTHROPIC_KEY_FILE=~/.config/portikus/anthropic-key
export MODEL_CHECK_URL=https://portikus.kitestringlabs.org   # the default; set it for another site
export MODEL_CHECK_SSH=todd@10.20.30.30        # for the course fixture
export MODEL_CHECK_WORKSPACE_ID=<uuid>         # a workspace the Diagnose task may read
make model-check                               # PROVIDER=openai and TASK=<id> narrow it
```

The sign-in file is the smoke test's: an administrator's email and password
on two lines, and a third line with the account's TOTP secret if it has
one. Without `MODEL_CHECK_SSH` the instructor's course tasks are skipped;
without `MODEL_CHECK_WORKSPACE_ID` the workspace Diagnose task is. The
results go to `scripts/model-check/results/` (not committed): a JSON file
and a short Markdown summary with each task's result, a short reason, its
tokens, each provider's token totals and an estimated cost.

**What it costs.** Each model step sends the system prompt and the tool
list, about 6,400 tokens for an administrator and 4,000 for an instructor,
plus the conversation so far. A task takes two to four steps, so a provider
run is roughly one million input tokens and a few tens of thousands of
output tokens. Both runs count against the site's monthly token cap
(5,000,000 by default). The summary prices the input side from the
Model prices tab; output tokens are listed but not priced, because the price
table has no output price.

**Testing the harness for free.** `make model-check DRY_RUN=1` runs the
same script against the end-to-end stack's fake model, which plays each
task's scripted turns. It needs PostgreSQL as `pnpm test:e2e` does
(`TEST_DATABASE_URL`, see WORKFLOW.md). Every task must pass, and the AI
settings must end as they began.

## Upgrading Incus

Incus is the isolation boundary for workspaces, so it is never upgraded
on its own: setup holds its packages (`incus`, `incus-base` and
`incus-client`), and a general `sudo apt upgrade` leaves them where they
are. The administrator alert "A newer Incus release is available"
means apt holds a newer `incus` package than the one installed. A root
timer, `portikus-incus-check.timer`, looks once a day after apt's own
refresh and writes `/var/lib/portikus/incus-check/status.json`; the worker reads
it and alerts once while the two versions differ. It never refreshes the
package index or installs anything. `sudo systemctl start
portikus-incus-check.service` runs the check at once.

A new Incus release can break the controller or interrupt workspaces, and
Incus migrates its own database one way, so apt cannot roll it back.
Upgrade in place, in this order:

1. Install the new release on the rehearsal VM first and run the smoke
   test there ("The rehearsal VM"). The hold applies there too, so lift it
   the same way (step 3).
2. Take a hypervisor snapshot of the production VM (for the lab VM,
   a Proxmox snapshot of VM 140). It is the way back.
3. At a quiet time, on the VM, lift the hold with `sudo apt-mark unhold
   incus incus-base incus-client`, then run `sudo apt-get install
   --only-upgrade incus`. Running workspaces may restart. This is an
   in-place upgrade, not a rebuild.
4. Hold the packages again with `sudo apt-mark hold incus incus-base
   incus-client`. `sudo portikus setup` also sets the hold again. Check
   with `apt-mark showhold`.
5. Check that workspaces start. Run the security test again ("Workspace
   egress"), on the rehearsal VM once the class has started, since it is
   never run on the lab VM then. The alert clears after the next daily
   check.

Delete the snapshot once the upgrade checks out.

## Component versions

`sudo portikus versions` prints one line per component the server ships
or runs on, each read with a fixed command or file as root: the kernel,
Incus, Caddy, Dex, PostgreSQL (the running server), Node, the `portikus`
package, the workspace image, Docker (the workspace image's, read from its
manifest, since the host runs none), Claude Code and Codex (the folder
their `current` link names). Incus is read from its daemon, and Caddy, Dex
and Node from the program each service is running now, not the file on
disk. If a package was upgraded but its service not restarted, the line
shows the running version, then `RESTART NEEDED`, the installed version and
the unit to restart, and the command exits 1. Restart that unit and run it
again. A component it cannot read prints `unknown`, and the command exits 1
after printing every line, so the smoke test fails on it. Run it to find
out whether a published vulnerability reaches this server. SECURITY.md
gives the response target.

## Responding to a security incident

Use this when an account, a workspace, a key or the server may be in the
wrong hands. Work in this order: contain, preserve evidence, eradicate,
recover, review. Every step below exists today. Each admin-page action
writes an audit row, so the **Audit** tab becomes the incident's timeline.
Commands run on the server as an administrator with `sudo` (on the lab VM,
through `ssh todd@10.20.30.30`). Write down the time you start.

Five actions exist for an incident and for nothing else: **Download** on
the Audit tab, the audit retention hold, **End every session…**, the
staff-only switch, and `sudo portikus rotate-secrets`. Each of the four on
the admin pages asks a Portikus-password administrator for a second-factor
code every time, even if you proved one a minute ago (single sign-on
administrators are not asked, see "The root shell"), and each is offered
only in a signed-in browser: never to an API key, the MCP server or the
in-app assistant. The command
runs only on the server, as root. Each of the four writes an audit row.

### Contain

- **One account.** In **Users** (`/admin/users`), open the person's menu
  and choose **Disable account…**. In one step this ends every session and
  preview session of the account, stops its workspace, revokes its API
  keys and emailed links, and writes `user.disabled`. Open terminal and
  workspace connections close at their next session check, within a
  second. For several people, tick their rows and choose **Disable…**.
  You cannot disable yourself, the last administrator, or the install
  administrator.
- **The install administrator (`admin`).** No other administrator can
  disable it. On the server run `sudo portikus reset-admin`: it sets a new
  one-time password in `/etc/portikus/admin-password`, clears its second
  factor and ends its sessions ("The local administrator").
- **One workspace, keeping the account.** In the person's menu choose
  **Archive workspace…**. The workspace stops and cannot be started again
  until you choose **Unarchive workspace…**. Plain **Stop** is not enough:
  the student can start it again.
- **API keys and MCP clients.** The **API keys** tab (`/admin/keys`) lists
  every key. Use **Revoke…** for one key, **Revoke all of …'s keys…** for
  one person, or **Revoke every key…** when you cannot tell which leaked.
  The MCP (Model Context Protocol) server takes only these keys, so this
  also cuts off Claude Code and Codex clients.
- **The root shell.** If an administrator account is suspect, set
  `portikus_root_shell: false` in `/etc/portikus/portikus.yaml` and run
  `sudo portikus setup`. Setup ends every open root shell and hides the
  tab ("The root shell").
- **Workspace internet.** To cut every workspace off from the internet,
  switch **Network** to **Allow-list** mode, turn every preset off and
  list no host or range. There is no switch for one workspace; archive it
  instead.
- **Everyone's sessions.** On **Users** (`/admin/users`), choose **End
  every session…** and confirm with your second factor. Every session and
  every preview session ends except the one you are using. People are
  signed out, and open terminals, workspace connections and previews close
  within seconds. Accounts, workspaces and API keys are kept: revoke keys
  on the **API keys** tab. A single sign-on provider may sign people
  straight back in with its own session, so pair this step with the next
  one, or disable the accounts.
- **All students.** On **Settings**, **Incident controls**, turn on **Open
  Portikus to staff only** and confirm with your second factor. Students
  are refused on every page and tool and see only a message and **Sign
  out**; their open terminals and previews close and new ones are refused.
  Their work is kept and their workspaces keep running (idle stop and the
  disconnect grace stop them as usual). Administrators and instructors work
  as usual.

### Preserve evidence

Do this before you delete, rebuild or restore anything.

1. **Database.** Dump the platform and Dex databases off the server:

   ```
   sudo runuser -u postgres -- pg_dump -Fc portikus > portikus-incident-$(date +%F).dump
   sudo runuser -u postgres -- pg_dump -Fc dex > dex-incident-$(date +%F).dump
   ```

   The platform dump holds the audit trail (table `audit_events`). Audit
   rows older than 365 days are deleted daily, so take the dump early, or
   pause the deletion first (step 5).
2. **The workspace's volumes.** A workspace's Incus instance is `ws-`
   followed by the first 24 hexadecimal digits of its workspace id
   (`sudo incus list --project portikus` lists them). With it stopped or
   archived, snapshot its home, Docker and recovery volumes (`X` is the
   instance name):

   ```
   for v in X-home X-docker X-recovery; do sudo incus storage volume snapshot create workspace-data "$v" incident-$(date +%F) --project portikus; done
   ```

   Nothing deletes them on its own; they show under **Clean up** on
   **Backups**.
3. **A backup set.** On **Backups**, choose **Back up now**.
4. **Logs.** Save the journal for the window of the incident, with
   `<start>` the time you wrote down:

   ```
   sudo journalctl -u portikus-api -u portikus-worker -u portikus-controller -u portikus-dex -u caddy --since "<start>" -o json > journal-incident.json
   sudo journalctl -u 'portikus-root-shell@*' --since "<start>" > root-shell-incident.txt
   ```

5. **The audit trail.** On **Audit** (`/admin/audit`), filter by
   **Person** or by **Action starts with**, such as `user.`, `api_key.` or
   `admin.root_shell`; choosing a row's target shows every event for that
   target. The **Via** column says whether a change came from a browser
   session or an API key (with its first characters).
   - **Download**, the button in the Audit heading, saves every event that
     matches the filters now applied, not only the page shown, as a JSON
     Lines file (`portikus-audit-<date>.jsonl`: one event per line, newest
     first). It names people and what they did, so store it privately. It
     asks for your second factor, and the download is itself audited as
     `audit.exported`, with the filter. The file is saved only if the whole
     export arrives; if the connection drops, nothing is saved and the
     dialog says so. To keep everything, clear the filters first.
   - **The audit retention hold.** On **Settings**, **Incident controls**,
     **Keep audit records past 365 days** pauses the daily deletion of
     audit rows older than 365 days for as long as it is on. Turn it on
     when the incident reaches back more than a year. Nothing already
     deleted comes back, and turning the hold off lets the next daily run
     delete every row then past that age. Each change is audited as
     `settings.audit_hold_updated`.

### Eradicate

- **Secrets an admin page holds.** Each is write-only; enter a new value
  to replace it: the client secret and Google service-account key on
  **Sign-in**, the Docker Hub credential on **Docker**, the DNS credential
  on **Certificate**, the SMTP password and the webhook, Teams, ntfy and
  Pushover secrets under **Settings**, **Email and alerts**, and the
  provider key on **AI**. Make the new value at the provider first and
  revoke the old one there.
- **Coding agent keys.** **Revoke…** under **Coding agent keys** on **AI**
  removes a student's key from Portikus, but a coding agent already
  running keeps it. Revoke the key at the provider too (ADMIN-GUIDE.md,
  "Coding agent keys paid for by the institution"). A live-help helper
  whom a student let type could have read the key.
- **Install secrets.** For the client secrets, the LDAP bind password or
  the Cloudflare token, edit `/etc/portikus/secrets.yaml` and run
  `sudo portikus setup` (docs/INSTALL.md, "Changing your answers").
- **Passwords.** For a Dex password account, **Reset password…** in its
  menu makes a new one and signs the person out everywhere; they must
  change it at the next sign-in.
- **Workspace.** **Rebuild workspace** recreates it from the current
  image and keeps projects and home; **Reset Docker** empties Docker. Do
  either only after step 2 above. Each start gives the workspace a new
  agent token, so an old one is worthless.
- **Generated secrets.** `sudo portikus rotate-secrets` replaces the five
  secrets that setup makes for itself. Run it with no names to list them
  and what each costs; that changes nothing. Name one or more to rotate
  them, for example `sudo portikus rotate-secrets session.secret
  controller.token`. Each named file is moved aside, setup runs and makes a
  new one, and its readers are rewritten and restarted. The command then
  prints `Rotated NAME.` for each.

  | Name | What it replaces | What it costs |
  |---|---|---|
  | `session.secret` | The secret the API uses for sessions | Every session ends, yours too: everyone, administrators included, signs in again. The command ends them itself and says so. |
  | `controller.token` | The token the API and worker present to the workspace controller | Workspaces cannot start or stop for a few seconds. |
  | `dex-client.secret` | The secret between Dex and the API | A sign-in under way when it changes fails once. |
  | `lti-tool-key.pem` | The LTI tool's signing key | Its key ID changes. **Every LMS platform must re-read the key set at `<site address>/lti/jwks`; deep links and roster syncs fail until they do.** The command prints this warning. |
  | `events-token` | The token the Docker caches use to report pulls | Pull counts stop for a few seconds. |

  `second-factor.key` is never rotated, and the command refuses it: it
  seals every second factor and the AI and coding-agent keys, so a new one
  would lock everyone out of their second factor and lose the keys. Never
  delete it either. An unknown name is refused too, and no file changes.

  If setup fails, or the command is interrupted (Ctrl-C, or the connection
  drops), the old secrets are put back and setup runs again, so nothing is
  left half rotated. The command exits with an error and says whether the
  old secrets are back in force. A `.rotating` copy left beside a secret
  file means a rotation did not finish: run `sudo portikus setup`, which
  puts every reader on the file in place, then delete the `.rotating`
  copy. A setup started from the admin page waits while a rotation runs.
- **Not rotatable.** The database has no password; it accepts only local
  Unix-socket connections.

### Recover

- **One person's files.** In their panel, **Restore from backup** puts a
  backup copy beside their live files; **Replace home** swaps the whole
  home and keeps the old one ("Restore").
- **Their account.** **Unarchive workspace…** and **Enable account…**
  give access back. API keys revoked stay revoked; the person makes new
  ones.
- **The whole server.** There is no whole-site rollback: to go back to an
  earlier state, rebuild from backup onto a fresh server. Restore runs
  only onto a fresh install, never over a site in use: follow
  docs/INSTALL.md, "Rebuilding from an off-site backup" (`sudo portikus
  restore --check STAMP`, then `sudo portikus restore STAMP`). It revokes
  every API key, and everyone signs in again.
- **Students back in.** Turn **Open Portikus to staff only** off once the
  cause is closed; students can use Portikus again the next time they load
  a page or return to the window. If you paused audit deletion, turn the
  hold off when the institution no longer needs the old rows.

### Review

Read the **Audit** tab for the whole window again, write down what was
done and when, and file an issue for anything this runbook lacked. Delete
the incident snapshots and dumps once the institution no longer needs
them.

## Routine checks

**Daily, on the lab VM:**

- The admin page's Health tab shows no "Worker not reporting", and the
  storage pool and memory are under 80 percent.
- Last night's backup finished:
  `systemctl status portikus-backup.service` on the lab VM, and the newest
  set under `/var/backups/portikus/local/` has no `FAILED` file.

**Weekly:**

- If the sets are copied off the server, check that the newest copy is
  recent ("Backups", "On an apt-installed server").
- Run `sudo portikus restore --check <timestamp>` on the lab VM for the
  newest set, to prove the key still opens it.
- Look for workspaces in `error` on the admin page.
- If an administrator alert says a newer Incus release is available, see
  "Upgrading Incus".
- Until the class starts, run `make security-test` on the lab VM with the
  variables in "The lab VM". Once it starts, never run it there.

**Monthly** (SPEC.md section 24.12):

- Run `sudo portikus versions` on the lab VM and read the list against
  the vulnerability notices you follow (SECURITY.md has the target).
- Read the GitHub issue "Hand-pinned components behind upstream". A
  workflow (`.github/workflows/pinned-versions.yml`) opens or updates it on
  the 3rd of each month, listing Caddy, xcaddy and its plugins, Dex, the
  bundled Node, distrobuilder and the Debian image when upstream has a
  newer one, and closes it when every pin is current. It only reports; it
  never changes a pin.
- Check for new Dex releases. An upgrade is a pull request that bumps
  `dex_version` and `dex_commit` in `infra/ansible/site.yml` together,
  after reading the release notes. CI's Dex sign-in job tests it, then
  a release carries it to the lab VM, followed by the smoke test until
  the class starts. To roll back, revert the pin.
- Check that unattended upgrades are applying Debian security updates on
  the VM (`sudo journalctl -u unattended-upgrades`), which the `base` role
  sets up.
- Delete `pre-...` snapshots that are no longer needed.
- Under an `entra`, `google` or `oidc` connector, check
  when the client secret expires, and deploy a new one before then.

## Rebuild from code (B5)

**The one-command exercise.** `make rebuild-exercise` runs the whole
STACK.md section 33 exercise on the rehearsal VM and destroys the VM at
the end, even when a step fails:

```
make rebuild-exercise BACKUP=/var/backups/portikus/portikus/<timestamp> \
  PREVIOUS_VERSION=<release to roll back to> \
  PORTIKUS_SMOKE_SIGNIN_FILE=<file with a Dex user's email and password>
```

The set must hold `dex.dump`, the Dex accounts database that backups
carry. The sign-in file names a Dex user in that set: the
email on the first line and the password on the second, mode 0600. The
exercise never imports a users file, because the accounts an import
creates would make `restore.sh` refuse the VM.

Run it from a shell in the `libvirt` group, like `make rehearsal-up`.
It does these steps in order:

1. It builds the package from the checkout.
2. It rebuilds the VM from code, converges it with Dex, and builds the
   workspace image.
3. It restores the set, Dex's accounts included, and starts one restored
   workspace to check it.
4. It runs the smoke test with the restored-data checks, the lifecycle
   block and a full Dex sign-in.
5. It rolls back to the previous package, then checks `/health` and a
   Dex sign-in.

It prints a timing table at the end, and keeps a log of each step under
`/tmp/portikus-rebuild-exercise.*`.

`PREVIOUS_DEB=<file>` rolls back to a local package instead of a release.
The previous package must support Dex. At the time of writing, no
published release does, so the run below used a local build of the
previous commit.

The run below is from before 2026-09-24, when the exercise still carried
mock accounts over to Dex; it has not been repeated since.

The run on 2026-09-23 restored the pilot's set `20260923T045452Z` and
rolled back to `0.1.366+g1acca31`. Every step passed:

| Step | Time |
|---|---|
| Build the package, reinstall dev dependencies | 10 s |
| Destroy the old VM | 1 s |
| Create the VM (OpenTofu, cloud-init) | 52 s |
| Converge with Ansible | 4 min 40 s |
| Build the workspace image | 2 min 53 s |
| Restore the set, start one workspace | 56 s |
| Carry 3 mock accounts over to Dex | 57 s |
| Smoke test (231 passed, lifecycle block included) | 6 min 21 s |
| Roll back, check `/health` and a Dex sign-in | 56 s |
| Destroy the VM | 2 s |
| **Total** | **17 min 48 s** |

The runs below took place on 2026-09-23, before Dex's accounts moved into its own storage, when Dex's
accounts still came from the users file.

**The step-by-step runs.** Earlier the same day, the rehearsal VM was rebuilt twice from the repository,
from nothing to a working platform, with package `0.1.367+gc543a49` (the
head of the main branch that day). The pilot's newest backup was then restored
into the second rebuild. Every step was a Make target. No step was done
by hand on the VM.

**First rebuild, ending with the smoke test:**

| Step | Command | Time |
|---|---|---|
| Destroy the old VM | `make rehearsal-destroy` | 3 s |
| Create the VM (OpenTofu, cloud-init) | `make rehearsal-up` | 47 s |
| Converge it (Ansible, Dex built from source) | `make configure-vm TOFU_ENV=rehearsal-libvirt PORTIKUS_DEB=<package> PORTIKUS_USERS_FILE=<file>` | 5 min 12 s |
| Build the workspace image | `make build-workspace-image TOFU_ENV=rehearsal-libvirt` | 2 min 32 s |
| Smoke test, with a full Dex sign-in | `make smoke-test TOFU_ENV=rehearsal-libvirt PORTIKUS_SMOKE_SIGNIN_FILE=<file>` | 6 min 10 s |
| **From an empty host to a green smoke test** | | **14 min 41 s** |

The smoke test passed all 209 checks. That includes the lifecycle block:
sudo, nested Docker, `claude --version` and `codex --version`, reaching an
application port in a workspace, the preview edge, Reset Docker and
Rebuild, and a full Dex password sign-in. Building the package beforehand
(`make build-deb`) took 12 s.

**Second rebuild, then the restore drill:**

| Step | Command | Time |
|---|---|---|
| Destroy, create, converge, build the image | as above | 8 min 48 s |
| Prove the key opens the set | `restore.sh --check <set>` | 1 s |
| Restore the pilot's newest set | `make restore TOFU_ENV=rehearsal-libvirt BACKUP=<set> START_CHECK=1` | 55 s |
| Show the account pairings | `make identity-carry-over-dry-run` (since removed) | under 1 min |
| Carry the accounts over to Dex | `make configure-vm` as above | 48 s |
| **From an empty host to restored students signing in** | | **about 10 min 30 s** |

The set was `/var/backups/portikus/20260923T045452Z`, the pilot's newest
complete set. It holds 3 users, 3 workspaces and 6 projects, from package
`0.1.348+g001e10e`. It predates the per-VM directories, so it sits
directly under `/var/backups/portikus/`, not under `portikus/`. Inside
the 55 seconds, the restore:

- checked every file against the MANIFEST (under 1 s);
- loaded the database, marked every workspace stopped, and ended every
  session (2 s);
- imported the three home volumes (9 s);
- recreated the three instances (18 s);
- started the services (4 s);
- matched the row counts, and matched 43 sampled files against the
  backup's checksums (9 s);
- started carol's workspace, and checked that her home belongs to the
  student and that the sampled files and 3 Git commits match (13 s).

What was checked afterwards:

- Each of the three users has their workspace row, instance and home,
  recovery and Docker volumes.
- The `sessions` and `preview_sessions` tables were empty.
- alice's and bob's workspaces also started, in 7 s and 4 s, each with
  the home owned by the student.
- The restored rows came from the mock provider. The carry-over moved
  carol, alice and bob to their Dex identities by email, and wrote one
  `user.identity_changed` audit row each. alice then signed in through
  Dex with her password, and got her original user row and her original
  workspace (same id and label). She could start and stop it through the
  API, and bob's workspace answered 404 to her.

**Backups from before the Dex cutover hold mock accounts.** A set taken
before 2026-09-23 holds users under the mock issuer. The carry-over that
linked them to Dex was removed with the users file, so after such a
restore a student who signs in through Dex gets a new, empty account.
Sets taken since hold Dex identities.

**Removing an account ends its sessions.** The Users view's Remove
disables the account through the same path as Disable. Route tests and
the Playwright tests of the Dex user dialogs check it.

**Load test on the rebuilt VM.** `make load-test TOFU_ENV=rehearsal-libvirt
N=25` ran on the first rebuild. It took 19 min 20 s in all. Start p95 was
12.6 s, down from 77 s before the worker started workspaces in parallel,
still over the 10 s target. Every other criterion passed, with no failed
operation (`docs/CAPACITY.md`, "Rerun after parallel starts").

The smoke test's lifecycle block normally skips itself while other
people's workspaces exist. `make rebuild-exercise` sets
`PORTIKUS_SMOKE_RESTORED_SET`, which lets the block run beside the
restored workspaces, and only on a VM that is not named `portikus`.
