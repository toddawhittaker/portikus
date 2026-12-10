# Portikus walk-through video: storyboard

A guided tour for students who are about to use Portikus for the first
time. It follows one sitting in a workspace: clone a portfolio site, look
around, set up checks that run it, use Claude Code to add to it, and
package it in a Docker container. A narrator explains each step as it
happens, the way an instructor would at the front of a lab. It is a how-to, not an advert.

Every frame is the real product driven by a script. Nothing is mocked up
or edited by hand.

Status: draft for review. No code is written yet.

## How it gets made

The recording method comes from Foreman's demo
([../foreman/e2e/demo/](../../../foreman/e2e/demo/)), with two changes:
narration instead of music, and no on-screen captions.

1. **A Playwright spec drives the real app** (`e2e/demo/walkthrough.take.ts`).
   Each scene is a function that clicks and types. Controls are found by
   role and label, as the tests do, so a renamed button stops the run at
   that scene instead of recording the wrong thing.
2. **Chrome records its own frames** through the DevTools screencast at
   1440 x 810 CSS pixels and 4/3 scale, which gives 1920 x 1080 frames
   with readable text. The workspace is in the dark theme. A busy page
   can draw a second or more after its content changed, so a beat starts
   only once the page has drawn what it names (`painted()` in
   `director.ts`).
3. **A drawn pointer** glides to each control and ripples on a click,
   because a scripted browser shows no mouse.
4. **Narration sets each scene's length, but Quentin is voiced only
   once.** The script below is split into one clip per scene.
   - *Draft narration*, used for every take until the script is final:
     a free local voice, Kokoro's `am_fenrir`, run on linux-dev's GPU
     (Kokoro 0.9.4, installed with pip, no account), reads each clip with
     a 0.45 second pause between sentences, at one fixed speed (1.1) that
     averages about Quentin's measured 170 words a minute. No clip is
     stretched or squeezed, so the voice keeps one natural pace from beat
     to beat, as Quentin's will. Reviews hear real speech, and ElevenLabs
     is never called.
   - *Final narration*, once the script is frozen: one ElevenLabs run
     voices every clip (about 9,700 characters), saved by a hash of its
     text, voice and settings, so a clip is never paid for twice. The
     generator calls ElevenLabs only when asked by name (`NARRATION=final`)
     and refuses to voice a clip it already has.
   - *Final take:* one more recording, paced to the real clips. Recording
     costs no ElevenLabs credit, only a little Claude usage.

   - *Pronunciation:* before voicing, file names and code words are
     respelled in the spoken text only: `README.md` is said "read me dot
     M D", `resume.ts` "résumé dot T S", `/compact` "slash compact", and
     so on (`PRONUNCIATIONS` in `narration/narrate.py`). Kokoro gets exact
     phonemes where a respelling is not enough; ElevenLabs gets the plain
     respelling. The subtitles keep the written words.

   - *Hints:* a name the viewer sees on screen is marked in the script
     in bold, such as **Ask**. For the draft voice it becomes
     `"[Ask](+2),"`: quotes and a comma for a short pause, plus Kokoro's
     stress mark (Todd's pick, 2026-12-09). For ElevenLabs the bold is
     removed, since Quentin stressed these names well on plain text. The
     subtitles get plain words.

   - *Beats:* each paragraph of a scene's narration (the `>` blocks
     split by a blank `>` line) is its own clip, a "beat". The scene
     script starts each beat at the moment its action begins on screen
     (`d.say(n)`), once the thing it names is on screen, and waits for
     the previous beat to finish before starting the next. So the
     narrator never talks about something before the viewer can see it.
     The storyboard's paragraphs are written in the order things happen.
   - *Holds:* where the app sits idle, the recorder simply waits for the
     narrator. Where Claude or a build keeps changing the screen, it
     holds the picture instead (`d.hold()`): the video freezes on a calm
     frame until the beat has finished, then carries on. The freeze is
     added after recording, in the frame list, with no effect on it, and
     no typing sound falls inside one.
   - *Pauses:* a scene that ends a topic is followed by at least two
     seconds of silence (two and a half before Claude arrives in scene
     8), made by holding its last frame; scenes that flow into the next
     have none. The list is `pauseAfter` in `walkthrough.take.ts`.
     Within a scene, and after the title card, a beat starts at least
     `breath` (0.6 s) after the last one's words end.
5. **Slow waits are sped up.** A wait wrapped in `d.fast(...)` plays eight
   times faster (`npm install`, a Claude turn). The narration keeps
   talking over it at normal speed, and the narrator says so. If the wait
   would outlast the narration, it plays faster still, ending a second
   after the narrator stops, so there is never more than a moment of
   silence while Claude works.
6. **`build.sh` assembles it with ffmpeg** for YouTube: the frames, a
   title card at each end, each narration clip placed at its scene's
   start, loudness evened out to -14 LUFS (YouTube's playback level),
   1920 x 1080 at 60 fps, H.264 with AAC audio.
7. **Subtitles and chapters come for free.** The script text and the scene
   start times give a separate `.srt` subtitle file to upload with the
   video, and a description file whose chapter list starts at 0:00, so
   viewers can turn captions on and jump to a part.
8. **`make demo-check`** runs the scenes without recording and saves a
   screenshot of each, for quick review before a full take.
9. **The finished video is committed** in [docs/video/](../../docs/video/)
   with its subtitles, chapters and YouTube thumbnail (made from
   [thumbnail/](thumbnail/thumb.html)), and the paid
   narration in [narration/final/](narration/final/manifest.json). To
   rebuild it, run `make demo DEMO_NARRATION=final`: it reuses the
   committed clips, so only a beat whose words changed costs credit
   ([narration/README.md](narration/README.md)). It is published at
   https://youtu.be/BrxBbqJsLeE. The `demo-video` skill holds the edit loop.

## The portfolio site

A small private repository made for the video,
**github.com/kitestringlabs/demo-portfolio** (created 2026-12-09): a
one-page personal portfolio for a made-up student, **Riley Chen**, a
third-year computer science undergraduate (he/him).

- Vite and TypeScript, with the Inter font. The page's content lives in
  `src/data/resume.ts`: name, headline, contact line, an About section,
  an Experience timeline (each job has a title, employer, location,
  dates and points), Projects cards, Education and Skills.
  `src/render.ts` turns it into the page. Riley studies at Franklin
  University in Columbus, Ohio (Todd's institution).
- A profile photo, `src/assets/riley-chen.jpg`: an invented person made
  by Codex's image generator, shown as a circle beside his name.
- The Experience list holds two older jobs, both before summer 2026, so
  the internship added in scene 11 goes on top.
- Vitest tests check that every job and project appears and that jobs are
  newest first. ESLint for lint. `tsc && vite build` for the build.
- One planted error: an unused import in `src/main.ts`, with
  `noUnusedLocals` on in `tsconfig.json`, so it breaks the build. It
  gives the Problems tab something real to show, and the student fixes
  it by hand before setting up checks.
- `vite.config.ts` already accepts the preview host, so the preview never
  shows Vite's "blocked host" page.
- No dark mode yet, no `Dockerfile`, and no `.portikus/checks.json`.
  All three get added on camera.
- The video pushes to it, so every take changes it. The starting commit
  is tagged `demo-start`, and the setup before each take force-pushes
  `main` back to that tag, off camera.

## Starting state (seeded before recording)

- A student account (Riley's) signed in, dark theme, workspace stopped,
  so the video opens on the workspace starting.
- Two older projects in the list, `hello-python` and `lab-02-html`, so it
  does not look empty.
- Claude Code signed in inside the workspace with the long-lived token
  from `claude setup-token` that Foreman's video uses
  (`~/.config/foreman/demo-claude-token`, Todd approved 2026-12-09). The
  setup writes, as the student, with the token sent over standard input:
  - `~/.claude/settings.json`, merged into the seeded file, mode 600:
    `"env": {"CLAUDE_CODE_OAUTH_TOKEN": "<token>"}`. The GUI chat and
    terminals both pick it up, and it survives a workspace restart.
  - `~/.claude.json`, merged: `"hasCompletedOnboarding": true`, and the
    project folder marked trusted (`projects.<path>.hasTrustDialogAccepted`;
    the trust key is not yet tested), so Claude Code in a terminal opens
    signed in with no first-run menu or trust prompt.
- Claude's allow rules, so only the permission cards the narration talks
  about appear (Todd, 2026-12-09: many approvals are tiresome to watch).
  `~/.claude/settings.json` gets `permissions.allow` for read-only and
  build commands: `git status`, `git diff`, `git log`, `git show`, `git
  branch`, `git remote`, `git rev-parse`, `git add`, `ls`, `cat`, `head`,
  `tail`, `curl`, `sleep`, `node --version`, `npm run lint`, `npm run
  build`, `npx tsc`, `npx vitest`, `docker build`, `docker run`, `docker
  ps`, `docker images`, `docker image ls`. Not allowed, so they still
  ask on camera: `npm test` (scene 9's card), `git commit` and `git
  push` (scene 16's two cards). A chained command (`a; b` or `a && b`)
  is not covered by the rules, so every prompt that runs commands says
  "Run each command on its own; don't chain commands." The prompts also
  tell Claude what not to run. Target: in the whole video, only scene 9's plan
  approval and test card and scene 16's commit and push cards.
- The plan figure in the status bar ("Claude 26%"): this token cannot
  read plan usage, so the chat alone leaves it blank. One Claude Code turn
  in a terminal fills it, through its status line, but the figure is lost
  on every workspace restart. So, once the workspace has started in scene
  1, the setup runs one hidden turn ("Reply with the word ready.") in
  Claude Code on a private tmux socket, which opens no tab. It takes about
  30 seconds, long before scene 8 points at the figure. Checked on the
  rehearsal VM, 2026-12-09.
- Riley belongs to one open course, so sharing with instructors (scene
  19) needs no course choice.
- Git can clone and push the private demo repository: a fine-grained
  GitHub token, `portikus-demo-video`, that can read and write the
  contents of `kitestringlabs/demo-portfolio` and nothing else. It is
  kept on linux-dev at `~/.config/portikus-demo/github-token` (mode
  600). Before each take the setup writes it into Git's credential store
  inside the workspace (`credential.helper store`). It never appears on
  screen, and it is revoked when the video is done. Checked 2026-12-09:
  it reads, creates and deletes a branch on the demo repository, and is
  refused on other repositories.
- Git knows who Riley is: the setup runs `git config --global user.name
  "Riley Chen"` and sets an `example.com` email. Without it, Claude's
  commit in scene 16 fails with "Author identity unknown".
- The setup runs its commands as the student with `runuser -l student -c
  ...`, which keeps the `docker` and `sudo` groups; a bare command into
  the container drops them and Docker refuses access.

## Scenes and narration

Times are rough screen times. The narration is the script to be voiced.
"You" is the student watching.

### Title card (5 s)

Portikus wordmark. **"Getting started with your Portikus workspace."**
Under it: **"A tour for students."**

> In this video we'll walk through a first session in Portikus, from
> cloning a project to pushing a finished change to GitHub.

### 1. The workspace at a glance (50 s)

*On screen:* Portikus opens on "Starting your workspace": connecting,
starting, then reopening tabs (sped up if it takes more than a few
seconds). The workspace appears, open on `lab-02-html`. The pointer circles
each area in turn: Projects on the left, the work area in the middle, the
right pane's tabs, the status bar.

> Portikus gives you your own Linux machine that you use from the
> browser. When you open Portikus, your workspace starts up. It usually
> takes a few seconds. It stops on its own a while after you leave, and
> your files stay there between sessions, so you can pick up where you
> left off from any computer.
>
> On the left are your projects. Each project is a folder. The middle is
> where your work happens: terminals, files, chats with Claude, and
> previews of your web apps. On the right are your files, your checks,
> the programs you have running, and a monitor. Along the bottom, the
> status bar shows your project and your Git branch.

### 2. A real Linux terminal (45 s)

*On screen:* **Open a terminal**. Types `fastfetch`; the system summary
draws in. Terminal menu, **Split right**. Types `btop` in the new pane;
graphs start moving. **Alt+Shift+Q** moves focus out of the terminal to
the tabs; then the pointer clicks into Files, the other way out.

> Let's open a terminal. This is a real shell, not a simulation.
> `fastfetch` shows what you're running on.
>
> You can split a terminal to see two things at once. I'll split right
> and start `btop`, which shows what the machine is doing, live.
>
> Full-screen programs like this work just as they would on your own
> computer. One tip: while you're in a terminal, the Tab key belongs to
> the shell. To move out of it, press Alt, Shift and Q, or just click
> somewhere else with the mouse.

### 3. Clone a repository (40 s)

*On screen:* **+** beside Projects, **Clone repository…**. Pastes the
GitHub URL; the name fills in as "Demo Portfolio", and the student
selects it and types "Riley Chen: portfolio", the name every later scene
shows. The folder follows the name, `~/projects/riley-chen-portfolio`.
**Clone**. Cloning sped up. The project
opens; the status bar shows `main`; Files lists the tree.

> Some of your coursework might start from a Git repository. Choose the
> plus beside **Projects**, then **Clone repository**, and paste the address.
>
> Portikus suggests a project name from the address, and you can change
> it. I'll call it Riley Chen: portfolio.
>
> This is Riley's portfolio site, a small web page with a résumé and a
> few projects. Once it's cloned, it opens as its own project. The status
> bar shows we're on the main branch.

### 4. A terminal in your project, and sudo (55 s)

*On screen:* **+** on the tab bar, **Terminal**. A new terminal opens in
the portfolio's folder (the btop terminal stays with `lab-02-html`).
`sudo apt install -y tree`, then `tree -L 2`. Then `npm install`
(about 2 seconds on the rehearsal VM).

> Each project has its own tabs, so let's open a terminal here. It
> starts in the project's folder.
>
> You can install Linux programs with sudo, just as on your own machine.
> I'll add `tree`, which draws a folder as a tree. One thing to know: if
> your workspace is ever rebuilt, programs you added this way are not
> kept. Portikus tells you which ones, and gives you the command to put
> them back.
>
> Before the site can run, it needs its packages: `npm install` fetches
> them.

### 5. Look around the files (60 s)

*On screen:* the `src` and `data` folders open in Files, then
`README.md` opens with its Markdown preview beside it.
`src/data/resume.ts` opens. Pointer rests on `Job`; the code help hover
shows its type. **Find in files** for `Projects`. The finished tabs
close in scene 6, once the line is deleted.

> **Files** on the right shows the project's folders. Choose a file to open
> it. A Markdown file like the README shows a preview next to the source.
>
> The site's content lives in `resume.ts`. For TypeScript and Python, the
> editor helps as you go: rest the pointer on a name to see what it is,
> and you get suggestions as you type. The editor saves on its own a few
> seconds after you stop typing.
>
> The magnifier at the top of Files searches every file in the project,
> and lists each match.

### 6. Problems, fixed by hand (40 s)

*On screen:* `src/main.ts` open. An underline on an import. The
**Problems** tab lists it. Choosing it jumps to the line. The student
deletes the line. The error clears.

> Notice the underline in `main.ts`. The **Problems** tab lists every
> error and warning in the files you have open. Choose one to jump to it.
>
> This import is never used, and this project treats that as an error,
> so the build would fail. That's a quick fix, so I'll just delete the
> line. You don't need an AI for everything.

### 7. Set up and run checks, including the dev server (85 s)

*On screen:* **Checks**, empty. Pencil, **Edit checks**. Adds **Tests**
`npm test`, **Lint** `npm run lint`, **Build** `npm run build` and **Dev
server** `npm run dev`. Saves. Files shows `.portikus/checks.json` marked
**U**. Starts Tests, Lint and Build together; all pass.
Runs **Dev server**: it stays running, its output shows Vite's address,
and **Running** lists port 5173. **Preview** opens the site in a tab.

> Checks are the commands you run over and over, such as your tests.
> Open **Checks** and choose the pencil to set them up. I'll add the tests,
> the linter, the build, and one more: the development server.
>
> They're saved in a file in your project, so they travel with it in Git.
> The U beside it means Git hasn't seen this file before.
>
> Now each one runs with a click, and you see its real output.
>
> Tests, lint and build all pass. That's our starting point.
>
> A check doesn't have to finish. The dev server keeps running here
> until you stop it, and you can still read its output. As soon as
> something is listening on a port, it shows up under **Running**. Choose
> **Preview** to open it in a tab. Only you can open your previews, after
> signing in; there are no public links.

### 8. Meet Claude Code (55 s)

*On screen:* the pointer rests on the Claude plan figure in the status
bar, such as "Claude 26%". **+** on the tab bar; the menu shows its six choices,
Codex's two among them. Chooses **Claude Code (GUI)**. Opens **Chat
options**; points at the model and the effort, then opens the permission
menu and points at each mode as its own beat starts.

> Now let's bring in Claude Code. You can run it in a terminal, or as a
> chat tab with buttons and formatted replies. We'll use the chat. The
> status bar shows how much of your Claude plan you've used this week.
>
> **Chat options** sets the model, how hard Claude thinks, and how much it
> can do without asking you.
>
> **Ask** checks with you before every edit and command.
>
> **Accept edits** lets it change files but asks before running commands.
>
> **Plan** lets it read and plan, but change nothing until you approve.
>
> **Auto**, where a new chat starts, runs what Claude judges safe and asks
> about the rest.
>
> **Bypass** never asks; leave it alone until you know why you'd want it.
> Start careful. You can always give Claude more room later.

### 9. Plan a dark mode switch (75 s)

*On screen:* sets **Plan**. Types: `Add a light/dark mode switch to the
site header. It should remember the choice. Keep it small: colour
settings in style.css and one button. To check it, run npm test and
nothing else. Run each command on its own; don't chain commands.` Claude reads files (sped
up, folded into "Worked for"). The plan appears with an approval card.
Chooses **Yes, and accept edits**. Claude edits files.
It asks to run `npm test`; a permission card; **Allow**. The reply lands
with a files-changed list.

> Let's ask for something bigger: a light and dark mode switch. In **Plan**
> mode, Claude reads the code and proposes what it will do, without
> changing anything yet. We'll speed through its reading.
>
> Here's the plan. It's short and it touches the files I'd expect.
> I'll approve it and switch to **Accept edits** in the same click, so
> Claude can make the edits.
>
> Now it wants to run the tests. Because we're in **Accept edits**, it asks
> first. That card is your chance to say no.
>
> When it's done, you get a summary and a list of the files it changed.

### 10. Read the diff (40 s)

*On screen:* chooses a project file in the files-changed list, one with
both removed and added lines (never Claude's plan file, which opens
nothing); the diff opens with red and green lines in view. Files shows **M** marks and dots on changed folders. Switches to
the preview; clicks the new switch; the site flips to light and back.

> Always read what an agent changed before you keep it.
>
> Choose a file to see its diff: red is removed, green is added. In Files, an M means
> modified, and a dot on a folder means something inside it changed.
>
> And here it is in the preview. The switch works, and the page updated
> on its own.

### 11. Point at what you want changed (60 s)

*On screen:* preview toolbar, **Pick an element**; clicks the Experience
section. It lands in the chat. Types: `Add my summer internship:
Software Engineering Intern at Initech in Austin, Texas, May to August
2026. I fixed
Y2K38 bugs, moving 32-bit timestamps to 64-bit in the billing system,
and wrote tests that set the clock to 2038. Just update the data file;
don't run anything.` Claude's turn sped up. The
preview reloads with the internship at the top of the list, and the page
scrolls smoothly until the new entry sits in the middle of the frame.

> Sometimes it's easier to point than to explain. **Pick an element** lets
> you click part of your page and send it to Claude, so it knows exactly
> what you mean.
>
> Riley spent the summer interning at Initech, fixing the year 2038
> bug, when old 32-bit clocks run out. I'll pick the Experience section
> and describe the job in plain words. Claude finds where the content
> lives and adds it, in the right order.
>
> There it is at the top of the list.

### 12. Claude packages it in a Docker container (90 s)

*On screen:* in the chat: `Write a Dockerfile that builds the site with
node:24-alpine and serves it with nginx:alpine, and a .dockerignore.
Then build the image as portfolio and run it on port 8080. Don't add
checks. Run each command on its own; don't chain commands.` The `docker build`, `docker run` and `docker ps` commands are in
the allow list, so this turn needs no permission card and Claude stays
"Working" while the student is away. The student sends the prompt with
Enter and switches to the Preview tab of the dev server at once: a stop
or a question Claude raises while its chat is in view counts as seen and
pops up nothing. On the preview the student opens the Videos page, and
the picture holds there until the narrator has finished.
The agent's row under the project shows "Working". A message pops up
when Claude finishes; **F8** jumps to it and back to the chat. Claude's
reply says the container is running on 8080; the student opens the
`Dockerfile` for a moment. **Running** lists port 8080 with a **Docker**
tag. **Preview** on it shows the built site, dark mode switch and all.

> Your workspace has Docker, so you can package your work the way it
> would ship. Most of the time you'll just ask Claude. I'll ask it to
> write a Dockerfile, build the image and run it.
>
> You don't have to watch Claude work. Under your project on the left,
> each agent has a row that shows whether it's working, finished, or
> waiting for you. Meanwhile, I'll look around the site.
>
> When Claude finishes or needs you, a message pops up. Press F8 to jump
> to it from anywhere, even from inside a terminal.
>
> The Dockerfile has two stages: one with Node to build the site, and a
> small nginx image that only serves the result. Claude built it and
> started it on port 8080.
>
> **Running** shows the container's port, marked Docker, and **Preview** opens
> it just like the dev server. This is the built site, not the
> development version.

### 13. Keep the README current with @, and run a command with ! (55 s)

*On screen:* types `Check `, then `@` opens the file list and picks
`README.md`, then finishes the message: `matches what the site does now,
including the dark mode switch and the Docker image, and update it if
not. Don't run anything.` Claude's turn sped up; it edits the README, and the files-changed list shows `README.md`.
The student opens it; the Markdown preview shows a new line about the
light and dark switch and a "Run it in Docker" section with the build
and run commands. Then types `/` to show the command menu, closes
it, and sends `! git status`; the output shows in the chat. The sentence
about the slash menu plays when the menu is open.

> Typing an at sign lets you point Claude at a file by name.
>
> Here's a good habit: when the code changes, check the documentation
> still matches. I'll ask Claude to compare the README with what the site
> does now.
>
> It adds a line about the dark mode switch, and a section on building
> and running the Docker image.
>
> A slash at the start of a message lists Claude's commands. And if you want to run a quick command without leaving the chat, start
> your message with an exclamation mark. The output appears here, and
> Claude sees it with your next message.

### 14. Green again (30 s)

*On screen:* **Checks**, starts Tests, Lint and Build together. All
pass; Dev server is still running beside them. Hold on the green.

> Before we keep any of this, run the checks again.
>
> Tests, lint and build all pass. Now it's safe to commit.

### 15. Keep Claude's memory fresh (50 s)

*On screen:* back in the chat. The pointer rests on the memory meter
under Chat options, such as "61.4k / 1M". Types `/` and the menu shows
`/compact`, `/clear` and `/handoff`; the pointer moves over each. Sends
`/clear`. The conversation empties; the meter starts again near zero.

> Under **Chat options** is a meter for Claude's memory of this chat: how
> much of its context window we've used. Everything in the conversation
> gets sent again with each message, so a long chat costs more of your
> plan and Claude gets less sharp. From three quarters full, the meter
> says so.
>
> You have three ways out. `/compact` squeezes the conversation down and
> keeps going. `/handoff` has Claude write a note about where things
> stand, which you review, and then starts fresh from that note. And
> `/clear` simply starts over.
>
> Committing is a new task, and Git already knows what changed, so I'll
> start fresh.

### 16. Commit and push with Claude (60 s)

*On screen:* in the fresh chat. Types: `Commit these changes with a
clear message, then push to GitHub as a separate command. The checks
already passed; don't run them again. Run each command on its own; don't
chain commands.` Claude runs `git status` and `git
diff` (sped up), shows the message it plans to use, and asks permission
for `git commit`, then for `git push`: a permission card each time,
**Allow**. The change marks on Claude's files clear. The repository is private, so instead of a GitHub tab the student runs
`git log --oneline --decorate -3` in the terminal, which shows the new
commit on `origin/main`.

> Portikus never commits or pushes for you. When you're ready, that's
> your call, and here I'll ask Claude to do it. It looks at what changed
> and writes a commit message that says what we did.
>
> Even with a fresh chat, Claude reads what changed straight from Git.
> Notice it asks before it commits, and again before it pushes. Pushing
> sends your work to GitHub, where others can see it, so it's worth that
> second look.
>
> Claude's changes are committed, so their marks in Files have cleared.
> Let's check that GitHub has the commit.
>
> The log shows it on origin's main branch, so it's on GitHub now.

### 17. Watch your workspace (35 s)

*On screen:* **Monitor**: CPU, memory, disk, network, the process list
with `node` near the top. Status bar memory and disk. **Stop**,
pointing at a process without stopping it. Then the workspace state in
the status bar, which opens Your workspace, where **Reset Docker** is.

> **Monitor** shows how hard your workspace is working, and which programs
> are using the most.
>
> Your workspace has limits on memory and disk, which your school sets.
> The status bar shows how close you are. If memory runs out, the
> biggest program is stopped, so if something runs away with your
> memory, end it here with **Stop**, and the programs it started if you tick
> the box. If Docker fills its storage, **Reset Docker**, under Your
> workspace, frees it without touching your projects.

### 18. Recovery points (45 s)

*On screen:* project menu, **Recovery points…**. The list shows a point
made before the Claude session started. The pointer rests on its
**Restore…** button. Closes without restoring.

> Portikus quietly saves a copy of each project every fifteen minutes
> while it changes, and always before a Claude session starts. You
> find them in the project's menu, under **Recovery points**.
>
> If something goes badly wrong, pick a point and restore it, and the
> whole project goes back the way it was. Portikus saves where you are
> first, so you can change your mind. It's a safety net, not a
> replacement for Git.

### 19. Share with your instructor (40 s)

*On screen:* project menu, **Share with my instructors…**, **Start
sharing**. The **Shared** tag appears.

> If you're stuck and want your instructor to look, share the project.
> They can see its files, its Git changes and your check results, but
> never your terminals or secret files, and they can't change anything.
> Sharing ends on its own after a day, or when you stop it.

### 20. Leaving for the day (35 s)

*On screen:* status bar state, **Your workspace**. Points at **Keep
running**, the time choices, without pressing. Closes.

> When you close the tab, your workspace keeps running for a while, then
> stops to save resources. Your files are kept. If you want Claude to
> keep working while you're away, **Keep running** holds it on until a time
> you choose.

### End card (10 s)

**"You're ready to go."** Under it, one line per pointer:

- The Student guide, under Help in Portikus
- Your instructor, for course questions
- github.com/toddawhittaker/portikus

> That's a first session in Portikus. The Student guide, under **Help**,
> covers everything we saw and more. Have fun building.

## Running time

The narration is about 1,975 words. Quentin reads at about 170 words a
minute (approved scene 8 sample, 2026-12-09: 116 words in 40.6
seconds), so the narration runs about 11.6 minutes. The real length is the longer of each
scene's narration and its actions, so expect 13 to 14.5 minutes. Voice it
all and measure before changing anything.

## Production notes

- **Where to record:** the rehearsal VM on linux-dev, not VM 140. It
  runs the real workspace image, which has btop and fastfetch, and a
  snapshot rollback gives every take the same start.
- **Real Claude, steered prompts.** Replies differ between takes. The
  prompts are narrow and the script waits on outcomes (a file changed,
  the preview shows the switch, the tests pass), not on exact text. A
  take that wanders is re-recorded. The narration never quotes Claude's
  words.
- **Tabs:** close finished tabs as the video goes (the README after
  scene 5, old terminals, the first chat after `/clear`), so tab names
  are never cut short.
- **Chapters:** the title card is short, so it merges into scene 1's
  chapter, which keeps scene 1's title ("The workspace at a glance").
- **Voice:** ElevenLabs voice library, **Quentin**, voice ID
  `Aa6nEBJJMKJwJkCx8VU2`
  ([library page](https://elevenlabs.io/app/voice-library?voiceId=Aa6nEBJJMKJwJkCx8VU2)),
  on the **Eleven v4** model (`eleven_v4`) with these settings on every
  request, matching the web interface: stability 0.5, similarity 0.75,
  style 0, speed 1.0, speaker boost on. Do not rely on the voice's saved
  defaults (stability 1.0, similarity 1.0, style 0.24, speed 1.08), which
  sound different. Approved by Todd 2026-12-09 from a scene 8 sample
  (40.6 seconds). The API key below already
  reaches Quentin; no setup is needed.
- **ElevenLabs credit is spent once, at the end** (Todd, 2026-12-09).
  Every take before the script is frozen uses the draft voice.
- **ElevenLabs account:** the API key Foreman's music used, in
  `~/.config/foreman/elevenlabs.env` (`ELEVENLABS_API_KEY`). It is the
  Starter plan: 40,000 characters a month, about 26,600 left on
  2026-12-09 after the voice samples. One full voicing is about 9,700
  characters.
- **Privacy:** Riley Chen and his internship are made up. Initech and
  the Y2K38 fixes are a nod to *Office Space*. No real student, course or
  email on screen.
- **Docker base images:** in scene 12 Claude's build pulls
  `node:24-alpine` and `nginx:alpine` through the VM's registry cache,
  and runs `npm ci` against the npm registry. Both work. The prompt names
  those tags so takes match. Students mostly drive Docker through Claude
  (Todd, 2026-12-09), so the video types no Docker commands itself.
- **Rehearsal VM check, 2026-12-09 (Portikus 0.1.2260, def7e803):** all
  passed: the private clone through Portikus's clone path using the
  student's credential store, sudo apt, fastfetch and btop, npm install,
  `npm run dev` as a long-running check with port 5173 under Running and
  a working preview, the Docker build with port 8080 under Running and a
  working preview, a push and branch delete on GitHub, and a screencast
  that follows a second tab (open a DevTools session on the new tab and
  start a screencast there). Not yet seen in a real browser: the Docker
  tag in the Running list and Vite's live reload in the preview.
- **The GitHub tab (scene 16)** is a second browser page. The recorder
  must follow it, or the scene shows the commit with `git log` in the
  terminal instead.
- **Codex on screen:** the New tab menu lists Codex's two choices, and no
  setting hides them short of the Traditional profile, which hides
  Claude too. The narration does not mention them.

## Decided

- The site lives at `github.com/kitestringlabs/demo-portfolio`.
- Claude commits and pushes on camera (scene 16).
- GitHub sign-in is a hidden token set up before each take, so every
  take runs with no one at the keyboard.
- Narration by ElevenLabs in the voice Quentin (`Aa6nEBJJMKJwJkCx8VU2`).
- Subtitles are a separate `.srt` file.
- The target is YouTube, at up to 15 minutes.
- Claude only; Codex is not shown.

## Open decisions

None.
