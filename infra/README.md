# Portikus Development Infrastructure

**This directory's workstation tooling is for development: the project's
libvirt VMs, the rehearsal VM, and testing unreleased builds.** To install
Portikus on a server for a class, follow docs/INSTALL.md
(`apt install portikus`) instead; nothing here is needed for that.

End-to-end steps to create a platform VM from a fresh Pop!_OS host.
See STACK.md sections 16 through 24 and 27 through 33 for design rationale.

The pilot VM that these steps built is retired (2026-11-30) and kept
shut down. The development and test target is now the lab VM, which the
lab builds and Portikus installs with apt (docs/OPERATIONS.md, "The lab
VM"). Running it (deploys, users, backups, restore, the rehearsal VM,
routine checks) is in `docs/OPERATIONS.md`.

## Prerequisites

A Pop!_OS machine with hardware virtualisation (KVM) enabled in BIOS/UEFI.

## 1. Bootstrap the host

Installs KVM, libvirt, OpenTofu, Ansible, age, SOPS, and supporting packages.

```
make bootstrap-host
```

If `make` itself is missing, run the script directly; it installs make
along with everything else:

```
bash infra/host/dev-libvirt/bootstrap.sh
```

## 2. Prepare secrets

Generate an age key pair and update `infra/secrets/.sops.yaml` with the
public key:

```
age-keygen -o infra/secrets/age-key.txt
```

The rehearsal VM, the default `TOFU_ENV`, takes your SSH public key from
`~/.ssh/id_ed25519.pub` (`REHEARSAL_SSH_KEY=<file>` picks another), so it
needs no variables file. Only the retired pilot's `dev-libvirt`
environment reads one: copy
`infra/tofu/environments/dev-libvirt/terraform.tfvars.example` to
`terraform.tfvars` beside it and put the key there. The copy is
git-ignored, so the key never sits in a tracked file.

Both environments use libvirt provider 0.9. The pilot's `dev-libvirt`
state was written by provider 0.8 and is not migrated, so never plan or
apply that environment; its code is kept only so `tofu validate` passes.

## 3. Create the platform VM

Review the plan, then create the VM. `make rehearsal-up` applies it,
waits for first boot, pins the VM's SSH host key and registers its mock
LMS; `make infra-apply` applies it alone.

```
make infra-plan
make rehearsal-up
```

OpenTofu creates the Debian VM with two virtual disks (OS and data),
a libvirt NAT network, and a cloud-init ISO for first boot.

The VM boots from a dated Debian cloud image pinned with its SHA-512 in
`infra/tofu/modules/platform-vm/variables.tf`. To take a newer Debian
build, or when the download fails, bump the pin: pick the newest
`<YYYYMMDD-NNNN>/` directory under
https://cloud.debian.org/images/cloud/trixie/, then set `base_image_url`
to its `debian-13-generic-amd64-<YYYYMMDD-NNNN>.qcow2` and
`base_image_sha512` to that file's line in the directory's `SHA512SUMS`.
A cached image whose checksum no longer matches is downloaded again.

## 4. Wait for cloud-init

The VM boots and runs cloud-init, which installs Python and creates the
`deploy` user. VNC is disabled for security; use the serial console to
watch boot progress if needed:

```
virsh console portikus-rehearsal
```

Alternatively, wait for the SSH port to open.

## 5. Configure the VM with Ansible

The VM address is read from the OpenTofu output automatically; pass
`VM_IP=<ip>` only to override it. People sign in through Dex by default
(see "Identity provider" under section 9):

```
make configure-vm
```

On a new VM the play makes the local administrator and ends by printing
how to read its one-time password: `sudo cat /etc/portikus/admin-password`
on the VM. Sign in with it at `https://<public-host>:<port>` ("Log in with
Email", email `admin@<public-host>`) and choose a new password
(docs/OPERATIONS.md, "The local administrator").

This installs Incus, creates the LVM thin pool on the data disk, sets
up the workspace network, profile, and project, and applies the firewall.
When the data disk has grown, it also grows the thin pool onto it
(docs/CAPACITY.md, "Resizing a libvirt VM").

## 6. Build the workspace image

Build the workspace image on the VM and make it the default. The recipe
lives in `infra/workspace-image/`.

```
make build-workspace-image
```

This runs the package's image job on the VM (`image-job local-build`),
the same job the admin page's Workspace image tab runs (docs/SPEC.md
section 22.4). It builds the recipe the installed package ships, with
Node 24 and Debian's Python, health-checks the result, and makes it the
default, keeping the old default as the previous image. The build takes
about 20 minutes, and its log is in `/var/lib/portikus/image-jobs/<id>/`.
The job builds the package's copy of the recipe, so the target refuses to
start when that copy differs from the checkout; run `make deploy-app`
first after changing the recipe.

## 7. Verify

The smoke, security and load tests refuse a server whose SSH host key is
not already in `~/.ssh/known_hosts`, and print the command that pins it.
For the rehearsal VM that is `make rehearsal-pin-host-key` (`rehearsal-up`
and `rehearsal-rollback` already run it); for any other server, compare
`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the server with
`ssh-keygen -lF <address>` here after `ssh-keyscan -t ed25519 <address>
>>~/.ssh/known_hosts`. This holds for the one full-class load run on the
production server too.

```
make smoke-test
```

The workspace image and workspace lifecycle blocks of the smoke test need
the workspace image, so build it first; without it those blocks are
skipped, not failed.

### Security test

```
make security-test
```

This runs the security suite (SPEC.md sections 23 and 24, and the
Gate C checks of section 30) against the VM. Unlike the smoke test, it is
safe to run on a live server while students use it:

- It makes its own users directly in PostgreSQL, under the issuer
  `urn:portikus:sectest` with subjects `sectest-<run id>-a`, `-b`,
  `-admin` and `-inst` (an instructor). Their sessions expire after one hour.
- It creates two workspaces through the API as those users, keeps them
  running with a presence socket, and probes only those two.
- It changes no setting and restarts no service.
- Before it creates anything, it checks that the VM has the memory and
  thin-pool space for two more workspaces, and stops if not.
- Before and after, it records every other workspace (database state and
  Incus status), every other user's role and grace override, and the
  settings row. Any difference fails the run and prints the difference.
- At the end, it deletes only the rows and instances it recorded, and only
  rows owned by a `sectest` user. `make infra-check` proves this with
  `infra/tests/security-cleanup-scope-test.sh`, which runs the cleanup
  against a stubbed connection.

Run it from the libvirt host: the network checks probe the host's own
addresses, which only the host itself knows. A run takes about two
minutes.

On a host where Portikus is installed straight from the apt package, with
no VM (SPEC.md section 24.1), run it on that host as a user with sudo:
`make security-test SECURITY_TARGET=host`. Commands run locally, not over
SSH. The site name and port come from `PUBLIC_URL` in
`/etc/portikus/api.env`, read through sudo. Setup pins that name to
127.0.0.1 in `/etc/hosts`, so the public-site probes use this host's own
address, the source of its default route, instead. Workspaces must not reach this host's own address
on SSH, PostgreSQL, Dex, the API's ports or the Incus API, nor its bridge
address, its other addresses, the metadata address or each other. Checks
that only mean something with a libvirt host in front are listed as not
applicable, with the reason. For the view from outside, run
`make external-port-check HOST=<site name>` from another machine.

If a run is interrupted before it cleans up, the next run lists the
leftover `sectest` users and workspaces. `make security-test SWEEP=1`
removes them. `PORTIKUS_SECURITY_HEAVY=1` adds the heavy resource tests,
which need a VM with no other workspace; the suite refuses to run them
otherwise. They allocate memory past a workspace's limit and check that
only that workspace's process is killed, while PostgreSQL and the API keep
running and answering (docs/CAPACITY.md, "When memory runs out").

The LTI checks work with or without a registered LMS. With none, every
`/lti` route must answer 404. With one, the suite starts real logins for
the first registered platform and posts tokens nobody signed; each must be
refused and audited, and none may create a user or a session. While a mock
LMS is registered, the run prints a warning naming it.

### Bandwidth test

```
./infra/tests/bandwidth.sh <rehearsal-vm-ip>
```

This checks the per-workspace bandwidth cap (SPEC.md sections 19.4 and
24.2) on the rehearsal VM: it caps one test workspace, measures a download,
a cached Docker pull and an upload in it and in an uncapped one, then
changes, clears and restarts the cap. Unlike the security suite it restarts
a workspace and may change the egress policy for the run, so it refuses a
VM that holds any other workspace. `--sweep` also removes test users and
workspaces an earlier run left. Set `PORTIKUS_PUBLIC_HOST` and
`PORTIKUS_PUBLIC_PORT` as for the smoke test when the site uses them.
docs/CAPACITY.md, "Network bandwidth", has the figures.

## 8. Create a test workspace

```
make workspace-create NAME=alice
```

Destroy it when done:

```
make workspace-destroy NAME=alice
```

## 9. Deploying the control plane

The control plane ships as a versioned Debian package named `portikus`
(ADR 0007). The package contains the prebuilt API, worker, and workspace
controller, and it owns the two service users, `/etc/portikus`,
`/var/lib/portikus`, and its systemd units (about 35 files in
`packaging/systemd/`: services, timers, paths and sockets). Ansible installs the
package and renders only the environment files and the controller token.

`make configure-vm` therefore deploys the control plane; there is no
separate build step on the VM, and the VM has no build toolchain.

### Release and rollback

**How a release is produced.** A release is published when an epic or
task branch merges into `main`, or by running the Release workflow by hand
from `main`. It builds the package, adds it to the signed apt repository at
`https://toddawhittaker.github.io/portikus/apt` (docs/SPEC.md section
21.13), and creates a tagged GitHub release with notes and no files.
Workspace images are published as GitHub releases of their own,
`image-<version>`, with the image files as assets. The
version is derived from the repository and looks like `0.1.123+gabc1234`:
the release number, the commit count, and the short commit hash. The
repository keeps the ten newest packages of the current major.minor line
and the newest of each earlier line.

**How a version is deployed.** Run:

```
make configure-vm
```

Ansible adds the Portikus apt repository to the VM exactly as
docs/INSTALL.md tells an administrator to, with the committed key
`packaging/portikus-archive-keyring.asc` as the only key that may sign it.
It then installs the newest version the repository offers, by its exact
version. apt checks the repository's signature and the package's checksum,
so the bytes installed are the ones the release job signed. Nothing in the
repository has to be edited to deploy a new release.

**How to roll back.** Run:

```
make configure-vm PORTIKUS_VERSION=<previous-version>
```

That installs exactly that version instead of the newest one. The install
task allows downgrades, so this replaces the running version with the older
one. The override is not recorded anywhere, so the next plain
`make configure-vm` rolls forward again; revert or fix the bad commit rather
than leaving a host pinned by hand.

If the control plane is broken badly enough that you cannot run Ansible,
install the older package on the VM by hand:

```
sudo apt-get update
sudo apt-get install -y --allow-downgrades portikus=<previous-version>
```

`apt-cache madison portikus` lists the versions the repository holds.

**Testing a branch on a fresh VM.** A branch has no published release, so
build the package and hand Ansible the file, on the rehearsal VM:

```
make build-deb
make rehearsal-up
make configure-vm TOFU_ENV=rehearsal-libvirt PORTIKUS_DEB=dist/deb/portikus_<version>_amd64.deb
make smoke-test TOFU_ENV=rehearsal-libvirt PORTIKUS_PUBLIC_PORT=443
make rehearsal-destroy
```

On a VM that already exists, `make deploy-app` is the quicker path.

Ansible and `make wait-vm` check the VM's SSH host key against
`~/.ssh/known_hosts` and stop on a missing or changed key. `make
rehearsal-up` and `make rehearsal-rollback` pin the rehearsal VM's key; for
any other server, add its key first (`ssh-keygen -F <address>` shows it).

The rehearsal VM keeps its own LTI platforms file beside its OpenTofu
state, never the retired pilot VM's. `make rehearsal-up` registers a mock LMS in it at
the host's address on the rehearsal network, port 8766, over https, and the
smoke test starts that mock for its run. The smoke test gives it a one-day
certificate signed on the VM by Caddy's internal root, which the API already
trusts, so roster sync reaches the mock through the egress proxy's CONNECT
as it reaches a real LMS. On a VM registered before this, run
`make lti-mock-register TOFU_ENV=rehearsal-libvirt` once to move the
registration to https.

**Development path.** `make deploy-app` builds the package on your
workstation and installs it on the VM directly. It does not go through a
release, so use it only while developing. The next `make configure-vm` puts
the newest release back.

Of those units, three long-running services (`portikus-api`,
`portikus-worker`, `portikus-controller`) are enabled by the package but
will not start until their environment file exists (guarded by `ConditionPathExists`). Ansible
renders those files and starts the units, after which they start on boot.
The package enables them only on a first install and on a reinstall after
`apt remove`, so an upgrade keeps an administrator's `systemctl disable`.

There is no `make db-migrate`. Database migrations run from the
`portikus-api` unit's `ExecStartPre`, so they are applied when the service
starts.

The units run with `ProtectSystem=strict`, so the filesystem is read-only
apart from the paths they are explicitly given. A future service that has
to write under `/var/lib/portikus` should be granted a `ReadWritePaths`
entry for the directory it needs, not a weaker `ProtectSystem`.

`/var/lib/portikus` is a shared parent directory. The package creates it
but never removes it, even on purge, because the image job
(`image-jobs`, `images`) and the workspace script (`incus`) keep their
own state under it. Purging the package removes `/etc/portikus` only.

Service configuration lives in `/etc/portikus/*.env`. To override a
variable for testing without changing the Ansible-managed file, create
the corresponding `.override.env` file (for example,
`/etc/portikus/worker.override.env` with `STATUS_REFRESH_SECONDS=5`).

One value is different. `SHUTDOWN_GRACE_SECONDS` in
`/etc/portikus/worker.env` only seeds the disconnect grace period into the
database the first time the worker starts (ADR 0011). After that the
administration page at `/admin` owns it: editing the file has no effect,
and a change made on the page applies straight away with no restart.

### Browser access

Ansible installs Caddy, which is the only service listening on the VM's
public address. It terminates TLS and forwards to the API and the browser
bundle, both of which stay on loopback.

On a VM configured from the workstation, Caddy terminates TLS with its
own internal certificate authority. An apt-installed server uses a Let's
Encrypt certificate instead (docs/INSTALL.md, "4. HTTPS certificate").

The retired pilot VM (kept shut down) sits on a libvirt NAT network, so
nothing on the LAN can reach it until the host forwards to it. Publish it
once per VM:

```
make publish-vm
```

That adds three iptables chains on the host: `PORTIKUS_PUBLISH` in the
`nat` table and in `filter`, which forward port 8443 arriving on the
host's LAN interface to port 8443 on the VM, and
`PORTIKUS_PUBLISH_LOCAL` on the `nat` table's output hook, which does the
same for connections the host itself makes to its own LAN address. That
second one is what lets preview hostnames work from the host without
`/etc/hosts` entries. Nothing else is forwarded.
The site is on 8443 rather than 443 because another service on the host
already owns 80 and 443, so the retired pilot's public address was
`https://pilot.portikus.thewhittakers.org:8443`. A oneshot systemd unit, `portikus-publish-vm.service`, puts the rules back
after a reboot, reading the VM address from `/etc/portikus-host/vm-ip`.
The VM keeps its address across a rebuild, because its MAC address is
fixed in `variables.tf`; `make rebuild-pilot` runs `make publish-vm`
again anyway.

**A throwaway VM without a DNS name.** When a libvirt VM other than the
retired pilot is configured from the workstation, `make configure-vm` names the
site after the host's LAN address. Sign-in goes through Dex by default
(see "Identity provider" below). The site name defaults to `portikus.<host-lan-ip>.nip.io`. nip.io is a
public DNS service that resolves any name of that shape back to the
address in it, so no DNS has to be edited. Open

```
https://portikus.<host-lan-ip>.nip.io/
```

from any device on the LAN. If the network blocks public DNS, or the
device cannot resolve nip.io, add a line to that device's hosts file
instead:

```
<host-lan-ip> portikus.<host-lan-ip>.nip.io
```

To use a name of your own instead, pass it through to both targets:

```
make configure-vm PORTIKUS_PUBLIC_HOST=portikus.example.test
make smoke-test PORTIKUS_PUBLIC_HOST=portikus.example.test
```

and point that name at the host's LAN address in the device's hosts file.

The browser will not trust Caddy's certificate until you import the
authority that signed it. Fetch it from the VM and add it to your
browser or system trust store:

```
ssh deploy@<vm-ip> sudo cat /etc/portikus/caddy-root.crt > portikus-caddy-root.crt
```

In Firefox: Settings, Privacy & Security, View Certificates, Authorities,
Import, and tick "Trust this CA to identify websites". Chrome uses the
system store, so `sudo cp` it into `/usr/local/share/ca-certificates/` with
a `.crt` name and run `sudo update-ca-certificates`.

Importing it makes that authority trusted for every site the browser
visits, and its private key lives on the VM that runs student workspaces,
so use a throwaway browser profile for such a VM rather than your
everyday one.

The certificate is generated on the VM, so destroying and recreating the
VM produces a new one. Import the new copy after a rebuild and remove the
old one. None of this applies to an apt-installed server, whose
certificate browsers already trust.

To take the site off the LAN:

```
make unpublish-vm
```

That deletes all three chains, the systemd unit, and the stored address. It
leaves libvirt's own rules alone, so the VM keeps its outbound access.

### Identity provider

Every site signs in through Dex (ADR 0023, ADR 0031, SPEC.md section
5.1); LTI launches work beside it. Dex runs on the VM and keeps its own
passwords, which administrators manage in the Users view. An
institution's provider is added as one Dex connector with
`PORTIKUS_DEX_UPSTREAM`: `ldap` (LDAP or Active Directory), `entra`
(Microsoft Entra ID, one tenant, roles from app roles or assigned
groups), `google` (Google Workspace, the listed domains, roles from
groups when an administrator to read them as is set) or `oidc` (any other OpenID Connect
provider, such as Okta, Keycloak or Shibboleth with its OIDC plugin).
`none` is the default. docs/OPERATIONS.md, "Sign-in
providers", says how to register Dex with each provider and which
settings to pass.

The settings, all read from the environment by `make configure-vm`:

| Setting | Used with | What it is |
|---|---|---|
| `PORTIKUS_DEX_UPSTREAM` | any | `none` (the default), `ldap`, `entra`, `google` or `oidc`. |
| `PORTIKUS_DEX_UPSTREAM_CLIENT_ID`, `PORTIKUS_DEX_UPSTREAM_CLIENT_SECRET` | `entra`, `google`, `oidc` | The client Dex is registered as, with the redirect URI `https://<public-host>:<port>/dex/callback`. The secret needs 16 characters or more. |
| `PORTIKUS_ENTRA_TENANT_ID` | `entra` | The tenant's ID, a GUID. Dex's issuer for it is derived from it. |
| `PORTIKUS_ENTRA_ROLE_SOURCE` | `entra` | `appRoles` (the default) reads the `roles` claim; `groups` reads the object IDs of the groups assigned to the application, so the three group settings below are object IDs. |
| `PORTIKUS_GOOGLE_DOMAINS` | `google` | The allowed domains, separated by commas. |
| `PORTIKUS_GOOGLE_ADMIN_EMAIL` | `google` | Turns on group checks: the Workspace administrator the service account acts as to read groups. The three group settings below are then lowercase group emails, and the key must be on the VM at `/etc/portikus-dex/google-service-account.json`. |
| `PORTIKUS_DEX_UPSTREAM_ISSUER` | `oidc` | The provider's `https` issuer URL. |
| `PORTIKUS_OIDC_UPSTREAM_GROUPS_CLAIM` | `oidc` | The claim that holds the provider's groups. Defaults to `groups`. |
| `PORTIKUS_OIDC_UPSTREAM_EXTRA_SCOPES` | `oidc` | Scopes Dex asks for beyond `openid profile email`, separated by commas. |
| `PORTIKUS_OIDC_STUDENT_GROUP`, `PORTIKUS_OIDC_INSTRUCTOR_GROUP`, `PORTIKUS_OIDC_ADMIN_GROUP` | `ldap`, `entra`, `google`, `oidc` | The group names, app role values, Entra group object IDs or Google group emails that give each role. They default to `portikus-students` and so on, or `Portikus.Student` and so on under `entra`. Under `entra`, `oidc` and Google group checks Dex admits only people holding one of them, so a site whose provider uses other names must set all three. |
| `PORTIKUS_OIDC_SCOPES` | any | The scopes the API asks Dex for. Defaults to `openid profile email groups`, without `groups` under `google` without group checks, where the play refuses it. |
| `PORTIKUS_ADMIN_EMAIL` | any | The local administrator's email, used only when the play creates it. Defaults to `admin@<public-host>`. |
| `PORTIKUS_LDAP_HOST`, `PORTIKUS_LDAP_SCHEMA`, `PORTIKUS_LDAP_BIND_DN`, `PORTIKUS_LDAP_BIND_PASSWORD`, `PORTIKUS_LDAP_USER_BASE_DN`, `PORTIKUS_LDAP_USER_FILTER`, `PORTIKUS_LDAP_GROUP_BASE_DN`, `PORTIKUS_LDAP_ROOT_CA`, `PORTIKUS_LDAP_IP_ALLOW` | Dex's `ldap` connector | The directory. The user filter and the directory's addresses are required. |
| `PORTIKUS_EGRESS_EXTRA_HOSTS` | any | More hosts the API may reach through the egress proxy, as `host` or `host:port`. |
| `PORTIKUS_USERS_FILE` | any | The retired users file, imported once (below). |
| `PORTIKUS_ALERT_PUSHOVER_USER_KEY`, `PORTIKUS_ALERT_PUSHOVER_APP_TOKEN`, `PORTIKUS_ALERT_WEBHOOK_URL` | any | Where administrator alerts go (STACK.md section 15): both Pushover keys or neither, and an `https://` webhook. They seed `/etc/portikus/notify.json` only while it is missing; after that the admin page owns the settings (ADR 0052). They also set `/etc/portikus/notify-operator.json`, the install-time channels, on every run. |

The Makefile exports these to Ansible from the environment, so the
secrets never appear in a recipe line. Keep them out of shell history too:
`read -rs NAME && export NAME`. Bad or missing settings stop the play
before anything on the VM changes.

Ansible turns them into these API settings in `/etc/portikus/api.env`:
`OIDC_ISSUER_URL` (always Dex's issuer), the client Dex made for
Portikus, `OIDC_SCOPES`, `OIDC_GROUPS_CLAIM` and the three group
settings, `OIDC_DEFAULT_ROLE` (`student`), `OUTBOUND_PROXY_URL`,
`DEX_GRPC_ADDR`, `DEX_GRPC_CA`, `DEX_GRPC_CERT` and `DEX_GRPC_KEY`. The API has no provider-specific settings.

The package ships `/usr/bin/portikus`, a root-only host command with one
subcommand, `reset-admin`. At the end of every Dex play, Ansible runs
`portikus reset-admin --if-missing --email <PORTIKUS_ADMIN_EMAIL>`. On
the first run it creates the local administrator and writes its one-time
password to `/etc/portikus/admin-password` (root, mode 0600), and the
play prints only the command that reads it. While that password is
unchanged each run prints the reminder again; once the administrator has
chosen their own, the next run deletes the file. `sudo portikus
reset-admin` on the VM is the recovery path (docs/OPERATIONS.md, "The
local administrator").

#### Dex

Dex has no Debian package and publishes no binaries, so the `dex` role
builds it on the VM from the upstream commit pinned in `site.yml`
(`dex_version` and `dex_commit`), the same way distrobuilder is built. The
first run needs GitHub and the Go module proxy and takes a few minutes. A
later run builds nothing unless the pin changed, and a failed build leaves
the running binary in place. The build uses the Go release named by
`dex_go_toolchain` (go1.27.5), not the oldest one Dex's `go.mod` allows,
so its standard library is current, and CI's Dex build uses the same
release; Caddy's build is pinned the same way with `caddy_go_toolchain`.
Changing only a
Go pin rebuilds that program, since setup records the toolchain beside the
commit. Dex listens on `127.0.0.1:5556` and Caddy
serves it at `https://<public-host>:<port>/dex`, which is also its issuer.
Before a password form post reaches Dex, its own or the LDAP connector's,
Caddy asks the API's sign-in throttle, because Dex has no lockout of its
own (SPEC.md 5.3).

Dex keeps its accounts in its own PostgreSQL database, `dex`, owned by
the `portikus-dex` role and reached over the local socket (ADR 0028). The
nightly backup dumps it as `dex.dump`. Its gRPC API, which the Users view
uses to add, reset and remove passwords, listens on `127.0.0.1:5557` and
accepts only a client certificate from a small certificate authority that
Ansible keeps in `/etc/portikus/dex-grpc/`. The API's client key is
`root:portikus`, mode 0640. Caddy never routes to that port. A play
issues new certificates when fewer than 30 days are left, and restarts
Dex and the API when it does.

Dex's client secret is generated on the VM into
`/etc/portikus/dex-client.secret` (root, mode 0600) the first time, the
same way the controller token and session secret are, and written into
the API's environment file and Dex's configuration,
`/etc/portikus-dex/config.yaml` (`root:portikus-dex`, mode 0640). An LDAP
bind password or an upstream client secret is written there too.

**The users file is retired.** Dex's accounts used to come from a
users file on the machine that runs Ansible. When that file exists
(`PORTIKUS_USERS_FILE`, by default `~/.config/portikus/users.json`, mode
0600) and Dex's storage holds no passwords, the play imports every entry
through the gRPC API with its own bcrypt hash and user ID, so every
account keeps its subject and workspace. An administrator or instructor
in the file becomes that account's stored grant. The import is all or
nothing, and a later run imports nothing. After the import, delete the
file.

#### The egress proxy

The API's systemd unit may reach only loopback and the workspace bridge.
It reaches each LMS's keyset through Squid, a forward
proxy that the `egress_proxy` role runs on `127.0.0.1:3128` (ADR 0027).
Squid allows only HTTPS to the named hosts, refuses a name that resolves
to a private address, refuses any address given directly unless it is
listed, never matches a name through reverse DNS, and caches nothing. The play builds the list from
the Dex connector's discovery document, the LMS keyset URLs and
`PORTIKUS_EGRESS_EXTRA_HOSTS`, prints it, and checks the configuration
with `squid -k parse` before installing it. The API itself reaches no sign-in
provider; Dex's `entra`, `google` and `oidc` connectors use the proxy,
and the list holds their discovery hosts (under `entra` without the
userinfo host, so not `graph.microsoft.com`). An LDAP directory is reached directly, through Dex's
own `IPAddressAllow` drop-in built from `PORTIKUS_LDAP_IP_ALLOW`.

Passing the client secrets through the environment is a known gap: they
belong in the SOPS-encrypted secrets under `infra/secrets`, which is not
wired up yet (STACK.md section 27). Until then a secret is visible to
anything that can read the Ansible process's environment.

The session cookie secret is different: Ansible generates it on the VM
once into `/etc/portikus/session.secret` and never regenerates it, the
same way it handles the controller token, so re-running the playbook does
not sign everyone out.

The second-factor key, `/etc/portikus/second-factor.key` (root, mode
0600), is made the same way and seals the authenticator-app secrets of
Dex password accounts (SPEC.md section 24.13). Unlike the session secret
it is part of every backup set, and a restore writes it back, with
`SECOND_FACTOR_KEY` in `api.env`, before the API starts; without it a
restored server could not check anyone's codes.

### LTI

LTI 1.3 (Learning Tools Interoperability) lets a student open Portikus
from a course in a learning management system (LMS) such as Canvas or
Moodle, without a second password (ADR 0025). The LMS is called the
platform. docs/OPERATIONS.md says which LMS fields to fill in.

Platforms are registered in a file on the machine that runs Ansible, by
default `~/.config/portikus/lti-platforms.json` (override with
`PORTIKUS_LTI_PLATFORMS_FILE=<path>`). It holds no secret. `make
configure-vm` checks it, copies it to `/etc/portikus/lti-platforms.json`
(`root:portikus`, mode 0640) and restarts the API, which validates it in
full and refuses to start on a bad file. With no file at the default
path, Ansible removes the copy on the VM and LTI is off: every `/lti/*`
route answers 404. A `PORTIKUS_LTI_PLATFORMS_FILE` that names a missing
file makes setup fail and leaves the copy on the VM untouched.

Each LMS registration asks for the tool's keyset URL,
`https://<public-host>:<port>/lti/jwks`. The key behind it is generated on
the VM once, into `/etc/portikus/lti-tool-key.pem` (`root:portikus`, mode
0640), and never replaced, because every registration pins it. A new
key would mean updating every LMS.

The API fetches each platform's keyset through the egress proxy (see
"The egress proxy" above). The play adds the host of every keyset URL to
the proxy's allow list, so a cloud LMS needs nothing more. A keyset URL
that names an IP address, like the mock LMS's, is allowed at that address
and port only.

Caddy sends `frame-ancestors 'none'` on every control-plane page except
`/lti/*`, where the API names the registered platforms instead, so an LMS
can show the launch page inside a frame.

#### Trying it with the mock LMS

The mock LMS runs on this host, never on the VM, and signs a launch as any
of its seeded people. It listens on port 8765 at loopback, the host's
address on the VM network (`10.100.0.1`), and the host's LAN address
(`HOST_IP`), and registers itself at the LAN
address (`MOCK_LMS_HOST` overrides). A platform's URLs must be reachable
both by the user's browser (the login redirect) and by the API on the VM
(the keyset fetch). A real LMS on the internet meets that; the mock must
use an address the browser can reach, which `10.100.0.1` is not from
another machine. Anyone on the LAN who can reach it can launch as anyone,
so keep it registered only while you use it.

```
make mock-lms              # in its own terminal; runs in the foreground
make lti-mock-register     # trust it on the VM
# open http://<HOST_IP>:8765/ in a browser and launch
make lti-mock-unregister   # stop trusting it
```

`make smoke-test` checks the LTI files and the keyset every time. With no
LMS registered it checks that every `/lti` route answers 404. With the mock
registered it launches as the student Sam and the instructor Ivy, and
checks the session, the roles, the Course page and that a second post of
the same launch is refused. If the mock is not running, the smoke test
starts it for the run and stops it afterwards. It prints a warning while
the mock is registered, and lists the accounts mock launches have made.

`make lti-mock-register` adds a `mock: true` registration named
`mock-lms` to the platforms file and runs only the play's `lti` tasks.
Because its keyset URL is `http://<MOCK_LMS_HOST>:8765/...`, the API is
allowed to reach that address (`/32`) for as long as it stays registered. `make
lti-mock-unregister` removes the registration (and the file, if nothing
else is registered) and runs the same tasks, which takes the address away
again. Both need a VM configured once with `make configure-vm` after this
change. Users created by mock launches stay in the database.

`scripts/build-deb.sh` fails if the mock ends up in the Debian package.

## Bring your own Debian host

To put Portikus on a Debian 13 machine of your own, rented or not, follow
docs/INSTALL.md: add the package repository, run `apt install portikus`,
and answer the install screens. The package ships these same Ansible roles
and runs them on the machine itself, so no workstation, `deploy` account
or SSH-driven playbook run is involved. The steps above are only for
building the development VMs.

The limits below apply to running the workstation playbook against a
host that was not built here.

### Limits today

- The account Ansible and the tests SSH in as is `SSH_USER` (default
  `deploy`, the account cloud-init makes). It needs passwordless sudo.
  The backup and restore scripts under `infra/host/`,
  `infra/tests/rebuild-exercise.sh` and `infra/tests/load-test.sh` still
  assume `deploy`, because they serve only this checkout's libvirt VMs.
- A host given with `VM_IP=` is named `portikus.<its address>.nip.io`
  unless you pass `PORTIKUS_PUBLIC_HOST`. nip.io is a public service that
  resolves any name of that shape back to the address inside it. Nothing
  here manages DNS, and a first workstation run serves Caddy's own
  certificate authority (`portikus_tls: internal`). After that the
  certificate is changed on the admin page's Certificate tab; setup never
  touches it again (docs/INSTALL.md).
- A host given with `VM_IP=` must name its own storage in
  `PORTIKUS_STORAGE` (a device, a volume group or `file`), with
  `PORTIKUS_STORAGE_CONFIRM=true` for a device. Only this checkout's
  libvirt VMs default to their empty `/dev/vdb`.
- The port is a single variable, `PORTIKUS_PUBLIC_PORT`. It has to match
  Caddy's site address, the URLs the API builds, and the host's port
  forward. Setting it on `configure-vm` covers the first two; the forward
  in `infra/host/publish-vm.sh` is fixed at 8443.
- `make infra-plan`, `make infra-apply`, the retired pilot VM's
  `make destroy-pilot`, `make rebuild-pilot` and `make publish-vm`, the `rehearsal-*` targets and
  `make install-test` are libvirt-only, and the backup and restore targets
  need the VM name from the OpenTofu state. Everything else takes
  `VM_IP=`.
- The management network is guessed from the subnet of the host's default
  route. If the host shares a wider network with anything workspaces must
  not reach, name it in `PORTIKUS_MANAGEMENT_CIDR`.

## Destroy and recreate

The retired pilot VM is kept shut down; destroy it only when Todd asks.

```
make destroy-pilot
```

Then repeat from step 3. User data on the data disk is destroyed with the
VM, so take a backup first and restore it afterwards (docs/OPERATIONS.md,
"Backups" and "Restore").
