# Instructor guide

This guide is for instructors who teach with Portikus through a learning
management system (LMS), such as Canvas or Moodle. Administrators can teach
too, and the same pages work for them. Running the site itself is in
[ADMIN-GUIDE.md](ADMIN-GUIDE.md).

Portikus has the same help built in: **For instructors** on the Help page.

## The Course page

Once you open Portikus from a course you teach in your learning system, a
**Course** link appears in the header of your workspace. It opens the
course's page in a new tab. At the top, **Class now** sums up your
students in a sentence and a row of dots, one per student: amber waiting
for help, red a workspace error, green running, blue starting or stopping,
a hollow ring stopped and a dashed ring with no workspace yet. A student
waiting for help shows amber whatever their workspace is doing. **Live help**
sits beside it. Below, **Members** lists the course's people with their
role, last launch and workspace state.

![The Course page: a class summary, the Live help requests with Join buttons, and the course's members with their workspace states](images/instructor-course.png)

**Remove from course**, in the menu at the end of a student's row, takes
them out of the course. Their account, workspace and
files stay. They stay removed even if they open Portikus from the course
again, or link their course account to their single sign-on account, and
their row shows when they were removed. **Lift removal** in
the row's menu undoes it; they come back the next time they open Portikus
from the course or the roster syncs. Only
students can be removed; instructors are changed in your learning system.

## Roster sync

The list comes from your learning system's roster, the list of people
enrolled in the course. Portikus refreshes it when you open the page, at
most once an hour, and **Sync roster** refreshes it at once. Portikus also
syncs every open course each night at 04:00 server time. The page shows
when it last tried and how it went. If someone opens Portikus from the
course while a sync runs, the sync may answer "The course changed during
the sync. Try again."; press **Sync roster** again.

- People on the roster who have never opened Portikus show as **Not
  started**. They have no account or workspace yet.
- Someone who has left the course in your learning system leaves the page
  too, instructors included. Their account, workspace and files stay.
- A roster role changes only the course role. The account's role changes at
  the person's next launch.
- An empty roster, or one the learning system would not send, changes
  nothing. A roster that would leave the course with no instructor who has
  opened Portikus is refused and changes nothing.

If your learning system is not set up for roster sync, the page says so and
lists only the people who have opened Portikus from the course.

**For the operator.** Roster sync needs a token address (`authTokenUrl`) in
the learning system's registration ([OPERATIONS.md](OPERATIONS.md), "The
platforms file"). Portikus reaches the learning system through its outgoing
proxy, and setup allows each platform's keyset and token hosts. The roster
address arrives in each launch, and on some systems it is on another host.
If so, list its origin in the registration's `serviceOrigins`, or Portikus
will not send it the roster credential, and add the host to
`portikus_egress_extra_hosts`
([OPERATIONS.md](OPERATIONS.md), "Adding a host") and run setup again, or
roster sync reports that it could not fetch the roster.

## Closing a course

At the end of term, **Close course** at the top of the Course page closes
it, after you confirm. The page then shows a **Closed** badge and the date.
Closing ends the course's live help, and students can no longer share
projects or ask for live help in it. A student whose every course is closed
sees only a **Your course has ended** page listing their projects, each with
**Download** for a zip file. A student who is also in an open course keeps
normal access. You keep the Course page, its roster, history and existing
shares, and your own starter links still work for you. **Reopen course**
undoes it, and students get their normal access back.

## Choosing your students' interface

Under **Student interface** on the Course page you choose what your students
see. The choice saves as soon as you make it.

- **Agentic** is the whole interface. It is the default.
- **Traditional** hides the Claude Code and Codex launchers, the Docker
  controls and the system ports in the Running pane. Code help in the editor
  stays on.
- Traditional only hides controls. It never blocks anything: a student can
  still run any command in a terminal, and the workspace is the same.
- Students see a change the next time they load the page or return to the
  window. A student in several courses gets the fullest interface among
  them, so one Agentic course is enough to show everything. You and other
  instructors always see the whole interface.

Administrators can change any course's interface too, on the **Sign-in**
administration tab.

## Starter projects from the learning system (Deep Linking)

You can add a Portikus link to a course that drops each student into a
starter project. Deep Linking is the LTI feature that lets a learning
system place such a link. The learning system must have Portikus registered
with its Deep Linking placement turned on (in Canvas, the Link Selection or
Assignment Selection placement; in Moodle, "Supports Deep Linking" with the
content selection URL `https://<site>/lti/launch`).

1. In the learning system, add an external tool link and choose Portikus.
   Portikus opens in a new tab with a picker. Only instructors may use it.
2. Choose a project template, or type a public `https://` repository
   address. Private repositories and `ssh` addresses are not offered.
3. Name the project, then press **Return to your course**.

A student who opens the link gets the project created in their workspace
the first time. Later launches open the same project. If the student
already has a project of that name, Portikus opens it and never overwrites
it; if it is archived, the student is told so.

## Draft a project's checks and starter files with a coding agent

A **check** is a command that tells a student whether their project works,
such as `npm test`. Checks live in a file named `.portikus/checks.json` in the
project. A **starter project** is the project students begin from. You can
ask Claude Code or Codex in your own workspace to draft both from your
assignment description, then read what it wrote, run the checks yourself and
edit anything you do not like. Portikus's built-in assistant does not do this.
The coding agent works in your workspace, so you see every file it writes
and Git records it.

1. Open a new project in your own workspace. From the **New tab** menu, open
   **Claude Code (GUI)** or **Codex (GUI)**, or start `claude` or `codex` in
   a terminal. You sign in to the agent with your own account, as students do.
2. Paste the assignment description and say what you want. For example:

   > Here is an assignment for my students: *(paste it)*. Make this folder a
   > starter project. Write the starter files with the structure students
   > should begin from, leaving the parts they must write as clearly marked
   > gaps. Then write `.portikus/checks.json` with checks that tell a
   > student whether each part works. Read `.portikus/README.md` first for the
   > format. Do not put the answers in the starter files.

   The README that every new project holds under `.portikus/` explains the
   `checks.json` format to the agent: a list of checks, each with a short
   `id`, a `name` and one `command`, which passes when it exits with code 0.
3. **Read what it wrote.** Look for checks that always pass, checks that pass
   on the starter files before the student has done anything, and answers
   that leaked into the starter. A check that is too strict or too loose will
   confuse students more than no check.
4. **Run the checks.** Open the **Checks** tab and press the run button beside
   each one. On the untouched starter, the checks for work still to be done
   should fail, with output a student can understand. Then try them against
   your own solution and see them pass. Use **Edit checks**, or ask the agent,
   to change what is wrong.
5. **Publish the starter.** Push the project to a public Git repository. In the
   learning system, add a Portikus link whose starter is that repository's
   `https://` address (see "Starter projects from the learning system").
   Students get the starter and its checks the first time they open the link.

Checks run real commands in the student's workspace, so keep them to the
tools the workspace has. Nothing the agent writes reaches a student until you
publish it. Coding agents make mistakes, so do the run in step 4 every time.

## Coding-agent use in your course

The Course page shows how much each person in the course used Claude Code
and Codex over the last 7, 30 or 90 days: sessions, tokens, the estimated
cost and lines added and removed. The cost is what the same use would cost
at API prices, not what a subscription pays; Codex shows no cost. The counts
cover each person's use across all their work, including work outside
this course, not only what they did for it.

These are counts only. You never see anyone's prompts, the agents' answers
or their code. The counts come from the student's own workspace, so a
student can change them: use them to start a conversation, never to grade.
Students are told in Help that instructors see these counts.

## Projects students share with you

You see a student's project only when the student shares it with you, from
the project's menu (**Share with my instructors…**). You cannot open it on
your own. While a share is open, the Course page shows a **Shared project**
link on that student's row. Opening it shows the project's files, Git
status and changes, and the latest check results.

![A student's shared project, read only: the file list, the changes and the check results beside app.py](images/instructor-share.png)

- The view is read-only. You cannot change files, run anything, or see the
  student's terminals, previews or secret files such as `.env`.
- The share ends after 24 hours or when the student stops it. The student
  sees who looked, and gets a notification the first time you open it.
- If the student's workspace is stopped, the view says so. Opening it never
  starts the workspace.

## Live help in a student's terminal

A student can ask you for live help in one of their projects. Only the
student can start it, and only for an instructor of one of their courses.
You get a notification, and the session is listed under **Live help** on
the Course page.

![The Live help list: three students waiting, each with project, mode and workspace state, and the next student's details with a Join session button](images/instructor-live.png)

![The live-help session page: the student's terminal, the mode it is in, and the Previews list](images/instructor-live-help.png)

- Opening a session shows the student's terminals in that project as they
  are now, and what happens in them from then on. You do not see what
  scrolled past before you opened it.
- The page always says which mode you are in. **Viewing only** means
  nothing you type is sent. **Typing allowed** means what you type runs in
  the student's shell, as the student. Only the student can switch between
  the two, and the terminal reconnects when they do.
- The terminal keeps the size of the student's window and scrolls if yours
  is smaller. Press Alt+Shift+Q to move the keyboard out of it. While you
  can only view, Tab moves out of it too.
- **Previews** lists what the student's workspace is serving. Each opens in
  a new tab. It is the student's code running in your browser, so open only
  what you need. Close a student's preview tabs before you help the next
  student.
- If you are also an administrator, help students from a separate account
  that is only an instructor, unless your site serves previews on a domain
  of their own. Otherwise a preview runs the student's code in your browser
  on the same site as Portikus, so keep that code away from an
  administrator's sign-in.
- If the student closes their workspace in every browser, or it stops, the
  page says the student is away and reconnects when they return.
- A session ends when the student ends it, when you press **Leave
  session**, when the project is archived, or after an hour. Your view
  closes at once.

## The built-in assistant

If your administrator has turned it on, the Course page has an
**Assistant** button. It opens a panel where you ask in plain words, such as
"who is stuck?" or "how do I share a starter project?", and it looks things
up for you. If the site has not turned it on, the panel says why.

- **It acts as you.** It can only do what you can do in your own courses,
  with the same checks, as if you had clicked it.
- **Changes need your approval.** It looks things up on its own, but
  anything that changes something stops at a card showing exactly what it
  will do. Choose **Approve** or **Deny**. For a destructive change the card
  asks you to type the operation's name before you can approve. Read the
  card, not the assistant's description of it.
- **It answers from this guide.** It names the section it used.

### Who is stuck?

The Course page lists students who may be stuck, most likely first, with the
reason and their last activity. A student appears when they have:

- three or more failed checks in a row, counted only on projects the
  student has shared with you;
- a live help request open now, or one in the last 7 days; or
- no activity in the last 7 days.

You can also ask the assistant "who is stuck?" It adds each student's
coding-agent use (sessions and tokens) over the last 7 days, counted across
all their work, not just this course. These are counts and times only.
Like the agent counts, use them to start a conversation, never to grade.

### Who is stuck? from Claude Code or Codex

If you have connected Claude Code or Codex to Portikus with an API key (see
"API keys and the MCP server" below), your program may list a prompt named
`who_is_stuck`. It asks for the course's id, which the program can look up
for you. Choosing it asks the program to read the same list the Course page
shows, using your key, and tell you who may need help and why. It only reads,
and it reaches only your own courses. The prompt is for instructors, so an
administrator's key does not list it.

Your program may also offer the instructor guide as a resource, so it can
answer questions about Portikus from this text.

### What is kept and what is sent

- Your conversations are kept for 30 days after you last used them, then
  deleted. Only you can see them; you can delete one sooner.
- To answer, Portikus sends your messages and what the assistant looked up
  to the site's AI provider. That includes real names and course activity.
  It never sends file contents, terminal output, students' chat prompts or
  secrets.

## API keys and the MCP server

An API key lets a program, such as Claude Code or Codex, act as you. You
can make keys if you teach with Portikus. A key runs the same checks you
do, so it reaches only your own courses. It cannot see another
instructor's course, a student's files or terminals, or anything an
administrator alone may do. Students cannot hold keys, and a key can never
make or renew keys; that is done in your browser.

A key has a scope. **Read**, the default, lets the program look at your
courses: their people, roster, shared projects, live-help sessions and
agent use. **Write** also lets it do things you could undo, such as syncing
a roster or setting a course's interface. **Destructive** is for what
cannot be undone and rarely applies to a course.

### Make, renew, rotate and revoke

1. Open **Settings**, then **API keys**, and choose **Create an API key**.
   Give it a **Name** for what uses it, pick its **Access** (the scope) and
   **Expires after**, then choose **Create key**. A key from a course or
   single sign-in session lasts 30 days. If you sign in with a Portikus
   password, you choose 7, 30 or 90 days, or never (7 or 30 for a
   **Destructive** key, which lasts 30 days at most), and enter a code in
   **Two-step sign-in code** or use a passkey.
2. The secret starts with `portikus_` and is shown only once. Keep the
   screen open and connect your client first (see "Connect Claude Code and
   Codex" below): run the copied command, then choose **Copy secret** when
   the terminal waits for the key. **I have saved it, continue** closes the
   screen.
3. **Renew** restarts a key's time and keeps the same secret, so nothing in
   your client changes. If you sign in with a Portikus password and have not
   confirmed a second factor in the last 30 minutes, **Confirm it's you**
   first asks for a code or a passkey. You can renew an expired key at any time, as long
   as you are signed in and Portikus has you as an instructor. If you teach
   again next semester, sign in and renew.
4. **Renew with a new secret…** also changes the secret. Use it if a key
   may have leaked, then update your client. If you sign in with a Portikus
   password, it asks for a code or a passkey first.
5. **Revoke…** ends a key for good, and it cannot be renewed.

Portikus sends you a notice seven days before a key expires, or one day
before for a 7-day key. An administrator may expire or revoke your keys, and
you are told when they do. A key also ends if you are disabled, if your
password or second factor is reset, or if you stop being an instructor.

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

Put the key in the `PORTIKUS_MCP_KEY` environment variable before you start
Codex. Keep a key as private as a password: do not paste it into a chat
or commit it to Git.
