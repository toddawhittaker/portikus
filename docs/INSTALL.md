# Installing Portikus

This guide installs Portikus on a Debian 13 x86-64 server: bare metal or a
full virtual machine, rented from any provider or your own hardware. It is
the normal way to install it: put Debian 13 on the server, add the Portikus package
repository, run `apt install portikus`, and answer a short series of text
screens. Setup then runs on its own, and you sign in as the administrator.

The tooling under `infra/` (a libvirt virtual machine built from a
workstation with Ansible) is for development only: the project's
rehearsal machine and its retired pilot machine. You do not need it.

Every command below runs on the server as root, or with `sudo` in front, as
shown. The steps were rehearsed on a fresh Debian 13 virtual machine
(`make install-test`, docs/OPERATIONS.md, "The rehearsal VM"). Where a
detail could not be checked that way, this guide says so.

## What you need

- **A server running Debian 13 ("trixie"), x86-64.** It must be a physical
  server or a full virtual machine, not a container-based VPS. It can come
  from any hosting provider or be your own hardware. docs/HOSTING.md says
  what size suits a class of about 24.
- **Storage for student files.** Best is a spare, empty disk that Portikus
  can use whole. An existing LVM volume group with free space also works
  (LVM, the Logical Volume Manager, is Linux's disk-pooling system). When
  the only disk is the system disk, or the disks are mirrored together, use
  a file on the main disk, which needs no spare disk but is slower. "Before
  you install Debian" below says how to plan this.
- **A DNS name you control**, such as `portikus.example.edu`, for the
  server. Students also get preview addresses under `preview.<that name>`.
- **A plan for the HTTPS certificate.** A server people reach from the
  internet needs a certificate every browser trusts before anyone types a
  password into it. The install asks for one: Let's Encrypt through
  Cloudflare's DNS (have a Cloudflare API token ready), or certificate
  files you already have. Portikus's own certificate authority is the
  third choice, for a private network only, since browsers do not trust
  it until told to. Later, an administrator can switch to another ACME
  service (ACME is the protocol these free services speak), one of nine
  DNS providers or port 80, on the **Admin** page, **Certificate** tab
  (docs/ADMIN-GUIDE.md, "The site certificate").
- **Outgoing internet access from the server** during setup (see "Setup").
- **SSH access with a key** to the server as root or as a user with
  `sudo`. Setup turns SSH password sign-in off, so it stops before
  changing anything when neither root nor any member of the `sudo` group
  has a key in `~/.ssh/authorized_keys`.

## Before you install Debian

Install Debian 13 with your provider's installer or from the Debian
installation image. Plan the disks first:

- **With a spare disk**, install Debian on one disk only and leave the
  other completely empty, with no partitions and no software RAID (disk
  mirroring). Portikus then uses the empty disk whole, which is the
  fastest option.
- **With an existing LVM volume group** that has free space, Portikus can
  use that free space and leaves existing volumes alone.
- **With one disk, or with the disks mirrored**, Portikus keeps student
  files in a file on the main disk. Mirroring protects the system and
  student files against one disk failing, at the cost of slower student
  storage and half the total space.

Add your SSH public key during the install. Then sign in over SSH and
check the release:

```
cat /etc/debian_version
```

It should start with `13`. If your provider offers only Debian 12,
install it and upgrade to 13 by following the Debian 13 release notes
("Upgrades from Debian 12 (bookworm)"). Portikus has not been tried on a
server upgraded this way: every rehearsal starts from Debian 13's own
image. Check that `/etc/debian_version` starts with `13` and that
`sudo apt update` shows only `trixie` sources before you go on.

"Example: an OVH dedicated server" at the end of this guide walks through
one provider's steps.

## DNS records

Create these two records at your DNS provider before you install, both
pointing at the server's public IPv4 address (your provider's control
panel shows it):

| Type | Name | Value |
|---|---|---|
| A | `portikus.example.edu` | the server's address |
| A | `*.preview.portikus.example.edu` | the server's address |

Use your own name in place of `portikus.example.edu`. The first record is
the site itself. The second is a wildcard: each running student
application gets its own name under `preview.<site name>`, such as
`alice-5173.preview.portikus.example.edu`, and one wildcard record sends
all of them to the server. If your DNS is at Cloudflare, set both records
to "DNS only" (the grey cloud), not proxied. Cloudflare's free proxy
certificate covers only one level of names below your domain, so it
cannot serve `alice-5173.preview.portikus.example.edu`, and the proxy
would also stand between students and the server's own certificate.
The rehearsals made no public records, so this follows Cloudflare's
documentation rather than a test. A server with no public address, reached
through a Cloudflare Tunnel, uses proxied records instead: see "Behind a
Cloudflare Tunnel" below.

Previews have two Caddy limits. A request a browser sends to a student's
application can carry at most 100 MB; a larger upload gets a 413 answer. An
application that sends no response headers within 2 minutes gets a 504
answer. A stream that has already started, such as live reload or
server-sent events, is not cut. Both are Caddy defaults
(`caddy_preview_max_body` and `caddy_preview_response_header_timeout`), not
setup questions (docs/SPEC.md section 24.7). The limits on open preview
connections, 512 per workspace and 2,048 across the server, live in the API
and are not settings. The 2,048 is not a hard ceiling: each workspace may
always open 32, however full the server is, so a few busy workspaces cannot
lock every other student out. One more past a limit gets a 503 "Too many
open connections" page.

Check the first record from your own computer before going on:

```
host portikus.example.edu
```

## Adding the Portikus package repository

A fresh Debian 13 may lack the two tools this needs, `curl` to download
and `gpg` to check the key, so install them first:

```
sudo apt update
sudo apt install -y curl gpg
```

Then fetch the repository's signing key and check that it is the real
one before trusting it:

```
sudo curl -fsSL -o /usr/share/keyrings/portikus-archive-keyring.gpg https://toddawhittaker.github.io/portikus/apt/portikus-archive-keyring.gpg
test "$(gpg --show-keys --with-colons /usr/share/keyrings/portikus-archive-keyring.gpg | awk -F: '$1=="fpr"{print $10}')" = 9F6FD4CD5CC5C43AB5125705015D38802EF8D0F4 && echo "Key OK"
```

The check prints `Key OK` only when the file holds exactly one key and
its fingerprint is `9F6F D4CD 5CC5 C43A B512 5705 015D 3880 2EF8 D0F4`.
A file with an extra key fails it too. If it does not print `Key OK`,
stop, delete the file with
`sudo rm /usr/share/keyrings/portikus-archive-keyring.gpg`, and report
it: someone may be tampering with your download.

Only after the check passes, tell apt where the repository is and that
only this key may sign it:

```
echo "deb [signed-by=/usr/share/keyrings/portikus-archive-keyring.gpg] https://toddawhittaker.github.io/portikus/apt trixie main" | sudo tee /etc/apt/sources.list.d/portikus.list
```

The package installs the same key at the same path and writes it again
on every upgrade, so apt keeps trusting it across upgrades.

## Installing

```
sudo apt update
sudo apt install portikus
```

apt installs the package and its dependencies from Debian and then shows
the questions described next. Nothing on the server is configured until
you say Yes on the last screen.

## The install screens

The questions appear as grey dialogs on a blue screen. Move with the arrow
keys and Tab, choose with Enter. **Cancel** goes back one screen. A
screen appears only when your earlier answers make it relevant. A hidden
field, such as a token or password, always looks empty when you come back
to it; leave it blank to keep the value you entered. In a small terminal,
such as an 80 by 25 console, a question with a long explanation shows the
explanation on its own screen first; choose Ok to reach the question. If an
answer is not valid, a "Please check that answer" note says why, and the
question comes back:

```
       ┌───────────────────┤ Configuring portikus ├────────────────────┐
       │                                                               │
       │ Please check that answer                                      │
       │                                                               │
       │ A tenant ID looks like 12345678-90ab-cdef-1234-567890abcdef.  │
       │                                                               │
       │                            <Ok>                               │
       └───────────────────────────────────────────────────────────────┘
```

### 1. Welcome

![The welcome screen: what Portikus is, what the next screens ask, and that nothing changes until the last screen](images/install/01-welcome.png)

Says what Portikus is and what will be asked. Choose Ok.

### 2. Web address of this server

![The web address screen, asking for the Web address of this server, filled in with portikus.example.edu](images/install/02-web-address.png)

The DNS name from "DNS records", such as `portikus.example.edu`. The
suggestion is the server's own full host name, which on a rented server is
usually the provider's name for it, so replace it. When the server's host
name has no dot, the field starts empty. Use lower-case letters, digits,
hyphens and dots.

### 3. Email of the Portikus administrator

![The administrator email screen, suggesting admin@portikus.example.edu](images/install/03-admin-email.png)

Setup creates one local administrator account with this email. It is the
name you sign in with, and it does not need to receive mail. The
suggestion is `admin@<web address>`, which is fine.

### 4. HTTPS certificate

![The certificate explanation: for a server reached from the internet choose Let's Encrypt or your own files, because setup makes the one-time password only once the site serves that certificate](images/install/04-certificate.png)

![The certificate screen, offering Portikus's own authority for private networks only, Let's Encrypt through Cloudflare DNS, or certificate files](images/install/05-certificate-choice.png)

If people reach the server from the internet, choose **Let's Encrypt
through Cloudflare DNS** or **Certificate files I already have**:

- **Let's Encrypt** asks for an email that Let's Encrypt writes to about
  expiry, then a Cloudflare API token with the "Edit zone DNS" and "Zone
  Read" permissions for your domain. Let's Encrypt proves you control the
  domain through a DNS record, which is the only way it issues the wildcard
  certificate student previews need, so the domain's DNS must be at
  Cloudflare.
- **Certificate files** asks for the full paths of a certificate and its
  private key on this server, in PEM format. They must come from an
  authority browsers trust and cover both the web address and
  `*.preview.<web address>`.

With either one, setup does not make the administrator's one-time
password until the site serves that certificate ("Setup", below). No
password is ever typed into a site the browser cannot check.

**Portikus's own authority** (the suggestion) is for a private network,
such as a lab. Browsers warn until each one is told to trust its root
certificate ("After setup", below), and setup prints a warning that says
so.

Setup refuses Portikus's own authority when the web address resolves in
DNS to a public address. If you really want it there, for example for a
short test, add this line to `/etc/portikus/portikus.yaml` and run
`sudo portikus setup` again:

```yaml
portikus_allow_internal_ca_on_public_address: true
```

While it is in use on a public address, administrators get an alert and
the Certificate tab shows a warning. The other ways out are to pick Let's
Encrypt or your own files with `sudo dpkg-reconfigure portikus`, or to
run `sudo portikus reset-certificate`, which always works.

### 5. How people sign in

![The sign-in screen, offering local accounts only, Microsoft Entra ID, Google Workspace, LDAP or Active Directory, or another OpenID Connect provider](images/install/06-sign-in.png)

Portikus always has local accounts, which the administrator creates. This
screen adds your institution's accounts on top:

- **Local accounts only** (the default): nothing more to answer. You can
  add single sign-on later with `sudo dpkg-reconfigure portikus`.
- **Microsoft Entra ID**: asks the tenant ID, where roles come from, the
  client ID and the client secret. Roles come from the Portikus app roles,
  or from three security groups assigned to the application. With groups
  it also asks each group's object ID, such as
  `12345678-90ab-cdef-1234-567890abcdef`, and you set the registration's
  token to send "Groups assigned to the application".
- **Google Workspace**: asks the allowed domains (separated by spaces), an
  optional administrator to read groups as, the client ID and the client
  secret. Leave the administrator blank and roles are set only on the
  Users tab. Give one and Portikus also asks three group emails, such as
  `portikus-students@example.edu`, and only their members can sign in. The
  service account's key then goes in
  `/etc/portikus-dex/google-service-account.json`, or you upload it on the
  Sign-in admin page.

With groups, use only groups that people cannot join or change by
themselves, because whoever is in a group gets its role. With Google,
members of groups nested inside the three count too, so those groups
must follow the same rule.
- **LDAP or Active Directory**: asks the directory server, the kind of
  directory, the directory servers' addresses, the service account and
  its password, where people are, a filter naming who may sign in, and
  optionally where groups are and the directory's CA certificate. With a
  group location it also asks the three group names. The filter decides
  who may sign in at all; the groups only decide the role, and someone
  the filter lets in who is in none of the groups signs in as a student.
  Give each group's short name (its cn), such as `portikus-students`, not
  its full distinguished name (DN).
- **Another OpenID Connect provider** (such as Okta, Keycloak or
  Shibboleth): asks the issuer URL, the client ID and secret, the groups
  claim, and the students', instructors' and administrators' group names,
  as the provider sends them in the groups claim. Only members of one of
  the three groups may sign in.

Whichever provider you choose, nobody signs themselves up: a person
signs in through it the first time only if an administrator has already
invited them (**Users**, then **Invite…**, or **Import from CSV…**,
docs/ADMIN-GUIDE.md), or added them as a local account. Being in a group
does not replace the invitation; it only sets the role.

For Entra, Google and other OpenID Connect providers, register Portikus
with the provider first. The client ID screen shows the redirect address
to register, `https://<web address>/dex/callback`. docs/OPERATIONS.md,
"Sign-in providers", has the steps for each provider. If you are not
ready, choose Local accounts only now and add the provider later.

Portikus serves one institution. Register more than one learning system
(LMS) platform only if their issuers differ. Setup refuses a platforms file
that registers an issuer twice, and the admin LMS page refuses an issuer
that the operator's file or the page already registers (docs/SPEC.md
section 5.1). Nothing already registered is changed or removed: if a site
already holds two registrations of one issuer, the API loads the first,
does not load the later one (the operator's file wins over the admin
page), and names both in its log with the one to remove. A registration may also list
`serviceOrigins`, up to ten extra HTTPS origins such as
`https://roster.example.edu`, with no path, that its LMS services use
beyond its own addresses.

### 6. Where to keep student files

Lists what this server has: each empty disk, each LVM volume group with
free space, and a file on the main disk. The suggestion is always the
file, because choosing a disk erases it.

![The storage screen, listing an empty 500 GiB disk and a file on the main disk, with the file selected](images/install/07-storage.png)

If you left a spare disk empty, choose that disk. If the disks are
mirrored or there is only one, choose the file.

- **A disk** is followed by **Erase /dev/...?** Choose Yes only if the
  disk holds nothing you need. If you choose No, the answers are saved but
  setup does not start until you say Yes (see "Changing your answers").
- **The file** is followed by **Size of the storage file, in GiB**. The
  suggestion is half the free space on the main disk; the most it accepts
  leaves 10 GiB or a tenth of the free space, whichever is more, for the
  system. About 1,000 GiB suits a class of about 24 (docs/OPERATIONS.md,
  "Host hardware for a class of about 24").

![The storage file size screen, asking for the size in GiB and suggesting half the free space](images/install/08-storage-size.png)

### 7. Size of the Docker image cache

Asks for the **Size of the Docker image cache, in GiB**, after the storage
questions, with 20 as the suggestion. Workspaces pull Docker Hub and
ghcr.io images through a cache on this server; "The Docker image cache",
below, says what it holds and what happens when the disk is short of room.
Press Enter to take 20.

### 8. Save these answers and start setup?

A summary of every answer except secrets:

![The summary screen listing the web address, administrator, certificate, sign-in and storage answers, and asking Save these answers and start setup?](images/install/09-summary.png)

Yes saves the answers and starts setup. No returns to the web address
question with every answer kept, so you can press Enter through the
screens and change only what you need. Leave hidden fields blank to keep
their values.

## Setup

When the answers are complete, apt finishes and prints:

```
Portikus setup is running in the background. It takes about ten minutes.

  1. Follow it with:  sudo portikus setup --follow
  2. When it finishes, read the administrator's one-time password with:
       sudo cat /etc/portikus/admin-password
  3. Sign in at https://portikus.example.edu
     as admin@portikus.example.edu and choose a new password.
```

![The terminal after apt finishes: setup is running in the background, with the three steps to follow it, read the one-time password, and sign in](images/install/10-finished.png)

With Let's Encrypt or certificate files it adds that the password is
written only once the site serves its public certificate. With Portikus's
own authority it adds a warning that the site is meant for a private
network.

If instead it says "Portikus is installed, but setup has not started", it
lists what is missing; run `sudo dpkg-reconfigure portikus` to answer it.

Setup runs as a background service, `portikus-setup.service`, so it keeps
going if your SSH session drops. `sudo portikus setup --follow` shows its
log as it runs and returns when setup ends. It exits with status 0 when
setup succeeded; when setup failed it says so, with how to read the log
and rerun it with `sudo portikus setup`. Pressing Ctrl-C only stops the
watching, not setup.

Setup takes about ten minutes, as the screen above says: in rehearsal on a
fresh Debian 13 machine with 12 processor cores it took six to seven, and
a slower machine or network can take up to fifteen
(docs/OPERATIONS.md, "The rehearsal VM"). It uses
the Ansible roles shipped in the package to set up, on this server: the
nftables firewall, the student storage pool, Incus (the container system
that runs each student's workspace) and its network, PostgreSQL, Caddy
(the web server that holds the HTTPS certificate), the egress proxy that
controls what workspaces reach on the internet, Dex (the sign-in service),
the workspace image, the Portikus services, and finally the local
administrator.

Setup needs outgoing internet access to:

- Debian's own mirrors;
- Zabbly (`pkgs.zabbly.com`), for Incus;
- GitHub (`github.com` and its release downloads), for Dex's source and
  the workspace image;
- the Go module proxy (`proxy.golang.org`), to build Dex;

Updating Claude Code and Codex from the admin page (SPEC.md section 22.6)
also needs outgoing access from the server, now and later, to:

- `downloads.claude.ai`, for Claude Code;
- `api.github.com` and `github.com`, for Codex's release list and download;
- `release-assets.githubusercontent.com`, where GitHub redirects release
  downloads (seen on the rehearsal VM, 2026-10-10). The job follows the
  redirect and checks the file against GitHub's digest, so if GitHub moves
  it again, allow the new name.

The firewall setup installs lets three kinds of traffic reach the server
from outside: SSH, HTTP (port 80) and HTTPS (port 443). It also accepts
ICMP and ICMPv6, for diagnostics such as ping. Apart from that, it accepts
only what students' workspaces ask of the server on their own network
bridge: DHCP and DNS, the workspace egress proxy and its resolver, and the
Docker image caches. Nothing else is open. For SSH it opens whichever ports the SSH server
itself reports through `sshd -T`, so a server that runs SSH on a port
other than 22 keeps its connection. Port 80 redirects browsers to HTTPS, and it also answers the HTTP-01
check if you later choose that way of getting a certificate.

Setup also hardens the server. SSH accepts keys only, allows root to sign
in only with a key, and gives each connection three tries and 30 seconds.
The firewall drops a source address that opens more than 30 new SSH
connections a minute, and refuses more than 8192 open web connections
from one address. Kernel settings in `/etc/sysctl.d/90-portikus-hardening.conf`
hide kernel addresses and the kernel log and close off features students'
code has no need for. To prove from outside that only SSH, HTTP and HTTPS
answer, run `make external-port-check HOST=<your server>` from a checkout of
the Portikus repository on another machine. Given a name, the check scans
every IPv4 and IPv6 address the name resolves to, and fails if any address
answers nothing, so run it from a machine that reaches both. If the server
sits behind a tunnel, run it again with `HOST=<origin address>` for the
server's own public address. With nmap installed and run as root it also
checks a fixed list of UDP ports (DNS, DHCP, NTP, SNMP, IPsec, mDNS, SSDP,
memcached, WireGuard, HTTP/3 and the egress resolver); it cannot prove the
other UDP ports closed, so also confirm with `sudo nft list ruleset` on the
server that the input chain accepts only what is described above. Exit status 4 means a scan
did not finish, so the result proves nothing.

## First sign-in

With Let's Encrypt or certificate files, setup makes the local
administrator only once the site serves a certificate that browsers
trust. Setup waits up to five minutes for Let's Encrypt. If the
certificate is not served by the end of setup, setup says so and leaves
`/etc/portikus/admin-password` unwritten. The hourly certificate check
makes the administrator as soon as the certificate is served; run
`sudo systemctl start portikus-certificate-check.service` to check at
once, and `sudo portikus status` to see whether the administrator still
waits. Until then the certificate answers can still be changed with
`sudo dpkg-reconfigure portikus`, for example to fix a wrong Cloudflare
token, and setup uses the new answers.

1. Read the one-time password:

   ```
   sudo cat /etc/portikus/admin-password
   ```

2. Open `https://<web address>` in a browser. On the sign-in page, choose
   "Log in with Email" and sign in with the administrator's email and that
   password.
3. Portikus shows only **Set a new password** until you choose one. Once
   you have, the one-time password stops working, and the next setup run
   deletes the file.

If the file is gone or the password is lost, `sudo portikus reset-admin`
makes a new one (docs/OPERATIONS.md, "The local administrator").

## After setup

- **Sign-in provider.** If you chose Local accounts only and want your
  institution's accounts, register Portikus with the provider
  (docs/OPERATIONS.md, "Sign-in providers") and run
  `sudo dpkg-reconfigure portikus`. Otherwise create accounts in the
  Users view (docs/ADMIN-GUIDE.md).
- **Backups.** The server backs itself up every night at 02:30 and keeps
  the encrypted sets in `/var/backups/portikus/local/`. Before students
  store work, sign in, open **Admin**, then **Backups**, and choose
  **Download backup key**. Store the file somewhere other than this
  server, such as a password manager. Then set up a copy of the sets to
  another machine ("Backups: copying them off the server", below). The
  sets on the server alone do not survive losing the server.
- **The certificate.** To change it, sign in, open **Admin**, then
  **Certificate**, and choose Let's Encrypt, another ACME service or your
  own files (docs/ADMIN-GUIDE.md, "The site certificate"). When it is
  applied, the server needs outgoing access to the ACME service and, for
  DNS-01, the DNS provider's API. Prefer the DNS-01 wildcard. With
  HTTP-01 there is no wildcard, so each preview host name gets its own
  certificate, and every certificate is published in public certificate
  logs, where anyone can read the preview names. With Portikus's own authority, for a lab
  or a private network, each browser must trust its root certificate.
  Download it from the same tab and import it into the browser's or the
  system's trusted authorities (infra/README.md, "Browser access", has the
  per-system steps). If you chose it for a server people reach from the
  internet, sign in only from a network you trust and switch to a public
  certificate before anyone else signs in.
- **Alerts.** Portikus can send warnings and failures that need a
  person, and a control-plane service dying, to email, Pushover, ntfy,
  Microsoft Teams or a webhook such as a Slack incoming webhook. Set them
  on the admin page: open **Admin**, then **Settings**, then
  **Email and alerts**. Email needs an SMTP server on port 587 or 465 with
  TLS. Every other address must be an `https://` address on port 443;
  webhooks on other ports are refused. Saving lets the server reach
  those hosts through its egress proxy, with no restart. Check each
  channel with its own **Send test** button after saving, or from the
  server with `sudo portikus alert warning "Test" "Sent from the server"`.
  The settings live in `/etc/portikus/notify.json`, which the page owns.

  The keys in `/etc/portikus/secrets.yaml`
  (`portikus_alert_pushover_user_key`,
  `portikus_alert_pushover_app_token` and `portikus_alert_webhook_url`)
  are the install-time channels. Setup copies them to
  `/etc/portikus/notify-operator.json`
  every time it runs, and the page can never change that file. They also
  fill `notify.json` once, when setup runs and the file does not exist
  yet; after that the page owns `notify.json` and setup never changes it.

  **Put the channels that must always hear about a staff change in
  `secrets.yaml` before you run `sudo portikus setup`.**
  An alert about a staff change made with an API key or through MCP always
  goes to the install-time channels as well as the page's, and the egress
  proxy always lets their hosts through, so an administrator who turns
  every channel off on the page cannot silence it. If the send fails, the
  worker tries again every 30 seconds, also after a restart, until an
  install-time channel takes it. If none does after 20 tries (about ten
  minutes), it gives that alert up and logs "kept alert given up". To change the install-time channels, edit
  `secrets.yaml` and run `sudo portikus setup`. If they are empty, these
  alerts go only to the page's channels.

  The alert that a service failed runs through the worker's bundled
  Node, so a broken worker install can also stop that alert from being
  sent.
- **Turning on the built-in AI.** Portikus can use an AI model to help
  administrators and instructors (docs/ADMIN-GUIDE.md, "The built-in AI
  assistant"). It is off after install, and nothing is sent anywhere
  until you turn it on. You need an account and a key at a hosted
  provider, either OpenAI-compatible or Anthropic. Open **Admin**, then
  **AI**, read and accept the privacy notice, choose the provider, give
  the model and the key, allow the provider's host when the page offers
  to, run **Test**, and switch it on. The key is stored sealed in the
  database under the server's second-factor key, so a restore needs the
  same key file as the rest of the install. Conversations are stored for
  30 days and are in the nightly backups until each backup expires.
  A model on your own network cannot be reached yet.
  **Set a spending limit at the provider** (Anthropic and OpenAI both offer
  one in their consoles). The monthly cap inside Portikus is a budget, not a
  guarantee: a few calls already running may finish past it. The provider's
  own limit is the hard stop (docs/SPEC.md section 20.5).
- **The root shell.** The admin page has a **Root shell** tab that opens
  a root shell on the server for any administrator. It is on by
  default, and an upgrade turns it on for an existing site. Nothing
  typed is recorded; each shell's opening and closing is audited. To
  turn it off, add `portikus_root_shell: false` to
  `/etc/portikus/portikus.yaml` and run `sudo portikus setup`; that also
  ends any root shell still running. docs/OPERATIONS.md, "The root
  shell", says more.
- **Once the administrator exists, setup leaves the certificate alone.**
  A later setup run, an upgrade or `sudo dpkg-reconfigure portikus` never
  changes it, even if you give a different answer to the certificate
  question. Change it only on the Certificate tab. If the tab has made the
  site unreachable, run `sudo portikus reset-certificate`
  (docs/OPERATIONS.md, "The site certificate").

## The Docker image cache

Setup asks one more question after storage (screen 7 above): **Size of the Docker image
cache, in GiB** (20 by default). Workspaces pull Docker Hub and ghcr.io
images through a cache on this server. It is one file of that size on the
main disk, reserved when it is made. Choose a smaller size with
`sudo dpkg-reconfigure portikus`; a new size empties the cache. If the size
would leave less than 10 GiB free, setup makes the cache as large as it can
and says so, or turns it off when not even 1 GiB fits; setup never fails
for lack of room for the cache.

The ghcr.io cache is on by default. Students build and push images in
GitHub Actions, which pushes to the real ghcr.io with the repository's
`GITHUB_TOKEN` and is not affected. In workspaces they only pull those
images, with no `docker login`. While it is on, inside workspaces:

- `docker push` to ghcr.io does not work. Push from GitHub Actions instead.
- Private ghcr.io images cannot be pulled. Make the package public.
- `docker login ghcr.io` reports success without checking anything.
- Tools other than Docker, such as curl, `gh` and ORAS, get certificate
  errors for ghcr.io.

An administrator turns it off under **Admin**, then **Docker**, by clearing
**Cache ghcr.io images**; each workspace picks up the change at its next
start. docs/ADMIN-GUIDE.md, "Docker images and the pull cache", has a
sample workflow.

Security: for ghcr.io the server makes its own certificate authority,
limited to signing `ghcr.io`, in `/etc/portikus/registry/`. Its key is
readable by root alone. Only Docker inside workspaces trusts it; the
server, browsers and other tools do not.

**The cache serves public images only.** Leave the Docker Hub credential
empty, which uses anonymous access, or give a public-read-only token: a
token with the "Public Repo Read-only" scope from an account that has no
private repositories. Every workspace can use the cache and list what it
holds, so a token that can read private repositories could show every
student those images and any code or credentials inside them. When you
set a token, Portikus checks it against Docker Hub: it lists the
repositories the token can see in the account's own namespace and in every
organization the account belongs to, and refuses the token if any is
private, or if the check cannot finish. The Docker tab says why a token was
refused. The check cannot see a private repository that another user owns
and has added the account to as a collaborator, so use an account that has
no private repositories and is a collaborator on none. A stored token is
checked the same way again once a day, because an account can gain a
private repository after it was accepted, and a token stored by an earlier
release is checked when you upgrade. If Docker Hub refuses it, or shows it
a private repository, the token is removed and the cache is emptied once;
if Docker Hub cannot be reached, the token is kept and checked again on the
next run (docs/SPEC.md section 16.6).
The Docker Hub cache and the ghcr.io cache each run as their own user,
`portikus-registry-hub` and `portikus-registry-ghcr`, which can read only
their own configuration and write only their own storage.

### What saves disk and what saves bandwidth

The cache saves download bandwidth, pull time and the shared Docker Hub
rate limit, not disk: every student who pulls an image still keeps a full
unpacked copy in their own Docker storage. The first fetch of an image
downloads about twice its size; later pulls download almost nothing
(measured: 88 MB, then 8 KB). Seeds save disk: a seed image is stored once
and shared, copy-on-write, by every workspace made or reset from the seed,
costing a student only what they change (four images of 2.9 GB shared by
30 students, instead of about 87 GB). The admin page's **Image use** report
shows popular pulled images to move into the seed. Existing workspaces take
a new seed only when the student uses Reset Docker. The net disk cost of
the cache is its one capped file.

## Traffic shaping

Each workspace already has its own upload and download cap, set on the
admin page (docs/ADMIN-GUIDE.md, "Workspace limits"). Those caps do not
bound what all workspaces send together. A few students uploading at once
can fill a slow uplink, such as the 30 Mbit/s line at the Kitestring lab,
and then every student's terminal, which reaches them through the same
line, stalls. Traffic shaping puts a budget on the uplink itself. Both
settings are off by default, and with both blank the server's network is
left exactly as it was.

Two answers turn it on. Both are asked at debconf's medium priority, so a
plain `apt install portikus` does not show them: run
`sudo dpkg-reconfigure portikus`, or set them in a preseed file (see
"Unattended installs"). Each is a whole number of Mbit/s from 1 to 10000, or
blank for off. Setup warns below 5, where git pushes, the coding agents and the
site itself become slow.

| Question | Setting in `portikus.yaml` | Preseed key | Asked |
|---|---|---|---|
| Upload budget all workspaces share, in Mbit/s | `portikus_shaping_workspace_upload_mbit` | `portikus/workspace_upload_budget` | always |
| Upload rate for the tunnel, in Mbit/s | `portikus_shaping_tunnel_mbit` | `portikus/tunnel_upload_rate` | only behind a tunnel |

The **upload budget** is what every workspace's uploads may use together,
including the workspaces' traffic through the workspace proxy. It is
shared fairly between workspaces, counted per workspace even though all
their traffic leaves under the server's address, so one student cannot
take the whole budget. The **tunnel rate** is what everything visitors
receive may use when the site sits behind a tunnel (see "Behind a
Cloudflare Tunnel"): terminal output, pages, previews and downloads. A
rate a little below the line's real speed keeps the queue on this server,
where a short reply such as a keystroke goes ahead of a large download,
instead of in the modem's buffer, where it waits behind it.

**Choosing values.** Start from the real upload speed of the line, which
you can measure from the server with a speed-test tool. The two limits
are separate and do not lend each other room: a class never uses what the
other leaves idle, and traffic outside both (package updates, the Docker
pull cache, certificate renewal) is not limited. So choose values that
together stay under the line, with a little left over. For example, on a
30 Mbit/s uplink behind a tunnel, a tunnel rate of 22 and an upload budget
of 6 leave 2 Mbit/s for everything else. The example is arithmetic, not a
measurement; check the Health tab under load and adjust. Without a tunnel
only the budget is asked, and it must leave room for the site's own
traffic, which is not shaped, so choose a value well under the line.

**When the uplink changes**, set both answers again. Portikus does not
measure the line, so a budget chosen for 30 Mbit/s keeps limiting after the
line is upgraded, and one chosen for a faster line stops protecting after a
move to a slower one. Change them with `sudo dpkg-reconfigure portikus`, or
edit `portikus.yaml` and run `sudo portikus setup` (see "Changing your
answers"). The shaping survives a reboot.

**Seeing it work.** The Health tab's Platform card shows "Workspace uploads:
X of Y Mbit/s" and "Tunnel: X of Y Mbit/s", the last minute's use against
each limit. A dash for X means the last two readings could not be compared,
and "off" means that limit is blank. A workspace upload figure at its
budget means uploads are being slowed to fit.

**What is and is not counted.** The budget counts traffic forwarded from the
workspace network and the workspace proxy's own traffic. Preview traffic is
not part of it: a student's preview is served by the site's web server
(Caddy), not forwarded from the workspace, so it goes out in the tunnel's
class or with everything else, outside the workspace upload budget. Each
workspace is still held to its own upload cap while it serves a preview, as the
cap applies at the workspace's network connection. Docker pull cache
traffic is not shaped either.

## Encrypting the server's storage

Portikus does not encrypt its live storage itself. Placing it on encrypted
storage is your job, and it matters: someone with a detached disk, a copy of
the virtual machine's storage made by the hypervisor, or a discarded volume
could otherwise read class records, project files and credentials
(docs/SPEC.md section 24.9). Everything that holds live Portikus data must
sit on encrypted storage:

- the database;
- the student and recovery volumes;
- retained homes (the kept copies from Replace home);
- database dumps and other temporary files;
- swap; and
- the hypervisor's snapshots and replicas of the server's disks.

Encryption protects a disk that is lost, copied or thrown away. It is not a
backup. Recovering from the loss of the server is your job too: back up the
whole server at the hypervisor or storage layer and keep those backups off
the host (see "Backups: copying them off the server").

Two ways to do it, both below the server's own operating system, on the
hypervisor. Because they cover the whole disk, either one also covers swap,
database dumps and other temporary files:

- **ZFS native encryption**, when the virtual machine's disks live on ZFS
  (as on Proxmox). Create the dataset that holds them with encryption on, for
  example `zfs create -o encryption=on -o keyformat=passphrase
  <pool>/portikus`. Snapshots and replicas of an encrypted dataset stay
  encrypted when they are sent raw (`zfs send --raw`).
- **LUKS**, Linux's disk encryption, on the block device that holds the
  disks, for example `cryptsetup luksFormat <device>` and `cryptsetup open
  <device> <name>`.

On a rented server with no hypervisor, choose encrypted volumes in Debian's
installer instead.

Whichever you use:

- Keep the unlock material (the passphrase or key file) outside the data it
  protects, and write down who can recover it. A key that lives only on the
  encrypted disk cannot unlock it after a failure.
- Backups made by the hypervisor must also leave the host encrypted. Proxmox
  Backup Server, for example, can encrypt on the client with a key you keep
  elsewhere.
- Portikus's own backup sets keep their own authenticated encryption
  (see "Backups: copying them off the server"); that is separate.

To check your work, list each persistent mount and each hypervisor storage
target and name the encryption that covers it. Then, on a disposable
replica, confirm that an offline copy cannot be read without the key, and
that the person who is meant to recover it can read it.

## Backups: copying them off the server

Recovering from the loss of the server is your responsibility, through
backups of the whole server at the hypervisor or storage layer (for example
Proxmox Backup Server), kept off the host. Portikus's own backups, described
here, are a convenience for restoring a workspace or going back a day
inside the app. They are not required to be off-site, and the off-site copy
below is optional (docs/SPEC.md sections 24.9 and 25.5).

Setup turns on two timers. `portikus-backup.timer` takes a backup at 02:30
each night. `portikus-backup-channel.timer` runs what the admin page's
**Backups** tab asks for (**Back up now**, deleting an old set, restoring
one workspace) within 30 seconds. Both run on the server as root. A set
holds the database, the sign-in accounts, and every workspace's home and
recovery points, each file encrypted with age, a small file-encryption
tool (docs/adr/0044-backups-on-the-server.md). The newest 14 complete sets
are kept, and the nightly clean-up never removes a set less than 14 days
old.

**How many sets are kept.** The number is the `backup_keep` answer, from 1
to 999 with 14 as the default, saved in `portikus.yaml` as
`portikus_backup_keep` so it survives upgrades. It is asked at debconf's
medium priority: change it with `sudo dpkg-reconfigure portikus`, or edit
`portikus.yaml` and run `sudo portikus setup`. Setup writes it to
`/etc/portikus/backup.env`, which both backup services read. It is not a
setting on the admin page, because it drives a script that runs as root; the
Backups tab shows it, read-only, as **Sets kept**. 14 suits about two weeks
and 30 about a month. Whatever the number, the clean-up never removes a set
younger than 14 days, nor one of the newest 3 complete sets.

**When the folder runs short of space.** A nightly run that finds the backup
folder too full, at the start or while it writes, removes some of this
server's old sets and tries once more, instead of failing. It removes
incomplete sets first, then the oldest complete ones, and only as many as
the space needs. It never goes below the two limits above. If removing
everything it may remove would still not be enough, it removes nothing and
fails, and an alert tells you. Each removal is in `journalctl -u
portikus-backup.service`. Make the folder big enough for the sets you mean
to keep; this is a safety net, not a plan.

**A backup folder on a share.** The sets always go to
`/var/backups/portikus/local`. To keep them on a share from another host (an
NFS or CIFS share, or a virtiofs share of a hypervisor), mount the share
there, and make sure that a missing share fails the backup instead of
quietly filling the server's own disk. Two steps do that.

1. Make the empty mount point immutable, while nothing is mounted on it.
   With the share missing, the folder cannot then be written to by anything,
   not even root, so a backup that runs without the share fails:

   ```
   sudo umount /var/backups/portikus/local   # only if it is mounted
   sudo mkdir -p /var/backups/portikus/local
   sudo chattr +i /var/backups/portikus/local
   ```

   `chattr +i` belongs to the folder on the server's own disk, not the share:
   once the share is mounted over it, the share's own folder is what you
   write to.

2. Tell both backup services that they need the mount, with a drop-in:

   ```
   sudo systemctl edit portikus-backup.service
   sudo systemctl edit portikus-backup-channel.service
   ```

   Put the same two lines in each:

   ```
   [Unit]
   RequiresMountsFor=/var/backups/portikus/local
   ```

   systemd then starts the mount first, and does not start the service at
   all while the share cannot be mounted. Add the share to `/etc/fstab` with
   `nofail`, so a missing share does not stop the server from booting, and
   run `sudo systemctl daemon-reload`.

Mount the share before the first setup, so setup makes its folders on the
share, not on the server's disk. Check it with `findmnt
/var/backups/portikus/local`. The sets are readable only by root and encrypted
with the backup key, so the share needs root access to the files and does not
need to be trusted with them.

The Backups tab will not delete the newest three nightly sets (or, when
no nightly set is complete, the newest complete set of any kind), so a
mistaken click cannot empty the server. It allows at most 3 backups
requested with **Back up now** in 14 days, an hour apart; those can be
deleted. Tick several sets or dumps and choose **Delete N selected…** to
remove them together.

**The key.** Setup makes one key pair, in `/etc/portikus-backup/`
(readable only by root). The server encrypts to the public half and
keeps the private half, so the Backups tab can restore with one click.
Anyone who controls the server can read the sets, but they can already
read the live workspaces. The encryption is for copies kept **elsewhere**:
without the key, a copy is unreadable, so it is safe on a second machine,
a USB disk or object storage. Download the key once from the Backups tab
(**Download backup key**; the tab reminds you until you do), and store it
off the server and apart from the copies, for example in a password
manager. Without it, the copies cannot be restored if the server is lost.

**A copy off the server is optional.** The sets on the server protect
against a mistake or a broken workspace, not against losing the disk or the
server; whole-server backups, above, cover that loss. If you also want the
sets elsewhere, copy them regularly, at least weekly. The target never needs the
key and never needs to trust the server. From another Linux machine,
signing in as an account on the server that may run `sudo` without a
password (the sets are readable only by root):

```
rsync -a --rsync-path="sudo rsync" you@portikus.example.edu:/var/backups/portikus/local/ ~/portikus-backups/
```

The server needs the `rsync` package (`sudo apt install rsync`). The same
folder can go to object storage with a tool such as `rclone` or the
provider's own command, for example `rclone copy ~/portikus-backups
remote:portikus-backups`. Copy whole set folders (the ones named like
`20260924T023000Z`). A set with a `FAILED` file is incomplete; keep it,
but restore from a complete one. Without `--delete`, the copy keeps sets
the server has since pruned; remove old ones there when you choose. The copy's
target never needs your backup key, but make it write-protected or
versioned (for example object storage with versioning or object lock),
so that nobody can silently replace a set. Restore refuses a set that
was not made with your key.

**Or let the server push the copy.** The server can copy the newest
complete set to another machine itself, every hour, with rsync over SSH
(Secure Shell). It copies only a set whose MAC (a checksum made with
your key) verifies, and it never sends the key. The server's key can
only add files to the target, never read, change or delete them. The
target removes old copies itself and accepts at most one set a day, so
someone who breaks into the server cannot delete or replace the copies
already there, and its new sets push out the genuine ones only a day at
a time. Each copy already on the target survives until it is at least
KEEP days old (the number given to the target's prune command below).
Choose KEEP to cover how long a break-in could go unnoticed; 30 is a
good start.

On the target machine, which needs the `rsync` package (Debian 12 or
later, or Ubuntu 24.04 or later, for its `rrsync` command), make an
account for the copies and a folder with an `incoming` folder inside,
owned by that account:

```
sudo mkdir -p /srv/portikus-sets/incoming
sudo chown -R backups: /srv/portikus-sets
```

Then add to the server's `/etc/portikus/portikus.yaml`:

```yaml
portikus_backup_offsite: "backups@vault.example.edu:/srv/portikus-sets"
# The contents of the target's /etc/ssh/ssh_host_ed25519_key.pub.
portikus_backup_offsite_host_key: "ssh-ed25519 AAAA... root@vault"
```

Run `sudo portikus setup`. It makes a dedicated SSH key in
`/etc/portikus/backup-offsite/` and prints a line starting
`restrict,command="rrsync -wo`; add that whole line to the target
account's `~/.ssh/authorized_keys`. Print it again at any time with
`sudo /usr/lib/portikus/backup/portikus-backup-offsite public-key`. The
server refuses to copy while its key could open a shell on the target.
Nothing is copied until the host key is set: a key learned on first
contact is not trusted. Optional settings:
`portikus_backup_offsite_port` (22) and
`portikus_backup_offsite_bwlimit_kib`, a speed limit in KiB per second
(10000; 0 for none).

Each set arrives in `incoming`. Copy the server's
`/usr/lib/portikus/backup/portikus-offsite-prune` to the target, for
example to `/usr/local/bin/`, and run it from the target account's
crontab (`crontab -e` as that account):

```
30 * * * * /usr/local/bin/portikus-offsite-prune /srv/portikus-sets 30
```

Each run moves finished sets from `incoming` into `/srv/portikus-sets`,
at most one a day (UTC): the first finished set of a day is kept, and a
later one from the same day is dropped within a day. It never replaces
a set already there, and removes a set only when it is more than 30
days old and newer sets moved in on 30 different days, by the target's
own clock. A set's name, which the server chooses, says how old it is;
it cannot make a batch of sets with false dates push out genuine copies
faster than one a day. The prune keeps one more file of its own,
`promoted`, beside `incoming`: each kept set and the time it moved in. Do
not edit it. Nothing else in the folder is touched.

If `incoming` grows past twice the disk of a typical kept set (at least
1 GiB) or past ten times its file count (at least 100,000), the next run
empties it and the warning reaches you by cron mail. A big set can take
longer than an hour to arrive, and its upload can stall or start late,
so the newest unfinished set is left alone until it is KEEP days old; a
run warns when it grows past four times a typical kept set. An
unfinished set dated more than a day ahead is dropped.
Until the first set is kept there is nothing to size a set by, so no
set in `incoming` is removed for size, only other files. That only limits
what sits in `incoming` between runs. **Set a filesystem quota on the
target account**, for both disk blocks and files (inodes). It is the
only real limit on a burst within the hour and on kept sets that keep
growing. With quotas enabled on the filesystem (the `quota` package and
the `usrquota` mount option), for example 200 GiB and 2 million files:

```
sudo setquota -u backups 200G 200G 2000000 2000000 /srv
```

Size it to hold KEEP sets plus a few spare. A run that adds a set warns
by cron mail when `quota` shows no disk or no file limit for the account
on that filesystem, or when the `quota` package is not installed. When
you update Portikus, copy `portikus-offsite-prune` to the target again,
since the copy there does not update itself (see "Upgrading the target's
prune script", below). Watch a server run with
`sudo systemctl start portikus-backup-offsite.service` and `sudo
journalctl -u portikus-backup-offsite.service`; a failed run sends an
alert when alerts are set up. To turn it off, set
`portikus_backup_offsite` to `""` and run setup again. The copies on
the target are the same set folders as above, so bring one back with
the `rsync` command in step 5 below.

**Checking the copy from the admin page.** The **Backups** tab shows an
**Off-site copy** row under Recovery readiness. It is read-only and has
three states:

- **Not set up**: `portikus_backup_offsite` is empty. The row points back
  here.
- **Last copy succeeded**: when it finished, the target's host name, and
  the newest set the target holds. Until the first push after setup, the
  row reads "Set up; no copy sent yet."
- **Last copy failed**: when it failed and the target's host name. The
  reason is not shown; read it with
  `sudo journalctl -u portikus-backup-offsite.service`.

Only the host name, the time and the set's name are reported, never the
account, folder, key or error text. A run that finds the newest set already
on the target records nothing, except that it clears a failure once the
copy is working again, so the row turns back to succeeded after the next
hourly run. Nothing on the page changes the setup.

### Upgrading the target's prune script

The copy of `portikus-offsite-prune` on the target does not update itself.
After a Portikus upgrade, copy the server's
`/usr/lib/portikus/backup/portikus-offsite-prune` over it on the target, the
same way you first installed it. Nothing else changes: the crontab line and
the arguments stay as they are.

A target that ran an older script has no `promoted` file yet. The first run
of the new script treats every set already there as having moved in that
day. For the next KEEP days the target therefore keeps more sets than usual
and removes none early, so allow up to KEEP extra sets of disk space, or
quota, for that time. After that it removes one old set a day as before.

## Rebuilding from an off-site backup

When the server is lost, or you move to a new one:

1. Rent a new server and install Debian 13, as at the top of this guide.
2. Add the package repository and run `apt install portikus`. Give the
   **same web address** as before (the sign-in accounts are tied to it).
   Follow setup to the end with `sudo portikus setup --follow`.
3. Sign in as the local administrator with the new one-time password
   (`sudo cat /etc/portikus/admin-password`) and choose a password.
4. Open **Admin**, then **Backups**, and choose **Upload backup key**. Pick
   the key file you saved. Setup made this server a key of its own, so
   the tab asks you to confirm replacing it. It has encrypted nothing you
   need yet, so confirm. If a backup is running, the upload waits: try
   again when it ends. The server keeps the key it replaced beside the new
   one, readable only by root, and never deletes it. Each backup the server
   makes encrypts only to the key installed when it starts, so one that
   follows an interrupted upload is never readable with the replaced key
   alone.
5. Copy the sets back onto the server, into
   `/var/backups/portikus/local/`:

   ```
   rsync -a --exclude REQUESTED --rsync-path="sudo rsync" ~/portikus-backups/2*Z you@portikus.example.edu:/var/backups/portikus/local/
   ```

   The `--exclude REQUESTED` keeps copied sets from counting toward the
   limit of 3 requested backups in 14 days. Name the set folders, as
   `2*Z` does, rather than `~/portikus-backups/` with a trailing slash:
   that form would also give `/var/backups/portikus/local` itself the
   owner and permissions of your copy folder.

   Within a minute the Backups tab lists them.
6. Pick the newest complete set, and first prove the key opens it. A
   restore starts by copying the whole set into a private folder beside it
   and works only from that copy, so the disk needs free space about the
   size of the set (every dump, volume and index it holds). If there is
   not enough, the restore stops and says how many MiB it needs, and
   nothing has changed. On ZFS, btrfs or XFS the copy shares blocks and
   uses little real space, but the check still counts the full size. Each
   copied file is deleted once it has been used. Only encrypted files go
   to that folder. The backup key's copy and the decrypted file lists are
   kept in memory, in a private folder under `/run`, and are removed when
   the restore ends, so a power failure mid-restore leaves no key or
   plain text on the disk.

   ```
   sudo portikus restore --check 20260924T023000Z
   ```

7. Restore it:

   ```
   sudo portikus restore 20260924T023000Z
   ```

   This replaces the new server's database with the backup's, including
   the sign-in accounts, and brings back every workspace's home. It works
   only on a server with no workspaces, projects or users besides the
   local administrator, so it can never overwrite a server in use. Every
   restored workspace is left stopped, and everyone signs in again. Your
   old administrator password works again; the new one-time password does
   not. Add `--start-check` to also start one restored workspace and check
   its files from inside it.
8. Check the **Users** tab, then tell the students their workspaces
   are back. They start them as usual.

**What a restore revokes.** Before any Portikus service starts, the
restore revokes every API key, and cancels every pending invitation,
password-reset and invitation email link, account-link request and
assistant approval in the restored data, as it already ends every session.
Nothing is deleted, so the audit trail stays readable. A backup made
before API keys existed restores the same way. The restore itself stays a
root step on the host, because it replaces the database while the API is
stopped; no API key or MCP client can run it. Afterwards, make a fresh
API key in the browser before an agent starts, with the second-factor
check the page asks for (docs/SPEC.md sections 5.3 and 24.9).

**The restore notice.** The first time an administrator opens
**Admin** after a restore, a notice at the top of every page says "Restored
from a backup of" the backup's date and time, and lists every staff account
(administrators and instructors) and every disabled account, as they are
now. Compare the lists with the old server's audit log since that date and
re-apply what is missing (see below). Choose **Dismiss** when you are done:
the notice goes away for every administrator, and the dismissal is recorded
in the audit log with who made it. It stays until someone dismisses it, and
a later restore raises a new one. An MCP client can read the same notice
with the `restore.notice` operation, using the fresh key made on the
restored server, because the restore revoked every older key. The notice
reads the lists from the server at that moment, so they are not out of date
(docs/SPEC.md section 24.9).

**Changes made after the backup.** They are not in the restored data. If
the old server still exists (a rollback or a move), read its audit log
since the backup's date to see what was changed: on its **Audit** tab, or
through the `audit.list` operation with a read-scope key made there. Then
re-apply the changes on the restored server: disable accounts, remove
roles and revoke invitations again. Do it by hand on the admin pages, or
ask an MCP client that uses a fresh key made on the restored server,
because those are operations a key can run. If the old server is lost,
those changes are lost with it. Review the API keys, the invitations and
the staff roles after any restore.

**Rolling back from a hypervisor backup.** Putting the whole server back
from a hypervisor backup (for example Proxmox Backup Server) is accepted and
needs no extra tool. It brings the database back exactly as it was: API keys
you revoked since then, old invitations and reset links, and roles you
removed all return, and Portikus's restore cleanup does not run. After such a
rollback, review the API keys, the invitations and the staff roles
(docs/SPEC.md section 24.9).

Docker data inside workspaces is not in a backup; students rebuild it by
running their projects again.

## Unattended installs

For a scripted rebuild, give every answer in advance with a preseed file,
so the install asks nothing. The file
`/usr/share/doc/portikus/preseed.example`, installed with the package,
lists every question, the key it writes and an example answer. Before the
package is installed, use the same file from the Portikus repository on
GitHub, `packaging/debian/preseed.example`. Copy it to the server as
`preseed.txt`, keep the
lines that apply, fill them in, and then:

```
sudo debconf-set-selections preseed.txt
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y portikus
sudo portikus setup --follow
```

The preseed holds secrets in plain text. Portikus removes them from its
answer store once written, but delete your `preseed.txt` yourself. Setup
starts only when every answer it needs is there; for a disk that includes
`portikus/storage_confirm` set to `true`.

The certificate keys in the preseed decide the certificate until the
local administrator is made. Leaving them out gives Portikus's own
certificate authority, for a private network only. A Let's Encrypt
preseed, with an ACME email and a Cloudflare API token, starts the site
on Let's Encrypt through Cloudflare's DNS. Certificate files named in the
preseed are used as they are. With either, the administrator's one-time
password appears only once the site serves that certificate ("First
sign-in"). From then on the Certificate tab owns the certificate.

## Behind a Cloudflare Tunnel

This layout has no public address on the server. Browsers reach
Cloudflare, Cloudflare sends the request down a tunnel that `cloudflared`
(Cloudflare's connector program) opened outward, and `cloudflared`
connects to the server on port 443. It was rehearsed with a stand-in
connector, and measured on a real tunnel in the Kitestring lab
(docs/deployments/kitestring-lab-reply.md). The example uses these names:

| Name | What |
|---|---|
| `portikus.kitestringlabs.org` | The site (the web address) |
| `*.kitestringlabs.dev` | Student previews: the preview domain is `kitestringlabs.dev` |
| `10.20.20.10` | The machine that runs `cloudflared` |
| `10.20.30.30` | The Portikus server |

The preview domain is a registrable domain of its own, a different site
from the web address. That is the layout with the strongest separation
between student pages and Portikus (docs/BROWSER-HANDLING.md, section 7.2).
A bare registrable domain works as the suffix: previews are named
`alice-5173.kitestringlabs.dev`. A subdomain of the web address also works
(`preview.portikus.example.edu`, the default); it just does not isolate as
well.
Point every name under the preview domain at this server and serve
nothing else there, and serve nothing else on the preview domain itself
(`kitestringlabs.dev` as well as every name under it): Portikus keeps the
cookies a student's server sets on their own preview host only for the
names it serves. It cannot stop script on a student's page from setting a
cookie for the whole preview domain; that is a remaining risk, the more
so the more people browse previews (docs/BROWSER-HANDLING.md, sections 7.4
and 16.2).

An internet-facing install should keep previews on a registrable domain
separate from the web address, used for nothing else, as in this example.
The Public Suffix List is not available for preview domains. `sudo portikus
setup` prints a warning, and carries on, when the preview domain is the web
address, sits below it, or shares its last two labels with it. When the
preview domain is separate, Portikus clears the preview domain's cookies in a
helper's browser before an instructor opens a different student's preview, so
a helper switching students loses the previous student's preview session,
including any sign-in inside that student's app, and two students' previews
cannot stay open side by side in one browser (docs/SPEC.md section 24.3).

### What to set up at Cloudflare

- **DNS.** Both names proxied (orange cloud) to the tunnel. Cloudflare's
  free certificate covers both, because each is one level below its zone.
- **Tunnel routes.** Both names go to `https://<server address>:443`, with
  the request's own host name sent as the server name (`matchSNItoHost`)
  and the server's certificate verified. Portikus therefore still needs
  real certificates, from Let's Encrypt through Cloudflare DNS, below.
- **Caching.** Add Cache Rules that bypass the cache on both zones.
  Cloudflare caches `.js`, `.css` and images by default. Portikus marks
  its authenticated answers and previews as private as a second guard
  (see the reply for what each response sends), but do not rely on it alone.
  A Caddy test pins that rule, and the smoke test requests a signed-in page
  (`/auth/me`) and a preview `.js` file twice each through the public address
  and fails if Cloudflare answers either from its cache
  (`cf-cache-status: HIT`) (docs/SPEC.md section 24.10).
- **Keep query strings out of logs.** A preview ticket travels in the address of
  the first request, so it must not reach any log. Do not turn on request
  logging at the tunnel or at Cloudflare (for example Logpush or
  `cloudflared`'s access logs) that records full addresses with their query
  strings on the preview domain, or keep the query string out of what it
  records.
- **Turn off Web Analytics** on both zones, in particular its automatic
  setup. It injects a script into every page Cloudflare serves, including
  student preview pages, where it would be third-party code running in
  a student's session. Portikus's Content Security Policy blocks it on the
  site, so there it only fills browser consoles with errors.
- **Set the minimum TLS version to 1.2** on both zones (SSL/TLS, Edge
  Certificates), so a browser cannot connect to Cloudflare with an older,
  weaker version.
- **No Cloudflare Access** on either name: it blocks LTI launches and
  API-key clients. Leave bot-blocking features off on the preview domain.
- **Firewall.** Answer Yes to `portikus/tunnel` (asked at medium
  priority; `portikus portikus/tunnel boolean true` in a preseed). The
  firewall then accepts HTTPS only from the addresses in `trusted_proxies`,
  so the `cloudflared` machine is the only source that reaches the site,
  and it keeps port 80 closed, because certificates come through DNS and
  plain HTTP is never involved. Setup refuses this answer when
  `trusted_proxies` is empty. Caddy refuses a request from a connector
  unless it carries exactly one valid `CF-Connecting-IP`, and ignores the
  header from any other source (docs/SPEC.md section 24.10). SSH is the
  same as for any install: key-only, with limits on tries and on new
  connections.

### Optional: edge rules at Cloudflare

Portikus already limits sign-in per address and per account, and limits
every request that needs no session to 600 a minute per address
(docs/SPEC.md section 24.13). Those limits are what protect accounts.
Rules at Cloudflare add one thing: a flood of sign-in traffic stops at
Cloudflare instead of filling the tunnel and the server's uplink. They
are optional, and they only apply to installs behind Cloudflare; a
server on a direct public address relies on Portikus's own limits.

Keep the rules to the routes anyone can reach before signing in, on the
web address only:

| Route | What it is |
|---|---|
| `/auth/*` | Sign-in start, sign-out and password reset |
| `/dex/*` | The sign-in service's pages and its password form |
| `/lti/login`, `/lti/launch` | The LMS launch |

Do not put a web application firewall rule set, such as the OWASP Core
Rule Set, in front of the rest of the site. Students' files, chats and
terminals carry source code, SQL and shell commands, which those rules
take for attacks, so students would have saves and commands blocked.
Leave the preview domain out entirely: it serves whatever students
build.

Use **Block** as the action, never a challenge (Managed
Challenge, JS Challenge, Bot Fight Mode or "I'm Under Attack" mode). The
LMS launch is a form posted from the LMS's own page, and API-key and MCP
clients are programs, so none of them can answer a challenge.

Cloudflare's Free plan is enough for this section, apart from the
optional managed rules in step 2. The plan limits below are from
Cloudflare's WAF documentation as of January 2027.

1. **Rate limit on password attempts (every plan).** Add one
   rate-limiting rule (Security, WAF, Rate limiting rules). The Free
   plan allows one rule, counts by IP address only, counts over 10
   seconds, blocks for 10 seconds, and lets the rule look at the path
   only, not the host name or the method. This expression works on
   every plan:

   ```
   starts_with(http.request.uri.path, "/dex/auth/local/login") or
   starts_with(http.request.uri.path, "/dex/auth/ldap/login") or
   starts_with(http.request.uri.path, "/auth/password-reset")
   ```

   Set it to allow 100 requests in 10 seconds and to block for 10
   seconds. The threshold is this loose on purpose. A school network
   often sends a whole lab through one address, so a class signing in
   at the start of a session looks like one busy client. Because the
   Free plan cannot match on the method, the count also includes the
   page loads of the sign-in form, about two or three requests for each
   sign-in. Portikus's own limits still stop password guessing: 30
   password attempts per address in 10 minutes and 10 failures per
   account. They also catch spellings of the path that Cloudflare does
   not match. The rule covers the whole zone of the web address. When
   the preview domain is a zone of its own, as in this example, previews
   are not counted. On Pro and above, add
   `http.host eq "portikus.kitestringlabs.org" and (...)` around the
   expression to limit it to the site.

2. **Managed rules (Pro plan and above).** The Cloudflare Managed
   Ruleset is not on the Free plan. On Pro and above, deploy it
   (Security, WAF, Managed rules) with a custom filter instead of all
   incoming requests:

   ```
   http.host eq "portikus.kitestringlabs.org" and (
     starts_with(http.request.uri.path, "/auth/") or
     starts_with(http.request.uri.path, "/dex/") or
     http.request.uri.path in {"/lti/login" "/lti/launch"})
   ```

   Leave the OWASP Core Ruleset off. Every plan, the Free plan included,
   also has Cloudflare's smaller Free Managed Ruleset. Cloudflare's
   documentation does not say whether it is turned on by itself or
   whether a Free zone can turn off single rules in it.

3. **Watch the first week.** The Log action, which records a match
   without blocking it, is available for custom rules only on
   Enterprise plans. Check Security, Events during the first week of
   use instead. If anything a real user sent was blocked, narrow the
   rule that blocked it or turn that rule off.

After any change here, check from a browser outside the school network
that these still work: a password sign-in, a single sign-on sign-in, a
launch from the LMS, opening a terminal and opening a preview.

### Before you install: the backup disk

There is no setting for where backups go: they always go to
`/var/backups/portikus/local` (see "Backups: copying them off the
server"). To keep them on a disk of their own, make a filesystem on that
disk and mount it there **before** you install, naming the disk by its ID.
Letters such as `/dev/sdb` can change from one boot to the next; paths
under `/dev/disk/by-id/` do not. Check which disk is which with
`ls -l /dev/disk/by-id/`, and check that the disk is empty, because
`mkfs` erases it:

```
sudo mkfs.ext4 /dev/disk/by-id/scsi-0QEMU_QEMU_HARDDISK_drive-scsi2
sudo mkdir -p /var/backups/portikus/local
echo '/dev/disk/by-id/scsi-0QEMU_QEMU_HARDDISK_drive-scsi2 /var/backups/portikus/local ext4 defaults 0 2' | sudo tee -a /etc/fstab
sudo systemctl daemon-reload
sudo mount /var/backups/portikus/local
findmnt /var/backups/portikus/local
```

Use your own disk's path in place of the example. Setup then makes the
backup folders on the mounted disk. A disk that is on the same storage as
the student files protects against mistakes and the loss of the server,
not against losing that storage (docs/CAPACITY.md, "Backups on a local
disk"). The student-files disk is named in the install answers in the same
way, by its ID, below.

### Answers for this layout

The questions about the preview domain, the trusted addresses, the tunnel
answer and the second Cloudflare token are asked at debconf's medium priority, and a
plain `apt install portikus` only shows high-priority ones. Set them in a
preseed file (see "Unattended installs"), or run
`sudo dpkg-reconfigure portikus`, which shows them. For this layout:

```
portikus portikus/public_host string portikus.kitestringlabs.org
portikus portikus/preview_suffix string kitestringlabs.dev
portikus portikus/trusted_proxies string 10.20.20.10/32
portikus portikus/tunnel boolean true
portikus portikus/admin_email string admin@portikus.kitestringlabs.org
portikus portikus/tls select letsencrypt
portikus portikus/acme_email string you@example.edu
portikus portikus/cloudflare_api_token password REPLACE-WITH-CLOUDFLARE-TOKEN
portikus portikus/provider select dex
portikus portikus/storage select /dev/disk/by-id/scsi-0QEMU_QEMU_HARDDISK_drive-scsi1
portikus portikus/storage_confirm boolean true
```

Then install as under "Unattended installs", and delete the preseed file.
The install took about 13 minutes on a server with 16 cores, inside the
fifteen setup can take.

- **Certificates.** Let's Encrypt proves the names through DNS records at
  Cloudflare, so nothing needs to reach the server from the internet. One
  API token with "Edit zone DNS" and "Zone Read" on **both** zones works.
  If the preview domain is in a different Cloudflare account, leave the
  token above for the web address, and add one more line for the preview
  domain's own token:
  `portikus portikus/cloudflare_preview_api_token password REPLACE-WITH-PREVIEW-ZONE-TOKEN`.
  After the administrator exists, the **Certificate** page of the admin
  screen owns the tokens. `dpkg-reconfigure portikus` no longer changes
  them (see "Once the administrator exists" above). To move the preview
  domain to another account later, change the preview token there.
- **Signing in.** The administrator signs in with the email address given
  above, not with a username. The one-time password is in
  `/etc/portikus/admin-password` once the site serves its certificate.
- **Real visitor addresses.** `trusted_proxies` makes Caddy (the web
  server) take each visitor's address from the `CF-Connecting-IP` header
  that Cloudflare sets, but only on connections from the listed networks.
  The header from any other source is ignored. Caddy's log, the audit log,
  sign-in records and the rate limits then see the visitor, not
  `cloudflared`. Give it networks with a prefix length, separated by
  spaces. Leave it blank when browsers connect to the server directly.

**Warning: list only addresses that nobody else can send from.** A listed
address is exempt from the firewall's limit of 8192 open web connections
per address (every visitor would otherwise share one limit), and its
`CF-Connecting-IP` is believed without question. Anyone who can send from a
listed address can claim to be any visitor and skip the connection limit.
Use the single address of the connector (`/32`), on a network that only
you control. Do not list a whole office or campus network, and do not list
`0.0.0.0/0` or `::/0` (the install screen refuses them). The API's per-address rate
limits, which use the real address, are what limits one visitor.

### Known limits of this layout

- A preview opened inside the Portikus page needs a cookie that Safari
  refuses on a different site. The preview opens in its own tab instead.
- Inside a learning system's frame, Portikus shows "Open Portikus in a new
  tab", and that tab completes the LTI launch. Portikus does not run
  inside a frame.
- No page on the web address's registrable domain (`kitestringlabs.org`)
  may be controlled by anyone you do not trust: previews framed by such a
  page would receive the preview cookie. Keep untrusted pages on the
  preview domain.

## Changing your answers

```
sudo dpkg-reconfigure portikus
```

This shows the screens again with your current answers filled in. For a
secret, leave it blank to keep the stored one. Saying Yes on the summary
saves and starts setup again, which changes only what differs.

The answers live in `/etc/portikus/portikus.yaml` (secrets in
`/etc/portikus/secrets.yaml`). You may edit the file by hand; a hand edit
wins over the remembered answer the next time you reconfigure, though
comments in it are not kept. If a file holds only a `{}` line, replace
that line with your keys rather than adding them below it. After a hand edit, apply it with:

```
sudo portikus setup
```

This runs setup in the foreground and is safe to run at any time.

A few settings have no screen and are set only in this file. One is
`portikus_public_port`, the port browsers use, which is 443 unless you
add, for example, `portikus_public_port: 8443` for a server whose port
443 belongs to another service. Browsers then need the port in the
address, such as `https://portikus.example.edu:8443`. To set it before
the first setup runs, write the line to `/etc/portikus/portikus.yaml`
before `apt install portikus`.

Some of these answers can also be changed later from the administration
pages: the sign-in provider on **Sign-in** and the host name and port on
**Site address**. Each starts as a trial that Portikus puts back unless you
keep it (see ADMIN-GUIDE.md). LDAP is still set only here.

**After people have signed in.** Neither `dpkg-reconfigure portikus` nor
`sudo portikus setup` after a hand edit of `portikus.yaml` will change the
sign-in provider, the OIDC issuer, the Entra tenant, or the LDAP server or
"Where people are", while the accounts made under the old one are not
carried over to the new one. Setup cannot tell whether the new provider's
people are the same people, so it would risk giving someone else's account
to a newcomer. It saves nothing, says why and stops. If it cannot read the
accounts, for example because PostgreSQL is down, it refuses a change of
this kind too. A reinstall that lost `/etc/portikus/portikus.yaml` but
kept the database is checked the same way: setup compares the new
provider with the accounts the database holds, and refuses if any are
bound to a different one. Only a first install, with no database yet,
passes.

Make the change on the **Sign-in** tab of the admin page instead. It tries
the new provider first, and keeping it with **These are the same people**
carries the accounts over. The tab does not take LDAP settings, so a move
from LDAP to another provider goes through it. For a new LDAP server or
user base DN, use **Moving to a new directory?** on the same tab to carry
the accounts over, then run `sudo portikus setup` right after; LDAP
sign-in is refused in between (OPERATIONS.md, "LDAP and Active
Directory"). The other way out is to remove the old accounts first, with
**Remove user…** on **Users**, which works for single sign-on and LDAP
accounts as well as Portikus passwords. A first install, a server where
nobody has signed in, an unchanged provider and every other answer are not
affected.

**Replacing the generated secrets.** Setup makes five secrets for itself:
the session secret, the controller token, the Dex client secret, the LTI
tool key and the registry events token. After a leak, or as routine care,
`sudo portikus rotate-secrets` with no names lists them and what each
costs, and `sudo portikus rotate-secrets session.secret controller.token`
(any names from the list) replaces those and runs setup to restart what
reads them. If setup fails or the command is interrupted, the old secrets
go back and setup runs again. A new session secret ends every session,
yours included, and a new LTI tool key means each learning system must
re-read the key set before launches work again. `second-factor.key` is
never rotated: it seals every second factor and the AI and coding-agent
keys. The incident steps are in OPERATIONS.md, "Responding to a security
incident".

## Upgrades

```
tmux
sudo apt update
sudo apt install --only-upgrade portikus
```

Setup holds the Incus packages (`incus`, `incus-base` and `incus-client`),
so a general `sudo apt upgrade` leaves Incus where it is. Upgrade Incus
only through "Upgrading Incus" in docs/OPERATIONS.md, which rehearses it
first and keeps a way back.

Run upgrades inside `tmux`, above all from the admin page's root shell:
an upgrade restarts the API, which ends every root shell, and dpkg would
be cut off midway without it.

**Upgrading from an older release.** Alert webhooks must be https URLs
on port 443. Older releases accepted other ports. An upgrade moves your
alert settings into `/etc/portikus/notify.json` before the services
restart. An upgrade that finds a webhook on another
port completes, but warns that alerts are off. Setup then stops until
you correct or remove `portikus_alert_webhook_url` in
`/etc/portikus/secrets.yaml` and run `sudo portikus setup`. The upgrade
also turns the root shell on; see "Alerts" and "The root shell" above.

A destructive-scope API key now expires within 30 days. An upgrade gives
each existing destructive key that never expired, or had a 90-day period,
an expiry 30 days after the upgrade and a 30-day period from then on. Its
owner renews it while signed in, as for any key. Read and write keys keep
their periods.

This release also changes the built-in AI and outbound requests:

- The API and worker refuse to start in production without
  `OUTBOUND_PROXY_URL`. Setup writes it to `/etc/portikus/api.env` and
  `worker.env`; on a hand-edited install, check with
  `grep OUTBOUND /etc/portikus/*.env` before upgrading.
- Migration 0078 expires every assistant approval card still waiting, so
  an administrator asks the assistant again.
- The AI's base address must be `https` on port 443. A saved address on
  another port shows the AI as incomplete until it is saved again, and
  changing the address clears the saved key.
- `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` in `api.env` are ignored in
  production, and the API logs a warning at start when one is set. Remove
  them; students sign in to Claude or Codex with their own accounts.
- A read-scope API key can no longer call `refresh_processes`; it needs a
  write key.

An upgrade installs the new Portikus release, restarts its services, and
starts setup again in the background, so any change a release makes to the
server is applied too. Follow it with `sudo portikus setup --follow`.

Running workspaces pick up the new release on their own. When the
workspace controller restarts after the upgrade, it restarts the
workspace agent (the small service inside each workspace that the browser
talks to) in every running workspace whose agent is older than the
upgrade. Open terminals and the programs in them keep running, and the
student's page reconnects and shows "Portikus was updated. Your
terminals are still running." Workspaces on an image older than
2026.09.11 are skipped, because restarting their agent would close their
terminals. They keep the old agent until they are next stopped and
started, and each one is named in the controller's log:
`sudo journalctl -u portikus-controller | grep "old workspace agent"`.

**Rolling back.** Installing an older release with `sudo apt install
--allow-downgrades portikus=<version>` does not undo database changes. A
release older than a database migration that has already run leaves the
API stopped, with the error "corrupted migrations: previously executed
migration … is missing". Roll forward again, or restore a backup taken
before the upgrade.

## Removing Portikus

`sudo apt remove portikus` stops Portikus's services and keeps your data and
configuration. `sudo apt purge portikus` also deletes `/etc/portikus`, the
unit files setup wrote, and the helpers setup put under `/usr/local`. It
also deletes `/etc/portikus-dex`, which holds Dex's configuration with the
upstream client secret or LDAP bind password, and the Google
service-account key; `apt remove` keeps that folder. Deleting the files
does not revoke those credentials. Before you retire a server or hand it
to someone else, revoke them at the identity provider: the client secret,
the LDAP bind account and the Google service-account key. Purge
stops and disables Squid and Caddy, because setup configured them for Portikus.
Purge leaves `/etc/squid/squid.conf` as setup wrote it, and that file
still includes `/etc/portikus`, so Squid would fail to start. To use Squid
for something else, delete the file, get Debian's own back, and start Squid:

```
sudo rm /etc/squid/squid.conf
sudo apt-get install --reinstall -o Dpkg::Options::=--force-confmiss squid
sudo systemctl enable --now squid
```

The file must be deleted first: a plain reinstall keeps a changed
configuration file, and `--force-confmiss` restores only a missing one.
These commands were checked on Debian 13.

Caddy comes from a downloaded .deb that apt cannot download again, so it cannot
restore Caddy's original Caddyfile. To use Caddy for something else after a
purge, write your own /etc/caddy/Caddyfile, then run
`sudo systemctl enable --now caddy`.

## Troubleshooting

- **Is it running?** `sudo portikus status` prints the package version and
  whether setup and each Portikus service is active. `sudo portikus
  versions` lists the running version of each component and exits 1 when
  one cannot be read or a service still runs an older version than the one
  installed (docs/OPERATIONS.md, "Component versions").
- **Setup failed.** Read the log with `sudo portikus setup --follow` (or
  `sudo journalctl -u portikus-setup.service` to page through it). The
  failed task is marked `fatal:` and says why. Fix the cause, then run
  `sudo portikus setup` to try again in the foreground; it carries on from
  where things stand.
- **Setup did not start because of storage.** If you picked a disk and
  answered No to "Erase ...?", setup will not touch the disk. Run
  `sudo dpkg-reconfigure portikus` and answer Yes, or choose another
  storage option.
- **Certificate failures.** The Certificate tab shows the last error and
  what was checked. Check both DNS records point at the server
  (`host portikus.example.edu` and `host test.preview.portikus.example.edu`)
  and that the DNS provider's token can edit that zone. Let's Encrypt
  limits repeated failures, so fix the cause before retrying many times.
  Caddy's own log is in `sudo journalctl -u caddy`. A site that no
  browser can reach any more is recovered with
  `sudo portikus reset-certificate` (docs/OPERATIONS.md, "The site
  certificate").
- **Setup waits at the start.** Setup waits up to fifteen minutes for
  another apt or dpkg run to finish. Let it finish.
- **Downloads fail.** Check the server reaches the sites listed under
  "Setup".

## If the signing key is ever compromised

The key that signs the repository does not expire. If it were ever stolen,
the project would publish a revocation (the project holds an offline
revocation certificate for this key) and a new key, and announce both on
the project's GitHub page. Until you have imported the new key, apt
refuses updates signed by anyone else, which is the point. When a new key
is announced, fetch it over the same address as above, check its new
fingerprint against the announcement, and run `sudo apt update`. Do not
trust a new key that has not been announced on the project's GitHub page.
Do not rely on an upgrade to bring the new key either. The package writes
its own copy of the key file on every upgrade, and a package signed with a
stolen key could write any key there. Only a key whose fingerprint you
checked against the announcement is safe.

The project moves to a new key by publishing a fresh repository that holds
only the newest release, signed with the new key. After that, apt can
install that release and later ones, but not an older version.

## Example: an OVH dedicated server

One way to get a server: these steps follow OVH's control panel for an
Eco dedicated server, which docs/HOSTING.md recommends. Other providers
differ. The menu names were not checked against a live OVH account; if one
differs, look on the server's page for the action that installs or
reinstalls the operating system.

1. Order the SYS-GAME-2 (docs/HOSTING.md, "Recommendation"). Pick the US
   data centre (Vint Hill, Virginia) if your students are in the US.
2. When the server is delivered, open it in the OVH control panel and
   choose **Install** (or **Reinstall**) to pick an operating system.
3. Choose the **Debian 13** template.
4. Choose how the two NVMe disks are used. You have two good choices:
   - **Keep the second disk out.** Use custom partitioning so Debian is
     installed on the first disk only, with no software RAID (disk
     mirroring), and leave the second disk completely empty: no
     partitions. Portikus then uses the second disk whole, which is the
     fastest option.
   - **Accept OVH's default**, which mirrors both disks (RAID 1) so the
     system survives one disk failing. Portikus then keeps student files
     in a file on the main disk, which is slower and shares space with the
     system.

   On the install screen "Where to keep student files", choose the second
   disk (usually `/dev/nvme1n1`) in the first case and the file in the
   second.

   The trade-off: keeping the second disk out gives students the fastest
   storage and the whole disk, but a failure of the first disk takes the
   system down. The default mirror protects the system and student files
   against one disk failing, at the cost of slower student storage and
   half the total space.
5. Add your SSH public key when the installer asks for one, and start the
   installation. OVH emails you when it is done.
6. Sign in over SSH as the user OVH names in that email (often `debian`),
   and check the release:

   ```
   cat /etc/debian_version
   ```

   It should start with `13`.

If OVH's installer does not offer Debian 13, install Debian 12 and upgrade
it to 13 by following the Debian 13 release notes ("Upgrades from Debian 12
(bookworm)"). Portikus has not been tried on a server upgraded this way
(see "Before you install Debian").
