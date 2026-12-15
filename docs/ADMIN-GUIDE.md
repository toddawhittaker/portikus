# Administrator guide

This guide is for administrators: the people who run Portikus for a course
or a department. It covers the tasks that come up during a term.
Instructors have their own guide, [INSTRUCTOR-GUIDE.md](INSTRUCTOR-GUIDE.md),
for the Course page, the students' interface and live help. Installing the
platform is in [INSTALL.md](INSTALL.md), and upgrading and running the
server is in [OPERATIONS.md](OPERATIONS.md).

Portikus has the same help built in. Each administration tab starts with a
short **About** note. You can fold it away, and this browser remembers
that. The note's **More in Help** link opens the matching topic of
**For administrators**, the administrator help, in a new tab. It sits under
the administration tabs at `/admin/help`, and only administrators can open
it. **Help** in the menu under your name opens it too while you are on an
administration tab; anywhere else it opens **Using your workspace**, the
help students and instructors see. Each of the two pages links to the
other. A
small **?** button beside a label explains that one item in a sentence or
two; press Escape to close it.

![The explanation behind the ? button beside the Account heading on the Users tab, which covers the Stale, Linked, Throttled, Held and High memory marks](images/admin-intro-toggletip.png)

## Find a person and their workspace

You land on **Administration** when you sign in. From your own workspace,
open it from the menu under your name. The **Users** tab lists everyone who
has signed in. Search by name, email, username or workspace label, and
choose a name to open its panel. The panel shows the workspace's state and
storage, and every action for it.

![The Users tab with a student's panel open: the workspace is running but throttled](images/admin-users.png)

The tab shows 50 people at a time. Search, the filters and the sort cover
everyone, not just the page you see, and a line above the table says, for
example, "Showing 50 of 312". **Next** and **Previous** change page.
Choosing a filter or typing a search goes back to the first page. Bulk
actions apply only to the rows you ticked on the page you are on.

### What each workspace is using

Three columns show how much each student's workspace is using. Sort by
any of them to find who is using the most.

- **CPU** is the percent of the workspace's CPU limit in use, so 100% means
  every CPU it may use. A trace under 1% shows as "<1%".
- **Network** is the download and the upload, each in Mbit/s, such as "12.4
  down, 0.8 up". Sorting adds the two together. Hover over the figure, or
  focus it with the keyboard, to see the caps the workspace is held to.
- **Storage** is the disk the student's volumes hold, with the Docker share in
  brackets, such as "4.2 GiB (Docker 3.1)". The hover splits it into Root,
  Home, Docker and Recovery.

The **Usage window** box above the table chooses how far back CPU and
Network are averaged: the last 1, 5 or 15 minutes. It starts at 5 minutes,
and the CPU and Network headers say which window is showing ("CPU, 5 min").
Hovering over a figure shows all three windows. A figure averaged over less
than its window, because the workspace started or restarted inside it, is
marked "Shorter window". A dash means the workspace is not running, or
Portikus has not measured it yet. A screen reader is told when the window
changes. On a narrow screen the three columns are hidden, and a sort on one
of them goes back to **Account**.

Storage is counted in disk blocks of the storage pool, which is what fills
the server's disk, not in file sizes, so it can differ a little from the
sizes the student's Monitor shows. It counts stopped workspaces too. Part of
the space is shared with the workspace image and with recovery snapshots, so
the totals of all students can add up to more than the pool really uses.
The pool's own use is on **Health**. The figure is refreshed about once a
minute.

Only administrators see these figures. A student sees their own limits and
any slowdown, not the columns.

## Find a setting

The **Search settings** box in the header finds a tab or a section
by its name, or by what it does: type `smtp` or `mail` for **Email and
alerts**, `idle` for **When workspaces stop**, or `incident` for **Incident
controls**. Press `/` to go to the box while the keyboard is on the page or its
list of tabs, outside a text field, a dialog or a menu; the
arrow keys to move through the results, and Enter to open one. The tab
opens and the keyboard lands on the section, so a screen reader reads its
heading. Escape clears the box, and the next Escape takes you back to where
you were. The box searches only the names of the administration pages, in
your browser, never people, logs or anything else on the site.

## Inviting people

Nobody can sign up on their own. There are three ways to add people, all
on **Users**:

- **Invite…** invites someone before their first sign-in, with the role you
  choose. That sign-in creates their account. Until then they are listed at
  the end of the table as **Invited**, and **Revoke…** takes the invitation
  back.
- **Add user…** creates an account with a Portikus password. The first
  password is shown once; give it to the person privately, and they choose
  their own when they first sign in.
- **Import from CSV…** adds many people at once (below).

How an invitation is matched to a first sign-in depends on the sign-in
provider. Most providers must send a verified email that matches the
invitation. Microsoft Entra ID does not verify email, so Portikus matches
only the user principal name (the name a person signs in to Microsoft
with): put it in **Sign-in name**, or leave that empty to match the email.
LDAP (a directory service many campuses use) matches either the username
or the email.

### Import from a CSV file

**Download a sample file** shows the columns: name, email, username, role
and kind, one row per person, at most 500 rows. Kind **invite** invites the
person; kind **password** adds an account with a Portikus password. Role is
student or instructor; add administrators one at a time. Portikus checks
the file and marks each row **Ready**, **Invalid** or **Already exists**,
and adds nothing until you confirm. Then **Download passwords** gives the
one-time passwords, once only. Give each person theirs privately.

### Emailed links

With **Account email** turned on under **Settings** and a mail server set
under **Email and alerts**, Portikus can email people instead of you
handing out passwords. While account email is off, nothing below sends
mail.

- **Add user…** offers "Email them a link to choose their password". Tick
  it and no password is shown: the person gets a link that works once and
  lasts 7 days. If the email cannot be sent, the dialog shows a password to
  give them instead.
- **Invite…** offers "Email the invitation". The message tells the person
  to sign in to Portikus with that address; it carries no link to click
  through. A waiting invitation has **Resend** in its row.
- **Import from CSV…** offers "Email each person". Password rows get a link
  and invite rows get their invitation, so there are no passwords to
  download.
- **Send reset link…** in a Portikus password account's panel emails a link
  that works once and lasts 30 minutes. Their password stays the same until
  they use it.

At most five of these emails go to one account in an hour, so a slip
cannot flood a mailbox. The Dex sign-in page always shows a "Forgot your
password?" link; a reset works only for Portikus password accounts, and
only while account email is on. (Dex is the sign-in service built into
Portikus.)

### Changing an email or username

**Edit email or username…** in a Portikus password account's panel changes
either one and keeps the same account and workspace.

- A new username takes effect at once and keeps their password.
- A new email signs them out everywhere and replaces their password. With
  account email on, the new address gets a link to choose one, and the old
  address gets a notice that the email changed. With it off, the dialog
  shows a new password once to give them privately.

You cannot edit your own account here. The install administrator's account
is never emailed a link or edited by another administrator; recover it on
the server with `portikus reset-admin`. The audit log records which fields
changed, never the addresses.

## Removing accounts and ending sessions

**Remove user…** is last in a person's menu on **Users**. It works for
Portikus password accounts and for single sign-on and LDAP accounts (not
for course accounts, which have no directory identity). Type the person's
name to confirm. The account is disabled for good: its sessions and
previews end, its API keys are revoked, and it can never be enabled again.
The workspace stays; archive it from the same menu when it is no longer
needed. You cannot remove yourself, the last administrator or the install
administrator. A removed single sign-on or LDAP account's sign-in ID can
never come back, even from a new directory. Use it when someone else now
holds a sign-in ID, or when you must move to a new directory with
different people (see "Sign-in", below).

**End every session…**, in the **Users** toolbar, signs everyone out at
once, you excepted, and closes every preview. Open terminals and workspace
connections close within seconds. If you sign in with a Portikus password,
it asks for your second-factor code every time; single sign-on accounts are
not asked by Portikus (see "Your own second factor", below). Accounts, workspaces and API keys are kept; revoke keys on the **API
keys** tab. A single sign-on provider may sign people straight back in, so
pair it with **Open Portikus to staff only** (see "Site settings") or
disable the accounts. The steps for a whole incident are in OPERATIONS.md,
"Responding to a security incident".

## When a student says their workspace is broken

1. Open their panel. If it shows **Error**, read the message.
   **Re-provision** creates the workspace again and keeps their home folder.
2. If it is **Throttled**, it used a lot of CPU for a long time, and if it
   is **Throttled (network)**, it kept its upload or download busy for a
   long time. **Lift throttle** gives full speed back; a workspace slowed
   both ways has **Lift CPU throttle** and **Lift network throttle**.
3. If Docker is stuck or full, **Reset Docker** deletes every Docker image,
   container and volume in the workspace. Projects and home stay.
4. **Rebuild workspace** recreates the workspace from the current image.
   Projects and home stay, and Docker data too unless you untick it.
   Packages installed with `sudo apt` do not.

## Storage and limits

**Edit quotas** grows the home or Docker allocation. Sizes can only grow.
**Edit limits** sets the most CPU, memory, processes, upload and download
one workspace may use; a blank field uses the site value, which is set
under **Workspace limits** on **Settings** (below).

**Upload** and **Download** are separate, in megabits a second. Upload is
what the workspace sends, and download is what it receives, so 20 for
Upload and 100 for Download means up to 20 out and 100 in. Each limits
everything that crosses the workspace's network connection, including cached Docker
pulls from Portikus's own cache and a preview the student shares, which
counts against upload. A blank field uses the site's value, 10 up and 200
down unless you changed it. The **Network** column on the Users tab shows
the speeds in use, and a student's Monitor shows them as "Network: up to U
Mbit/s up, D Mbit/s down". A change takes effect within a few seconds. A
workspace the network guard has slowed is held to the lower of its cap and
the slowed speed, in the direction that was slowed.

Where an old workspace had one value for both directions, it now has that
value for each.

**CPUs** and **Memory** must fit the server: Portikus refuses more CPUs or
memory than the server has, and says so beside the box.

## Processes

A running workspace's panel lists its processes on the **Activity** tab,
under **Processes**; **Refresh** reads them. **Stop** asks a process to
finish. If it does not, the dialog offers **Force stop**, which ends it at
once with no chance to clean up. The student is told that an administrator
stopped a process.

Portikus decides what is protected, and whether a process has exited, from
what the host sees, never from what the workspace says about itself. System
processes and Portikus's own cannot be stopped here; the row says
**Protected**, and **Stop** for the whole workspace is the way. A stop may
take up to about 19 seconds to be answered. A stop that could not be
carried out is audited too.

## The resource guard

Portikus slows a workspace that keeps its CPUs busy for a long time, and
flags one that uses a lot of memory. A memory flag slows nothing. Set the
thresholds under **Resource guard** on **Settings**, and change them for one
workspace with **Guard settings** in its panel. Throttled and flagged
workspaces are listed on **Health**.

The section has these fields, saved with **Save resource guard**. Use is
averaged over the measuring period, so a short burst such as a build barely
counts.

| Field | What it does | Default and range |
|---|---|---|
| **Measuring period** | CPU and memory use are averaged over this period before any rule acts. | 30 minutes; 5 to 240 |
| **Heavy CPU use** | Average CPU use, as a share of the workspace's CPUs, that counts as heavy. A workspace above it for the whole measuring period is slowed. 100 turns slowing off. | 80%; 1 to 100 |
| **Speed while slowed** | The share of its CPUs a slowed workspace keeps. 25 means a quarter. | 25%; 5 to 100 |
| **High memory** | Average memory use, as a share of the workspace's memory limit, that flags it on **Health** and **Users**. Nothing is slowed. 100 turns flagging off. | 90%; 1 to 100 |

Under **Advanced rules**, which start closed:

| Field | What it does | Default and range |
|---|---|---|
| **Quiet time** | A slowed workspace gets full speed back by itself once it stays quiet this long. Stopping and starting it also does, unless it is held. | 5 minutes; 1 to 60 |
| **Quiet means under** | CPU use under this share, and under half the slowed speed, counts as quiet. 0 turns the automatic return off. | 10%; 0 to 100 |
| **Slowdowns before a hold** | After this many slowdowns within the hold period, the workspace stays slowed even through a restart. It still gets full speed back when it goes quiet or you lift it. 0 turns holds off. | 3; 0 to 10 |
| **Hold period** | The period the slowdowns are counted over. | 24 hours; 1 to 168 |

The measuring period, the two CPU fields and the memory field can also be
set for one workspace in its **Guard settings**.

## The network guard

Portikus also slows a workspace that keeps its network busy for a long time,
such as one seeding a torrent or pulling a large download over and over.
The **Network guard** section of **Settings** sets it, saved with **Save
network guard**. It reads the byte counts Incus keeps for each workspace's
network connection; Portikus never records an address or a destination.

Each direction is judged on its own. Upload and download are each averaged
over the **Averaging period**. A direction that stays above its limit for
the whole period is slowed, and the other direction is left alone, so a
student who pulled a big dataset can still `git push`. A direction that is
not yet slowed is still watched while the other is slowed.

| Field | What it does | Default and range |
|---|---|---|
| **Slow workspaces that use the network heavily** | The tick box that turns the guard on or off for the whole site. Off lifts every slowdown the next time each workspace is checked. The numbers stay saved. | On |
| **Averaging period** | Network use is averaged over this period, so a short burst such as an install does not count. | 15 minutes; 5 to 60 |
| **Heavy upload** | Average upload that counts as heavy. | 5 Mbit/s; 1 to 10,000 |
| **Heavy download** | Average download that counts as heavy. | 100 Mbit/s; 1 to 10,000 |
| **Upload while slowed** | The upload speed a slowed workspace is held to. Must be below Heavy upload. | 2 Mbit/s; 1 to 10,000 |
| **Download while slowed** | The download speed a slowed workspace is held to. Must be below Heavy download. | 10 Mbit/s; 1 to 10,000 |
| **Quiet period** | A slowed direction gets full speed back once, over this long, it averaged under half its slowed speed. | 15 minutes; 5 to 120 |

A box above the fields says the rules in plain words as you type.

**Lifting.** A slowdown lifts by itself after the quiet period, in each
direction separately. It also lifts when the workspace stops, when you turn
the guard off, and when you choose **Lift throttle** in the workspace's
panel, which lifts both directions. Nothing is held across a restart, and
there is no override for one workspace. An administrator's own limit for
the workspace is kept while it is slowed, and applies again after the lift.
Each slowdown and each lift is in the audit log.

**What counts.** Everything crossing the workspace's network connection counts,
including Docker image pulls through Portikus's own pull cache, because the
server cannot tell where the traffic came from. A 15-minute average at 100
Mbit/s does not trip on ordinary pulls.

**Who is told.** The student sees a notice, "Your workspace's network has
been slowed down", which says the speed, since when and why, and that it
returns by itself, when the workspace stops or when an administrator lifts
it. **Open Monitor** shows the same on a "Guard" line under Network.
The owner gets a notification, and so does every administrator, once per
slowdown. The administrators' says "A student's workspace was slowed for
heavy network use" and does not name the student: the workspace is on
**Health**, under "Slowed (network)", and its panel shows the averages. A student whose upload is slowed is told that downloads are
not affected, and the other way round.

## When workspaces stop

A workspace keeps running for the **disconnect grace period** after its last
browser tab closes. With no input for the **idle stop** time, the student is
asked "Still working?", and the workspace stops five minutes later unless
they answer. Both are set under **When workspaces stop** on **Settings**
(**Disconnect grace** and **Idle stop**, in minutes, saved with **Save stop
times**) and can be changed for one workspace from its panel.

A student can choose **Keep running** in their workspace dialog, for
example to leave a coding agent working overnight. Until the time they
pick, neither the grace period nor idle stop counts; afterwards both start
again, with the "Still working?" warning first. Resource guard limits still
apply. **Longest keep running**, in hours, under **When workspaces stop** on
**Settings**, default 12, caps
how far ahead a student can hold their workspace, and 0 turns the feature
off. It limits how far ahead a hold reaches, not how often it is renewed.
Lowering it shortens holds already set at the next worker pass. **Guard
settings** in a workspace's panel sets it for that workspace. While a
student's hold lasts, the workspace's resource guard summary shows "Kept
running by its owner until …".

![The Settings tab: the section index and the When workspaces stop section](images/admin-settings.png)

## Site settings

**Settings** holds the site-wide rules in nine sections: **When workspaces
stop**, **Resource guard**, **Network guard**, **Workspace limits**,
**Student tools**, **Acceptable use**, **Student data**, **Email and
alerts** and **Incident controls**. Each
section but the last has its own Save button, and nothing is
saved until you press it. A changed field says it is not saved and what it
was; **Discard changes** puts the saved values back. Leaving the tab with
unsaved changes asks first. Most rules can be changed for one workspace
from its panel on **Users**.

### Workspace limits

**Workspace limits** holds what every workspace gets unless its own panel
overrides it. Change them here, never in the Ansible files: Ansible sets
the Incus profile once when the server is installed, and the worker then
writes the values below to every workspace within a minute of a change,
running ones included. Leave the Ansible values for the network caps at 10
and 200, because the profile is only what a workspace has before that first
write. Save with **Save workspace limits**.

| Field | What it does | Default and range |
|---|---|---|
| **CPUs** | The most CPUs one workspace may use. At most the server's CPUs. | 2; 1 to 64 |
| **Memory** | The most memory one workspace may use, in MiB. Above it the kernel stops the workspace's largest process. | 4,096 (4 GiB); 512 to 262,144 |
| **Processes** | The most processes and threads one workspace may run. | 2,000; 500 to 32,768 |
| **Upload** | The fastest one workspace may send, in Mbit/s. Previews a student shares count too. | 10; 1 to 10,000 |
| **Download** | The fastest one workspace may receive, in Mbit/s. Cached Docker pulls count too. | 200; 1 to 10,000 |
| **Home size** | The size of a new workspace's home volume, in GiB. | 25; 1 to 1,024 |
| **Docker size** | The size of a new workspace's Docker volume, in GiB. | 20; 1 to 1,024 |

The first five apply to running workspaces within a minute, without a
restart. A limit set on one workspace with **Edit limits** wins over them. The
first time the worker runs after Portikus is upgraded to this version, it
writes the limits to every workspace once.

**Home size** and **Docker size** apply only to workspaces created after
you save. A workspace that already exists keeps its size; raise it from
**Edit quotas**. Sizes can only grow. The size of the root disk and the
disk speed limit stay in the server's setup, because changing them needs the
host.

Portikus refuses **CPUs** or **Memory** above what the server has, and
says so beside the box. Just after the server starts it may not have
reported its size yet, and then a change to either box is refused until it
has; try again in a minute.

Saving a new acceptable-use statement asks everyone, you included, to
accept it before they continue. **Restore built-in text…** saves at once,
after it asks.

Under **Student tools**, tick each language that gets code help in the
editor: completion, hover, rename, format and error checking. Python and
TypeScript with JavaScript are on by default. Each one runs a language
server (a helper program that understands that language) in every
student's workspace, so it costs memory. The estimate under the list shows
how many students this server's memory holds with the languages ticked; it
is a worst case and counts memory only. A language left unticked still
opens in the editor, plainly. Languages marked **Coming later** cannot be
ticked yet. HTML, CSS and JSON always have code help, because it runs in
the student's browser and needs no server or memory here. Under **Voice
input**, **Allow voice input** turns the microphone on or off for every
student, in terminals, files and chats. Students see a
change when they next load the page or return to the window. Course
interfaces do not change this, and each change is written to the audit
log. If a student's browser cannot read the settings, voice input stays hidden,
because the browser cannot know whether you left it on.

### Student data

**Keep student data for** sets how many months a student's account,
workspace and projects are kept after their last course closes or they leave
it: 1 to 120, 24 unless you change it. Saving asks for your second-factor
code, unless you confirmed one in the last 30 minutes. Course closing is
under "Closing and reopening a course" below. For "six months after the
course ends", with courses closed about a month after they end, enter 5.

How it runs, once a day:

- **A student is due** when the period has passed since their last course
  closed or they were removed from it. A student in an open course, anyone
  who teaches a course, administrators and instructors, accounts with no
  course (local accounts) and accounts with a hold (below) are never due.
  Joining an open course again clears a warning already sent.
- **They are warned by email first**, about 30 days before the deletion
  date: the email gives the date and a link to the **Your course has ended** page,
  where they download their projects (see "Closing and reopening a
  course"). Portikus also leaves a notice in their account. The email has
  nothing else in it.
- **They are deleted only after the warning.** Portikus deletes a student
  at least 30 days after an email the mail server accepted, and only if they
  are still past due on the current setting. If account email is off, no
  mail server is set, the student has no address or the server refuses the
  message, nothing is recorded as sent and the student is kept; the next day
  it tries again. Check **Email and alerts**, and "Emailed links" under
  "Inviting people".
- **The deletion** removes the account, the workspace with its home folder,
  Docker data and recovery points, projects, shares, notifications, usage
  counts and API keys. One audit entry, `account.retention_delete`, holds the
  person's account ID and nothing else. Entries that already name them stay
  in the audit log for its own 365 days. The course roster the learning
  system sent also stays with the course.
- **You are told when warnings go out.** A run that warns anyone sends
  administrators one notice with the number warned and the earliest deletion
  date. It names no one.
- **Changing the period never deletes anyone at once.** A longer period
  voids a warning already sent, and a fresh one goes out about 30 days
  before the new date. A shorter one never deletes at once either: students
  not yet warned get their 30-day notice, and nobody is deleted less than 30
  days after their warning. On an upgrade, every student starts unwarned,
  so nothing is deleted until 30 days after the first email.

If students are due but cannot be warned, the section shows a notice, for
example "3 students are due for deletion but cannot be warned until email
works, so their data is kept", linking to **Email and alerts**. Turn on
account email and set a mail server and they are warned the next day. The
setup must also know the site's web address: until the worker has one, no
warning goes out and nothing is deleted.

**Keeping one student's data.** Open the row's menu on **Users** and choose
**Hold student data**. The row shows **Data held**, and that account is never
deleted while the hold is on. Setting a hold also drops a warning already
sent. **Release data hold** lets retention apply again, with a fresh 30-day
email first. Both are written to the audit log.

**What is deleted, and what is not.** The deletion is permanent. Portikus's
own backups expire on their own schedule, so a deleted student's files leave
them as those sets are pruned. Whole-server backups follow the operator's
own retention (docs/INSTALL.md, "Backups: copying them off the server").
Students' Help states this schedule too.

### Incident controls

Two switches for an emergency, at the end of **Settings**. Each is
confirmed and saved on its own, not by a Save button, and each asks for
your second-factor code every time, even if you proved one a minute ago.
Neither is offered to an API key, the MCP server or the assistant. Both are
audited. OPERATIONS.md, "Responding to a security incident", says when to
use them.

- **Keep audit records past 365 days** pauses the daily deletion of old
  audit records while it is on. Nothing already deleted comes back, and
  turning it off lets the next daily run delete every record then past
  that age.
- **Open Portikus to staff only** turns students away. They stay signed in
  but see a message and **Sign out**, and nothing else; their open
  terminals and previews close and new ones are refused. Their work is
  kept, and their workspaces keep running (idle stop and the disconnect
  grace still stop them). Administrators and instructors work as usual.

## Internet access

**Network** chooses between two modes. Open mode allows every public site
except the ones you block. Allow-list mode allows only the presets, hosts
and ranges you list. Private networks are always blocked, so a range you add
cannot overlap one.

Use **Test a host** to see why a name would be allowed or refused.
**Refused names** shows what workspaces tried and failed to reach over the
last 7 days, for the whole site, never per student.

![The Network tab in allow-list mode, with presets for npm, Python, apt, GitHub and Claude turned on](images/admin-network.png)

## Docker images and the pull cache

Workspaces pull Docker Hub and ghcr.io images through a pull cache on the
server. The **Docker** tab shows its size and use, and **Clear cache**
empties it. The **Pull cache space** meter shows how full the cache is,
with a mark at 90 percent, where it empties itself. The **seed** is a set
of images that new workspaces and Reset Docker start with; the **Seed
size** meter shows its size on disk against its limit. A meter adds "nearly
full" and an alert icon near its limit, and "over the limit" past it.

![The Docker tab: the pull cache at 6.4 GB of 20.0 GB used, the ghcr.io cache switch, and the Docker Hub account](images/admin-docker.png)

Every image row shows a **Download size**: the compressed size for this
server, from what the cache already holds. A dash means the cache has never
held that image. The seed limit counts unpacked images, which are larger
than the download. **Image use** covers the last 120 days.

When there was not enough free space at setup, setup turns the pull cache
off, and the tab says so and why. **Clear cache** then does nothing. To turn
the cache back on, free space on the main disk and run
`sudo dpkg-reconfigure portikus`.

**Docker Hub account.** Without an account the cache pulls anonymously, and
Docker Hub limits how many anonymous pulls one server can make. An account
raises that limit. Give a **Docker Hub username** and an **Access token**, a
personal access token with the "Public Repo Read-only" scope, then choose
**Save account**. Every student can pull any image the account can read, so
use an account with no private repositories. The cache checks the account
when you save it and refuses one that can read a private repository, or one
it cannot check; the card then says why and keeps what it had. It checks a
saved account again once a day, and removes it, emptying the cache, if it
can now read a private repository. A check that cannot reach Docker Hub
keeps the account. Saving, replacing (**Replace account**) or removing
(**Remove account…**) the account empties the cache. The token is never
shown again.

On a new install the seed list starts with the official slim Node and
Python images that match the default workspace image, such as
`node:24-slim` and `python:3.13-slim`. Press **Rebuild seed** to build it.
Portikus never changes a list you have set or emptied. After you make
another workspace image the default, or roll back, a notice under **Images
for the next rebuild** may say the image runs a different Node or Python
than the list holds, and which images it would replace or add. **Update
list and rebuild** does both and rebuilds the seed. If the new images
would pass the size limit, judged by download sizes, the notice offers no
button; raise **Largest seed**, or remove images, first.

The ghcr.io cache is on by default. Students build and push their images
in GitHub Actions, which runs on GitHub's machines and pushes to the real
ghcr.io with the repository's `GITHUB_TOKEN`; the cache does not touch that.
In a workspace they only pull those images, through the cache, with no
`docker login`. A minimal workflow:

```yaml
name: image
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      packages: write
    steps:
      - uses: actions/checkout@v4
      - uses: docker/login-action@v3
        with:
          registry: ghcr.io
          username: ${{ github.actor }}
          password: ${{ secrets.GITHUB_TOKEN }}
      - uses: docker/build-push-action@v6
        with:
          push: true
          tags: ghcr.io/${{ github.repository }}:latest
```

The student then makes the package public on GitHub and runs
`docker pull ghcr.io/<owner>/<image>:<tag>`, or uses it in `FROM`. While the
cache is on, inside workspaces:

- `docker push` to ghcr.io does not work. Push from GitHub Actions instead.
- Private ghcr.io images cannot be pulled. Make the package public.
- `docker login ghcr.io` reports success without checking anything.
- Tools other than Docker, such as curl, `gh` and ORAS, get certificate
  errors for ghcr.io.

To turn it off, clear **Cache ghcr.io images** on the **Docker** tab. A
change reaches each workspace when it next starts.

Security: the ghcr.io cache uses a certificate authority made on the server
that may sign only `ghcr.io`. Its key is readable by root alone. Only Docker
inside workspaces trusts it; the workspace system, browsers and other tools
do not.

### What saves disk and what saves bandwidth

The pull cache saves download bandwidth, pull time and the shared Docker
Hub rate limit. It does not save disk: every student who pulls an image
still has a full unpacked copy in their own Docker storage. The cache adds
one fixed-size file on the server, sized by an install question (20 GiB by
default) and reserved when it is made. The first fetch of an image
downloads about twice its size, a quirk of the registry; later pulls
download almost nothing (measured: 88 MB, then 8 KB).

Seeds are what save disk. A seed image is stored once and shared,
copy-on-write, by every workspace made or reset from the seed, so it costs a
student only what they change. For example, four images of 2.9 GB shared by
30 students take 2.9 GB instead of about 87 GB. Use **Image use** to move
popular pulled images into the seed. Existing workspaces take a new seed
only when the student uses Reset Docker; Docker storage is never swapped
behind a student's back. The net disk cost of the cache is that one capped
file, which `sudo dpkg-reconfigure portikus` can size down.

## The workspace image and coding agents

Every new workspace starts from the default **workspace image**. On the
**Workspace image** tab, **Update to latest published** downloads the newest image
the project has published and checks its signature. **Rebuild with latest
packages** builds a new image on this server with today's Debian packages,
and lets you pick Node 24 or 26 and whether to add Python 3.14. A rebuild
takes about 20 minutes; the page shows each step and the log while it runs.

![The Workspace image tab: the default and previous images, the Claude Code and Codex versions, and the latest job](images/admin-image.png)

Each new image gets a health check, and you see what changed against the
default. Only an image that passed can be made the default. The old
default becomes the previous image, and **Roll back** swaps them again.
Existing workspaces keep the image they were made from until you rebuild
each one; the list shows how many workspaces run each image.

### Updating Claude Code and Codex

The coding agents, Claude Code and Codex, are not part of the image. They
run from a shared folder on the server that every workspace reads, so
**Coding agents** on the **Workspace image** tab updates them without a new image.
**Update coding agents** downloads the newest version of each, checks its
signature or checksum, and tries it in a throwaway workspace. Each tool
that passes switches on its own, so one can update while the other stays
as it is; the job says which and why. Students get the new version the
next time they start the tool, and open sessions keep the version they
started with. That covers Claude Code in both of its forms: the TUI (text
interface) in a terminal tab and the GUI chat tab, which students open from
the **New tab** menu as Claude Code (GUI). **Roll back** on a tool's row
goes back to its previous version, until the next **Update coding agents**
moves forward again.

A daily check marks a tool's row **Update available** when a newer release
exists. The **Update automatically each night** switch, off by default,
runs the same update once a night between 08:00 and 09:00 UTC when either
tool has a newer release (docs/SPEC.md section 22.6).

### Coding agent keys paid for by the institution

By default students sign Claude Code and Codex in to their own accounts.
To pay for a student's use instead, issue that student a key of their own
at the provider and upload it under **Coding agent keys** on the **AI**
tab. Portikus never makes keys and never holds a key that could make them.

1. At the provider, give each student their own key with its own hard
   spending limit (below).
2. Make a CSV file with the header `login,key` and one row per student:
   their email or Portikus username, then their key. At most 2,000 rows
   and 64 KB per file, one provider per upload.
3. Choose the provider, choose the file, and press **Upload keys**. The
   page lists each row's result. Rows for an unknown account, a staff
   account, a repeated student or a key that is not the provider's are
   refused on their own; the rest are stored. Uploading a new key for a
   student replaces the old one.

Upload and **Revoke…** ask for your second-factor code, unless you confirmed
one in the last 30 minutes, and are not offered to an API key or the
assistant.

Keys are sealed in the database and shown only by their last four
characters. A key goes only into coding agents the student starts in their
own workspace; it never reaches anyone else's, and never a log. A student
without a key gets no institution key. **Revoke…** removes a key from
Portikus, and the next coding agent the student starts has none. A coding
agent already running keeps the key until you also revoke it at the
provider, so revoke it there too.

A student who lets a live-help helper type gives that helper a shell as
the student, so the helper can read any key the student's coding agents
use. The live-help consent screen tells the student so.

Spending caps, as both providers documented them on 8 December 2026:

- **Anthropic** has no limit on a single key. Make one Claude Console
  workspace per student, never the default workspace (a limit there may not
  stop all usage), set its monthly spend limit, and create the student's
  key in it. Once the limit is reached, Anthropic refuses that student's
  requests until the next month or until you raise it.
- **OpenAI** offers a monthly hard limit on each key, and on each project
  with **Enforce a hard limit** turned on. Set one on every key, or use a
  project per student. Once it is reached, OpenAI refuses the requests;
  a little spending can pass the limit before it takes effect.

Both are hard stops. Without such a limit, do not upload the key.

### Deleting images

The **Workspace image** tab lists the workspace images on this server. **Delete**
removes an image you no longer need and frees its disk space. The default
image is never deleted, and the previous image is kept so you can roll
back. Delete asks first, saying how many workspaces were made from the
image (they keep working) and how much space deleting frees. After each fetch or build, the server keeps the default, the
previous and the newest image on its own and deletes the rest.

**Image size (compressed)** is the size of the image file Incus stores.
Deleting an image frees about this much, or less. A dash, read as "Not
measured yet", means the next image job will measure it. The **Main disk
space** meter above the list shows space used, the total and space free,
and turns amber from 80 percent used.

**Packages students add** counts how many workspaces added each package
with `sudo apt install`, on the latest day that surveyed at least 3 of
them. A package added by at least 2 workspaces and a third of those
surveyed is marked a **base-image candidate**; putting it in the image
saves each student the install. The counts are site-wide and never name a
student.

## Agent usage

**Agent usage** shows, for each person and coding agent, the sessions, the
input, output and cache tokens, and the lines added and removed over the
last 7, 30 or 90 days. Daily totals for everyone follow below. **Estimated
API cost** is Claude Code's own figure at API prices, not what a
subscription pays; Codex shows a dash. Usage counts never include prompts
or code. The agents report from inside each student's workspace, so a
student could change the numbers: use them to see who is using the tools,
not to enforce a limit. Instructors see the same counts for their own
courses on the Course page ([INSTRUCTOR-GUIDE.md](INSTRUCTOR-GUIDE.md)).

![The Agent usage tab: totals for the last 7 days, tokens per day, and a row for each person and coding agent](images/admin-agents.png)

Below the coding-agent tables, **Built-in assistant** shows the built-in AI's
tokens for each person, purpose and model (the weekly price check and the
alert explanations are each their own line) and this month's use against the
cap. It also shows a **dollar estimate** for each line that has a price (see
"Model prices" under the built-in assistant). It never shows any conversation
text.

A line you may want in your acceptable-use statement:

> Portikus counts how much you use coding agents (sessions, tokens and
> lines changed) and shows the totals to your instructors and
> administrators. It never records your prompts or your code.

## Backups and restores

Each night the platform database and every workspace's home and recovery
points are copied and encrypted, either by the server itself (a server
installed with apt) or by a separate backup host that runs the platform's
virtual machine. Docker data is not backed up, because Reset Docker and
Rebuild recreate it. Until backups report to this platform, the tab says
backups are not connected.

A restore needs the **restore key**, the private key that decrypts backups,
installed on the server or the backup host. The status at the top of the
tab says whether it is.

On a server that backs itself up, the **Backup key** section lets you
download that key. It shows "Backup key not yet downloaded" until you do.
Download it once, confirm, and keep the file off the server, for example in
a password manager: copies of the backups kept elsewhere cannot be restored
without it. **Upload backup key** is for rebuilding a lost server from such
a copy; replacing a different key asks first, because that key is then
gone. docs/INSTALL.md, "Rebuilding from an off-site backup", has the steps.
Replacing the key asks, if you sign in with a Portikus password, for your second-factor code first. While a backup is
running, an upload waits and the tab says so; try again when it ends. The
server keeps the key it replaced, readable only by root, and never deletes
it, so backups made with it can still be restored by an operator on the
server.

![The Backups tab: the backup key with its not-yet-downloaded warning, and recovery readiness showing 7 of 13 recent nights with a complete set](images/admin-backups.png)

**Copies off the server.** A server that backs itself up can also copy its
newest backup set to another machine every hour. This is optional, and
whoever runs the server sets it up there (docs/INSTALL.md, "Backups: copying
them off the server"). The tab shows it under **Recovery readiness**, as
**Off-site copy**, in one of three states:

- **Not set up.** No target is configured.
- **Last copy succeeded.** It shows when, the target's host name, and the
  newest set it holds. Right after setup it reads "Set up; no copy sent
  yet" until the first copy goes.
- **Last copy failed.** It shows when and the host name, not why. Ask the
  operator to read `sudo journalctl -u portikus-backup-offsite`. The row
  turns back to succeeded after the next successful hourly run.

Nothing on the page changes the setup, and a failure also sends an alert.
Recovery from losing the whole server is the operator's job, through
whole-server backups at the hypervisor.

**Space and how many sets are kept.** The status card at the top shows
**Sets kept**, such as "The newest 30 complete sets. To change it, run
`sudo dpkg-reconfigure portikus` on this server." On a site backed up by a
separate host it says the number is set on the backup host. The number
comes from the `backup_keep` answer of `portikus setup` (1 to 999, 14 unless
the operator chose another), and cannot be changed from this page. The
nightly backup keeps that many complete sets and removes older ones, but never
a set younger than 14 days, and never one of the newest 3 complete sets.

When a nightly run is short of space, it now makes room instead of failing.
It removes this server's old sets that retention could remove anyway:
incomplete sets first, then the oldest complete ones, never below the age
and count limits above. It removes only as many as the space needs, and
tries once more. If removing every set it may remove would still not be
enough, it removes none and fails as before, with an alert. Each set it
removes is in the backup service's log, and the run's result says "made room
by removing N old set(s)". A **Back up now** request that lacks the room is
still refused, and removes nothing.

To restore someone's files:

1. Choose **Restore from backup** in their panel, or **Restore** beside a
   set on **Backups**. Their workspace must be running.
2. The files arrive in a new folder in their home, next to their current
   files. Nothing is overwritten.
3. If they need their whole home back, choose **Replace home** beside that
   restored copy. It swaps their whole home folder for the one in the same
   backup set, and you confirm by typing their workspace label. The
   workspace stops during the swap and starts again afterwards. Their
   previous home is kept, and listed under **Clean up** until you delete it.

**Clean up** also lists pre-change snapshots and pre-change database dumps.
The operator takes a snapshot by hand before a risky change, such as a
rebuild on a new image, and saves a database dump on the backup host before
each deploy. Nothing deletes them on its own; delete them once the change
checks out.

### After a whole-server restore

Restoring a whole server is a step the operator takes on the server, with
`sudo portikus restore` (docs/INSTALL.md, "Rebuilding from an off-site
backup"). It revokes every API key, and cancels every pending invitation,
password-reset and invitation email link, account-link request and
assistant approval, before any service starts. Everyone signs in again.
Make fresh API keys on **API keys** before an agent or MCP client starts.
Changes made after the backup are not in it: if the old server still
exists, read its **Audit** tab from the backup's date on and re-apply them.
Review the API keys, invitations and staff roles after any restore,
and after a rollback from a hypervisor backup, which restores revoked keys
and old invitations as they were.

**The restore notice.** The next time you open Administration after such a
restore, a notice at the top of every tab says "Restored from a backup of"
the backup's date and time, and lists, behind two disclosures, every staff
account (administrators and instructors) and every disabled account as they
are now. Re-check them, and re-apply what the old server's audit log shows
after that date: disabled accounts, removed roles and revoked invitations.
Then choose **Dismiss**. The notice goes for every administrator, and the
dismissal is written to the audit log with your name. It does not ask for a
code. It stays until someone dismisses it, and a later restore raises a
new one. Raising it also sends every administrator one alert, "Server
restored from a backup". An MCP client with an administrator's key can read the same notice
as `restore.notice`, so it can help you compare; dismissing is done in the
browser only.

### Deleting several at once

Tick rows, in one list or across lists, or tick the box at the top of a
list to select all of it. Then choose **Delete N selected** beside any list
with ticked rows; one confirmation covers them all. If some cannot be
deleted, the confirmation says which and why, and they stay ticked.

The server always keeps its newest complete nightly backup sets: three,
unless the operator set another number. Those cannot be ticked, and each
says why. Sets taken with **Back up now** do not count toward them and can
be deleted, except when no nightly set is complete: then the newest complete
**Back up now** set is kept instead.

## The site certificate

The **Certificate** tab sets the HTTPS certificate browsers see for the
site and for student previews (`*.preview.<site>`). A fresh install uses
Caddy's internal certificate authority. Caddy is the web server in front
of Portikus, and a certificate authority is a service that signs
certificates. Browsers warn about the internal one until each computer
trusts its root certificate. Choose a trusted certificate here once the
site is up. The installer and later setup runs never change it.

![The Certificate tab: the certificate in use, from Let's Encrypt with DNS-01 through Cloudflare, and the start of the change form with ACME chosen](images/admin-certificate.png)

### Before you start

Check these before you change anything:

- **A public DNS name for the site**, such as `portikus.example.edu`,
  that points at this server. A trusted authority checks this name from
  the internet.
- **A wildcard DNS name for previews**, `*.preview.portikus.example.edu`,
  pointing at the same server. Student previews live under it.
- **A way to prove you control the name.** Pick one:

| Method | Choose it when | What it needs |
|---|---|---|
| ACME with DNS-01 (recommended) | Your DNS is hosted by one of the nine providers below | An API token or key that can edit DNS records in the zone. Port 80 is not needed. |
| ACME with HTTP-01 | Your DNS provider is not on the list | Port 80 open from the internet to this server, and a small class (see "Rate limits") |
| Upload files | Your institution issues certificates for you | A certificate and key in PEM format that cover the site and the preview wildcard |
| Internal authority | A lab or private network with no public DNS | Every computer must install the root certificate |

ACME (Automatic Certificate Management Environment) is the protocol free
certificate services such as Let's Encrypt speak. DNS-01 and HTTP-01 are
its two ways of proving you control a name: with a temporary DNS record,
or with a file served on port 80.

**Firewall.** The site always needs its HTTPS port open. HTTP-01 also
needs inbound port 80 to reach this server, both for the first
certificate and for every renewal. DNS-01 needs only outbound HTTPS to
the authority and to the DNS provider.

### Read the status

**Certificates in use** shows the certificate for the site and for a
sample preview name: its source, issuer, the names it covers, when it
expires, and when Portikus last checked. A badge says **Expires soon**
within 14 days and **Expired** after the date. Below it, **Latest job**
shows the last change, test, renewal or roll back with its state
(**Waiting to start**, **Running**, **Succeeded**, **Failed** or
**Refused**) and its log.

### Walk-through: Let's Encrypt with DNS-01 and Cloudflare

This is the common case. Other providers differ only in the fields of
step 3.

1. **Create a Cloudflare API token.** In the Cloudflare dashboard, open
   My Profile, then API Tokens, then Create Token, and start from the
   "Edit zone DNS" template. Give it two permissions: Zone, DNS, Edit and
   Zone, Zone, Read. Under Zone Resources, include only the zone that
   holds the site's name. Copy the token; Cloudflare shows it once. Use
   an API token, not the older Global API Key.
2. **Open Admin, then Certificate.** Under **Change the certificate**,
   set **Source** to **ACME (Let's Encrypt and others)**.
3. **Fill the form.**
   - **ACME directory**: **Let's Encrypt**.
   - **Account email**: an address the authority can write to about
     problems, such as `it@example.edu`.
   - Leave **External account binding (optional)** empty.
   - **How the authority checks the name**: **DNS-01**.
   - **Provider**: **Cloudflare**, then paste the token into
     **API token**.
4. **Press Test only.** The pre-flight checks run first and show under
   the buttons. Then the job gets a certificate from Let's Encrypt
   staging, a test service whose certificates browsers do not trust,
   kept apart from the live site. Nothing in use changes. Watch the log
   under **Latest job**; a test usually takes under a minute, and the job
   gives up after five minutes.
5. **When the test shows Succeeded, press Apply** and confirm. The token
   you typed is now stored, so you can leave **API token** blank: the
   hint **Set. Leave blank to keep it.** means a value is saved.
6. **Check the result.** **Latest job** shows **Succeeded**, and
   **Certificates in use** names Let's Encrypt as the issuer, with the
   site and `*.preview.<site>` among the names. Reload the page; the
   browser no longer warns.

### DNS providers

Choose the provider that hosts the zone for the site's name. The hint
under **Provider** reminds you the credentials need permission to edit
DNS records for the site's name. Give each credential only that right,
and only on that zone. Fields marked secret are write-only.

| Provider | Fields on the page | Minimum credential |
|---|---|---|
| Cloudflare | **API token** (secret) | An API token with Zone, DNS, Edit and Zone, Zone, Read for this zone only. |
| Amazon Route 53 | **Region**, **Access key ID**, **Secret access key** (secret) | An IAM user whose policy allows `route53:ListHostedZonesByName`, `route53:ListResourceRecordSets`, `route53:ChangeResourceRecordSets` and `route53:GetChange`. Route 53 is global, so `us-east-1` works as the region. |
| DigitalOcean | **API token** (secret) | A personal access token that can write Domains. See the [caddy-dns/digitalocean README](https://github.com/caddy-dns/digitalocean). |
| OVH | **Endpoint**, **Application key**, **Application secret** (secret), **Consumer key** (secret) | An application and consumer key allowed `GET`, `POST`, `PUT` and `DELETE` on `/domain/zone/*`. The endpoint is your account's OVH region, such as `ovh-eu`. See the [caddy-dns/ovh README](https://github.com/caddy-dns/ovh). |
| Hetzner Cloud DNS | **API token** (secret) | A Hetzner API token that can edit the zone. See the [caddy-dns/hetzner README](https://github.com/caddy-dns/hetzner). |
| Gandi | **Personal access token** (secret) | A Gandi personal access token allowed to manage the domain's technical configuration. See the [caddy-dns/gandi README](https://github.com/caddy-dns/gandi). |
| Porkbun | **API key**, **Secret API key** (secret) | An API key pair, with API Access turned on for the domain in Porkbun's domain settings. |
| Google Cloud DNS | **Project ID**, **Service account key (JSON)** (secret) | A service account with the DNS Administrator role (`roles/dns.admin`) on the project, and its JSON key. Enter the key on one line. |
| Azure DNS | **Tenant ID**, **Client ID**, **Client secret** (secret), **Subscription ID**, **Resource group** | A service principal (an app registration) with the DNS Zone Contributor role on the zone or its resource group. |

If a provider's console does not offer what the table says, the provider
module documents it: each is the matching repository under
[github.com/caddy-dns](https://github.com/caddy-dns).

### ACME with HTTP-01

With **HTTP-01**, the authority fetches a file from this server on port
80, so port 80 must reach the server from the internet. HTTP-01 cannot
issue a wildcard, so each preview name gets its own certificate the first
time someone opens it, which makes that first visit a few seconds slower.

Portikus approves a preview certificate only for a port that is listening
in a running workspace, and at most 10 new preview names per workspace in
any hour (the count restarts when the API restarts). A preview link
opened before its port is listening, or past that limit, gets a browser
certificate error, such as `ERR_SSL_PROTOCOL_ERROR` in Chrome or "Secure
Connection Failed" in Firefox. Tell the student to wait until the program
is listening, then reload the page.

### Rate limits

Let's Encrypt limits how many certificates it issues. The ones that
matter here:

- **50 certificates per registered domain per week.** Under HTTP-01
  every preview name is its own certificate, so a busy class can run out,
  and new previews then fail until the week rolls on. DNS-01 needs one
  wildcard and avoids this.
- **5 duplicate certificates per week** for exactly the same set of
  names. Pressing Apply over and over to retry a failure uses these up.
- **5 failed validations per name per hour.** A wrong token or a closed
  port fails fast and counts.

That is why **Test only** comes first: Let's Encrypt staging has much
higher limits, so mistakes there cost nothing. ZeroSSL and custom
directories have no staging service, so **Test only** gets a real
certificate from them, which counts against their limits; it is still
kept apart and never put in use. The current limits are at
[letsencrypt.org/docs/rate-limits](https://letsencrypt.org/docs/rate-limits/).

### ZeroSSL, other authorities and EAB

Choose **ZeroSSL**, or **Another ACME directory** and fill in its
**Directory URL**. Some authorities, such as ZeroSSL or a campus
authority, need EAB (External Account Binding): a key ID and an HMAC key
that tie certificates to your account there. Fill in **Key ID** and
**HMAC key** under **External account binding (optional)**, exactly as
the authority gave them.

- **ZeroSSL**: sign in, open Developer, and choose Generate under "EAB
  Credentials for ACME Clients". The page shows the EAB KID (the key ID)
  and the EAB HMAC Key once.
- **Another authority**: its account or ACME page gives the directory
  URL, and the key ID and HMAC key if it uses EAB. Ask its administrators
  if you cannot find them.

A custom authority's certificates must be trusted by this server itself,
because Portikus calls its own address over HTTPS. If they are not, the
job refuses the change.

### Upload files

Choose **Upload files** under **Source**. Under **Site certificate**,
choose the **Certificate**, the **Private key** and, if the certificate
file does not already hold it, the **Intermediate chain (optional)**.

- Files are PEM text, which starts with `-----BEGIN`.
- The certificate file holds the server certificate first, then its
  intermediate certificates in order towards the root. Leave the root
  itself out.
- The private key must not have a passphrase.
- The certificate must name the site and `*.preview.<site>`. If it does
  not cover previews, tick **Use a separate wildcard certificate for
  previews** and fill in **Preview certificate** the same way.

Press **Check the certificate**. Portikus runs these checks on each
certificate and names the one that fails; a failed upload changes
nothing.

| Check | What failed | Fix |
|---|---|---|
| Certificate is readable | The file is not a PEM certificate | Export it again as PEM (Base64), not DER or PFX |
| Private key is readable | The key is missing, not PEM, or has a passphrase | Remove the passphrase, for example with `openssl pkey -in key.pem -out plain.pem` |
| Key matches the certificate | The key belongs to another certificate | Upload the key made with this certificate's request |
| Chain is complete | The certificate does not chain to a trusted root | Add the intermediates in order, or use **Intermediate chain (optional)** |
| Dates are valid | It is expired or not yet valid | Get a current certificate |
| Names cover the site | It does not name the site or the preview wildcard | Get one with both names, or add a separate preview certificate |

Then press **Apply**. Uploaded certificates do not renew. Portikus warns
you 14 days before expiry; upload new files before that date, or browsers
will refuse the site.

### Pre-flight checks

Before an ACME change, the tab runs these checks from the server itself:

| Check | Means |
|---|---|
| The site's name resolves | The site's name has a DNS address |
| Preview names resolve | A sample preview name has an address, so the `*.preview` wildcard record exists |
| The site's name reaches this server | Every address DNS gives for the site is this server |
| Preview names reach this server | The same for the sample preview name |
| Port 80 answers | `http://<site>` answers on port 80 (HTTP-01 only) |

Under HTTP-01 a failed check blocks the change. Under DNS-01 it is only a
**Warning**, because a DNS-01 certificate does not depend on these names;
you can still test and apply.

The checks have limits. They run from the server, so they cannot see a
firewall that only blocks outside traffic; the test certificate catches
that. On a server that uses systemd-resolved, an entry in `/etc/hosts`
counts as an answer, so a check can pass for a name the public DNS does
not have.

### What Test only and Apply do

Only one job runs at a time. While one waits or runs, the buttons are off
and say so. Each step appears in the log under **Latest job** as it
happens.

**Test only**:

1. Runs the pre-flight checks.
2. Starts a separate, temporary Caddy that asks the authority for a
   certificate (Let's Encrypt staging when Let's Encrypt is chosen).
3. Reports **Succeeded**, or **Failed** with what the authority or DNS
   provider said. The live site never changes.

**Apply**:

1. Runs the same test against the real directory, so the live site is
   untouched until a certificate is in hand. This gives up after five
   minutes; most runs take under a minute.
2. Switches the live site to the new settings and reloads Caddy.
3. Checks that the site and a preview name now serve the new
   certificate.
4. If that check fails, puts the old settings back on its own and says
   "The previous certificate is back in use." The site keeps working
   throughout.

Error messages never contain the secrets you typed.

### Troubleshooting

| The log or page says | Likely cause | Fix |
|---|---|---|
| "Cloudflare refused the token", HTTP 401 or 403, "invalid access token" or "authentication error" | The DNS credential is wrong, expired or lacks permission | Make a new credential with the rights in "DNS providers" and enter it |
| A pre-flight check "does not resolve in DNS" | The site or the `*.preview` wildcard record is missing | Add the record, then wait for DNS to update |
| "does not reach this server at every address DNS gives" | A record points elsewhere, often an old IPv6 address | Fix or remove the wrong record |
| "does not answer on port 80, which HTTP-01 needs", or an HTTP-01 test times out | Port 80 is closed in a firewall or not forwarded | Open inbound port 80 to the server, or use DNS-01 |
| `rateLimited` or "too many certificates" | A Let's Encrypt rate limit | Wait for the time the message names; test with staging meanwhile |
| `externalAccountRequired` | The authority needs EAB | Fill in **Key ID** and **HMAC key** |
| "failed the check" and a check name | An upload check failed | See the table in "Upload files" |
| "Caddy refused the new configuration; the log says why." | Caddy could not start with the new settings | Read the log line before it; the old settings stay in use |
| "Caddy did not serve the new certificate for ..." | The new certificate did not reach the live site | Portikus put the old one back; check DNS, then try again |
| "No certificate was obtained, and the live site is unchanged." | The authority did not issue | The text after "Caddy said:" names the reason |
| "this authority's certificates are not trusted by this server" | A custom authority's root is not installed on the server | Ask the server's operator to install it, or choose another authority |

### Renewal and notifications

Caddy renews an ACME certificate on its own, about 30 days before it
expires. Internal certificates last 12 hours and renew themselves.
Portikus notifies every administrator when the certificate expires within
14 days, and when a renewal fails ("A certificate did not renew").

**Renew now** asks for a fresh certificate from the same service, for
example after fixing the DNS token that made a renewal fail. It shows only
for ACME. Uploaded files are never renewed: upload new ones before they
expire.

### Roll back and reset

**Roll back** puts back the settings in use before the last change, with
their stored secrets, and the site reloads with their certificate. The
current settings become the previous ones, so you can roll forward again.
Only one earlier generation is kept.

If a change made the site unreachable so this tab cannot be opened, the
server's operator runs:

```
sudo portikus reset-certificate
```

That switches to the internal authority and keeps the replaced settings
as the previous generation (OPERATIONS.md, "The site certificate"). Open
the tab, trusting the internal root if the browser asks, fix the cause,
and press **Roll back** to return to those settings.

### Download the root certificate

**Download root certificate**, under **Internal root certificate**, gives
the internal authority's root. Browsers trust the site under the internal
authority only after it is installed:

- **Windows**: open the file, choose Install Certificate, then Local
  Machine, and place it in Trusted Root Certification Authorities.
- **macOS**: open the file to add it to the System keychain, then open it
  in Keychain Access and set Trust to Always Trust.
- **Linux**: copy it to `/usr/local/share/ca-certificates/` with a `.crt`
  name and run `sudo update-ca-certificates`.
- **Firefox** keeps its own list: Settings, Privacy and Security, View
  Certificates, Authorities, Import, then tick "Trust this CA to identify
  websites".
- **iPhone and iPad**: open the file in Safari and allow the download,
  install the profile in Settings, General, VPN and Device Management,
  then turn it on in Settings, General, About, Certificate Trust
  Settings.
- **Android**: Settings, Security, Encryption and credentials, Install a
  certificate, CA certificate, then choose the file. Menu names vary by
  maker.
- **ChromeOS**: Settings, Privacy and security, Security, Manage
  certificates, Authorities, Import, then tick "Trust this certificate
  for identifying websites".

Keep the root on administrators' computers even after a switch to ACME,
because the reset command falls back to it.

### Security notes

- Secret fields (DNS tokens and keys, the HMAC key, an uploaded private
  key) are write-only. Afterwards the page shows only **Set. Leave blank
  to keep it.** or **Not set.** A blank field keeps the stored value;
  nobody can read a secret back through the page.
- The secrets live only on the server, in
  `/etc/portikus/certificate/secrets/`, readable by root and Caddy. They
  never appear in Caddy's saved configuration, a log, the audit log or an
  error message.
- The audit log records `certificate.job_requested` when an administrator
  starts a test, change, renewal or roll back, and
  `certificate.job_finished` with its result. It records who and what,
  never a secret.
- Give each DNS credential the least access that works, and revoke the
  old one after you replace it.

## Link accounts for someone else

A person may have an SSO account and a course account (from a learning
system) and need both to open the same workspace. Normally they link the two
themselves. When they cannot, open the person's panel on **Users**. Under
**Linked course accounts**, choose to link a course account, search for it,
pick it and confirm. Portikus applies the same checks as when a person links
their own accounts, and refuses what they would refuse.

**Unlink** next to a linked account takes the link away. It works for any link,
even when the SSO account has since been disabled. Both actions are written to
the audit log with you as the actor, and the holder of the SSO account gets a
notification.

## The agent log

If a workspace misbehaves in a way its state does not explain, open its panel
on **Users** and read the **Agent log**. It shows the workspace agent's own
recent warnings and errors. The agent keeps them only in memory inside the
workspace, so a restart clears them, and the workspace must be running. Only a
few fields are shown: time, level, message and a short list of safe details.
Treat the lines as hints. The owner of a workspace can change what the agent
reports, so they are not proof of anything.

## Sign-in

![The Sign-in tab: single sign-on set to Google Workspace, with the field for reading groups](images/admin-sign-in.png)

The **Sign-in** tab has three groups. The first is **Single sign-on**, which
chooses who vouches for your users. You can pick Microsoft Entra ID, Google
Workspace, another OpenID Connect provider, or **Local accounts only**, which
means accounts that have a Portikus password and no outside provider. The
fields for each provider are the same questions `dpkg-reconfigure portikus`
asks. A client secret is never shown again once saved: leave the box empty to
keep the stored one. If you change the tenant, issuer or client ID, you must
type a new secret, because Portikus will not send an old secret to a different
place.

Roles can come from your provider's groups:

- **Microsoft Entra ID**: under **Roles from**, choose **Groups assigned to
  the application** and give the three groups' object IDs. In Entra, set the
  token to send "Groups assigned to the application" and assign the three
  groups to the Portikus application.
- **Google Workspace**: give an **Administrator to read groups as**, paste
  the service account's JSON key, and give the three group emails. The key is
  write-only: the page only says it is set, and an empty box keeps it. Use a
  dedicated administrator whose role can only read groups.

Use only groups that administrators control: never a group people can join
themselves, because whoever is in a group gets its role. With Google,
members of groups nested inside the three count too, so a nested group
must also be one only administrators can change. Groups never let
anyone in on their own; each person still needs an invitation. Group
membership is checked at each sign-in. docs/OPERATIONS.md, "Sign-in
providers", has the setup steps on the provider's side.

If the server uses LDAP, the page shows that as read-only. LDAP is still
changed with `sudo dpkg-reconfigure portikus`. You can switch from LDAP to
another provider on the page. Once people have signed in, setup refuses to
change the provider, issuer, tenant or LDAP server itself, because accounts
are not carried over to the new one; make a switch of provider on this tab
(docs/INSTALL.md, "Changing your answers").

**Moving to a new directory?** While LDAP is the provider and no trial is
open, this group appears under **Single sign-on**. For a new LDAP server or
user base DN, enter them, tick **These are the same people**, and choose
**Carry accounts over**. It asks for your second-factor code. Then run
`sudo portikus setup` with the new values right away: LDAP sign-in is
refused until you do, though the local administrator's password always
works. If you carried over to the wrong directory, carry over again to the
right one. If the new directory holds different people, do not carry over;
remove the old accounts on **Users** instead. Setup's refusal names both
ways out.

**Help me set this up**, beside the group's title, opens a read-only
conversation about this group. It reads your current sign-in settings and the
site address, looks at recent error lines, checks them against this guide and
tells you what looks wrong and what to try. It never changes anything, and it
never asks for a secret. Type secrets into the form, not the conversation.

A change is a **trial**:

1. Fill in the provider and choose **Apply as a trial**. Read the dialog:
   while a bad trial is open, students may not be able to sign in.
2. Wait while setup applies it, then choose **Test sign-in**. The same tab
   takes you through the provider and brings you back. A test never creates a user or a session.
   It reports whether the sign-in worked and which role the person would get.
3. When the test passes, choose **Keep**. For **Local accounts only** there is
   nothing to test, so Keep is offered at once.
4. If you roll back, do nothing for 30 minutes, or setup fails, Portikus puts
   the old settings back.

The local administrator's Dex password always works, so you cannot lock
yourself out. Only one trial can be open at a time, and a trial cannot start
while another change is running. This works only on servers installed with
apt.

**A sign-in was refused after a change of provider.** Accounts are tied to
the provider's issuer or tenant. If someone signs in with an ID that an
account made under the earlier provider already has, Portikus does not let
them in, even when they hold an invitation. They land on a page titled "An
older account uses this sign-in", which says they are not signed in and
that you have been told. You get one notice, "A sign-in was refused: the
account belongs to the earlier provider", the first time it happens for
that account. Nothing about the old account changes, and the invitation
stays unused. To fix it:

- If they are the same people, change the sign-in settings again and tick
  **These are the same people** to carry the accounts over.
- If the earlier account belongs to someone else, it has to be removed
  before the invitation can be used: choose **Remove user…** in its menu on
  **Users**. Single sign-on and LDAP accounts have it too. A removed
  account's sign-in ID can never come back.

Once it is sorted out, tell the person to sign in again.

**Your own second factor.** Adding, renaming or removing a sign-in method
under **Settings**, **Two-factor sign-in** asks for a code from one of your
existing methods first, unless you confirmed one in the last 30 minutes. You
cannot remove your last method. This applies to accounts with a Portikus
password. Single sign-on accounts rely on their provider.

The same holds wherever this guide says an action asks for your second-factor
code: Portikus asks only accounts with a Portikus password. Single sign-on
administrators are never asked, so make sure your provider requires
multi-factor sign-in for them (see "Root shell", below, and OPERATIONS.md).

## LMS platforms and courses

The second group on **Sign-in**, **Learning management systems**, registers the
learning systems (Canvas, Moodle and others) that may open Portikus through
LTI. Choose to add a platform and fill in the name, issuer, client ID, login
address, keyset address, an optional token address (needed for roster sync)
and the deployment IDs, one per line. Addresses must be HTTPS on the default
port. Portikus keeps one registration per issuer, so an issuer already on the
page or in the operator's file (see [OPERATIONS.md](OPERATIONS.md), "The
platforms file") is refused with "This issuer is already registered". If
your learning system's roster lives on another host, add its origin under
service origins (`https://host`, at most ten). You can
add up to 20. Platforms from the operator's file show read-only.

Saving restarts the API so it reads the new list. Root shells end and open
sockets reconnect, and the dialog warns you first. Portikus also lets the
servers behind the new addresses through the egress proxy, on port 443 only.
**Help me set this up**, beside the group's title, opens a
read-only conversation about this group. Like the one in **Single sign-on**,
it is shown only to administrators. It reads the platforms you have
saved, the hosts the egress proxy allows and recent error lines, and checks
them against this guide, for example a login address with a typo or a
deployment ID the learning system did not send. It never changes anything and
never asks for a secret.

The registration steps inside the learning system are in
[OPERATIONS.md](OPERATIONS.md), "Signing in from a learning management
system".

The third group, **Courses**, lists every course that has opened Portikus
through LTI and the interface its students get. **Agentic** is the whole
interface. **Traditional** hides the Claude Code and Codex launchers, the
Docker controls and the system ports in the Running pane. It only hides
controls and never blocks anything. The course's instructor can set the
same choice from the Course page, and you can change any course here. Each
change is written to the audit log. Students see it the next time they load
the page or return to the window.

### Closing and reopening a course

At the end of term, the course's instructor or an administrator closes the
course; you can close or reopen any course from **Courses**, with **Close**
or **Reopen** on its row, which asks you to confirm with **Close course** or
**Reopen course**. A
closed course shows its closing date. Closing ends
the course's live help sessions, stops new shares and live help for it, and
stops its daily roster sync. Instructors keep their workspaces and the
course's roster, history and existing shares. Reopening restores everything.
Both are written to the audit log.

A student whose every course is closed gets the **Your course has ended** page when
they open Portikus: a list of their projects, archived ones included, each
with **Download** for a zip, and **Sign out**, and nothing else. No terminal,
editor, coding agent, chat or preview, and the API refuses those too, not just the page. If their
workspace is stopped, the page starts it to serve a download. A student who
is also in an open course keeps normal access, and staff, anyone who teaches
a course and people with no course are never put in this view. An
instructor's starter links in a closed course still work for the
instructor. The close date also starts the clock for
deleting the student's data (see "Student data" under "Site settings").

### Removed students

Removing a student from a course now stays: if they open Portikus from the
course again they are signed in but not added back, and roster syncs do not
list them. The Course page shows them as removed. To undo it, the
instructor chooses **Lift removal** in their row's menu on the Course page,
or you open **Removed students** under the course in **Courses** and choose
**Lift removal** there; the person returns at their next launch or roster
sync. Lifting is written to the audit log. A removal follows the person
when they link their course account to an SSO account. After an unlink the
removal is kept on both accounts, but the two rows one removal wrote show as
one entry, and one **Lift removal** clears both; the audit event records
the second account as `alsoLifted`. Removals made separately, for example
once on each account before they were linked, stay separate entries and
each needs its own lift.

### Roster alerts

Each night at 04:00 server time Portikus syncs the roster of every open
course that has roster sync. A failed sync changes nothing. If a course's
nightly sync fails two days in a row you get one alert; it means Portikus could not
read the roster from the learning system (a changed registration, a token
address or roster host that is wrong or not allowed, or the learning system
being down). Check the course's sync result on its Course page and the
registration (OPERATIONS.md, "The platforms file"). A sync that succeeds
again, or closing or reopening the course, clears the count. You also get an alert naming the course when a roster
would leave it with no instructor, which Portikus refuses; fix the
instructor's enrolment in the learning system. Instructors' own **Sync
roster** presses never raise these alerts.

## Allowed API hosts

On **Network**, the group **Allowed API hosts** lets the Portikus server itself
reach a host on the internet that the egress proxy would otherwise refuse, for
example an AI service or a sign-in provider. It does not open anything to
workspaces: their rules are the group above it. Type a **Host name** and add it. Use host names only: no IP
addresses, ports or web addresses. Each host is allowed on port 443 for HTTPS
only. You can add up to 50. Hosts from the operator's own list show read-only,
and each host you added has a remove button.

## Site address

The **Site address** tab changes the host name and port people use to reach
Portikus. It is a guided switch, because a wrong address can make the site
unreachable.

![The Site address tab: the current address, a new host name and port, and four DNS checks that passed](images/admin-address.png)

1. **Plan.** Enter the **New host name** and **Port**. The page shows what
   will change: the site name, the preview names (`preview.<host>`, unless an
   operator set the suffix by hand, in which case it stays), and the
   certificate. A certificate from Caddy's internal authority or from ACME is
   renewed for the new name. Uploaded certificate files must already cover the
   new names, or the change is refused.
2. **Checks.** The page tests that the new names resolve in DNS, that they
   point at this server. Fix DNS first when a check fails.
3. **Trial.** Choose **Apply as a trial**. Setup moves the site. Open the new
   address in a new tab. If you do nothing, Portikus puts the old address back
   after 15 minutes.
4. **Keep.** Sign in at the new address and choose **Keep** there. It must be
   pressed from the new address, which proves the address works for you.

Running workspaces keep their old preview names until they next start. The
page lists them, and nothing is restarted. If the new address stops working
after you chose Keep, the way back is `sudo dpkg-reconfigure portikus`. If the
port changed, also edit `portikus_public_port` in
`/etc/portikus/portikus.yaml` and run `sudo portikus setup`; see
[OPERATIONS.md](OPERATIONS.md), "Changes made from the admin pages".

## Health, logs and audit

**Health** shows the host and the platform now and over time. Read it first
when many students report trouble.

Workspaces the guard has slowed are listed under "Resource guard":
"Throttled" with the CPU average, and "Slowed (network)" with the upload and
download averages and since when. On a server with traffic shaping on (see
docs/INSTALL.md, "Traffic shaping"), the Platform card also shows two lines:
"Workspace uploads: X of Y Mbit/s", what every workspace together sent in
the last minute against the shared budget, and "Tunnel: X of Y Mbit/s",
what the server sent through the tunnel against its reserved rate. A class
that is off reads "off", and a dash for X means the last two readings could
not be compared. A workspace upload figure near its budget means uploads
are being slowed to fit; choose a budget a little below the uplink (see
the install guide). The lines are absent when shaping is off.

![The top of the Health tab: a throttled workspace needing attention, running workspaces, memory and storage, failures in the last 24 hours, workspaces by state, and platform details](images/admin-health.png)

**Logs** shows the platform's own error, warning, info and debug lines. They
never include students' files, commands or terminal output.

![The Logs tab showing info lines from the API](images/admin-logs.png)

**Audit** records every sign-in and every change to accounts, workspaces and
settings, and who made it. Each action is named for its area and then the
event, such as `workspace.start_requested`. Type `workspace.` in **Action
starts with** to see every workspace action. Audit rows are kept for 365
days, then deleted, unless the audit retention hold under **Settings**,
**Incident controls**, is on.

**Download**, in the Audit heading, saves every event that matches the
filters now applied, not only the page shown, as a JSON Lines file
(`portikus-audit-<date>.jsonl`, one event per line, newest first). The file
names people and what they did, so keep it private. It asks for your
second-factor code every time, is audited as `audit.exported`, and is saved
only if the whole export arrives.

![The Audit tab: sign-ins, a throttled workspace, a quota change and a failed start](images/admin-audit.png)

## Alerts

**Settings**, then **Email and alerts**, decides where Portikus sends
warnings and failures that need a person, such as a service stopping, a
backup failing or a certificate about to expire. Channels:

- **Email**, through your SMTP server on port 587 (STARTTLS) or 465
  (TLS). TLS is required. List up to ten recipients.
- **Pushover**, with your user key and application token.
- **ntfy**, with a topic URL on ntfy.sh or your own server, and an
  optional token.
- **Microsoft Teams**, with a Workflows webhook URL.
- **Webhook**, which also works for Slack, Mattermost, Google Chat and
  Discord (use Discord's URL ending in `/slack`).

Every URL must start with `https://` and use port 443. Passwords,
tokens and secret URLs are never shown again: each field says whether
one is set, and leaving it blank keeps it. Changing the SMTP server or
user name clears its password, and changing the ntfy host clears its
token, unless you enter a new one. Each save is audited and every
administrator gets a notice. The page shows when the change has been
applied. Then use the channel's own **Send test** button.

Changing or turning off any of these destinations asks for your
second-factor code first, unless you confirmed one in the last 30 minutes,
so someone who finds your browser open cannot quietly send alerts
elsewhere. **Send test** changes nothing and asks for none. Accounts that
sign in through a provider are not asked.

**A newer Incus release is available.** A daily check compares the
installed Incus with the one apt offers and alerts once when they differ,
naming both. Incus is the isolation boundary for workspaces, so it is not
updated for you. docs/OPERATIONS.md, "Upgrading Incus", has the steps. The
alert is not repeated while the difference lasts, and clears when the
versions match.

**Alert when a root shell opens** sends a warning to every channel each
time someone opens a root shell. It is off by default.

**A staff change was made with an API key** is sent when an API key, used
directly or through the MCP server, grants the administrator or instructor role, invites staff,
turns a staff account back on, or changes sign-in, learning system or
account-link trust. It names the key, the change and the person. It goes
out at once, and clearing notifications does not remove it. Besides the
channels on this page, it always goes to the channels the operator gave at
install (Pushover or a webhook, in `secrets.yaml`), which nothing on this
page can change, so a stolen key cannot hide its own alert. A send that
fails is tried again every 30 seconds, up to 20 times. To undo the change,
revoke or expire the key on the **API keys** tab (see "Keys across the
site").

If the settings file on the server is damaged, the page shows every
channel as off with a notice; saving replaces the file.

## The root shell

The **Root shell** tab opens a root shell on the server. **Use it with
care: root can read every student's files and change anything.** The
tab is there only when the server's operator has left root shells on.

![The Root shell tab: a warning that the shell is root on the server, and one open shell with two commands run](images/admin-shell.png)

- If you sign in with a Portikus password, every shell you open asks for
  your second factor first, even if you confirmed it a moment ago.
  Administrators who sign in through single sign-on are not asked: Portikus
  has no factor for them, so a root shell is only as safe as your identity
  provider's sign-in and multi-factor policy.
- Open several shells and split or drag panes as in a workspace.
- Nothing you type or see is recorded. Opening and closing each shell
  is audited, and the server's journal records it too.
- Closing a pane, reloading the page or leaving Administration ends its
  shell. There is no reconnect. A `tmux` you started keeps running;
  attach to it again with `tmux attach`.
- Signing out, losing the administrator role, or a disabled account
  ends every shell at once, and everything it left running, tmux
  included.
- An upgrade or anything else that restarts Portikus ends every root
  shell. **Run `apt upgrade` and other long jobs inside `tmux`.**
- Keys typed before the prompt appears are lost. A very large paste
  while the shell is busy may be dropped; the shell says so.

## The built-in AI assistant

Portikus can talk to an AI model for you. You ask a question in plain
words, such as "which workspaces are stopped?" or "invite these people as
students", and the assistant looks things up and proposes changes. It is
for administrators and instructors. Students never see it. It is off until
you set it up on the **AI** tab, under **Site**, and it costs real money at
your AI provider, so read this section first.

![The AI tab: the privacy notice accepted, the provider, model and key, and the monthly limits](images/admin-ai.png)

### What it can and cannot do

- **It acts as you.** Each thing it does runs with your own role and
  checks, as if you had clicked it. It can never do what your account may
  not. If you are signed out, disabled or lose the role, it stops at once.
- **It reads freely and asks before it changes.** Looking things up runs
  at once and shows as a block you can open. Anything that changes
  something stops at an **approval card**.
- **It never touches the most sensitive things.** The root shell, API keys,
  passwords and second factors, linking accounts, and any setting that
  holds a secret are not available to it.
- **It never sees student files or terminals.** It reads what the
  administration pages show: people, courses, workspaces, health, logs,
  backups and settings.

### Set it up

Open **Admin**, then **AI**, under **Site**. Work down the page.

1. **Privacy notice.** Read it. It says what leaves the server (the
   results of what the assistant looks up, which can include real names,
   course names, workspace and process details and log lines), what never
   leaves (file contents, terminal output, students' chat prompts and
   secrets), what is stored (conversations, for 30 days, visible only to
   the person who had them), and who the provider is. Choose **I have read
   this**. Portikus records who accepted it and when. If the notice changes in a
   later version, you are asked again. **After an upgrade that raises the
   notice to version 2, the assistant stops, and so do the price check, the
   alert explanations and the setup help, until an administrator accepts the
   new notice.** Read what changed, then choose **I have read this**. Nothing
   else needs doing.
2. **Provider.** Choose **OpenAI-compatible** or **Anthropic**. The page
   fills in the usual base address; change it only for another hosted
   service that speaks the same interface. Give the **Model** (the page
   offers the provider's list when it has one) and the **Key**. The key is
   write-only: once saved, the page shows only that it is set and its last
   four characters. Use a key made just for Portikus, and set a spending
   limit at the provider too. It is separate from any key you give students
   for their coding agents.
3. **Allow the host.** If the provider's host is not yet on the server's
   list of allowed hosts, the page offers "Portikus will also allow the
   server to reach <host> on port 443". It is ticked by default. Saving
   adds the host the same way **Allowed API hosts** does, as a separate
   change that is logged on its own. Untick it if you prefer to add the
   host yourself.
4. **Limits.** The **Monthly token cap** is for the whole site, 5,000,000
   by default. The **Budget for each conversation** is 200,000 by default.
   A token is roughly three quarters of a word, and every step of a
   conversation re-sends what came before, so long conversations cost more
   than their length suggests. The page shows this month's use. When the
   cap is used up the assistant stops until next month or until you raise
   it. A conversation that reaches its budget says so and asks the person
   to start a new one.
5. **Test.** **Test** asks the saved model to call one tool and use its
   answer. It sends no site data and uses a few hundred tokens. The page
   shows how far it got: connecting, getting a reply, calling the tool,
   using the result. A model that cannot call tools cannot work as the
   assistant, whatever it does in a chat window.
6. **Turn it on.** The **Assistant** switch works only once a key is saved
   and the notice is accepted. Clearing the key turns it off.
7. **Alert explanations (optional).** The **Alert explanations** group,
   below the **Assistant** switch, has two more switches. Both are off
   until you turn them on. See "Alert explanations" below.

### Which models work

Two models are tested. On 16 November 2026 Portikus ran its 31 scripted
tasks on a real site with each of them:

- **Claude Haiku 5.5** (`claude-haiku-5-5`), with the provider set to
  Anthropic. It passed all 31 tasks, counting one retry of each failure.
- **OpenAI GPT-6 Luna** (`gpt-6-luna`), with the provider set to
  OpenAI-compatible and the address `https://api.openai.com/v1`. This needs a
  Portikus version from after 16 November 2026; earlier versions cannot use
  current OpenAI models. It passed 29 of 31, counting one retry of each
  failure. The two it missed were guide questions it answered without naming
  the guide section it used. The larger `gpt-6.1-terra` passed both of those,
  but it has not run the full set.

These are the smallest and cheapest models of each company, so their larger
models should work as well, though they were not run. Other hosted models
may work. Small models sometimes call tools badly, so run **Test** first and
try a few real questions before you rely on one.

A model that runs on your own network or on your own machine cannot be
reached yet: the server may reach only listed hosts on port 443, and the
proxy refuses private addresses and plain HTTP. Portikus refuses such an
address on the page. Hosted OpenAI-compatible services work.

### Using the assistant

Choose **Assistant** in the admin header to open the panel. Your own
conversations are listed newest first, and you can delete any of them. Type
a request and send it. **Stop** ends a turn that is still working. If the
panel says the assistant cannot answer, it names the reason: turned off, not
set up (no provider, address or model), no key, a key that must be entered
again, the notice not accepted, or the month's allowance used up.

- **Approval cards.** A card shows what the operation does, a table of
  exactly what it will use, and its risk. Read it, not the assistant's
  description, because the card is drawn by Portikus from the real operation
  and not written by the model. Choose **Approve** or **Deny**. A denial
  tells the assistant not to try to get the same result another way. A card
  nobody answers expires after 30 minutes.
- **Typed confirmation.** For a destructive operation (one that cannot be
  undone, removes someone's access or loosens a security control) the card
  asks you to type the operation's name, such as `users.disable`. Anything
  else counts as a denial.
- **Many at once.** For a request such as "invite these 30 people as
  students", the assistant shows one card with every row (up to 100) and
  runs each row as its own operation after you approve. A batch of changes
  asks you to type the number of rows; a batch of destructive operations asks
  for the operation's name. One invalid row stops the whole batch before
  anything runs. Invitations have no course, so people invited this way are
  students without course membership.
- **Diagnose.** The **Diagnose** buttons on the Health tab, a workspace, a
  failed job and an alert open a conversation that only reads. Its first
  message reads "Diagnose" and the item, the assistant looks at the
  relevant health, logs and details, which you can open, and then gives the
  most likely cause.
- **Questions about Portikus.** The assistant answers from this guide,
  the operations guide, the install guide and the instructor guide, and
  names the section it used, such as "ADMIN-GUIDE.md § Model prices".
- **A pasted secret is refused.** If a message looks like a secret, such as
  a private key, a bearer token, a password inside a web address, a Microsoft
  Entra or Google client secret, a model provider key or a Portikus API key,
  the assistant refuses it. The message is not stored and not sent to the
  provider, and you are told why. This catches mistakes, not every secret in
  every form, so never paste a secret into a conversation on purpose. Type it
  into the form it belongs to.
- **Text it reads is data.** Names, file names and log lines are written by
  users. The assistant is told to treat them as data, and every change still
  needs your approval, so a student cannot talk it into acting.
- **Instructors.** Instructors get the same panel on the course page, with
  only what an instructor may do, and it answers from the instructor guide
  alone. Asking "Who is stuck?" lists the course's students with their
  failing checks, live help requests and coding-agent use.

Each thing the assistant runs is in **Health, logs and audit** as your own
change, and each call also writes a row named `assistant.used` with the
operation and its result. The audit never holds a conversation, an input or
the model's words.

### What is kept

- Conversations are stored in your database for 30 days after they were last
  used, then deleted. Only the person who had one can see it. Nobody else,
  including an administrator, can read it from Portikus. A person can delete
  their own sooner.
- **Backups hold conversations.** A database dump includes them, so a
  conversation stays in a backup until that backup expires, even after it
  is deleted from the site. Keep this in mind when you decide how long to
  keep backups, and say so in your privacy statement if you need to.
- Portikus never writes a conversation, a prompt or the key to its logs.
- The provider has its own terms and may keep what it receives. Choose one
  whose terms suit your institution.

### Model prices

The **Model prices** tab keeps a table of what each model costs, which the
students' restart estimate reads. A check, which runs by itself about once a
week and which you can start with a button, fetches the provider pricing
pages in the list on the tab, asks the model to read the rows from them, and
shows each row as a proposal beside the row it would replace. Nothing changes
until you accept it, and you are notified when a weekly check finds
changes. A check needs the assistant to be set up and on. You can also add,
edit and delete rows by hand, which is the way to go when a page refuses the
fetch. When you add a page whose host is not on the allowed list, the page
offers to allow it, as for the provider. The check uses tokens from the same
monthly cap, and its model has no access to your site's data. Without a row
for a model, Portikus uses its built-in numbers.

![The Model prices tab: the last weekly check and a table of input and output prices for six Claude and OpenAI models](images/admin-model-prices.png)

A source must be an `https://` address by host name on port 443, and may
carry a query string, as the default OpenAI page does to show its expanded
price table. When an address is refused, the message says what is wrong
with it. A check asks the model to skip any model the page marks as deprecated or
legacy.

Each row has an **input price** and an **output price**, both for a million
tokens, and the cache ratios. You must give an output price whenever you save
a row. A row saved before the output price existed may show it empty until you
edit it. Likewise, an old proposal that has no output price cannot be
accepted until you type one in the box that appears on it, after reading it
from the provider's page.

**The dollar estimate.** The **Built-in assistant** section of **Agent
usage** has an **Estimate** column: what each line cost, worked out from these
rows, with the input, cached and output tokens each at its own price. Read it
as a guide, not a bill. Your provider's invoice is what counts. A line shows a
dash when its model has no row in the table or its row has no output price.
The total under the table adds up only the lines that have a price, and says
the real cost is higher when some lines show a dash. It reads "No estimate"
when none has a price. Dollars are only shown. The limits stay in tokens, so a
wrong price can never let more spending through.

### Alert explanations

When a service stops or a backup fails, Portikus can add a short explanation
to the alert in your notifications: two sentences on the likely cause and
the first thing to check, written by the model, under the label "Explanation
written by AI. It can be wrong." It is **off until you turn it on**, and it
is the one time Portikus calls the model when nobody asked. Read the privacy
notice first. It says what is sent.

The **Alert explanations** group on the **AI** page has:

- **Explain alerts** turns it on. An explanation is written only while the
  assistant itself is on and its notice is accepted.
- **Most explanations a day** is the most Portikus will write in one UTC day,
  from 0 to 100. The default is 5, and 0 writes none. Choose **Save daily
  limit**. It also writes at most one for each alert title in an hour, so an
  alert that repeats does not use them up. Once the daily number is reached,
  new alerts simply get no explanation until the next UTC day, and the alerts
  themselves are unchanged.
- **Add explanations to email and Pushover alerts** also puts the explanation
  in those two kinds of message, under the alert, after the words "AI
  explanation:". It is off by default. Email and Pushover
  leave your site, so turn it on only if your recipients may see text drawn
  from your logs. Those two kinds wait up to a minute for the explanation, then
  go with it or without it. Webhook, ntfy and Teams alerts go out at once and
  never carry it. A Pushover message has a limit of 1,024 characters, so
  Portikus cuts the explanation first, never the alert.

Some things to know:

- **Only new alerts are explained.** An alert is new for 15 minutes. If Portikus
  was down longer than that when the alert was raised, or the feature was off,
  that alert is never explained later.
- **The limit is for each title.** An alert whose title keeps changing is not
  slowed by the one-an-hour rule, so one noisy source can use up the day's
  explanations. Spending stays bounded by the daily maximum and the monthly
  cap.
- **What is sent** to your AI provider for each explanation: the alert's title
  and text, the newest health reading and up to 20 recent error lines from the
  logs, with secrets redacted by the log reader. The lines can still name
  workspaces, paths and people. File contents, terminal output and students'
  chat prompts are never sent. The model has no tools: it cannot look anything
  else up or change anything.
- **The alert about a held slowdown no longer names the student.** It reads "A
  student's workspace stays slowed after a restart"; the **Health** tab shows
  whose it is.

Each explanation is about 5,000 tokens in and a few hundred out, and counts
against the monthly cap. It shows as its own line, **Alert explanations**, in
**Agent usage**, with no person beside it. Each attempt is also written to the
audit trail as `alert.triaged`, done by `system`, with the alert's title and
tone and no other text. A model can be wrong and a log line can be written by a
student, so read the alert and the logs yourself. The explanation is shown as
plain text and never changes anything.

### The weekly digest

Every Monday at 08:00 in the server's own time zone, every administrator gets
one notice titled **Weekly summary** about the last seven days. A site gets its
first one shortly after Portikus is installed or upgraded, not only on the next
Monday. It has four parts, in this order:

- **Audit**, counts of unusual things that happened, each shown only if it
  happened: denied requests; destructive operations done through an API key or
  the assistant; root shells opened; accounts linked (linking acts as the
  other person, so it counts as impersonation); API keys made or rotated;
  administrator or instructor roles granted; and password or second-factor
  resets. It shows counts only, never names. If none happened it says so.
  Use **Audit** to look into any of them.
- **Health**: how much of the time the workspace controller answered, peak
  server CPU, how many requests the API served and how many failed, and how
  often the usage guard throttled, flagged or stopped a workspace.
- **Capacity**: the most workspaces that ran at once, against the number of
  students the server's memory holds (see [CAPACITY.md](CAPACITY.md)).
- **Usage**: people who signed in, workspace starts, coding-agent sessions and
  the built-in assistant's tokens with the dollar estimate. A tiny amount reads
  "under $0.01", and the estimate says it is partial if some models have no
  price.

Portikus writes it itself, with no model call, so it arrives even when the
assistant is off, uses no tokens and has no switch. It is an information
notice, so Portikus never sends it to email or Pushover. Instructors do not get
it.

### If it will not turn on

- **"Read and accept the privacy notice first"** or **"Set the provider's
  key first."** Do what it says.
- **Test fails at "Connect to the provider".** The server could not reach
  the host. Check the base address and that its host is on the allowed
  list (**Allowed API hosts**).
- **Test fails with "refused the key".** The key is wrong, expired or has no
  access to that model.
- **The assistant says the allowance is used up.** Raise the monthly cap, or
  wait for next month.
- **"Save a provider, a base address and a model before turning this on."**
  Fill in all three, then save.
- **The key stopped working after a restore.** A backup restored without
  the server's key file cannot open the saved key, and the assistant says
  the key must be entered again. Save the key again.

## API keys and the MCP server

An API key lets a program, such as Claude Code or Codex, act as you for a
limited set of tasks. It runs the same checks you do: a key can never do
what your own account may not. Only administrators and instructors can make
keys. Students cannot make or hold one. Keys are made, renewed and revoked
in a signed-in browser, never by a key.

![The API keys tab: six keys with their owners, access, state, expiry and last use](images/admin-api-keys.png)

### Scopes

A key has one scope, and each scope includes the ones before it.

| Scope | What the key may do |
|---|---|
| **Read** | Look at things and change nothing: list people, workspaces and courses, read health, logs and the audit trail. The default. |
| **Write** | Also make everyday changes that can be undone: start, stop and restart workspaces, invite students, send reset links, set a course's interface, run a backup. |
| **Destructive** | Also do what cannot be undone, loosens a security control, or removes another person's access: disable or enable a person, grant or take away the administrator or instructor role, change the egress rules, the proxy hosts, the learning system settings or the site settings, archive a workspace or change its quota, limits or guard, rebuild a workspace or reset its Docker, delete backups, and invite an instructor or an administrator. |

Some things no key can ever do, whatever its scope: open the root shell,
manage keys, change a password or second factor, link accounts, or read or
set a secret. A person's files and terminals are not available to keys
either. Each key may make 300 requests a minute.

### Make, renew, rotate and revoke a key

1. Open **Settings**, then **API keys**, and choose **Create an API key**.
   Give it a **Name** that says what uses it, pick its **Access** (the
   scope) and pick **Expires after**, then choose **Create key**.
2. If you sign in with a Portikus password, enter a code from your
   authenticator app in **Two-step sign-in code**, or use a passkey.
   Single sign-on (SSO) and course accounts need no extra step.
3. The secret starts with `portikus_` and is shown only once. Portikus
   keeps only a fingerprint of it. Keep the screen open and connect your
   client first (see "Connect Claude Code and Codex" below): run the
   copied command, then choose **Copy secret** when the terminal waits for
   the key. **I have saved it, continue** closes the screen.

How long a key lasts depends on how you sign in. SSO and course accounts
get 30-day keys. Accounts with a Portikus password choose 7, 30 or 90
days, or never, with 30 as the default. A **Destructive** key lasts 30
days at most, so for that access the choices are 7 or 30 days, with no
"never" and no 90.

A key is **active**, **expired** or **revoked**:

- **Renew** on an active or expired key starts its period again from now
  and keeps the same secret, so nothing in your client changes. If you
  sign in with a Portikus password and have not confirmed a second factor
  in the last 30 minutes, **Confirm it's you** first asks for a code or a
  passkey. Single sign-on and course accounts are not asked. You must be
  signed in as an administrator or instructor. Portikus uses the role you
  had when you signed in; if your sign-in provider gives you the role, your
  session lasts at most 12 hours, so that role is at most 12 hours old.
  Renewing does not ask the provider again. An expired key can be renewed
  at any time. Each key row shows its prefix (**Starts with**) and **Last
  used**.
- **Renew with a new secret…** does the same and also gives the key a new
  secret. The old secret stops working at once. Use it when a key may have
  leaked, then update your client. If you sign in with a Portikus
  password, it asks for a code or a passkey first, as making a key does.
- **Revoke…** ends a key for good. A revoked key can never be renewed;
  make a new one.

Portikus sends you a notice seven days before a key expires, or one day
before for a 7-day key.

### Connect Claude Code and Codex

The address is your site's name followed by `/mcp`.

Claude Code: choose **Copy command** on the new-key screen and run it in a
terminal to add Portikus as an MCP server. The terminal then looks idle: it
is waiting for the key. Press **Copy secret** above, paste the key and press
Enter. The command does not hold the key, so it stays out of your shell
history. The form below is for bash and zsh:

```
read -rs PORTIKUS_KEY && claude mcp add --transport http portikus https://<site>/mcp --header "Authorization: Bearer $PORTIKUS_KEY"; unset PORTIKUS_KEY
```

On Windows, in PowerShell, this form waits for the key the same way, without
showing it, and clears it afterwards:

```
$k = Read-Host -AsSecureString "Portikus key"; $PORTIKUS_KEY = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($k)); claude mcp add --transport http portikus https://<site>/mcp --header "Authorization: Bearer $PORTIKUS_KEY"; Remove-Variable k, PORTIKUS_KEY
```

Codex, in `~/.codex/config.toml`:

```
[mcp_servers.portikus]
url = "https://<site>/mcp"
bearer_token_env_var = "PORTIKUS_MCP_KEY"
```

Then put the key in the `PORTIKUS_MCP_KEY` environment variable before you
start Codex. The tools you see are only those your role and the key's scope
allow. A program that wants a plain web interface instead can read
`https://<site>/openapi.json` and send the same key as `Authorization:
Bearer <key>`.

### Resources and prompts

Besides tools, the MCP server offers two more things, which your program may
show as menus.

- **Resources** are documents the program can load into the conversation.
  `portikus://guides/<FILE>` is one of the guides: this guide, the operations
  guide, the install guide and the instructor guide for an administrator's
  key, and the instructor guide alone for an instructor's. `portikus://health`
  is the current health snapshot, the same reading **Health** shows, and only
  an administrator's key lists it. Every request counts against the key's 300 a
  minute and appears in **Audit** as `api_key.used`. A guide read adds nothing
  else to the audit trail.
- **Prompts** are ready-made requests: `diagnose_workspace` (you give the
  workspace's id) and `diagnose_health` for administrators. `who_is_stuck` is
  for instructors, so an administrator's key does not list it. A prompt only
  supplies the wording. It asks the program to run read operations and report,
  and it changes nothing by itself. A key never lists a prompt its owner may
  not use.

Text in a resource, such as a workspace name or a log line, was written by a
user. The server tells the program to treat it as data, but a program can be
fooled, so give a key the lowest scope that does the job.

### Keys across the site

The **API keys** tab, under **People** next to **Users** (at
`/admin/keys`), lists every key on the site: its **Owner**, **Key**,
**Access**, **State**, **Expires** and **Last used**. Use **Person** to
show one person's keys. You can act on one key, on all of one person's
keys, or on every key.

- **Expire…** on a row, **Expire all of …'s keys…** for the person shown,
  and **Expire every key…** stop keys now but let their owners renew them.
  Use it to make someone sign in again, or when you are not sure a key is
  a problem. The owner gets a notice.
- **Revoke…**, **Revoke all of …'s keys…** and **Revoke every key…** end
  keys for good. Use it for a key that leaked, for a person who should no
  longer have access, or for a key nobody can account for.

If a key was used to give someone the administrator or instructor role, to
invite staff, or to turn a staff account back on, the Expire or Revoke
confirmation lists each of those changes that is still in effect, under
**Staff changes made with this key** (or **these keys**), with a box ticked to undo it. Undoing
takes the role back, cancels the invitation, or turns the account off
again. Untick the ones to keep. The result says how many changes were
undone, and lists any that could not be, with the reason.

A whole-server restore revokes every key; make new ones afterwards.
Portikus revokes all of a person's keys when you disable them (this
includes removing a Portikus password account), when their password or
second factor is reset (a forgot-password reset too), when you change the
email of a Portikus password account, and when you demote them to
student. It also revokes them when the person next signs in and the sign-in
provider or learning system now says they are a student.

**When someone leaves, disable them in Portikus.** Removing them at your
sign-in provider or learning system is not enough on its own: until
Portikus sees it, at the person's next sign-in, their keys keep working
until they expire. For SSO and course accounts that is at most 30 days,
because renewing needs a signed-in session. Keys made with **Never** stay
until someone revokes them or the person is disabled or demoted, so look
over the list from time to time for keys with no expiry or no recent use.

A key may invite students if it has **Write** scope. Inviting an instructor
or an administrator needs **Destructive** scope, because the new account
outlives the key.

**Audit** shows every request a key makes as `api_key.used`, with the
operation and its result. Its **Via** column reads **Session** for a change
made in the browser and **API key** with the key's first characters for a
change made by a key. One exception: when a key goes over its 300 requests
a minute, only the first refused request in that minute is logged, and none
is audited.

## Roles

Administrators and instructors come from your sign-in provider's groups, or
are granted in Portikus with **Promote** and **Make instructor**. Only
single sign-on (SSO) accounts can be granted a role in Portikus; course
accounts get theirs from the learning system. You can take away only a role
that was granted in Portikus, and you cannot demote yourself. Instructors
see a **Course** page for the courses they teach; what they can do there is
in [INSTRUCTOR-GUIDE.md](INSTRUCTOR-GUIDE.md).

## What administrators cannot see

You see a workspace's CPU, memory, disk, port numbers and short process
names. You never see a student's files, terminals, commands or prompts, and
Portikus does not record them.
