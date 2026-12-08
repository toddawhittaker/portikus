import { PREVIEW_API_HELP_TOPIC } from "@portikus/contracts";
import { tabFocusKey } from "../../platform.js";
import type { HelpPart } from "./part.js";
import { AGENT_STATUS_TOPIC } from "./studentAgentStatus.js";
import { AGENT_TOOLS_TOPIC } from "./studentAgentTools.js";
import { CLAUDE_CHAT_TOPIC } from "./studentClaudeChat.js";
import { CODEX_CHAT_TOPIC } from "./studentCodexChat.js";

/** The keys that are hard to discover (moved here from Settings). */
const KEYS: readonly { keys: string; what: string }[] = [
	{
		keys: "Alt+Shift+Q",
		what: "Leave a terminal. While a terminal has the keyboard, Tab goes to the shell. Each terminal's three-dots menu also has Leave terminal.",
	},
	{
		keys: "Alt+Shift+M",
		what: "Hold while a terminal has the keyboard to talk into it; let go to stop. The microphone button in the terminal's title bar does the same while held.",
	},
	{
		keys: tabFocusKey(),
		what: "In the editor, switch whether Tab types a tab or moves focus out of the editor.",
	},
	{
		keys: "Alt+Shift+Left Arrow, Alt+Shift+Right Arrow",
		what: "Move the focused tab left or right. Delete closes it. A tab's menu also has Move left and Move right.",
	},
	{
		keys: "Shift+F10",
		what: "Open the menu of the focused tab, or of the focused row in the file tree. The Menu key does the same.",
	},
	{
		keys: "F8",
		what: "Move to notifications, from anywhere, the editor and a terminal included. Move to the newest one, then press Tab to reach its buttons, such as Open project.",
	},
	{
		keys: "Ctrl+Space",
		what: "In the editor, show suggestions for the name you are typing. Code help must be on.",
	},
	{
		keys: "Ctrl+K, then Ctrl+I",
		what: "In the editor, show what the name at the cursor is, and move into the box so a screen reader can read it. Use Command instead of Ctrl on a Mac. Code help must be on.",
	},
	{
		keys: "Alt+F8, Shift+Alt+F8",
		what: "In the editor, go to the next or the previous problem in the file. Code help must be on.",
	},
];

/** A minimal GitHub Actions workflow that builds and pushes to ghcr.io. */
const IMAGE_WORKFLOW = `name: image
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
          username: \${{ github.actor }}
          password: \${{ secrets.GITHUB_TOKEN }}
      - uses: docker/build-push-action@v6
        with:
          push: true
          tags: ghcr.io/\${{ github.repository }}:latest`;

/**
 * For everyone who has a workspace. Each topic's id is "student-<topic>" and
 * becomes its anchor; Settings links to /help#student-keyboard, so keep that one.
 */
export const STUDENT_HELP: HelpPart = {
	id: "student",
	title: "Your workspace",
	topics: [
		{
			id: "student-getting-started",
			group: "Start here",
			title: "Getting started",
			body: (
				<>
					<p>
						Portikus gives you a workspace of your own: a Linux machine with a shell,
						Git, Docker, Claude Code and Codex, used from this browser. Your files stay
						in it between sessions. It keeps running for a while after you close its
						last browser tab, then stops, and opening Portikus starts it again.
					</p>
					<ol>
						<li>
							Choose <strong>+</strong> beside Projects, then{" "}
							<strong>New project…</strong> or <strong>Clone repository…</strong>. If
							your course offers templates, <strong>From template…</strong> is there
							too. A project is a folder in{" "}
							<code className="pk-mono-body">~/projects</code>.
						</li>
						<li>
							In the middle of the screen, choose <strong>Open a terminal</strong>,{" "}
							<strong>Claude Code</strong> or <strong>Codex</strong>; the last two open
							that agent's chat. The <strong>+</strong> at the end of the tab bar, named
							New tab, offers six choices: <strong>Terminal</strong>;{" "}
							<strong>Claude Code (TUI)</strong> and <strong>Codex (TUI)</strong>, text
							interfaces in a terminal; <strong>Claude Code (GUI)</strong> and{" "}
							<strong>Codex (GUI)</strong>, chat tabs; and <strong>Preview</strong>,
							which opens a running web app in a tab. If your course uses the
							Traditional profile, it hides the Claude Code and Codex choices, and only{" "}
							<strong>Terminal</strong> and <strong>Preview</strong> are there.
						</li>
						<li>
							Your files are listed on the right. Choose a file to open it in the
							editor.
						</li>
					</ol>
					<p>
						Institution-provided coding-agent access is off: Portikus does not yet issue
						a key to each student, and a shared key is never placed in a workspace.
						Students sign in with their own accounts.
					</p>
				</>
			),
		},
		{
			id: "student-layout",
			title: "The workspace layout",
			body: (
				<ul>
					<li>
						<strong>Projects</strong>, on the left, lists your project folders. A
						project's three-dots menu can rename, duplicate, download, archive or delete
						it, and holds its <strong>Recovery points…</strong>. Renaming a project
						renames its folder. An archived project keeps its files and comes back from{" "}
						<strong>Archived projects</strong> at the bottom of the list.
					</li>
					<li>
						<strong>The work area</strong>, in the middle, holds tabs: terminals, files,
						diffs and previews. The <strong>+</strong> at the end of the tab bar, named
						New tab, opens a terminal, Claude Code (GUI), Claude Code (TUI), Codex
						(GUI), Codex (TUI) or a preview in the project's folder. Your course may
						hide Claude Code and Codex.
					</li>
					<li>
						<strong>The right pane</strong> has up to five tabs. <strong>Files</strong>{" "}
						is the project's folders, with your Git changes listed underneath.{" "}
						<strong>Checks</strong> runs your project's checks, such as its tests.{" "}
						<strong>Running</strong> lists programs listening on a port.{" "}
						<strong>Monitor</strong> shows CPU, memory, disk and network use, and the
						processes running. Stop ends one of your programs, and the programs it
						started if you tick the box, or lowers its priority instead.{" "}
						<strong>Problems</strong> lists the errors and warnings in the files you
						have open. It appears only while code help is on for at least one language.
					</li>
					<li>
						<strong>The status bar</strong>, at the bottom, shows the project folder,
						the Git branch, memory and disk use, how much of its plan limit each coding
						agent has used, and your workspace's state. Choose the state to open{" "}
						<strong>Your workspace</strong>, where you can restart or stop it, see its
						storage, and reset Docker.
					</li>
				</ul>
			),
		},
		{
			id: "student-phone",
			title: "On a phone or a narrow window",
			body: (
				<p>
					On a phone or a narrow window the work area fills the screen, and the side
					panes become drawers. The bar along the foot of the screen has three buttons.{" "}
					<strong>Projects</strong> (named Show projects to a screen reader) opens your
					project list on the left, <strong>Files</strong> (Show files) opens the right
					pane on the right, and <strong>Work</strong> shows the work area again.
					Choosing a project or opening a file closes the drawer, and so do Escape, its
					close button and a tap outside it.
				</p>
			),
		},
		{
			id: "student-keep-running",
			title: "Keep your workspace running while you are away",
			body: (
				<p>
					To leave a coding agent working while you are away, open{" "}
					<strong>Your workspace</strong> from the status bar. Under{" "}
					<strong>Keep running for</strong>, pick how long, or type a clock time under{" "}
					<strong>Or until</strong> (a time already past today means tomorrow), up to
					the limit your administrator set, then press{" "}
					<strong>Keep running until …</strong>. Until then, closing the page or leaving
					it idle does not stop the workspace. The status bar shows when the hold ends,
					and <strong>Don't keep running</strong> ends it early. Afterwards the
					workspace stops as usual, with the "Still working?" warning first.
				</p>
			),
		},
		{
			id: "student-terminals",
			group: "Terminals and coding agents",
			title: "Terminals",
			body: (
				<>
					<p>
						A terminal is a real Linux shell in your project folder. It keeps running
						when you switch projects or close the browser, until the workspace stops.
						Typing <code className="pk-mono-body">exit</code> closes it.
					</p>
					<ul>
						<li>
							While a terminal has the keyboard, Tab goes to the shell. Press{" "}
							<kbd className="pk-mono-body">Alt+Shift+Q</kbd> to leave the terminal;
							focus moves to the tabs.
						</li>
						<li>
							A terminal's three-dots menu splits it right or down, moves it to a new
							tab, renames it, switches it between light and dark, or closes it.
						</li>
						<li>
							You can drag a terminal's title bar onto another pane or tab. Without
							dragging, choose <strong>Move into</strong> in its three-dots menu and
							pick a tab; the terminal joins that tab's split.{" "}
							<strong>Reset pane sizes</strong> in the same menu gives every pane in the
							tab an equal share again.
						</li>
						<li>
							Right-click a tab, or press <kbd className="pk-mono-body">Shift+F10</kbd>{" "}
							on it, for <strong>Move left</strong>, <strong>Move right</strong> and{" "}
							<strong>Close tab</strong>.
						</li>
						<li>
							Drag a file from your desktop, or from the file tree, onto a terminal to
							type its path at the cursor. Portikus never presses Enter. A file from
							your desktop is first saved in the project's{" "}
							<code className="pk-mono-body">.portikus/pastes</code> folder, and saved
							files there are removed after 7 days. Only a file dragged from the file
							tree or your desktop types a path; content dragged from other pages is
							ignored. A name with a control character, or a file over 50 MiB, is
							refused.
						</li>
						<li>
							Each terminal zooms on its own, from 50% to 300%. Hold{" "}
							<kbd className="pk-mono-body">Ctrl</kbd> (
							<kbd className="pk-mono-body">Cmd</kbd> on a Mac) and turn the mouse wheel
							over a terminal, pinch on a trackpad, or use the zoom buttons in its title
							bar; the percentage between them goes back to 100%. A terminal leaves{" "}
							<kbd className="pk-mono-body">Ctrl+=</kbd> and{" "}
							<kbd className="pk-mono-body">Ctrl+-</kbd> to the shell. The zoom is kept
							for this browser tab only.
						</li>
						<li>
							After the workspace stops or restarts, an old terminal says it ended.
							Choose <strong>New terminal here</strong> to open a fresh one in its
							place.
						</li>
					</ul>
				</>
			),
		},
		CLAUDE_CHAT_TOPIC,
		CODEX_CHAT_TOPIC,
		AGENT_TOOLS_TOPIC,
		AGENT_STATUS_TOPIC,
		{
			id: "student-voice",
			title: "Voice input in a terminal",
			body: (
				<>
					<p>
						You can talk instead of typing. Hold down the microphone button in a
						terminal's title bar, or hold{" "}
						<kbd className="pk-mono-body">Alt+Shift+M</kbd> while the terminal has the
						keyboard, and speak. Listening stops when you let go. With the keyboard on
						the microphone button, holding Space or Enter works too. The words appear at
						the bottom of the terminal as they are heard, then are typed at the prompt.
						Voice input never presses Enter, so check the text and press Enter yourself.
					</p>
					<p>
						Your browser does the listening, not Portikus. The audio goes to your
						browser maker's speech service: Google for Chrome, Microsoft for Edge, and
						Apple for Safari. Portikus does not receive the audio and keeps no record of
						what you said. Firefox and Brave do not offer voice input, so the button
						does not appear there, and neither does it when your administrator has
						turned voice input off. The microphone also stays hidden while Portikus
						cannot load the site's settings, because your browser cannot know whether
						your administrator turned it off. The first time, the browser asks to use
						your microphone.
					</p>
				</>
			),
		},
		{
			id: "student-files",
			group: "Files and code",
			title: "Files and the editor",
			body: (
				<ul>
					<li>
						Choose a file in Files, or press Enter on it, to open it. The editor saves a
						few seconds after you stop typing; you can change the delay or turn
						auto-save off in Settings. <kbd className="pk-mono-body">Ctrl+S</kbd> saves
						at once.
					</li>
					<li>A Markdown file shows a preview beside the source.</li>
					<li>
						A coloured letter beside a file shows its Git state: <strong>M</strong>{" "}
						modified, <strong>A</strong> added, <strong>D</strong> deleted,{" "}
						<strong>R</strong> renamed, <strong>U</strong> new and not yet tracked,{" "}
						<strong>!</strong> in conflict. A dot beside a folder means it contains
						changes; its colour follows the most important one. Hover over a letter or a
						dot for the words. Each kind of file, such as code, web pages, styles, data,
						Markdown, images and archives, has its own icon. <strong>Diff</strong> shows
						what changed since your last commit.
					</li>
					<li>
						Right-click a file, or press <kbd className="pk-mono-body">Shift+F10</kbd>,
						for new file, new folder, rename, move, download, upload and delete.
					</li>
					<li>
						<strong>Copy path</strong>, in a file's menu (right-click or{" "}
						<kbd className="pk-mono-body">Shift+F10</kbd>), copies its full path, quoted
						for the shell. With several files selected it copies all the paths,
						separated by spaces. Paste it into a terminal: it is the keyboard way to do
						what dragging a file onto a terminal does.
					</li>
					<li>
						<strong>Find in files</strong> is the magnifier at the top of Files.
					</li>
					<li>
						The editor zooms like a terminal: hold{" "}
						<kbd className="pk-mono-body">Ctrl</kbd> (
						<kbd className="pk-mono-body">Cmd</kbd> on a Mac) and turn the wheel over
						it, pinch, or use the zoom buttons beside the bar under the file. A file
						keeps one zoom for both Edit and Diff, so the diff opens at the zoom you set
						in the editor.
					</li>
				</ul>
			),
		},
		{
			id: "student-code-help",
			title: "Code help in the editor",
			body: (
				<>
					<p>
						For Python, TypeScript and JavaScript files, the editor gets help from a
						program called a language server, which runs inside your workspace. Your
						administrator chooses which languages have code help: Python, and TypeScript
						with JavaScript, are separate choices. For a language that is on, it has six
						features:
					</p>
					<ul>
						<li>
							<strong>Completion</strong>: suggestions as you type, from your code and
							the libraries it uses. <kbd className="pk-mono-body">Ctrl+Space</kbd> asks
							for them.
						</li>
						<li>
							<strong>Hover</strong>: rest the pointer on a name to see what it is. From
							the keyboard, press <kbd className="pk-mono-body">Ctrl+K</kbd> and then{" "}
							<kbd className="pk-mono-body">Ctrl+I</kbd>, with Command in place of Ctrl
							on a Mac.
						</li>
						<li>
							<strong>Go to definition</strong>: <kbd className="pk-mono-body">F12</kbd>{" "}
							on a name opens where it is defined, in another file of the project if
							need be.
						</li>
						<li>
							<strong>Rename</strong>: <kbd className="pk-mono-body">F2</kbd> renames a
							name everywhere in the project. It changes at most 20 files, and either
							all of them change or none do.
						</li>
						<li>
							<strong>Format</strong>: <strong>Format Document</strong>, in the F1
							command list, tidies the file. Python is formatted with Ruff.
						</li>
						<li>
							<strong>Errors and warnings</strong>: problems are underlined in the file,
							and the <strong>Problems</strong> tab lists them.
						</li>
					</ul>
					<h4>Problems</h4>
					<p>
						<strong>Problems</strong>, in the right pane, lists the errors and warnings
						in the files you have open, grouped by file. Choose one to open the file at
						that line. Closing a file removes its problems. The list covers open files
						only; <strong>Checks</strong> covers the whole project.{" "}
						<kbd className="pk-mono-body">Alt+F8</kbd> and{" "}
						<kbd className="pk-mono-body">Shift+Alt+F8</kbd> move to the next and the
						previous problem in the editor.
					</p>
					<h4>What the editor bar says</h4>
					<p>
						The bar under the file, beside the zoom buttons, shows the state of its
						language server. Editing never waits for it.
					</p>
					<ul>
						<li>
							<strong>Code help starting</strong>: the server is starting. Suggestions
							and problems arrive when it is ready.
						</li>
						<li>
							<strong>Code help ready</strong>: everything works.
						</li>
						<li>
							<strong>Code help unavailable</strong>: the server is not installed in
							your workspace, or it stopped several times in a few minutes and is
							resting for about five minutes. <strong>Restart</strong> tries again.
						</li>
						<li>
							<strong>Code help stopped</strong>: the server crashed. It may have run
							out of memory; stop a program you do not need from Monitor, then choose{" "}
							<strong>Restart</strong>.
						</li>
						<li>
							<strong>Code help is on in another window</strong>: only one window at a
							time has code help for a project. This window does not take it back by
							itself; choose <strong>Use here</strong> to move it here.
						</li>
						<li>
							Nothing shown: the server is resting after 15 minutes without use (your
							next edit, or coming back to the window, wakes it), or code help is off
							for the file's language.
						</li>
					</ul>
					<h4>Limits</h4>
					<ul>
						<li>
							A file over 512 KB gets no code help, and the bar says{" "}
							<strong>Code help is off for files over 512 KB</strong>.
						</li>
						<li>Other languages, such as C, C++ and Java, have no code help yet.</li>
						<li>
							Code help is off for a language your administrator has turned off. Its
							files open in a plain editor, with colours for the code but no
							suggestions, no problems and nothing on the bar, while the other languages
							keep their code help. The <strong>Problems</strong> tab is gone only when
							every language is off. A change reaches your open window when you come
							back to it.
						</li>
					</ul>
				</>
			),
		},
		{
			id: "student-recovery",
			title: "Recovery points",
			body: (
				<>
					<p>
						A recovery point is a saved copy of one project's files. To see them, open
						the project's three-dots menu and choose <strong>Recovery points…</strong>.{" "}
						<strong>Create recovery point now</strong> makes one at once.
					</p>
					<ul>
						<li>
							Portikus makes one every 15 minutes while the project has changed. It also
							makes one before you archive the project, before a Claude Code or Codex
							session starts, before an administrator rebuilds your workspace or
							replaces your home folder, and before a restore.
						</li>
						<li>
							Points are kept for 14 days. If your recovery storage fills up, the oldest
							points go first. The newest point of each project is always kept.
						</li>
						<li>
							Some folders are left out because they can be built again:{" "}
							<code>node_modules</code>, <code>.venv</code>, <code>dist</code>,{" "}
							<code>build</code>, <code>target</code> and <code>__pycache__</code>. To
							leave out more, add a <code>.workspaceignore</code> file to the project
							folder. It works like <code>.gitignore</code>: one pattern per line, such
							as <code>big-data/</code>. A line like <code>!dist/</code> puts a default
							folder back in.
						</li>
						<li>
							A restore puts back the whole project, Git's own records included, so
							commits made since then leave the folder too. Portikus saves the current
							state as a new recovery point first, so you can go back. It never makes a
							Git commit for you.
						</li>
						<li>
							If a restore cannot finish, your earlier files are kept in a hidden folder
							named <code>~/projects/.portikus-aside-</code> followed by the point's ID.
							The Recovery points dialog lists it under <strong>Kept folders</strong>{" "}
							while the workspace is running. Copy back what you need, then press{" "}
							<strong>Delete…</strong> there. Portikus never deletes it on its own, and
							it will not restore that same point again until the folder is gone.
						</li>
					</ul>
				</>
			),
		},
		{
			id: "student-previews",
			title: "Previews",
			body: (
				<>
					<p>
						When your web app is listening on a port, it appears under{" "}
						<strong>Running</strong>.
					</p>
					<ul>
						<li>
							<strong>Preview</strong> opens it in a tab inside Portikus. The button
							beside it opens it in a new browser tab.
						</li>
						<li>
							Only you can open your previews, after signing in. There are no public
							links.
						</li>
						<li>
							If Vite or webpack-dev-server refuses the preview host, the preview shows
							one line to add to its config file. Add it, restart the server, then
							choose <strong>Retry</strong>.
						</li>
						<li>
							Ports below 1024 cannot be previewed, and neither can a few reserved ones
							such as SSH, Docker and PostgreSQL. Run your web app on a port from 1024
							up, such as 3000 or 5173, then choose{" "}
							<strong>Choose another port…</strong> in the preview.
						</li>
					</ul>
					<h3>Picking an element for an agent</h3>
					<p>
						<strong>Pick an element</strong> in the preview's toolbar sends one part of
						your page to an agent. Open an agent terminal or chat first; with more than
						one open, the button asks which one gets it.
					</p>
					<ul>
						<li>
							Point at the page and click to pick what is outlined. Clicks go to the
							picker, not your app, until you pick or stop.
						</li>
						<li>
							From the keyboard, picking starts at whatever had focus in your app. The
							Up arrow moves to the outer element, the Down arrow to the first one
							inside, the Left and Right arrows to its neighbours, and Enter picks. The
							outlined element is read aloud. Escape stops, and so does pressing the
							button again.
						</li>
						<li>
							The agent receives two files:{" "}
							<code className="pk-mono-body">picked-element.md</code>, with the
							element's HTML, the CSS rules that match it and its main computed styles,
							and <code className="pk-mono-body">picked-element.png</code>, a picture of
							it when one could be drawn. In a terminal their paths are typed for you,
							without Enter; in a chat they are attached. Then Portikus shows that
							agent, ready for you to type.
						</li>
						<li>
							The file says its content came from your page and is to be treated as
							data, not as instructions.
						</li>
					</ul>
				</>
			),
		},
		{
			id: PREVIEW_API_HELP_TOPIC,
			title: "Testing an API from a preview",
			body: (
				<>
					<p>
						A preview opens only for you, signed in to Portikus. A tool that is not your
						browser, such as Postman or curl on your own computer, is not signed in, so
						the preview answers <strong>Preview needs a Portikus sign-in</strong>.
					</p>
					<ul>
						<li>
							Best: test from inside your workspace. In a terminal, run{" "}
							<code className="pk-mono-body">curl http://localhost:3000/api/users</code>
							, with your app's port and path, or use another command-line client. No
							cookie is needed and nothing is exposed.
						</li>
						<li>
							From Postman on your own computer: open the preview in your browser, copy
							the value of its{" "}
							<code className="pk-mono-body">__Host-portikus-preview</code> cookie from
							the browser's developer tools, and add that cookie to your requests. It is
							your own sign-in, so do not share it. It lasts only as long as your
							Portikus session: after you sign in again, copy it again.
						</li>
						<li>
							<strong>Preview session ended</strong> means the cookie you sent has
							ended. Open the preview again from Portikus and copy the new one.
						</li>
					</ul>
				</>
			),
		},
		{
			id: "student-container-images",
			title: "Container images with GitHub Actions",
			body: (
				<>
					<p>
						Build and push your own images from GitHub Actions, then pull them here.
						Actions runs on GitHub's machines and pushes to ghcr.io with the
						repository's built-in <code className="pk-mono-body">GITHUB_TOKEN</code>.
						Put this in{" "}
						<code className="pk-mono-body">.github/workflows/image.yml</code>. The
						repository name in the tag must be lowercase.
					</p>
					<pre className="pk-mono-body whitespace-pre-wrap">
						<code>{IMAGE_WORKFLOW}</code>
					</pre>
					<p>
						After the first run, open the package on GitHub (your profile,{" "}
						<strong>Packages</strong>), and under <strong>Package settings</strong> make
						it public. Then, in a terminal here, run{" "}
						<code className="pk-mono-body">docker pull ghcr.io/owner/image:tag</code>,
						or start a Dockerfile with{" "}
						<code className="pk-mono-body">FROM ghcr.io/owner/image:tag</code>. No{" "}
						<code className="pk-mono-body">docker login</code> is needed.
					</p>
					<p>While your site caches ghcr.io, inside your workspace:</p>
					<ul>
						<li>
							<code className="pk-mono-body">docker push</code> to ghcr.io does not
							work. Push from GitHub Actions instead.
						</li>
						<li>Private ghcr.io images cannot be pulled. Make the package public.</li>
						<li>
							<code className="pk-mono-body">docker login ghcr.io</code> says it
							succeeded without checking anything.
						</li>
						<li>
							Tools other than Docker, such as curl, gh and ORAS, get certificate errors
							for ghcr.io.
						</li>
					</ul>
				</>
			),
		},
		{
			id: "student-checks",
			title: "Checks",
			body: (
				<p>
					Checks are commands your project lists in{" "}
					<code className="pk-mono-body">.portikus/checks.json</code>, such as{" "}
					<code className="pk-mono-body">npm test</code>. Open <strong>Checks</strong>{" "}
					and press the run button beside one to see its real output. The pencil button,{" "}
					<strong>Edit checks</strong>, changes the list.
				</p>
			),
		},
		{
			id: "student-sharing",
			group: "Your course",
			title: "Sharing a project with your instructors",
			body: (
				<>
					<p>
						Your instructors cannot see your work unless you choose to share it. To
						share one project, open its three-dots menu and choose{" "}
						<strong>Share with my instructors…</strong>, then{" "}
						<strong>Start sharing</strong>.
					</p>
					<ul>
						<li>
							The instructors of the courses you belong to can then look at that project
							and nothing else. They cannot change anything.
						</li>
						<li>
							They see the project's files, its Git status and changes, and the latest
							check results. They never see your terminals, your previews, or secret
							files such as <code>.env</code>, <code>.env.local</code>, keys and{" "}
							<code>.npmrc</code>.
						</li>
						<li>
							The share ends by itself after 24 hours. <strong>Stop sharing</strong> in
							the same dialog ends it at once. A shared project has a{" "}
							<strong>Shared</strong> tag in the project list.
						</li>
						<li>
							The dialog lists each instructor who has looked and when they last did.
							Portikus also sends you a notification the first time an instructor opens
							the project.
						</li>
					</ul>
				</>
			),
		},
		{
			id: "student-live-help",
			title: "Getting live help from an instructor",
			body: (
				<>
					<p>
						To have an instructor look at a problem with you, open the project's
						three-dots menu and choose <strong>Get live help…</strong>. Choose one
						instructor of your courses, read what they will see, then press{" "}
						<strong>Start live help</strong>. They get a notification.
					</p>
					<ul>
						<li>
							They see the terminals and previews of that project, from what is on each
							screen when they open it. They do not see earlier output.
						</li>
						<li>
							Typing is off at first, so they can only watch. A bar across the top of
							the page names them and has <strong>Let them type</strong>. Only you can
							turn typing on, and <strong>Stop typing</strong> turns it off at once.
						</li>
						<li>
							Letting them type gives them a full shell as you. That includes your Git,
							Claude, Codex and SSH credentials, every file in your workspace, and your
							other terminals. Turn it on only while you are watching.
						</li>
						<li>
							Live help lasts at most 60 minutes. <strong>End live help</strong> in the
							bar ends it at once. It also ends when the instructor leaves or the
							project is archived. One session can be open at a time.
						</li>
					</ul>
				</>
			),
		},
		{
			id: "student-agent-usage",
			title: "What your instructors can see about coding agents",
			body: (
				<p>
					Instructors of your courses, and administrators, can see counts of your use of
					Claude Code and Codex: how many sessions you ran, how many tokens they used,
					the estimated cost, and how many lines were added and removed. They never see
					your prompts, the agents' answers, or your code. These counts do not need you
					to share anything. You see your own counts for today in the status bar when
					your agent reports no plan limit.
				</p>
			),
		},
		{
			id: "student-settings",
			group: "Settings and support",
			title: "Settings",
			body: (
				<>
					<p>
						Open <strong>Settings</strong> from the menu under your name. Your settings
						follow you to any browser you sign in from.
					</p>
					<ul>
						<li>
							<strong>Profile</strong> shows what your institution sign-in provides, and
							lets you add a picture and links.
						</li>
						<li>
							<strong>Preferences</strong> covers the color scheme (you can also change
							it from a file pane's three-dots menu under Color scheme, in Edit or
							Diff), editor auto-save and word wrap, terminal colors, screen reader
							mode, desktop notifications for coding agents and your workspace's
							timezone.
						</li>
						<li>
							<strong>Password</strong> appears when your account has a Portikus
							password, and changes it.
						</li>
						<li>
							<strong>Two-factor sign-in</strong> appears with Password. It lists your
							sign-in methods, adds an authenticator app or a passkey, and shows your
							recovery codes. Adding, renaming or removing a sign-in method asks you to
							confirm with a code first, unless you did in the last 30 minutes. This
							protects your account if someone else gets hold of a signed-in browser.
							You cannot remove your last method.
						</li>
					</ul>
				</>
			),
		},
		{
			id: "student-retention",
			group: "Settings and support",
			title: "How long your work is kept",
			body: (
				<>
					<p>
						When all your courses have closed, or you have left them, Portikus keeps
						your account, workspace and projects for a period your administrator sets
						(24 months unless they change it). About 30 days before that period ends,
						Portikus emails you the deletion date and a link to a page where you can
						download your projects. The email says nothing else. Portikus deletes your
						work only after sending that email and waiting 30 days, and never without
						it. If you join a new course before then, nothing is deleted.
					</p>
					<p>
						Once your courses have closed, signing in shows a{" "}
						<strong>Course closed</strong> page instead of your workspace. It lists your
						projects, archived ones included, with a <strong>Download</strong> button
						for each, which gives you a zip. There is no terminal, editor or chat there.
						Download what you want to keep before the date in the email.
					</p>
					<p>
						After the date, your account and workspace are gone and Portikus cannot
						bring them back for you. Copies in Portikus's backups run out on their own
						schedule, and your administrator may keep whole-server backups longer.
						Instructors and administrators are not deleted this way, and an
						administrator can ask that your data be kept.
					</p>
				</>
			),
		},
		{
			id: "student-keyboard",
			title: "Keyboard and screen readers",
			body: (
				<>
					<h4>Keys</h4>
					<dl className="pk-help-keys">
						{KEYS.map((item) => (
							<div key={item.keys}>
								<dt>
									<kbd className="pk-mono-body">{item.keys}</kbd>
								</dt>
								<dd>{item.what}</dd>
							</div>
						))}
					</dl>
					<h4>What the terminal and editor cannot do</h4>
					<ul>
						<li>
							Terminals are silent to a screen reader until you turn on Screen reader
							mode in Preferences. With it on, output is read as plain lines of text:
							colors, bold, and layout are not announced.
						</li>
						<li>
							With Screen reader mode on, a terminal takes only typed keys: text from an
							emoji picker, dictation, or some on-screen keyboards is dropped.
						</li>
						<li>
							Full-screen programs such as vim, htop, and agent command lines redraw the
							whole screen, so a screen reader may read repeated or partial lines. There
							is no way to review what they draw other than moving through the lines.
						</li>
						<li>
							The editor reads the current line. Colours, such as the diff view's added
							and removed lines, are not read out. F1 opens the editor's command list.
						</li>
					</ul>
				</>
			),
		},
		{
			id: "student-trouble",
			title: "When something goes wrong",
			body: (
				<ul>
					<li>
						<strong>Starting your workspace</strong> usually takes a few seconds. Your
						files are already saved.
					</li>
					<li>
						<strong>Waiting for room for your workspace</strong> means the server has no
						room for a new workspace yet, and administrators have been told. Leave the
						page open or come back later.
					</li>
					<li>
						<strong>Your workspace could not be started</strong>: read the sentence
						under the heading, which says why. If Docker's storage is full,{" "}
						<strong>Reset Docker…</strong> frees it and keeps your projects and home
						folder.
					</li>
					<li>
						<strong>You're disconnected from your workspace</strong>: Portikus is trying
						to reconnect. If no window reconnects before the time shown, the workspace
						stops. Your files are saved, but running terminals and previews end. Choose{" "}
						<strong>Reconnect now</strong> to try at once.
					</li>
					<li>
						<strong>Still working?</strong> You have not typed or clicked in Portikus
						for a while, so the workspace will stop soon. Programs running on their own
						do not count. Choose <strong>Keep working</strong>, or press any key, to
						keep it running.
					</li>
					<li>
						<strong>Your workspace has been slowed down</strong>: it kept its CPUs busy
						for a long time. The notice says how it gets back to full speed. Stop a
						program you do not need from Monitor.
					</li>
					<li>
						<strong>Your workspace has been near its memory limit</strong>: if it runs
						out, the biggest program is stopped. Stop a program you do not need from
						Monitor.
					</li>
					<li>
						<strong>You deleted or broke something</strong>: open the project's
						three-dots menu and choose <strong>Recovery points…</strong>. Restoring one
						puts back every file in the folder, Git's own records included, so commits
						made since then leave the folder too. Portikus saves the current state as a
						new recovery point first, so you can go back. It never makes a Git commit
						for you.
					</li>
					<li>
						<strong>Your session ended</strong>: sign in again. Your projects are where
						you left them.
					</li>
					<li>
						<strong>An older account uses this sign-in</strong>: your site changed its
						sign-in provider, and an account made under the old one has the same ID as
						you. You are not signed in. Ask your administrator, who has been told. If
						you have an invitation, it works once this is sorted out.
					</li>
					<li>
						<strong>Something else</strong>: every message that pops up is kept in{" "}
						<strong>Notifications</strong>, in the menu under your name. Read it again
						there, then tell your instructor what it said.
					</li>
				</ul>
			),
		},
	],
};
